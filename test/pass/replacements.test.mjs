import assert from "node:assert/strict"
import test from "node:test"
import { fixture, node, order, settle, slot, worker } from "./helpers.mjs"
import { projectRail } from "../../src/rail/projection.js"
import { sanitizeSnapshotOutput } from "../../src/host/rail.js"
import * as desktop from "../../src/gui/contract.ts"
import * as terminal from "../../src/tui/model.js"
import { briefing } from "../../src/service/briefing.js"

const successor = { ...order("new", node("c")).order, replaces: ["o"] }
const target = { orderId: "o", nodeId: "a" }

test("retirement supersedes all competing dispatch proposals and fences late freezes", async t => {
  const { pass, run, reject } = await fixture(t)
  for (const id of ["o", "other"]) {
    await run("submit", order(id, node(id)))
    const task = await run("reserve", slot(id, id, 2))
    await run("lease", worker)
    await run("settle", settle(task.id, "failed"))
  }
  const proposal = (key, replaces) => ({
    space: "decision", key, version: 0, data: {
      status: "pending", proposal: { action: "dispatch_order", expiresAt: 100,
        payload: { order: { ...successor, id: key, replaces } } },
    },
  })
  await run("put", proposal("single", ["o"]))
  await run("put", proposal("multi", ["other", "o"]))
  await run("put", proposal("unrelated", ["other"]))
  await run("submit", { order: successor })
  const snap = await pass.read()
  assert.deepEqual(snap.records.map(r => r.data.status), ["superseded", "superseded", "pending"])
  assert.equal(snap.orders.find(o => o.id === "other").replacedBy, undefined)
  assert.deepEqual((await projectRail({ pass, now: 10 })).cards.filter(c => c.needsApproval).map(c => c.id), ["unrelated"])
  await reject("stale", "put", proposal("late", ["other", "o"]))
})

test("replacement is atomic, preserves held failures and permanently fences old attempts and decisions", async t => {
  const { pass, run, reject } = await fixture(t)
  await run("submit", order("o", node("a"), node("b", ["a"])))
  const { id } = await run("reserve", slot("a"))
  await run("lease", worker)
  await run("settle", settle(id, "failed"))
  await run("put", { space: "delivery", key: id, version: 0, data: { summary: "keep me" } })
  const question = { space: "decision", key: "ask", version: 0, data: { ...target, kind: "human_decision", status: "pending" } }
  await run("put", question)
  await run("put", { space: "decision", key: "retry", version: 0, data: {
    status: "pending", proposal: { action: "retry_node", payload: target },
  } })
  await run("put", { space: "decision", key: "answer", version: 0, data: {
    status: "pending", proposal: { action: "answer_decision", payload: { decisionId: "ask" } },
  } })
  await reject("conflict", "batch", { commands: [
    { type: "submit", id: "s", now: 10, order: successor },
    { type: "submit", id: "duplicate", now: 10, ...order("o", node("a")) },
  ] })
  const before = await pass.read()
  const missing = await pass.apply({ type: "submit", id: "bad", now: 10, order: { ...successor, replaces: ["o", "missing"] } })
  assert.equal(missing.reason, "unknown_predecessor")
  assert.deepEqual(await pass.read(), before)
  await run("submit", { order: successor })
  const snap = await pass.read()
  assert.equal(snap.orders[0].replacedBy, "new")
  assert.deepEqual(snap.orders[0].nodes, before.orders[0].nodes)
  assert.deepEqual(snap.tasks, before.tasks)
  assert.equal(snap.records[0].data.summary, "keep me")
  assert.deepEqual(snap.records.slice(1).map(r => r.data.status), ["superseded", "superseded", "superseded"])
  await reject("stale", "put", { ...question, key: "late" })
  await reject("conflict", "resume", { ...target, rev: snap.rev, sessionID: "s", reason: "late" })
  await reject("conflict", "reserve", slot("b"))
  await reject("full", "reserve", slot("c", "new"))
  assert.match(briefing(snap, 10), /o replaced by new/)
  assert.doesNotMatch(briefing(snap, 10), /o:[ab]|Decision ask/)
  const live = await projectRail({ pass, now: 10 })
  assert.deepEqual(live.cards.map(c => c.id), ["new"])
  assert.equal(live.stations[0].status, "held")
  assert.equal(live.stations[0].queuedCount, 1)
  for (const evidence of [null, new Map()]) {
    const history = await projectRail({ pass, now: 10, query: "*", evidence })
    const wire = sanitizeSnapshotOutput(history)
    assert.ok(wire.ok, wire.reason)
    for (const client of [desktop, terminal]) {
      const normalized = client.normalizeSnapshot(wire.value)
      const card = (normalized.snapshot ?? normalized).cards.find(c => c.id === "o")
      assert.equal(card.replacedBy, "new")
      assert.equal(card.blocked, false)
      const { items, orderSummaries } = client.flattenCardsToTaskItems([card])
      assert.ok(items.every(i => i.phase === "replaced" && i.stage === "replaced by new" && !i.blocked && i.lane === "served"))
      assert.equal(orderSummaries.get("o").done, 0)
    }
  }
  await run("release", target)
  const next = await run("reserve", slot("c", "new"))
  await run("lease", worker)
  await run("settle", settle(next.id, "failed"))
  await reject("conflict", "retry", { ...target, rev: (await pass.read()).rev, reason: "late", rebind: false })
  assert.equal((await pass.read()).orders[0].replacedBy, "new")
  assert.deepEqual((await projectRail({ pass, now: 10 })).cards.map(c => c.id), ["new"])
})
