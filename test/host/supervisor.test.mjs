import assert from "node:assert/strict"
import { reviewHead } from "./helpers.mjs"
import fs from "node:fs"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import test from "node:test"
import { HEAD_AGENT_ID, STATION_AGENT_ID, digestObject, supervisorBindingKey } from "../../src/host/constants.js"
import { DEFAULT_HQ_AUTOCOMPACT_TOKENS } from "../../src/host/compaction.js"
import { start } from "../../src/host/index.js"
import {
  NOTIFY_SPACE,
  drainHeadNotifications,
  drainSupervisorNotifications,
  enqueueNotifyEvent,
} from "../../src/host/notifications.js"
import {
  PROBLEM_COUNT_EVERY_MS,
  PROBLEM_SPACE,
  PROBLEM_TIMES,
} from "../../src/host/problems.js"
import {
  EXTERNAL_MERGE_BACKOFF_MS,
  EXTERNAL_MERGE_SPACE,
  FOLLOW_THROUGH_COOLDOWN_MS,
  FOLLOW_THROUGH_SPACE,
  MAX_AUTO_RECOVERS,
  MAX_IDLE_NUDGES,
  SUPERVISOR_TOKEN_CAP,
  checkExternalMerges,
  createEscalateTool,
  escalateDecision,
  ensureSupervisorBinding,
  evaluateFollowThrough,
  followThroughTick,
  nextExternalMergeDeadline,
  nextFollowThroughDeadline,
  recordSupervisorTelemetry,
} from "../../src/host/supervisor.js"
import { openPass } from "../../src/pass/index.js"
import { projectRail } from "../../src/rail/projection.js"
import * as product from "../../src/product/index.js"
import * as service from "../../src/service/index.js"
import {
  createDemoManifest,
  createFakeCtx,
  makeTempSandbox,
  writePrivatePolicy,
  writeStationManifest,
} from "./helpers.mjs"

const HEAD_SHA = "b".repeat(40)

function attachSynthetic(ctx) {
  const synthetics = []
  const byId = new Map()
  ctx.session.synthetic = async (input) => {
    synthetics.push(input)
    if (byId.has(input.id)) return byId.get(input.id)
    const res = { id: input.id, sessionID: input.sessionID, delivery: input.delivery }
    byId.set(input.id, res)
    ctx.__test.sessionHistory.get(input.sessionID)?.push({
      id: input.id,
      sessionID: input.sessionID,
      text: input.text,
      delivery: input.delivery,
      metadata: input.metadata,
      synthetic: true,
    })
    return res
  }
  return synthetics
}

async function setupKitchen(t, { limit = 2, deps = {}, catalog = [] } = {}) {
  const sb = makeTempSandbox("escoffier-supervisor-")
  const repo = path.join(fs.realpathSync(sb.base), "demo")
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
    mode: "auto",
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
    catalog,
    jiraReadTools: [],
    slack: { enabled: false, team: null, channels: [] },
  })
  const pass = await openPass({ file: path.join(sb.kitchenHome, "escoffier", "home", "pass.sqlite"), profile: "home" })
  const clock = { t: 1_700_000_000_000 }
  const now = () => (clock.t += 10)
  const ctx = createFakeCtx({ directory: repo, options: { profile: "home" } })
  const synthetics = attachSynthetic(ctx)
  const cleanup = await start(ctx, {
    pass,
    service,
    product,
    now,
    kitchenHome: sb.kitchenHome,
    disableTimer: true,
    disableEventLoop: true,
    ...deps,
  })
  t.after(async () => {
    await cleanup()
    await pass.close()
    sb.cleanup()
  })
  const { worker, state } = cleanup.controller
  const stationReg = state.policy.stationsById.get("demo")

  async function createHeadSession() {
    const s = await ctx.session.create({ title: "Head Chef", location: { directory: repo } })
    await ctx.session.switchAgent({ sessionID: s.id, agent: HEAD_AGENT_ID })
    return s.id
  }

  async function planAndDispatch(order, headSessionID) {
    const head = { agent: HEAD_AGENT_ID, sessionID: headSessionID }
    const plan = await ctx.__test.invokeTool("pass_plan", { order }, head)
    assert.equal(plan.ok, true, JSON.stringify(plan))
    const dispatch = await ctx.__test.invokeTool("pass_dispatch", { proposalId: plan.proposalId }, head)
    assert.equal(dispatch.ok, true, JSON.stringify(dispatch))
    return { plan, dispatch }
  }

  return {
    sb,
    repo,
    pass,
    clock,
    now,
    ctx,
    worker,
    state,
    stationReg,
    synthetics,
    prompts: ctx.__test.prompts,
    invoke: ctx.__test.invokeTool,
    createHeadSession,
    planAndDispatch,
    tick: () => worker.tick(),
  }
}

test("persistent supervisor:<stationId> binding spans multiple orders and consumes zero WIP slots", async (t) => {
  const k = await setupKitchen(t, { limit: 1 })
  const sup1 = await ensureSupervisorBinding({
    ctx: k.ctx,
    pass: k.pass,
    stationReg: k.stationReg,
    profile: "home",
    policy: k.state.policy,
    workerId: "w1",
    now: k.now,
  })
  assert.equal(sup1.ok, true)
  assert.equal(sup1.created, true)
  assert.equal(sup1.rebound, false)
  assert.equal(SUPERVISOR_TOKEN_CAP, DEFAULT_HQ_AUTOCOMPACT_TOKENS)

  const snapAfterSup = await k.pass.read()
  assert.equal(snapAfterSup.orders.length, 0, "supervisor must never create an order")
  assert.equal(snapAfterSup.tasks.length, 0, "supervisor must never reserve a task slot")
  const rec = snapAfterSup.records.find((r) => r.space === "binding" && r.key === supervisorBindingKey("demo"))
  assert.equal(rec.data.sessionID, sup1.sessionID)
  assert.equal(rec.data.tokenCap, DEFAULT_HQ_AUTOCOMPACT_TOKENS)
  assert.equal(rec.data.compactions, 0)
  assert.equal(rec.data.status, "ready")

  // Order o1 still gets the full 1-slot WIP limit and its own separate session.
  const head = await k.createHeadSession()
  await k.planAndDispatch(
    { id: "o1", nodes: [{ id: "n1", station: "demo", source: "direct:o1:n1", after: [], brief: "Check 1" }] },
    head,
  )
  await k.tick()
  const p1 = k.prompts.find((p) => p.metadata.orderId === "o1")
  assert.ok(p1)
  assert.notEqual(p1.sessionID, sup1.sessionID)

  // Complete o1 and run o2; supervisor session stays identical and is not recreated.
  await k.invoke("pass_report", { taskId: "dispatch:o1:n1", outcome: "done", summary: "ok", ref: null }, {
    agent: STATION_AGENT_ID,
    sessionID: p1.sessionID,
  })
  await k.tick()
  await k.planAndDispatch(
    { id: "o2", nodes: [{ id: "n1", station: "demo", source: "direct:o2:n1", after: [], brief: "Check 2" }] },
    head,
  )
  await k.tick()
  const p2 = k.prompts.find((p) => p.metadata.orderId === "o2")
  assert.ok(p2)
  assert.notEqual(p2.sessionID, sup1.sessionID)
  assert.notEqual(p2.sessionID, p1.sessionID)

  const sup2 = await ensureSupervisorBinding({
    ctx: k.ctx,
    pass: k.pass,
    stationReg: k.stationReg,
    profile: "home",
    policy: k.state.policy,
    workerId: "w1",
    now: k.now,
  })
  assert.equal(sup2.ok, true)
  assert.equal(sup2.created, false)
  assert.equal(sup2.sessionID, sup1.sessionID)
})

test("supervisor binding keeps healthy session on transient read error, rebinds only when missing or mismatched, and tracks compaction telemetry", async (t) => {
  const k = await setupKitchen(t)
  const sup1 = await ensureSupervisorBinding({
    ctx: k.ctx,
    pass: k.pass,
    stationReg: k.stationReg,
    profile: "home",
    policy: k.state.policy,
    workerId: "w1",
    now: k.now,
  })
  assert.equal(sup1.ok, true)

  // Compact telemetry + compaction trigger respecting 276k cap
  let compactedCalls = 0
  k.ctx.session.compact = async ({ sessionID }) => {
    assert.equal(sessionID, sup1.sessionID)
    compactedCalls++
  }
  const tel = await recordSupervisorTelemetry({
    ctx: k.ctx,
    pass: k.pass,
    stationId: "demo",
    now: k.now,
    lastEventAt: k.clock.t,
    estimatedTokens: DEFAULT_HQ_AUTOCOMPACT_TOKENS + 1_000,
  })
  assert.equal(tel.ok, true)
  assert.equal(compactedCalls, 1)
  assert.equal(tel.binding.compactions, 1)
  assert.equal(tel.binding.estimatedTokens, 0)

  // Transient error must NOT rebind or replace the healthy supervisor session.
  const realGet = k.ctx.session.get
  k.ctx.session.get = async () => {
    throw new Error("transient sqlite timeout")
  }
  const errRes = await ensureSupervisorBinding({
    ctx: k.ctx,
    pass: k.pass,
    stationReg: k.stationReg,
    profile: "home",
    policy: k.state.policy,
    workerId: "w1",
    now: k.now,
  })
  assert.equal(errRes.ok, false)
  assert.equal(errRes.reason, "supervisor_session_unreadable")
  k.ctx.session.get = realGet
  assert.equal(
    (await k.pass.read()).records.find((r) => r.space === "binding" && r.key === supervisorBindingKey("demo")).data.sessionID,
    sup1.sessionID,
  )

  // Deleted session (SessionNotFoundError) triggers rebind while preserving compaction count.
  k.ctx.__test.sessions.delete(sup1.sessionID)
  const sup2 = await ensureSupervisorBinding({
    ctx: k.ctx,
    pass: k.pass,
    stationReg: k.stationReg,
    profile: "home",
    policy: k.state.policy,
    workerId: "w1",
    now: k.now,
  })
  assert.equal(sup2.ok, true)
  assert.equal(sup2.rebound, true)
  assert.notEqual(sup2.sessionID, sup1.sessionID)
  assert.equal(sup2.binding.compactions, 1)
  assert.equal(sup2.binding.rebinds, 1)

  // Switched agent triggers rebind.
  k.ctx.__test.sessions.get(sup2.sessionID).agent = "build"
  const sup3 = await ensureSupervisorBinding({
    ctx: k.ctx,
    pass: k.pass,
    stationReg: k.stationReg,
    profile: "home",
    policy: k.state.policy,
    workerId: "w1",
    now: k.now,
  })
  assert.equal(sup3.ok, true)
  assert.equal(sup3.rebound, true)
  assert.notEqual(sup3.sessionID, sup2.sessionID)
  assert.equal(sup3.binding.rebinds, 2)
})

test("recipient: 'supervisor' routes notifications to supervisor:<stationId>, never Head Chef, and retries until supervisor is ready", async (t) => {
  const k = await setupKitchen(t)
  const head = await k.createHeadSession()
  await k.planAndDispatch(
    { id: "o1", nodes: [{ id: "n1", station: "demo", source: "direct:o1:n1", after: [], brief: "Check" }] },
    head,
  )

  // Enqueue supervisor notification BEFORE supervisor session is bound.
  const enqSup = await enqueueNotifyEvent({
    pass: k.pass,
    now: k.now,
    eventKey: "sup:o1:n1:stalled",
    orderId: "o1",
    nodeId: "n1",
    taskId: "dispatch:o1:n1",
    stationId: "demo",
    kind: "cook_stalled",
    reason: "idle",
    recipient: "supervisor",
  })
  assert.equal(enqSup.ok, true)

  // Also enqueue default (Head) notification.
  const enqHead = await enqueueNotifyEvent({
    pass: k.pass,
    now: k.now,
    eventKey: "head:o1:n1:info",
    orderId: "o1",
    nodeId: "n1",
    taskId: "dispatch:o1:n1",
    stationId: "demo",
    kind: "node_blocked",
    reason: "info",
  })
  assert.equal(enqHead.ok, true)

  await drainHeadNotifications({ ctx: k.ctx, pass: k.pass, state: k.state, now: k.now })
  assert.equal(k.synthetics.filter((s) => s.sessionID === head).length, 1)
  assert.equal(k.synthetics.filter((s) => s.metadata.escoffierNotificationId === "sup:o1:n1:stalled").length, 0)

  const retryingRec = (await k.pass.read()).records.find((r) => r.space === NOTIFY_SPACE && r.key === "sup:o1:n1:stalled")
  assert.equal(retryingRec.data.status, "retrying")
  assert.equal(retryingRec.data.reason, "supervisor_not_ready")

  // Bind supervisor, advance past backoff, and drain supervisor notifications.
  const sup = await ensureSupervisorBinding({
    ctx: k.ctx,
    pass: k.pass,
    stationReg: k.stationReg,
    profile: "home",
    policy: k.state.policy,
    workerId: "w1",
    now: k.now,
  })
  k.clock.t += 35_000
  const supStats = await drainSupervisorNotifications({ ctx: k.ctx, pass: k.pass, state: k.state, now: k.now })
  assert.equal(supStats.sent, 1)

  const supMsg = k.synthetics.find((s) => s.metadata.escoffierNotificationId === "sup:o1:n1:stalled")
  assert.ok(supMsg)
  assert.equal(supMsg.sessionID, sup.sessionID)
  assert.equal(supMsg.metadata.recipient, "supervisor")
  assert.notEqual(supMsg.sessionID, head)
})

test("autonomous follow-through runs cheapest-first ladder: 2 nudges -> supervisor notify -> 3 recovers -> one passive park (no approval or restart)", async (t) => {
  const k = await setupKitchen(t, { limit: 1 })
  const head = await k.createHeadSession()
  await ensureSupervisorBinding({
    ctx: k.ctx,
    pass: k.pass,
    stationReg: k.stationReg,
    profile: "home",
    policy: k.state.policy,
    workerId: "w1",
    now: k.now,
  })
  await k.planAndDispatch(
    { id: "o1", nodes: [{ id: "n1", station: "demo", source: "direct:o1:n1", after: [], brief: "Stuck task" }] },
    head,
  )
  await k.tick()

  const readActivity = async () => ({ lastAt: k.clock.t - 2 * 60 * 60_000 })
  const step = () =>
    followThroughTick({
      ctx: k.ctx,
      pass: k.pass,
      state: k.state,
      worker: k.worker,
      now: k.now,
      deps: {},
      readActivity,
    })

  // Step 1: Idle cook nudge #1 arms a 5-min cooldown; calling again immediately skips.
  const r1 = await step()
  assert.equal(r1.nudged, 1)
  const cooldownDeadline = nextFollowThroughDeadline(await k.pass.read(), k.clock.t)
  assert.ok(cooldownDeadline >= k.clock.t + FOLLOW_THROUGH_COOLDOWN_MS - 1_000)
  assert.equal((await step()).nudged, 0, "cooldown must prevent instant ladder collapse")
  k.clock.t = cooldownDeadline + 1

  // Step 2: Idle cook nudge #2
  const r2 = await step()
  assert.equal(r2.nudged, 1)
  k.clock.t += FOLLOW_THROUGH_COOLDOWN_MS + 1

  // Step 3: Notify supervisor (recipient: "supervisor")
  const r3 = await step()
  assert.equal(r3.notified, 1)
  const supNotify = (await k.pass.read()).records.find(
    (r) => r.space === NOTIFY_SPACE && r.data.recipient === "supervisor" && r.data.orderId === "o1",
  )
  assert.ok(supNotify, "supervisor notification must be enqueued")
  k.clock.t += FOLLOW_THROUGH_COOLDOWN_MS + 1

  const prior = (await k.pass.read()).tasks.find(t => t.id === "dispatch:o1:n1")
  assert.ok((await k.invoke("pass_report", { taskId: prior.id, outcome: "failed", summary: "last known failure", ref: null },
    { agent: STATION_AGENT_ID, sessionID: prior.result.sessionID })).ok)

  // Step 4, 5, 6: Autonomous pass_recover (max 3 attempts)
  for (let i = 1; i <= MAX_AUTO_RECOVERS; i++) {
    const recRes = await step()
    assert.equal(recRes.recovered, 1, `expected recover #${i}`)
    await k.tick()
    k.clock.t += FOLLOW_THROUGH_COOLDOWN_MS + 1
  }

  assert.equal((await step()).parked, 1)
  const snap = await k.pass.read()
  assert.equal(snap.records.some(r => r.data.kind === "human_decision"), false)
  assert.equal(snap.orders[0].nodes[0].state, "failed")
  assert.equal(snap.orders[0].nodes[0].held, false)
  const rail = await projectRail({ pass: k.pass, now: k.now(), evidence: new Map(), stations: [{ id: "demo", capacity: 1 }] })
  for (const view of [service.briefing(snap, k.now()), JSON.stringify(rail)]) {
    assert.match(view, /max_auto_recovers_exceeded.*last known failure/)
  }
  await drainHeadNotifications(k)
  const reopened = await openPass({ file: path.join(k.sb.kitchenHome, "escoffier", "home", "pass.sqlite"), profile: "home" })
  try {
    assert.deepEqual((await followThroughTick({ ...k, pass: reopened, deps: {}, readActivity })).actions, [])
    await drainHeadNotifications({ ...k, pass: reopened })
  } finally {
    await reopened.close()
  }
  const notices = k.synthetics.filter(s => s.sessionID === head && s.metadata.kind === "recovery_parked")
  assert.equal(notices.length, 1)
  assert.equal(notices[0].resume, false)
  assert.match(notices[0].text, /max_auto_recovers_exceeded/)
  await k.planAndDispatch({ id: "other", nodes: [
    { id: "n1", station: "demo", source: "direct:other:n1", after: [], brief: "Next" },
  ] }, head)
  await k.tick()
  assert.equal((await k.pass.read()).tasks.find(t => t.id === "dispatch:other:n1").state, "sent")
  assert.equal(MAX_IDLE_NUDGES, 2)
  assert.equal(MAX_AUTO_RECOVERS, 3)
})

async function dismissedKitchen(t, { legacy = false } = {}) {
  const k = await setupKitchen(t)
  const head = { agent: HEAD_AGENT_ID, sessionID: await k.createHeadSession() }
  const ids = ["n1", "n2"]
  await k.planAndDispatch({
    id: "o1",
    nodes: ids.map(id => ({ id, station: "demo", source: `direct:o1:${id}`, after: [], brief: "Test" })),
  }, head.sessionID)
  await k.tick()
  const fail = async (taskId, summary = "Test timed out") => {
    const task = (await k.pass.read()).tasks.find(x => x.id === taskId)
    assert.equal(task.state, "sent")
    const result = await k.invoke("pass_report", { taskId, outcome: "failed", summary, ref: null },
      { agent: STATION_AGENT_ID, sessionID: task.result.sessionID })
    assert.ok(result.ok, JSON.stringify(result))
  }
  const recover = async action => {
    const result = await k.invoke("pass_recover", { orderId: "o1", nodeId: "n1", action, reason: "test" }, head)
    assert.ok(result.ok, JSON.stringify(result))
  }
  const taskIds = ids.map(id => `dispatch:o1:${id}`)
  for (const id of taskIds) await fail(id)
  await k.tick()
  const storedIds = legacy ? taskIds.map(id => `${id}:1`) : taskIds
  if (legacy) {
    const put = await k.pass.apply({ type: "put", id: "legacy", now: k.now(), space: "dismissed",
      key: "o1", version: 0, data: { taskIds: storedIds } })
    assert.ok(put.ok, JSON.stringify(put))
  } else {
    await recover("dismiss")
  }
  const step = async (retryState) => {
    const snap = await k.pass.read()
    assert.deepEqual(snap.records.find(r => r.space === "dismissed" && r.key === "o1").data.taskIds, storedIds)
    const state = id => snap.tasks.find(task => task.id === id)?.state
    assert.equal(state(taskIds[0]), retryState ? "superseded" : "failed")
    assert.equal(state(taskIds[1]), "failed")
    assert.equal(state("dispatch:o1:n1#2"), retryState)
    return followThroughTick({ ...k, deps: {}, readActivity: async () => ({ lastAt: 0 }) })
  }
  return { ...k, step, fail, retry: async () => { await recover("retry"); await k.tick() } }
}

test("follow-up planning freezes predecessors, warns on local issues and rechecks every node at dispatch", async t => {
  const k = await setupKitchen(t, {
    catalog: [{ product: "Shop", area: "cart", station: "demo", requires: [] }],
    deps: { verifyClaim: async () => assert.fail("planning must not call a provider") },
  })
  const head = { agent: HEAD_AGENT_ID, sessionID: await k.createHeadSession() }
  const invoke = (tool, args) => k.invoke(tool, args, head)
  const apply = async (type, fields) => {
    const result = await k.pass.apply({ type, now: k.now(), id: `op:${k.now()}`, ...fields })
    assert.ok(result.ok, JSON.stringify(result))
    return result.value
  }
  const first = { id: "a", station: "demo", source: "github:example/demo#7", after: [], brief: "Fix" }
  const second = { ...first, id: "b", source: "direct:old:b" }
  await apply("submit", { order: { id: "old", nodes: [first, second] } })
  const fail = async nodeId => {
    await apply("reserve", { orderId: "old", nodeId, limit: 2, occupied: [] })
    const task = await apply("lease", { kind: "station", target: "demo", worker: "w", ttl: 60000 })
    await apply("settle", { taskId: task.id, state: "failed", fence: task.fence, due: null, result: null })
  }
  await fail("a")
  const route = { product: "Shop", areas: ["cart"], mode: "build", orderId: "next", brief: "See github:example/demo#7" }
  for (const replaces of ["old", [1], ["old", "old"], ["next"], ["bad id"], null]) {
    assert.equal((await invoke("pass_plan", { ...route, replaces })).reason, "invalid_replaces")
  }
  assert.equal((await invoke("pass_plan", { ...route, replaces: ["absent"] })).reason, "unknown_predecessor")
  assert.deepEqual((await invoke("pass_plan", route)).warnings, [])
  const args = { ...route, issue: 7, replaces: ["old"] }
  const plan = await invoke("pass_plan", args)
  assert.deepEqual(plan.replaces, ["old"])
  assert.equal(plan.warnings[0].dismissed, false)
  const frozen = (await k.pass.read()).records.find(r => r.key === plan.proposalId).data.proposal
  assert.equal(digestObject(frozen), plan.digest)
  assert.deepEqual(frozen.payload.order.replaces, ["old"])
  delete frozen.payload.order.replaces
  assert.notEqual(digestObject(frozen), plan.digest)
  await apply("reserve", { orderId: "old", nodeId: "b", limit: 2, occupied: [] })
  for (const refusal of [
    await invoke("pass_plan", args),
    await invoke("pass_dispatch", { proposalId: plan.proposalId }),
  ]) {
    assert.equal(refusal.reason, "predecessor_running")
    assert.equal(refusal.nodeId, "b")
    assert.match(refusal.nextAction, /old/)
  }
  assert.equal((await k.pass.read()).orders.length, 1)
  const task = await apply("lease", { kind: "station", target: "demo", worker: "w", ttl: 60000 })
  await apply("settle", { taskId: task.id, state: "failed", fence: task.fence, due: null, result: null })
  await apply("put", { space: "dismissed", key: "old", version: 0, data: {
    taskIds: ["dispatch:old:a", "dispatch:old:b"], reason: "wait for upstream",
  } })
  const explicit = await invoke("pass_plan", { order: { id: "follow", nodes: [first] }, replaces: ["old"] })
  assert.equal(explicit.warnings[0].dismissed, true)
  assert.equal(explicit.warnings[0].dismissalReason, "wait for upstream")
  const sent = await invoke("pass_dispatch", { proposalId: explicit.proposalId })
  assert.deepEqual(sent.replaces, ["old"])
  const status = await invoke("pass_status", { orderId: "old" })
  assert.equal(status.orders[0].replacedBy, "follow")
  assert.equal(status.orders[0].nodes[0].held, true)
  const target = { orderId: "old", nodeId: "a", reason: "late" }
  assert.equal((await invoke("pass_recover", { ...target, action: "retry" })).reason, "order_replaced")
  assert.equal((await escalateDecision({ ...k, ...target })).reason, "order_replaced")
  await apply("put", { space: FOLLOW_THROUGH_SPACE, key: "old:a", version: 0, data: { ...target, nextActionAt: k.now() } })
  assert.equal(nextFollowThroughDeadline(await k.pass.read(), k.now()), null)
  assert.deepEqual((await followThroughTick({ ...k, deps: {} })).actions, [])
})

test("follow-through leaves dismissed failures quiet without a later attempt", async t => {
  const k = await dismissedKitchen(t)
  const before = await k.pass.read()
  assert.deepEqual((await k.step()).actions, [])
  assert.deepEqual(await k.pass.read(), before)
})

test("follow-through keeps dismissals without usable task IDs quiet", async t => {
  const k = await dismissedKitchen(t)
  await k.retry()
  let version = 1
  for (const data of [{ orderId: "o1" }, { taskIds: [] }, { taskIds: ["unknown"] }]) {
    const put = await k.pass.apply({ type: "put", id: `legacy:${version}`, now: k.now(), space: "dismissed",
      key: "o1", version: version++, data })
    assert.ok(put.ok, JSON.stringify(put))
    const result = await followThroughTick({ ...k, deps: {}, readActivity: async () => ({ lastAt: 0 }) })
    assert.deepEqual(result.actions, [])
  }
})

test("follow-through notifies the supervisor about an uncertain retry after the quiet period", async t => {
  const k = await dismissedKitchen(t)
  k.ctx.session.prompt = async () => { throw new Error("Ambiguous send") }
  await k.retry()
  assert.deepEqual((await k.step("uncertain")).actions, [])
  k.clock.t += 60 * 60_000
  assert.deepEqual((await k.step("uncertain")).actions, [{ orderId: "o1", nodeId: "n1", step: "notify_supervisor" }])
})

test("follow-through nudges a stalled retry but not its dismissed sibling", async t => {
  const k = await dismissedKitchen(t)
  await k.retry()
  assert.deepEqual((await k.step("sent")).actions, [{ orderId: "o1", nodeId: "n1", step: "nudge", count: 1 }])
  const follow = (await k.pass.read()).records.find(r => r.space === FOLLOW_THROUGH_SPACE)
  assert.equal(follow.data.lastTaskId, "dispatch:o1:n1#2")
})

for (const [step, summary, legacy] of [
  ["recover", "Test timed out", false],
  ["recover", "ssh: No route to host", true],
]) {
  test(`follow-through can ${step} a failed retry alongside a dismissed sibling${legacy ? " (legacy taskIds)" : ""}`, async t => {
    const k = await dismissedKitchen(t, { legacy })
    await k.retry()
    await k.fail("dispatch:o1:n1#2", summary)
    await k.tick()
    const first = await k.step("failed")
    assert.deepEqual((await k.step("failed")).actions, [], "retry respects the supervisor cooldown")
    k.clock.t += FOLLOW_THROUGH_COOLDOWN_MS + 1
    const second = await k.step("failed")
    assert.deepEqual([...first.actions, ...second.actions].map(a => [a.nodeId, a.step]),
      [["n1", "notify_supervisor"], ["n1", step]])
    const snap = await k.pass.read()
    assert.equal(snap.orders[0].nodes.find(n => n.id === "n1").attempt, 3)
  })
}

test("a late answer cannot reopen attempt 9; manual replacement and dismissal clear all decision views", async t => {
  const k = await setupKitchen(t)
  const head = { agent: HEAD_AGENT_ID, sessionID: await k.createHeadSession() }
  const target = { orderId: "stuck", nodeId: "branch" }
  const ask = reason => escalateDecision({ ...k, ...target, stationId: "demo", reason })
  const answer = decisionId => k.invoke("pass_recover", { action: "answer", decisionId, answer: "retry" }, head)
  const checkViews = async ids => {
    const status = await k.invoke("pass_status", {}, head)
    const { briefing } = await k.invoke("pass_briefing", {}, head)
    const rail = await projectRail({ pass: k.pass, now: k.now(), profile: "home", stations: [{ id: "demo", capacity: 1 }] })
    assert.deepEqual(status.pendingDecisions.map(d => d.id), ids)
    assert.deepEqual((rail.decisions ?? []).map(d => d.id), ids)
    assert.deepEqual([...briefing.matchAll(/Decision (esc-\S+)/g)].map(m => m[1]), ids)
  }
  const run = async (type, fields) => {
    const res = await k.pass.apply({ type, id: `cmd:${k.now()}`, now: k.now(), ...fields })
    assert.ok(res.ok, `${type}: ${res.code}`)
    return res.value
  }
  await run("submit", { order: { id: "stuck", nodes: [
    { id: "branch", station: "demo", after: [], brief: "test", source: "direct:stuck:branch" },
  ] } })
  let first, second
  for (let attempt = 1; attempt <= 9; attempt++) {
    if (attempt > 1) await run("retry", { ...target, rev: (await k.pass.read()).rev, reason: "retry", rebind: false })
    const task = await run("reserve", { ...target, occupied: [], limit: 1 })
    await run("lease", { kind: "station", target: "demo", worker: "w", ttl: 1000 })
    await run("settle", { taskId: task.id, fence: 1, state: "failed", result: null, due: null })
    await run("release", target)
    if (attempt === 4) first = (await ask("max_auto_recovers_exceeded")).decisionId
    if (attempt === 8) {
      second = (await ask("max_auto_recovers_exceeded")).decisionId
      assert.notEqual(first, second)
      await checkViews([second])
      const before = await k.pass.read()
      assert.equal((await answer(first)).reason, "decision_superseded")
      assert.deepEqual(await k.pass.read(), before, "no consent, answer, notification or retry")
    }
  }
  await checkViews([])
  const manual = await ask("conflict")
  assert.equal((await ask("conflict")).decisionId, manual.decisionId)
  const apply = k.pass.apply
  let latest
  k.pass.apply = async command => {
    if (command.id.startsWith("decision:answer-retry:")) {
      k.pass.apply = apply
      latest = await ask("updated conflict")
    }
    return apply(command)
  }
  assert.equal((await answer(manual.decisionId)).reason, "decision_answer_conflict")
  assert.equal((await k.pass.read()).records.some(r => r.data?.kind === "human_decision_answered"), false)
  await checkViews([latest.decisionId])
  assert.equal((await answer(manual.decisionId)).reason, "decision_superseded")
  const dismissed = await k.invoke("pass_recover", { ...target, action: "dismiss", reason: "stop" }, head)
  assert.ok(dismissed.ok, JSON.stringify(dismissed))
  await checkViews([])
  assert.equal((await answer(latest.decisionId)).reason, "decision_superseded")
  assert.equal((await ask("late")).ok, false)
  assert.equal((await k.pass.read()).orders[0].nodes[0].attempt, 9)
})

test("startup fences legacy answers after batch finish, retry reservation and batch resume", async t => {
  let consents = 0
  const k = await setupKitchen(t, { deps: { verifyConsent: async () => { consents++; return true } } })
  const head = { agent: HEAD_AGENT_ID, sessionID: await k.createHeadSession() }
  const config = { file: path.join(k.sb.kitchenHome, "escoffier", "home", "pass.sqlite"), profile: "home" }
  const run = async (type, fields) => {
    const res = await k.pass.apply({ type, id: `op:${k.now()}`, now: k.now(), ...fields })
    assert.ok(res.ok, `${type}: ${res.code}`)
    return res.value
  }
  const target = orderId => ({ orderId, nodeId: "branch" })
  const ask = (orderId, key, taskId = null) => run("put", {
    space: "decision", key, id: `decision:escalate:${key}`, version: 0,
    data: { kind: "human_decision", status: "pending", stationId: "demo", ...target(orderId), taskId },
  })
  const reserve = orderId => run("reserve", { ...target(orderId), occupied: [], limit: 4 })
  const retry = async orderId => run("retry", { ...target(orderId), rev: (await k.pass.read()).rev, reason: "retry", rebind: false })
  const dispatch = async (orderId, state = "failed") => {
    const { id: taskId } = await reserve(orderId)
    await run("lease", { kind: "station", target: "demo", worker: "w", ttl: 1000 })
    await run("settle", { taskId, fence: 1, state, result: null, due: null })
    return taskId
  }
  for (const orderId of ["retry", "resume", "finish", "waiting"]) {
    await run("submit", { order: { id: orderId, nodes: [
      { id: "branch", station: "demo", after: [], brief: "test", source: `direct:${orderId}:branch` },
    ] } })
  }
  const legacy = []
  for (let attempt = 1; attempt <= 9; attempt++) {
    if (attempt > 1) await retry("retry")
    await dispatch("retry")
    await run("release", target("retry"))
    if (attempt === 8) legacy.push(await ask("retry", "after-failed-eight"))
  }
  await dispatch("resume")
  legacy.push(await ask("resume", "before-resume"))
  await run("batch", { commands: [
    { type: "resume", id: "resume", now: k.now(), ...target("resume"), sessionID: "s", reason: "resume", rev: (await k.pass.read()).rev },
  ] })
  const taskId = await dispatch("finish", "sent")
  legacy.push(await ask("finish", "before-finish", taskId))
  await run("batch", { commands: [
    { type: "put", id: "delivery", now: k.now(), space: "delivery", key: taskId, version: 0, data: { outcome: "done" } },
    { type: "finish", id: "finish", now: k.now(), taskId, state: "done", result: null },
  ] })
  await dispatch("waiting")
  await run("release", target("waiting"))
  await retry("waiting")
  const kept = [await ask("waiting", "after-retry")]
  await reserve("waiting")

  // Restore only the pre-fix records; retain the authentic event receipts.
  const db = new DatabaseSync(config.file)
  try {
    for (const {key, data} of legacy) db.prepare("UPDATE records SET version=1,data=? WHERE space='decision' AND key=?")
      .run(JSON.stringify(data), key)
  } finally {
    db.close()
  }
  const reconcile = async () => (await openPass(config)).close()
  await reconcile()
  const before = await k.pass.read()
  for (const {key} of legacy) {
    const result = await k.invoke("pass_recover", { action: "answer", decisionId: key, answer: "retry" }, head)
    assert.equal(result.reason, "decision_superseded", key)
  }
  assert.equal(consents, 0)
  assert.deepEqual(await k.pass.read(), before, "no answer, notification, consent proposal or restart")
  for (const orderId of ["finish", "retry"]) {
    const escalation = await escalateDecision({ ...k, ...target(orderId), stationId: "demo",
      reason: orderId === "finish" ? "external_merge_unverified" : "current_failure" })
    assert.ok(escalation.ok)
    kept.push(escalation.record)
  }
  const current = await k.pass.read()
  for (const {key} of kept) assert.equal(current.records.find(r => r.key === key).data.status, "pending", key)
  await reconcile()
  assert.deepEqual(await k.pass.read(), current)
})

test("strict verifyConsent forces quiet parking follow-through and never bypasses consent", async (t) => {
  let consentCalled = false
  const k = await setupKitchen(t, {
    limit: 1,
    deps: {
      verifyConsent: async () => {
        consentCalled = true
        return false
      },
    },
  })
  const head = await k.createHeadSession()
  const sup = await ensureSupervisorBinding({
    ctx: k.ctx,
    pass: k.pass,
    stationReg: k.stationReg,
    profile: "home",
    policy: k.state.policy,
    workerId: "w1",
    now: k.now,
  })
  await k.pass.apply({
    type: "submit",
    id: "submit:o1",
    now: k.now(),
    order: { id: "o1", nodes: [{ id: "n1", station: "demo", source: "direct:o1:n1", after: [], brief: "Strict task" }] },
  })
  await k.tick()
  const taskId = "dispatch:o1:n1"
  const cookPrompt = k.prompts.find((p) => p.metadata.orderId === "o1")
  assert.ok(cookPrompt)
  await k.invoke("pass_report", { taskId, outcome: "failed", summary: "boom", ref: null }, {
    agent: STATION_AGENT_ID,
    sessionID: cookPrompt.sessionID,
  })
  await k.tick()

  const strictDeps = {
    verifyConsent: async () => {
      consentCalled = true
      return false
    },
  }
  // Notify supervisor first (failed task skips cook nudge), then quiet parking (NO auto recover!).
  const r1 = await followThroughTick({
    ctx: k.ctx,
    pass: k.pass,
    state: k.state,
    worker: k.worker,
    now: k.now,
    deps: strictDeps,
    cooldownMs: 0,
  })
  assert.equal(r1.notified, 1)
  assert.equal(r1.recovered, 0)

  const r2 = await followThroughTick({
    ctx: k.ctx,
    pass: k.pass,
    state: k.state,
    worker: k.worker,
    now: k.now,
    deps: strictDeps,
    cooldownMs: 0,
  })
  assert.equal(r2.parked, 1)
  assert.equal(r2.recovered, 0)
  assert.equal(consentCalled, false, "must never attempt or bypass verifyConsent during autonomous follow-through")

  // Omitted deps and non-auto mode also fail closed to quiet parking.
  const prevMode = k.state.policy.mode
  k.state.policy.mode = "observe"
  assert.equal(
    (await followThroughTick({ ctx: k.ctx, pass: k.pass, state: k.state, worker: k.worker, now: k.now, cooldownMs: 0 })).recovered,
    0,
  )
  k.state.policy.mode = prevMode

  // Verify the station supervisor tool `pass_escalate` verifies session binding and refuses bad callers.
  const escTool = createEscalateTool({ pass: k.pass, state: k.state, now: k.now })
  const denied = JSON.parse(
    (await escTool.execute({ orderId: "o1", nodeId: "n1", reason: "needs input" }, { agent: "build", sessionID: "x" })).content,
  )
  assert.equal(denied.ok, false)
  const spoofed = JSON.parse(
    (await escTool.execute({ orderId: "o1", nodeId: "n1", stationId: "demo", reason: "spoof" }, { agent: STATION_AGENT_ID, sessionID: "foreign" })).content,
  )
  assert.equal(spoofed.reason, "unbound_station_caller")
  const okEsc = JSON.parse(
    (
      await escTool.execute(
        { orderId: "o1", nodeId: "n1", stationId: "demo", reason: "manual_question", summary: "Ship or hold?" },
        { agent: STATION_AGENT_ID, sessionID: sup.sessionID },
      )
    ).content,
  )
  assert.equal(okEsc.ok, true)
  const dec = (await k.pass.read()).records.find((r) => r.space === "decision" && r.key === okEsc.decisionId)
  assert.equal(dec.data.kind, "human_decision")
  assert.equal(dec.data.category, "uncategorized")
  assert.equal(dec.data.status, "pending")
  assert.equal(dec.data.humanApproved, undefined)
  assert.ok(head)
})

test("pass_recover action 'answer' settles pending human_decision via advancesDecision with strict validation and Head-only auth", async (t) => {
  const k = await setupKitchen(t)
  const head = await k.createHeadSession()
  const sup = await ensureSupervisorBinding({
    ctx: k.ctx,
    pass: k.pass,
    stationReg: k.stationReg,
    profile: "home",
    policy: k.state.policy,
    workerId: "w1",
    now: k.now,
  })
  const escTool = createEscalateTool({ pass: k.pass, state: k.state, now: k.now })
  const created = JSON.parse(
    (
      await escTool.execute(
        { orderId: "o1", nodeId: "n1", stationId: "demo", reason: "choose_strategy", summary: "Option A or B?" },
        { agent: STATION_AGENT_ID, sessionID: sup.sessionID },
      )
    ).content,
  )
  assert.equal(created.ok, true)
  const decisionId = created.decisionId

  // Non-Head caller rejected.
  await assert.rejects(
    k.invoke("pass_recover", { action: "answer", decisionId, answer: "Option A" }, { agent: STATION_AGENT_ID, sessionID: "x" }),
    /cannot invoke/,
  )

  // Invalid inputs rejected.
  for (const bad of [
    { action: "answer", decisionId, answer: "   " },
    { action: "answer", decisionId: "bad id!", answer: "yes" },
    { action: "answer", decisionId, answer: "yes", extra: true },
    { action: "answer", decisionId, answer: "yes", orderId: "o1" },
  ]) {
    const res = await k.invoke("pass_recover", bad, { agent: HEAD_AGENT_ID, sessionID: head })
    assert.equal(res.reason, "invalid_recover_args", JSON.stringify(bad))
  }

  // Non-existent decision rejected.
  assert.equal(
    (await k.invoke("pass_recover", { action: "answer", decisionId: "missing-dec", answer: "yes" }, { agent: HEAD_AGENT_ID, sessionID: head })).reason,
    "decision_not_found",
  )

  // Non-human_decision rejected.
  await k.pass.apply({
    type: "put",
    id: "dec:other",
    now: k.now(),
    space: "decision",
    key: "other-dec",
    version: 0,
    data: { status: "pending", proposal: { proposalId: "other-dec", action: "dispatch_order", profile: "home" } },
  })
  assert.equal(
    (await k.invoke("pass_recover", { action: "answer", decisionId: "other-dec", answer: "yes" }, { agent: HEAD_AGENT_ID, sessionID: head })).reason,
    "decision_not_human_decision",
  )

  // Valid answer succeeds and sets status=consumed, answer, consumedAt, settledAt.
  const ans = await k.invoke(
    "pass_recover",
    { action: "answer", decisionId, answer: "Proceed with Option A" },
    { agent: HEAD_AGENT_ID, sessionID: head },
  )
  assert.equal(ans.ok, true)
  assert.equal(ans.status, "consumed")
  assert.equal(ans.answer, "Proceed with Option A")
  assert.ok(Number.isFinite(ans.consumedAt))
  assert.ok(Number.isFinite(ans.settledAt))

  const stored = (await k.pass.read()).records.find((r) => r.space === "decision" && r.key === decisionId).data
  assert.equal(stored.status, "consumed")
  assert.equal(stored.answer, "Proceed with Option A")
  assert.equal(stored.consumedAt, ans.consumedAt)
  assert.equal(stored.settledAt, ans.settledAt)
  assert.equal(stored.humanApproved, undefined)

  // Station supervisor is notified that the decision was answered (without raw answer prose).
  const supAnswerNotice = (await k.pass.read()).records.find(
    (r) => r.space === NOTIFY_SPACE && r.data.kind === "human_decision_answered" && r.data.recipient === "supervisor",
  )
  assert.ok(supAnswerNotice)
  assert.equal(supAnswerNotice.data.stationId, "demo")

  // Answering a second time is rejected as already settled.
  assert.equal(
    (await k.invoke("pass_recover", { action: "answer", decisionId, answer: "Option B" }, { agent: HEAD_AGENT_ID, sessionID: head })).reason,
    "decision_already_settled",
  )
})

test("checkExternalMerges polls held open PRs via verifyDelivery with 5->60 min exponential backoff and detects merge", async (t) => {
  let prState = "open"
  let forgeCalls = 0
  let boardActive = {}
  const deps = {
    forgeRead: async (ref) => {
      forgeCalls++
      return {
        forge: ref.forge,
        repo: ref.repo,
        number: ref.number,
        base: ref.base,
        head: ref.head,
        state: prState,
        mergeSha: prState === "merged" ? "c".repeat(40) : null,
        files: ["src/app.js"],
        ci: "passed",
        approvals: 1,
        unresolved: 0,
        mergeable: true,
        complete: true,
      }
    },
    readBoard: () => ({
      ok: true,
      missing: Object.keys(boardActive).length === 0,
      board: { stationId: "demo", active: boardActive, history: [] },
    }),
  }
  const k = await setupKitchen(t, { limit: 1, deps })
  const head = await k.createHeadSession()
  const ref = { forge: "github", repo: "example/demo", number: 42, base: "main", head: HEAD_SHA }

  await k.planAndDispatch(
    { id: "o1", nodes: [{ id: "n1", station: "demo", source: "build:o1:n1", after: [], brief: "Ship PR" }] },
    head,
  )
  await k.tick()
  const p = k.prompts.find((x) => x.metadata.orderId === "o1")
  assert.equal(
    (await k.invoke("pass_report", { taskId: "dispatch:o1:n1", outcome: "pr-open", summary: "PR opened", ref }, {
      agent: STATION_AGENT_ID,
      sessionID: p.sessionID,
    })).ok,
    true,
  )
  boardActive = {
    "o1-n1": {
      ticket: "o1-n1",
      source: "build:o1:n1",
      state: "PR_OPEN",
      headSha: HEAD_SHA,
      internalReviewVerdict: "PASS",
    },
  }

  // Verify exponential backoff schedule: 5m, 10m, 20m, 40m, 60m, 60m...
  assert.deepEqual(EXTERNAL_MERGE_BACKOFF_MS, [
    5 * 60_000,
    10 * 60_000,
    20 * 60_000,
    40 * 60_000,
    60 * 60_000,
  ])

  for (const expectedDelay of [...EXTERNAL_MERGE_BACKOFF_MS, 60 * 60_000]) {
    const before = k.clock.t
    const res = await checkExternalMerges({
      pass: k.pass,
      product,
      state: k.state,
      now: k.now,
      kitchenHome: k.sb.kitchenHome,
      deps,
      worker: k.worker,
    })
    assert.equal(res.checked, 1)
    assert.equal(res.stillOpen, 1)
    assert.equal(res.merged, 0)
    assert.equal(res.results[0].observedState, "open")

    const snap = await k.pass.read()
    const deadline = nextExternalMergeDeadline(snap, before)
    assert.ok(deadline >= before + expectedDelay && deadline <= before + expectedDelay + 1_000,
      `expected delay ~${expectedDelay}, got ${deadline - before}`)

    // Before deadline, checkExternalMerges skips it without calling forgeRead.
    const callsBefore = forgeCalls
    const skipRes = await checkExternalMerges({
      pass: k.pass,
      product,
      state: k.state,
      now: k.now,
      kitchenHome: k.sb.kitchenHome,
      deps,
      worker: k.worker,
    })
    assert.equal(skipRes.checked, 0)
    assert.equal(forgeCalls, callsBefore)

    k.clock.t = deadline + 1
  }

  // PR merges externally -> detected on next check, notifies supervisor.
  prState = "merged"
  await reviewHead(k.ctx, p.sessionID, HEAD_SHA, k.now())
  const mergedRes = await checkExternalMerges({
    ctx: k.ctx,
    pass: k.pass,
    product,
    state: k.state,
    now: k.now,
    kitchenHome: k.sb.kitchenHome,
    deps,
    worker: k.worker,
  })
  assert.equal(mergedRes.checked, 1)
  assert.equal(mergedRes.merged, 1)

  const snapAfter = await k.pass.read()
  const extRec = snapAfter.records.find((r) => r.space === EXTERNAL_MERGE_SPACE && r.key === "dispatch:o1:n1")
  assert.equal(extRec.data.status, "merged")
  assert.equal(nextExternalMergeDeadline(snapAfter, k.clock.t), null)
  const supNotice = snapAfter.records.find(
    (r) => r.space === NOTIFY_SPACE && r.data.kind === "external_merge_detected" && r.data.recipient === "supervisor",
  )
  assert.ok(supNotice)
})

test("checkExternalMerges escalates unverified merges without releasing and stops polling closed PRs", async (t) => {
  let prState = "merged"
  let ci = "failed"
  const deps = {
    forgeRead: async (ref) => ({
      forge: ref.forge,
      repo: ref.repo,
      number: ref.number,
      base: ref.base,
      head: ref.head,
      state: prState,
      mergeSha: prState === "merged" ? "d".repeat(40) : null,
      files: ["src/auth/login.js"],
      ci,
      approvals: 0,
      unresolved: 1,
      mergeable: true,
      complete: true,
    }),
    readBoard: () => ({ ok: true, missing: true, board: { stationId: "demo", active: {}, history: [] } }),
  }
  const k = await setupKitchen(t, { limit: 2, deps })
  const head = await k.createHeadSession()
  const ref1 = { forge: "github", repo: "example/demo", number: 7, base: "main", head: HEAD_SHA }
  const ref2 = { forge: "github", repo: "example/demo", number: 8, base: "main", head: "e".repeat(40) }
  await k.planAndDispatch(
    { id: "o1", nodes: [{ id: "n1", station: "demo", source: "build:o1:n1", after: [], brief: "PR 1" }] },
    head,
  )
  await k.planAndDispatch(
    { id: "o2", nodes: [{ id: "n1", station: "demo", source: "build:o2:n1", after: [], brief: "PR 2" }] },
    head,
  )
  await k.tick()
  const p1 = k.prompts.find((x) => x.metadata.orderId === "o1")
  const p2 = k.prompts.find((x) => x.metadata.orderId === "o2")
  await k.invoke("pass_report", { taskId: "dispatch:o1:n1", outcome: "pr-open", summary: "PR 1", ref: ref1 }, {
    agent: STATION_AGENT_ID, sessionID: p1.sessionID,
  })
  await k.invoke("pass_report", { taskId: "dispatch:o2:n1", outcome: "pr-open", summary: "PR 2", ref: ref2 }, {
    agent: STATION_AGENT_ID, sessionID: p2.sessionID,
  })

  // Unverified merged PR escalates instead of releasing.
  const firstCheck = await checkExternalMerges({
    pass: k.pass, product, state: k.state, now: k.now, kitchenHome: k.sb.kitchenHome, deps, worker: k.worker,
  })
  assert.equal(firstCheck.unverified, 2)
  assert.equal(firstCheck.merged, 0)
  const lateFailure = await k.invoke("pass_report", {
    taskId: "dispatch:o1:n1", outcome: "failed", summary: "Could not verify", ref: null,
  }, { agent: STATION_AGENT_ID, sessionID: p1.sessionID })
  assert.equal(lateFailure.reason, "landed-reconciliation")
  const snap1 = await k.pass.read()
  assert.equal(snap1.orders.find((o) => o.id === "o1").nodes[0].held, true)
  assert.ok(snap1.records.some((r) => r.space === "decision" && r.data.reason === "external_merge_unverified"))

  // A merge with no Head origin stays held and retries routing with backoff.
  await k.pass.apply({
    type: "submit", id: "submit:o3", now: k.now(),
    order: { id: "o3", nodes: [{ id: "n1", station: "demo", source: "build:o3:n1", after: [], brief: "PR 3" }] },
  })
  await k.pass.apply({
    type: "put", id: "del:o3", now: k.now(), space: "delivery", key: "dispatch:o3:n1", version: 0,
    data: { taskId: "dispatch:o3:n1", outcome: "pr-open", ref: ref2 },
  })
  await k.pass.apply({
    type: "reserve", id: "res:o3", now: k.now(), orderId: "o3", nodeId: "n1", limit: 3, occupied: [],
  })
  const unrouted = await checkExternalMerges({ ...k, product, kitchenHome: k.sb.kitchenHome, deps })
  assert.equal(unrouted.results[0].reason, "escalation_origin_missing")
  assert.match(unrouted.results[0].nextAction, /orderId or taskId/)
  const waiting = await k.pass.read()
  assert.equal(waiting.orders.find(o => o.id === "o3").nodes[0].held, true)
  const nextCheckAt = nextExternalMergeDeadline(waiting, k.clock.t)
  assert.ok(nextCheckAt > k.clock.t)

  // A closed PR stops polling and notifies the supervisor.
  k.clock.t = nextCheckAt + 1
  prState = "closed"
  ci = "passed"
  const closedCheck = await checkExternalMerges({
    pass: k.pass, product, state: k.state, now: k.now, kitchenHome: k.sb.kitchenHome, deps, worker: k.worker,
  })
  assert.equal(closedCheck.closed, 1)
  const snap2 = await k.pass.read()
  assert.equal(snap2.records.find((r) => r.space === EXTERNAL_MERGE_SPACE && r.key === "dispatch:o3:n1").data.status, "closed")
  assert.equal(nextExternalMergeDeadline(snap2, k.clock.t), null)
  assert.ok(snap2.records.some((r) => r.space === NOTIFY_SPACE && r.data.kind === "external_pr_closed"))
})

test("stale-attempt guard blocks auto-recover if task changed, and non-local workers skip remote stations", async (t) => {
  const k = await setupKitchen(t, { limit: 1 })
  const head = await k.createHeadSession()
  await k.planAndDispatch(
    { id: "o1", nodes: [{ id: "n1", station: "demo", source: "direct:o1:n1", after: [], brief: "Stuck" }] },
    head,
  )
  await k.tick()

  // Non-local worker (empty activeLocalStationIds) must skip completely.
  const savedLocal = k.state.policy.activeLocalStationIds
  k.state.policy.activeLocalStationIds = new Set()
  const remoteRes = await followThroughTick({
    ctx: k.ctx, pass: k.pass, state: k.state, worker: k.worker, now: k.now, deps: {}, cooldownMs: 0,
    readActivity: async () => ({ lastAt: k.clock.t - 2 * 60 * 60_000 }),
  })
  assert.equal(remoteRes.nudged + remoteRes.notified + remoteRes.recovered + remoteRes.escalated, 0)
  k.state.policy.activeLocalStationIds = savedLocal

  // Stale approvedTaskId refuses recovery without stopping the healthy current attempt.
  const { executeRecoverAction } = await import("../../src/host/recover-tool.js")
  const staleRes = await executeRecoverAction({
    ctx: k.ctx, pass: k.pass, state: k.state, worker: k.worker, now: k.now,
    orderId: "o1", nodeId: "n1", action: "retry", reason: "stale", proposalId: "p-stale",
    approvedTaskId: "dispatch:o1:n1#99",
  })
  assert.equal(staleRes.reason, "node_already_retried")
  const missingTaskId = await executeRecoverAction({
    ctx: k.ctx, pass: k.pass, state: k.state, worker: k.worker, now: k.now,
    orderId: "o1", nodeId: "n1", action: "retry", reason: "no-id", proposalId: "p-missing",
  })
  assert.equal(missingTaskId.reason, "missing_approved_task_id")
  assert.equal((await k.pass.read()).orders[0].nodes[0].state, "reserved")
})

test("pass_recover action 'answer' delivers answer to bound order session and pass_status returns escalation question/summary", async (t) => {
  const k = await setupKitchen(t, { limit: 1 })
  const head = await k.createHeadSession()
  await k.planAndDispatch(
    { id: "o1", nodes: [{ id: "n1", station: "demo", source: "direct:o1:n1", after: [], brief: "Need branch choice" }] },
    head,
  )
  await k.tick()

  const { escalateDecision } = await import("../../src/host/supervisor.js")
  const esc = await escalateDecision({
    pass: k.pass,
    state: k.state,
    now: k.now,
    stationId: "demo",
    orderId: "o1",
    nodeId: "n1",
    kind: "human_decision",
    reason: "merge_policy",
    summary: "Should I target main or staging?",
    dedupeKey: "hdec:o1:n1",
  })
  assert.equal(esc.ok, true)

  const statusRes = await k.invoke("pass_status", {}, { agent: HEAD_AGENT_ID, sessionID: head })
  const dec = statusRes.pendingDecisions.find((d) => d.id === esc.decisionId)
  assert.ok(dec, "expected pending decision in pass_status")
  assert.equal(dec.question, "Should I target main or staging?")
  assert.equal(dec.summary, "Should I target main or staging?")
  assert.equal(dec.orderId, "o1")
  assert.equal(dec.nodeId, "n1")
  assert.equal(dec.stationId, "demo")

  const answerText = "Target main and keep PR small"
  const answerRes = await k.invoke(
    "pass_recover",
    { action: "answer", decisionId: esc.decisionId, answer: answerText },
    { agent: HEAD_AGENT_ID, sessionID: head },
  )
  assert.equal(answerRes.ok, true)

  await drainHeadNotifications({ ctx: k.ctx, pass: k.pass, state: k.state, now: k.now })

  const snap = await k.pass.read()
  const orderNotif = snap.records.find(
    (r) => r.space === NOTIFY_SPACE && r.data.recipient === "order" && r.data.orderId === "o1",
  )
  assert.ok(orderNotif, "expected order notification record")
  assert.equal(orderNotif.data.status, "delivered")
  assert.equal(orderNotif.data.answer, answerText)

  const supNotif = snap.records.find(
    (r) => r.space === NOTIFY_SPACE && r.key === `supervisor:decision:${esc.decisionId}:answered`,
  )
  assert.ok(supNotif, "expected supervisor notification record")
  assert.equal("answer" in supNotif.data, false)
  assert.equal(JSON.stringify(supNotif.data).includes(answerText), false)
})

test("pass_escalate accepts structured question and options (putting recommended first), rejects multiple recommended, and formats Head Chef notification", async (t) => {
  const k = await setupKitchen(t, { limit: 1 })
  const head = await k.createHeadSession()
  await k.planAndDispatch(
    { id: "o2", nodes: [{ id: "n1", station: "demo", source: "build:o2:n1", after: [], brief: "Choice needed" }] },
    head,
  )
  await k.tick()

  const { escalateDecision, createEscalateTool } = await import("../../src/host/supervisor.js")
  const { formatNotificationText } = await import("../../src/host/notifications.js")

  // Reject multiple recommended: true options
  const multiRec = await escalateDecision({
    pass: k.pass,
    state: k.state,
    now: k.now,
    stationId: "demo",
    orderId: "o2",
    nodeId: "n1",
    reason: "placement_choice",
    question: "Which placement?",
    options: [
      { id: "a", label: "Option A", recommended: true },
      { id: "b", label: "Option B", recommended: true },
    ],
  })
  assert.equal(multiRec.ok, false)
  assert.equal(multiRec.reason, "multiple_recommended_options")

  // Valid structured escalation reorders recommended first
  const escTool = createEscalateTool({ pass: k.pass, state: k.state, now: k.now })
  const toolResRaw = await escTool.execute(
    {
      stationId: "demo",
      orderId: "o2",
      nodeId: "n1",
      category: "product-purpose",
      reason: "placement_choice",
      question: "Which anticyclone placement should we use?",
      options: [
        { id: "west", label: "Due west (-0.8 sigma)", description: "Closer to 180 deg with trades" },
        { id: "opt", label: "Optimize for 180 deg", description: "Best vector without lift changes", recommended: true },
        { id: "broaden", label: "Broaden scope", description: "Also adjust cove breeze" },
      ],
    },
    { agent: HEAD_AGENT_ID, sessionID: head },
  )
  const toolRes = JSON.parse(toolResRaw.content)
  assert.equal(toolRes.ok, true)

  await drainHeadNotifications(k)
  const notice = k.synthetics.find(s => s.sessionID === head && s.metadata.kind === "human_decision")
  assert.equal(notice.resume, true)
  assert.match(notice.text, /category: product-purpose/)
  assert.match(notice.text, /native question tool/)

  const statusRes = await k.invoke("pass_status", {}, { agent: HEAD_AGENT_ID, sessionID: head })
  const dec = statusRes.pendingDecisions.find((d) => d.id === toolRes.decisionId)
  assert.ok(dec)
  assert.equal(dec.question, "Which anticyclone placement should we use?")
  assert.equal(dec.options.length, 3)
  assert.equal(dec.options[0].id, "opt")
  assert.equal(dec.options[0].recommended, true)

  const notifText = formatNotificationText({
    kind: "human_decision",
    category: dec.category,
    decisionId: toolRes.decisionId,
    orderId: "o2",
    nodeId: "n1",
    stationId: "demo",
    reason: "placement_choice",
    question: dec.question,
    options: dec.options,
  })
  assert.match(notifText, /Optimize for 180 deg \(Recommended\)/)
  assert.match(notifText, /question tool/)
  assert.match(notifText, /pass_recover/)
})

test("worker.tick follow-through passes admitWaitingNodes and wakeStations so autonomous retry succeeds without TypeError", async (t) => {
  const k = await setupKitchen(t, {
    limit: 1,
    deps: {
      enableSupervisors: true,
      readActivity: async () => ({ state: "idle", lastAt: 0 }),
    },
  })
  k.state.policy.mode = "auto"
  const head = await k.createHeadSession()
  await k.planAndDispatch(
    { id: "o3", nodes: [{ id: "n1", station: "demo", source: "direct:o3:n1", after: [], brief: "Auto retry me" }] },
    head,
  )
  await k.tick()

  // Report task as failed + seed follow-through right before autonomous retry (2 nudges + supervisor already notified)
  const { FOLLOW_THROUGH_SPACE } = await import("../../src/host/supervisor.js")
  const t0 = (await k.pass.read()).tasks.find((t) => t.id === "dispatch:o3:n1")
  assert.ok(t0?.result?.sessionID)
  const repRes = await k.invoke(
    "pass_report",
    { taskId: t0.id, outcome: "failed", summary: "simulated failure", ref: null },
    { agent: STATION_AGENT_ID, sessionID: t0.result.sessionID },
  )
  assert.equal(repRes.ok, true)
  await k.pass.apply({
    type: "put",
    id: "ft:seed:o3:n1",
    now: k.now(),
    space: FOLLOW_THROUGH_SPACE,
    key: "o3:n1",
    version: 0,
    data: { nudges: 2, recovers: 0, supervisorNotified: true, escalated: false, lastActionAt: 0 },
  })
  k.clock.t = Math.max(k.clock.t, Date.now()) + 2 * 60 * 60_000
  await k.tick()

  const snap = await k.pass.read()
  const ft = snap.records.find((r) => r.space === FOLLOW_THROUGH_SPACE && r.key === "o3:n1")?.data
  assert.equal(ft.recovers, 1)
  assert.equal(ft.lastRecoverOk, true)
  assert.equal(snap.orders.find((o) => o.id === "o3").nodes[0].attempt, 2)
})

test("answerDecision resumes a held failed node on a new task and delivers taskId in notification", async (t) => {
  const k = await setupKitchen(t, { limit: 1 })
  const head = await k.createHeadSession()
  await k.planAndDispatch(
    { id: "o4", nodes: [{ id: "n1", station: "demo", source: "direct:o4:n1", after: [], brief: "Resume held failed node" }] },
    head,
  )
  await k.tick()
  const t0 = (await k.pass.read()).tasks.find((x) => x.id === "dispatch:o4:n1")
  const repFail = await k.invoke(
    "pass_report",
    { taskId: t0.id, outcome: "failed", summary: "blocked awaiting human", ref: null },
    { agent: STATION_AGENT_ID, sessionID: t0.result.sessionID },
  )
  assert.equal(repFail.ok, true)

  // Ensure slot is held while node is failed (matches worktree-still-present case)
  const snapHeld = await k.pass.read()
  const o4 = snapHeld.orders.find((o) => o.id === "o4")
  if (!o4.nodes[0].held) {
    // Re-hold via direct Pass state isn't possible if already released; skip only if direct orders auto-release in setupKitchen.
    assert.fail("expected failed node to still hold slot before cleanup")
  }

  const { escalateDecision } = await import("../../src/host/supervisor.js")
  const { formatNotificationText } = await import("../../src/host/notifications.js")
  const esc = await escalateDecision({
    pass: k.pass,
    state: k.state,
    now: k.now,
    stationId: "demo",
    orderId: "o4",
    nodeId: "n1",
    taskId: t0.id,
    reason: "placement_choice",
    question: "Which option?",
  })
  assert.equal(esc.ok, true)

  const ans = await k.invoke(
    "pass_recover",
    { action: "answer", decisionId: esc.decisionId, answer: "Pick option 1" },
    { agent: HEAD_AGENT_ID, sessionID: head },
  )
  assert.equal(ans.ok, true)
  assert.equal(ans.resumed, true)
  assert.equal(ans.attempt, 2)
  assert.equal(ans.taskId, "dispatch:o4:n1#2")

  await drainHeadNotifications({ ctx: k.ctx, pass: k.pass, state: k.state, now: k.now })
  const snapAfter = await k.pass.read()
  const orderNotif = snapAfter.records.find(
    (r) => r.space === NOTIFY_SPACE && r.key === `order:decision:${esc.decisionId}:answered`,
  )
  assert.equal(orderNotif.data.taskId, "dispatch:o4:n1#2")
  assert.match(formatNotificationText({ ...orderNotif.data, kind: "human_decision_answered", recipient: "order" }), /taskId: dispatch:o4:n1#2/)

  // Cook reports done on the resumed taskId -> order transitions to done
  const repDone = await k.invoke(
    "pass_report",
    { taskId: "dispatch:o4:n1#2", outcome: "done", summary: "completed after human answer", ref: null },
    { agent: STATION_AGENT_ID, sessionID: t0.result.sessionID },
  )
  assert.equal(repDone.ok, true)
  assert.equal((await k.pass.read()).orders.find((o) => o.id === "o4").nodes[0].state, "done")
})

async function failedDecision(t, { held = false } = {}) {
  const k = await setupKitchen(t, { limit: 1 })
  const head = await k.createHeadSession()
  await k.planAndDispatch(
    { id: "o5", nodes: [{ id: "n1", station: "demo", source: "direct:o5:n1", after: [], brief: "Reopen unheld failed node" }] },
    head,
  )
  await k.tick()
  const t0 = (await k.pass.read()).tasks.find((x) => x.id === "dispatch:o5:n1")
  const repFail = await k.invoke(
    "pass_report",
    { taskId: t0.id, outcome: "failed", summary: "temp failure", ref: null },
    { agent: STATION_AGENT_ID, sessionID: t0.result.sessionID },
  )
  assert.equal(repFail.ok, true)
  if (!held) await k.worker.releaseNode({ orderId: "o5", nodeId: "n1" })

  const { escalateDecision } = await import("../../src/host/supervisor.js")
  const esc = await escalateDecision({
    pass: k.pass,
    state: k.state,
    now: k.now,
    stationId: "demo",
    orderId: "o5",
    nodeId: "n1",
    taskId: t0.id,
    reason: "placement_choice",
    question: "Try again with option B?",
  })
  assert.equal(esc.ok, true)
  return { k, head, esc, sessionID: t0.result.sessionID }
}

async function checkBlockedAnswer(t, reason, held = false) {
  const { k, head, esc, sessionID } = await failedDecision(t, { held })
  const decision = snap => snap.records.find(r => r.space === "decision" && r.key === esc.decisionId).data
  const before = await k.pass.read()
  const node = before.orders[0].nodes[0]
  assert.deepEqual([node.state, node.held], ["failed", held])
  assert.deepEqual([decision(before).kind, decision(before).status], ["human_decision", "pending"])
  const switched = reason === "station_session_in_use" || reason === "bound_session_switched_agent"
  if (switched) {
    k.ctx.__test.sessions.get(sessionID).agent = "build"
    if (reason === "station_session_in_use") k.ctx.__test.running.add(sessionID)
  } else {
    t.mock.method(k.worker, "releaseNode", async args => {
      assert.deepEqual(args, { orderId: "o5", nodeId: "n1", checkOnly: true })
      return { ok: false, reason }
    })
  }

  const answer = "Yes, use option B"
  const caller = { agent: HEAD_AGENT_ID, sessionID: head }
  const respond = () => k.invoke("pass_recover", { action: "answer", decisionId: esc.decisionId, answer }, caller)
  const result = await respond()
  const after = await k.pass.read()
  assert.deepEqual([decision(after).status, decision(after).answer], ["consumed", answer])
  assert.equal(result.answerSaved, true)
  assert.match(result.nextAction, reason === "station_session_in_use" ? /station session.*stop it in OpenCode/i : /reconcile/)
  assert.match(result.nextAction, /retry the node with pass_recover/)
  assert.doesNotMatch(result.nextAction, /ask again|answer again/i)
  assert.deepEqual([result.ok, result.status, result.resumed, result.resumeReason],
    [true, "consumed", false, reason])
  assert.notEqual(result.reopened, true)
  assert.deepEqual(after.orders[0].nodes[0], node)
  assert.deepEqual(after.tasks, before.tasks)
  assert.equal(after.records.some(r => r.key === `order:decision:${esc.decisionId}:answered`), false)
  assert.equal((await respond()).reason, "decision_already_settled")
  assert.deepEqual(await k.pass.read(), after)
  assert.deepEqual((await k.invoke("pass_status", {}, caller)).pendingDecisions, [])
  assert.ok(!(await k.invoke("pass_briefing", {}, caller)).briefing.includes(esc.decisionId))
  const rail = await projectRail({ pass: k.pass, now: k.now(), profile: "home", stations: [{ id: "demo", capacity: 1 }] })
  assert.deepEqual(rail.decisions ?? [], [])

  if (switched) {
    assert.deepEqual(k.ctx.__test.interrupts, [])
    k.ctx.__test.running.delete(sessionID)
  } else k.worker.releaseNode.mock.restore()
  const retry = await k.invoke("pass_recover", { action: "retry", orderId: "o5", nodeId: "n1", reason: "blocker resolved" }, caller)
  assert.equal(retry.taskId, "dispatch:o5:n1#2")
  await k.tick()
  const task = (await k.pass.read()).tasks.find(x => x.id === retry.taskId)
  assert.equal(task.state, "sent")
  if (switched) assert.notEqual(task.result.sessionID, sessionID)
  const messages = await k.ctx.session.context({ sessionID: task.result.sessionID })
  assert.match(JSON.stringify(messages), /Yes, use option B/)
}

for (const reason of ["retained_worktree", "dirty_or_ignored_worktree", "station_session_in_use"]) {
  test(`pass_recover saves the answer without restarting when ${reason} blocks retry`, t => checkBlockedAnswer(t, reason))
}

for (const reason of ["station_session_in_use", "bound_session_switched_agent"]) {
  test(`pass_recover saves the answer without resuming a held node when ${reason}`, t => checkBlockedAnswer(t, reason, true))
}

for (const lookup of ["session", "checkout"]) {
  test(`answer settles without restarting when the ${lookup} lookup throws`, async t => {
    const { k, head, esc, sessionID } = await failedDecision(t)
    const before = await k.pass.read()
    const unavailable = async () => { throw new Error("database is locked") }
    if (lookup === "session") {
      const get = k.ctx.session.get
      t.mock.method(k.ctx.session, "get", args => args.sessionID === sessionID ? unavailable() : get.call(k.ctx.session, args))
    } else t.mock.method(k.worker, "releaseNode", unavailable)

    const result = await k.invoke("pass_recover", { action: "answer", decisionId: esc.decisionId, answer: "B" },
      { agent: HEAD_AGENT_ID, sessionID: head })
    assert.deepEqual([result.ok, result.answerSaved, result.resumed, result.resumeReason],
      [true, true, false, "station_evidence_unreadable"])
    assert.match(result.nextAction, /retry the node with pass_recover/)
    const after = await k.pass.read()
    const decision = after.records.find(r => r.space === "decision" && r.key === esc.decisionId).data
    assert.deepEqual([decision.status, decision.answer], ["consumed", "B"])
    assert.deepEqual(after.orders, before.orders)
    assert.deepEqual(after.tasks, before.tasks)
    assert.equal(after.records.some(r => r.key === `order:decision:${esc.decisionId}:answered`), false)
  })
}

test("answer survives an admission exception without duplicating the committed retry", async t => {
  const { k, head, esc } = await failedDecision(t)
  const admit = k.worker.admitWaitingNodes
  t.mock.method(k.worker, "admitWaitingNodes", async () => {
    await admit()
    throw new Error("admission response lost")
  })
  const respond = () => k.invoke("pass_recover", { action: "answer", decisionId: esc.decisionId, answer: "B" },
    { agent: HEAD_AGENT_ID, sessionID: head })
  const result = await respond()
  assert.deepEqual([result.ok, result.answerSaved, result.reopened, result.attempt], [true, true, true, 2])
  assert.equal(result.resumeReason, "admission_unconfirmed")
  assert.equal(result.taskId, undefined)
  assert.match(result.nextAction, /pass_status.*do not retry/i)
  assert.equal((await respond()).reason, "decision_already_settled")
  assert.equal(k.worker.admitWaitingNodes.mock.callCount(), 1)
  const snap = await k.pass.read()
  assert.equal(snap.records.find(r => r.key === esc.decisionId).data.answer, "B")
  assert.ok(snap.records.some(r => r.key === `supervisor:decision:${esc.decisionId}:answered`))
  assert.equal(snap.orders[0].nodes[0].attempt, 2)
  assert.deepEqual(snap.tasks.filter(t => t.id.startsWith("dispatch:o5:n1#")).map(t => t.id), ["dispatch:o5:n1#2"])
})

test("answer reports a queued retry separately when station capacity is full", async t => {
  const { k, head, esc } = await failedDecision(t)
  await k.planAndDispatch({ id: "busy", nodes: [
    { id: "n1", station: "demo", source: "direct:busy:n1", after: [], brief: "Use the slot" },
  ] }, head)
  const result = await k.invoke("pass_recover", { action: "answer", decisionId: esc.decisionId, answer: "B" },
    { agent: HEAD_AGENT_ID, sessionID: head })
  assert.deepEqual([result.answerSaved, result.reopened, result.resumed, result.resumeReason], [true, true, false, "full"])
  assert.match(result.nextAction, /waiting/)
  assert.equal(result.taskId, undefined)
  const snap = await k.pass.read()
  assert.equal(snap.records.find(r => r.key === esc.decisionId).data.answer, "B")
  const node = snap.orders.find(o => o.id === "o5").nodes[0]
  assert.deepEqual([node.state, node.held, node.attempt], ["waiting", false, 2])
  assert.equal(snap.tasks.some(x => x.id === "dispatch:o5:n1#2"), false)
})

for (const blocked of [true, false]) {
  test(`an answer expiring during ${blocked ? "blocked" : "successful"} retry preflight cannot settle or restart`, async t => {
    const { k, head, esc } = await failedDecision(t)
    const decisionId = "expiring"
    const expiresAt = k.now() + 60_000
    const data = { ...esc.record.data, expiresAt }
    const put = await k.pass.apply({ type: "put", id: "ask-expiring", now: k.now(),
      space: "decision", key: decisionId, version: 0, data })
    assert.ok(put.ok)
    const before = await k.pass.read()
    t.mock.method(k.worker, "releaseNode", async () => {
      k.clock.t = expiresAt + 1
      return blocked ? { ok: false, reason: "retained_worktree" } : { ok: true }
    })
    const result = await k.invoke("pass_recover", { action: "answer", decisionId, answer: "B" },
      { agent: HEAD_AGENT_ID, sessionID: head })
    assert.equal(k.worker.releaseNode.mock.callCount(), 1)
    assert.equal(result.reason, "decision_expired")
    const after = await k.pass.read()
    assert.deepEqual(after.records.find(r => r.key === decisionId).data, data)
    assert.deepEqual(after.tasks, before.tasks)
    assert.deepEqual(after.orders, before.orders)
    assert.equal(after.records.some(r => r.data.kind === "human_decision_answered"), false)
  })
}

for (const restart of ["resume", "retry"]) {
  for (const committed of [false, true]) {
    test(`answer reconciles ${restart} throwing ${committed ? "after" : "before"} commit without replay`, async t => {
      const { k, head, esc } = await failedDecision(t, { held: restart === "resume" })
      const before = await k.pass.read()
      const apply = k.pass.apply
      let batches = 0
      let puts = 0
      t.mock.method(k.pass, "apply", async cmd => {
        if (cmd.id.startsWith(`decision:answer-${restart}:`)) {
          batches++
          if (committed) await apply(cmd)
          throw new Error("database is locked")
        }
        if (cmd.id.startsWith("decision:answer:")) puts++
        return apply(cmd)
      })
      const answer = () => k.invoke("pass_recover", { action: "answer", decisionId: esc.decisionId, answer: "B" },
        { agent: HEAD_AGENT_ID, sessionID: head })
      const result = await answer()
      const after = await k.pass.read()
      const stored = after.records.find(r => r.space === "decision" && r.key === esc.decisionId).data
      assert.deepEqual([result.ok, result.answerSaved, stored.status, stored.answer, stored.consumedAt],
        [true, true, "consumed", "B", result.consumedAt])
      if (committed) {
        assert.equal(restart === "resume" ? result.resumed : result.reopened, true)
        assert.equal(result.taskId, "dispatch:o5:n1#2")
        assert.equal(result.attempt, 2)
        assert.equal(after.orders[0].nodes[0].attempt, 2)
        assert.equal(after.tasks.filter(task => task.id === result.taskId).length, 1)
      } else {
        assert.equal(result.resumed, false)
        assert.notEqual(result.reopened, true)
        assert.deepEqual(after.orders, before.orders)
        assert.deepEqual(after.tasks, before.tasks)
      }
      assert.equal((await answer()).reason, "decision_already_settled")
      assert.deepEqual(await k.pass.read(), after)
      assert.deepEqual([batches, puts], [1, committed ? 0 : 1])
    })
  }
}

test("a thrown restart cannot claim or overwrite another committed answer", async t => {
  const { k, head, esc } = await failedDecision(t)
  const apply = k.pass.apply
  t.mock.method(k.pass, "apply", async cmd => {
    if (!cmd.id.startsWith("decision:answer-retry:")) return apply(cmd)
    const other = structuredClone(cmd)
    other.commands[0].data.answer = "A"
    await apply(other)
    throw new Error("database is locked")
  })
  const result = await k.invoke("pass_recover", { action: "answer", decisionId: esc.decisionId, answer: "B" },
    { agent: HEAD_AGENT_ID, sessionID: head })
  assert.equal(result.reason, "decision_answer_conflict")
  const after = await k.pass.read()
  assert.equal(after.records.find(r => r.key === esc.decisionId).data.answer, "A")
  assert.equal(after.records.some(r => r.data.kind === "human_decision_answered"), false)
})

for (const expires of [false, true]) {
  test(`a rejected restart batch ${expires ? "cannot consume an expired answer" : "saves a still-current answer without replaying retry"}`, async t => {
    const { k, head, esc } = await failedDecision(t)
    const decisionId = "race-question"
    const expiresAt = k.now() + 60_000
    const data = { ...esc.record.data, expiresAt }
    assert.ok((await k.pass.apply({ type: "put", id: "ask-race", now: k.now(),
      space: "decision", key: decisionId, version: 0, data })).ok)
    const before = await k.pass.read()
    t.mock.method(k.worker, "releaseNode", async () => {
      const write = await k.pass.apply({ type: "put", id: "race", now: k.now(), space: "health", key: "race", version: 0, data: {} })
      assert.ok(write.ok)
      return { ok: true }
    })
    const apply = k.pass.apply
    let batches = 0
    t.mock.method(k.pass, "apply", async cmd => {
      const result = await apply(cmd)
      if (cmd.id.startsWith("decision:answer-retry:")) {
        batches++
        assert.equal(result.code, "stale")
        if (expires) k.clock.t = expiresAt
      }
      return result
    })
    const answer = () => k.invoke("pass_recover", { action: "answer", decisionId, answer: "B" },
      { agent: HEAD_AGENT_ID, sessionID: head })
    const result = await answer()
    const after = await k.pass.read()
    assert.deepEqual(after.orders, before.orders)
    assert.deepEqual(after.tasks, before.tasks)
    const stored = after.records.find(r => r.key === decisionId).data
    if (expires) {
      assert.equal(result.reason, "decision_expired")
      assert.deepEqual(stored, data)
    } else {
      assert.deepEqual([result.answerSaved, result.resumed, result.resumeReason], [true, false, "kitchen_changed"])
      assert.match(result.nextAction, /retry the node/)
      assert.deepEqual([stored.status, stored.answer, stored.consumedAt], ["consumed", "B", result.consumedAt])
      assert.equal((await answer()).reason, "decision_already_settled")
      assert.deepEqual(await k.pass.read(), after)
    }
    assert.equal(batches, 1)
  })
}

for (const safe of [true, false]) {
  test(`a dismissal during ${safe ? "successful" : "blocked"} preflight prevents saving a stale answer`, async t => {
    const { k, head, esc } = await failedDecision(t)
    const caller = { agent: HEAD_AGENT_ID, sessionID: head }
    t.mock.method(k.worker, "releaseNode", async () => {
      const dismissed = await k.invoke("pass_recover", { action: "dismiss", orderId: "o5", nodeId: "n1", reason: "stop" }, caller)
      assert.ok(dismissed.ok)
      return safe ? { ok: true } : { ok: false, reason: "dirty_or_ignored_worktree" }
    })
    const result = await k.invoke("pass_recover", { action: "answer", decisionId: esc.decisionId, answer: "B" }, caller)
    assert.equal(result.reason, "decision_answer_conflict")
    const snap = await k.pass.read()
    assert.equal(snap.records.find(r => r.key === esc.decisionId).data.status, "superseded")
    assert.equal(snap.records.some(r => r.data.kind === "human_decision_answered"), false)
  })
}

test("answerDecision reopens an unheld failed node via retry and includes answer in fresh dispatch prompt", async (t) => {
  const { k, head, esc } = await failedDecision(t)

  const ans = await k.invoke(
    "pass_recover",
    { action: "answer", decisionId: esc.decisionId, answer: "Yes, use option B" },
    { agent: HEAD_AGENT_ID, sessionID: head },
  )
  assert.equal(ans.ok, true)
  assert.equal(ans.reopened, true)
  assert.equal(ans.attempt, 2)
  assert.equal(ans.taskId, "dispatch:o5:n1#2")

  // Ensure no duplicate ORDER_RECIPIENT notification was enqueued
  const snapMid = await k.pass.read()
  assert.equal(
    snapMid.records.find((r) => r.space === NOTIFY_SPACE && r.key === `order:decision:${esc.decisionId}:answered`),
    undefined,
  )

  // Dispatch attempt #2 and verify prompt includes the Executive Chef's answer
  await k.tick()
  const t2 = (await k.pass.read()).tasks.find((x) => x.id === "dispatch:o5:n1#2")
  assert.equal(t2.state, "sent")
  const messages = await k.ctx.session.context({ sessionID: t2.result.sessionID })
  const promptText = JSON.stringify(messages)
  assert.match(promptText, /Executive Chef decision answer/)
  assert.match(promptText, /Yes, use option B/)
})

test("followThroughTick reports executeRecoverAction and sendCookNudge exceptions via report('follow-through', err) with deduplication", async (t) => {
  let failRecoverBoard = false
  let failNudge = false
  const k = await setupKitchen(t, {
    limit: 2,
    deps: {
      enableSupervisors: true,
      readActivity: async () => ({ state: "idle", lastAt: 0 }),
      readBoard: () => {
        // Fail admission after retry commits, not the new pre-retry safety read.
        if (failRecoverBoard && new Error().stack?.includes("followThroughTick") && new Error().stack?.includes("admitWaitingNodes")) {
          throw new Error("boom in follow-through board read")
        }
        return { ok: true, board: { active: {} } }
      },
    },
  })
  k.state.policy.mode = "auto"
  const origSynthetic = k.ctx.session.synthetic.bind(k.ctx.session)
  k.ctx.session.synthetic = async (input) => {
    if (failNudge && input.description?.startsWith("Escoffier idle nudge")) {
      throw new Error("boom sending idle nudge")
    }
    return origSynthetic(input)
  }

  const head = await k.createHeadSession()
  await k.planAndDispatch(
    {
      id: "o-err",
      nodes: [
        { id: "n1", station: "demo", source: "direct:o-err:n1", after: [], brief: "Recover throws" },
        { id: "n2", station: "demo", source: "direct:o-err:n2", after: [], brief: "Nudge throws" },
      ],
    },
    head,
  )
  await k.tick()

  async function failAndSeed(taskId) {
    const snap = await k.pass.read()
    const task = snap.tasks.find((x) => x.id === taskId)
    assert.ok(task?.result?.sessionID, `missing session for ${taskId}`)
    const repRes = await k.invoke(
      "pass_report",
      { taskId: task.id, outcome: "failed", summary: "transient failure", ref: null },
      { agent: STATION_AGENT_ID, sessionID: task.result.sessionID },
    )
    assert.equal(repRes.ok, true)
    const existing = snap.records.find((r) => r.space === FOLLOW_THROUGH_SPACE && r.key === "o-err:n1")
    await k.pass.apply({
      type: "put",
      id: `ft:seed:${taskId}`,
      now: k.now(),
      space: FOLLOW_THROUGH_SPACE,
      key: "o-err:n1",
      version: existing?.version ?? 0,
      data: { nudges: 2, recovers: 0, supervisorNotified: true, escalated: false, nextActionAt: null },
    })
  }

  // Fail n1 and seed follow-through right before autonomous retry; mark n2's session idle + stale so nudge runs.
  await failAndSeed("dispatch:o-err:n1")
  const t2 = (await k.pass.read()).tasks.find((x) => x.id === "dispatch:o-err:n2")
  assert.ok(t2?.result?.sessionID)
  k.ctx.__test.sessions.get(t2.result.sessionID).time = { created: 0, updated: 0, busy: 0, idle: 1 }
  failRecoverBoard = true
  failNudge = true
  const baseTime = Math.max(k.clock.t, Date.now()) + 2 * 60 * 60_000
  k.clock.t = baseTime
  await k.tick()

  let snap = await k.pass.read()
  const ft1 = snap.records.find((r) => r.space === FOLLOW_THROUGH_SPACE && r.key === "o-err:n1")?.data
  assert.equal(ft1.lastRecoverOk, false)
  assert.match(ft1.lastRecoverReason, /boom in follow-through board read/)

  const ft2 = snap.records.find((r) => r.space === FOLLOW_THROUGH_SPACE && r.key === "o-err:n2")?.data
  assert.equal(ft2.nudgeSkippedReason, "nudge_send_failed")
  assert.equal(ft2.nudges, MAX_IDLE_NUDGES)

  const problemsAfter1 = snap.records.filter((r) => r.space === PROBLEM_SPACE && r.data?.where === "follow-through")
  const recProblem1 = problemsAfter1.find((r) => r.data.message.includes("boom in follow-through board read"))
  const nudgeProblem = problemsAfter1.find((r) => r.data.message.includes("boom sending idle nudge"))
  assert.ok(recProblem1, "executeRecoverAction error should be reported to problem space")
  assert.ok(nudgeProblem, "sendCookNudge error should be reported to problem space")
  assert.equal(recProblem1.data.times.length, 1)
  assert.equal(recProblem1.data.repeated, false)

  // Repeat within PROBLEM_COUNT_EVERY_MS -> deduplicated (still 1 sighting)
  failRecoverBoard = false
  await k.tick() // dispatches attempt #2
  await failAndSeed("dispatch:o-err:n1#2")
  failRecoverBoard = true
  k.clock.t = baseTime + 10_000
  await k.tick()
  snap = await k.pass.read()
  const recProblemDedup = snap.records.find((r) => r.space === PROBLEM_SPACE && r.key === recProblem1.key)
  assert.equal(recProblemDedup.data.times.length, 1)
  assert.equal(recProblemDedup.data.repeated, false)

  // Second sighting after PROBLEM_COUNT_EVERY_MS -> times.length === 2
  failRecoverBoard = false
  await k.tick() // dispatches attempt #3
  await failAndSeed("dispatch:o-err:n1#3")
  failRecoverBoard = true
  k.clock.t = baseTime + PROBLEM_COUNT_EVERY_MS + 1_000
  await k.tick()
  snap = await k.pass.read()
  const recProblem2 = snap.records.find((r) => r.space === PROBLEM_SPACE && r.key === recProblem1.key)
  assert.equal(recProblem2.data.times.length, 2)
  assert.equal(recProblem2.data.repeated, false)

  // Third sighting after another PROBLEM_COUNT_EVERY_MS -> reaches PROBLEM_TIMES and sets repeated: true
  failRecoverBoard = false
  await k.tick() // dispatches attempt #4
  await failAndSeed("dispatch:o-err:n1#4")
  failRecoverBoard = true
  k.clock.t = baseTime + 2 * PROBLEM_COUNT_EVERY_MS + 2_000
  await k.tick()
  snap = await k.pass.read()
  const recProblem3 = snap.records.find((r) => r.space === PROBLEM_SPACE && r.key === recProblem1.key)
  assert.equal(recProblem3.data.times.length, PROBLEM_TIMES)
  assert.equal(recProblem3.data.repeated, true)
})

test("operational prose never suppresses a retry or bypasses strict consent", () => {
  const input = {
    task: { state: "failed", result: { summary: "external blocker: No route to host", reason: "external_outage" } },
    followRecord: { data: { supervisorNotified: true } },
  }
  assert.equal(evaluateFollowThrough({ ...input, strictConsent: false }).step, "recover")
  assert.deepEqual(evaluateFollowThrough(input), { step: "park", reason: "strict_consent" })
})

test("failed reports park on the first tick by explicit code only; exact replays preserve the report", async t => {
  const k = await setupKitchen(t, {
    limit: 3,
    deps: {
      enableSupervisors: true,
      readActivity: async () => ({ state: "idle", lastAt: 0 }),
    },
  })
  k.state.policy.mode = "auto"
  const head = await k.createHeadSession()
  await k.planAndDispatch(
    {
      id: "o-ext",
      nodes: [
        { id: "n-ssh", station: "demo", source: "direct:o-ext:n-ssh", after: [], brief: "External SSH outage" },
        { id: "n-prov", station: "demo", source: "direct:o-ext:n-prov", after: [], brief: "Upstream provider error" },
        { id: "n-retry", station: "demo", source: "direct:o-ext:n-retry", after: [], brief: "Recoverable timeout" },
      ],
    },
    head,
  )
  await k.tick()

  const snap0 = await k.pass.read()
  const tSsh = snap0.tasks.find((x) => x.id === "dispatch:o-ext:n-ssh")
  const tProv = snap0.tasks.find((x) => x.id === "dispatch:o-ext:n-prov")
  const tRetry = snap0.tasks.find((x) => x.id === "dispatch:o-ext:n-retry")

  const caller = { agent: STATION_AGENT_ID, sessionID: tSsh.result.sessionID }
  const report = { taskId: tSsh.id, outcome: "failed", summary: "Network unavailable token=hidden", ref: null, noRetryReason: "external" }
  for (const change of [{ outcome: "done" }, { noRetryReason: "unknown" }, { noRetryReason: null }]) {
    assert.equal((await k.invoke("pass_report", { ...report, ...change }, caller)).reason, "invalid_no_retry_reason")
  }
  assert.equal((await k.invoke("pass_report", report, caller)).ok, true)
  assert.equal((await k.invoke("pass_report", report, caller)).idempotent, true)
  assert.equal((await k.invoke("pass_report", { ...report, noRetryReason: "already-explained" }, caller)).code, "conflict")
  const before = await k.pass.read()
  const refused = await k.invoke("pass_escalate", { category: "operations", reason: "retry?", taskId: tSsh.id }, caller)
  assert.match(refused.nextAction, /Decide .*yourself or park/)
  assert.deepEqual(await k.pass.read(), before)
  assert.equal((await k.invoke("pass_report", { ...report, taskId: tProv.id, noRetryReason: "already-explained" },
    { ...caller, sessionID: tProv.result.sessionID })).ok, true)
  assert.equal((await k.invoke("pass_report", { taskId: tRetry.id, outcome: "failed", summary: "No route to host", ref: null },
    { ...caller, sessionID: tRetry.result.sessionID })).ok, true)

  await k.pass.apply({
    type: "put",
    id: "ft:seed:o-ext:n-retry",
    now: k.now(),
    space: FOLLOW_THROUGH_SPACE,
    key: "o-ext:n-retry",
    version: 0,
    data: { nudges: 0, recovers: 0, supervisorNotified: true, escalated: false, nextActionAt: null },
  })

  await k.tick()
  const snap = await k.pass.read()
  assert.equal(snap.tasks.find(t => t.id === tSsh.id).result.noRetryReason, "external")
  assert.equal(snap.records.some(r => r.data.kind === "human_decision"), false)
  for (const [node, reason] of [["n-ssh", "external"], ["n-prov", "already-explained"]]) {
    const follow = snap.records.find(r => r.space === FOLLOW_THROUGH_SPACE && r.key === `o-ext:${node}`).data
    assert.equal(follow.parkReason, reason)
    assert.equal(follow.recovers, 0)
    assert.equal(follow.supervisorNotified, false)
    assert.equal(snap.orders[0].nodes.find(n => n.id === node).held, false)
  }
  assert.equal(snap.orders[0].nodes.find(n => n.id === "n-retry").attempt, 2)
  const { briefing } = await k.invoke("pass_briefing", {}, { agent: HEAD_AGENT_ID, sessionID: head })
  const rail = await projectRail({ pass: k.pass, now: k.now(), profile: "home", evidence: new Map(), stations: [{ id: "demo", capacity: 3 }] })
  for (const view of [briefing, JSON.stringify(rail)]) {
    assert.match(view, /Parked.*external.*Network unavailable/)
    assert.doesNotMatch(view, /token=hidden/)
  }
  k.clock.t += FOLLOW_THROUGH_COOLDOWN_MS + 1
  await k.tick()
  assert.equal(k.synthetics.filter(s => s.metadata.kind === "recovery_parked").length, 2)
  assert.equal((await k.pass.read()).tasks.some(t => t.id === `${tSsh.id}#2`), false)
})

test("parallel node with 3-part binding escalates via pass_escalate and receives answer only in its own session", async (t) => {
  const k = await setupKitchen(t, { limit: 2 })
  const head = await k.createHeadSession()
  await k.planAndDispatch(
    {
      id: "o-par",
      nodes: [
        { id: "n1", station: "demo", source: "direct:o-par:n1", after: [], brief: "Parallel one" },
        { id: "n2", station: "demo", source: "direct:o-par:n2", after: [], brief: "Parallel two" },
      ],
    },
    head,
  )
  await k.tick()
  const snap0 = await k.pass.read()
  const b1 = snap0.records.find((r) => r.space === "binding" && r.key === "demo:o-par:n1")?.data
  const b2 = snap0.records.find((r) => r.space === "binding" && r.key === "demo:o-par:n2")?.data
  assert.ok(b1?.sessionID && b2?.sessionID && b1.sessionID !== b2.sessionID)

  const { createEscalateTool } = await import("../../src/host/supervisor.js")
  const escTool = createEscalateTool({ pass: k.pass, state: k.state, now: k.now })

  // Caller bound to demo:o-par:n1 cannot escalate on behalf of n2.
  const denied = JSON.parse(
    (await escTool.execute({ orderId: "o-par", nodeId: "n2", reason: "wrong_node" }, { agent: STATION_AGENT_ID, sessionID: b1.sessionID })).content,
  )
  assert.equal(denied.ok, false)
  assert.equal(denied.reason, "station_binding_mismatch")

  // Valid escalation infers nodeId from 3-part binding key.
  const esc = JSON.parse(
    (await escTool.execute({ category: "security", reason: "need_choice", question: "Pick A or B?" }, { agent: STATION_AGENT_ID, sessionID: b1.sessionID })).content,
  )
  assert.equal(esc.ok, true)
  const decRec = (await k.pass.read()).records.find((r) => r.space === "decision" && r.key === esc.decisionId)
  await drainHeadNotifications(k)
  const notice = k.synthetics.find(s => s.sessionID === head && s.metadata.kind === "human_decision")
  assert.equal(notice.resume, true)
  assert.match(notice.text, /category: security/)
  assert.match(notice.text, /native question tool/)
  assert.equal(decRec.data.orderId, "o-par")
  assert.equal(decRec.data.nodeId, "n1")

  const ans = await k.invoke(
    "pass_recover",
    { action: "answer", decisionId: esc.decisionId, answer: "Go with A" },
    { agent: HEAD_AGENT_ID, sessionID: head },
  )
  assert.equal(ans.ok, true)
  await drainHeadNotifications({ ctx: k.ctx, pass: k.pass, state: k.state, now: k.now })

  const snapAfter = await k.pass.read()
  const orderNotif = snapAfter.records.find((r) => r.space === NOTIFY_SPACE && r.key === `order:decision:${esc.decisionId}:answered`)
  assert.equal(orderNotif.data.status, "delivered")
  assert.equal(orderNotif.data.sessionID, b1.sessionID)
  assert.notEqual(orderNotif.data.sessionID, b2.sessionID)
})

test("startup retires only supervisor recovery limits for this attempt; legacy questions stay open", async t => {
  const k = await setupKitchen(t)
  const head = { agent: HEAD_AGENT_ID, sessionID: await k.createHeadSession() }
  await k.planAndDispatch({ id: "legacy", nodes: ["auto", "manual"].map(id => ({
    id, station: "demo", source: `direct:legacy:${id}`, after: [], brief: "Test",
  })) }, head.sessionID)
  await k.tick()
  const file = path.join(k.sb.kitchenHome, "escoffier", "home", "pass.sqlite")
  const ids = {}
  for (const nodeId of ["auto", "manual"]) {
    const taskId = `dispatch:legacy:${nodeId}`
    const sessionID = (await k.pass.read()).tasks.find(t => t.id === taskId).result.sessionID
    assert.ok((await k.invoke("pass_report", { taskId, outcome: "failed", summary: "last finding", ref: null },
      { agent: STATION_AGENT_ID, sessionID })).ok)
    const question = await escalateDecision({ ...k, orderId: "legacy", stationId: "demo", nodeId, taskId,
      actor: nodeId === "auto" ? "supervisor" : STATION_AGENT_ID, reason: "max_auto_recovers_exceeded" })
    ids[nodeId] = question.decisionId
  }
  const db = new DatabaseSync(file)
  try {
    db.exec("UPDATE records SET data=json_remove(data,'$.category') WHERE space='decision' AND json_extract(data,'$.kind')='human_decision'")
    const legacyId = "esc-65fb696a07a6e718"
    db.prepare("UPDATE records SET key=?, data=json_set(data,'$.proposal.proposalId',?) WHERE space='decision' AND key=?")
      .run(legacyId, legacyId, ids.auto)
    ids.auto = legacyId
  } finally { db.close() }
  const reopen = async () => (await openPass({ file, profile: "home" })).close()
  await reopen()
  const before = await k.pass.read()
  await reopen()
  assert.deepEqual(await k.pass.read(), before)
  assert.equal(before.records.find(r => r.space === "followthrough" && r.key === "legacy:auto").data.parkReason, "max_auto_recovers_exceeded")
  assert.equal((await k.invoke("pass_recover", { action: "answer", decisionId: ids.auto, answer: "retry" }, head)).reason, "decision_superseded")
  const status = await k.invoke("pass_status", {}, head)
  assert.deepEqual(status.pendingDecisions.map(d => [d.id, d.category]), [[ids.manual, "uncategorized"]])
  assert.match((await k.invoke("pass_briefing", {}, head)).briefing, /Parked legacy:auto.*max_auto_recovers_exceeded.*last finding/)
  assert.deepEqual((await followThroughTick({ ...k, deps: {} })).actions, [])
  await k.tick()
  assert.equal(k.synthetics.find(s => s.metadata.kind === "human_decision").resume, false)
  assert.equal(k.synthetics.filter(s => s.metadata.kind === "recovery_parked").length, 1)
})

test("parking preserves unsafe holds and never falls back to a prompt", async t => {
  let blocked = false
  const k = await setupKitchen(t, { deps: {
    readBoard: () => blocked ? { ok: false, reason: "board_unreadable" } : { ok: true, board: { active: {} } },
  } })
  const head = await k.createHeadSession()
  await k.planAndDispatch({ id: "unsafe", nodes: [
    { id: "n1", station: "demo", source: "direct:unsafe:n1", after: [], brief: "Test" },
  ] }, head)
  await k.tick()
  const task = (await k.pass.read()).tasks.find(t => t.id === "dispatch:unsafe:n1")
  assert.ok((await k.invoke("pass_report", { taskId: task.id, outcome: "failed", summary: "saved work", ref: null },
    { agent: STATION_AGENT_ID, sessionID: task.result.sessionID })).ok)
  blocked = true
  delete k.ctx.session.synthetic
  assert.ok((await k.pass.apply({ type: "put", id: "limit", now: k.now(), space: FOLLOW_THROUGH_SPACE,
    key: "unsafe:n1", version: 0, data: { supervisorNotified: true, recovers: MAX_AUTO_RECOVERS } })).ok)
  assert.equal((await followThroughTick({ ...k, deps: {} })).parked, 1)
  await drainHeadNotifications(k)
  assert.equal(k.prompts.some(p => p.sessionID === head), false)
  assert.equal((await k.pass.read()).orders[0].nodes[0].held, true)
  blocked = false
  await k.tick()
  assert.equal((await k.pass.read()).orders[0].nodes[0].held, false)
})

for (const timing of ["during activity", "after reservation"]) {
  for (const change of ["question", "early report", "failure", "replacement"]) {
    test(`idle nudge stops on ${change} ${timing}`, async t => {
      const k = await setupKitchen(t)
      const head = await k.createHeadSession()
      const target = { orderId: "race", nodeId: "n1", stationId: "demo", taskId: "dispatch:race:n1" }
      await k.planAndDispatch({ id: "race", nodes: [
        { id: "n1", station: "demo", source: "direct:race:n1", after: [], brief: "Test" },
      ] }, head)
      await k.tick()
      let injected = 0
      const inject = async () => {
        injected++
        const { taskId } = target
        if (change === "question") {
          assert.ok((await escalateDecision({ ...k, ...target, reason: "security review", category: "security" })).ok)
        } else if (change === "early report") {
          assert.ok((await k.pass.apply({ type: "put", id: "early", now: k.now(), space: "delivery", key: taskId,
            version: 0, data: { ...target, outcome: "done", source: "direct:race:n1" } })).ok)
        } else {
          assert.ok((await k.pass.apply({ type: "finish", id: "failed", now: k.now(), taskId,
            state: "failed", result: { outcome: "failed" } })).ok)
          if (change === "replacement") {
            assert.ok((await k.pass.apply({ type: "submit", id: "replace", now: k.now(), order: {
              id: "next", replaces: ["race"], nodes: [{ id: "n1", station: "demo", source: "direct:next:n1", after: [], brief: "Next" }],
            } })).ok)
          }
        }
      }
      const pass = { ...k.pass, apply: async cmd => {
        const result = await k.pass.apply(cmd)
        if (timing === "after reservation" && cmd.space === FOLLOW_THROUGH_SPACE && result.ok) await inject()
        return result
      } }
      const result = await followThroughTick({ ...k, pass, deps: {}, readActivity: async () => {
        if (timing === "during activity") await inject()
        return { lastAt: 0 }
      } })
      assert.equal(injected, 1)
      assert.equal(result.nudged, 0)
      assert.equal(k.synthetics.some(s => s.metadata.escoffierNudgeId), false)
      const marker = (await k.pass.read()).records.find(r => r.space === FOLLOW_THROUGH_SPACE)
      assert.equal(marker?.data.nudges, timing === "during activity" ? undefined : 1)
    })
  }
}

for (const race of ["question before cancel", "report before cancel", "question before park", "question after release", "report after release"]) {
  test(`autonomous follow-through respects a ${race}`, async t => {
    const k = await setupKitchen(t)
    const head = await k.createHeadSession()
    const target = { orderId: "race", nodeId: "n1", stationId: "demo", taskId: "dispatch:race:n1" }
    await k.planAndDispatch({ id: "race", nodes: [
      { id: "n1", station: "demo", source: "direct:race:n1", after: [], brief: "Test" },
    ] }, head)
    await k.tick()
    const task = (await k.pass.read()).tasks.find(t => t.id === target.taskId)
    const afterRelease = race.endsWith("after release")
    const question = race.startsWith("question")
    if (afterRelease) {
      assert.ok((await k.pass.apply({ type: "finish", id: "failed", now: k.now(), taskId: task.id,
        state: "failed", result: { outcome: "failed" } })).ok)
    }
    assert.ok((await k.pass.apply({ type: "put", id: "ready", now: k.now(), space: FOLLOW_THROUGH_SPACE,
      key: "race:n1", version: 0, data: { ...target, lastTaskId: task.id, nudges: MAX_IDLE_NUDGES,
        supervisorNotified: true, recovers: race.endsWith("park") ? MAX_AUTO_RECOVERS : 0 } })).ok)

    let injected = 0
    async function inject() {
      injected++
      if (question) {
        assert.ok((await escalateDecision({ ...k, ...target, reason: "security review", category: "security" })).ok)
      } else {
        const report = { taskId: task.id, outcome: "failed", noRetryReason: "external", summary: "Outage", ref: null }
        if (afterRelease) {
          // A late durable report, even if the task result has no classification.
          assert.ok((await k.pass.apply({ type: "put", id: "late", now: k.now(), space: "delivery",
            key: task.id, version: 0, data: { ...report, source: task.payload.source, stationId: task.target } })).ok)
        } else {
          assert.ok((await k.invoke("pass_report", report, { agent: STATION_AGENT_ID, sessionID: task.result.sessionID })).ok)
        }
      }
    }
    const result = await followThroughTick({ ...k, deps: {},
      readActivity: async () => { await inject(); return { lastAt: 0 } },
      worker: { ...k.worker, releaseNode: async args => {
        const released = await k.worker.releaseNode(args)
        if (afterRelease && released.ok && !args.checkOnly) await inject()
        return released
      } },
    })
    assert.equal(injected, 1)
    assert.equal(result.recovered + result.parked, 0)
    const snap = await k.pass.read()
    assert.equal(snap.tasks.find(t => t.id === task.id).state, question && !afterRelease ? "sent" : "failed")
    assert.equal(snap.tasks.some(t => t.id === `${task.id}#2`), false)
    if (question) {
      assert.equal(snap.records.find(r => r.data.kind === "human_decision").data.status, "pending")
      assert.equal(nextFollowThroughDeadline(snap, k.now() + FOLLOW_THROUGH_COOLDOWN_MS, "home"), null)
    } else {
      assert.equal(snap.records.find(r => r.space === "delivery").data.noRetryReason, "external")
      assert.equal((await followThroughTick({ ...k, deps: {} })).parked, 1)
    }
  })
}

test("pending questions pause only their own cooldown until expiry or settlement", () => {
  const target = { orderId: "o", nodeId: "n" }
  const follow = { space: FOLLOW_THROUGH_SPACE, key: "o:n", data: { ...target, lastTaskId: "dispatch:o:n", nextActionAt: 1 } }
  const question = { space: "decision", data: { ...target, kind: "human_decision", status: "pending", profile: "home", taskId: "dispatch:o:n#2" } }
  const snap = { orders: [{ id: "o", nodes: [{ id: "n", attempt: 2 }] }], records: [follow, question] }
  const deadline = () => nextFollowThroughDeadline(snap, 100, "home")
  assert.equal(deadline(), null)
  question.data.expiresAt = 5000
  assert.equal(deadline(), 5000)
  question.data.expiresAt = 50
  assert.equal(deadline(), 1100)
  delete question.data.expiresAt
  question.data.taskId = "dispatch:o:n"
  assert.equal(deadline(), 1100)
  question.data.taskId = null
  assert.equal(deadline(), null)
  question.data.status = "consumed"
  assert.equal(deadline(), 1100)
})

test("a supervisor must identify a routable Head dispatch for a categorized escalation", async t => {
  const k = await setupKitchen(t)
  const sup = await ensureSupervisorBinding({ ...k, policy: k.state.policy, profile: "home", workerId: "w" })
  const caller = { agent: STATION_AGENT_ID, sessionID: sup.sessionID }
  const ask = input => k.invoke("pass_escalate", { category: "security", reason: "Access change", ...input }, caller)
  const before = await k.pass.read()
  for (const input of [{}, { orderId: "missing", category: "product-purpose" }]) {
    const refusal = await ask(input)
    assert.equal(refusal.reason, "escalation_origin_missing")
    assert.match(refusal.nextAction, /orderId or taskId/)
  }
  assert.deepEqual(await k.pass.read(), before)
  const head = await k.createHeadSession()
  await k.planAndDispatch({ id: "routed", nodes: [
    { id: "n1", station: "demo", source: "direct:routed:n1", after: [], brief: "Test" },
  ] }, head)
  const decision = await ask({ taskId: "dispatch:routed:n1" })
  assert.ok(decision.ok, JSON.stringify(decision))
  await drainHeadNotifications(k)
  assert.ok(k.synthetics.some(s => s.sessionID === head && s.resume && s.text.includes(decision.decisionId)))
})
