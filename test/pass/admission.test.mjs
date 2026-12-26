import assert from "node:assert/strict"
import { test } from "node:test"
import { fixture, node, order, slot, worker, settle } from "./helpers.mjs"

test("invalid DAGs never insert; forward references and independent branches are legal", async t => {
  const {run, reject} = await fixture(t)
  const a = node("a")
  for (const nodes of [
    [], [a, a], [a, {...a, id: "b"}], [node("a", ["other"])], [node("a", ["a"])],
    [a, node("b", ["a", "a"])], [node("a", ["b"]), node("b", ["a"]), node("c")],
    [node("../")], [node("x".repeat(65))], [node("a", [], "demo:2")], [node("a", [], "demo", "")],
    [{...a, held: true}], [{...a, brief: null}], [{...a, after: {}}],
  ]) await reject("invalid", "submit", order("o", ...nodes))
  await reject("invalid", "submit", order("o:1", a))
  const proposal = order("o", node("b", ["a"]), a, node("c", [], "web"))
  const stored = await run("submit", proposal)
  assert.deepEqual(stored.nodes[1], {...a, held: false, state: "waiting"})
  await reject("conflict", "submit", proposal)
  await reject("missing", "reserve", slot("bad"))
  await reject("missing", "release", {orderId: "bad", nodeId: "a"})
  await reject("invalid", "reserve", {...slot("a"), occupied: null})
  await reject("invalid", "reserve", slot("a", "o", -1))
  await reject("conflict", "reserve", slot("b", "o", 1, ["direct:b"]))
  await reject("blocked", "reserve", slot("b", "o", 1, ["other"]))
  await run("reserve", slot("a"))
  await run("reserve", slot("c"))
  await reject("blocked", "reserve", slot("b"))
  await reject("conflict", "reserve", slot("a"))
})

test("parking follows the current failed attempt only, not independent nodes or manual retries", async t => {
  const {run, pass} = await fixture(t)
  await run("submit", order("o", node("a"), node("b", ["a"]), node("c")))
  const {id} = await run("reserve", slot("a"))
  await run("lease", worker)
  await run("settle", settle(id, "failed"))
  await run("release", {orderId: "o", nodeId: "a"})
  assert.equal((await pass.read()).orders[0].nodes[1].state, "waiting")
  await run("put", {space: "followthrough", key: "o:a", version: 0, data: {lastTaskId: id, parkReason: "strict_consent"}})
  const snapshot = await pass.read()
  assert.deepEqual(snapshot.orders[0].nodes.map(n => n.state), ["failed", "parked", "waiting"])
  await run("retry", {orderId: "o", nodeId: "a", reason: "approved", rev: snapshot.rev, rebind: false})
  assert.deepEqual((await pass.read()).orders[0].nodes[1], {...node("b", ["a"]), held: false, state: "waiting"})
})

test("capacity counts the union of board and held sources, including done until cleanup", async t => {
  const {run, reject, pass} = await fixture(t)
  await run("submit", order("o", node("a"), node("b"), node("c", ["a"])))
  const reservation = {...slot("a"), id: "reserve"}
  const task = await run("reserve", reservation)
  assert.deepEqual(task, {
    id: "dispatch:o:a", kind: "station", target: "demo", due: 10,
    payload: {orderId: "o", nodeId: "a", source: "direct:a", brief: "report only"},
    state: "pending", worker: null, until: null, fence: 0, attempt: 0, result: null,
  })
  await reject("full", "reserve", slot("b", "o", 2, ["other"]))
  await run("reserve", slot("b", "o", 2, ["direct:a", "direct:a"]))
  const release = {orderId: "o", nodeId: "a"}
  await reject("conflict", "release", release)
  await run("lease", worker)
  await run("settle", settle(task.id, "sent"))
  await reject("blocked", "reserve", slot("c", "o", 3))
  await run("finish", {taskId: task.id, state: "done", result: {verified: true}})
  assert.deepEqual(await run("reserve", {...reservation, now: 20}), task)
  await reject("full", "reserve", slot("c", "o", 2))
  await run("reserve", slot("c", "o", 3))
  assert.deepEqual(await run("release", release), {...node("a"), held: false, state: "done"})
  await reject("conflict", "release", release)
  await run("submit", order("other", node("a", [], "web")))
  await reject("conflict", "reserve", slot("a", "other"))
  assert.equal((await pass.read()).tasks.length, 3)
})

for (const type of ["settle", "resolve", "finish"]) {
  for (const state of ["done", "failed"]) {
    test(`${type} propagates ${state}; only released failures can be replanned`, async t => {
      const {run, reject, pass} = await fixture(t)
      await run("submit", order("o", node("a"), node("b", ["a"])))
      await run("submit", order("replan", node("a", [], "web")))
      const {id: taskId} = await run("reserve", slot("a"))
      await run("lease", worker)
      if (type === "settle") await run(type, settle(taskId, state))
      else {
        await run("settle", settle(taskId, type === "resolve" ? "uncertain" : "sent"))
        await run(type, {taskId, state, result: null})
      }
      const snapshot = await pass.read()
      assert.equal(snapshot.tasks[0].state, state)
      assert.deepEqual(snapshot.orders[0].nodes[0], {...node("a"), state, held: true})
      await reject("conflict", "reserve", slot("a", "replan"))
      await run("release", {orderId: "o", nodeId: "a"})
      if (state === "failed") {
        await reject("blocked", "reserve", slot("b"))
        await run("reserve", slot("a", "replan"))
      } else {
        await reject("conflict", "reserve", slot("a", "replan"))
        await run("reserve", slot("b"))
      }
    })
  }
}
