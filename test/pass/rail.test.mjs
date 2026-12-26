import assert from "node:assert/strict"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { openPass } from "../../src/pass/index.js"
import {
  DEFAULT_RAIL_SETTINGS,
  MAX_RAIL_PAGE_SIZE,
  projectRail,
  validateRailSettings,
} from "../../src/rail/projection.js"
import { fixture, node, options, order, settle, slot, worker } from "./helpers.mjs"

const HOUR = 60 * 60 * 1000

async function completeOrder(run, id, { station = "demo", submitAt, finishAt, releaseAt = null, state = "done" }) {
  const source = `direct:${id}-n1`
  await run("submit", { now: submitAt, ...order(id, node("n1", [], station, source)) })
  const task = await run("reserve", { now: submitAt + 1, ...slot("n1", id, 100) })
  await run("lease", { now: submitAt + 2, ...worker, target: station, ttl: 100 })
  await run("settle", { now: submitAt + 3, ...settle(task.id, "sent", 1) })
  await run("finish", { now: finishAt, taskId: task.id, state, result: { ok: state === "done" } })
  if (releaseAt !== null) {
    await run("release", { now: releaseAt, orderId: id, nodeId: "n1" })
  }
  return task
}

test("rail settings defaults and strict bounds validation", async (t) => {
  const { pass } = await fixture(t)

  assert.deepEqual(validateRailSettings(), DEFAULT_RAIL_SETTINGS)
  assert.deepEqual(validateRailSettings(null), DEFAULT_RAIL_SETTINGS)
  assert.deepEqual(
    validateRailSettings({
      servedRetentionHours: 1,
      autoRefreshSeconds: 5,
      showAgent: false,
      showElapsedTime: false,
      highlightApprovals: false,
    }),
    {
      servedRetentionHours: 1,
      autoRefreshSeconds: 5,
      showAgent: false,
      showElapsedTime: false,
      highlightApprovals: false,
    },
  )
  assert.deepEqual(
    validateRailSettings({ servedRetentionHours: 8760, autoRefreshSeconds: 300 }),
    { ...DEFAULT_RAIL_SETTINGS, servedRetentionHours: 8760, autoRefreshSeconds: 300 },
  )

  for (const bad of [
    "nope",
    [],
    { servedRetentionHours: 0 },
    { servedRetentionHours: -1 },
    { servedRetentionHours: 8761 },
    { servedRetentionHours: 24.5 },
    { servedRetentionHours: "24" },
    { autoRefreshSeconds: 4 },
    { autoRefreshSeconds: 301 },
    { autoRefreshSeconds: 10.5 },
    { autoRefreshSeconds: "10" },
    { showAgent: 1 },
    { showElapsedTime: "true" },
    { highlightApprovals: null },
  ]) {
    assert.throws(() => validateRailSettings(bad))
  }

  await assert.rejects(() => projectRail({ pass: null, now: 1000 }))
  await assert.rejects(() => projectRail({ pass, now: -1 }))
  await assert.rejects(() => projectRail({ pass, now: 1.5 }))
  await assert.rejects(() => projectRail({ pass, now: 1000, query: 123 }))
  await assert.rejects(() => projectRail({ pass, now: 1000, offset: -1 }))
  await assert.rejects(() => projectRail({ pass, now: 1000, offset: 0.5 }))

  const empty = await projectRail({ pass, now: 1000 })
  assert.deepEqual(empty, {
    asOf: 1000,
    settings: { ...DEFAULT_RAIL_SETTINGS },
    counts: { orders: 0, cooking: 0, served: 0 },
    total: 0,
    cards: [],
    stations: [],
  })
})

test("lifecycle transitions, terminal holds, and truthful agent binding", async (t) => {
  const { pass, run } = await fixture(t)

  await run("submit", { now: 1000, ...order("ord-1", node("n1", [], "core", "direct:o1-n1")) })

  // Queued order with no station binding -> agent is null (never made up)
  let snap = await projectRail({ pass, now: 1005 })
  assert.deepEqual(snap.counts, { orders: 1, cooking: 0, served: 0 })
  assert.deepEqual(snap.cards[0], {
    id: "ord-1",
    column: "orders",
    stage: "queued",
    stations: ["core"],
    agent: null,
    createdAt: 1000,
    updatedAt: 1000,
    needsApproval: false,
    blocked: false,
    nodes: [{ id: "n1", station: "core", state: "waiting" }],
  })

  // Binding in "binding" (not ready) state must not fabricate an active agent
  await run("put", {
    now: 1010,
    space: "binding",
    key: "core",
    version: 0,
    data: { key: "core", status: "binding", agent: "chef-de-partie", root: "/srv/secret/core" },
  })
  snap = await projectRail({ pass, now: 1015 })
  assert.equal(snap.cards[0].agent, null)

  // Ready binding exposes only safe agent slug
  await run("put", {
    now: 1020,
    space: "binding",
    key: "core",
    version: 1,
    data: { key: "core", status: "ready", agent: "chef-de-partie", root: "/srv/secret/core" },
  })

  const task = await run("reserve", { now: 1100, ...slot("n1", "ord-1", 2) })
  snap = await projectRail({ pass, now: 1105 })
  // A held slot nobody has picked up is not work in progress
  assert.deepEqual(snap.counts, { orders: 1, cooking: 0, served: 0 })
  assert.equal(snap.cards[0].column, "orders")
  assert.equal(snap.cards[0].stage, "waiting for a cook")
  assert.equal(snap.cards[0].agent, null)
  assert.equal(snap.stations[0].status, "queued")
  assert.equal(snap.stations[0].activeCount, 1)
  assert.equal(snap.stations[0].active[0].status, "reserved")
  assert.equal(snap.stations[0].active[0].agent, null)
  for (const query of ["waiting for a cook", "orders"]) {
    const found = await projectRail({ pass, now: 1105, query })
    assert.deepEqual(found.counts, { orders: 1, cooking: 0, served: 0 })
    assert.equal(found.total, 1)
  }
  assert.equal(snap.cards[0].updatedAt, 1100)
  assert.deepEqual(snap.cards[0].nodes, [{ id: "n1", station: "core", state: "waiting for a cook" }])

  await run("lease", { now: 1200, ...worker, target: "core", ttl: 500 })
  snap = await projectRail({ pass, now: 1205 })
  assert.equal(snap.cards[0].column, "cooking")
  assert.equal(snap.cards[0].stage, "leased")
  assert.equal(snap.cards[0].agent, "chef-de-partie")
  assert.equal(snap.cards[0].updatedAt, 1200)
  assert.deepEqual(snap.cards[0].nodes, [{ id: "n1", station: "core", state: "leased" }])

  await run("settle", { now: 1300, ...settle(task.id, "sent", 1) })
  snap = await projectRail({ pass, now: 1305 })
  assert.equal(snap.cards[0].stage, "running")
  assert.equal(snap.cards[0].updatedAt, 1300)
  assert.deepEqual(snap.cards[0].nodes, [{ id: "n1", station: "core", state: "sent" }])

  // Finished done but STILL HELD -> must remain in cooking (never served until released)
  await run("finish", { now: 1400, taskId: task.id, state: "done", result: { verified: true } })
  snap = await projectRail({ pass, now: 1400 + 48 * HOUR })
  assert.deepEqual(snap.counts, { orders: 0, cooking: 1, served: 0 })
  assert.equal(snap.cards[0].column, "cooking")
  assert.equal(snap.cards[0].stage, "held")
  assert.equal(snap.cards[0].blocked, false)
  assert.equal(snap.cards[0].updatedAt, 1400)
  assert.equal(snap.cards[0].holdReason, "held")
  assert.deepEqual(snap.cards[0].nodes, [{ id: "n1", station: "core", state: "held", holdReason: "held" }])

  // Release -> now served with updatedAt at release timestamp
  await run("release", { now: 1500, orderId: "ord-1", nodeId: "n1" })
  snap = await projectRail({ pass, now: 1600 })
  assert.deepEqual(snap.counts, { orders: 0, cooking: 0, served: 1 })
  assert.equal(snap.cards[0].column, "served")
  assert.equal(snap.cards[0].stage, "report delivered")
  assert.equal(snap.cards[0].updatedAt, 1500)
  assert.equal(snap.cards[0].holdReason, undefined)
  assert.deepEqual(snap.cards[0].nodes, [{ id: "n1", station: "core", state: "done" }])
})

const MINUTE = HOUR / 60

async function sendNode(run, orderId, nodeId, station, now) {
  const task = await run("reserve", { now, ...slot(nodeId, orderId, 100) })
  await run("lease", { now, ...worker, target: station, ttl: 100 })
  await run("settle", { now, ...settle(task.id, "sent", 1) })
  return task
}

const cookReport = (taskId, reportedAt) => ({
  now: reportedAt,
  space: "delivery",
  key: taskId,
  version: 0,
  data: { taskId, outcome: "claimed", reportedAt },
})

test("running work with no news for exactly two hours is hinted as quiet, never failed", async (t) => {
  const { pass, run } = await fixture(t)
  await run("submit", { now: 1000, ...order("ord-q", node("n1", [], "core", "direct:q-n1")) })
  const task = await sendNode(run, "ord-q", "n1", "core", 1000)
  const before = await pass.read()

  let snap = await projectRail({ pass, now: 1000 + 2 * HOUR - 1 })
  assert.equal(snap.cards[0].stage, "running")
  assert.equal(snap.cards[0].nodes[0].state, "sent")

  snap = await projectRail({ pass, now: 1000 + 2 * HOUR })
  assert.equal(snap.cards[0].stage, "running, no news for 2h")
  assert.equal(snap.cards[0].nodes[0].state, "running, no news for 2h")
  assert.equal(snap.cards[0].column, "cooking")
  assert.equal(snap.cards[0].blocked, false)
  assert.equal(snap.stations[0].status, "cooking")
  assert.equal(snap.stations[0].active[0].status, "running")
  assert.deepEqual(await pass.read(), before)

  assert.equal((await projectRail({ pass, now: 1000 + 50 * HOUR })).cards[0].stage, "running, no news for 2d")

  // A cook's report is news even though it does not touch the order
  await run("put", cookReport(task.id, 1000 + HOUR))
  snap = await projectRail({ pass, now: 1000 + 3 * HOUR - 1 })
  assert.equal(snap.cards[0].stage, "running")
  assert.equal(snap.stations[0].active[0].updatedAt, 1000 + HOUR)
  snap = await projectRail({ pass, now: 1000 + 3 * HOUR })
  assert.equal(snap.cards[0].stage, "running, no news for 2h")
})

test("a running node without timestamps is never called quiet", async () => {
  const pass = {
    read: async () => ({
      orders: [{ id: "old", createdAt: 5, nodes: [{ id: "n1", station: "core", state: "reserved", held: true }] }],
      tasks: [{ id: "dispatch:old:n1", kind: "station", state: "sent", payload: { orderId: "old", nodeId: "n1" } }],
      records: [{ space: "delivery", key: "dispatch:old:n1", data: { reportedAt: "yesterday" } }],
    }),
  }
  const snap = await projectRail({ pass, now: 100 * HOUR })
  assert.equal(snap.cards[0].stage, "running")
  assert.equal(snap.stations[0].active[0].updatedAt, null)
})

test("one started node puts a multi-node order in Cooking; silence is judged per node", async (t) => {
  const { pass, run } = await fixture(t)
  await run("submit", {
    now: 1000,
    ...order("ord-m", node("n1", [], "core", "direct:m-n1"), node("n2", [], "web", "direct:m-n2")),
  })
  await run("reserve", { now: 1001, ...slot("n1", "ord-m", 5) })
  let snap = await projectRail({ pass, now: 1002 })
  assert.equal(snap.cards[0].column, "orders")
  assert.equal(snap.cards[0].stage, "waiting for a cook")

  await sendNode(run, "ord-m", "n2", "web", 1003)
  snap = await projectRail({ pass, now: 1004 })
  assert.equal(snap.cards[0].column, "cooking")
  assert.equal(snap.cards[0].stage, "running")

  await run("lease", { now: 1005, ...worker, target: "core", ttl: 100 })
  const n1 = "dispatch:ord-m:n1"
  await run("settle", { now: 1005, ...settle(n1, "sent", 1) })
  await run("put", cookReport(n1, 1005 + 2 * HOUR))
  snap = await projectRail({ pass, now: 1005 + 2 * HOUR + MINUTE })
  assert.equal(snap.cards[0].stage, "running")
  assert.deepEqual(snap.cards[0].nodes.map((n) => n.state), ["sent", "running, no news for 2h"])
})

test("an order that has started and now waits for a cook stays in Cooking without a chef", async (t) => {
  const { pass, run } = await fixture(t)
  await run("put", {
    space: "binding",
    key: "core",
    version: 0,
    data: { key: "core", status: "ready", agent: "chef-de-partie" },
  })
  await run("submit", {
    now: 1000,
    ...order("ord-half", node("n1", [], "core", "direct:h-n1"), node("n2", ["n1"], "core", "direct:h-n2")),
  })
  const first = await sendNode(run, "ord-half", "n1", "core", 1000)
  await run("finish", { now: 1010, taskId: first.id, state: "done", result: {} })
  await run("reserve", { now: 1020, ...slot("n2", "ord-half", 5) })
  const [card] = (await projectRail({ pass, now: 1030 })).cards
  assert.equal(card.column, "cooking")
  await run("release", { now: 1040, orderId: "ord-half", nodeId: "n1" })
  const [waiting] = (await projectRail({ pass, now: 1050 })).cards
  assert.equal(waiting.column, "cooking")
  assert.equal(waiting.stage, "waiting for a cook")
  assert.equal(waiting.agent, null)
})

test("failed and uncertain orders are blocked and never silently served", async (t) => {
  const { pass, run } = await fixture(t)

  // 1. Failed and released order
  await completeOrder(run, "ord-failed", {
    station: "core",
    submitAt: 1000,
    finishAt: 1100,
    releaseAt: 1200,
    state: "failed",
  })

  // 2. Partial DAG: n1 done+released, n2 failed+released
  await run("submit", {
    now: 2000,
    ...order(
      "ord-partial-fail",
      node("n1", [], "core", "direct:pf-n1"),
      node("n2", ["n1"], "web", "direct:pf-n2"),
    ),
  })
  const t1 = await run("reserve", { now: 2010, ...slot("n1", "ord-partial-fail", 5) })
  await run("lease", { now: 2020, ...worker, target: "core", ttl: 50 })
  await run("settle", { now: 2030, ...settle(t1.id, "done", 1) })
  await run("release", { now: 2040, orderId: "ord-partial-fail", nodeId: "n1" })
  const t2 = await run("reserve", { now: 2050, ...slot("n2", "ord-partial-fail", 5) })
  await run("lease", { now: 2060, ...worker, target: "web", ttl: 50 })
  await run("settle", { now: 2070, ...settle(t2.id, "failed", 1) })
  await run("release", { now: 2080, orderId: "ord-partial-fail", nodeId: "n2" })

  // 3. Uncertain task after lease expiry recovery
  await run("submit", { now: 3000, ...order("ord-uncertain", node("n1", [], "api", "direct:u-n1")) })
  await run("reserve", { now: 3010, ...slot("n1", "ord-uncertain", 5) })
  await run("lease", { now: 3020, ...worker, target: "api", ttl: 10 })
  await run("recover", { now: 3030 })

  // Even 100 hours later, none of these are served or hidden by served retention
  const snap = await projectRail({ pass, now: 3030 + 100 * HOUR })
  assert.deepEqual(snap.counts, { orders: 2, cooking: 1, served: 0 })
  assert.equal(snap.total, 3)

  const byId = new Map(snap.cards.map((c) => [c.id, c]))
  assert.equal(byId.get("ord-failed").column, "orders")
  assert.equal(byId.get("ord-failed").stage, "failed")
  assert.equal(byId.get("ord-failed").blocked, true)

  assert.equal(byId.get("ord-partial-fail").column, "orders")
  assert.equal(byId.get("ord-partial-fail").stage, "failed")
  assert.equal(byId.get("ord-partial-fail").blocked, true)
  assert.deepEqual(byId.get("ord-partial-fail").stations, ["core", "web"])

  assert.equal(byId.get("ord-uncertain").column, "cooking")
  assert.equal(byId.get("ord-uncertain").stage, "uncertain")
  assert.equal(byId.get("ord-uncertain").blocked, true)
  assert.equal(byId.get("ord-uncertain").updatedAt, 3030)
  assert.deepEqual(byId.get("ord-uncertain").nodes, [{ id: "n1", station: "api", state: "uncertain" }])
})

test("retention hides only reliable expired served orders on live board, keeps legacy and history", async (t) => {
  const config = options(t)
  const { pass, run } = await fixture(t, config)

  await completeOrder(run, "ord-old", {
    station: "core",
    submitAt: 1000,
    finishAt: 1500,
    releaseAt: 2000,
  })
  await completeOrder(run, "ord-recent", {
    station: "web",
    submitAt: 1000 + 23 * HOUR,
    finishAt: 1500 + 23 * HOUR,
    releaseAt: 2000 + 23 * HOUR,
  })

  // Inject a legacy served order directly into SQLite with no stored timestamps
  const db = new DatabaseSync(config.file)
  const legacyOrder = {
    id: "ord-legacy",
    nodes: [{ id: "n1", station: "legacy", source: "direct:legacy", after: [], brief: "legacy", state: "done", held: false }],
  }
  db.prepare("INSERT INTO orders VALUES (?, ?)").run(legacyOrder.id, JSON.stringify(legacyOrder))
  db.close()

  // Exact 24h boundary for ord-old -> still retained
  let snap = await projectRail({ pass, now: 2000 + 24 * HOUR })
  assert.deepEqual(snap.counts, { orders: 0, cooking: 0, served: 3 })

  // 1ms past 24h -> ord-old hidden on live board, ord-recent and ord-legacy remain
  snap = await projectRail({ pass, now: 2000 + 24 * HOUR + 1 })
  assert.deepEqual(snap.counts, { orders: 0, cooking: 0, served: 2 })
  assert.deepEqual(snap.cards.map((c) => c.id), ["ord-recent", "ord-legacy"])
  const legacyCard = snap.cards.find((c) => c.id === "ord-legacy")
  assert.equal(legacyCard.createdAt, null)
  assert.equal(legacyCard.updatedAt, null)

  // Custom 1h retention hides ord-recent too once >1h past its release, but NEVER hides legacy null-timestamp
  snap = await projectRail({
    pass,
    now: 2000 + 24 * HOUR + 1,
    settings: { servedRetentionHours: 1 },
  })
  assert.deepEqual(snap.cards.map((c) => c.id), ["ord-legacy"])

  // History '*' includes expired orders
  const allHistory = await projectRail({ pass, now: 2000 + 24 * HOUR + 1, query: "*" })
  assert.deepEqual(allHistory.counts, { orders: 0, cooking: 0, served: 3 })
  assert.deepEqual(allHistory.cards.map((c) => c.id), ["ord-recent", "ord-old", "ord-legacy"])

  // Non-empty search query searches history (including expired served orders)
  const searchOld = await projectRail({ pass, now: 2000 + 24 * HOUR + 1, query: "ORD-OLD" })
  assert.equal(searchOld.total, 1)
  assert.equal(searchOld.cards[0].id, "ord-old")

  const searchStation = await projectRail({ pass, now: 2000 + 24 * HOUR + 1, query: "core" })
  assert.equal(searchStation.total, 1)
  assert.equal(searchStation.cards[0].id, "ord-old")
})

test("pending proposals needing approval are included safely with no duplicate orders", async (t) => {
  const { pass, run } = await fixture(t)

  const makeDecision = (key, { orderId, status = "pending", createdAt = 1000, expiresAt = 5000, actor = "head-chef", action = "dispatch_order" }) => ({
    space: "decision",
    key,
    version: 0,
    data: {
      status,
      digest: "deadbeef1234",
      summary: "SECRET SUMMARY DO NOT LEAK",
      sessionID: "ses-secret-123",
      formId: null,
      consumedAt: status === "consumed" ? 2000 : null,
      proposal: {
        proposalId: key,
        profile: "home",
        actor,
        action,
        targets: ["core"],
        payload: {
          order: {
            id: orderId,
            nodes: [{ id: "n1", station: "core", source: "github:org/repo#99", after: [], brief: "PRIVATE BRIEF" }],
          },
        },
        createdAt,
        expiresAt,
      },
    },
  })

  // Active pending proposal for ord-prop
  await run("put", makeDecision("prop-1", { orderId: "ord-prop", createdAt: 1000, expiresAt: 5000 }))
  // Duplicate pending proposal for same ord-prop (newer) -> must deduplicate to 1 card
  await run("put", makeDecision("prop-2", { orderId: "ord-prop", createdAt: 1200, expiresAt: 5000 }))
  // Expired pending proposal -> excluded
  await run("put", makeDecision("prop-expired", { orderId: "ord-expired", createdAt: 1000, expiresAt: 2000 }))
  // Consumed proposal -> excluded
  await run("put", makeDecision("prop-consumed", { orderId: "ord-consumed", status: "consumed", createdAt: 1000, expiresAt: 5000 }))
  // Non-order schedule proposal & slack escalation & unsafe order id -> safely ignored
  await run("put", makeDecision("prop-sched", { orderId: "ord-sched", action: "schedule_pause", createdAt: 1000, expiresAt: 5000 }))
  await run("put", makeDecision("prop-unsafe", { orderId: "../etc/passwd", createdAt: 1000, expiresAt: 5000 }))
  await run("put", {
    space: "decision",
    key: "slack:opaque-123",
    version: 0,
    data: { status: "pending", kind: "slack_escalation", eventId: "opaque-123", reason: "dm_denied", createdAt: 1000 },
  })

  // Proposal for an order that is ALREADY submitted -> must NOT duplicate, marks needsApproval=true while pending
  await run("submit", { now: 1500, ...order("ord-submitted", node("n1", [], "web", "direct:sub-n1")) })
  await run("put", makeDecision("prop-dup-sub", { orderId: "ord-submitted", createdAt: 1400, expiresAt: 5000 }))

  const snap = await projectRail({ pass, now: 2000 })
  assert.deepEqual(snap.counts, { orders: 2, cooking: 0, served: 0 })
  assert.equal(snap.total, 2)

  const byId = new Map(snap.cards.map((c) => [c.id, c]))
  assert.deepEqual(byId.get("ord-prop"), {
    id: "ord-prop",
    column: "orders",
    stage: "awaiting-approval",
    stations: ["core"],
    agent: "head-chef",
    createdAt: 1200,
    updatedAt: 1200,
    needsApproval: true,
    blocked: false,
    nodes: [{ id: "n1", station: "core", state: "waiting" }],
  })
  assert.equal(byId.get("ord-submitted").needsApproval, true)
  assert.equal(byId.get("ord-submitted").stage, "awaiting-approval")

  // Once now reaches expiresAt (5000), pending proposals expire -> ord-prop gone, ord-submitted needsApproval=false
  const afterExpiry = await projectRail({ pass, now: 5000 })
  assert.deepEqual(afterExpiry.counts, { orders: 1, cooking: 0, served: 0 })
  assert.equal(afterExpiry.cards[0].id, "ord-submitted")
  assert.equal(afterExpiry.cards[0].needsApproval, false)
  assert.equal(afterExpiry.cards[0].stage, "queued")
})

test("pending proposals without reliable future expiresAt are rejected and never revert served orders", async (t) => {
  const { pass, run } = await fixture(t)

  // Complete and release an existing served order
  await completeOrder(run, "ord-served-keep", {
    station: "core",
    submitAt: 1000,
    finishAt: 1500,
    releaseAt: 2000,
  })

  // Unsubmitted pending proposals with missing, null, or invalid expiresAt -> must be excluded
  const badExpiries = [
    { key: "prop-missing-exp", orderId: "ord-missing-exp", includeExpiresAt: false },
    { key: "prop-null-exp", orderId: "ord-null-exp", expiresAt: null },
    { key: "prop-str-exp", orderId: "ord-str-exp", expiresAt: "9999999" },
    { key: "prop-neg-exp", orderId: "ord-neg-exp", expiresAt: -10 },
    { key: "prop-eq-now", orderId: "ord-eq-now", expiresAt: 3000 },
  ]
  for (const item of badExpiries) {
    const proposal = {
      proposalId: item.key,
      profile: "home",
      actor: "head-chef",
      action: "dispatch_order",
      targets: ["core"],
      payload: {
        order: {
          id: item.orderId,
          nodes: [{ id: "n1", station: "core", source: `direct:${item.orderId}`, after: [], brief: "test" }],
        },
      },
      createdAt: 1000,
    }
    if (item.includeExpiresAt !== false) proposal.expiresAt = item.expiresAt
    await run("put", {
      space: "decision",
      key: item.key,
      version: 0,
      data: { status: "pending", digest: "abc", proposal },
    })
  }

  // Pending decisions referencing the existing served order with missing/null expiresAt -> must NOT revert it to cooking
  await run("put", {
    space: "decision",
    key: "prop-served-missing-exp",
    version: 0,
    data: {
      status: "pending",
      digest: "def",
      proposal: {
        proposalId: "prop-served-missing-exp",
        profile: "home",
        actor: "head-chef",
        action: "dispatch_order",
        targets: ["core"],
        payload: {
          order: {
            id: "ord-served-keep",
            nodes: [{ id: "n1", station: "core", source: "direct:ord-served-keep-n1", after: [], brief: "test" }],
          },
        },
        createdAt: 1000,
      },
    },
  })
  await run("put", {
    space: "decision",
    key: "prop-served-null-exp",
    version: 0,
    data: {
      status: "pending",
      digest: "ghi",
      proposal: {
        proposalId: "prop-served-null-exp",
        profile: "home",
        actor: "head-chef",
        action: "waiver",
        payload: { orderId: "ord-served-keep" },
        createdAt: 1000,
        expiresAt: null,
      },
    },
  })

  const snap = await projectRail({ pass, now: 3000 })
  assert.deepEqual(snap.counts, { orders: 0, cooking: 0, served: 1 })
  assert.equal(snap.total, 1)
  assert.equal(snap.cards[0].id, "ord-served-keep")
  assert.equal(snap.cards[0].column, "served")
  assert.equal(snap.cards[0].stage, "report delivered")
  assert.equal(snap.cards[0].needsApproval, false)
})

test("redaction: no raw briefs, paths, provider identifiers, or secrets leak in snapshot or search", async (t) => {
  const { pass, run } = await fixture(t)

  const secretBrief = "TOP_SECRET_API_KEY_sk_live_987654321"
  const providerSource = "jira:jira.example.invalid:SEC-404"
  const secretPath = "/srv/private/secret-repo"

  await run("put", {
    now: 1000,
    space: "binding",
    key: "core",
    version: 0,
    data: { key: "core", status: "ready", agent: "chef-de-partie", root: secretPath, sessionID: "ses-999" },
  })
  await run("submit", {
    now: 1000,
    order: {
      id: "ord-safe",
      nodes: [{ id: "n1", station: "core", source: providerSource, after: [], brief: secretBrief }],
    },
  })

  const before = await pass.read()
  const snap = await projectRail({ pass, now: 2000, query: "*" })
  const after = await pass.read()

  // Strictly read-only
  assert.deepEqual(after, before)

  const serialized = JSON.stringify(snap)
  for (const forbidden of [secretBrief, providerSource, secretPath, "jira", "example.invalid", "SEC-404", "ses-999"]) {
    assert.equal(serialized.includes(forbidden), false, `Snapshot leaked: ${forbidden}`)
  }

  // Search must not act as an oracle for redacted fields
  for (const probe of ["TOP_SECRET", "SEC-404", "example.invalid", "secret-repo", "ses-999"]) {
    const res = await projectRail({ pass, now: 2000, query: probe })
    assert.equal(res.total, 0, `Search leaked redacted field for probe: ${probe}`)
    assert.deepEqual(res.cards, [])
  }
})

test("max 60 cards per page, balanced live board first page, deterministic paging", async (t) => {
  const { pass, run } = await fixture(t)
  const base = 1_700_000_000_000

  // Create 25 queued orders, 25 cooking orders, 35 served orders (total 85)
  for (let i = 1; i <= 25; i++) {
    const id = `ord-q-${String(i).padStart(2, "0")}`
    await run("submit", { now: base + i, ...order(id, node("n1", [], "core", `direct:${id}`)) })
  }
  for (let i = 1; i <= 25; i++) {
    const id = `ord-c-${String(i).padStart(2, "0")}`
    await run("submit", { now: base + 100 + i, ...order(id, node("n1", [], "web", `direct:${id}`)) })
    await sendNode(run, id, "n1", "web", base + 200 + i)
  }
  for (let i = 1; i <= 35; i++) {
    const id = `ord-s-${String(i).padStart(2, "0")}`
    await completeOrder(run, id, {
      station: "api",
      submitAt: base + 300 + i,
      finishAt: base + 400 + i,
      releaseAt: base + 500 + i,
    })
  }

  const now = base + 1000
  const page1 = await projectRail({ pass, now, offset: 0 })
  const page1Again = await projectRail({ pass, now, offset: 0 })
  assert.deepEqual(page1, page1Again)

  assert.deepEqual(page1.counts, { orders: 25, cooking: 25, served: 35 })
  assert.equal(page1.total, 85)
  assert.equal(page1.cards.length, MAX_RAIL_PAGE_SIZE)

  // Live board first page must be balanced across the 3 columns: 20 / 20 / 20
  const p1Counts = { orders: 0, cooking: 0, served: 0 }
  for (const card of page1.cards) p1Counts[card.column] += 1
  assert.deepEqual(p1Counts, { orders: 20, cooking: 20, served: 20 })

  // Page 2 returns remaining 25 cards with zero duplicates
  const page2 = await projectRail({ pass, now, offset: 60 })
  assert.equal(page2.total, 85)
  assert.equal(page2.cards.length, 25)

  const seenIds = new Set([...page1.cards, ...page2.cards].map((c) => c.id))
  assert.equal(seenIds.size, 85)

  // Past end returns empty page
  const page3 = await projectRail({ pass, now, offset: 120 })
  assert.equal(page3.total, 85)
  assert.deepEqual(page3.cards, [])

  // History paging also caps at 60 and visits all 85 deterministically
  const h1 = await projectRail({ pass, now, query: "*", offset: 0 })
  const h2 = await projectRail({ pass, now, query: "*", offset: 60 })
  assert.equal(h1.cards.length, 60)
  assert.equal(h2.cards.length, 25)
  assert.equal(new Set([...h1.cards, ...h2.cards].map((c) => c.id)).size, 85)
})

test("balanced live board redistributes unused quota when one column is small", async (t) => {
  const { pass, run } = await fixture(t)
  const base = 1_700_000_000_000

  // 3 orders, 40 cooking, 40 served -> total 83; first page should be 3 orders, 29 cooking, 28 served
  for (let i = 1; i <= 3; i++) {
    const id = `small-o-${i}`
    await run("submit", { now: base + i, ...order(id, node("n1", [], "core", `direct:${id}`)) })
  }
  for (let i = 1; i <= 40; i++) {
    const id = `big-c-${String(i).padStart(2, "0")}`
    await run("submit", { now: base + 100 + i, ...order(id, node("n1", [], "web", `direct:${id}`)) })
    await sendNode(run, id, "n1", "web", base + 200 + i)
  }
  for (let i = 1; i <= 40; i++) {
    const id = `big-s-${String(i).padStart(2, "0")}`
    await completeOrder(run, id, {
      station: "api",
      submitAt: base + 300 + i,
      finishAt: base + 400 + i,
      releaseAt: base + 500 + i,
    })
  }

  const page1 = await projectRail({ pass, now: base + 1000, offset: 0 })
  assert.equal(page1.cards.length, 60)
  const colCounts = { orders: 0, cooking: 0, served: 0 }
  for (const c of page1.cards) colCounts[c.column] += 1
  assert.deepEqual(colCounts, { orders: 3, cooking: 29, served: 28 })
})

test("stations projection includes ALL registered stations (idle + active), truthful roles, capacities, and stays live during search", async (t) => {
  const { pass, run } = await fixture(t)
  const base = 1_700_000_000_000

  // Ready binding on core (approved public role); in-progress binding on web (must remain null); none on idle/blocked
  await run("put", {
    now: base,
    space: "binding",
    key: "core",
    version: 0,
    data: { key: "core", status: "ready", agent: "chef-de-partie", root: "/private/home/core", sessionID: "ses-secret-1" },
  })
  await run("put", {
    now: base + 1,
    space: "binding",
    key: "web",
    version: 0,
    data: { key: "web", status: "binding", agent: "chef-de-partie", root: "/private/home/web", sessionID: "ses-secret-2" },
  })

  // 1. core: running assignment + 1 queued waiting node
  await run("submit", { now: base + 10, ...order("ord-run", node("n1", [], "core", "direct:run-n1")) })
  const runTask = await run("reserve", { now: base + 11, ...slot("n1", "ord-run", 2) })
  await run("lease", { now: base + 12, ...worker, target: "core", ttl: 500 })
  await run("settle", { now: base + 13, ...settle(runTask.id, "sent", 1) })
  await run("submit", { now: base + 14, ...order("ord-wait-core", node("n1", [], "core", "direct:wait-core")) })

  // 2. web: queued only (waiting + pending proposal)
  await run("put", {
    now: base + 15,
    space: "decision",
    key: "prop-web",
    version: 0,
    data: {
      status: "pending",
      digest: "d1",
      proposal: {
        proposalId: "prop-web",
        profile: "home",
        actor: "head-chef",
        action: "dispatch_order",
        targets: ["web"],
        payload: {
          order: {
            id: "ord-prop-web",
            nodes: [{ id: "n1", station: "web", source: "direct:prop-web", after: [], brief: "SECRET_BRIEF" }],
          },
        },
        createdAt: base + 15,
        expiresAt: base + 50_000,
      },
    },
  })

  // 3. held-st: done but held (awaiting worktree cleanup)
  await completeOrder(run, "ord-held", {
    station: "held-st",
    submitAt: base + 20,
    finishAt: base + 25,
    releaseAt: null,
    state: "done",
  })

  // 4. blocked-st: uncertain dispatch occupying slot
  await run("submit", { now: base + 30, ...order("ord-unc", node("n1", [], "blocked-st", "direct:unc-n1")) })
  const uncTask = await run("reserve", { now: base + 31, ...slot("n1", "ord-unc", 1) })
  await run("lease", { now: base + 32, ...worker, target: "blocked-st", ttl: 500 })
  await run("settle", { now: base + 33, ...settle(uncTask.id, "uncertain", 1) })

  const registeredStations = [
    { id: "core", capacity: 3 },
    { id: "web", capacity: 2 },
    { id: "held-st", capacity: 1 },
    { id: "blocked-st", capacity: 1 },
    { id: "idle-known", capacity: 4 },
    { id: "idle-unknown", capacity: null },
  ]

  // Even when searching for a non-matching query, stations inventory remains live and complete
  const snap = await projectRail({
    pass,
    now: base + 100,
    query: "no-card-matches-this",
    stations: registeredStations,
  })

  assert.equal(snap.cards.length, 0)
  assert.equal(snap.stations.length, 6)

  // Deterministic ordering: blocked -> cooking -> held -> queued -> idle (lex within status)
  assert.deepEqual(
    snap.stations.map((s) => [s.id, s.status]),
    [
      ["blocked-st", "blocked"],
      ["core", "cooking"],
      ["held-st", "held"],
      ["web", "queued"],
      ["idle-known", "idle"],
      ["idle-unknown", "idle"],
    ],
  )

  const byId = Object.fromEntries(snap.stations.map((s) => [s.id, s]))

  assert.equal(byId.core.agent, "chef-de-partie")
  assert.equal(byId.core.capacity, 3)
  assert.equal(byId.core.activeCount, 1)
  assert.equal(byId.core.queuedCount, 1)
  assert.deepEqual(byId.core.active, [
    {
      orderId: "ord-run",
      nodeId: "n1",
      status: "running",
      agent: "chef-de-partie",
      updatedAt: base + 13,
      needsApproval: false,
      blocked: false,
    },
  ])

  assert.equal(byId.web.agent, null, "in-progress binding must not fabricate active agent")
  assert.equal(byId.web.capacity, 2)
  assert.equal(byId.web.activeCount, 0)
  assert.equal(byId.web.queuedCount, 1)
  assert.equal(byId.web.needsApproval, true)

  assert.equal(byId["held-st"].status, "held")
  assert.equal(byId["held-st"].activeCount, 1)
  assert.equal(byId["held-st"].active[0].status, "held")
  assert.equal(byId["held-st"].active[0].agent, null)

  assert.equal(byId["blocked-st"].status, "blocked")
  assert.equal(byId["blocked-st"].blocked, true)
  assert.equal(byId["blocked-st"].active[0].status, "uncertain")
  assert.equal(byId["blocked-st"].active[0].blocked, true)

  assert.equal(byId["idle-known"].capacity, 4)
  assert.equal(byId["idle-known"].activeCount, 0)
  assert.equal(byId["idle-known"].queuedCount, 0)
  assert.equal(byId["idle-known"].agent, null)
  assert.deepEqual(byId["idle-known"].active, [])

  assert.equal(byId["idle-unknown"].capacity, null)
  assert.equal(byId["idle-unknown"].status, "idle")

  // Redaction check across stations payload
  const serialized = JSON.stringify(snap.stations)
  for (const forbidden of ["/private/home", "ses-secret", "SECRET_BRIEF", "direct:"]) {
    assert.equal(serialized.includes(forbidden), false, `Stations leaked: ${forbidden}`)
  }

  // Invalid registered station inputs fail closed
  await assert.rejects(() => projectRail({ pass, now: base + 100, stations: "bad" }))
  await assert.rejects(() => projectRail({ pass, now: base + 100, stations: [{ id: "../escape", capacity: 1 }] }))
  await assert.rejects(() => projectRail({ pass, now: base + 100, stations: [{ id: "ok", capacity: 0 }] }))
  await assert.rejects(() => projectRail({ pass, now: base + 100, stations: [{ id: "ok", capacity: 65 }] }))
})

test("regression: showAgent=false suppresses binding identity in actual output (even idle) and only approved public roles are emitted", async (t) => {
  const { pass, run } = await fixture(t)
  const base = 1_700_000_000_000

  // Approved public role on active station and on idle station
  await run("put", {
    now: base,
    space: "binding",
    key: "core",
    version: 0,
    data: { key: "core", status: "ready", agent: "chef-de-partie", root: "/private/core", sessionID: "ses-1" },
  })
  await run("put", {
    now: base + 1,
    space: "binding",
    key: "idle-bound",
    version: 0,
    data: { key: "idle-bound", status: "ready", agent: "chef-de-partie", root: "/private/idle", sessionID: "ses-2" },
  })
  // Non-public/private role string must NEVER be emitted even when showAgent=true
  await run("put", {
    now: base + 2,
    space: "binding",
    key: "custom-st",
    version: 0,
    data: { key: "custom-st", status: "ready", agent: "private-user-alice", root: "/private/custom", sessionID: "ses-3" },
  })

  await run("submit", { now: base + 10, ...order("ord-active", node("n1", [], "core", "direct:ord-active")) })
  await sendNode(run, "ord-active", "n1", "core", base + 11)
  await run("submit", { now: base + 12, ...order("ord-custom", node("n1", [], "custom-st", "direct:ord-custom")) })
  await sendNode(run, "ord-custom", "n1", "custom-st", base + 13)

  await run("put", {
    now: base + 14,
    space: "decision",
    key: "prop-head",
    version: 0,
    data: {
      status: "pending",
      digest: "d-head",
      proposal: {
        proposalId: "prop-head",
        profile: "home",
        actor: "head-chef",
        action: "dispatch_order",
        targets: ["core"],
        payload: {
          order: {
            id: "ord-prop-head",
            nodes: [{ id: "n1", station: "core", source: "direct:prop-head", after: [], brief: "secret" }],
          },
        },
        createdAt: base + 14,
        expiresAt: base + 60_000,
      },
    },
  })

  const registry = [
    { id: "core", capacity: 2 },
    { id: "idle-bound", capacity: 1 },
    { id: "custom-st", capacity: 2 },
  ]

  // With showAgent=true: approved public roles appear; non-public role is suppressed to null
  const shown = await projectRail({ pass, now: base + 100, settings: { showAgent: true }, stations: registry })
  const shownById = Object.fromEntries(shown.stations.map((s) => [s.id, s]))
  assert.equal(shownById.core.agent, "chef-de-partie")
  assert.equal(shownById.core.active[0].agent, "chef-de-partie")
  assert.equal(shownById["idle-bound"].agent, "chef-de-partie")
  assert.equal(shownById["custom-st"].agent, null, "non-public role must be suppressed")
  assert.equal(shownById["custom-st"].active[0].agent, null)
  assert.equal(JSON.stringify(shown).includes("private-user-alice"), false)

  // With showAgent=false: ALL binding-derived and proposal actor identities are suppressed in actual output
  const hidden = await projectRail({ pass, now: base + 100, settings: { showAgent: false }, stations: registry })
  for (const card of hidden.cards) {
    assert.equal(card.agent, null, `card ${card.id} leaked agent when showAgent=false`)
  }
  for (const st of hidden.stations) {
    assert.equal(st.agent, null, `station ${st.id} leaked agent when showAgent=false`)
    for (const active of st.active) {
      assert.equal(active.agent, null, `assignment ${active.orderId} leaked agent when showAgent=false`)
    }
  }
  const hiddenJson = JSON.stringify(hidden)
  for (const role of ["chef-de-partie", "head-chef", "private-user-alice"]) {
    assert.equal(hiddenJson.includes(role), false, `showAgent=false leaked ${role}`)
  }

  // Search must not act as an oracle for suppressed agent identities when showAgent=false
  const oracle = await projectRail({
    pass,
    now: base + 100,
    query: "chef-de-partie",
    settings: { showAgent: false },
    stations: registry,
  })
  assert.equal(oracle.total, 0)
  assert.deepEqual(oracle.cards, [])
})

test("regression: retired/unregistered stations are excluded when registry is provided, and >256 registered stations never break Board", async (t) => {
  const { pass, run } = await fixture(t)
  const base = 1_700_000_000_000

  // Order + proposal targeting retired/unregistered station
  await run("submit", { now: base + 1, ...order("ord-retired", node("n1", [], "retired-st", "direct:ord-retired")) })
  await run("reserve", { now: base + 2, ...slot("n1", "ord-retired", 1) })
  await run("put", {
    now: base + 3,
    space: "decision",
    key: "prop-retired",
    version: 0,
    data: {
      status: "pending",
      digest: "d-ret",
      proposal: {
        proposalId: "prop-retired",
        profile: "home",
        actor: "head-chef",
        action: "dispatch_order",
        targets: ["retired-st"],
        payload: {
          order: {
            id: "ord-prop-retired",
            nodes: [{ id: "n1", station: "retired-st", source: "direct:prop-retired", after: [], brief: "test" }],
          },
        },
        createdAt: base + 3,
        expiresAt: base + 60_000,
      },
    },
  })

  // Active order on a registered station with late alphabetical ID (z-active)
  await run("submit", { now: base + 4, ...order("ord-live", node("n1", [], "z-active", "direct:ord-live")) })
  await run("reserve", { now: base + 5, ...slot("n1", "ord-live", 2) })

  // 270 registered stations (> 256) including z-active
  const manyStations = []
  for (let i = 0; i < 269; i += 1) {
    manyStations.push({ id: `idle-${String(i).padStart(3, "0")}`, capacity: 1 })
  }
  manyStations.push({ id: "z-active", capacity: 2 })

  const snap = await projectRail({ pass, now: base + 100, stations: manyStations })

  // Board cards still work and include orders normally
  assert.equal(snap.total, 3)
  assert.equal(snap.cards.length, 3)

  // Stations bounded cleanly to 256 without throwing, active station prioritized first, retired station excluded
  assert.equal(snap.stations.length, 256)
  assert.equal(snap.stations[0].id, "z-active")
  assert.equal(snap.stations[0].status, "queued")
  assert.equal(snap.stations.some((s) => s.id === "retired-st"), false, "retired station must be excluded")
})
