import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import { start } from "../../src/host/index.js"
import { buildNotificationEvents } from "../../src/host/notifications.js"
import { openPass } from "../../src/pass/index.js"
import { createDemoManifest, createFakeCtx, makeTempSandbox, writePrivatePolicy, writeStationManifest } from "./helpers.mjs"

function createProgramTestSetup({ verifyConsent = null, formBehavior = "auto-approve", permissionBehavior = "once" } = {}) {
  const sb = makeTempSandbox("escoffier-prog-rt-")
  const hqRoot = path.join(sb.base, "hq")
  const baskrelRoot = path.join(sb.base, "baskrel")
  const bonbonRoot = path.join(sb.base, "bonbonmania")
  fs.mkdirSync(hqRoot, { recursive: true })
  fs.mkdirSync(baskrelRoot, { recursive: true })
  fs.mkdirSync(bonbonRoot, { recursive: true })

  const realHq = fs.realpathSync(hqRoot)
  const realBaskrel = fs.realpathSync(baskrelRoot)
  const realBonbon = fs.realpathSync(bonbonRoot)

  writeStationManifest(
    realBaskrel,
    ".opencode/stations/baskrel.json",
    createDemoManifest("baskrel", realBaskrel, { maxConcurrentWorktrees: 4 }),
  )
  writeStationManifest(
    realBonbon,
    ".opencode/stations/bonbonmania.json",
    createDemoManifest("bonbonmania", realBonbon, { maxConcurrentWorktrees: 4 }),
  )

  const dbPath = path.join(sb.kitchenHome, "escoffier", "home", "pass.sqlite")
  writePrivatePolicy(sb.kitchenHome, "home", {
    version: 1,
    profile: "home",
    headRoot: realHq,
    mode: "auto",
    memory: false,
    locations: [
      {
        root: realHq,
        stations: [],
      },
      {
        root: realBaskrel,
        stations: [
          { id: "baskrel", manifest: ".opencode/stations/baskrel.json", forgeRepo: "org/baskrel", jiraSite: null, legacy: {} },
        ],
      },
      {
        root: realBonbon,
        stations: [
          { id: "bonbonmania", manifest: ".opencode/stations/bonbonmania.json", forgeRepo: "org/bonbonmania", jiraSite: null, legacy: {} },
        ],
      },
    ],
    jobs: [],
    catalog: [],
    jiraReadTools: [],
    slack: { enabled: false, team: null, channels: [] },
  })

  const ctx = createFakeCtx({
    directory: realHq,
    options: { profile: "home", mode: "auto", stations: [] },
    formBehavior,
    permissionBehavior,
  })

  return { sb, realHq, realBaskrel, realBonbon, dbPath, ctx, verifyConsent }
}

async function bootHq(setup, extraDeps = {}) {
  const pass = await openPass({ file: setup.dbPath, profile: "home" })
  let clock = 1_700_000_000_000
  const now = () => ++clock
  const cleanup = await start(setup.ctx, {
    pass,
    now,
    kitchenHome: setup.sb.kitchenHome,
    installedProfile: "home",
    disableTimer: true,
    disableEventLoop: true,
    enableSupervisors: false,
    ...(setup.verifyConsent ? { providers: { profile: "home", verifyConsent: setup.verifyConsent } } : {}),
    ...extraDeps,
  })
  return { pass, now, cleanup }
}

test("pass_program blueprints and status work read-only without consent", async (t) => {
  let consentCalls = 0
  const setup = createProgramTestSetup({
    verifyConsent: async () => {
      consentCalls++
      return false
    },
  })
  t.after(() => setup.sb.cleanup())

  const { pass, cleanup } = await bootHq(setup)
  t.after(async () => {
    await cleanup()
    await pass.close()
  })

  const bpRes = await setup.ctx.__test.invokeTool(
    "pass_program",
    { action: "blueprints" },
    { agent: "head-chef", sessionID: "head-sess-1" },
  )
  assert.equal(bpRes.ok, true)
  assert.ok(Array.isArray(bpRes.blueprints))
  assert.ok(bpRes.blueprints.some((b) => b.id === "brownfield-migration"))

  const stRes = await setup.ctx.__test.invokeTool(
    "pass_program",
    { action: "status" },
    { agent: "head-chef", sessionID: "head-sess-1" },
  )
  assert.equal(stRes.ok, true)
  assert.deepEqual(stRes.programs, [])
  assert.equal(consentCalls, 0)
})

test("pass_program plan stores pending start_program proposal and start enforces verifyConsent", async (t) => {
  let allowConsent = false
  let consentCalls = 0
  const setup = createProgramTestSetup({
    verifyConsent: async () => {
      consentCalls++
      return allowConsent
    },
  })
  t.after(() => setup.sb.cleanup())

  const { pass, cleanup } = await bootHq(setup)
  t.after(async () => {
    await cleanup()
    await pass.close()
  })

  const planRes = await setup.ctx.__test.invokeTool(
    "pass_program",
    {
      action: "plan",
      blueprint: "brownfield-migration",
      programId: "mig-plan-1",
      station: "baskrel",
      title: "Migrate Baskrel",
    },
    { agent: "head-chef", sessionID: "head-sess-1" },
  )
  assert.equal(planRes.ok, true)
  assert.ok(planRes.proposalId)
  assert.ok(planRes.digest)
  assert.equal(planRes.programId, "mig-plan-1")
  assert.ok(planRes.summary.includes("mig-plan-1"))
  assert.equal(planRes.stages.length, 6)
  assert.ok(Number.isFinite(planRes.expiresAt))
  assert.ok(planRes.nextAction.includes(planRes.proposalId))

  const snapAfterPlan = await pass.read()
  const proposalRec = snapAfterPlan.records.find((r) => r.space === "decision" && r.key === planRes.proposalId)
  assert.ok(proposalRec)
  assert.equal(proposalRec.data.status, "pending")
  assert.equal(proposalRec.data.proposal.action, "start_program")

  // Denied when verifyConsent returns false
  const deniedStart = await setup.ctx.__test.invokeTool(
    "pass_program",
    { action: "start", proposalId: planRes.proposalId },
    { agent: "head-chef", sessionID: "head-sess-1" },
  )
  assert.equal(deniedStart.ok, false)
  assert.equal(consentCalls, 1)

  // Re-plan after failed/consumed attempt and approve
  const planRes2 = await setup.ctx.__test.invokeTool(
    "pass_program",
    {
      action: "plan",
      blueprint: "brownfield-migration",
      programId: "mig-plan-1",
      station: "baskrel",
      title: "Migrate Baskrel",
    },
    { agent: "head-chef", sessionID: "head-sess-1" },
  )
  assert.equal(planRes2.ok, true)

  allowConsent = true
  const startRes = await setup.ctx.__test.invokeTool(
    "pass_program",
    { action: "start", proposalId: planRes2.proposalId },
    { agent: "head-chef", sessionID: "head-sess-1" },
  )
  assert.equal(startRes.ok, true)
  assert.equal(startRes.programId, "mig-plan-1")
  assert.equal(startRes.status, "running")
  assert.equal(consentCalls, 2)

  const snapAfterStart = await pass.read()
  const progRec = snapAfterStart.records.find((r) => r.space === "program" && r.key === "mig-plan-1")
  assert.ok(progRec)
  assert.equal(progRec.data.status, "running")
  const consumedProp = snapAfterStart.records.find((r) => r.space === "decision" && r.key === planRes2.proposalId)
  assert.equal(consumedProp.data.status, "consumed")
})

test("pass_program cancel cancels an active program and enforces verifyConsent when installed", async (t) => {
  let allowConsent = true
  let consentCalls = 0
  const setup = createProgramTestSetup({
    verifyConsent: async () => {
      consentCalls++
      return allowConsent
    },
  })
  t.after(() => setup.sb.cleanup())

  const { pass, cleanup } = await bootHq(setup)
  t.after(async () => {
    await cleanup()
    await pass.close()
  })

  const planRes = await setup.ctx.__test.invokeTool(
    "pass_program",
    {
      action: "plan",
      blueprint: "brownfield-migration",
      programId: "mig-cancel-1",
      station: "baskrel",
    },
    { agent: "head-chef", sessionID: "head-sess-1" },
  )
  assert.equal(planRes.ok, true)

  const startRes = await setup.ctx.__test.invokeTool(
    "pass_program",
    { action: "start", proposalId: planRes.proposalId },
    { agent: "head-chef", sessionID: "head-sess-1" },
  )
  assert.equal(startRes.ok, true)

  // Reject cancel when verifyConsent returns false
  allowConsent = false
  const deniedCancel = await setup.ctx.__test.invokeTool(
    "pass_program",
    { action: "cancel", programId: "mig-cancel-1", reason: "Stop migration" },
    { agent: "head-chef", sessionID: "head-sess-1" },
  )
  assert.equal(deniedCancel.ok, false)
  assert.equal(consentCalls, 2)

  // Allow cancel
  allowConsent = true
  const cancelRes = await setup.ctx.__test.invokeTool(
    "pass_program",
    { action: "cancel", programId: "mig-cancel-1", reason: "Stop migration" },
    { agent: "head-chef", sessionID: "head-sess-1" },
  )
  assert.equal(cancelRes.ok, true)
  assert.equal(cancelRes.status, "cancelled")
  assert.equal(consentCalls, 3)

  const snap = await pass.read()
  const progRec = snap.records.find((r) => r.space === "program" && r.key === "mig-cancel-1")
  assert.equal(progRec.data.status, "cancelled")
  assert.equal(progRec.data.cancelReason, "Stop migration")
})

test("full 6-stage brownfield-migration loop across baskrel + bonbonmania with dynamic fanouts, human_gate, pass_recover answer, pass_knowledge, and Head notifications", async (t) => {
  const setup = createProgramTestSetup()
  t.after(() => setup.sb.cleanup())

  const { pass, now, cleanup } = await bootHq(setup)
  t.after(async () => {
    await cleanup()
    await pass.close()
  })

  // Seed head session so drainHeadNotifications can deliver to it
  const headSess = await setup.ctx.session.create({ location: { directory: setup.realHq }, agent: "head-chef" })
  const headSessionID = headSess.id
  const notices = []
  setup.ctx.session.synthetic = async notice => { notices.push(notice) }

  const stages = [
    {
      id: "census",
      kind: "order",
      station: "baskrel",
      sourceMode: "direct",
      brief: "Inventory codebase and write docs/spec/census/manifest.json.",
    },
    {
      id: "domain-analysis",
      kind: "fanout",
      station: "baskrel",
      sourceMode: "build",
      manifestPath: "docs/spec/census/manifest.json",
    },
    {
      id: "coverage-verify",
      kind: "order",
      station: "baskrel",
      sourceMode: "direct",
      brief: "Verify coverage and write docs/spec/decisions-needed.json.",
    },
    {
      id: "business-decisions",
      kind: "human_gate",
      station: "baskrel",
      manifestPath: "docs/spec/decisions-needed.json",
    },
    {
      id: "decompose",
      kind: "order",
      station: "baskrel",
      sourceMode: "direct",
      brief: "Decompose into .escoffier/programs/mig-e2e/execute-fanout.json.",
    },
    {
      id: "execute",
      kind: "fanout",
      station: "baskrel",
      sourceMode: "direct",
      manifestPath: ".escoffier/programs/mig-e2e/execute-fanout.json",
    },
  ]

  const planRes = await setup.ctx.__test.invokeTool(
    "pass_program",
    {
      action: "plan",
      programId: "mig-e2e",
      title: "E2E Brownfield Migration",
      stages,
    },
    { agent: "head-chef", sessionID: headSessionID },
  )
  assert.equal(planRes.ok, true)

  const startRes = await setup.ctx.__test.invokeTool(
    "pass_program",
    { action: "start", proposalId: planRes.proposalId },
    { agent: "head-chef", sessionID: headSessionID },
  )
  assert.equal(startRes.ok, true)

  async function completeOrder(orderId) {
    for (let round = 0; round < 10; round++) {
      const snap = await pass.read()
      const order = snap.orders.find((o) => o.id === orderId)
      assert.ok(order, `expected order ${orderId}`)
      const pendingNodes = order.nodes.filter((n) => n.state !== "done" && n.state !== "failed")
      if (pendingNodes.length === 0) return

      let progressed = false
      for (const node of pendingNodes) {
        const depsDone = (node.after ?? []).every((pid) => order.nodes.find((n) => n.id === pid)?.state === "done")
        if (!depsDone) continue
        if (node.state === "waiting") {
          const res = await pass.apply({
            type: "reserve",
            id: `test-reserve:${orderId}:${node.id}:${round}`,
            now: now(),
            orderId,
            nodeId: node.id,
            limit: 10,
            occupied: [],
          })
          assert.equal(res.ok, true)
        }
        const taskId = `dispatch:${orderId}:${node.id}`
        const task = (await pass.read()).tasks.find((t) => t.id === taskId)
        assert.ok(task, `expected task ${taskId}`)
        let fence = task.fence
        if (task.state === "pending") {
          const leased = await pass.apply({
            type: "lease",
            id: `test-lease:${orderId}:${node.id}:${round}`,
            now: now(),
            kind: "station",
            target: node.station,
            worker: "w1",
            ttl: 60_000,
          })
          assert.equal(leased.ok, true)
          fence = leased.value.fence
        }
        const settled = await pass.apply({
          type: "settle",
          id: `test-settle:${orderId}:${node.id}:${round}`,
          now: now(),
          taskId,
          fence,
          state: "done",
          due: null,
          result: { outcome: "done" },
        })
        assert.equal(settled.ok, true)
        progressed = true
      }
      if (!progressed) break
    }
  }

  // Tick 1: submits Stage 1 (census)
  await cleanup.controller.worker.tick()
  let snap = await pass.read()
  assert.ok(snap.orders.some((o) => o.id === "prg-mig-e2e-census"))

  // Stage 1 writes confined docs/spec/census/manifest.json with 2 parallel domain build nodes
  const censusManifestPath = path.join(setup.realBaskrel, "docs/spec/census/manifest.json")
  fs.mkdirSync(path.dirname(censusManifestPath), { recursive: true })
  fs.writeFileSync(
    censusManifestPath,
    JSON.stringify({
      items: [
        { id: "dom-baskrel", station: "baskrel", brief: "Build domain model for baskrel", after: [] },
        { id: "dom-bonbon", station: "bonbonmania", brief: "Build domain model for bonbonmania", after: [] },
      ],
    }),
  )
  await completeOrder("prg-mig-e2e-census")
  const finished = await pass.read()
  const project = () => buildNotificationEvents(finished, { profile: "home" })
  assert.equal(project().find(e => e.orderId === "prg-mig-e2e-census").origin.sessionID, headSessionID)
  finished.records.find(r => r.space === "program").data.profile = "work"
  assert.ok(!project().some(e => e.orderId === "prg-mig-e2e-census"))
  const nextHead = await setup.ctx.session.create({ location: { directory: setup.realHq }, agent: "head-chef" })
  await setup.ctx.__test.invokeTool("pass_status", {}, { agent: "head-chef", sessionID: nextHead.id })

  // Tick 2: advances Stage 1 -> Stage 2 (domain-analysis) dynamic 2-node fanout across baskrel + bonbonmania
  await cleanup.controller.worker.tick()
  snap = await pass.read()
  const domainOrder = snap.orders.find((o) => o.id === "prg-mig-e2e-domain-analysis")
  assert.ok(domainOrder)
  assert.equal(domainOrder.nodes.length, 2)
  assert.deepEqual(notices.filter(n => n.metadata.orderId === "prg-mig-e2e-census")
    .map(n => [n.sessionID, n.resume]), [[nextHead.id, true]])
  assert.deepEqual(domainOrder.nodes.map((n) => n.station).sort(), ["baskrel", "bonbonmania"])
  assert.ok(domainOrder.nodes.every((n) => n.source.startsWith("build:")))

  await completeOrder("prg-mig-e2e-domain-analysis")

  // Tick 3: advances Stage 2 -> Stage 3 (coverage-verify)
  await cleanup.controller.worker.tick()
  snap = await pass.read()
  assert.ok(snap.orders.some((o) => o.id === "prg-mig-e2e-coverage-verify"))

  // Stage 3 writes docs/spec/decisions-needed.json
  const decisionsPath = path.join(setup.realBaskrel, "docs/spec/decisions-needed.json")
  fs.mkdirSync(path.dirname(decisionsPath), { recursive: true })
  fs.writeFileSync(
    decisionsPath,
    JSON.stringify({
      decisions: [
        { id: "auth-strategy", question: "Keep legacy cookie auth or migrate to JWT?", options: ["JWT", "Cookie"], station: "baskrel" },
        { id: "cart-ttl", question: "Cart retention window in days?", options: ["7", "30"], station: "bonbonmania" },
      ],
    }),
  )
  await completeOrder("prg-mig-e2e-coverage-verify")

  // Tick 4: advances Stage 3 -> Stage 4 (business-decisions) -> pauses in waiting_human & notifies Head
  await cleanup.controller.worker.tick()
  snap = await pass.read()
  let prog = snap.records.find((r) => r.space === "program" && r.key === "mig-e2e")?.data
  assert.equal(prog.status, "waiting_human")
  assert.equal(prog.stageState["business-decisions"].decisionIds.length, 2)

  // Verify Head notification enqueued & delivered for waiting_human
  const waitNotif = snap.records.find(
    (r) => r.space === "notify" && r.data?.kind === "program_waiting_human" && r.data?.orderId === "program:mig-e2e",
  )
  assert.ok(waitNotif, "expected Head notification for waiting_human transition")
  assert.equal(waitNotif.data.status, "delivered")

  // Head Chef answers both batched decisions via pass_recover({ action: "answer" })
  for (const [idx, decisionId] of prog.stageState["business-decisions"].decisionIds.entries()) {
    const ansRes = await setup.ctx.__test.invokeTool(
      "pass_recover",
      { action: "answer", decisionId, answer: idx === 0 ? "JWT" : "30" },
      { agent: "head-chef", sessionID: headSessionID },
    )
    assert.equal(ansRes.ok, true)
  }

  // Write Stage 5 output manifest ahead of Stage 6
  const execManifestPath = path.join(setup.realBaskrel, ".escoffier/programs/mig-e2e/execute-fanout.json")
  fs.mkdirSync(path.dirname(execManifestPath), { recursive: true })
  fs.writeFileSync(
    execManifestPath,
    JSON.stringify({
      items: [
        { id: "exec-1", station: "baskrel", brief: "Execute migration step 1", after: [] },
        { id: "exec-2", station: "bonbonmania", brief: "Execute migration step 2", after: ["exec-1"] },
      ],
    }),
  )

  // Tick 5: locks decisions in pass_knowledge (userDecision: true) and advances Stage 4 -> Stage 5 (decompose)
  await cleanup.controller.worker.tick()
  snap = await pass.read()
  prog = snap.records.find((r) => r.space === "program" && r.key === "mig-e2e")?.data
  assert.equal(prog.status, "running")
  assert.ok(snap.orders.some((o) => o.id === "prg-mig-e2e-decompose"))

  // Verify decisions locked in knowledge with userDecision: true
  const baskrelKnowledge = snap.records.find((r) => r.space === "knowledge" && r.key === "baskrel")?.data
  const bonbonKnowledge = snap.records.find((r) => r.space === "knowledge" && r.key === "bonbonmania")?.data
  assert.ok(baskrelKnowledge?.entries?.some((e) => e.userDecision === true && e.text.includes("JWT")))
  assert.ok(bonbonKnowledge?.entries?.some((e) => e.userDecision === true && e.text.includes("30")))

  await completeOrder("prg-mig-e2e-decompose")

  // Tick 6: advances Stage 5 -> Stage 6 (execute) dynamic fanout
  await cleanup.controller.worker.tick()
  snap = await pass.read()
  const execOrder = snap.orders.find((o) => o.id === "prg-mig-e2e-execute")
  assert.ok(execOrder)
  assert.equal(execOrder.nodes.length, 2)
  await completeOrder("prg-mig-e2e-execute")

  // Tick 7: completes program and delivers Head notification
  await cleanup.controller.worker.tick()
  snap = await pass.read()
  prog = snap.records.find((r) => r.space === "program" && r.key === "mig-e2e")?.data
  assert.equal(prog.status, "completed")
  assert.ok(Number.isFinite(prog.completedAt))

  const doneNotif = snap.records.find(
    (r) => r.space === "notify" && r.data?.kind === "program_completed" && r.data?.orderId === "program:mig-e2e",
  )
  assert.ok(doneNotif, "expected Head notification for completed transition")
  assert.equal(doneNotif.data.status, "delivered")
  assert.equal(notices.filter(n => n.metadata.orderId === domainOrder.id).length, 2)
})
