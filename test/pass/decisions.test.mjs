import assert from "node:assert/strict"
import { DatabaseSync } from "node:sqlite"
import test from "node:test"
import { openPass } from "../../src/pass/index.js"
import { fixture, node, order, settle, slot, worker } from "./helpers.mjs"

const target = {orderId: "o", nodeId: "a"}
const question = (key, fields = {}) => ({
  space: "decision", key, version: 0,
  data: {kind: "human_decision", status: "pending", ...target, ...fields},
})
const lookup = async (pass, key) => (await pass.read()).records.find(r => r.key === key)

test("replacement, rollback, completion, held merge question and release share the node transaction", async t => {
  const {pass, config, run, reject} = await fixture(t)
  await run("submit", order("o", node("a"), node("b")))
  const {id} = await run("reserve", slot("a"))
  await run("lease", worker)
  const first = await run("put", question("first"))
  await run("put", question("other", {nodeId: "b"}))
  await run("put", {...question("second", {taskId: id}), id: "decision:escalate:second"})
  assert.equal((await lookup(pass, "first")).data.status, "superseded")
  await reject("stale", "put", {...first, data: {...first.data, status: "consumed", answer: "yes"}})
  await reject("stale", "batch", {commands: [
    {type: "settle", id: "done", now: 10, ...settle(id, "done")},
    {type: "put", id: "duplicate", now: 10, ...question("first")},
  ]})
  assert.equal((await lookup(pass, "second")).data.status, "pending")
  await run("settle", settle(id, "done"))
  assert.equal((await lookup(pass, "second")).data.status, "superseded")
  // Restore the pre-fix question while leaving its original ledger history.
  const db = new DatabaseSync(config.file)
  db.prepare("UPDATE records SET version=1,data=? WHERE key='second'")
    .run(JSON.stringify(question("second", {taskId: id}).data))
  db.close()
  const reconciled = await openPass(config)
  assert.equal((await lookup(reconciled, "second")).data.status, "superseded")
  await reconciled.close()
  await run("put", question("merge", {reason: "external_merge_unverified", taskId: id}))
  const second = await openPass(config)
  assert.equal((await lookup(second, "merge")).data.status, "pending")
  await second.close()
  await run("release", target)
  assert.equal((await lookup(pass, "merge")).data.status, "superseded")
  assert.equal((await lookup(pass, "other")).data.status, "pending")
  await run("cancel", {...target, nodeId: "b", rev: (await pass.read()).rev, reason: "stop", rebind: false})
  assert.equal((await lookup(pass, "other")).data.status, "superseded")
})

test("resume fences attempts; verified startup reconciles only obsolete legacy questions once", async t => {
  const {pass, config, run, reject} = await fixture(t)
  await run("submit", order("o", node("a"), node("b"), node("c"), node("d")))
  const {id} = await run("reserve", slot("a"))
  await run("lease", worker)
  await run("settle", settle(id, "failed"))
  await run("put", question("held", {taskId: id}))
  await run("resume", {...target, sessionID: "s", reason: "resume", rev: (await pass.read()).rev})
  assert.equal((await lookup(pass, "held")).data.status, "superseded")
  await reject("stale", "put", question("late", {taskId: id}))
  await run("finish", {taskId: `${id}#2`, state: "failed", result: null})
  await run("release", target)
  for (const nodeId of ["b", "c", "d"]) {
    const task = await run("reserve", slot(nodeId))
    if (nodeId === "b") {
      await run("cancel", {orderId: "o", nodeId, rev: (await pass.read()).rev, reason: "stop", rebind: false})
    } else {
      await run("lease", worker)
      await run("settle", settle(task.id, nodeId === "c" ? "done" : "failed"))
    }
    await run("release", {orderId: "o", nodeId})
  }
  await run("put", {space: "dismissed", key: "o", version: 0, data: {taskIds: ["dispatch:o:d", id]}})
  const before = (await pass.read()).rev
  await pass.close()
  // Simulate pre-fix records without going through today's creation fences.
  const db = new DatabaseSync(config.file)
  for (const {key, data} of [
    question("old", {taskId: id}), question("manual"), question("current", {taskId: `${id}#2`}),
    question("cancelled", {nodeId: "b"}), question("completed", {nodeId: "c"}),
    question("dismissed", {nodeId: "d"}), question("foreign", {nodeId: "d", proposal: {profile: "work"}}),
    question("unknown", {nodeId: "unknown"}), question("unrelated", {kind: "proposal"}),
  ]) db.prepare("INSERT INTO records VALUES ('decision',?,1,?)").run(key, JSON.stringify(data))
  db.close()
  await assert.rejects(openPass({...config, profile: "work"}), /profile mismatch/)
  for (let i = 0; i < 2; i++) {
    const reopened = await openPass(config)
    const {records, rev} = await reopened.read()
    await reopened.close()
    assert.equal(rev, before + 1)
    for (const {key, version, data} of records.filter(r => r.space === "decision")) {
      const kept = ["current", "foreign", "unknown", "unrelated"].includes(key)
      assert.equal(data.status, kept ? "pending" : "superseded", key)
      assert.equal(version, kept ? 1 : 2, key)
      assert.equal(data.answer, undefined)
      assert.equal(data.consumedAt, undefined)
    }
  }
})
