import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import { start } from "../../src/host/index.js"
import { collectRailEvidence, sanitizeSnapshotOutput } from "../../src/host/rail.js"
import { openPass } from "../../src/pass/index.js"
import * as product from "../../src/product/index.js"
import { RailRpc } from "../../src/rail/rpc.js"
import * as service from "../../src/service/index.js"
import { createDemoManifest, createFakeCtx, makeTempSandbox, writePrivatePolicy, writeStationManifest } from "./helpers.mjs"

const BOOT = 1_000
const TASK = "dispatch:o1:n1"
const COOK = "chef-de-partie"

const sessions = (root, children = []) => ({
  session: {
    get: async () => root,
    list: async () => ({ data: children }),
  },
})
const child = (agent, title, created, busy, idle) => ({ id: title, parentID: "ses", agent, title, time: { created, updated: busy, busy, idle } })
const IDLE_ROOT = { id: "ses", time: { created: 1, updated: 5_100, busy: 5_000, idle: 5_100 } }
const BUSY_ROOT = { id: "ses", time: { created: 1, updated: 5_000, busy: 5_000, idle: 3_000 } }

const order = (id, over = {}) => ({
  id, createdAt: 2_000, updatedAt: 5_000,
  nodes: [{ id: "n1", station: "demo", source: `build:${id}:n1`, after: [], state: "reserved", held: true, ...over }],
})
const sent = (id, result = { sessionID: "ses", sentAt: 4_000 }) => ({
  id, kind: "station", target: "demo", state: "sent", due: 2_500, result, payload: {},
})
const policy = {
  profile: "home",
  stationsById: new Map([["demo", { id: "demo", forgeRepo: "example/demo", legacy: {} }]]),
  manifestsById: new Map([["demo", { forge: { type: "github" } }]]),
}
const empty = () => ({ ok: true, board: { active: {}, history: [] } })
const collect = ({ ctx = sessions(IDLE_ROOT), orders = [order("o1")], tasks = [sent(TASK)], records = [], readBoard = empty }) =>
  collectRailEvidence({ ctx, snap: { orders, tasks, records }, policy, kitchenHome: "/none", readBoard, processStartedAt: BOOT, timeoutMs: 20 })
const activity = async (input) => (await collect(input)).get(TASK).activity

test("only agents tied to this task and running since this server started count as working", async () => {
  const ctx = sessions(BUSY_ROOT, [
    child("cook-coder", "Write\u0007 <b>it</b>", 4_500, 4_600),
    child("cook-tester", "Finished", 4_500, 4_600, 4_700),
    child("cook-coder", "From an earlier order", 3_900, 4_600),
    child("not a slug!", "Odd role", 4_500, 4_600),
  ])
  assert.deepEqual(await activity({ ctx }), {
    state: "active", count: 3, lastAt: 5_000,
    agents: [
      { role: COOK, title: "" },
      { role: "cook-coder", title: "Write <b>it</b>" },
      { role: "agent", title: "Odd role" },
    ],
  })
  assert.deepEqual(await activity({}), { state: "idle", count: 0, lastAt: 5_100, agents: [] })
  // Left busy by a server that was killed.
  assert.equal((await activity({ ctx: sessions({ id: "ses", time: { updated: 900, busy: 900 } }) })).state, "idle")
})

test("activity stays unknown when it cannot be read or tied to one order", async () => {
  const failing = { session: { get: async () => { throw new Error("gone") }, list: async () => ({ data: [] }) } }
  const hanging = { session: { get: () => new Promise(() => {}), list: async () => ({ data: [] }) } }
  const older = sessions({ id: "ses", time: { created: 1, updated: 2 } })
  for (const ctx of [failing, hanging, older, {}]) assert.equal(await activity({ ctx }), null)
  assert.equal(await activity({ ctx: sessions(BUSY_ROOT), tasks: [sent(TASK, { sessionID: "ses" })] }), null)

  const two = { orders: [order("o1"), order("o2")], tasks: [sent(TASK), sent("dispatch:o2:n1")] }
  assert.equal(await activity({ ...two, ctx: sessions(BUSY_ROOT) }), null)
  assert.deepEqual(await activity(two), { state: "idle", count: 0, lastAt: null, agents: [] })
})

test("a retry uses its own send time and never the closed board entry of the attempt before", async () => {
  const id = `${TASK}#2`
  const at = (ms) => new Date(ms).toISOString()
  const old = { ticket: "o1-n1", state: "CANCELLED", createdAt: at(2_000), closedAt: at(3_500) }
  const run = (history, active = {}) => collect({
    ctx: sessions(IDLE_ROOT, [child("cook-coder", "First attempt", 3_900, 4_600)]),
    orders: [order("o1", { attempt: 2 })],
    tasks: [{ ...sent(TASK), state: "superseded" }, sent(id)],
    readBoard: () => ({ ok: true, board: { active, history } }),
  })
  const found = await run([old])
  assert.deepEqual([...found.keys()], [id])
  assert.equal(found.get(id).board, null)
  assert.equal(found.get(id).activity.state, "idle")
  assert.equal((await run([old], { "o1-n1": { state: "CODING" } })).get(id).board.state, "CODING")
})

test("two orders at one station each get their own board entry, and a broken board breaks nothing", async () => {
  const two = { orders: [order("o1"), order("o2")], tasks: [sent(TASK), sent("dispatch:o2:n1")] }
  const found = await collect({ ...two, readBoard: () => ({ ok: true, board: {
    active: { "o1-n1": { state: "CODING" }, "o2-n1": { state: "PR_OPEN", pr: "9", prUrl: "https://evil.test/9" } }, history: [null, 4],
  } }) })
  assert.equal(found.get(TASK).board.state, "CODING")
  assert.equal(found.get(TASK).pr, null)
  assert.deepEqual(found.get("dispatch:o2:n1").pr, { number: 9, url: "https://github.com/example/demo/pull/9" })

  for (const readBoard of [() => ({ ok: false }), () => { throw new Error("EIO") }]) {
    const { board, activity: seen } = (await collect({ readBoard })).get(TASK)
    assert.equal(board, null)
    assert.equal(seen.state, "idle")
  }
})

test("the wire accepts nodes with and without a checklist and rejects unknown fields in one", () => {
  const progress = {
    claimed: false, steps: [{ text: "a", status: "in_progress", note: null }], facts: [], title: null, pr: null,
    activity: { state: "active", count: 1, lastAt: 1, agents: [{ role: "cook-coder", title: "secret" }] },
  }
  const wrap = (extra, showAgent = true) => sanitizeSnapshotOutput({
    asOf: 1, counts: { orders: 0, cooking: 1, served: 0 }, total: 1, stations: [],
    settings: { servedRetentionHours: 24, autoRefreshSeconds: 10, showAgent, showElapsedTime: true, highlightApprovals: true },
    cards: [{ id: "o", column: "cooking", stage: "s", stations: [], agent: null, createdAt: 1, updatedAt: 1,
      needsApproval: false, blocked: false, nodes: [{ id: "n", station: "demo", state: "sent", ...extra }] }],
  })
  assert.equal("progress" in wrap({}).value.cards[0].nodes[0], false)
  assert.deepEqual(wrap({ progress }).value.cards[0].nodes[0].progress, progress)
  assert.deepEqual(wrap({ progress }, false).value.cards[0].nodes[0].progress.activity, { ...progress.activity, agents: [] })
  assert.equal(wrap({ progress: { ...progress, path: "/x" } }).ok, false)
  assert.equal(wrap({ other: 1 }).ok, false)
})

test("pass_progress takes a plan only from the cook of a running task and The Rail shows it", async () => {
  const sb = makeTempSandbox("escoffier-progress-")
  let pass, cleanup
  try {
    const repo = path.join(sb.base, "demo")
    fs.mkdirSync(repo, { recursive: true })
    writeStationManifest(repo, ".opencode/stations/demo.json", createDemoManifest("demo", repo))
    writePrivatePolicy(sb.kitchenHome, "home", {
      version: 1, profile: "home", headRoot: repo, mode: "auto", memory: false,
      locations: [{ root: repo, stations: [
        { id: "demo", manifest: ".opencode/stations/demo.json", forgeRepo: "example/demo", jiraSite: null, legacy: {} },
      ] }],
      jobs: [], catalog: [], jiraReadTools: [], slack: { enabled: false, team: null, channels: [] },
    })
    pass = await openPass({ file: path.join(sb.kitchenHome, "escoffier", "home", "pass.sqlite"), profile: "home" })
    let t = 1_700_000_000_000
    const now = () => (t += 100)
    const ctx = createFakeCtx({ directory: repo, enableRpc: true, options: { profile: "home", stations: [".opencode/stations/demo.json"] } })
    cleanup = await start(ctx, { pass, service, product, now, kitchenHome: sb.kitchenHome, disableTimer: true, disableEventLoop: true })

    const queue = async (id) => {
      await pass.apply({ type: "submit", id: `submit:${id}`, now: now(), order: {
        id, nodes: [{ id: "n1", station: "demo", source: `direct:${id}:n1`, after: [], brief: "Look" }] } })
      await pass.apply({ type: "reserve", id: `slot:${id}`, now: now(), orderId: id, nodeId: "n1", limit: 9, occupied: [] })
    }
    await queue("o1")
    await cleanup.controller.worker.tick()
    const [{ sessionID, text }] = ctx.__test.prompts
    assert.match(text, /pass_progress\(\{ taskId: "dispatch:o1:n1"/)
    await queue("o2")
    await pass.apply({ type: "put", id: "bind:o2", now: now(), space: "binding", key: "demo:o2", version: 0,
      data: (await pass.read()).records.find((r) => r.space === "binding" && r.key === "demo:o1").data })

    const steps = [{ text: "Read <b>the</b>\u0007 cart code", status: "in_progress" }, { text: "Write it up", status: "pending" }]
    const call = (input, who = {}) =>
      ctx.__test.invokeTool("pass_progress", { taskId: TASK, steps, ...input }, { agent: COOK, sessionID, ...who })

    await assert.rejects(() => call({}, { agent: "build" }), /Denied/)
    assert.equal((await call({}, { sessionID: "ses_other" })).reason, "unbound_or_foreign_station_session")
    assert.equal((await call({ taskId: "dispatch:nope:n1" })).reason, "dispatch_task_not_found")
    assert.equal((await call({ taskId: `${TASK}#2` })).reason, "dispatch_task_not_found")
    assert.equal((await call({ taskId: "dispatch:o2:n1" })).reason, "dispatch_not_admitted")
    assert.equal((await call({ steps: [] })).reason, "invalid_steps")
    assert.equal((await call({ steps: Array(13).fill(steps[1]) })).reason, "invalid_steps")
    assert.equal((await call({ steps: [steps[0], steps[0]] })).reason, "invalid_steps")

    const before = await pass.read()
    assert.equal((await call({})).ok, true)
    const after = await pass.read()
    assert.deepEqual([after.orders, after.tasks], [before.orders, before.tasks])
    assert.equal((await call({})).unchanged, true)
    assert.deepEqual(await pass.read(), after)

    const { cards } = await ctx.rpc(RailRpc).snapshot({ query: "", offset: 0 })
    const shown = cards.find((c) => c.id === "o1").nodes[0].progress
    assert.equal(shown.claimed, true)
    assert.deepEqual(shown.steps.map((s) => [s.text, s.status]), [
      ["Read <b>the</b> cart code", "in_progress"], ["Write it up", "pending"], ["Report delivered", "pending"],
    ])
    assert.equal(shown.activity.state, "unknown")

    // A replaced list is saved; a finished task takes no more.
    assert.equal((await call({ steps: [{ ...steps[0], status: "completed" }] })).ok, true)
    await ctx.__test.invokeTool("pass_report", { taskId: TASK, outcome: "done", summary: "Cart is fine", ref: null }, { agent: COOK, sessionID })
    assert.equal((await call({})).reason, "dispatch_already_terminal")

    // A retry leaves the old task superseded and answers only to its own name.
    const real = pass.read.bind(pass)
    pass.read = async () => {
      const snap = await real()
      const task = snap.tasks.find((x) => x.id === TASK)
      Object.assign(snap.orders.find((o) => o.id === "o1").nodes[0], { state: "reserved", held: true, attempt: 2 })
      snap.tasks.push({ ...task, id: `${TASK}#2`, state: "sent", result: { sessionID, sentAt: t } })
      task.state = "superseded"
      return snap
    }
    assert.equal((await call({})).reason, "dispatch_already_terminal")
    assert.equal((await call({ taskId: `${TASK}#2` })).ok, true)
  } finally {
    await cleanup?.()
    await pass?.close()
    sb.cleanup()
  }
})

test("collectRailEvidence extracts pr and issue links from active and escalated board entries", async () => {
  const activeOrder = order("o1")
  const escalatedOrder = order("o2")
  const found = await collect({
    orders: [activeOrder, escalatedOrder],
    tasks: [sent("dispatch:o1:n1"), sent("dispatch:o2:n1")],
    readBoard: () => ({
      ok: true,
      board: {
        active: {
          "o1-n1": { state: "PR_OPEN", pr: "11", issue: "#42" },
          "o2-n1": { state: "ESCALATED", issueUrl: "https://github.com/example/demo/issues/99", prUrl: "https://github.com/example/demo/pull/12" },
        },
        history: [],
      },
    }),
  })
  assert.deepEqual(found.get("dispatch:o1:n1").pr, { number: 11, url: "https://github.com/example/demo/pull/11" })
  assert.deepEqual(found.get("dispatch:o1:n1").issue, { label: "Issue #42", url: "https://github.com/example/demo/issues/42" })
  assert.deepEqual(found.get("dispatch:o2:n1").pr, { number: 12, url: "https://github.com/example/demo/pull/12" })
  assert.deepEqual(found.get("dispatch:o2:n1").issue, { label: "Issue #99", url: "https://github.com/example/demo/issues/99" })

  // Missing or spoofed issue fields fall back to null without affecting other fields.
  const partial = await collect({
    readBoard: () => ({
      ok: true,
      board: {
        active: { "o1-n1": { state: "CODING", issueUrl: "https://github.com/other/repo/issues/99" } },
        history: [],
      },
    }),
  })
  assert.equal(partial.get(TASK).issue, null)
  assert.equal(partial.get(TASK).pr, null)
})
