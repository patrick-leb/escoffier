import assert from "node:assert/strict"
import { DatabaseSync } from "node:sqlite"
import test from "node:test"
import { openPass } from "../../src/pass/index.js"
import { options, node, order } from "./helpers.mjs"

test("batch commits all sub-commands atomically as one event", async (t) => {
  const writes = []
  const config = options(t)
  const pass = await openPass({ ...config, onWrite: (cmd, res) => writes.push({ type: cmd.type, id: cmd.id, rev: res.rev }) })
  t.after(() => pass.close())

  const res = await pass.apply({
    type: "batch",
    id: "batch:1",
    now: 100,
    commands: [
      { type: "submit", id: "b1:submit", now: 100, ...order("o1", node("n1")) },
      { type: "put", id: "b1:rec", now: 100, space: "delivery", key: "k1", version: 0, data: { outcome: "done" } },
    ],
  })
  assert.equal(res.ok, true)
  assert.equal(res.value.length, 2)
  const snap = await pass.read()
  assert.equal(snap.orders.length, 1)
  assert.equal(snap.records.length, 1)
  assert.equal(snap.rev, 1)
  assert.equal(writes.length, 1)
  assert.equal(writes[0].type, "batch")

  // Replaying exact batch (even with new top-level and sub-command timestamps) is idempotent and does not re-fire onWrite
  const replay = await pass.apply({
    type: "batch",
    id: "batch:1",
    now: 250,
    commands: [
      { type: "submit", id: "b1:submit", now: 250, ...order("o1", node("n1")) },
      { type: "put", id: "b1:rec", now: 250, space: "delivery", key: "k1", version: 0, data: { outcome: "done" } },
    ],
  })
  assert.equal(replay.ok, true)
  assert.equal(writes.length, 1)
})

test("batch rolls back everything if any sub-command fails", async (t) => {
  const writes = []
  const config = options(t)
  const pass = await openPass({ ...config, onWrite: (cmd) => writes.push(cmd.type) })
  t.after(() => pass.close())

  const before = await pass.read()
  const res = await pass.apply({
    type: "batch",
    id: "batch:fail",
    now: 100,
    commands: [
      { type: "submit", id: "bf:submit", now: 100, ...order("o2", node("n1")) },
      { type: "put", id: "bf:bad", now: 100, space: "delivery", key: "k2", version: 9, data: { nope: true } },
    ],
  })
  assert.equal(res.ok, false)
  assert.equal(res.code, "stale")
  assert.deepEqual(await pass.read(), before)
  assert.equal(writes.length, 0)
})

test("decision records allow adding an answer while keeping proposal fields frozen", async (t) => {
  const config = options(t)
  const pass = await openPass(config)
  t.after(() => pass.close())

  const created = await pass.apply({
    type: "put",
    id: "dec:open",
    now: 10,
    space: "decision",
    key: "dec-1",
    version: 0,
    data: {
      kind: "human_decision",
      question: "Ship option A or B?",
      options: [{ id: "a", label: "A" }, { id: "b", label: "B" }],
      status: "pending",
    },
  })
  assert.equal(created.ok, true)

  const answered = await pass.apply({
    type: "put",
    id: "dec:ans",
    now: 20,
    space: "decision",
    key: "dec-1",
    version: 1,
    data: {
      kind: "human_decision",
      question: "Ship option A or B?",
      options: [{ id: "a", label: "A" }, { id: "b", label: "B" }],
      status: "consumed",
      consumedAt: 20,
      answer: { choice: "a", note: "Keep it simple", humanApproved: true },
    },
  })
  assert.equal(answered.ok, true)

  // Tampering with the frozen question still fails with conflict
  const tampered = await pass.apply({
    type: "put",
    id: "dec:tamper",
    now: 30,
    space: "decision",
    key: "dec-1",
    version: 2,
    data: {
      kind: "human_decision",
      question: "Changed?",
      options: [{ id: "a", label: "A" }],
      status: "consumed",
    },
  })
  assert.equal(tampered.ok, false)
  assert.equal(tampered.code, "conflict")
})

test("SQLITE_BUSY fails one call without permanently closing the Pass handle", async (t) => {
  const config = options(t)
  const pass = await openPass(config)
  t.after(() => pass.close())

  const locker = new DatabaseSync(config.file)
  locker.exec("BEGIN IMMEDIATE")
  try {
    await assert.rejects(
      () => pass.apply({ type: "put", id: "busy:1", now: 10, space: "health", key: "h1", version: 0, data: { status: "ok" } }),
      /locked|busy/i,
    )
  } finally {
    locker.exec("ROLLBACK")
    locker.close()
  }

  // Handle is STILL open and next write succeeds
  const recovered = await pass.apply({
    type: "put",
    id: "busy:2",
    now: 20,
    space: "health",
    key: "h1",
    version: 0,
    data: { status: "ok" },
  })
  assert.equal(recovered.ok, true)
})

test("cross-process file watch fires onWrite when another handle advances rev", async (t) => {
  const config = options(t)
  const seen = []
  let notify
  const waited = new Promise((resolve) => { notify = resolve })
  const reader = await openPass({
    ...config,
    onWrite: (cmd, info) => {
      seen.push({ cmd, info })
      notify()
    },
  })
  const writer = await openPass(config)
  t.after(async () => {
    await writer.close()
    await reader.close()
  })

  const res = await writer.apply({
    type: "put",
    id: "ext:1",
    now: 10,
    space: "health",
    key: "h2",
    version: 0,
    data: { status: "ok" },
  })
  assert.equal(res.ok, true)

  const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error("watch timeout")), 2_000).unref())
  await Promise.race([waited, timeout])
  assert.equal(seen.length, 1)
  assert.equal(seen[0].cmd, null)
  assert.equal(seen[0].info.external, true)
  assert.equal(seen[0].info.rev, 1)
})
