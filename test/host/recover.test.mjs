import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import { start } from "../../src/host/index.js"
import { ensureBoundRoot } from "../../src/host/sessions.js"
import { projectRail } from "../../src/rail/projection.js"
import { DEFAULT_RAIL_SETTINGS } from "../../src/rail/settings.js"
import { openPass } from "../../src/pass/index.js"
import * as product from "../../src/product/index.js"
import * as service from "../../src/service/index.js"
import { createDemoManifest, createFakeCtx, makeTempSandbox, writePrivatePolicy, writeStationManifest } from "./helpers.mjs"

async function kitchen(t, { limit = 1, failPrompt = false, deps = {} } = {}) {
  const sb = makeTempSandbox("escoffier-recover-")
  const repo = path.join(fs.realpathSync(sb.base), "demo")
  fs.mkdirSync(repo, { recursive: true })
  writeStationManifest(repo, ".opencode/stations/demo.json", createDemoManifest("demo", repo, { maxConcurrentWorktrees: limit }))
  writePrivatePolicy(sb.kitchenHome, "home", {
    version: 1, profile: "home", headRoot: repo, mode: "auto", memory: false,
    locations: [{ root: repo, stations: [
      { id: "demo", manifest: ".opencode/stations/demo.json", forgeRepo: "example/demo", jiraSite: null, legacy: {} },
    ] }],
    jobs: [], catalog: [], jiraReadTools: [], slack: { enabled: false, team: null, channels: [] },
  })
  const pass = await openPass({ file: path.join(sb.kitchenHome, "escoffier", "home", "pass.sqlite"), profile: "home" })
  const clock = { t: 1_700_000_000_000 }
  const now = () => (clock.t += 1)
  const ctx = createFakeCtx({ directory: repo, options: { profile: "home" }, failPrompt })
  const cleanup = await start(ctx, {
    pass, service, product, now, kitchenHome: sb.kitchenHome, disableTimer: true, disableEventLoop: true, ...deps,
  })
  t.after(async () => {
    await cleanup()
    await pass.close()
    sb.cleanup()
  })
  const { worker } = cleanup.controller
  const invoke = ctx.__test.invokeTool
  let serial = 0
  return {
    sb, repo, pass, clock, now, ctx, worker, prompts: ctx.__test.prompts,
    tick: () => worker.tick(),
    order: (id, mode = "direct", after = []) => pass.apply({
      type: "submit", id: `submit:${id}`, now: now(),
      order: { id, nodes: [
        { id: "n1", station: "demo", source: `${mode}:${id}:n1`, after: [], brief: "Look" },
        ...after.map((nid) => ({ id: nid, station: "demo", source: `direct:${id}:${nid}`, after: ["n1"], brief: "Then" })),
      ] },
    }),
    recover: (action, orderId = "o1", nodeId = "n1") => invoke(
      "pass_recover", { orderId, nodeId, action, reason: "stuck" }, { agent: "head-chef", sessionID: "head-1" }),
    report: (taskId, sessionID, outcome = "failed") => invoke(
      "pass_report", { taskId, outcome, summary: `${outcome} ${++serial}`, ref: null }, { agent: "chef-de-partie", sessionID }),
    async state(orderId = "o1", taskId = `dispatch:${orderId}:n1`) {
      const snap = await pass.read()
      const node = snap.orders.find((o) => o.id === orderId).nodes[0]
      return { node: [node.state, node.held], task: snap.tasks.find((x) => x.id === taskId), snap }
    },
  }
}
const binding = (snap, orderId = "o1") => snap.records.find((r) => r.space === "binding" && r.key === `demo:${orderId}`)?.data

test("a crash while binding is repaired once stale, and a slow first maker cannot become ready too", async (t) => {
  const k = await kitchen(t)
  const args = {
    ctx: k.ctx, pass: k.pass, now: k.now, bindingKey: "demo:o1", title: "escoffier:demo:o1",
    expectedRoot: k.repo, expectedAgent: "chef-de-partie", profile: "home",
  }
  const create = k.ctx.session.create
  let resume
  k.ctx.session.create = async (input) => {
    await new Promise((resolve) => { resume = resolve })
    return create(input)
  }
  const slow = ensureBoundRoot({ ...args, workerId: "slow" })
  while (!resume) await new Promise((r) => setImmediate(r))
  k.ctx.session.create = create
  assert.equal((await ensureBoundRoot({ ...args, workerId: "next" })).reason, "binding_in_progress")
  k.clock.t += 120_000
  const next = await ensureBoundRoot({ ...args, workerId: "next" })
  assert.equal(next.ok, true)
  resume()
  assert.equal((await slow).reason, "binding_commit_failed")
  assert.equal(binding(await k.pass.read()).sessionID, next.sessionID)
  assert.deepEqual([...k.ctx.__test.sessions.keys()], [next.sessionID], "the losing session is removed")
})

test("a failure before the prompt goes back to pending with a delay, then sends exactly once", async (t) => {
  for (const method of ["create", "switchAgent"]) {
    const k = await kitchen(t)
    const real = k.ctx.session[method]
    k.ctx.session[method] = async () => { throw new Error("host busy") }
    await k.order("o1")
    await k.tick()
    let { task, snap } = await k.state()
    assert.equal(task.state, "pending")
    assert.ok(task.due >= k.clock.t + 29_000)
    assert.match(task.result.reason, /^session_/)
    assert.equal(binding(snap).status, "unbound")
    assert.equal(k.ctx.__test.sessions.size, 0)
    // The same worker can fail again without colliding with its earlier events.
    k.clock.t += 31_000
    await k.tick()
    assert.equal((await k.state()).task.attempt, 2)
    k.ctx.session[method] = real
    k.clock.t += 121_000
    await k.tick()
    assert.equal((await k.state()).task.state, "sent")
    assert.equal(k.prompts.length, 1)
  }
})

test("a lease that runs out before the prompt is not uncertain, but an ambiguous prompt still is", async (t) => {
  const k = await kitchen(t)
  const create = k.ctx.session.create
  k.ctx.session.create = async (input) => {
    k.clock.t += 61_000
    return create(input)
  }
  await k.order("o1")
  await k.tick()
  assert.equal((await k.state()).task.state, "pending")
  assert.equal(k.prompts.length, 0)
  await k.tick()
  assert.equal((await k.state()).task.state, "sent")

  const a = await kitchen(t, { failPrompt: true })
  await a.order("o1")
  await a.tick()
  a.clock.t += 3_600_000
  await a.tick()
  assert.equal((await a.state()).task.state, "uncertain")
  assert.equal(a.prompts.length, 1)
})

test("cancel ends a node in every state before it finished, and refuses a live lease", async (t) => {
  const waiting = await kitchen(t)
  await waiting.order("o1", "direct", ["n2"])
  assert.equal((await waiting.recover("cancel", "o1", "n2")).held, false)
  assert.equal((await waiting.pass.read()).orders[0].nodes[1].state, "failed")

  const reserve = async (k) => {
    await k.order("o1")
    await k.worker.admitWaitingNodes()
  }
  const lease = (k, ttl) => k.pass.apply({ type: "lease", id: "lease", now: k.now(), kind: "station", target: "demo", worker: "dead", ttl })
  const setups = {
    reserved: reserve,
    leased: async (k) => { await reserve(k); await lease(k, 1) },
    sent: async (k) => { await k.order("o1"); await k.tick() },
    uncertain: async (k) => { await k.order("o1"); await k.tick() },
  }
  for (const [name, setup] of Object.entries(setups)) {
    const k = await kitchen(t, { failPrompt: name === "uncertain" })
    await setup(k)
    const sent = k.prompts.length
    const before = (await k.state()).task.state
    assert.equal(before, name === "reserved" ? "pending" : name)
    const res = await k.recover("cancel")
    assert.deepEqual([res.ok, res.held], [true, false], name)
    await k.tick()
    const { node, task } = await k.state()
    assert.deepEqual([node, task.state, task.result.reason], [["failed", false], "failed", "cancelled"], name)
    assert.equal(k.prompts.length, sent, `${name} must not run afterwards`)
    assert.equal((await k.recover("cancel")).reason, "cannot_cancel_failed_node")
  }

  const live = await kitchen(t)
  await reserve(live)
  await lease(live, 60_000)
  assert.equal((await live.recover("cancel")).reason, "dispatch_in_progress")
  assert.equal((await live.state()).task.state, "leased")
})

test("retry of a sent node stops the cook, and a late old report cannot finish the new attempt", async (t) => {
  const k = await kitchen(t)
  await k.order("o1")
  await k.tick()
  const [first] = k.prompts
  const child = await k.ctx.session.create({ parentID: first.sessionID })
  k.ctx.__test.running.add(first.sessionID).add(child.id)

  const res = await k.recover("retry")
  assert.deepEqual([res.ok, res.taskId], [true, "dispatch:o1:n1#2"])
  assert.deepEqual(k.ctx.__test.interrupts, [first.sessionID, child.id])
  await k.tick()
  const second = k.prompts[1]
  // An interrupted session keeps its queued prompts, so the order moves to a new one.
  assert.notEqual(second.sessionID, first.sessionID)
  assert.match(second.text, /taskId: dispatch:o1:n1#2/)
  assert.match(second.text, /This is a retry/)

  assert.equal((await k.report("dispatch:o1:n1", first.sessionID)).reason, "unbound_or_foreign_station_session")
  assert.equal((await k.report("dispatch:o1:n1", second.sessionID)).reason, "dispatch_already_terminal")
  assert.equal((await k.state("o1", "dispatch:o1:n1#2")).task.state, "sent")

  // Fail and retry twice more: every attempt has its own slot, finish and release events.
  for (const attempt of [2, 3]) {
    const taskId = `dispatch:o1:n1#${attempt}`
    assert.equal((await k.report(taskId, k.prompts.at(-1).sessionID)).finished, true)
    assert.deepEqual((await k.state()).node, ["failed", true])
    assert.equal((await k.recover("retry")).attempt, attempt + 1)
    await k.tick()
  }
  assert.equal(k.prompts.length, 4)
  assert.equal(k.prompts[3].sessionID, second.sessionID, "a finished cook's session is reused")
  assert.equal((await k.report("dispatch:o1:n1#4", second.sessionID, "done")).finished, true)
  await k.tick()
  const { node, snap } = await k.state()
  assert.deepEqual(node, ["done", false])
  assert.match(service.briefing(snap, k.now()), /Delivered since .*o1:n1(?! \(time unknown\))/)
  assert.equal((await k.recover("retry")).reason, "cannot_retry_done_node")
})

test("retry binds a new session when the bound one was deleted or switched", async (t) => {
  for (const change of ["deleted", "switched"]) {
    const k = await kitchen(t)
    await k.order("o1")
    await k.tick()
    const old = k.prompts[0].sessionID
    if (change === "deleted") k.ctx.__test.sessions.delete(old)
    else k.ctx.__test.sessions.get(old).agent = "build"
    // A session with the right title is not adopted.
    const lookalike = await k.ctx.session.create({ title: "escoffier:demo:o1", agent: "chef-de-partie" })
    if (change === "switched") {
      k.ctx.__test.running.add(old)
      assert.equal((await k.recover("retry")).reason, "station_session_in_use")
      assert.deepEqual(k.ctx.__test.interrupts, [], "never interrupt another agent")
      k.ctx.__test.running.clear()
    }
    assert.equal((await k.recover("retry")).ok, true, change)
    await k.tick()
    assert.equal(k.prompts.length, 2)
    assert.ok(![old, lookalike.id].includes(k.prompts[1].sessionID))
  }
})

test("a dispatch blocked by a deleted session waits, and a retry unblocks it", async (t) => {
  const k = await kitchen(t)
  await k.order("o1", "direct", ["n2"])
  await k.tick()
  await k.report("dispatch:o1:n1", k.prompts[0].sessionID, "done")
  k.ctx.__test.sessions.clear()
  await k.tick()
  await k.tick()
  const { task } = await k.state("o1", "dispatch:o1:n2")
  assert.deepEqual([task.state, task.result.reason], ["pending", "rebind_required:bound_session_missing"])
  assert.equal((await k.recover("retry", "o1", "n2")).ok, true)
  await k.tick()
  assert.equal((await k.state("o1", "dispatch:o1:n2#2")).task.state, "sent")
})

test("each order starts in its own session, and the steps of one order share it", async (t) => {
  const k = await kitchen(t, { limit: 2 })
  await k.order("o1", "direct", ["n2"])
  await k.order("o2")
  await k.tick()
  const [first, other] = k.prompts.map((p) => p.sessionID)
  assert.notEqual(other, first)
  assert.equal((await k.report("dispatch:o2:n1", first, "done")).reason, "unbound_or_foreign_station_session")
  assert.equal((await k.report("dispatch:o1:n1", first, "done")).finished, true)
  await k.tick()
  assert.match(k.prompts[2].text, /taskId: dispatch:o1:n2/)
  assert.equal(k.prompts[2].sessionID, first)

  const status = await k.ctx.__test.invokeTool("pass_status", {}, { agent: "head-chef", sessionID: "head-1" })
  assert.deepEqual([status.stations[0].bindingStatus, status.stations[0].boundSessionId], ["ready", other])

  // One order can be stopped while the other one runs.
  k.ctx.__test.running.add(first).add(other)
  assert.equal((await k.recover("cancel", "o2")).ok, true)
  assert.deepEqual(k.ctx.__test.interrupts, [other])
  assert.equal(binding(await k.pass.read()).sessionID, first)
})

test("a worktree or unreadable board keeps the slot, and nothing is deleted", async (t) => {
  const k = await kitchen(t)
  await k.order("o1", "build")
  await k.tick()
  const tree = path.join(k.sb.kitchenHome, "worktrees", "demo", "o1-n1")
  const board = path.join(k.sb.kitchenHome, "state", "demo", "board.json")
  const save = (active) => fs.writeFileSync(board, JSON.stringify({ stationId: "demo", active, history: [] }))
  fs.mkdirSync(tree, { recursive: true })
  fs.mkdirSync(path.dirname(board), { recursive: true })
  save({ "o1-n1": { worktreePath: tree } })
  k.ctx.__test.running.add(k.prompts[0].sessionID)

  assert.equal((await k.recover("retry")).ok, false)
  assert.equal((await k.state()).task.state, "sent")
  assert.deepEqual(k.ctx.__test.interrupts, [], "a refused retry leaves the cook alone")
  fs.writeFileSync(board, "{")
  assert.equal((await k.recover("retry")).reason, "unreadable_board_json")

  save({ "o1-n1": { worktreePath: tree } })
  const cancelled = await k.recover("cancel")
  assert.deepEqual([cancelled.ok, cancelled.held], [true, true])
  assert.ok(cancelled.holdReason)
  await k.order("o2")
  await k.tick()
  assert.deepEqual((await k.state()).node, ["failed", true])
  assert.deepEqual((await k.state("o2")).node, ["waiting", false])
  assert.equal((await k.recover("retry")).ok, false)
  assert.equal(fs.existsSync(tree), true)

  fs.rmSync(tree, { recursive: true })
  save({})
  await k.tick()
  assert.deepEqual((await k.state()).node, ["failed", false])
  assert.equal((await k.recover("retry")).ok, true)
})

test("parallel nodes on the same station get isolated per-node sessions and recover independently", async (t) => {
  const k = await kitchen(t, { limit: 2 })
  await k.pass.apply({ type: "submit", id: "submit:o1", now: k.now(), order: { id: "o1", nodes: ["n1", "n2"].map((id) => (
    { id, station: "demo", source: `direct:o1:${id}`, after: [], brief: "Look" })) } })
  await k.tick()
  const [s1, s2] = k.prompts.map((p) => p.sessionID)
  assert.notEqual(s1, s2, "parallel nodes on the same station must not share one session")
  const snap = await k.pass.read()
  assert.equal(snap.records.find((r) => r.space === "binding" && r.key === "demo:o1:n1")?.data.sessionID, s1)
  assert.equal(snap.records.find((r) => r.space === "binding" && r.key === "demo:o1:n2")?.data.sessionID, s2)
  assert.equal((await k.report("dispatch:o1:n2", s1, "done")).reason, "unbound_or_foreign_station_session")

  // Cancelling n1 stops only s1 while n2 keeps running in s2.
  k.ctx.__test.running.add(s1).add(s2)
  assert.equal((await k.recover("cancel", "o1", "n1")).ok, true)
  assert.deepEqual(k.ctx.__test.interrupts, [s1])
  assert.equal((await k.state("o1", "dispatch:o1:n2")).task.state, "sent")

  // Unreadable session or uninterruptible cook still refuses recovery cleanly.
  const interrupt = k.ctx.session.interrupt
  k.ctx.session.interrupt = async () => ({ interrupted: false })
  assert.equal((await k.recover("retry", "o1", "n2")).reason, "cook_still_running")
  k.ctx.session.interrupt = interrupt
  k.ctx.session.get = async () => { throw new Error("database is locked") }
  assert.equal((await k.recover("retry", "o1", "n2")).reason, "station_evidence_unreadable")
  assert.equal((await k.state("o1", "dispatch:o1:n2")).task.state, "sent")
})

test("refuses when two in-flight tasks share the same session", async (t) => {
  const k = await kitchen(t, { limit: 2 })
  await k.pass.apply({ type: "submit", id: "submit:o1", now: k.now(), order: { id: "o1", nodes: [
    { id: "n1", station: "demo", source: "direct:o1:n1", after: [], brief: "One" },
    { id: "n2", station: "demo", source: "direct:o1:n2", after: ["n1"], brief: "Two" },
  ] } })
  await k.tick()
  const { sessionID } = k.prompts[0]
  // Simulate a second in-flight task bound to the same sessionID (defensive guard).
  await k.pass.apply({
    type: "submit",
    id: "submit:o2",
    now: k.now(),
    order: { id: "o2", nodes: [{ id: "n1", station: "demo", source: "direct:o2:n1", after: [], brief: "Shared" }] },
  })
  await k.pass.apply({ type: "reserve", id: "res:o2", now: k.now(), orderId: "o2", nodeId: "n1", limit: 2, occupied: [] })
  const leased = await k.pass.apply({ type: "lease", id: "lease:o2", now: k.now(), kind: "station", target: "demo", worker: "w", ttl: 60_000 })
  await k.pass.apply({ type: "settle", id: "sent:o2", now: k.now(), taskId: leased.value.id, fence: leased.value.fence, state: "sent", due: null, result: { sessionID, sentAt: k.now() } })

  k.ctx.__test.running.add(sessionID)
  assert.equal((await k.recover("cancel", "o1", "n1")).reason, "station_session_shared")
  assert.deepEqual(k.ctx.__test.interrupts, [])

  // Idle, but prompt may still wait in queue and start on next wake.
  k.ctx.__test.running.clear()
  const history = k.ctx.__test.sessionHistory.get(sessionID)
  k.ctx.__test.sessionHistory.set(sessionID, [])
  assert.equal((await k.recover("cancel", "o1", "n1")).reason, "station_session_shared")
  k.ctx.__test.sessionHistory.set(sessionID, history)
  assert.equal((await k.recover("cancel", "o1", "n1")).ok, true)
})

test("a dispatch sent while the cook is being stopped makes the change fail", async (t) => {
  const k = await kitchen(t, { limit: 2 })
  await k.order("o1")
  await k.tick()
  k.ctx.__test.running.add(k.prompts[0].sessionID)
  const interrupt = k.ctx.session.interrupt
  k.ctx.session.interrupt = async (input) => {
    await k.order("o2")
    await k.tick()
    return interrupt(input)
  }
  assert.equal((await k.recover("cancel")).reason, "kitchen_changed")
  assert.equal((await k.state()).task.state, "sent")
})

test("a report that already arrived wins over cancel and retry", async (t) => {
  const k = await kitchen(t, { failPrompt: "after-admit" })
  await k.order("o1")
  await k.tick()
  assert.equal((await k.report("dispatch:o1:n1", k.prompts[0].sessionID, "done")).earlyTerminal, true)
  for (const action of ["cancel", "retry"]) assert.equal((await k.recover(action)).reason, "report_already_received")
  await k.tick()
  assert.equal((await k.state()).node[0], "done")
})

test("pass_recover is Head-only, validates its input, and honours an installed consent verifier", async (t) => {
  const k = await kitchen(t, { deps: { verifyConsent: async () => false } })
  await k.order("o1")
  const input = { orderId: "o1", nodeId: "n1", action: "cancel", reason: "stuck" }
  const head = { agent: "head-chef", sessionID: "head-1" }
  await assert.rejects(k.ctx.__test.invokeTool("pass_recover", input, { agent: "chef-de-partie", sessionID: "x" }), /cannot invoke/)
  for (const bad of [{ ...input, reason: " " }, { ...input, action: "delete" }, { ...input, force: true }]) {
    assert.equal((await k.ctx.__test.invokeTool("pass_recover", bad, head)).reason, "invalid_recover_args")
  }
  assert.equal((await k.recover("cancel", "o1", "nope")).reason, "node_not_found")
  assert.equal((await k.recover("cancel")).reason, "unverified_consent_provenance")
  assert.deepEqual((await k.state()).node, ["waiting", false])
  const decision = (await k.pass.read()).records.find((r) => r.space === "decision").data
  assert.deepEqual([decision.proposal.action, decision.proposal.payload.reason], ["cancel_node", "stuck"])
})

test("a cancel reason longer than Pass accepts is shortened, not refused", async (t) => {
  const k = await kitchen(t)
  await k.order("o1")
  const input = { orderId: "o1", nodeId: "n1", action: "cancel", reason: "x".repeat(5_000) }
  const res = await k.ctx.__test.invokeTool("pass_recover", input, { agent: "head-chef", sessionID: "head-1" })
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.equal((await k.pass.read()).orders[0].nodes[0].state, "failed")
})

test("dismiss hides a failed order, keeps it in History, and a new failure shows again", async (t) => {
  const k = await kitchen(t)
  const board = async (query = "") => (await projectRail({
    pass: k.pass, now: k.now(), settings: DEFAULT_RAIL_SETTINGS, query, evidence: new Map(),
  })).cards.map((c) => [c.id, c.column, c.stage, c.blocked])
  const status = async () => (await k.ctx.__test.invokeTool("pass_status", {}, { agent: "head-chef", sessionID: "head-1" })).orders[0]
  const fail = async (taskId) => {
    await k.tick()
    await k.report(taskId, binding((await k.state()).snap).sessionID)
    await k.tick()
  }
  await k.order("o1", "direct", ["n2"])
  assert.equal((await k.recover("dismiss")).reason, "cannot_dismiss_waiting_node")
  await fail("dispatch:o1:n1")
  const shown = [["o1", "orders", "failed, needs you", true]]
  assert.deepEqual((await k.state()).node, ["failed", false])
  assert.deepEqual(await board(), shown)
  assert.match(service.briefing(await k.pass.read(), k.now()), /Blocked .*o1:n1, o1:n2/)
  assert.equal("dismissed" in (await status()), false)

  const before = await k.pass.read()
  assert.deepEqual(await k.recover("dismiss"), { ok: true, orderId: "o1", action: "dismiss" })
  const after = await k.pass.read()
  assert.deepEqual([after.orders, after.tasks], [before.orders, before.tasks])
  assert.deepEqual(await board(), [])
  assert.deepEqual(await board("*"), [["o1", "served", "dismissed", false]])
  assert.doesNotMatch(service.briefing(after, k.now()), /o1/)
  assert.equal((await status()).dismissed, true)
  assert.equal((await k.recover("dismiss")).ok, true)

  assert.equal((await k.recover("retry")).ok, true)
  assert.equal((await board()).length, 1)
  await fail("dispatch:o1:n1#2")
  assert.deepEqual(await board(), shown)
  assert.equal((await k.recover("dismiss")).ok, true)
  assert.deepEqual(await board(), [])
})

test("dismiss is refused while a failed order still holds a slot", async (t) => {
  const k = await kitchen(t)
  await k.order("o1")
  await k.tick()
  const real = k.pass.read.bind(k.pass)
  k.pass.read = async () => {
    const snap = await real()
    Object.assign(snap.orders[0].nodes[0], { state: "failed", held: true })
    return snap
  }
  assert.equal((await k.recover("dismiss")).reason, "order_still_active")
  assert.equal((await real()).records.some((r) => r.space === "dismissed"), false)
})
