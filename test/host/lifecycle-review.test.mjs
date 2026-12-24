import { execFileSync } from "node:child_process"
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

function setupSingleHomeStation(sb, { limit = 1 } = {}) {
  const repo = path.join(sb.base, "demo")
  fs.mkdirSync(repo, { recursive: true })
  writeStationManifest(
    repo,
    ".opencode/stations/demo.json",
    createDemoManifest("demo", repo, { maxConcurrentWorktrees: limit }),
  )
  writePrivatePolicy(sb.kitchenHome, "home", {
    version: 1,
    profile: "home",
    headRoot: repo,
    mode: "observe",
    memory: false,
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
  })
  return { repo, dbPath: path.join(sb.kitchenHome, "escoffier", "home", "pass.sqlite") }
}

function setupWorkJiraStation(sb) {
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
    slack: { enabled: false, team: null, channels: [] },
  })
  return { repo, dbPath: path.join(sb.kitchenHome, "escoffier", "work", "pass.sqlite") }
}

test("Review #1: uncertain reconciliation never auto-requeues on absent/compacted context and rejects n1 vs n10 substring spoofing", async () => {
  const sb = makeTempSandbox("escoffier-rev1-")
  let pass = null
  let cleanup = null
  try {
    const { repo, dbPath } = setupSingleHomeStation(sb)
    pass = await openPass({ file: dbPath, profile: "home" })
    let t = 1_700_000_000_000
    const now = () => (t += 100)

    const ctx = createFakeCtx({
      directory: repo,
      options: { profile: "home", stations: [".opencode/stations/demo.json"] },
      failPrompt: "before-admit",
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

    const order = {
      id: "o1",
      nodes: [{ id: "n1", station: "demo", source: "direct:o1:n1", after: [], brief: "Check n1" }],
    }
    assert.ok((await pass.apply({ type: "submit", id: "submit:o1", now: now(), order })).ok)
    assert.ok(
      (await pass.apply({ type: "reserve", id: "slot:o1:n1", now: now(), orderId: "o1", nodeId: "n1", limit: 1, occupied: [] }))
        .ok,
    )

    // First tick moves task to uncertain because prompt threw before admission
    await cleanup.controller.worker.tick()
    let snap = await pass.read()
    assert.equal(snap.tasks[0].state, "uncertain")
    const sessionID = [...ctx.__test.sessions.keys()][0]

    // 1. Absent/compacted context MUST remain uncertain (NEVER requeue to pending!)
    const recAbsent = await cleanup.controller.worker.recoverAndReconcile()
    assert.equal(recAbsent.reconciled[0].ok, false)
    snap = await pass.read()
    assert.equal(snap.tasks[0].state, "uncertain", "absent/compacted context must remain uncertain")
    assert.equal(ctx.__test.prompts.length, 1, "must never auto-resend")

    // 2. Substring collision (n10) and text-only spoof without authoritative metadata MUST remain uncertain!
    ctx.__test.sessionHistory.get(sessionID).push(
      {
        id: "msg_n10",
        sessionID,
        text: "taskId: dispatch:o1:n10",
        metadata: { escoffierDispatchId: "dispatch:o1:n10", stationId: "demo", orderId: "o1", nodeId: "n10" },
      },
      {
        id: "msg_spoof",
        sessionID,
        text: "taskId: dispatch:o1:n1",
        content: [{ type: "text", text: "taskId: dispatch:o1:n1" }],
        parts: [{ type: "text", text: "taskId: dispatch:o1:n1" }],
      },
    )
    const recSubstr = await cleanup.controller.worker.recoverAndReconcile()
    assert.equal(recSubstr.reconciled[0].ok, false)
    snap = await pass.read()
    assert.equal(snap.tasks[0].state, "uncertain", "n10 / text substring must NOT resolve n1")

    // 3. Authoritative exact identity metadata resolves cleanly to sent
    ctx.__test.sessionHistory.get(sessionID).push({
      id: "msg_exact",
      sessionID,
      text: "exact",
      metadata: { escoffierDispatchId: "dispatch:o1:n1", stationId: "demo", orderId: "o1", nodeId: "n1" },
    })
    const recExact = await cleanup.controller.worker.recoverAndReconcile()
    assert.equal(recExact.reconciled[0].ok, true)
    snap = await pass.read()
    assert.equal(snap.tasks[0].state, "sent")
    assert.equal(ctx.__test.prompts.length, 1)
  } finally {
    if (cleanup) await cleanup()
    if (pass) await pass.close()
    sb.cleanup()
  }
})

test("Review #2: pass_report rejects pending tasks, foreign locations, live-switched roots, and terminal overwrites", async () => {
  const sb = makeTempSandbox("escoffier-rev2-")
  let pass = null
  let cleanupDemo = null
  let cleanupHead = null
  try {
    const headRoot = path.join(sb.base, "head")
    const demoRoot = path.join(sb.base, "demo")
    fs.mkdirSync(headRoot, { recursive: true })
    fs.mkdirSync(demoRoot, { recursive: true })
    writeStationManifest(demoRoot, ".opencode/stations/demo.json", createDemoManifest("demo", demoRoot))
    writePrivatePolicy(sb.kitchenHome, "home", {
      version: 1,
      profile: "home",
      headRoot,
      mode: "observe",
      memory: false,
      locations: [
        { root: headRoot, stations: [] },
        {
          root: demoRoot,
          stations: [
            { id: "demo", manifest: ".opencode/stations/demo.json", forgeRepo: "example/demo", jiraSite: null, legacy: {} },
          ],
        },
      ],
      jobs: [],
      catalog: [],
      jiraReadTools: [],
      slack: { enabled: false, team: null, channels: [] },
    })

    pass = await openPass({
      file: path.join(sb.kitchenHome, "escoffier", "home", "pass.sqlite"),
      profile: "home",
    })
    let t = 1_700_000_000_000
    const now = () => (t += 100)

    const headCtx = createFakeCtx({ directory: headRoot, options: { profile: "home", stations: [] } })
    const demoCtx = createFakeCtx({
      directory: demoRoot,
      options: { profile: "home", stations: [".opencode/stations/demo.json"] },
    })

    cleanupHead = await start(headCtx, { pass, service, product, now, kitchenHome: sb.kitchenHome, disableTimer: true, disableEventLoop: true })
    cleanupDemo = await start(demoCtx, { pass, service, product, now, kitchenHome: sb.kitchenHome, disableTimer: true, disableEventLoop: true })

    // Create order 1 and dispatch it so demo gets a bound root session
    const o1 = { id: "o1", nodes: [{ id: "n1", station: "demo", source: "direct:o1:n1", after: [], brief: "First" }] }
    assert.ok((await pass.apply({ type: "submit", id: "submit:o1", now: now(), order: o1 })).ok)
    assert.ok((await pass.apply({ type: "reserve", id: "slot:o1:n1", now: now(), orderId: "o1", nodeId: "n1", limit: 1, occupied: [] })).ok)
    await cleanupDemo.controller.worker.tick()
    const demoSessionId = demoCtx.__test.prompts[0].sessionID

    // 1. Foreign location (headCtx does not own demo station) -> denied
    const foreignLoc = await headCtx.__test.invokeTool(
      "pass_report",
      { taskId: "dispatch:o1:n1", outcome: "done", summary: "from wrong location", ref: null },
      { agent: "chef-de-partie", sessionID: demoSessionId },
    )
    assert.equal(foreignLoc.ok, false)
    assert.equal(foreignLoc.reason, "station_not_local_to_location")

    // 2. Live switched root session (agent changed away from chef-de-partie) -> denied
    demoCtx.__test.sessions.get(demoSessionId).agent = "build"
    const switchedRoot = await demoCtx.__test.invokeTool(
      "pass_report",
      { taskId: "dispatch:o1:n1", outcome: "done", summary: "switched agent", ref: null },
      { agent: "chef-de-partie", sessionID: demoSessionId },
    )
    assert.equal(switchedRoot.ok, false)
    assert.match(switchedRoot.reason, /^live_root_invalid:bound_session_switched_agent/)

    // Restore valid live root agent -> legitimate report succeeds
    demoCtx.__test.sessions.get(demoSessionId).agent = "chef-de-partie"
    const okRep = await demoCtx.__test.invokeTool(
      "pass_report",
      { taskId: "dispatch:o1:n1", outcome: "done", summary: "verified report", ref: null },
      { agent: "chef-de-partie", sessionID: demoSessionId },
    )
    assert.equal(okRep.ok, true)
    assert.equal(okRep.finished, true)

    // 3. Attempting to overwrite an already-terminal delivery -> rejected, original summary preserved
    const overwrite = await demoCtx.__test.invokeTool(
      "pass_report",
      { taskId: "dispatch:o1:n1", outcome: "failed", summary: "clobbered!", ref: null },
      { agent: "chef-de-partie", sessionID: demoSessionId },
    )
    assert.equal(overwrite.ok, false)
    assert.equal(overwrite.code, "conflict")
    const snapAfter = await pass.read()
    const delRec = snapAfter.records.find((r) => r.space === "delivery" && r.key === "dispatch:o1:n1")
    assert.equal(delRec.data.outcome, "done")
    assert.equal(delRec.data.summary, "verified report")

    // 4. Reporting on a `pending` (not yet leased/dispatched) task -> rejected
    await cleanupDemo.controller.worker.tick() // releases o1 hold
    const o2 = { id: "o2", nodes: [{ id: "n1", station: "demo", source: "direct:o2:n1", after: [], brief: "Second" }] }
    assert.ok((await pass.apply({ type: "submit", id: "submit:o2", now: now(), order: o2 })).ok)
    assert.ok((await pass.apply({ type: "reserve", id: "slot:o2:n1", now: now(), orderId: "o2", nodeId: "n1", limit: 1, occupied: [] })).ok)
    // Do NOT tick worker — dispatch:o2:n1 is still `pending`, even for a session bound to its order.
    await pass.apply({ type: "put", id: "bind:o2", now: now(), space: "binding", key: "demo:o2", version: 0,
      data: (await pass.read()).records.find((r) => r.space === "binding" && r.key === "demo:o1").data })
    const pendingRep = await demoCtx.__test.invokeTool(
      "pass_report",
      { taskId: "dispatch:o2:n1", outcome: "done", summary: "premature", ref: null },
      { agent: "chef-de-partie", sessionID: demoSessionId },
    )
    assert.equal(pendingRep.ok, false)
    assert.equal(pendingRep.code, "conflict")
    assert.equal(pendingRep.reason, "dispatch_not_admitted")
  } finally {
    if (cleanupDemo) await cleanupDemo()
    if (cleanupHead) await cleanupHead()
    if (pass) await pass.close()
    sb.cleanup()
  }
})

test("Review #3: production ticks release verified terminal holds on capacity-1 station and preserve unsafe worktree holds", async () => {
  // Part A: Two successive direct report-only orders on capacity-1 using ONLY actual ticks
  const sb = makeTempSandbox("escoffier-rev3-cap1-")
  let pass = null
  let cleanup = null
  try {
    const { repo, dbPath } = setupSingleHomeStation(sb, { limit: 1 })
    pass = await openPass({ file: dbPath, profile: "home" })
    let t = 1_700_000_000_000
    const now = () => (t += 100)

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
    })

    const o1 = { id: "o1", nodes: [{ id: "n1", station: "demo", source: "direct:o1:n1", after: [], brief: "First order" }] }
    const o2 = { id: "o2", nodes: [{ id: "n1", station: "demo", source: "direct:o2:n1", after: [], brief: "Second order" }] }
    assert.ok((await pass.apply({ type: "submit", id: "submit:o1", now: now(), order: o1 })).ok)
    assert.ok((await pass.apply({ type: "submit", id: "submit:o2", now: now(), order: o2 })).ok)

    // Tick 1: admits & dispatches ONLY o1 (capacity=1 blocks o2)
    await cleanup.controller.worker.tick()
    assert.equal(ctx.__test.prompts.length, 1)
    assert.equal(ctx.__test.prompts[0].metadata.orderId, "o1")
    const sessionID = ctx.__test.prompts[0].sessionID

    // Station completes o1 (held=true)
    const rep1 = await ctx.__test.invokeTool(
      "pass_report",
      { taskId: "dispatch:o1:n1", outcome: "done", summary: "o1 done", ref: null },
      { agent: "chef-de-partie", sessionID },
    )
    assert.equal(rep1.ok, true)
    assert.equal(rep1.held, true)

    // Tick 2 (NO manual releaseNode call!): releases o1 verified hold, admits o2, dispatches o2!
    const tick2 = await cleanup.controller.worker.tick()
    assert.equal(tick2.releases.released.length, 1)
    assert.equal(tick2.releases.released[0].orderId, "o1")
    assert.equal(ctx.__test.prompts.length, 2)
    assert.equal(ctx.__test.prompts[1].metadata.orderId, "o2")

    const snap = await pass.read()
    assert.equal(snap.orders.find((o) => o.id === "o1").nodes[0].held, false)
    assert.equal(snap.orders.find((o) => o.id === "o2").nodes[0].state, "reserved")
  } finally {
    if (cleanup) await cleanup()
    if (pass) await pass.close()
    sb.cleanup()
  }

  // Part B: Unsafe hold (existing worktree on board) is PRESERVED across ticks and blocks o2
  const sb2 = makeTempSandbox("escoffier-rev3-unsafe-")
  let pass2 = null
  let cleanup2 = null
  try {
    const { repo, dbPath } = setupSingleHomeStation(sb2, { limit: 1 })
    const treePath = path.join(sb2.kitchenHome, "worktrees", "demo", "gh-42")
    fs.mkdirSync(treePath, { recursive: true })
    pass2 = await openPass({ file: dbPath, profile: "home" })
    let t = 1_700_000_000_000
    const now = () => (t += 100)

    const ctx = createFakeCtx({
      directory: repo,
      options: { profile: "home", stations: [".opencode/stations/demo.json"] },
    })

    // Board reports active dirty worktree for github:example/demo#42
    const activeBoard = {
      stationId: "demo",
      active: {
        "42": { worktreePath: treePath, state: "MERGED" },
      },
      history: [],
    }

    cleanup2 = await start(ctx, {
      pass: pass2,
      service,
      product,
      now,
      kitchenHome: sb2.kitchenHome,
      disableTimer: true,
      disableEventLoop: true,
      readBoard: () => ({ ok: true, board: activeBoard }),
      inspectGit: () => ({ branch: "feat/42", head: "abc1234", dirtyLines: [" M src/app.js"] }),
    })

    // Seed a terminal failed/done worktree-backed node still holding its slot
    const o1 = { id: "o1", nodes: [{ id: "n1", station: "demo", source: "github:example/demo#42", after: [], brief: "Fix 42" }] }
    const o2 = { id: "o2", nodes: [{ id: "n1", station: "demo", source: "direct:o2:n1", after: [], brief: "Blocked by dirty hold" }] }
    assert.ok((await pass2.apply({ type: "submit", id: "submit:o1", now: now(), order: o1 })).ok)
    assert.ok((await pass2.apply({ type: "submit", id: "submit:o2", now: now(), order: o2 })).ok)
    assert.ok((await pass2.apply({ type: "reserve", id: "slot:o1:n1", now: now(), orderId: "o1", nodeId: "n1", limit: 1, occupied: [] })).ok)
    const lease = await pass2.apply({ type: "lease", id: "l1", now: now(), kind: "station", target: "demo", worker: "w", ttl: 60_000 })
    assert.ok((await pass2.apply({ type: "settle", id: "s1", now: now(), taskId: lease.value.id, fence: lease.value.fence, state: "sent", due: null, result: { ok: true } })).ok)
    assert.ok((await pass2.apply({ type: "finish", id: "f1", now: now(), taskId: lease.value.id, state: "done", result: { ok: true } })).ok)

    // Tick MUST preserve the unsafe hold, NOT delete treePath, and NOT admit o2!
    const tickRes = await cleanup2.controller.worker.tick()
    assert.equal(tickRes.releases.released.length, 0)
    assert.equal(tickRes.releases.preserved.length, 1)
    assert.equal(tickRes.releases.preserved[0].reason, "dirty_or_ignored_worktree")
    assert.equal(fs.existsSync(treePath), true, "dirty worktree must NEVER be deleted")

    const snap = await pass2.read()
    assert.equal(snap.orders.find((o) => o.id === "o1").nodes[0].held, true)
    assert.equal(snap.orders.find((o) => o.id === "o2").nodes[0].state, "waiting")
    assert.equal(ctx.__test.prompts.length, 0)
  } finally {
    if (cleanup2) await cleanup2()
    if (pass2) await pass2.close()
    sb2.cleanup()
  }
})

test("Review #4: Work Jira intake requires explicit deps.verifyJiraScope === true across both registration, discoverJira, and fallback paths", async () => {
  const cases = [
    { name: "missing verifier (discoverJira)", verifier: undefined, useFallback: false, expectOk: false, expectReason: "aboyeur_agent_disabled", expectRegistered: false },
    { name: "missing verifier (fallback)", verifier: undefined, useFallback: true, expectOk: false, expectReason: "aboyeur_agent_disabled", expectRegistered: false },
    { name: "verifier rejects at registration", verifier: async () => false, useFallback: false, expectOk: false, expectReason: "aboyeur_agent_disabled", expectRegistered: false },
    { name: "verifier revoked at runtime (returns false)", verifier: async (r) => r.runId === "registration", useFallback: false, expectOk: false, expectReason: "jira_scope_unverified", expectRegistered: true },
    { name: "verifier returns truthy non-boolean at runtime", verifier: async (r) => (r.runId === "registration" ? true : "yes"), useFallback: false, expectOk: false, expectReason: "jira_scope_unverified", expectRegistered: true },
    { name: "verifier throws at runtime (fallback)", verifier: async (r) => { if (r.runId === "registration") return true; throw new Error("mcp inspect failed") }, useFallback: true, expectOk: false, expectReason: "jira_scope_unverified", expectRegistered: true },
    { name: "verifier returns strict true (discoverJira)", verifier: async () => true, useFallback: false, expectOk: true, expectRegistered: true },
    { name: "verifier returns strict true (fallback)", verifier: async () => true, useFallback: true, expectOk: true, expectRegistered: true },
  ]

  for (const tc of cases) {
    const sb = makeTempSandbox("escoffier-rev4-")
    let pass = null
    let cleanup = null
    try {
      const { repo, dbPath } = setupWorkJiraStation(sb)
      pass = await openPass({ file: dbPath, profile: "work" })
      let t = Date.UTC(2026, 5, 1, 10, 0, 0)
      const now = () => t

      const ctx = createFakeCtx({
        directory: repo,
        options: { profile: "work", stations: [".opencode/stations/billing.json"] },
      })

      const seenRequests = []
      const verifyJiraScope =
        tc.verifier === undefined
          ? undefined
          : async (req) => {
              seenRequests.push(req)
              return tc.verifier(req)
            }

      const svc = tc.useFallback ? { ...service, discoverJira: undefined } : service
      cleanup = await start(ctx, {
        pass,
        service: svc,
        product,
        now,
        kitchenHome: sb.kitchenHome,
        disableTimer: true,
        disableEventLoop: true,
        ...(verifyJiraScope ? { verifyJiraScope } : {}),
      })

      const agents = await ctx.agent.list()
      assert.equal(
        agents.some((a) => a.id === "aboyeur-jira"),
        tc.expectRegistered,
        `${tc.name}: aboyeur-jira registration state`,
      )

      await cleanup.controller.worker.tick() // init cursor
      t = Date.UTC(2026, 5, 1, 10, 5, 0)
      const tickRes = await cleanup.controller.worker.tick()

      if (tc.expectOk) {
        assert.equal(tickRes.jobs.length, 1, tc.name)
        assert.equal(tickRes.jobs[0].ok, true, tc.name)
        assert.equal(ctx.__test.prompts.length, 1, tc.name)
        const runtimeReqs = seenRequests.filter((r) => r.runId !== "registration")
        assert.ok(runtimeReqs.length >= 1, tc.name)
        const req = runtimeReqs[0]
        assert.equal(req.profile, "work")
        assert.equal(req.jobId, "jira-intake")
        assert.deepEqual(req.tools, ["jira_search_issues"])
        assert.equal(req.jql, "project = PLAT AND status = 'Ready for Dev'")
        assert.equal(req.mcpServer, "jira")
        assert.equal(req.station.id, "billing")
        assert.equal(req.station.jiraSite, "jira.example.com")
        assert.equal(req.stations.length, 1)
      } else {
        assert.equal(tickRes.jobs.length, 1, tc.name)
        assert.equal(tickRes.jobs[0].ok, false, tc.name)
        assert.equal(tickRes.jobs[0].reason, tc.expectReason, tc.name)
        assert.equal(ctx.__test.prompts.length, 0, `${tc.name}: ZERO prompts may be queued`)
        assert.equal(ctx.__test.sessions.size, 0, `${tc.name}: ZERO aboyeur sessions may be created`)
      }
    } finally {
      if (cleanup) await cleanup()
      if (pass) await pass.close()
      sb.cleanup()
    }
  }
})

test("Blocker #1: crash after terminal delivery write before finish recovers on restart tick without reprompt, releases hold, and still blocks overwrites", async () => {
  const sb = makeTempSandbox("escoffier-blk1-crash-")
  let pass1 = null
  let pass2 = null
  let cleanup1 = null
  let cleanup2 = null
  try {
    const { repo, dbPath } = setupSingleHomeStation(sb, { limit: 1 })
    pass1 = await openPass({ file: dbPath, profile: "home" })
    let t = 1_700_000_000_000
    const now = () => (t += 100)

    // Wrap pass1.apply to simulate a hard crash immediately after persisting terminal `delivery`,
    // right before `finish` runs.
    let crashOnFinish = false
    const crashablePass = {
      read: () => pass1.read(),
      close: () => pass1.close(),
      async apply(cmd) {
        if (crashOnFinish && cmd?.type === "finish") {
          throw new Error("Simulated process crash between delivery put and finish")
        }
        return pass1.apply(cmd)
      },
    }

    const ctx = createFakeCtx({
      directory: repo,
      options: { profile: "home", stations: [".opencode/stations/demo.json"] },
    })

    cleanup1 = await start(ctx, {
      pass: crashablePass,
      service,
      product,
      now,
      kitchenHome: sb.kitchenHome,
      disableTimer: true,
      disableEventLoop: true,
    })

    const o1 = { id: "o1", nodes: [{ id: "n1", station: "demo", source: "direct:o1:n1", after: [], brief: "Crash test 1" }] }
    const o2 = { id: "o2", nodes: [{ id: "n1", station: "demo", source: "direct:o2:n1", after: [], brief: "Followup order 2" }] }
    assert.ok((await pass1.apply({ type: "submit", id: "submit:o1", now: now(), order: o1 })).ok)
    assert.ok((await pass1.apply({ type: "submit", id: "submit:o2", now: now(), order: o2 })).ok)

    await cleanup1.controller.worker.tick()
    assert.equal(ctx.__test.prompts.length, 1)
    const sessionID = ctx.__test.prompts[0].sessionID

    // Simulate a legacy stranded state (terminal delivery record committed while task stayed `sent`)
    assert.ok((await pass1.apply({
      type: "put",
      id: "delivery:legacy-crash",
      now: now(),
      space: "delivery",
      key: "dispatch:o1:n1",
      version: 0,
      data: {
        taskId: "dispatch:o1:n1",
        stationId: "demo",
        source: "direct:o1:n1",
        outcome: "done",
        summary: "Found root cause",
        ref: null,
        evidence: null,
        earlyTerminal: false,
        reportedAt: now(),
      },
    })).ok)

    // Verify stranded state: delivery record is terminal "done", task is STILL "sent", node is STILL "reserved" & held!
    const strandedSnap = await pass1.read()
    assert.equal(strandedSnap.tasks.find((x) => x.id === "dispatch:o1:n1").state, "sent")
    assert.equal(strandedSnap.orders.find((o) => o.id === "o1").nodes[0].state, "reserved")
    assert.equal(strandedSnap.records.find((r) => r.space === "delivery" && r.key === "dispatch:o1:n1").data.outcome, "done")

    // Shutdown and reopen fresh SQLite Pass handle (simulating process restart)
    await cleanup1()
    cleanup1 = null
    await pass1.close()
    pass1 = null

    pass2 = await openPass({ file: dbPath, profile: "home" })
    cleanup2 = await start(ctx, {
      pass: pass2,
      service,
      product,
      now,
      kitchenHome: sb.kitchenHome,
      disableTimer: true,
      disableEventLoop: true,
    })

    // Conflicting report while stranded MUST still be rejected without overwriting `delivery`
    const conflicting = await ctx.__test.invokeTool(
      "pass_report",
      { taskId: "dispatch:o1:n1", outcome: "failed", summary: "overwrite attempt", ref: null },
      { agent: "chef-de-partie", sessionID },
    )
    assert.equal(conflicting.ok, false)
    assert.equal(conflicting.code, "conflict")
    assert.equal(conflicting.reason, "delivery_already_terminal")

    // Production tick reconciles stranded `sent` task from exact durable `delivery` report WITHOUT reprompting o1,
    // releases o1's verified hold, and admits + dispatches o2!
    const recTick = await cleanup2.controller.worker.tick()
    assert.equal(recTick.recovery.reconciled.some((r) => r.taskId === "dispatch:o1:n1" && r.ok), true)
    assert.equal(recTick.releases.released.some((r) => r.orderId === "o1" && r.nodeId === "n1"), true)

    const finalSnap = await pass2.read()
    const o1Node = finalSnap.orders.find((o) => o.id === "o1").nodes[0]
    assert.equal(o1Node.state, "done")
    assert.equal(o1Node.held, false)
    assert.equal(finalSnap.tasks.find((x) => x.id === "dispatch:o1:n1").state, "done")

    // o1 was NEVER reprompted; prompt #2 is o2!
    assert.equal(ctx.__test.prompts.length, 2)
    assert.equal(ctx.__test.prompts[0].metadata.orderId, "o1")
    assert.equal(ctx.__test.prompts[1].metadata.orderId, "o2")
  } finally {
    if (cleanup1) await cleanup1()
    if (cleanup2) await cleanup2()
    if (pass1) await pass1.close()
    if (pass2) await pass2.close()
    sb.cleanup()
  }
})

test("Blocker #2: release requires positive filesystem absence (archived/missing board, orphan dirty tracker tree, symlinks, mapped direct, git worktree); pure direct orders still advance with no board", async () => {
  // Helper to seed a terminal held task/node in Pass for release testing
  async function seedTerminalHeld(pass, now, { orderId, nodeId, source, brief }) {
    const order = { id: orderId, nodes: [{ id: nodeId, station: "demo", source, after: [], brief }] }
    assert.ok((await pass.apply({ type: "submit", id: `submit:${orderId}`, now: now(), order })).ok)
    assert.ok(
      (await pass.apply({ type: "reserve", id: `slot:${orderId}:${nodeId}`, now: now(), orderId, nodeId, limit: 1, occupied: [] }))
        .ok,
    )
    const lease = await pass.apply({
      type: "lease",
      id: `lease:${orderId}:${nodeId}`,
      now: now(),
      kind: "station",
      target: "demo",
      worker: "w",
      ttl: 60_000,
    })
    assert.ok(
      (
        await pass.apply({
          type: "settle",
          id: `sent:${orderId}:${nodeId}`,
          now: now(),
          taskId: lease.value.id,
          fence: lease.value.fence,
          state: "sent",
          due: null,
          result: { ok: true },
        })
      ).ok,
    )
    assert.ok(
      (
        await pass.apply({
          type: "finish",
          id: `fin:${orderId}:${nodeId}`,
          now: now(),
          taskId: lease.value.id,
          state: "done",
          result: { ok: true },
        })
      ).ok,
    )
  }

  // Case 1: Missing board.json + orphan dirty tracker worktree on disk -> PRESERVED (never released!)
  {
    const sb = makeTempSandbox("escoffier-blk2-orphan-")
    let pass = null
    let cleanup = null
    try {
      const { repo, dbPath } = setupSingleHomeStation(sb, { limit: 1 })
      const orphanDir = path.join(sb.kitchenHome, "worktrees", "demo", "gh-42")
      fs.mkdirSync(orphanDir, { recursive: true })
      fs.writeFileSync(path.join(orphanDir, "dirty.txt"), "uncommitted work\n", "utf8")
      // Notice: NO board.json exists at all!

      pass = await openPass({ file: dbPath, profile: "home" })
      let t = 1_700_000_000_000
      const now = () => (t += 100)
      const ctx = createFakeCtx({ directory: repo, options: { profile: "home", stations: [".opencode/stations/demo.json"] } })
      cleanup = await start(ctx, {
        pass,
        service,
        product,
        now,
        kitchenHome: sb.kitchenHome,
        disableTimer: true,
        disableEventLoop: true,
        inspectGit: () => ({ branch: "chef/demo/gh-42", head: "abc1234", dirtyLines: ["?? dirty.txt"] }),
      })

      await seedTerminalHeld(pass, now, { orderId: "t1", nodeId: "n1", source: "github:example/demo#42", brief: "Fix 42" })
      const tickRes = await cleanup.controller.worker.tick()
      assert.equal(tickRes.releases.released.length, 0)
      assert.equal(tickRes.releases.preserved.length, 1)
      assert.equal(tickRes.releases.preserved[0].reason, "dirty_or_ignored_worktree")
      assert.equal(fs.existsSync(orphanDir), true, "orphan dirty tree must be preserved")
      const snap = await pass.read()
      assert.equal(snap.orders[0].nodes[0].held, true)

      // Once operator removes orphan tree -> positive absence succeeds & releases cleanly
      fs.rmSync(orphanDir, { recursive: true, force: true })
      const tickRes2 = await cleanup.controller.worker.tick()
      assert.equal(tickRes2.releases.released.length, 1)
      assert.equal(tickRes2.releases.released[0].mode, "verified_absent")
      const snap2 = await pass.read()
      assert.equal(snap2.orders[0].nodes[0].held, false)
    } finally {
      if (cleanup) await cleanup()
      if (pass) await pass.close()
      sb.cleanup()
    }
  }

  // Case 2: Archived board.history entry whose worktree still exists on disk -> PRESERVED!
  {
    const sb = makeTempSandbox("escoffier-blk2-archived-")
    let pass = null
    let cleanup = null
    try {
      const { repo, dbPath } = setupSingleHomeStation(sb, { limit: 1 })
      const archivedTree = path.join(sb.kitchenHome, "worktrees", "demo", "custom-ticket-dir")
      fs.mkdirSync(archivedTree, { recursive: true })
      const boardFile = path.join(sb.kitchenHome, "state", "demo", "board.json")
      fs.mkdirSync(path.dirname(boardFile), { recursive: true })
      fs.writeFileSync(
        boardFile,
        JSON.stringify({
          stationId: "demo",
          active: {},
          history: [{ ticket: "42", state: "MERGED", worktreePath: archivedTree }],
        }),
      )

      pass = await openPass({ file: dbPath, profile: "home" })
      let t = 1_700_000_000_000
      const now = () => (t += 100)
      const ctx = createFakeCtx({ directory: repo, options: { profile: "home", stations: [".opencode/stations/demo.json"] } })
      cleanup = await start(ctx, {
        pass,
        service,
        product,
        now,
        kitchenHome: sb.kitchenHome,
        disableTimer: true,
        disableEventLoop: true,
        inspectGit: () => ({ branch: "chef/demo/42", head: "abc1234", dirtyLines: [] }),
      })

      await seedTerminalHeld(pass, now, { orderId: "t2", nodeId: "n1", source: "github:example/demo#42", brief: "Archived 42" })
      const tickRes = await cleanup.controller.worker.tick()
      assert.equal(tickRes.releases.released.length, 0)
      assert.equal(tickRes.releases.preserved[0].reason, "orphan_worktree_exists")
      assert.equal((await pass.read()).orders[0].nodes[0].held, true)
    } finally {
      if (cleanup) await cleanup()
      if (pass) await pass.close()
      sb.cleanup()
    }
  }

  // Case 3: Mapped direct source (via Pass `ticket` space) with active board OR dangling symlink -> PRESERVED!
  {
    const sb = makeTempSandbox("escoffier-blk2-direct-mapped-")
    let pass = null
    let cleanup = null
    try {
      const { repo, dbPath } = setupSingleHomeStation(sb, { limit: 1 })
      const stationWtDir = path.join(sb.kitchenHome, "worktrees", "demo")
      fs.mkdirSync(stationWtDir, { recursive: true })
      // Create a DANGLING symlink at the mapped direct ticket path (existsSync=false, lstatSync=symlink!)
      const danglingLink = path.join(stationWtDir, "dir-mapped-1")
      fs.symlinkSync(path.join(sb.base, "nonexistent-target"), danglingLink)

      pass = await openPass({ file: dbPath, profile: "home" })
      let t = 1_700_000_000_000
      const now = () => (t += 100)
      const ctx = createFakeCtx({ directory: repo, options: { profile: "home", stations: [".opencode/stations/demo.json"] } })
      cleanup = await start(ctx, {
        pass,
        service,
        product,
        now,
        kitchenHome: sb.kitchenHome,
        disableTimer: true,
        disableEventLoop: true,
      })

      // Persist ticket mapping demo:dir-mapped-1 -> direct:d1:n1
      assert.ok(
        (
          await pass.apply({
            type: "put",
            id: "ticket:dir-mapped-1",
            now: now(),
            space: "ticket",
            key: "demo:dir-mapped-1",
            version: 0,
            data: { source: "direct:d1:n1" },
          })
        ).ok,
      )

      await seedTerminalHeld(pass, now, { orderId: "d1", nodeId: "n1", source: "direct:d1:n1", brief: "Mapped direct" })
      const tickRes = await cleanup.controller.worker.tick()
      assert.equal(tickRes.releases.released.length, 0)
      assert.equal(tickRes.releases.preserved[0].reason, "symlink_worktree_path")
      assert.equal((await pass.read()).orders[0].nodes[0].held, true)
    } finally {
      if (cleanup) await cleanup()
      if (pass) await pass.close()
      sb.cleanup()
    }
  }

  // Case 4: Real git repo with out-of-band orphan git worktree on branch chef/demo/gh-99 -> PRESERVED!
  {
    const sb = makeTempSandbox("escoffier-blk2-gitwt-")
    let pass = null
    let cleanup = null
    try {
      const { repo, dbPath } = setupSingleHomeStation(sb, { limit: 1 })
      execFileSync("git", ["init", "-b", "main"], { cwd: repo, stdio: "ignore" })
      execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: repo, stdio: "ignore" })
      execFileSync("git", ["config", "user.name", "Test"], { cwd: repo, stdio: "ignore" })
      fs.writeFileSync(path.join(repo, "README.md"), "init\n", "utf8")
      execFileSync("git", ["add", "README.md"], { cwd: repo, stdio: "ignore" })
      execFileSync("git", ["commit", "-m", "init"], { cwd: repo, stdio: "ignore" })
      const outOfBandWt = path.join(sb.base, "stray-wt")
      execFileSync("git", ["worktree", "add", "-b", "chef/demo/gh-99", outOfBandWt], { cwd: repo, stdio: "ignore" })

      pass = await openPass({ file: dbPath, profile: "home" })
      let t = 1_700_000_000_000
      const now = () => (t += 100)
      const ctx = createFakeCtx({ directory: repo, options: { profile: "home", stations: [".opencode/stations/demo.json"] } })
      cleanup = await start(ctx, {
        pass,
        service,
        product,
        now,
        kitchenHome: sb.kitchenHome,
        disableTimer: true,
        disableEventLoop: true,
      })

      await seedTerminalHeld(pass, now, { orderId: "g99", nodeId: "n1", source: "github:example/demo#99", brief: "Issue 99" })
      const tickRes = await cleanup.controller.worker.tick()
      assert.equal(tickRes.releases.released.length, 0)
      assert.equal(tickRes.releases.preserved[0].reason, "orphan_git_worktree_exists")
      assert.equal((await pass.read()).orders[0].nodes[0].held, true)
    } finally {
      if (cleanup) await cleanup()
      if (pass) await pass.close()
      sb.cleanup()
    }
  }

  // Case 5: Two successive pure report-only direct orders on capacity-1 with NO board.json -> BOTH succeed cleanly!
  {
    const sb = makeTempSandbox("escoffier-blk2-pure2-")
    let pass = null
    let cleanup = null
    try {
      const { repo, dbPath } = setupSingleHomeStation(sb, { limit: 1 })
      pass = await openPass({ file: dbPath, profile: "home" })
      let t = 1_700_000_000_000
      const now = () => (t += 100)
      const ctx = createFakeCtx({ directory: repo, options: { profile: "home", stations: [".opencode/stations/demo.json"] } })
      cleanup = await start(ctx, {
        pass,
        service,
        product,
        now,
        kitchenHome: sb.kitchenHome,
        disableTimer: true,
        disableEventLoop: true,
      })

      const o1 = { id: "p1", nodes: [{ id: "n1", station: "demo", source: "direct:p1:n1", after: [], brief: "Pure 1" }] }
      const o2 = { id: "p2", nodes: [{ id: "n1", station: "demo", source: "direct:p2:n1", after: [], brief: "Pure 2" }] }
      assert.ok((await pass.apply({ type: "submit", id: "submit:p1", now: now(), order: o1 })).ok)
      assert.ok((await pass.apply({ type: "submit", id: "submit:p2", now: now(), order: o2 })).ok)

      await cleanup.controller.worker.tick()
      assert.equal(ctx.__test.prompts.length, 1)
      const sesId = ctx.__test.prompts[0].sessionID

      assert.equal(
        (
          await ctx.__test.invokeTool(
            "pass_report",
            { taskId: "dispatch:p1:n1", outcome: "done", summary: "Pure 1 report", ref: null },
            { agent: "chef-de-partie", sessionID: sesId },
          )
        ).ok,
        true,
      )

      const t2 = await cleanup.controller.worker.tick()
      assert.equal(t2.releases.released.length, 1)
      assert.equal(t2.releases.released[0].mode, "direct_no_tree")
      assert.equal(ctx.__test.prompts.length, 2)
      assert.equal(ctx.__test.prompts[1].metadata.orderId, "p2")
    } finally {
      if (cleanup) await cleanup()
      if (pass) await pass.close()
      sb.cleanup()
    }
  }
})
