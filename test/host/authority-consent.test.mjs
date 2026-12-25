import assert from "node:assert/strict"
import fs from "node:fs"
import http from "node:http"
import path from "node:path"
import test from "node:test"
import { openPass } from "../../src/pass/index.js"
import * as service from "../../src/service/index.js"
import * as product from "../../src/product/index.js"
import { start } from "../../src/host/index.js"
import { isSafeProposalId } from "../../src/host/constants.js"
import { freezeProposal, requestAndVerifyConsent } from "../../src/host/consent.js"
import {
  createDemoManifest,
  createFakeCtx,
  makeTempSandbox,
  writePrivatePolicy,
  writeStationManifest,
} from "./helpers.mjs"

function setupRepo(sb, { profile = "home", memory = false, jobs = [] } = {}) {
  const repo = path.join(sb.base, "demo")
  fs.mkdirSync(repo, { recursive: true })
  const isWork = profile === "work"
  writeStationManifest(
    repo,
    ".opencode/stations/demo.json",
    createDemoManifest(
      "demo",
      repo,
      isWork ? { profile: "work", intake: { provider: "jira-mcp", mcpServer: "jira", jql: "project = DEMO" } } : {},
    ),
  )
  const policy = {
    version: 1,
    profile,
    headRoot: repo,
    mode: "observe",
    memory,
    locations: [
      {
        root: repo,
        stations: [
          {
            id: "demo",
            manifest: ".opencode/stations/demo.json",
            forgeRepo: "example/demo",
            jiraSite: isWork ? "jira.example.com" : null,
            legacy: {},
          },
        ],
      },
    ],
    jobs,
    catalog: [],
    jiraReadTools: [],
    slack: { enabled: false, team: null, channels: [] },
  }
  writePrivatePolicy(sb.kitchenHome, profile, policy)
  return { repo, dbPath: path.join(sb.kitchenHome, "escoffier", profile, "pass.sqlite") }
}

function setupHomeRepo(sb, { memory = false } = {}) {
  return setupRepo(sb, { profile: "home", memory })
}

test("B permissions: global allow-all overridden by deny-all + exact exceptions; unauthorized calls rejected", async () => {
  const sb = makeTempSandbox()
  let pass = null
  let cleanup = null
  try {
    const repo = path.join(sb.base, "platform")
    fs.mkdirSync(repo, { recursive: true })
    writeStationManifest(
      repo,
      ".opencode/stations/billing.json",
      createDemoManifest("billing", repo, {
        profile: "work",
        intake: {
          provider: "jira-mcp",
          mcpServer: "jira",
          jql: "project = PLAT AND status = 'Ready for Dev'",
          claimTransition: "In Progress",
          reviewTransition: "In Review",
          doneTransition: "Done",
          blockedLabel: "needs-human",
        },
        forge: { type: "gitlab", baseBranch: "main", mergeMethod: "squash", deleteBranchOnMerge: true },
      }),
    )

    const policy = {
      version: 1,
      profile: "work",
      headRoot: repo,
      mode: "observe",
      memory: false,
      locations: [
        {
          root: repo,
          stations: [
            {
              id: "billing",
              manifest: ".opencode/stations/billing.json",
              forgeRepo: "example/platform",
              jiraSite: "jira.example.com",
              legacy: {},
            },
          ],
        },
      ],
      jobs: [
        {
          root: repo,
          stations: ["billing"],
          job: {
            id: "jira-poll",
            kind: "agent",
            cron: "*/15 * * * *",
            zone: "America/Toronto",
            paused: false,
            catchupMs: 600_000,
          },
        },
      ],
      catalog: [],
      jiraReadTools: ["jira_search_issues"],
      slack: { enabled: false, team: null, channels: [] },
    }
    writePrivatePolicy(sb.kitchenHome, "work", policy)

    pass = await openPass({
      file: path.join(sb.kitchenHome, "escoffier", "work", "pass.sqlite"),
      profile: "work",
    })
    const ctx = createFakeCtx({
      directory: repo,
      options: { profile: "work", stations: [".opencode/stations/billing.json"] },
    })
    cleanup = await start(ctx, {
      pass,
      verifyJiraScope: async ({ profile, tools, jql }) =>
        profile === "work" && tools.join() === "jira_search_issues" &&
        jql === "project = PLAT AND status = 'Ready for Dev'",
      service,
      product,
      now: () => 1_700_000_000_000,
      kitchenHome: sb.kitchenHome,
      disableTimer: true,
      disableEventLoop: true,
    })

    const agents = await ctx.agent.list()
    const head = agents.find((a) => a.id === "head-chef")
    const aboyeur = agents.find((a) => a.id === "aboyeur-jira")

    assert.ok(head && aboyeur)
    assert.equal(cleanup.controller.state.enabledAgents["head-chef"], true)
    assert.equal(cleanup.controller.state.enabledAgents["aboyeur-jira"], true)

    // Context hook strips shell/edit/execute/MCP and delegation from head-chef
    const sampleTools = {
      shell: {},
      edit: {},
      execute: {},
      jira_create_issue: {},
      jira_search_issues: {},
      pass_status: {},
      pass_plan: {},
      pass_dispatch: {},
      pass_schedule: {},
      pass_briefing: {},
      pass_settings: {},
      pass_recover: {},
      pass_intake_report: {},
      pass_report: {},
      subagent: {},
    }

    const headTools = ctx.__test.runContextHooks("head-chef", sampleTools)
    assert.deepEqual(
      Object.keys(headTools).sort(),
      ["pass_briefing", "pass_dispatch", "pass_plan", "pass_recover", "pass_schedule", "pass_settings", "pass_status"],
    )

    const aboyeurTools = ctx.__test.runContextHooks("aboyeur-jira", sampleTools)
    assert.deepEqual(Object.keys(aboyeurTools).sort(), ["jira_search_issues", "pass_intake_report"])

    // execute.before denies unauthorized shell, MCP writes, arbitrary delegation, and cross-agent pass tools
    await assert.rejects(
      () => ctx.__test.invokeTool("shell", { command: "id" }, { agent: "head-chef", sessionID: "s1" }),
      /Denied/,
    )
    await assert.rejects(
      () => ctx.__test.invokeTool("subagent", { agent: "build" }, { agent: "head-chef", sessionID: "s1" }),
      /head-chef cannot execute tool subagent/,
    )
    await assert.rejects(
      () => ctx.__test.invokeTool("jira_create_issue", {}, { agent: "aboyeur-jira", sessionID: "s3" }),
      /cannot execute tool/,
    )
    await assert.rejects(
      () => ctx.__test.invokeTool("pass_status", {}, { agent: "build", sessionID: "s4" }),
      /cannot invoke/,
    )
    await assert.rejects(
      () => ctx.__test.invokeTool("pass_report", {}, { agent: "build", sessionID: "s4" }),
      /only chef-de-partie/,
    )

    // Wrong job / unbound session on pass_intake_report -> rejected
    const badIntake = await ctx.__test.invokeTool(
      "pass_intake_report",
      { jobId: "unknown-job", runId: "r1", items: [] },
      { agent: "aboyeur-jira", sessionID: "forged-session" },
    )
    assert.equal(badIntake.ok, false)
    assert.equal(badIntake.code, "denied")
  } finally {
    if (cleanup) await cleanup()
    if (pass) await pass.close()
    sb.cleanup()
  }
})

test("B consent: missing form, forged responder, wrong digest, rejection, cancel, timeout, replay -> zero dispatches; verified -> exactly one", async () => {
  const scenarios = [
    { name: "unavailable form", disableForm: true, expectReason: "trusted_form_unavailable" },
    { name: "accidental auto-allow (--auto)", permissionBehavior: "auto-allow", expectReason: "consent_auto_allowed_forbidden" },
    { name: "always permission reply forbidden", permissionBehavior: "always", expectReason: "consent_auto_allowed_forbidden" },
    { name: "bypassed evaluate hook", permissionBehavior: "bypass-hook", expectReason: "consent_evaluate_hook_bypassed" },
    { name: "permission rejected", permissionBehavior: "reject", expectReason: "consent_permission_rejected" },
    { name: "tampered form metadata", formBehavior: "tamper-metadata", expectReason: "form_metadata_mismatch" },
    { name: "wrong digest", formBehavior: "wrong-digest", expectReason: "consent_digest_mismatch" },
    { name: "explicit rejection", formBehavior: "reject", expectReason: "consent_rejected" },
    { name: "user cancel", formBehavior: "cancel", expectReason: "consent_cancelled" },
  ]

  for (const sc of scenarios) {
    const sb = makeTempSandbox()
    let pass = null
    let cleanup = null
    try {
      const profile = sc.profile ?? "home"
      const { repo, dbPath } = setupRepo(sb, { profile })
      pass = await openPass({ file: dbPath, profile })
      let t = 1_700_000_000_000
      const now = () => (t += 10)
      const ctx = createFakeCtx({
        directory: repo,
        options: { profile, stations: [".opencode/stations/demo.json"] },
        formBehavior: sc.formBehavior,
        permissionBehavior: sc.permissionBehavior,
        disableForm: sc.disableForm,
        disablePermission: sc.disablePermission,
      })
      cleanup = await start(ctx, {
        pass,
        verifyConsent: sc.noVerifier ? undefined : async () => true,
        service,
        product,
        now,
        kitchenHome: sb.kitchenHome,
        disableTimer: true,
        disableEventLoop: true,
      })

      const plan = await ctx.__test.invokeTool(
        "pass_plan",
        {
          order: {
            id: "o1",
            nodes: [{ id: "n1", station: "demo", source: "direct:o1:n1", after: [], brief: "Report only" }],
          },
        },
        { agent: "head-chef", sessionID: "head-1" },
      )
      assert.equal(plan.ok, true, sc.name)

      const disp = await ctx.__test.invokeTool(
        "pass_dispatch",
        { proposalId: plan.proposalId },
        { agent: "head-chef", sessionID: "head-1" },
      )
      assert.equal(disp.ok, false, sc.name)
      assert.equal(disp.reason, sc.expectReason, sc.name)

      const snap = await pass.read()
      assert.equal(snap.orders.length, 0, `${sc.name}: zero orders submitted`)
      assert.equal(snap.tasks.length, 0, `${sc.name}: zero tasks created`)
    } finally {
      if (cleanup) await cleanup()
      if (pass) await pass.close()
      sb.cleanup()
    }
  }

  // Timeout + verified single-use consumption + replay denial
  const sb = makeTempSandbox()
  let pass = null
  let cleanup = null
  try {
    const { repo, dbPath } = setupHomeRepo(sb)
    pass = await openPass({ file: dbPath, profile: "home" })
    let t = 1_700_000_000_000
    const now = () => t
    const ctx = createFakeCtx({
      directory: repo,
      options: { profile: "home", stations: [".opencode/stations/demo.json"] },
      formBehavior: "auto-approve",
    })
    cleanup = await start(ctx, {
      pass,
      service,
      product,
      now,
      kitchenHome: sb.kitchenHome,
      consentTtlMs: 500,
      verifyConsent: async ({ proposal }) => proposal.payload.order.id === "ook",
      disableTimer: true,
      disableEventLoop: true,
    })

    // Expired proposal -> denied
    const expiredPlan = await ctx.__test.invokeTool(
      "pass_plan",
      {
        order: {
          id: "oexp",
          nodes: [{ id: "n1", station: "demo", source: "direct:oexp:n1", after: [], brief: "Expired" }],
        },
      },
      { agent: "head-chef", sessionID: "head-1" },
    )
    t += 1000 // advance past TTL
    const expDisp = await ctx.__test.invokeTool(
      "pass_dispatch",
      { proposalId: expiredPlan.proposalId },
      { agent: "head-chef", sessionID: "head-1" },
    )
    assert.equal(expDisp.ok, false)
    assert.equal(expDisp.reason, "proposal_expired")

    // Valid verified consent -> succeeds once, then replay fails
    const validPlan = await ctx.__test.invokeTool(
      "pass_plan",
      {
        order: {
          id: "ook",
          nodes: [{ id: "n1", station: "demo", source: "direct:ook:n1", after: [], brief: "Report only" }],
        },
      },
      { agent: "head-chef", sessionID: "head-1" },
    )
    const first = await ctx.__test.invokeTool(
      "pass_dispatch",
      { proposalId: validPlan.proposalId },
      { agent: "head-chef", sessionID: "head-1" },
    )
    assert.equal(first.ok, true)
    assert.equal(first.admitted.length, 1)

    // Verify form had NO preselected default on approve field
    const createdForm = [...ctx.__test.forms.values()][0]
    const approveField = createdForm.fields.find((f) => f.key === "approve")
    assert.equal(approveField.default, undefined)

    // Replay same proposalId -> conflict, zero extra effect
    const replay = await ctx.__test.invokeTool(
      "pass_dispatch",
      { proposalId: validPlan.proposalId },
      { agent: "head-chef", sessionID: "head-1" },
    )
    assert.equal(replay.ok, false)
    assert.equal(replay.reason, "proposal_already_settled")
  } finally {
    if (cleanup) await cleanup()
    if (pass) await pass.close()
    sb.cleanup()
  }
})

test("B authority: switched root rejected, absent memory degrades cleanly without halting dispatch, double reload leaves no orphan timers", async () => {
  const sb = makeTempSandbox()
  let pass = null
  let c1 = null
  let c2 = null
  try {
    const { repo, dbPath } = setupHomeRepo(sb, { memory: true })
    pass = await openPass({ file: dbPath, profile: "home" })
    let t = 1_700_000_000_000
    const now = () => (t += 100)

    const ctx = createFakeCtx({
      directory: repo,
      options: { profile: "home", stations: [".opencode/stations/demo.json"], memory: true },
      formBehavior: "auto-approve",
    })

    // First load with unavailable memory probe (throws) -> degraded, dispatch still works
    c1 = await start(ctx, {
      pass,
      service,
      product,
      now,
      kitchenHome: sb.kitchenHome,
      tickMs: 50,
      probeMemory: async () => {
        throw new Error("Missing OpenAI package")
      },
    })
    assert.equal(c1.controller.state.memoryHealth, "degraded")

    const status = await ctx.__test.invokeTool("pass_status", {}, { agent: "head-chef", sessionID: "head-1" })
    assert.equal(status.ok, true)
    assert.equal(status.integrations.memory, "degraded")

    // Unload cleanly -> verify event subscribers cleared
    await c1()
    c1 = null
    assert.equal(ctx.__test.eventSubscribers.size, 0)

    // Second reload
    c2 = await start(ctx, {
      pass,
      verifyConsent: async ({ proposal }) => proposal.payload.order.id === "o1",
      service,
      product,
      now,
      kitchenHome: sb.kitchenHome,
      probeMemory: async () => false,
      disableTimer: true,
      disableEventLoop: true,
    })

    const plan = await ctx.__test.invokeTool(
      "pass_plan",
      {
        order: {
          id: "o1",
          nodes: [
            { id: "n1", station: "demo", source: "direct:o1:n1", after: [], brief: "Check cart" },
            { id: "n2", station: "demo", source: "direct:o1:n2", after: ["n1"], brief: "Second" },
          ],
        },
      },
      { agent: "head-chef", sessionID: "head-1" },
    )
    assert.equal((await ctx.__test.invokeTool("pass_dispatch", { proposalId: plan.proposalId }, { agent: "head-chef", sessionID: "head-1" })).ok, true)

    await c2.controller.worker.tick()
    assert.equal(ctx.__test.prompts.length, 1)
    const boundSessionId = ctx.__test.prompts[0].sessionID

    // Spoofed taskId / wrong session on pass_report -> denied
    const spoofed = await ctx.__test.invokeTool(
      "pass_report",
      { taskId: "dispatch:o1:n1", outcome: "done", summary: "fake", ref: null },
      { agent: "chef-de-partie", sessionID: "wrong-session" },
    )
    assert.equal(spoofed.ok, false)
    assert.equal(spoofed.code, "denied")

    // Finish & release n1 first
    assert.ok(
      (
        await ctx.__test.invokeTool(
          "pass_report",
          { taskId: "dispatch:o1:n1", outcome: "done", summary: "ok", ref: null },
          { agent: "chef-de-partie", sessionID: boundSessionId },
        )
      ).ok,
    )
    assert.ok((await c2.controller.worker.releaseNode({ orderId: "o1", nodeId: "n1" })).ok)

    // Tick admits n2 in the same session and attempts dispatch -> MUST refuse switched root and NOT send second prompt
    ctx.__test.sessions.get(boundSessionId).agent = "build"
    await c2.controller.worker.tick()
    assert.equal(ctx.__test.prompts.length, 1)

    await c2()
    c2 = null
    assert.equal(ctx.__test.eventSubscribers.size, 0)
  } finally {
    if (c1) await c1()
    if (c2) await c2()
    if (pass) await pass.close()
    sb.cleanup()
  }
})

test("Home permissive default: dispatch_order succeeds without verifyConsent, consumes decision record, and blocks replay", async () => {
  const sb = makeTempSandbox()
  let pass = null
  let cleanup = null
  try {
    const { repo, dbPath } = setupHomeRepo(sb)
    pass = await openPass({ file: dbPath, profile: "home" })
    let t = 1_700_000_000_000
    const now = () => (t += 10)
    const ctx = createFakeCtx({
      directory: repo,
      options: { profile: "home", stations: [".opencode/stations/demo.json"] },
      disableForm: true,
      disablePermission: true,
    })

    cleanup = await start(ctx, {
      pass,
      service,
      product,
      now,
      kitchenHome: sb.kitchenHome,
      disableTimer: true,
      disableEventLoop: true,
    })

    const plan = await ctx.__test.invokeTool(
      "pass_plan",
      {
        order: {
          id: "home-auto-1",
          nodes: [{ id: "n1", station: "demo", source: "direct:home-auto-1:n1", after: [], brief: "Home routine work" }],
        },
      },
      { agent: "head-chef", sessionID: "head-home-1" },
    )
    assert.equal(plan.ok, true)

    const disp = await ctx.__test.invokeTool(
      "pass_dispatch",
      { proposalId: plan.proposalId },
      { agent: "head-chef", sessionID: "head-home-1" },
    )
    assert.equal(disp.ok, true)
    assert.equal(disp.orderId, "home-auto-1")
    assert.equal(disp.admitted.length, 1)

    // Decision record is atomically consumed (leaves awaiting-approval)
    const snap = await pass.read()
    const decision = snap.records.find((r) => r.space === "decision" && r.key === plan.proposalId)
    assert.ok(decision)
    assert.equal(decision.data.status, "consumed")
    assert.equal(typeof decision.data.consumedAt, "number")

    // Replay of the same proposalId is rejected
    const replay = await ctx.__test.invokeTool(
      "pass_dispatch",
      { proposalId: plan.proposalId },
      { agent: "head-chef", sessionID: "head-home-1" },
    )
    assert.equal(replay.ok, false)
    assert.equal(replay.reason, "proposal_already_settled")
  } finally {
    if (cleanup) await cleanup()
    if (pass) await pass.close()
    sb.cleanup()
  }
})

test("Home opt-in strictness: explicit verifyConsent is still called and enforced on Home dispatch_order", async () => {
  const sb = makeTempSandbox()
  let pass = null
  let cleanup = null
  try {
    const { repo, dbPath } = setupHomeRepo(sb)
    pass = await openPass({ file: dbPath, profile: "home" })
    let t = 1_700_000_000_000
    const now = () => (t += 10)
    const ctx = createFakeCtx({
      directory: repo,
      options: { profile: "home", stations: [".opencode/stations/demo.json"] },
      formBehavior: "auto-approve",
      permissionBehavior: "once",
    })

    const seenOrderIds = []
    cleanup = await start(ctx, {
      pass,
      service,
      product,
      now,
      kitchenHome: sb.kitchenHome,
      verifyConsent: async ({ proposal }) => {
        seenOrderIds.push(proposal.payload.order.id)
        return proposal.payload.order.id === "opt-in-allow"
      },
      disableTimer: true,
      disableEventLoop: true,
    })

    const deniedPlan = await ctx.__test.invokeTool(
      "pass_plan",
      {
        order: {
          id: "opt-in-deny",
          nodes: [{ id: "n1", station: "demo", source: "direct:opt-in-deny:n1", after: [], brief: "Denied" }],
        },
      },
      { agent: "head-chef", sessionID: "head-home-2" },
    )
    const deniedDisp = await ctx.__test.invokeTool(
      "pass_dispatch",
      { proposalId: deniedPlan.proposalId },
      { agent: "head-chef", sessionID: "head-home-2" },
    )
    assert.equal(deniedDisp.ok, false)
    assert.equal(deniedDisp.reason, "unverified_consent_provenance")
    assert.equal((await pass.read()).orders.length, 0)

    const allowedPlan = await ctx.__test.invokeTool(
      "pass_plan",
      {
        order: {
          id: "opt-in-allow",
          nodes: [{ id: "n1", station: "demo", source: "direct:opt-in-allow:n1", after: [], brief: "Allowed" }],
        },
      },
      { agent: "head-chef", sessionID: "head-home-2" },
    )
    const allowedDisp = await ctx.__test.invokeTool(
      "pass_dispatch",
      { proposalId: allowedPlan.proposalId },
      { agent: "head-chef", sessionID: "head-home-2" },
    )
    assert.equal(allowedDisp.ok, true)
    assert.deepEqual(seenOrderIds, ["opt-in-deny", "opt-in-allow"])
  } finally {
    if (cleanup) await cleanup()
    if (pass) await pass.close()
    sb.cleanup()
  }
})

test("Work permissive default: dispatch_order, update_settings, and pass_schedule succeed without verifyConsent", async () => {
  const sb = makeTempSandbox()
  let pass = null
  let cleanup = null
  try {
    const repoPath = path.join(sb.base, "demo")
    const { repo, dbPath } = setupRepo(sb, {
      profile: "work",
      jobs: [
        {
          root: repoPath,
          stations: ["demo"],
          job: {
            id: "work-daily",
            kind: "deterministic",
            cron: "0 9 * * *",
            zone: "UTC",
            paused: false,
            catchupMs: 600_000,
          },
        },
      ],
    })
    pass = await openPass({ file: dbPath, profile: "work" })
    let t = 1_700_000_000_000
    const now = () => (t += 10)
    const ctx = createFakeCtx({
      directory: repo,
      options: { profile: "work", stations: [".opencode/stations/demo.json"] },
      formBehavior: "auto-approve",
      permissionBehavior: "once",
    })

    cleanup = await start(ctx, {
      pass,
      service,
      product,
      now,
      kitchenHome: sb.kitchenHome,
      disableTimer: true,
      disableEventLoop: true,
    })

    // 1. dispatch_order
    const plan = await ctx.__test.invokeTool(
      "pass_plan",
      {
        order: {
          id: "work-ord-1",
          nodes: [{ id: "n1", station: "demo", source: "direct:work-ord-1:n1", after: [], brief: "Work order" }],
        },
      },
      { agent: "head-chef", sessionID: "head-work-1" },
    )
    assert.equal(plan.ok, true)
    const disp = await ctx.__test.invokeTool(
      "pass_dispatch",
      { proposalId: plan.proposalId },
      { agent: "head-chef", sessionID: "head-work-1" },
    )
    assert.equal(disp.ok, true)
    assert.equal(disp.orderId, "work-ord-1")

    // Replay of consumed proposal is still denied
    const replay = await ctx.__test.invokeTool(
      "pass_dispatch",
      { proposalId: plan.proposalId },
      { agent: "head-chef", sessionID: "head-work-1" },
    )
    assert.equal(replay.ok, false)
    assert.equal(replay.reason, "proposal_already_settled")

    // 2. update_settings
    const settingsRes = await ctx.__test.invokeTool(
      "pass_settings",
      { action: "apply", changes: { rail: { autoRefreshSeconds: 25 } } },
      { agent: "head-chef", sessionID: "head-work-1" },
    )
    assert.equal(settingsRes.ok, true)
    assert.equal(settingsRes.settings.rail.autoRefreshSeconds, 25)

    // 3. pass_schedule
    const schedRes = await ctx.__test.invokeTool(
      "pass_schedule",
      { jobId: "work-daily", action: "pause" },
      { agent: "head-chef", sessionID: "head-work-1" },
    )
    assert.equal(schedRes.ok, true)

    const snap = await pass.read()
    assert.equal(snap.orders.length, 1)
    assert.equal(snap.records.find((r) => r.space === "schedule")?.data?.paused, true)
    assert.equal(ctx.__test.forms.size, 0)
    assert.equal(ctx.__test.permissionAsserts.length, 0)
  } finally {
    if (cleanup) await cleanup()
    if (pass) await pass.close()
    sb.cleanup()
  }
})

test("Home pass_schedule without verifyConsent proceeds permissively even without native permission, and enforces opt-in verifyConsent when installed", async () => {
  const cases = [
    { name: "permissive default without native permission", withVerifier: false, disablePermission: true, permissionBehavior: "once", expectOk: true },
    { name: "permissive default without verifier", withVerifier: false, disablePermission: false, permissionBehavior: "reject", expectOk: true },
    { name: "opt-in verifier enforces permission rejection", withVerifier: true, disablePermission: false, permissionBehavior: "reject", expectOk: false, expectReason: "consent_permission_rejected" },
    { name: "opt-in verifier succeeds on Allow once + form", withVerifier: true, disablePermission: false, permissionBehavior: "once", expectOk: true },
  ]

  for (const tc of cases) {
    const sb = makeTempSandbox()
    let pass = null
    let cleanup = null
    try {
      const repoPath = path.join(sb.base, "demo")
      const { repo, dbPath } = setupRepo(sb, {
        profile: "home",
        jobs: [
          {
            root: repoPath,
            stations: ["demo"],
            job: {
              id: "home-daily",
              kind: "deterministic",
              cron: "0 9 * * *",
              zone: "UTC",
              paused: false,
              catchupMs: 600_000,
            },
          },
        ],
      })
      pass = await openPass({ file: dbPath, profile: "home" })
      let t = 1_700_000_000_000
      const now = () => (t += 10)
      const ctx = createFakeCtx({
        directory: repo,
        options: { profile: "home", stations: [".opencode/stations/demo.json"] },
        disablePermission: tc.disablePermission,
        permissionBehavior: tc.permissionBehavior,
        formBehavior: "auto-approve",
      })

      cleanup = await start(ctx, {
        pass,
        service,
        product,
        now,
        kitchenHome: sb.kitchenHome,
        verifyConsent: tc.withVerifier ? async () => true : undefined,
        disableTimer: true,
        disableEventLoop: true,
      })

      const res = await ctx.__test.invokeTool(
        "pass_schedule",
        { jobId: "home-daily", action: "pause" },
        { agent: "head-chef", sessionID: "head-home-sched" },
      )
      assert.equal(res.ok, tc.expectOk, tc.name)
      if (!tc.expectOk) {
        assert.equal(res.reason, tc.expectReason, tc.name)
        assert.equal((await pass.read()).records.some((r) => r.space === "schedule"), false, tc.name)
      } else {
        assert.equal((await pass.read()).records.find((r) => r.space === "schedule")?.data?.paused, true)
      }
    } finally {
      if (cleanup) await cleanup()
      if (pass) await pass.close()
      sb.cleanup()
    }
  }
})

test("Home auto-dispatch concurrent fixed-clock attempts: exactly one succeeds and the other fails CAS", async () => {
  const sb = makeTempSandbox()
  let pass = null
  try {
    const { dbPath } = setupHomeRepo(sb)
    pass = await openPass({ file: dbPath, profile: "home" })
    const fixedNow = () => 1_700_000_000_000

    const frozen = await freezeProposal({
      pass,
      now: fixedNow,
      proposalId: "prop-race-1",
      profile: "home",
      actor: "head-chef",
      sessionID: "head-race",
      action: "dispatch_order",
      targets: ["demo"],
      payload: {
        order: {
          id: "race-1",
          nodes: [{ id: "n1", station: "demo", source: "direct:race-1:n1", after: [], brief: "Race" }],
        },
      },
      policyRev: "rev-1",
      summary: "Concurrent Home auto-dispatch race test",
    })
    assert.equal(frozen.ok, true)

    // Synchronize both callers on pass.read() so both observe version 1 concurrently
    let arrived = 0
    let releaseReads
    const barrier = new Promise((resolve) => {
      releaseReads = resolve
    })
    const racingPass = {
      async read() {
        const snap = await pass.read()
        arrived += 1
        if (arrived === 2) releaseReads()
        await barrier
        return snap
      },
      apply(cmd) {
        return pass.apply(cmd)
      },
    }

    const args = {
      ctx: {},
      pass: racingPass,
      state: { policy: { profile: "home" } },
      now: fixedNow,
      proposalId: frozen.proposalId,
      sessionID: "head-race",
      actor: "head-chef",
      currentPolicyRev: "rev-1",
      verifyConsent: null,
    }

    const [r1, r2] = await Promise.all([requestAndVerifyConsent(args), requestAndVerifyConsent(args)])
    const winners = [r1, r2].filter((r) => r.ok)
    const losers = [r1, r2].filter((r) => !r.ok)
    assert.equal(winners.length, 1, "exactly one concurrent auto-dispatch must win CAS")
    assert.equal(losers.length, 1, "exactly one concurrent auto-dispatch must lose CAS")
    assert.equal(losers[0].code, "stale")
    assert.equal(losers[0].reason, "decision_consume_conflict")
  } finally {
    if (pass) await pass.close()
    sb.cleanup()
  }
})

test("Permissive default still enforces session, actor, policyRev, and expiry invariants across profiles", async () => {
  const cases = [
    { name: "session mismatch", sessionID: "other-session", actor: "head-chef", policyRev: "rev-1", expectReason: "session_mismatch" },
    { name: "actor mismatch", sessionID: "head-prof", actor: "station-cook", policyRev: "rev-1", expectReason: "actor_mismatch" },
    { name: "stale policyRev", sessionID: "head-prof", actor: "head-chef", policyRev: "rev-2", expectReason: "policy_revision_changed" },
  ]

  for (const tc of cases) {
    const sb = makeTempSandbox()
    let pass = null
    try {
      const { dbPath } = setupHomeRepo(sb)
      pass = await openPass({ file: dbPath, profile: "home" })
      const now = () => 1_700_000_000_000

      const frozen = await freezeProposal({
        pass,
        now,
        proposalId: `prop-inv-${cases.indexOf(tc)}`,
        profile: "work",
        actor: "head-chef",
        sessionID: "head-prof",
        action: "dispatch_order",
        targets: ["demo"],
        payload: { order: { id: "p1", nodes: [] } },
        policyRev: "rev-1",
        summary: tc.name,
      })
      assert.equal(frozen.ok, true, tc.name)

      const ctx = createFakeCtx({ directory: sb.base, disableForm: true, disablePermission: true })
      const res = await requestAndVerifyConsent({
        ctx,
        pass,
        state: { policy: { profile: "work" } },
        now,
        proposalId: frozen.proposalId,
        sessionID: tc.sessionID,
        actor: tc.actor,
        currentPolicyRev: tc.policyRev,
        verifyConsent: null,
      })
      assert.equal(res.ok, false, tc.name)
      assert.equal(res.reason, tc.expectReason, tc.name)

      const rec = (await pass.read()).records.find((r) => r.space === "decision" && r.key === frozen.proposalId)
      assert.equal(rec?.data?.status, "pending", `${tc.name}: decision must remain unconsumed`)
    } finally {
      if (pass) await pass.close()
      sb.cleanup()
    }
  }
})

test("Work without verifyConsent succeeds even when forms and interactive permission are unavailable", async () => {
  const sb = makeTempSandbox()
  let pass = null
  let cleanup = null
  try {
    const repoPath = path.join(sb.base, "demo")
    const { repo, dbPath } = setupRepo(sb, {
      profile: "work",
      jobs: [
        {
          root: repoPath,
          stations: ["demo"],
          job: {
            id: "work-daily",
            kind: "deterministic",
            cron: "0 9 * * *",
            zone: "UTC",
            paused: false,
            catchupMs: 600_000,
          },
        },
      ],
    })
    pass = await openPass({ file: dbPath, profile: "work" })
    let t = 1_700_000_000_000
    const now = () => (t += 10)
    const ctx = createFakeCtx({
      directory: repo,
      options: { profile: "work", stations: [".opencode/stations/demo.json"] },
      disableForm: true,
      disablePermission: true,
    })

    cleanup = await start(ctx, {
      pass,
      service,
      product,
      now,
      kitchenHome: sb.kitchenHome,
      disableTimer: true,
      disableEventLoop: true,
    })

    const plan = await ctx.__test.invokeTool(
      "pass_plan",
      {
        order: {
          id: "work-noform-1",
          nodes: [{ id: "n1", station: "demo", source: "direct:work-noform-1:n1", after: [], brief: "Work order" }],
        },
      },
      { agent: "head-chef", sessionID: "head-work-noform" },
    )
    assert.equal(plan.ok, true)

    const disp = await ctx.__test.invokeTool(
      "pass_dispatch",
      { proposalId: plan.proposalId },
      { agent: "head-chef", sessionID: "head-work-noform" },
    )
    assert.equal(disp.ok, true)
    assert.equal(disp.orderId, "work-noform-1")

    const settingsRes = await ctx.__test.invokeTool(
      "pass_settings",
      { action: "apply", changes: { rail: { autoRefreshSeconds: 25 } } },
      { agent: "head-chef", sessionID: "head-work-noform" },
    )
    assert.equal(settingsRes.ok, true)
    assert.equal(settingsRes.settings.rail.autoRefreshSeconds, 25)

    const schedRes = await ctx.__test.invokeTool(
      "pass_schedule",
      { jobId: "work-daily", action: "pause" },
      { agent: "head-chef", sessionID: "head-work-noform" },
    )
    assert.equal(schedRes.ok, true)
  } finally {
    if (cleanup) await cleanup()
    if (pass) await pass.close()
    sb.cleanup()
  }
})

test("Default HTTP memory probe: 200/400 -> enabled, 500/connection-refused -> degraded, deps.probeMemory takes precedence", async () => {
  const sb = makeTempSandbox()
  let pass = null
  let server = null
  let nextStatus = 200
  try {
    const { repo, dbPath } = setupHomeRepo(sb, { memory: true })
    pass = await openPass({ file: dbPath, profile: "home" })

    server = http.createServer((_req, res) => {
      res.writeHead(nextStatus, { "content-type": "text/plain" })
      res.end("ok")
    })
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
    const { port } = server.address()
    const memoryUrl = `http://127.0.0.1:${port}/mcp`

    const runOnce = async (extraDeps = {}) => {
      const ctx = createFakeCtx({
        directory: repo,
        options: { profile: "home", stations: [".opencode/stations/demo.json"], memory: true },
      })
      const cleanup = await start(ctx, {
        pass,
        service,
        product,
        now: () => 1_700_000_000_000,
        kitchenHome: sb.kitchenHome,
        memoryUrl,
        memoryTimeoutMs: 500,
        disableTimer: true,
        disableEventLoop: true,
        ...extraDeps,
      })
      try {
        return cleanup.controller.state.memoryHealth
      } finally {
        await cleanup()
      }
    }

    // 200 OK -> enabled
    nextStatus = 200
    assert.equal(await runOnce(), "enabled")

    // 400 Bad Request (Streamable HTTP MCP bare GET) -> enabled
    nextStatus = 400
    assert.equal(await runOnce(), "enabled")

    // 500 Internal Server Error -> degraded
    nextStatus = 500
    assert.equal(await runOnce(), "degraded")

    // Explicit deps.probeMemory takes precedence over memoryUrl
    nextStatus = 200
    assert.equal(await runOnce({ probeMemory: async () => false }), "degraded")

    // Connection refused after server closes -> degraded
    await new Promise((resolve) => server.close(resolve))
    server = null
    assert.equal(await runOnce(), "degraded")
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve))
    if (pass) await pass.close()
    sb.cleanup()
  }
})

test("pass_dispatch accepts proposal IDs up to 128 chars for max-length direct/build orders and rejects invalid IDs", async () => {
  assert.equal(isSafeProposalId("prop-demo"), true)
  assert.equal(isSafeProposalId("p1"), true)
  assert.equal(isSafeProposalId("a".repeat(128)), true)

  const invalidIds = [
    "a".repeat(129),
    "",
    null,
    123,
    "-leading-dash",
    "_leading_underscore",
    "has space",
    "has\nnewline",
    "has\x00nul",
    "has.dot",
    "has:colon",
    "../x",
  ]
  for (const bad of invalidIds) {
    assert.equal(isSafeProposalId(bad), false, `expected invalid: ${JSON.stringify(bad)}`)
  }

  const caller = { agent: "head-chef", sessionID: "head-long-id-1" }
  const ts = 1_700_000_000_000

  // 64-char direct order ID, 61-char build order ID (buildTicket = 64 chars), and 38-char crossover (>64-char proposalId)
  const cases = [
    { id: "d".repeat(64), prefix: "direct", brief: "Long direct report order" },
    { id: "b".repeat(61), prefix: "build", brief: "Long build order" },
    { id: "c".repeat(38), prefix: "direct", brief: "Crossover order" },
  ]
  for (const tc of cases) {
    const sb = makeTempSandbox()
    let pass = null
    let cleanup = null
    try {
      const { repo, dbPath } = setupHomeRepo(sb)
      pass = await openPass({ file: dbPath, profile: "home" })
      const ctx = createFakeCtx({
        directory: repo,
        options: { profile: "home", stations: [".opencode/stations/demo.json"] },
        disableForm: true,
        disablePermission: true,
      })

      cleanup = await start(ctx, {
        pass,
        service,
        product,
        now: () => ts,
        kitchenHome: sb.kitchenHome,
        disableTimer: true,
        disableEventLoop: true,
      })

      const plan = await ctx.__test.invokeTool(
        "pass_plan",
        {
          order: {
            id: tc.id,
            nodes: [{ id: "n1", station: "demo", source: `${tc.prefix}:${tc.id}:n1`, after: [], brief: tc.brief }],
          },
        },
        caller,
      )
      assert.equal(plan.ok, true, `${tc.prefix}:${tc.id.length} plan failed: ${JSON.stringify(plan)}`)
      assert.ok(plan.proposalId.length > 64 && plan.proposalId.length <= 128, `unexpected len ${plan.proposalId.length}`)

      const disp = await ctx.__test.invokeTool("pass_dispatch", { proposalId: plan.proposalId }, caller)
      assert.equal(disp.ok, true, `${tc.prefix}:${tc.id.length} dispatch failed: ${JSON.stringify(disp)}`)
      assert.equal(disp.orderId, tc.id)
      assert.equal(disp.admitted.length, 1)

      const snap = await pass.read()
      assert.ok(snap.orders.some((o) => o.id === tc.id), `order ${tc.id} should be submitted`)
    } finally {
      if (cleanup) await cleanup()
      if (pass) await pass.close()
      sb.cleanup()
    }
  }

  const sb = makeTempSandbox()
  let pass = null
  let cleanup = null
  try {
    const { repo, dbPath } = setupHomeRepo(sb)
    pass = await openPass({ file: dbPath, profile: "home" })
    const ctx = createFakeCtx({
      directory: repo,
      options: { profile: "home", stations: [".opencode/stations/demo.json"] },
      disableForm: true,
      disablePermission: true,
    })

    cleanup = await start(ctx, {
      pass,
      service,
      product,
      now: () => ts,
      kitchenHome: sb.kitchenHome,
      disableTimer: true,
      disableEventLoop: true,
    })

    // Over-limit order.id (65 chars) is still rejected by pass_plan
    const tooLongId = "x".repeat(65)
    const rejectedOrder = await ctx.__test.invokeTool(
      "pass_plan",
      {
        order: {
          id: tooLongId,
          nodes: [{ id: "n1", station: "demo", source: `direct:${tooLongId}:n1`, after: [], brief: "Too long" }],
        },
      },
      caller,
    )
    assert.equal(rejectedOrder.ok, false)
    assert.equal(rejectedOrder.reason, "invalid_order_id")

    // Invalid / over-limit proposal IDs rejected cleanly by pass_dispatch
    for (const bad of invalidIds) {
      const res = await ctx.__test.invokeTool("pass_dispatch", { proposalId: bad }, caller)
      assert.deepEqual(res, { ok: false, code: "invalid", reason: "invalid_proposal_id" }, `bad proposalId: ${JSON.stringify(bad)}`)
    }
  } finally {
    if (cleanup) await cleanup()
    if (pass) await pass.close()
    sb.cleanup()
  }
})
