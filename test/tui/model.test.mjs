import assert from "node:assert/strict"
import test from "node:test"
import {
  countWorkingAgents,
  currentStepLine,
  progressLines,
  showsBlockedFlag,
  formatAssignmentStatus,
  isQuietAssignment,
  RAIL_QUIET_MS,
  DEFAULT_RAIL_SETTINGS,
  RAIL_MAX_STATIONS,
  RAIL_PAGE_SIZE,
  RAIL_STATIONS_CAP_NOTICE,
  clampSelection,
  clampStationIndex,
  computeScrollTopForItem,
  countApprovalsAndBlocked,
  createInitialSelection,
  filterStations,
  formatCapacity,
  formatCapacityPips,
  formatElapsed,
  formatFreshness,
  formatRpcError,
  formatSidebarStationLine,
  formatStationCount,
  formatStationsTabLabel,
  formatTimestamp,
  getPaginationInfo,
  getQueryMode,
  getResponsiveLayout,
  getSelectedCard,
  getStaleState,
  getStaleThresholdMs,
  groupCardsByColumn,
  isPaginatedSnapshot,
  isStationsCapped,
  locationScopeKey,
  moveSelection,
  moveStationIndex,
  normalizeSnapshot,
  parseRailCommandInput,
  parseRailNavigationInput,
  resolveLocationRef,
  resolveRailTheme,
  scrollContainerToItem,
  selectCardById,
  summarizeStations,
  truncateText,
} from "../../src/tui/model.js"

test("location scoping: resolves explicit location or default and produces distinct keys per location", () => {
  const locA = { directory: "/repo/alpha", project: { canonical: "/repo/alpha" } }
  const locB = { directory: "/repo/beta", project: { canonical: "/repo/beta" } }

  assert.equal(resolveLocationRef({ location: locA }), locA)
  assert.equal(
    resolveLocationRef({ location: undefined, data: { location: { default: () => locB } } }),
    locB,
  )
  assert.notEqual(locationScopeKey(locA), locationScopeKey(locB))
  assert.equal(locationScopeKey(undefined), "default")
})

test("normalizeSnapshot: validates payload, applies defaults, and preserves full card/node schema", () => {
  assert.throws(() => normalizeSnapshot(null), /Invalid rail snapshot/)
  assert.throws(() => normalizeSnapshot({}), /missing cards array/)

  const snap = normalizeSnapshot({
    asOf: 1_700_000_000_000,
    settings: {
      servedRetentionHours: 48,
      autoRefreshSeconds: 15,
      showAgent: false,
      showElapsedTime: true,
      highlightApprovals: true,
    },
    counts: { orders: 1, cooking: 2, served: 3 },
    total: 6,
    cards: [
      {
        id: "ORDER-1",
        column: "cooking",
        stage: "implementing",
        stations: ["api", "web"],
        agent: "chef-api",
        createdAt: 1_699_999_000_000,
        updatedAt: 1_699_999_900_000,
        needsApproval: true,
        blocked: false,
        nodes: [{ id: "n1", station: "api", state: "running" }],
      },
      { id: "", column: "orders" }, // invalid id dropped
    ],
  })

  assert.equal(snap.asOf, 1_700_000_000_000)
  assert.deepEqual(snap.settings, {
    servedRetentionHours: 48,
    autoRefreshSeconds: 15,
    showAgent: false,
    showElapsedTime: true,
    highlightApprovals: true,
  })
  assert.deepEqual(snap.counts, { orders: 1, cooking: 2, served: 3 })
  assert.equal(snap.total, 6)
  assert.equal(snap.cards.length, 1)
  assert.deepEqual(snap.cards[0], {
    id: "ORDER-1",
    column: "cooking",
    stage: "implementing",
    stations: ["api", "web"],
    agent: "chef-api",
    createdAt: 1_699_999_000_000,
    startedAt: null,
    updatedAt: 1_699_999_900_000,
    needsApproval: true,
    blocked: false,
    nodes: [{ id: "n1", station: "api", state: "running", progress: null }],
  })

  const defaults = normalizeSnapshot({ cards: [] })
  assert.deepEqual(defaults.settings, DEFAULT_RAIL_SETTINGS)
  assert.deepEqual(defaults.counts, { orders: 0, cooking: 0, served: 0 })
})

test("parseRailCommandInput and getQueryMode handle live, history, and text search", () => {
  assert.deepEqual(parseRailCommandInput(undefined), { query: "", offset: 0 })
  assert.deepEqual(parseRailCommandInput("   "), { query: "", offset: 0 })
  assert.deepEqual(parseRailCommandInput("*"), { query: "*", offset: 0 })
  assert.deepEqual(parseRailCommandInput("history"), { query: "*", offset: 0 })
  assert.deepEqual(parseRailCommandInput("HISTORY"), { query: "*", offset: 0 })
  assert.deepEqual(parseRailCommandInput("  ORDER-42 "), { query: "ORDER-42", offset: 0 })

  assert.equal(getQueryMode(""), "live")
  assert.equal(getQueryMode("*"), "history")
  assert.equal(getQueryMode("ORDER-42"), "search")
})

test("getPaginationInfo computes 60/page boundaries accurately", () => {
  assert.equal(RAIL_PAGE_SIZE, 60)

  assert.deepEqual(getPaginationInfo(0, 0, 0), {
    page: 1,
    totalPages: 1,
    start: 0,
    end: 0,
    hasPrev: false,
    hasNext: false,
    prevOffset: 0,
    nextOffset: 0,
  })

  assert.deepEqual(getPaginationInfo(0, 60, 60), {
    page: 1,
    totalPages: 1,
    start: 1,
    end: 60,
    hasPrev: false,
    hasNext: false,
    prevOffset: 0,
    nextOffset: 0,
  })

  assert.deepEqual(getPaginationInfo(0, 125, 60), {
    page: 1,
    totalPages: 3,
    start: 1,
    end: 60,
    hasPrev: false,
    hasNext: true,
    prevOffset: 0,
    nextOffset: 60,
  })

  assert.deepEqual(getPaginationInfo(60, 125, 60), {
    page: 2,
    totalPages: 3,
    start: 61,
    end: 120,
    hasPrev: true,
    hasNext: true,
    prevOffset: 0,
    nextOffset: 120,
  })

  assert.deepEqual(getPaginationInfo(120, 125, 5), {
    page: 3,
    totalPages: 3,
    start: 121,
    end: 125,
    hasPrev: true,
    hasNext: false,
    prevOffset: 60,
    nextOffset: 120,
  })
})

test("responsive layout adapts across wide, medium, and narrow widths", () => {
  const wide = getResponsiveLayout(120)
  assert.equal(wide.mode, "wide")
  assert.equal(wide.columnCount, 3)
  assert.equal(wide.showCompactMeta, false)

  const medium = getResponsiveLayout(84)
  assert.equal(medium.mode, "medium")
  assert.equal(medium.columnCount, 3)
  assert.equal(medium.showCompactMeta, true)

  const narrow = getResponsiveLayout(54)
  assert.equal(narrow.mode, "narrow")
  assert.equal(narrow.columnCount, 1)
})

test("keyboard navigation moves across columns, cards, and order detail safely", () => {
  const cards = [
    { id: "o1", column: "orders", needsApproval: true, blocked: false },
    { id: "o2", column: "orders", needsApproval: false, blocked: true },
    { id: "c1", column: "cooking", needsApproval: false, blocked: false },
  ]
  const grouped = groupCardsByColumn(cards)
  assert.deepEqual(countApprovalsAndBlocked(cards), { approvals: 1, blocked: 1 })

  let sel = createInitialSelection()
  assert.equal(getSelectedCard(grouped, sel)?.id, "o1")

  sel = moveSelection(grouped, sel, "down")
  assert.equal(getSelectedCard(grouped, sel)?.id, "o2")

  sel = moveSelection(grouped, sel, "down")
  assert.equal(getSelectedCard(grouped, sel)?.id, "o2") // clamped

  sel = moveSelection(grouped, sel, "right")
  assert.equal(sel.column, "cooking")
  assert.equal(sel.index, 0) // clamped to cooking length

  sel = moveSelection(grouped, sel, "right")
  assert.equal(sel.column, "served")
  assert.equal(getSelectedCard(grouped, sel), null)

  sel = moveSelection(grouped, sel, "column:orders")
  sel = moveSelection(grouped, sel, "last")
  assert.equal(getSelectedCard(grouped, sel)?.id, "o2")

  sel = moveSelection(grouped, sel, "openDetail")
  assert.equal(sel.detailCardId, "o2")

  // Navigation ignored while detail is open
  const locked = moveSelection(grouped, sel, "right")
  assert.equal(locked.column, "orders")
  assert.equal(locked.detailCardId, "o2")

  // Clamping clears detail if card disappears on refresh
  const afterRefresh = clampSelection(groupCardsByColumn([cards[0]]), sel)
  assert.equal(afterRefresh.detailCardId, null)
  assert.equal(afterRefresh.index, 0)

  sel = moveSelection(grouped, sel, "closeDetail")
  assert.equal(sel.detailCardId, null)

  // Selecting clicked card by ID updates column/index and opens exact clicked card
  const clicked = selectCardById(grouped, sel, "c1", { openDetail: true })
  assert.deepEqual(clicked, { column: "cooking", index: 0, detailCardId: "c1" })

  const clickedSecond = selectCardById(grouped, clicked, "o2", { openDetail: true })
  assert.deepEqual(clickedSecond, { column: "orders", index: 1, detailCardId: "o2" })

  const missingClick = selectCardById(grouped, sel, "does-not-exist", { openDetail: true })
  assert.equal(missingClick.detailCardId, null)
})

test("pagination detection and stale state detect paginated page-local views, failed refreshes, and delayed refreshes", () => {
  const fullSnap = normalizeSnapshot({
    asOf: 100_000,
    settings: { autoRefreshSeconds: 10 },
    counts: { orders: 1, cooking: 0, served: 0 },
    total: 1,
    cards: [{ id: "o1", column: "orders", stage: "queued" }],
  })
  assert.equal(isPaginatedSnapshot(fullSnap, 0), false)
  assert.equal(isPaginatedSnapshot(fullSnap, 60), true)

  const pagedSnap = normalizeSnapshot({
    asOf: 100_000,
    settings: { autoRefreshSeconds: 10 },
    counts: { orders: 75, cooking: 0, served: 0 },
    total: 75,
    cards: [{ id: "o1", column: "orders", stage: "queued" }],
  })
  assert.equal(isPaginatedSnapshot(pagedSnap, 0), true)

  // Stale threshold for autoRefreshSeconds = 10 is max(20, 25) * 1000 = 25000ms
  assert.equal(getStaleThresholdMs({ autoRefreshSeconds: 10 }), 25_000)
  assert.equal(getStaleThresholdMs({ autoRefreshSeconds: 0 }), null)

  // Fresh
  assert.deepEqual(
    getStaleState({ snapshot: fullSnap, lastSuccessAt: 100_000, error: null, nowMs: 110_000 }),
    { stale: false, reason: null, lastSuccessAt: 100_000 },
  )
  // Delayed refresh
  assert.deepEqual(
    getStaleState({ snapshot: fullSnap, lastSuccessAt: 100_000, error: null, nowMs: 130_000 }),
    { stale: true, reason: "delayed", lastSuccessAt: 100_000 },
  )
  // Failed refresh
  assert.deepEqual(
    getStaleState({ snapshot: fullSnap, lastSuccessAt: 100_000, error: "unavailable", nowMs: 101_000 }),
    { stale: true, reason: "error", lastSuccessAt: 100_000 },
  )
  // Manual refresh (autoRefreshSeconds === 0) is never delayed-stale
  const manualSnap = normalizeSnapshot({
    asOf: 100_000,
    settings: { autoRefreshSeconds: 0 },
    counts: { orders: 0, cooking: 0, served: 0 },
    total: 0,
    cards: [],
  })
  assert.deepEqual(
    getStaleState({ snapshot: manualSnap, lastSuccessAt: 100_000, error: null, nowMs: 999_999 }),
    { stale: false, reason: null, lastSuccessAt: 100_000 },
  )
})

test("formatting and theme helpers handle edge cases and redact verbose errors", () => {
  const now = 1_700_000_000_000
  assert.equal(formatElapsed(null, now), "—")
  assert.equal(formatElapsed(now - 20_000, now), "<1m")
  assert.equal(formatElapsed(now - 5 * 60_000, now), "5m")
  assert.equal(formatElapsed(now - (2 * 3600 + 15 * 60) * 1000, now), "2h 15m")
  assert.equal(formatElapsed(now - (26 * 3600) * 1000, now), "1d 2h")
  assert.equal(formatTimestamp(null), "—")
  assert.match(formatTimestamp(now), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}Z$/)
  assert.equal(truncateText("abcdefgh", 5), "abcd…")

  assert.match(formatRpcError({ type: "policy_denied" }), /policy/i)
  assert.match(formatRpcError({ type: "unavailable" }), /unavailable/i)
  assert.match(formatRpcError({ type: "rpc.unavailable" }), /unavailable/i)
  assert.match(formatRpcError({ type: "invalid_input" }), /invalid/i)
  assert.match(formatRpcError({ type: "rpc.invalid_output" }), /incompatible/i)
  assert.equal(formatRpcError(new Error("boom\nstack trace line")), "Unable to load Rail snapshot")
  assert.equal(parseRailCommandInput("x".repeat(400)).query.length, 256)

  const theme = resolveRailTheme({
    text: { base: "#fff", muted: "#aaa", feedback: { warning: { base: "#fa0" } } },
    border: { base: "#333" },
  })
  assert.equal(theme.textBase, "#fff")
  assert.equal(theme.warning, "#fa0")
  assert.equal(theme.border, "#333")
})

test("stations model: normalizes unknown/empty/live stations, summarizes, filters, navigates, and formats Pass slots & freshness", () => {
  // Missing stations field -> null (unknown inventory)
  const unknownSnap = normalizeSnapshot({ asOf: 1000, cards: [] })
  assert.equal(unknownSnap.stations, null)
  assert.deepEqual(summarizeStations(null), {
    total: 0,
    cooking: 0,
    active: 0,
    idle: 0,
    queued: 0,
    held: 0,
    blocked: 0,
    needsApproval: 0,
    capped: false,
  })

  // Invalid stations field -> throws
  assert.throws(() => normalizeSnapshot({ asOf: 1000, cards: [], stations: "bad" }), /invalid stations/i)

  // Empty registered stations -> []
  const emptySnap = normalizeSnapshot({ asOf: 1000, cards: [], stations: [] })
  assert.deepEqual(emptySnap.stations, [])

  // Live stations with cooking, blocked, idle, unknown capacity & unassigned chef
  const snap = normalizeSnapshot({
    asOf: 1_700_000_000_000,
    cards: [],
    stations: [
      {
        id: "core",
        status: "cooking",
        agent: "chef-de-partie",
        capacity: 3,
        activeCount: 1,
        queuedCount: 2,
        needsApproval: true,
        blocked: false,
        active: [
          {
            orderId: "ORD-1",
            nodeId: "n1",
            status: "running",
            agent: "chef-de-partie",
            updatedAt: 1_699_999_900_000,
            needsApproval: false,
            blocked: false,
          },
          { orderId: "", nodeId: "bad", status: "running" }, // invalid dropped
        ],
      },
      {
        id: "blocked-st",
        status: "blocked",
        agent: null,
        capacity: 1,
        activeCount: 1,
        queuedCount: 0,
        needsApproval: false,
        blocked: true,
        active: [
          {
            orderId: "ORD-2",
            nodeId: "n2",
            status: "failed",
            agent: null,
            updatedAt: null,
            needsApproval: false,
            blocked: true,
          },
        ],
      },
      {
        id: "idle-st",
        status: "idle",
        agent: null,
        capacity: null,
        activeCount: 0,
        queuedCount: 0,
        needsApproval: false,
        blocked: false,
        active: [],
      },
      { id: "bad-status", status: "unknown-status" }, // invalid dropped
    ],
  })

  assert.equal(snap.stations.length, 3)
  assert.equal(snap.stations[0].active.length, 1)
  assert.deepEqual(summarizeStations(snap.stations), {
    total: 3,
    cooking: 1,
    active: 2,
    idle: 1,
    queued: 0,
    held: 0,
    blocked: 1,
    needsApproval: 1,
    capped: false,
  })

  assert.equal(filterStations(snap.stations, "all").length, 3)
  assert.deepEqual(
    filterStations(snap.stations, "active").map((s) => s.id),
    ["core", "blocked-st"],
  )
  assert.deepEqual(
    filterStations(snap.stations, "idle").map((s) => s.id),
    ["idle-st"],
  )

  // Station index navigation & clamping
  assert.equal(clampStationIndex(snap.stations, "all", 99), 2)
  assert.equal(moveStationIndex(snap.stations, "all", 0, "down"), 1)
  assert.equal(moveStationIndex(snap.stations, "all", 1, "last"), 2)
  assert.equal(moveStationIndex(snap.stations, "all", 2, "up"), 1)
  assert.equal(moveStationIndex(snap.stations, "all", 1, "first"), 0)
  assert.equal(clampStationIndex(snap.stations, "idle", 5), 0)

  // Honest Pass slot capacity & pips formatting
  assert.equal(formatCapacity(snap.stations[0]), "Pass slots 1/3")
  assert.equal(formatCapacityPips(snap.stations[0]), "●○○")
  assert.equal(formatCapacity(snap.stations[1]), "Pass slots 1/1 FULL")
  assert.equal(formatCapacityPips(snap.stations[1]), "●")
  assert.equal(formatCapacity(snap.stations[2]), "Pass cap unknown")
  assert.equal(formatCapacityPips(snap.stations[2]), "")

  // Freshness formatting
  const now = 1_700_000_000_000
  assert.equal(formatFreshness(null, now), "Updated unknown")
  assert.equal(formatFreshness(now - 2_000, now), "Updated just now")
  assert.equal(formatFreshness(now - 25_000, now), "Updated 25s ago")
  assert.equal(formatFreshness(now - 180_000, now), "Updated 3m ago")
  assert.equal(formatFreshness(now - 7_200_000, now), "Updated 2h ago")

  // Navigation command parsing
  assert.deepEqual(parseRailNavigationInput("stations"), { view: "stations", query: "", offset: 0 })
  assert.deepEqual(parseRailNavigationInput("  STATIONS "), { view: "stations", query: "", offset: 0 })
  assert.deepEqual(parseRailNavigationInput("history"), { view: "board", query: "*", offset: 0 })
  assert.deepEqual(parseRailNavigationInput("ORD-1"), { view: "board", query: "ORD-1", offset: 0 })
})

test("stations cap (256+) and queued-only sidebar wording", () => {
  assert.equal(RAIL_MAX_STATIONS, 256)
  assert.match(RAIL_STATIONS_CAP_NOTICE, /256/)

  assert.equal(isStationsCapped(null), false)
  assert.equal(isStationsCapped(Array.from({ length: 255 }, (_, i) => ({ id: `s-${i}`, status: "idle" }))), false)

  const cappedStations = Array.from({ length: RAIL_MAX_STATIONS }, (_, i) => ({
    id: `st-${i}`,
    status: i === 0 ? "queued" : "idle",
    active: [],
    queuedCount: i === 0 ? 2 : 0,
    needsApproval: false,
    blocked: false,
  }))
  assert.equal(isStationsCapped(cappedStations), true)

  const cappedSummary = summarizeStations(cappedStations)
  assert.equal(cappedSummary.capped, true)
  assert.equal(cappedSummary.total, 256)
  assert.equal(cappedSummary.active, 1)
  assert.equal(cappedSummary.queued, 1)
  assert.equal(cappedSummary.idle, 255)

  assert.equal(formatStationCount(4, false), "4")
  assert.equal(formatStationCount(256, true), "256+")
  assert.equal(formatStationsTabLabel(null), "Stations")
  assert.equal(formatStationsTabLabel([{ id: "a", status: "idle" }]), "Stations (1)")
  assert.equal(formatStationsTabLabel(cappedStations), "Stations (256+)")

  // Queued-only active stations use "in Pass" rather than "reserved"
  assert.equal(formatSidebarStationLine(summarizeStations([])), "Pass stations: none registered")
  assert.equal(
    formatSidebarStationLine(summarizeStations([{ id: "a", status: "idle" }])),
    "Pass stations: 1 Pass idle",
  )
  assert.equal(
    formatSidebarStationLine(
      summarizeStations([
        { id: "q1", status: "queued" },
        { id: "i1", status: "idle" },
      ]),
    ),
    "Pass stations: 1 in Pass · 1 Pass idle",
  )
  assert.equal(
    formatSidebarStationLine(cappedSummary),
    "Pass stations: 1+ in Pass · 255+ Pass idle",
  )
  assert.equal(
    formatSidebarStationLine(
      summarizeStations([
        { id: "c1", status: "cooking" },
        { id: "b1", status: "blocked" },
        { id: "i1", status: "idle" },
      ]),
    ),
    "Pass stations: 1 cooking · 1 Pass idle · 1 blocked",
  )
})

test("viewport-following scroll helpers keep selected item in view across navigation", () => {
  // Invalid viewport
  assert.equal(computeScrollTopForItem({ itemTop: 10, itemHeight: 4, viewportHeight: 0 }), 0)

  // Already visible -> no change
  assert.equal(
    computeScrollTopForItem({ itemTop: 6, itemHeight: 4, viewportHeight: 12, scrollTop: 4, scrollHeight: 40 }),
    4,
  )

  // Below viewport -> scroll down to bottom of item
  assert.equal(
    computeScrollTopForItem({ itemTop: 14, itemHeight: 4, viewportHeight: 12, scrollTop: 4, scrollHeight: 40 }),
    6,
  )

  // Above viewport -> scroll up to top of item
  assert.equal(
    computeScrollTopForItem({ itemTop: 2, itemHeight: 4, viewportHeight: 12, scrollTop: 8, scrollHeight: 40 }),
    2,
  )

  // First item with top padding snaps to 0
  assert.equal(
    computeScrollTopForItem({
      itemTop: 1,
      itemHeight: 4,
      viewportHeight: 12,
      scrollTop: 5,
      scrollHeight: 40,
      isFirst: true,
    }),
    0,
  )

  // Last item below viewport snaps to maxScroll
  assert.equal(
    computeScrollTopForItem({
      itemTop: 34,
      itemHeight: 4,
      viewportHeight: 12,
      scrollTop: 10,
      scrollHeight: 40,
      isLast: true,
    }),
    28,
  )

  // Oversized item taller than viewport aligns to itemTop
  assert.equal(
    computeScrollTopForItem({ itemTop: 12, itemHeight: 20, viewportHeight: 10, scrollTop: 0, scrollHeight: 40 }),
    12,
  )

  // scrollContainerToItem with content.y and scrollTo()
  assert.equal(scrollContainerToItem(null, { y: 10, height: 4 }), null)
  assert.equal(scrollContainerToItem({ viewport: { height: 10 } }, { y: "bad" }), null)

  let calledWith = null
  const sbWithScrollTo = {
    viewport: { height: 10, y: 2 },
    content: { y: 2, height: 30 },
    scrollTop: 0,
    scrollHeight: 30,
    scrollTo(next) {
      calledWith = next
      this.scrollTop = next
    },
  }
  assert.deepEqual(scrollContainerToItem(sbWithScrollTo, { y: 14, height: 4 }), {
    scrolled: true,
    scrollTop: 6,
  })
  assert.equal(calledWith, 6)

  // Already in view -> scrolled: false
  assert.deepEqual(scrollContainerToItem(sbWithScrollTo, { y: 14, height: 4 }), {
    scrolled: false,
    scrollTop: 6,
  })

  // Fallback without content.y or scrollTo (direct scrollTop assignment)
  const sbFallback = {
    height: 10,
    y: 5,
    scrollTop: 8,
    scrollHeight: 30,
  }
  assert.deepEqual(scrollContainerToItem(sbFallback, { y: 3, height: 3 }), {
    scrolled: true,
    scrollTop: 6,
  })
  assert.equal(sbFallback.scrollTop, 6)
})

test("station assignments say when nobody has picked work up and when a cook has gone quiet", () => {
  const running = { status: "running", updatedAt: 1000 }
  assert.equal(formatAssignmentStatus({ status: "reserved", updatedAt: 1000 }, 1000 + RAIL_QUIET_MS), "Waiting for a cook")
  assert.equal(formatAssignmentStatus(running, 1000 + RAIL_QUIET_MS - 1), "Cooking")
  assert.equal(formatAssignmentStatus(running, 1000 + RAIL_QUIET_MS), "Running, no news for 2h")
  assert.equal(isQuietAssignment({ status: "running", updatedAt: null }, 1e15), false)
  assert.equal(isQuietAssignment({ status: "held", updatedAt: 1000 }, 1e15), false)
})

test("progressLines and currentStepLine tell working, idle, stale and stopped apart in text", () => {
  const list = (status, activity, note = null) => normalizeSnapshot({ cards: [{ id: "O", column: "cooking", nodes: [{ id: "n1", progress: {
    claimed: true, title: null, facts: ["Checks running"], pr: { number: 7, url: "https://github.com/a/b/pull/7" }, activity,
    steps: [{ text: "Read", status: "completed", note: null }, { text: "Fix", status, note }, { text: "Ready", status: "pending", note: null }],
  } }] }] }).cards[0]
  const active = { state: "active", count: 2, lastAt: 1, agents: [{ role: "cook-coder", title: "Write" }] }
  const text = (card, opts) => progressLines(card.nodes[0].progress, { asOf: 3_600_000, ...opts }).map((l) => l.text.trim())

  const card = list("in_progress", active)
  assert.deepEqual(text(card), [
    "✓ Read", "▶ Fix (working)", "2 agents working", "cook-coder: Write", "○ Ready",
    "PR #7 https://github.com/a/b/pull/7", "Checks running", "Steps written by the cook; the last one is checked.",
  ])
  assert.equal(currentStepLine(card), "▶ 1/3 Fix")
  assert.equal(countWorkingAgents([card, card]), 4)
  assert.deepEqual(text(card, { stale: true }).slice(1, 3), ["● Fix", "Activity unknown"])
  assert.equal(currentStepLine(card, { stale: true }), "● 1/3 Fix")

  const idle = list("in_progress", { state: "idle", count: 0, lastAt: 0, agents: [] })
  assert.equal(text(idle)[2], "No agent working right now (last activity 1h ago)")
  const failed = list("stopped", null, "Failed. Reason: no access")
  assert.deepEqual(text(failed).slice(1, 3), ["✗ Fix", "The work stopped before it finished. Head Chef will review what went wrong."])

  assert.equal(currentStepLine({ nodes: [{ id: "n1", progress: null }] }), null)
  assert.equal(showsBlockedFlag({ blocked: true, stage: "failed, needs you" }), false)
  assert.equal(showsBlockedFlag({ blocked: true, stage: "implementing" }), true)
})

test("an admin order lists only issue and milestone links", () => {
  const links = [
    { label: "Milestone #2", url: "https://github.com/a/b/milestone/2" },
    { label: "Elsewhere", url: "https://example.invalid/a/b/issues/2" },
  ]
  const [card] = normalizeSnapshot({ cards: [{ id: "O", column: "served", nodes: [{ id: "n1", progress: { claimed: false, steps: [{ text: "Checked on GitHub", status: "completed", note: null }], facts: [], links } }] }] }).cards
  const text = progressLines(card.nodes[0].progress, { asOf: 1 }).map((l) => l.text).join("\n")
  assert.match(text, /Milestone #2 https:\/\/github\.com\/a\/b\/milestone\/2/)
  assert.doesNotMatch(text, /Elsewhere/)
})
