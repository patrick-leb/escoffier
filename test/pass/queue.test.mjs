import assert from "node:assert/strict"
import { test } from "node:test"
import { fixture, settle, worker } from "./helpers.mjs"

const job = {taskId: "job:1", kind: "job", target: "daily", due: 10, payload: {at: 10}}
const lease = {...worker, kind: "job", target: "daily"}

test("CAS, canonical replay before body and state checks, redacted events and JSON isolation", async t => {
  const {pass, run, reject} = await fixture(t)
  const put = {space: "custom-2", key: "x:y", version: 0, data: {x: 1, y: [2]}, id: "create"}
  assert.deepEqual(await pass.read(), {rev: 0, orders: [], tasks: [], records: [], events: []})
  const first = await run("put", put)
  put.data.x = first.data.x = 9
  const next = {...put, id: "next", now: 20}
  await reject("stale", "put", next)
  await run("put", {...next, version: 1})
  const replay = {...put, now: 30, data: {y: [2], x: 1}}
  assert.deepEqual(await run("put", replay), {space: put.space, key: put.key, version: 1, data: replay.data})
  await reject("conflict", "put", put)
  await reject("conflict", "put", {id: "create"})
  await reject("invalid", "put", {...put, now: 1.5})
  const snap = await pass.read()
  assert.deepEqual(snap.events, [
    {rev: 1, id: "create", type: "put", now: 10},
    {rev: 2, id: "next", type: "put", now: 20},
  ])
  snap.records[0].data.x = 100
  assert.equal((await pass.read()).records[0].data.x, 9)
  for (const [space, key] of [["ticket", "demo:ABC-1"], ["decision", "proposal:1"]]) {
    const record = {space, key, data: {source: "jira:site:ABC-1"}}
    await run("put", {...record, version: 0})
    await reject("conflict", "put", {...record, version: 1})
  }
  for (const [space, key] of [["ticket", "demo:../a"], ["ticket", "a:b:c"], ["binding", "x:y"],
    ["schedule", "x.y"], ["../a", "x"], ["", "x"], ["health", ""]]) {
    await reject("invalid", "put", {...put, id: "bad", space, key})
  }
})

test("pending proposal allows CAS form binding and consumption but not rebinding or editing", async t => {
  const {run, reject} = await fixture(t)
  const record = {space: "decision", key: "proposal"}
  const pending = {proposal: {action: "dispatch"}, digest: "a", status: "pending", formId: null}
  await run("put", {...record, version: 0, data: pending})
  await reject("conflict", "put", {...record, version: 1, data: {...pending, digest: "b"}})
  const bound = {...pending, formId: "f"}
  await run("put", {...record, version: 1, data: bound})
  await reject("conflict", "put", {...record, version: 2, data: pending})
  await run("put", {...record, version: 2, data: {...bound, status: "consumed", consumedAt: 10}})
  await reject("conflict", "put", {...record, version: 3, data: pending})
  await run("put", {space: "binding", key: "aboyeur:daily", version: 0, data: {status: "binding"}})
})

test("reject malformed envelopes, non-JSON, oversized keys, queue spoofing and unexpected fields", async t => {
  const {pass, reject} = await fixture(t)
  const circular = {}
  circular.self = circular
  for (const input of [null, [], {}, {id: "x", type: "unknown", now: 0}])
    assert.deepEqual(await pass.apply(input), {ok: false, code: "invalid"})
  for (const overrides of [
    {id: ""}, {id: "x".repeat(513)}, {now: Infinity}, {due: undefined}, {payload: circular},
    {payload: {bad: NaN}}, {payload: null}, {target: "a:b"}, {kind: "station"}, {taskId: "dispatch:o:n"},
    {worker: "rogue"}, {due: 0.5},
  ]) await reject("invalid", "enqueue", {...job, ...overrides})
  for (const ttl of [0, -1, 1.5, Number.MAX_SAFE_INTEGER]) await reject("invalid", "lease", {...lease, ttl})
})

test("due/id ordering, scoped leases, retry timing, replayed receipts and lost fences", async t => {
  const {run, reject, pass} = await fixture(t)
  const attempt = {...lease, id: "first"}
  assert.equal(await run("lease", attempt), null)
  assert.equal(await run("recover"), 0)
  assert.equal((await pass.read()).rev, 0)
  await run("enqueue", {...job, taskId: "job:2"})
  await run("enqueue", job)
  await reject("conflict", "enqueue", job)
  await run("enqueue", {...job, taskId: "z", due: 9})
  for (const overrides of [{now: 8}, {target: "other"}, {kind: "other"}])
    assert.equal(await run("lease", {...lease, ...overrides}), null)
  const first = await run("lease", attempt)
  assert.deepEqual(first, {id: "z", kind: "job", target: "daily", payload: job.payload, due: 9,
    state: "leased", worker: "w", until: 15, attempt: 1, fence: 1, result: null})
  assert.equal((await run("lease", lease)).id, "job:1")
  assert.equal((await run("lease", lease)).id, "job:2")
  await reject("missing", "settle", settle("bad", "done"))
  await reject("invalid", "settle", settle("z", "pending", 1, 9))
  await reject("invalid", "settle", settle("z", "done", 1, 10))
  await reject("invalid", "settle", {...settle("z", "done"), result: "raw"})
  await reject("stale", "settle", settle("z", "done", 2))
  const retry = await run("settle", settle("z", "pending", 1, 12))
  assert.deepEqual([retry.worker, retry.until, retry.due], [null, null, 12])
  await reject("stale", "settle", settle("z", "done"))
  assert.equal(await run("lease", lease), null)
  const second = await run("lease", {...lease, now: 12})
  assert.deepEqual([second.id, second.attempt, second.fence], ["z", 2, 2])
  assert.deepEqual(await run("lease", {...attempt, now: 13}), first)
  await reject("stale", "settle", {...settle("z", "done"), now: 13})
  const sent = await run("settle", {...settle("z", "sent", 2), now: 13})
  assert.equal(sent.due, 12)
  for (const type of ["finish", "resolve"])
    await reject("conflict", type, {taskId: "z", state: "done", result: null})
})

test("expiry is inclusive; only explicit reconciliation can requeue ambiguous effects", async t => {
  const {run, reject, pass} = await fixture(t)
  await run("enqueue", job)
  await run("lease", lease)
  assert.equal(await run("recover", {id: "recover", now: 14}), 0)
  await reject("stale", "settle", {...settle(job.taskId, "done"), now: 15})
  assert.equal(await run("lease", {...lease, now: 15}), null)
  assert.equal(await run("recover", {id: "recover", now: 15}), 1)
  const [task] = (await pass.read()).tasks
  assert.deepEqual([task.state, task.worker, task.until], ["uncertain", null, null])
  assert.equal(await run("recover", {now: 16}), 0)
  assert.equal(await run("lease", {...lease, now: 16}), null)
  await reject("invalid", "resolve", {taskId: task.id, state: "leased", result: null})
  await run("resolve", {taskId: task.id, now: 17, state: "pending", result: {verifiedAbsent: true}})
  assert.equal((await run("lease", {...lease, now: 17})).fence, 2)
})
