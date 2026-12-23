import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import { openPass } from "../../src/pass/index.js"
import * as service from "../../src/service/index.js"
import * as product from "../../src/product/index.js"
import { start } from "../../src/host/index.js"
import {
  createDemoManifest,
  createFakeCtx,
  makeTempSandbox,
  writePrivatePolicy,
  writeStationManifest,
} from "./helpers.mjs"

function setupHomeRepo(sb, { memory = false } = {}) {
  const repo = path.join(sb.base, "demo")
  fs.mkdirSync(repo, { recursive: true })
  writeStationManifest(repo, ".opencode/stations/demo.json", createDemoManifest("demo", repo))
  const policy = {
    version: 1,
    profile: "home",
    headRoot: repo,
    mode: "observe",
    memory,
    locations: [
      {
        root: repo,
        stations: [
          { id: "demo", manifest: ".opencode/stations/demo.json", forgeRepo: "example/demo", jiraSite: null, legacy: {} },
        ],
      },
    ],
    jobs: [],
    catalog: [],
    jiraReadTools: [],
    slack: { enabled: false, team: null, channels: [] },
  }
  writePrivatePolicy(sb.kitchenHome, "home", policy)
  return { repo, dbPath: path.join(sb.kitchenHome, "escoffier", "home", "pass.sqlite") }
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
    const sous = agents.find((a) => a.id === "sous-chef")
    const aboyeur = agents.find((a) => a.id === "aboyeur-jira")

    assert.ok(head && sous && aboyeur)
    assert.equal(cleanup.controller.state.enabledAgents["head-chef"], true)
    assert.equal(cleanup.controller.state.enabledAgents["sous-chef"], true)
    assert.equal(cleanup.controller.state.enabledAgents["aboyeur-jira"], true)

    // Context hook strips shell/edit/execute/MCP from head-chef and strips ALL tools from sous-chef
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
      pass_intake_report: {},
      pass_report: {},
      subagent: {},
    }

    const headTools = ctx.__test.runContextHooks("head-chef", sampleTools)
    assert.deepEqual(
      Object.keys(headTools).sort(),
      ["pass_briefing", "pass_dispatch", "pass_plan", "pass_schedule", "pass_settings", "pass_status", "subagent"],
    )

    const sousTools = ctx.__test.runContextHooks("sous-chef", sampleTools)
    assert.deepEqual(Object.keys(sousTools), [])

    const aboyeurTools = ctx.__test.runContextHooks("aboyeur-jira", sampleTools)
    assert.deepEqual(Object.keys(aboyeurTools).sort(), ["jira_search_issues", "pass_intake_report"])

    // execute.before denies unauthorized shell, MCP writes, arbitrary delegation, and cross-agent pass tools
    await assert.rejects(
      () => ctx.__test.invokeTool("shell", { command: "id" }, { agent: "head-chef", sessionID: "s1" }),
      /Denied/,
    )
    await assert.rejects(
      () => ctx.__test.invokeTool("subagent", { agent: "build" }, { agent: "head-chef", sessionID: "s1" }),
      /only delegate to sous-chef/,
    )
    await assert.rejects(
      () => ctx.__test.invokeTool("pass_status", {}, { agent: "sous-chef", sessionID: "s2" }),
      /zero tool permissions/,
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
    { name: "missing permission without verifier", disablePermission: true, noVerifier: true, expectReason: "trusted_consent_unavailable" },
    { name: "scripted once plus digest without verifier", noVerifier: true, expectReason: "trusted_consent_unavailable" },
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
      const { repo, dbPath } = setupHomeRepo(sb)
      pass = await openPass({ file: dbPath, profile: "home" })
      let t = 1_700_000_000_000
      const now = () => (t += 10)
      const ctx = createFakeCtx({
        directory: repo,
        options: { profile: "home", stations: [".opencode/stations/demo.json"] },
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
      disableTimer: true,
      disableEventLoop: true,
    })

    const plan = await ctx.__test.invokeTool(
      "pass_plan",
      {
        order: {
          id: "o1",
          nodes: [{ id: "n1", station: "demo", source: "direct:o1:n1", after: [], brief: "Check cart" }],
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

    const order2 = {
      id: "o2",
      nodes: [{ id: "n2", station: "demo", source: "direct:o2:n2", after: [], brief: "Second" }],
    }
    assert.ok((await pass.apply({ type: "submit", id: "submit:o2", now: now(), order: order2 })).ok)
    // Finish & release o1 first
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

    // Tick admits o2 and attempts dispatch -> MUST refuse switched root and NOT send second prompt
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
