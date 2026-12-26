import assert from "node:assert/strict"
import test from "node:test"
import {
  assignOrderBadges,
  classifyNodeLane,
  flattenCardsToTaskItems,
} from "../../src/rail/grouping.js"
import {
  assignOrderBadges as guiAssignOrderBadges,
  classifyNodeLane as guiClassifyNodeLane,
  flattenCardsToTaskItems as guiFlattenCardsToTaskItems,
  normalizeSnapshot as desktop,
  formatHoldReason as desktopHold,
} from "../../src/gui/contract.ts"
import { normalizeSnapshot as terminal, formatHoldReason as terminalHold } from "../../src/tui/model.js"
import { projectProgress } from "../../src/rail/progress.js"
import { matchesQuery, projectRail } from "../../src/rail/projection.js"

const AS_OF = 1_700_000_000_000

test("exact escoffier-automation-rollout repro yields Orders 3, Cooking 0, Served 1, 0 active, 1/4 done", async () => {
  const order = {
    id: "escoffier-automation-rollout",
    createdAt: AS_OF - 10_000,
    updatedAt: AS_OF - 1_000,
    nodes: [
      { id: "notify", station: "escoffier", state: "done", held: false, source: "build:1" },
      { id: "scheduler", station: "escoffier", state: "reserved", held: true, source: "build:2" },
      { id: "rail", station: "escoffier", state: "waiting", after: ["scheduler"], source: "build:3" },
      { id: "preflight", station: "escoffier", state: "waiting", after: ["rail", "notify"], source: "build:4" },
    ],
  }
  const snap = {
    orders: [order],
    tasks: [
      {
        id: "dispatch:escoffier-automation-rollout:notify",
        kind: "station",
        state: "sent",
        payload: { orderId: "escoffier-automation-rollout", nodeId: "notify" },
        due: AS_OF - 9_000,
        result: { sentAt: AS_OF - 9_000 },
      },
      {
        id: "dispatch:escoffier-automation-rollout:scheduler",
        kind: "station",
        state: "sent",
        payload: { orderId: "escoffier-automation-rollout", nodeId: "scheduler" },
        due: AS_OF - 8_000,
        result: { sentAt: AS_OF - 8_000 },
      },
    ],
    records: [],
    proposals: [],
  }
  const evidence = new Map([
    [
      "dispatch:escoffier-automation-rollout:notify",
      {
        board: null,
        pr: { number: 6, url: "https://github.com/patrick-leb/escoffier/pull/6" },
        prState: { state: "merged", checkedAt: AS_OF, source: "forge", stale: false },
        activity: null,
      },
    ],
    [
      "dispatch:escoffier-automation-rollout:scheduler",
      {
        board: { state: "ESCALATED", title: "Scheduler blocked" },
        pr: { number: 7, url: "https://github.com/patrick-leb/escoffier/pull/7" },
        prState: { state: "merged", checkedAt: AS_OF, source: "forge", stale: false },
        activity: { state: "idle", count: 0, lastAt: AS_OF - 500, agents: [] },
      },
    ],
  ])

  const projected = await projectRail({
    pass: { read: async () => snap },
    query: "",
    offset: 0,
    now: AS_OF,
    evidence,
  })
  assert.equal(projected.cards.length, 1)
  const card = projected.cards[0]

  // Raw `after` is never exposed on projected nodes.
  for (const n of card.nodes) {
    assert.equal(Object.hasOwn(n, "after"), false)
  }

  // PR #6 and #7 merged -> honest final step label, never stale "Ready for you to merge".
  const notifyNode = card.nodes.find((n) => n.id === "notify")
  const schedulerNode = card.nodes.find((n) => n.id === "scheduler")
  assert.equal(notifyNode.progress.steps.at(-1).text, "Merged")
  assert.equal(schedulerNode.progress.steps.at(-1).text, "Merged")
  assert.ok(!notifyNode.progress.steps.some((s) => s.text === "Ready for you to merge"))
  assert.ok(!schedulerNode.progress.steps.some((s) => s.text === "Ready for you to merge"))

  const flat = flattenCardsToTaskItems(projected.cards)
  assert.equal(flat.counts.orders, 3)
  assert.equal(flat.counts.cooking, 0)
  assert.equal(flat.counts.served, 1)
  assert.equal(flat.counts.verifiedActiveAgents, 0)
  assert.equal(flat.orderSummaries.get("escoffier-automation-rollout").progressLabel, "1/4 done · 1 blocked")

  const byId = new Map(flat.items.map((it) => [it.nodeId, it]))
  assert.equal(byId.get("notify").lane, "served")
  assert.equal(byId.get("notify").stage, "merged")
  assert.equal(byId.get("scheduler").lane, "orders")
  assert.equal(byId.get("scheduler").phase, "blocked")
  assert.equal(byId.get("scheduler").stage, "escalated")
  assert.equal(byId.get("rail").lane, "orders")
  assert.deepEqual(byId.get("rail").waitingOn, ["scheduler"])
  assert.equal(byId.get("preflight").lane, "orders")
  assert.deepEqual(byId.get("preflight").dependsOn, ["rail", "notify"])
  assert.deepEqual(byId.get("preflight").waitingOn, ["rail"])

  // Search matches phase, nodeStage, progress.title, and PR numbers (#6 / pr #6).
  assert.equal(matchesQuery(card, "escalated"), true)
  assert.equal(matchesQuery(card, "blocked"), true)
  assert.equal(matchesQuery(card, "scheduler blocked"), true)
  assert.equal(matchesQuery(card, "#6"), true)
  assert.equal(matchesQuery(card, "pr #7"), true)
  assert.equal(matchesQuery(card, "#99"), false)
})

test("classifyNodeLane distinguishes mixed cooking phases from unverified awaiting-pickup", () => {
  assert.equal(classifyNodeLane({ nodeState: "sent", outcome: "landed-reconciliation", prState: { state: "merged" } }).phase, "blocked")
  assert.equal(
    classifyNodeLane({ nodeState: "sent", activity: { state: "unknown", count: 0 } }).lane,
    "orders",
  )
  assert.equal(
    classifyNodeLane({ nodeState: "sent", activity: { state: "unknown", count: 0 } }).phase,
    "awaiting-pickup",
  )
  assert.equal(
    classifyNodeLane({ nodeState: "sent", activity: { state: "active", count: 0 } }).phase,
    "awaiting-pickup",
  )
  assert.equal(
    classifyNodeLane({ nodeState: "sent", activity: { state: "active", count: 2 } }).phase,
    "coding",
  )
  assert.equal(classifyNodeLane({ nodeState: "sent", boardState: "CI_RUNNING" }).phase, "ci-wait")
  assert.equal(classifyNodeLane({ nodeState: "sent", boardState: "WAITING_REVIEW" }).phase, "review-wait")
  assert.equal(classifyNodeLane({ nodeState: "sent", boardState: "MERGE_CHECK" }).phase, "merge-wait")
  assert.equal(
    classifyNodeLane({ nodeState: "sent", prState: { state: "merged" } }).phase,
    "merge-wait",
  )
  assert.equal(
    classifyNodeLane({ nodeState: "sent", prState: { state: "closed" } }).phase,
    "blocked",
  )
  assert.equal(
    classifyNodeLane({ nodeState: "failed", dismissed: true }).lane,
    "served",
  )
  assert.equal(
    classifyNodeLane({ nodeState: "failed", dismissed: true }).phase,
    "dismissed",
  )
})

test("assignOrderBadges guarantees unique deterministic badges for long colliding order IDs", () => {
  const ids = [
    "acme-platform-payments-checkout-service-rollout",
    "acme-platform-billing-checkout-service-rollout",
    "very-long-single-token-without-separators-alpha",
    "very-long-single-token-without-separators-beta",
    "x-service-v1-migration",
    "y-service-v1-migration",
    "z-service-v1-migration",
    "order-1",
    "order-2",
  ]
  const map1 = assignOrderBadges(ids)
  const map2 = assignOrderBadges([...ids].reverse())
  const guiMap = guiAssignOrderBadges(ids)

  const labels = [...map1.values()].map((b) => b.label)
  assert.equal(new Set(labels).size, ids.length, "All badge labels must be unique")
  for (const id of ids) {
    assert.deepEqual(map1.get(id), map2.get(id), `Order-independent badge for ${id}`)
    assert.deepEqual(map1.get(id), guiMap.get(id), `GUI mirror parity for ${id}`)
    assert.ok(map1.get(id).label.length <= 16)
    assert.ok(map1.get(id).symbol.length > 0)
  }
})

test("GUI contract grouping mirror matches src/rail/grouping.js exactly", () => {
  const cases = [
    // prState variants
    { nodeState: "done", prState: { state: "merged", checkedAt: 1, source: "forge", stale: false } },
    { nodeState: "done", prState: { state: "closed", checkedAt: 1, source: "forge", stale: false } },
    { nodeState: "done", prState: { state: "open", checkedAt: 1, source: "forge", stale: false } },
    { nodeState: "done", prState: { state: "unknown", checkedAt: null, source: "unavailable", stale: false } },
    { nodeState: "sent", prState: { state: "merged", checkedAt: 1, source: "forge", stale: false } },
    { nodeState: "sent", prState: { state: "closed", checkedAt: 1, source: "forge", stale: false } },
    { nodeState: "sent", prState: { state: "open", checkedAt: 1, source: "forge", stale: false } },
    { nodeState: "sent", prState: { state: "unknown", checkedAt: null, source: "unavailable", stale: false } },
    // dismissed
    { nodeState: "failed", dismissed: true },
    { nodeState: "sent", dismissed: true, held: true },
    { nodeState: "done", dismissed: true, report: true },
    // waitingOn
    { nodeState: "waiting", waitingOn: ["n1"] },
    { nodeState: "waiting", waitingOn: [] },
    { nodeState: "waiting", waitingOn: null },
    { nodeState: "queued", waitingOn: ["n1"] },
    // held
    { nodeState: "done", held: true },
    { nodeState: "cancelled", held: true },
    { nodeState: "sent", held: true, activity: { state: "active", count: 1, lastAt: 1, agents: [] } },
    { nodeState: "sent", held: true, boardState: "WAITING_REVIEW" },
    { nodeState: "sent", held: true, boardState: "CANCELLED" },
    { nodeState: "failed", held: true },
    { nodeState: "reserved", held: false },
    // report
    { nodeState: "done", report: true },
    { nodeState: "done", report: false, prState: { state: "merged" } },
    { nodeState: "sent", report: true },
    // needsApproval
    { nodeState: "waiting", needsApproval: true },
    { nodeState: "reserved", needsApproval: true },
    { nodeState: "done", needsApproval: true },
    { nodeState: "failed", needsApproval: true },
    // activity & board
    { nodeState: "sent", outcome: "landed-reconciliation", prState: { state: "merged" } },
    { nodeState: "sent", boardState: "ESCALATED" },
    { nodeState: "sent", activity: { state: "active", count: 1, lastAt: 1, agents: [] } },
    { nodeState: "sent", boardState: "CI_RUNNING" },
    { nodeState: "reserved" },
  ]
  for (const input of cases) {
    assert.deepEqual(guiClassifyNodeLane(input), classifyNodeLane(input), `Mismatch for ${JSON.stringify(input)}`)
  }

  const cards = [
    {
      id: "ord-alpha-rollout",
      column: "cooking",
      stage: "running",
      stations: ["core"],
      agent: null,
      createdAt: AS_OF,
      updatedAt: AS_OF,
      startedAt: AS_OF,
      needsApproval: false,
      blocked: false,
      nodes: [
        { id: "n1", station: "core", state: "done", progress: { claimed: false, steps: [], facts: [], pr: null, prState: { state: "merged", checkedAt: 1, source: "forge", stale: false }, activity: null } },
        { id: "n2", station: "core", state: "sent", progress: null },
        { id: "n3", station: "core", state: "failed", dismissed: true, progress: null },
        { id: "n4", station: "core", state: "waiting", waitingOn: ["n2"], progress: null },
        { id: "n5", station: "core", state: "held", progress: null },
      ],
    },
    {
      id: "ord-approval",
      column: "orders",
      stage: "awaiting approval",
      stations: ["web"],
      agent: null,
      createdAt: AS_OF,
      updatedAt: AS_OF,
      startedAt: null,
      needsApproval: true,
      blocked: false,
      nodes: [
        { id: "a1", station: "web", state: "waiting", progress: null },
      ],
    },
    {
      id: "ord-report",
      column: "served",
      stage: "report delivered",
      stations: ["ops"],
      agent: null,
      createdAt: AS_OF,
      updatedAt: AS_OF,
      startedAt: null,
      needsApproval: false,
      blocked: false,
      nodes: [
        { id: "r1", station: "ops", state: "done", progress: null },
      ],
    },
  ]
  const a = flattenCardsToTaskItems(cards)
  const b = guiFlattenCardsToTaskItems(cards)
  assert.deepEqual(b.counts, a.counts)
  assert.deepEqual([...b.orderSummaries.entries()], [...a.orderSummaries.entries()])
  assert.deepEqual(
    b.items.map((i) => [i.key, i.lane, i.phase, i.stage, i.dismissed, i.needsApproval, i.waitingOn, i.badge]),
    a.items.map((i) => [i.key, i.lane, i.phase, i.stage, i.dismissed, i.needsApproval, i.waitingOn, i.badge]),
  )

  // Dismissed sibling must NOT count in summary.done or summary.total.
  const alphaSummary = a.orderSummaries.get("ord-alpha-rollout")
  assert.equal(alphaSummary.dismissed, 1)
  assert.equal(alphaSummary.total, 4)
  assert.equal(alphaSummary.done, 1)
  assert.equal(alphaSummary.progressLabel, "1/4 done")
})

test("Desktop and Terminal classify sanitized legacy escalations without borrowing a sibling's stage", () => {
  const stage = "escalated, needs you"
  const progress = { steps: [{ text: "Review", status: "stopped", note: "Escalated: ses_private /tmp/demo.js" }] }
  const node = { id: "first", station: "core", state: "sent", progress }
  const raw = { asOf: AS_OF, cards: [
    { id: "single", column: "orders", stage, nodes: [node] },
    { id: "mixed", column: "orders", stage, nodes: [{ ...node, nodeStage: stage }, { ...node, id: "second" }] },
  ] }
  for (const board of [guiFlattenCardsToTaskItems(desktop(raw).snapshot.cards), flattenCardsToTaskItems(terminal(raw).cards)]) {
    assert.deepEqual(board.items.map(i => [i.lane, i.phase, i.stage, i.blocked]), [
      ["orders", "blocked", "escalated", true],
      ["orders", "blocked", "escalated", true],
      ["orders", "awaiting-pickup", "awaiting pickup", false],
    ])
    assert.equal(board.counts.blocked, 2)
    assert.match(board.items[0].progress.steps[0].note, /paused for guidance/)
    assert.doesNotMatch(JSON.stringify(board.items), /ses_private|demo.js|needs you/)
  }
})

test("only the fixed stopped marker identifies an escalation on a running legacy card", () => {
  const marker = "Escalated: needs a person"
  const node = (id, note, status = "stopped") => ({
    id, station: "core", state: "sent", progress: { steps: [{ text: "Review", status, note }] },
  })
  const raw = { asOf: AS_OF, cards: [{ id: "running", column: "cooking", stage: "running", nodes: [
    node("paused", marker), node("other", `${marker}. Reason: ses_private`), node("active", marker, "in_progress"),
    { ...node("explicit", marker), nodeStage: "awaiting pickup" },
  ] }] }
  for (const board of [guiFlattenCardsToTaskItems(desktop(raw).snapshot.cards), flattenCardsToTaskItems(terminal(raw).cards)]) {
    const paused = board.items.find(item => item.nodeId === "paused")
    assert.deepEqual([paused.lane, paused.phase, paused.stage, paused.blocked], ["orders", "blocked", "escalated", true])
    assert.match(paused.progress.steps[0].note, /paused for guidance/)
    assert.equal(board.counts.blocked, 1)
    assert.doesNotMatch(JSON.stringify(board.items), /needs a person|ses_private/)
  }
})

test("both clients distinguish a failed terminal hold from release while a sibling runs", async () => {
  const failed = { id: "failed", station: "core", state: "failed", held: true }
  const order = { id: "mixed", nodes: [failed, { id: "active", station: "core", state: "reserved", held: true }] }
  const tasks = order.nodes.map(({ id }) => ({ id: `dispatch:mixed:${id}`, kind: "station",
    state: id === "failed" ? "failed" : "sent", payload: { orderId: order.id, nodeId: id } }))
  const pass = { read: async () => ({ orders: [order], tasks }) }
  for (const held of [true, false]) {
    failed.held = held
    const raw = await projectRail({ pass, now: AS_OF, evidence: new Map() })
    for (const [snapshot, format] of [[desktop(raw).snapshot, desktopHold], [terminal(raw), terminalHold]]) {
      const card = snapshot.cards[0]
      assert.equal(card.stage, "failed")
      assert.equal(card.holdReason, held ? "held" : undefined)
      assert.equal(card.nodes[0].holdReason, card.holdReason)
      assert.equal(card.nodes[1].holdReason, undefined)
      assert.equal(format(card.holdReason), held ? "The workspace is still reserved. Head Chef will check when it can be released." : "")
    }
  }
})

test("orderSummaries exclude dismissed siblings from done/total and label all-dismissed orders", () => {
  const cards = [
    {
      id: "ord-mixed",
      column: "orders",
      stage: "waiting",
      stations: ["core"],
      agent: null,
      createdAt: AS_OF,
      updatedAt: AS_OF,
      startedAt: null,
      needsApproval: false,
      blocked: false,
      nodes: [
        { id: "active", station: "core", state: "queued", dismissed: false, progress: null },
        { id: "gone", station: "core", state: "failed", dismissed: true, progress: null },
      ],
    },
    {
      id: "ord-all-dismissed",
      column: "served",
      stage: "dismissed",
      stations: ["core"],
      agent: null,
      createdAt: AS_OF,
      updatedAt: AS_OF,
      startedAt: null,
      needsApproval: false,
      blocked: false,
      nodes: [
        { id: "g1", station: "core", state: "failed", dismissed: true, progress: null },
        { id: "g2", station: "core", state: "failed", dismissed: true, progress: null },
      ],
    },
  ]
  const flat = flattenCardsToTaskItems(cards)
  const guiFlat = guiFlattenCardsToTaskItems(cards)
  assert.deepEqual([...guiFlat.orderSummaries.entries()], [...flat.orderSummaries.entries()])

  const mixed = flat.orderSummaries.get("ord-mixed")
  assert.equal(mixed.total, 1)
  assert.equal(mixed.done, 0)
  assert.equal(mixed.dismissed, 1)
  assert.equal(mixed.progressLabel, "0/1 done")

  const allDismissed = flat.orderSummaries.get("ord-all-dismissed")
  assert.equal(allDismissed.total, 0)
  assert.equal(allDismissed.done, 0)
  assert.equal(allDismissed.dismissed, 2)
  assert.equal(allDismissed.progressLabel, "2 dismissed")
})

test("projectProgress uses honest final labels and omits prState when not provided", () => {
  const base = { report: false, build: true, started: true, state: "sent", quiet: null, summary: "", board: null, outcome: null, pr: null, cook: null, activity: null }

  const withoutPr = projectProgress(base)
  assert.equal(Object.hasOwn(withoutPr, "prState"), false)
  assert.equal(withoutPr.steps.at(-1).text, "Ready for you to merge")

  const landing = projectProgress({ ...base, landing: "merge" })
  assert.equal(landing.steps.at(-1).text, "Ready to land")

  const merged = projectProgress({
    ...base,
    state: "done",
    prState: { state: "merged", checkedAt: AS_OF, source: "forge", stale: false },
  })
  assert.equal(merged.steps.at(-1).text, "Merged")
  assert.equal(merged.prState.state, "merged")

  const closed = projectProgress({
    ...base,
    state: "done",
    prState: { state: "closed", checkedAt: AS_OF, source: "forge", stale: false },
  })
  assert.equal(closed.steps.at(-1).text, "PR closed")

  const delivered = projectProgress({ ...base, state: "done" })
  assert.equal(delivered.steps.at(-1).text, "Delivered")

  const report = projectProgress({ ...base, report: true, build: false, state: "done" })
  assert.equal(report.steps.at(-1).text, "Report delivered")
})

test("dismissed node is hidden on live board and visible in history", async () => {
  const order = {
    id: "ord-dismiss",
    createdAt: AS_OF - 5_000,
    updatedAt: AS_OF - 1_000,
    nodes: [{ id: "n1", station: "core", state: "failed", held: false, source: "build:1" }],
  }
  const snap = {
    orders: [order],
    tasks: [
      {
        id: "dispatch:ord-dismiss:n1",
        kind: "station",
        state: "failed",
        payload: { orderId: "ord-dismiss", nodeId: "n1" },
        due: AS_OF - 5_000,
      },
    ],
    records: [
      { space: "dismissed", key: "ord-dismiss", data: { taskIds: ["dispatch:ord-dismiss:n1"], at: AS_OF - 500 } },
    ],
    proposals: [],
  }
  const evidence = new Map([["dispatch:ord-dismiss:n1", { board: null, pr: null, activity: null }]])

  const live = await projectRail({ pass: { read: async () => snap }, query: "", offset: 0, now: AS_OF, evidence })
  assert.equal(live.cards.length, 0)

  const hist = await projectRail({ pass: { read: async () => snap }, query: "*", offset: 0, now: AS_OF, evidence })
  assert.equal(hist.cards.length, 1)
  assert.equal(hist.cards[0].nodes[0].dismissed, true)
  assert.equal(hist.cards[0].nodes[0].lane, "served")
  assert.equal(hist.cards[0].nodes[0].phase, "dismissed")
})

test("a running node that holds its slot shows its real stage; only ended work reads slot held", async () => {
  const active = { state: "active", count: 1, lastAt: AS_OF, agents: [] }
  const cases = [
    ["coding", "reserved", "sent", { activity: active }, "coding"],
    ["review", "reserved", "sent", { board: { state: "WAITING_REVIEW" } }, "review wait"],
    ["checks", "reserved", "sent", { board: { state: "CI_RUNNING" } }, "CI wait"],
    ["unverified", "reserved", "sent", {}, "awaiting pickup"],
    ["finished", "done", "done", {}, "finishing · slot held"],
    ["cancelled", "failed", "cancelled", {}, "cancelled · slot held"],
    ["failed", "failed", "failed", {}, "failed"],
  ]
  const taskId = (id) => `dispatch:ord-held:${id}`
  const snap = {
    orders: [{
      id: "ord-held",
      createdAt: AS_OF - 5_000,
      updatedAt: AS_OF - 1_000,
      nodes: cases.map(([id, state]) => ({ id, station: "core", state, held: true, source: `build:${id}` })),
    }],
    tasks: cases.map(([id, , state]) => ({
      id: taskId(id),
      kind: "station",
      state: state === "cancelled" ? "failed" : state,
      payload: { orderId: "ord-held", nodeId: id },
      due: AS_OF - 5_000,
      result: { sentAt: AS_OF - 4_000, ...(state === "cancelled" ? { reason: "cancelled" } : {}) },
    })),
    records: [],
    proposals: [],
  }
  const evidence = new Map(cases.map(([id, , , found]) => [taskId(id), { board: null, pr: null, activity: null, ...found }]))
  const { cards } = await projectRail({ pass: { read: async () => snap }, query: "", offset: 0, now: AS_OF, evidence })
  assert.deepEqual(cards[0].nodes.map((n) => [n.id, n.nodeStage]), cases.map((c) => [c[0], c[4]]))
  assert.deepEqual(cards[0].nodes.filter(n => n.holdReason === "held").map(n => n.id), ["finished", "cancelled", "failed"])
  evidence.get(taskId("failed")).board = { holdReason: "worktree_dirty" }
  const specific = await projectRail({ pass: { read: async () => snap }, now: AS_OF, evidence })
  assert.equal(specific.cards[0].holdReason, "worktree_dirty")
  assert.equal(specific.cards[0].nodes.at(-1).holdReason, "worktree_dirty")
})
