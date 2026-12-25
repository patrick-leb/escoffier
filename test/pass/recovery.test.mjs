import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { chmodSync, copyFileSync, linkSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { promisify } from "node:util"
import { openPass } from "../../src/pass/index.js"
import { fixture, node, options, order, settle, slot, worker } from "./helpers.mjs"

const child = `
  import { DatabaseSync } from "node:sqlite"
  import { openPass } from "${new URL("../../src/pass/index.js", import.meta.url)}"
  const [config, command, crash] = JSON.parse(process.argv[1])
  const pass = await openPass(config)
  if (crash === "before") {
    const exec = DatabaseSync.prototype.exec
    DatabaseSync.prototype.exec = function (sql) {
      if (sql === "COMMIT") process.kill(process.pid, "SIGKILL")
      return exec.call(this, sql)
    }
  }
  const result = await pass.apply(command)
  if (crash === "after") process.kill(process.pid, "SIGKILL")
  if (crash === "prompt" && result.value.state === "leased") {
    process.stdout.write("prompt", () => process.kill(process.pid, "SIGKILL"))
  } else {
    console.log(JSON.stringify(result))
    await pass.close()
  }
`
async function processApply(config, command, crash) {
  const args = ["--input-type=module", "-e", child, JSON.stringify([config, command, crash])]
  const {stdout} = await promisify(execFile)(process.execPath, args, {timeout: 10000})
  return JSON.parse(stdout)
}

for (const shared of [true, false]) {
  test(`independent writers race for one ${shared ? "source" : "slot"}`, async t => {
    const {run, config, pass} = await fixture(t)
    await run("submit", order("a", node("n")))
    await run("submit", order("b", shared ? node("n", [], "web") : node("n", [], "demo", "other")))
    const results = await Promise.all(["a", "b"].map(id =>
      processApply(config, {type: "reserve", id, now: 11, ...slot("n", id)})))
    assert.equal(results.filter(r => r.ok).length, 1)
    assert.equal(results.find(r => !r.ok).code, shared ? "conflict" : "full")
    const snap = await pass.read()
    assert.equal(snap.rev, 3)
    assert.equal(snap.tasks.length, 1)
    assert.equal(snap.orders.filter(o => o.nodes[0].held).length, 1)
  })
}

test("processes racing to update a record or acquire a lease see a single winner", async t => {
  const {config, run, pass} = await fixture(t)
  const race = (type, fields) => Promise.all(["a", "b"].map(id =>
    processApply(config, {type, now: 10, ...fields(id), id: `${type}:${id}`})))
  const writes = await race("put", id => ({space: "cursor", key: "daily", version: 0, data: {id}}))
  assert.equal(writes.filter(r => r.ok).length, 1)
  assert.equal(writes.find(r => !r.ok).code, "stale")
  await run("submit", order("o", node("n")))
  await run("reserve", slot("n"))
  const leases = await race("lease", id => ({...worker, worker: id}))
  assert.equal(leases.filter(r => r.value === null).length, 1)
  const snap = await pass.read()
  assert.equal(snap.rev, 4)
  assert.equal(snap.records[0].version, 1)
  assert.deepEqual(leases.find(r => r.value).value, snap.tasks[0])
  assert.equal(snap.tasks[0].attempt, 1)
})

test("two connections see each other's writes at once; rev never goes back and replays survive", async t => {
  const {pass: a, config} = await fixture(t)
  const {pass: b} = await fixture(t, config)
  const put = (id, version) => ({type: "put", id, now: 10, space: "cursor", key: "daily", version, data: {id}})
  const first = await a.apply(put("w0", 0))
  for (let i = 1; i < 6; i++) {
    const [writer, reader] = i % 2 ? [b, a] : [a, b]
    assert.equal((await writer.apply(put(`w${i}`, i))).ok, true)
    const snap = await reader.read()
    assert.deepEqual([snap.rev, snap.records[0].data.id], [i + 1, `w${i}`])
    assert.deepEqual(await writer.read(), snap)
  }
  assert.deepEqual(await b.apply({...put("w0", 0), now: 99}), first)
  assert.equal((await b.apply(put("late", 0))).code, "stale")
  const {pass: reopened} = await fixture(t, config)
  assert.equal((await reopened.read()).rev, 6)
  assert.deepEqual(await reopened.read(), await a.read())
})

test("a failed audit insert rolls back both the task and its node", async t => {
  const {config, run, pass} = await fixture(t)
  await run("submit", order("o", node("n")))
  const before = await pass.read()
  const db = new DatabaseSync(config.file)
  db.exec(`CREATE TRIGGER fault BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT,'audit fault'); END`)
  db.close()
  await assert.rejects(run("reserve", slot("n")), /audit fault/)
  const {pass: reopened} = await fixture(t, config)
  assert.deepEqual(await reopened.read(), before)
})

test("crash either side of commit, then after prompt before receipt, preserves a single hold", async t => {
  const {pass, run, config, reject} = await fixture(t)
  await run("submit", order("o", node("n")))
  const reserve = {type: "reserve", id: "r", now: 10, ...slot("n")}
  const before = await pass.read()
  await assert.rejects(processApply(config, reserve, "before"), {signal: "SIGKILL"})
  assert.deepEqual(await pass.read(), before)
  await assert.rejects(processApply(config, reserve, "after"), {signal: "SIGKILL"})
  const {value: task} = await pass.apply({...reserve, now: 11})
  assert.equal(task.due, 10)
  assert.equal((await pass.read()).rev, 2)
  const lease = {type: "lease", id: "l", now: 12, ...worker}
  await assert.rejects(processApply(config, lease, "prompt"), {signal: "SIGKILL", stdout: "prompt"})
  assert.equal(await run("recover", {now: 17}), 1)
  assert.equal(await run("lease", {...worker, now: 18}), null)
  await reject("stale", "settle", {...settle(task.id, "sent"), now: 18})
  await reject("conflict", "release", {orderId: "o", nodeId: "n"})
  const snap = await pass.read()
  assert.deepEqual(snap.tasks.map(t => t.state), ["uncertain"])
  assert.equal(snap.orders[0].nodes[0].held, true)
  await run("resolve", {taskId: task.id, state: "sent", result: {verified: true}, now: 19})
  assert.equal(await run("lease", {...worker, now: 20}), null)
})

test("offline backup restores replay history and profile; refuse future and foreign schemas", async t => {
  const {pass, run, config} = await fixture(t)
  const submit = {type: "submit", id: "o", now: 1, ...order("o", node("n"))}
  const receipt = await pass.apply(submit)
  await run("reserve", slot("n"))
  const snapshot = await pass.read()
  await pass.close()
  const backup = options(t)
  copyFileSync(config.file, backup.file)
  const restored = await openPass(backup)
  assert.deepEqual(await restored.apply({...submit, now: 100}), receipt)
  assert.deepEqual(await restored.read(), snapshot)
  await restored.close()
  await assert.rejects(openPass({...backup, profile: "work"}), /profile mismatch/)
  const live = await openPass(config)
  const db = new DatabaseSync(config.file)
  db.exec("PRAGMA user_version=2")
  db.close()
  await assert.rejects(live.apply(submit), /schema/)
  await assert.rejects(openPass(config), /schema/)
  const other = options(t)
  writeFileSync(other.file, "", {mode: 0o600})
  const foreign = new DatabaseSync(other.file)
  foreign.exec("CREATE TABLE unrelated (id)")
  foreign.close()
  await assert.rejects(openPass(other), /schema/)
})

test("busy timeout leaves no partial writes and keeps the handle open; non-busy faults close it", async t => {
  const {pass, config} = await fixture(t)
  const other = new DatabaseSync(config.file)
  other.exec("BEGIN IMMEDIATE")
  try {
    await assert.rejects(pass.apply({type: "submit", id: "s", now: 1, ...order("o", node("n"))}), /locked/)
  } finally {
    other.exec("ROLLBACK")
    other.close()
  }
  assert.equal((await pass.read()).rev, 0)
  assert.equal((await pass.apply({type: "recover", id: "r", now: 2})).ok, true)

  const corrupt = new DatabaseSync(config.file)
  corrupt.exec("PRAGMA user_version=99")
  corrupt.close()
  await assert.rejects(pass.apply({type: "recover", id: "r2", now: 3}), /schema/)
  await assert.rejects(pass.apply({type: "recover", id: "r3", now: 4}), /closed/)
})

test("private profile paths reject unsafe modes, links and sidecars", async t => {
  const config = options(t)
  const {file} = config
  await assert.rejects(openPass({...config, file: "relative"}), /path/)
  await assert.rejects(openPass({...config, profile: "test"}), /profile/)
  const pass = await openPass({...config, profile: "work"})
  await pass.close()
  assert.equal(statSync(file).mode & 0o777, 0o600)
  chmodSync(file, 0o644)
  await assert.rejects(openPass(config), /Unsafe/)
  chmodSync(file, 0o600)
  chmodSync(dirname(file), 0o755)
  await assert.rejects(openPass(config), /Unsafe/)
  chmodSync(dirname(file), 0o700)
  const alias = join(dirname(file), "alias")
  symlinkSync(file, alias)
  await assert.rejects(openPass({...config, file: alias}), /Unsafe/)
  unlinkSync(alias)
  symlinkSync(dirname(file), alias)
  await assert.rejects(openPass({...config, file: join(alias, "nested", "db")}), /Unsafe/)
  unlinkSync(alias)
  linkSync(file, alias)
  await assert.rejects(openPass(config), /Unsafe/)
  unlinkSync(alias)
  symlinkSync(file, file + "-journal")
  await assert.rejects(openPass(config), /Unsafe/)
})

test("cancel and retry need the current revision, a finished hold and a free source", async t => {
  const {run, reject, pass} = await fixture(t)
  const rev = async () => (await pass.read()).rev
  const change = async (nodeId = "a") => ({orderId: "o", nodeId, rev: await rev(), rebind: false, reason: "stuck"})
  await run("submit", order("o", node("a")))
  await run("submit", order("other", node("a", [], "web")))
  await run("reserve", slot("a"))
  await run("lease", worker)
  await reject("conflict", "cancel", await change())
  await reject("stale", "cancel", {...await change(), rev: 1, now: 20})
  await reject("missing", "cancel", await change("b"))
  await reject("invalid", "cancel", {...await change(), reason: ""})
  await reject("conflict", "retry", await change())
  await run("cancel", {...await change(), now: 20})
  await reject("conflict", "retry", await change())
  await run("release", {orderId: "o", nodeId: "a"})
  await run("reserve", slot("a", "other"))
  await reject("conflict", "retry", await change())
  await run("cancel", {...await change(), orderId: "other"})
  await run("release", {orderId: "other", nodeId: "a"})
  await run("retry", await change())
  await reject("conflict", "retry", await change())
  const task = await run("reserve", slot("a"))
  assert.equal(task.id, "dispatch:o:a#2")
  assert.deepEqual((await pass.read()).tasks.map(x => [x.id, x.state]),
    [["dispatch:o:a", "superseded"], ["dispatch:other:a", "failed"], ["dispatch:o:a#2", "pending"]])
})

test("resume reopens a held failed node onto a new active sent task and allows finish(done)", async t => {
  const {run, reject, pass} = await fixture(t)
  const rev = async () => (await pass.read()).rev
  const resumeArgs = async (overrides = {}) => ({
    orderId: "o", nodeId: "a", rev: await rev(), sessionID: "ses-cook-1", reason: "human answered", ...overrides,
  })
  await run("submit", order("o", node("a")))
  await run("submit", order("other", node("a", [], "web")))
  await run("reserve", slot("a"))
  await run("lease", worker)
  // Reject non-failed node
  await reject("conflict", "resume", await resumeArgs())
  await run("settle", {taskId: "dispatch:o:a", fence: 1, state: "failed", due: null, result: {reason: "blocked"}})
  // Reject stale rev
  await reject("stale", "resume", await resumeArgs({rev: 1}))

  // Valid resume keeps slot held, supersedes #1, bumps attempt to 2, creates sent #2
  const resumed = await run("resume", await resumeArgs())
  assert.equal(resumed.node.state, "reserved")
  assert.equal(resumed.node.held, true)
  assert.equal(resumed.node.attempt, 2)
  assert.equal(resumed.task.id, "dispatch:o:a#2")
  assert.equal(resumed.task.state, "sent")
  assert.equal(resumed.task.result.sessionID, "ses-cook-1")

  // finish(done) succeeds on resumed task and marks node done
  await run("finish", {taskId: "dispatch:o:a#2", state: "done", result: {outcome: "done"}})
  const snap = await pass.read()
  assert.equal(snap.orders.find(o => o.id === "o").nodes[0].state, "done")
  assert.equal(snap.tasks.find(x => x.id === "dispatch:o:a").state, "superseded")
  assert.equal(snap.tasks.find(x => x.id === "dispatch:o:a#2").state, "done")

  // Reject unheld failed node
  await run("release", {orderId: "o", nodeId: "a"})
  await run("submit", order("unheld", node("b", [], "ops")))
  await run("reserve", slot("b", "unheld"))
  await run("lease", {...worker, target: "ops"})
  await run("settle", {taskId: "dispatch:unheld:b", fence: 1, state: "failed", due: null, result: {reason: "blocked"}})
  await run("release", {orderId: "unheld", nodeId: "b"})
  await reject("conflict", "resume", await resumeArgs({orderId: "unheld", nodeId: "b"}))
})

test("nodeBindingKey isolates parallel nodes on the same station and shares sequential chains", async t => {
  const {nodeBindingKey, orderHasParallelOnStation} = await import("../../src/pass/validate.js")
  const {run, pass} = await fixture(t)
  const single = {id: "o1", nodes: [{id: "n1", station: "demo", after: []}]}
  const seq = {id: "o2", nodes: [{id: "n1", station: "demo", after: []}, {id: "n2", station: "demo", after: ["n1"]}]}
  const crossSeq = {
    id: "o3",
    nodes: [
      {id: "n1", station: "demo", after: []},
      {id: "mid", station: "web", after: ["n1"]},
      {id: "n2", station: "demo", after: ["mid"]},
    ],
  }
  const parallel = {id: "o4", nodes: [{id: "n1", station: "demo", after: []}, {id: "n2", station: "demo", after: []}]}
  const diamond = {
    id: "o5",
    nodes: [
      {id: "a", station: "demo", after: []},
      {id: "b", station: "demo", after: ["a"]},
      {id: "c", station: "demo", after: ["a"]},
      {id: "d", station: "demo", after: ["b", "c"]},
    ],
  }
  assert.equal(orderHasParallelOnStation(single, "demo"), false)
  assert.equal(nodeBindingKey(single, single.nodes[0]), "demo:o1")
  assert.equal(orderHasParallelOnStation(seq, "demo"), false)
  assert.equal(nodeBindingKey(seq, seq.nodes[1]), "demo:o2")
  assert.equal(orderHasParallelOnStation(crossSeq, "demo"), false)
  assert.equal(nodeBindingKey(crossSeq, crossSeq.nodes[2]), "demo:o3")
  assert.equal(orderHasParallelOnStation(parallel, "demo"), true)
  assert.equal(nodeBindingKey(parallel, parallel.nodes[0]), "demo:o4:n1")
  assert.equal(nodeBindingKey(parallel, parallel.nodes[1]), "demo:o4:n2")
  assert.equal(orderHasParallelOnStation(diamond, "demo"), true)
  assert.equal(nodeBindingKey(diamond, diamond.nodes[1]), "demo:o5:b")

  // 3-part binding key is accepted by Pass and updated by cancel(rebind: true).
  await run("submit", order("par", node("n1"), node("n2")))
  await run("put", {space: "binding", key: "demo:par:n1", version: 0, data: {status: "ready", sessionID: "s1"}})
  await run("put", {space: "binding", key: "demo:par:n2", version: 0, data: {status: "ready", sessionID: "s2"}})
  await run("cancel", {orderId: "par", nodeId: "n1", rev: (await pass.read()).rev, rebind: true, reason: "rebind n1"})
  const snap = await pass.read()
  assert.equal(snap.records.find(r => r.space === "binding" && r.key === "demo:par:n1").data.status, "unbound")
  assert.equal(snap.records.find(r => r.space === "binding" && r.key === "demo:par:n2").data.status, "ready")
})
