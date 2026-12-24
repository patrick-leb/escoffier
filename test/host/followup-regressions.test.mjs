import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import { openPass } from "../../src/pass/index.js"
import * as service from "../../src/service/index.js"
import * as product from "../../src/product/index.js"
import { start } from "../../src/host/index.js"
import { revalidateBoundRoot } from "../../src/host/sessions.js"
import {
  createDemoManifest,
  createFakeCtx,
  makeTempSandbox,
  writePrivatePolicy,
  writeStationManifest,
} from "./helpers.mjs"

function setupDeterministicJobEnv(sb, { profile = "home" } = {}) {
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
  writePrivatePolicy(sb.kitchenHome, profile, {
    version: 1,
    profile,
    headRoot: repo,
    mode: "observe",
    memory: false,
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
    jobs: [
      {
        root: repo,
        stations: ["demo"],
        job: {
          id: "poll-home",
          kind: "deterministic",
          cron: "*/5 * * * *",
          zone: "UTC",
          paused: false,
          catchupMs: 600_000,
        },
      },
    ],
    catalog: [],
    jiraReadTools: [],
    slack: { enabled: false, team: null, channels: [] },
  })
  return { repo, dbPath: path.join(sb.kitchenHome, "escoffier", profile, "pass.sqlite") }
}

test("Regression: missing deterministic handler fails closed as unsupported_job_handler and NEVER records lastSuccess", async () => {
  const sb = makeTempSandbox("escoffier-reg-nohandler-")
  let pass = null
  let cleanup = null
  try {
    const { repo, dbPath } = setupDeterministicJobEnv(sb)
    pass = await openPass({ file: dbPath, profile: "home" })
    let t = Date.UTC(2026, 5, 1, 10, 0, 0)
    const now = () => t

    const ctx = createFakeCtx({
      directory: repo,
      options: { profile: "home", stations: [".opencode/stations/demo.json"] },
    })

    // Intentionally supply NO jobHandlers / deterministicHandler
    cleanup = await start(ctx, {
      pass,
      service,
      product,
      now,
      kitchenHome: sb.kitchenHome,
      disableTimer: true,
      disableEventLoop: true,
    })

    // Initialize cursor at 10:00
    await cleanup.controller.worker.tick()
    // Advance to 10:05 -> enqueues & executes job -> MUST fail closed
    t = Date.UTC(2026, 5, 1, 10, 5, 0)
    const res = await cleanup.controller.worker.tick()
    assert.equal(res.jobs.length, 1)
    assert.equal(res.jobs[0].ok, false)
    assert.equal(res.jobs[0].state, "failed")
    assert.equal(res.jobs[0].reason, "unsupported_job_handler")

    const snap = await pass.read()
    const sched = snap.records.find((r) => r.space === "schedule" && r.key === "poll-home")
    assert.equal(sched.data.lastSuccess, null, "unsupported handler must NEVER set lastSuccess")
    assert.equal(sched.data.lastError, "unsupported_job_handler")

    const jobTask = snap.tasks.find((task) => task.kind === "job" && task.target === "poll-home")
    assert.equal(jobTask.state, "failed")
    assert.equal(jobTask.result.reason, "unsupported_job_handler")

    const jobRun = snap.records.find((r) => r.space === "jobrun" && r.key === "poll-home")
    assert.equal(jobRun.data.active, false)
    assert.equal(jobRun.data.status, "failed")
  } finally {
    if (cleanup) await cleanup()
    if (pass) await pass.close()
    sb.cleanup()
  }
})

test("Regression: deterministic handler returning { ok: false } settles failed and NEVER records lastSuccess", async () => {
  const sb = makeTempSandbox("escoffier-reg-notok-")
  let pass = null
  let cleanup = null
  try {
    const { repo, dbPath } = setupDeterministicJobEnv(sb)
    pass = await openPass({ file: dbPath, profile: "home" })
    let t = Date.UTC(2026, 5, 1, 10, 0, 0)
    const now = () => t

    const ctx = createFakeCtx({
      directory: repo,
      options: { profile: "home", stations: [".opencode/stations/demo.json"] },
    })

    cleanup = await start(ctx, {
      pass,
      service,
      product,
      now,
      kitchenHome: sb.kitchenHome,
      disableTimer: true,
      disableEventLoop: true,
      jobHandlers: {
        "poll-home": async () => ({ ok: false, reason: "incomplete_forge_page" }),
      },
    })

    await cleanup.controller.worker.tick()
    t = Date.UTC(2026, 5, 1, 10, 5, 0)
    const res = await cleanup.controller.worker.tick()
    assert.equal(res.jobs.length, 1)
    assert.equal(res.jobs[0].ok, false)
    assert.equal(res.jobs[0].state, "failed")
    assert.equal(res.jobs[0].reason, "incomplete_forge_page")

    const snap = await pass.read()
    const sched = snap.records.find((r) => r.space === "schedule" && r.key === "poll-home")
    assert.equal(sched.data.lastSuccess, null, "ok:false handler must NEVER set lastSuccess")
    assert.equal(sched.data.lastError, "incomplete_forge_page")
    const jobTask = snap.tasks.find((task) => task.kind === "job" && task.target === "poll-home")
    assert.equal(jobTask.state, "failed")
  } finally {
    if (cleanup) await cleanup()
    if (pass) await pass.close()
    sb.cleanup()
  }
})

test("Regression: scripted once and digest are insufficient; require independent attestation", async () => {
  // 1. On Work, even a fully scriptable permission and form cannot replace the verifier.
  const sb1 = makeTempSandbox("escoffier-reg-shortdigest-")
  let pass1 = null
  let cleanup1 = null
  try {
    const { repo, dbPath } = setupDeterministicJobEnv(sb1, { profile: "work" })
    pass1 = await openPass({ file: dbPath, profile: "work" })
    let t = 1_700_000_000_000
    const now = () => (t += 10)
    const ctx = createFakeCtx({
      directory: repo,
      options: { profile: "work", stations: [".opencode/stations/demo.json"] },
      formBehavior: "short-digest",
      permissionBehavior: "once",
    })
    cleanup1 = await start(ctx, {
      pass: pass1,
      service,
      product,
      now,
      kitchenHome: sb1.kitchenHome,
      disableTimer: true,
      disableEventLoop: true,
    })

    const plan = await ctx.__test.invokeTool(
      "pass_plan",
      {
        order: {
          id: "short1",
          nodes: [{ id: "n1", station: "demo", source: "direct:short1:n1", after: [], brief: "Report only" }],
        },
      },
      { agent: "head-chef", sessionID: "head-1" },
    )
    assert.equal(plan.ok, true)

    const disp = await ctx.__test.invokeTool(
      "pass_dispatch",
      { proposalId: plan.proposalId },
      { agent: "head-chef", sessionID: "head-1" },
    )
    assert.equal(disp.ok, false)
    assert.equal(disp.reason, "trusted_consent_unavailable")
    assert.equal((await pass1.read()).orders.length, 0)
  } finally {
    if (cleanup1) await cleanup1()
    if (pass1) await pass1.close()
    sb1.cleanup()
  }

  // 2. Only a literal true attests to the exact frozen proposal.
  for (const verdict of [false, undefined, { verified: true }, true]) {
    const sb2 = makeTempSandbox("escoffier-reg-oob-")
    let pass2 = null
    let cleanup2 = null
    try {
      const { repo, dbPath } = setupDeterministicJobEnv(sb2)
      pass2 = await openPass({ file: dbPath, profile: "home" })
      let t = 1_700_000_000_000
      const now = () => (t += 10)
      const ctx = createFakeCtx({
        directory: repo,
        options: { profile: "home", stations: [".opencode/stations/demo.json"] },
        formBehavior: "short-digest",
        disablePermission: true, // Out-of-band verifier works without permission.assert
      })
      cleanup2 = await start(ctx, {
        pass: pass2,
        service,
        product,
        now,
        kitchenHome: sb2.kitchenHome,
        disableTimer: true,
        disableEventLoop: true,
        verifyConsent: async ({ proposal }) => {
          assert.ok(Object.isFrozen(proposal.payload.order.nodes[0]))
          assert.equal(proposal.payload.order.id, "oob1")
          return verdict
        },
      })

      const plan = await ctx.__test.invokeTool(
        "pass_plan",
        {
          order: {
            id: "oob1",
            nodes: [{ id: "n1", station: "demo", source: "direct:oob1:n1", after: [], brief: "OOB test" }],
          },
        },
        { agent: "head-chef", sessionID: "head-1" },
      )
      const disp = await ctx.__test.invokeTool(
        "pass_dispatch",
        { proposalId: plan.proposalId },
        { agent: "head-chef", sessionID: "head-1" },
      )
      if (verdict === true) {
        assert.equal(disp.ok, true)
      } else {
        assert.equal(disp.ok, false)
        assert.equal(disp.reason, "unverified_consent_provenance")
        const snap = await pass2.read()
        assert.equal(snap.orders.length, 0)
      }
    } finally {
      if (cleanup2) await cleanup2()
      if (pass2) await pass2.close()
      sb2.cleanup()
    }
  }
})

test("Regression: revalidateBoundRoot fails closed on missing Session.Info location.directory, missing agent, or metadata mismatch", async () => {
  const binding = {
    key: "demo",
    profile: "home",
    root: "/tmp/repo-demo",
    agent: "chef-de-partie",
    sessionID: "ses_1",
  }

  // Missing location.directory -> fail closed
  const noLoc = await revalidateBoundRoot({
    ctx: { session: { get: async () => ({ id: "ses_1", agent: "chef-de-partie" }) } },
    binding,
    expectedRoot: "/tmp/repo-demo",
    expectedAgent: "chef-de-partie",
  })
  assert.equal(noLoc.ok, false)
  assert.equal(noLoc.reason, "bound_session_wrong_location")

  // Missing agent -> fail closed
  const noAgent = await revalidateBoundRoot({
    ctx: { session: { get: async () => ({ id: "ses_1", location: { directory: "/tmp/repo-demo" } }) } },
    binding,
    expectedRoot: "/tmp/repo-demo",
    expectedAgent: "chef-de-partie",
  })
  assert.equal(noAgent.ok, false)
  assert.equal(noAgent.reason, "bound_session_switched_agent")

  // Mismatched metadata.escoffierBinding -> fail closed
  const badMeta = await revalidateBoundRoot({
    ctx: {
      session: {
        get: async () => ({
          id: "ses_1",
          location: { directory: "/tmp/repo-demo" },
          agent: "chef-de-partie",
          metadata: { escoffierBinding: "other-station", escoffierProfile: "home" },
        }),
      },
    },
    binding,
    expectedRoot: "/tmp/repo-demo",
    expectedAgent: "chef-de-partie",
  })
  assert.equal(badMeta.ok, false)
  assert.equal(badMeta.reason, "bound_session_metadata_binding_mismatch")

  // Valid native Session.Info -> ok
  const valid = await revalidateBoundRoot({
    ctx: {
      session: {
        get: async () => ({
          id: "ses_1",
          location: { directory: "/tmp/repo-demo" },
          agent: "chef-de-partie",
          metadata: { escoffierBinding: "demo", escoffierProfile: "home" },
        }),
      },
    },
    binding,
    expectedRoot: "/tmp/repo-demo",
    expectedAgent: "chef-de-partie",
  })
  assert.equal(valid.ok, true)
})

test("Regression: Slack ask escalation and Work Jira pass_intake_report validate cleanly against real Pass", async () => {
  const sb = makeTempSandbox("escoffier-reg-passshapes-")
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
    writePrivatePolicy(sb.kitchenHome, "work", {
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
            id: "jira-intake",
            kind: "agent",
            cron: "*/5 * * * *",
            zone: "UTC",
            paused: false,
            catchupMs: 600_000,
          },
        },
      ],
      catalog: [],
      jiraReadTools: ["jira_search_issues"],
      slack: { enabled: true, team: "T12345", channels: ["C11111"] },
    })

    pass = await openPass({
      file: path.join(sb.kitchenHome, "escoffier", "work", "pass.sqlite"),
      profile: "work",
    })
    let t = Date.UTC(2026, 5, 1, 10, 0, 0)
    const now = () => t

    const ctx = createFakeCtx({
      directory: repo,
      options: { profile: "work", stations: [".opencode/stations/billing.json"] },
    })
    cleanup = await start(ctx, {
      pass,
      verifyJiraScope: async ({ profile, tools, jql }) => profile === "work" &&
        tools.join() === "jira_search_issues" && jql === "project = PLAT AND status = 'Ready for Dev'",
      service,
      product,
      now,
      kitchenHome: sb.kitchenHome,
      disableTimer: true,
      disableEventLoop: true,
    })

    // 1. Slack ask (unverified fact) -> persists valid decision in real Pass & surfaces in pass_status without message content
    const askRes = await cleanup.controller.worker.handleSlackEvent(
      { team: "T12345", channel: "C11111", ts: "1700000000.000500", threadTs: null, bot: false },
      {
        publicOnly: true,
        metadata: async (team, id) => ({ team, id, type: "channel", private: false, shared: false }),
        read: async () => ({ topic: "release status" }),
        fact: async () => null, // unapproved/missing fact -> ask
        post: async () => {
          throw new Error("must not post on ask")
        },
        now,
      },
    )
    assert.equal(askRes.action, "ask")
    assert.equal(askRes.reason, "fact")

    const status = await ctx.__test.invokeTool("pass_status", {}, { agent: "head-chef", sessionID: "head-1" })
    const slackDec = status.pendingDecisions.find((d) => d.action === "slack_escalation")
    assert.ok(slackDec, "Slack ask must appear in pendingDecisions")
    assert.match(slackDec.id, /^slack:[0-9a-f]{64}$/)
    assert.equal(slackDec.reason, "fact")

    // 2. Work Jira intake: reject free-text revision with spaces, then accept valid report and update schedule.lastSuccess
    await cleanup.controller.worker.tick() // init cursor
    t = Date.UTC(2026, 5, 1, 10, 5, 0)
    await cleanup.controller.worker.tick() // dispatch aboyeur-jira

    const prompt = ctx.__test.prompts[0]
    const runId = prompt.metadata.escoffierRunId
    const aboyeurSesId = prompt.sessionID

    // Free-text revision rejected before writing to Pass
    const badRev = await ctx.__test.invokeTool(
      "pass_intake_report",
      {
        jobId: "jira-intake",
        runId,
        items: [{ source: "jira:jira.example.com:PLAT-7", provider: "jira", revision: "free text with spaces", eligible: true }],
      },
      { agent: "aboyeur-jira", sessionID: aboyeurSesId },
    )
    assert.equal(badRev.ok, false)
    assert.equal(badRev.reason, "invalid_intake_revision")

    // Valid report succeeds, persists candidate in Pass, unlocks jobrun, and records schedule.lastSuccess
    const okRep = await ctx.__test.invokeTool(
      "pass_intake_report",
      {
        jobId: "jira-intake",
        runId,
        items: [{ source: "jira:jira.example.com:PLAT-7", provider: "jira", revision: "2026-06-01T10:05:00Z", eligible: true }],
      },
      { agent: "aboyeur-jira", sessionID: aboyeurSesId },
    )
    assert.equal(okRep.ok, true)

    const snap = await pass.read()
    const cand = snap.records.find((r) => r.space === "candidate" && r.key === "jira:jira.example.com:PLAT-7")
    assert.ok(cand)
    assert.equal(cand.data.action, "observe")
    const sched = snap.records.find((r) => r.space === "schedule" && r.key === "jira-intake")
    assert.equal(sched.data.lastSuccess, t)
    assert.equal(sched.data.lastError, null)
  } finally {
    if (cleanup) await cleanup()
    if (pass) await pass.close()
    sb.cleanup()
  }
})
