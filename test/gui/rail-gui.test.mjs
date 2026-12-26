import test from "node:test"
import assert from "node:assert/strict"

import { setupRailWindow } from "../../src/gui/rail-window.ts"
import { RAIL_QUIET_MS } from "../../src/gui/contract.ts"
import {
  collectText,
  createMockGuiHost,
  createMockView,
  findAll,
  findByKey,
  flushMicrotasks,
} from "./helpers.mjs"

function makeSnapshot(overrides = {}) {
  const snap = {
    asOf: overrides.asOf ?? 1_700_000_000_000,
    settings: {
      servedRetentionHours: 24,
      autoRefreshSeconds: 15,
      showAgent: true,
      showElapsedTime: true,
      highlightApprovals: true,
      ...(overrides.settings ?? {}),
    },
    counts: {
      orders: 1,
      cooking: 1,
      served: 1,
      ...(overrides.counts ?? {}),
    },
    total: overrides.total ?? 3,
    cards: overrides.cards ?? [
      {
        id: "ORD-1",
        column: "orders",
        stage: "proposed",
        stations: ["core"],
        agent: "head-chef",
        createdAt: 1_699_999_700_000,
        updatedAt: 1_699_999_880_000,
        needsApproval: true,
        blocked: false,
        nodes: [{ id: "n1", station: "core", state: "pending-approval" }],
      },
      {
        id: "ORD-2",
        column: "cooking",
        stage: "implementing",
        stations: ["core", "web"],
        agent: "cook-coder",
        createdAt: 1_699_998_000_000,
        updatedAt: 1_699_999_940_000,
        needsApproval: false,
        blocked: true,
        nodes: [
          { id: "n1", station: "core", state: "done" },
          { id: "n2", station: "web", state: "blocked-ci" },
        ],
      },
      {
        id: "ORD-3",
        column: "served",
        stage: "merged",
        stations: ["web"],
        agent: null,
        createdAt: 1_699_990_000_000,
        updatedAt: 1_699_996_000_000,
        needsApproval: false,
        blocked: false,
        nodes: [{ id: "n1", station: "web", state: "done" }],
      },
    ],
  }
  if ("stations" in overrides) {
    snap.stations = overrides.stations
  }
  return snap
}

test("renders collapsible sidebar summary, 3-column Kanban, expandable nodes, and enforces read-only desktop-only contract", async () => {
  const nowMs = 1_700_000_002_000
  const host = createMockGuiHost({
    routedSession: { id: "s1", serverId: "local", directory: "/work/orchard" },
    rpcHandler: async () => ({ ok: true, status: 200, json: makeSnapshot() }),
  })

  setupRailWindow(host.ctx, host.ui, host.scheduler, { now: () => nowMs })
  await flushMicrotasks()

  // Verifies location-scoped RPC call
  assert.equal(host.rpcCalls.length, 1)
  assert.deepEqual(host.rpcCalls[0], {
    rpcId: "escoffier.rail",
    method: "snapshot",
    input: { query: "", offset: 0 },
    options: { directory: "/work/orchard", server: "local" },
  })

  // No mobile fallback on panel spec
  const panelSpec = host.contributions.panels.get("rail")
  assert.ok(panelSpec)
  assert.equal(panelSpec.mobile, undefined)

  const view = createMockView()
  assert.equal(
    panelSpec.render(view, {
      sessionId: "s1",
      directory: "/work/orchard",
      active: true,
      placement: "mobile",
      width: 390,
      height: 700,
    }),
    null,
  )

  // Sidebar summary renders counts, approval notice, blocked notice, and toggles collapsed
  const sidebarSpec = host.contributions.slots.get("sidebar")
  assert.ok(sidebarSpec)
  const sidebarTree = sidebarSpec.render(view, { server: "local", directory: "/work/orchard" })
  const sidebarTexts = collectText(sidebarTree)
  assert.ok(sidebarTexts.includes("Escoffier Rail"))
  assert.ok(sidebarTexts.includes("1 order awaiting approval"))
  assert.ok(sidebarTexts.includes("1 blocked order"))

  // Open Rail button opens the panel
  const openBtn = findByKey(sidebarTree, "rail-sidebar-open")
  assert.ok(openBtn)
  openBtn.props.onPress({})
  assert.deepEqual(host.openedPanels, ["rail"])

  // Collapse toggle persists to Store.Value("sidebar-collapsed")
  const collapsible = findByKey(sidebarTree, "escoffier-rail-sidebar-collapsible")
  assert.equal(collapsible.props.open, true)
  collapsible.props.onToggle({ open: false })
  const collapsedTree = sidebarSpec.render(view, { server: "local", directory: "/work/orchard" })
  assert.equal(findByKey(collapsedTree, "escoffier-rail-sidebar-collapsible").props.open, false)

  // Calm Option A desktop master-detail layout (Triage List + Order Inspector)
  const panelTree = panelSpec.render(view, {
    sessionId: "s1",
    directory: "/work/orchard",
    active: true,
    placement: "side",
    width: 900,
    height: 720,
  })

  assert.ok(findByKey(panelTree, "rail-split-board"))
  assert.ok(findByKey(panelTree, "rail-triage-list"))
  assert.ok(findByKey(panelTree, "rail-inspector"))
  assert.equal(findByKey(panelTree, "rail-inspector-back"), null)
  assert.equal(findByKey(panelTree, "rail-section-queued"), null)

  const panelTexts = collectText(panelTree)
  const hasText = (needle) => panelTexts.some((t) => t.includes(needle))
  assert.ok(hasText("ORD-1"))
  assert.ok(hasText("awaiting approval"))
  assert.ok(hasText("Approval"))
  assert.ok(hasText("ORD-2"))
  assert.ok(hasText("ORD-3"))
  assert.ok(hasText("served"))

  // Approval row uses warning border highlight and flat rows stay borderless otherwise
  const approvalRow = findByKey(panelTree, "rail-order-row-ORD-1")
  assert.equal(approvalRow.props.border, "status-warning")
  const servedRow = findByKey(panelTree, "rail-order-row-ORD-3")
  assert.equal(servedRow.props.borderWidth, 0)

  // Selecting ORD-2 updates the Order Inspector with its vertical task timeline (n1 done, n2 blocked-ci)
  findByKey(panelTree, "rail-order-row-ORD-2").props.onPress({})
  const ord2Tree = panelSpec.render(view, {
    sessionId: "s1",
    directory: "/work/orchard",
    active: true,
    placement: "side",
    width: 900,
    height: 720,
  })
  const inspector = findByKey(ord2Tree, "rail-inspector")
  assert.ok(findByKey(inspector, "rail-task-ORD-2::n1"))
  assert.ok(findByKey(inspector, "rail-task-ORD-2::n2"))
  const ord2n1Texts = collectText(findByKey(inspector, "rail-task-ORD-2::n1"))
  const ord2n2Texts = collectText(findByKey(inspector, "rail-task-ORD-2::n2"))
  assert.ok(ord2n1Texts.some((t) => t.includes("n1")))
  assert.ok(ord2n1Texts.includes("served"))
  assert.ok(ord2n2Texts.some((t) => t.includes("n2")))
  assert.ok(ord2n2Texts.includes("blocked-ci"))
  assert.ok(collectText(inspector).some((t) => t.includes("1 of 2 tasks done · 1 blocked")))

  // Read-only guarantee: no Approve / Dispatch / Cancel / Reject buttons exist
  const buttons = findAll(ord2Tree, (n) => n.type === "button")
  for (const btn of buttons) {
    assert.doesNotMatch(
      String(btn.props.text ?? ""),
      /approve|reject|cancel|dispatch|delete|mutate/i,
    )
  }

  // Responsive compact mode (< 660px): since ORD-2 is selected, Back returns to list and clicking re-opens detail
  const compactDetail = panelSpec.render(view, {
    sessionId: "s1",
    directory: "/work/orchard",
    active: true,
    placement: "side",
    width: 480,
    height: 720,
  })
  assert.ok(findByKey(compactDetail, "rail-compact-detail"))
  assert.ok(findByKey(compactDetail, "rail-inspector"))
  const backBtn = findByKey(compactDetail, "rail-inspector-back")
  assert.ok(backBtn)
  backBtn.props.onPress({})
  const backToList = panelSpec.render(view, {
    sessionId: "s1",
    directory: "/work/orchard",
    active: true,
    placement: "side",
    width: 480,
    height: 720,
  })
  assert.ok(findByKey(backToList, "rail-compact-board"))
  assert.equal(findByKey(backToList, "rail-inspector"), null)
  findByKey(backToList, "rail-order-row-ORD-2").props.onPress({})
  const reopenedDetail = panelSpec.render(view, {
    sessionId: "s1",
    directory: "/work/orchard",
    active: true,
    placement: "side",
    width: 480,
    height: 720,
  })
  assert.ok(findByKey(reopenedDetail, "rail-compact-detail"))
  assert.ok(findByKey(reopenedDetail, "rail-inspector"))

  host.dispose()
})

test("prevents cross-profile data leakage when switching locations and ignores late responses", async () => {
  const resolvers = new Map()
  const host = createMockGuiHost({
    routedSession: { id: "s-work", serverId: "work-srv", directory: "/work/secret-repo" },
    rpcHandler: (_rpcId, _method, _input, options) =>
      new Promise((resolve) => {
        resolvers.set(`${options.server}:${options.directory}`, resolve)
      }),
  })

  setupRailWindow(host.ctx, host.ui, host.scheduler)
  const panelSpec = host.contributions.panels.get("rail")
  const view = createMockView()

  // Switch to Home profile before Work RPC resolves
  host.setRoutedSession({ id: "s-home", serverId: "local", directory: "/home/hobby-repo" })

  // Resolve Work RPC first (stale/other profile)
  resolvers.get("work-srv:/work/secret-repo")({
    ok: true,
    status: 200,
    json: makeSnapshot({
      counts: { orders: 1, cooking: 0, served: 0 },
      total: 1,
      cards: [
        {
          id: "WORK-CONFIDENTIAL-9",
          column: "orders",
          stage: "queued",
          stations: ["corp"],
          agent: "work-agent",
          createdAt: 1_700_000_000_000,
          updatedAt: 1_700_000_000_000,
          needsApproval: true,
          blocked: false,
          nodes: [],
        },
      ],
    }),
  })
  await flushMicrotasks()

  // Home view must still be loading, NEVER showing WORK-CONFIDENTIAL-9
  const homeLoadingTree = panelSpec.render(view, {
    sessionId: "s-home",
    directory: "/home/hobby-repo",
    active: true,
    placement: "side",
    width: 900,
    height: 700,
  })
  assert.ok(findByKey(homeLoadingTree, "rail-loading"))
  assert.equal(collectText(homeLoadingTree).includes("WORK-CONFIDENTIAL-9"), false)

  // Now resolve Home RPC
  resolvers.get("local:/home/hobby-repo")({
    ok: true,
    status: 200,
    json: makeSnapshot({
      counts: { orders: 0, cooking: 1, served: 0 },
      total: 1,
      cards: [
        {
          id: "HOME-42",
          column: "cooking",
          stage: "building",
          stations: ["garden"],
          agent: "home-cook",
          createdAt: 1_700_000_000_000,
          updatedAt: 1_700_000_000_000,
          needsApproval: false,
          blocked: false,
          nodes: [],
        },
      ],
    }),
  })
  await flushMicrotasks()

  const homeReadyTree = panelSpec.render(view, {
    sessionId: "s-home",
    directory: "/home/hobby-repo",
    active: true,
    placement: "side",
    width: 900,
    height: 700,
  })
  const homeTexts = collectText(homeReadyTree)
  assert.ok(homeTexts.includes("HOME-42"))
  assert.equal(homeTexts.includes("WORK-CONFIDENTIAL-9"), false)

  host.dispose()
})

test("supports searchable history, 60/page pagination, and empty/error/stale states", async () => {
  let failNext = false
  let nowMs = 1_700_000_000_000

  const host = createMockGuiHost({
    routedSession: { id: "s1", serverId: "local", directory: "/home/kit" },
    rpcHandler: async (_rpcId, _method, input) => {
      if (failNext) {
        return { ok: false, status: 503, error: "Pass busy" }
      }
      if (input.query === "no-such-order") {
        return {
          ok: true,
          status: 200,
          json: makeSnapshot({ counts: { orders: 0, cooking: 0, served: 0 }, total: 0, cards: [] }),
        }
      }
      if (input.query === "*") {
        const pageCards = Array.from({ length: input.offset === 0 ? 60 : 15 }, (_, i) => ({
          id: `HIST-${input.offset + i + 1}`,
          column: "served",
          stage: "served",
          stations: ["kit"],
          agent: null,
          createdAt: nowMs - 10_000,
          updatedAt: nowMs - 5_000,
          needsApproval: false,
          blocked: false,
          nodes: [],
        }))
        return {
          ok: true,
          status: 200,
          json: makeSnapshot({
            asOf: nowMs,
            counts: { orders: 0, cooking: 0, served: 75 },
            total: 75,
            cards: pageCards,
          }),
        }
      }
      return {
        ok: true,
        status: 200,
        json: makeSnapshot({ asOf: nowMs }),
      }
    },
  })

  const { searchEditor } = setupRailWindow(host.ctx, host.ui, host.scheduler, { now: () => nowMs })
  await flushMicrotasks()

  const panelSpec = host.contributions.panels.get("rail")
  const view = createMockView()
  const renderPanel = () =>
    panelSpec.render(view, {
      sessionId: "s1",
      directory: "/home/kit",
      active: true,
      placement: "side",
      width: 900,
      height: 700,
    })

  // Switch to History mode -> query "*" offset 0
  const initialTree = renderPanel()
  findByKey(initialTree, "rail-mode-segmented").props.onChange({ value: "history" })
  await flushMicrotasks()
  assert.equal(searchEditor.Text(), "*")
  assert.deepEqual(host.rpcCalls.at(-1).input, { query: "*", offset: 0 })

  const page1Tree = renderPanel()
  assert.ok(collectText(page1Tree).includes("Showing 1–60 of 75"))
  assert.equal(findByKey(page1Tree, "rail-page-prev").props.disabled, true)
  assert.equal(findByKey(page1Tree, "rail-page-next").props.disabled, false)

  // Next page -> offset 60
  findByKey(page1Tree, "rail-page-next").props.onPress({})
  await flushMicrotasks()
  assert.deepEqual(host.rpcCalls.at(-1).input, { query: "*", offset: 60 })

  const page2Tree = renderPanel()
  assert.ok(collectText(page2Tree).includes("Showing 61–75 of 75"))
  assert.equal(findByKey(page2Tree, "rail-page-next").props.disabled, true)

  // Search with no results -> empty state with Back to Live button
  searchEditor.type("no-such-order")
  host.scheduler.advanceSeconds(0.3)
  await flushMicrotasks()
  assert.deepEqual(host.rpcCalls.at(-1).input, { query: "no-such-order", offset: 0 })

  const emptyTree = renderPanel()
  assert.ok(findByKey(emptyTree, "rail-empty"))
  findByKey(emptyTree, "rail-empty-live").props.onPress({})
  await flushMicrotasks()
  assert.equal(searchEditor.Text(), "")
  assert.deepEqual(host.rpcCalls.at(-1).input, { query: "", offset: 0 })

  // Failed refresh while cached data exists -> keeps cards and shows stale banner
  failNext = true
  findByKey(renderPanel(), "rail-refresh-btn").props.onPress({})
  await flushMicrotasks()
  const staleTree = renderPanel()
  assert.ok(findByKey(staleTree, "rail-status-banner"))
  assert.ok(collectText(staleTree).some((t) => t.includes("ORD-1")))

  host.dispose()
})

test("polls according to autoRefreshSeconds, pauses on blur, and cleans up timers and signals on dispose", async () => {
  const host = createMockGuiHost({
    routedSession: { id: "s1", serverId: "local", directory: "/home/kit" },
    rpcHandler: async () => ({
      ok: true,
      status: 200,
      json: makeSnapshot({ settings: { autoRefreshSeconds: 10 } }),
    }),
  })

  setupRailWindow(host.ctx, host.ui, host.scheduler)
  await flushMicrotasks()
  assert.equal(host.rpcCalls.length, 1)
  assert.equal(host.scheduler.pendingTimerCount(), 1)

  // Advance 10s -> triggers poll
  host.scheduler.advanceSeconds(10)
  await flushMicrotasks()
  assert.equal(host.rpcCalls.length, 2)
  assert.equal(host.scheduler.pendingTimerCount(), 1)

  // Window blur pauses polling
  host.setFocused(false)
  assert.equal(host.scheduler.pendingTimerCount(), 0)
  host.scheduler.advanceSeconds(30)
  await flushMicrotasks()
  assert.equal(host.rpcCalls.length, 2)

  // Dispose disconnects all signal listeners and leaves zero timers
  host.setFocused(true)
  await flushMicrotasks()
  host.dispose("reload")

  assert.equal(host.scheduler.pendingTimerCount(), 0)
  assert.deepEqual(host.signalCounts(), {
    serverConnected: 0,
    routedChanged: 0,
    serversChanged: 0,
    focusChanged: 0,
  })
})

test("respects display settings, disables polling at autoRefreshSeconds=0, handles initial error retry and no-workspace state", async () => {
  let attempt = 0
  const host = createMockGuiHost({
    routedSession: null,
    rpcHandler: async () => {
      attempt += 1
      if (attempt === 1) {
        return { ok: false, status: 500, error: "Pass unavailable" }
      }
      return {
        ok: true,
        status: 200,
        json: makeSnapshot({
          settings: {
            autoRefreshSeconds: 0,
            showAgent: false,
            showElapsedTime: false,
            highlightApprovals: false,
          },
        }),
      }
    },
  })

  setupRailWindow(host.ctx, host.ui, host.scheduler, { now: () => 1_700_000_005_000 })
  await flushMicrotasks()

  // No workspace -> zero RPC calls, clean empty workspace state
  assert.equal(host.rpcCalls.length, 0)
  const panelSpec = host.contributions.panels.get("rail")
  const view = createMockView()
  const noWsTree = panelSpec.render(view, {
    sessionId: "",
    directory: "",
    active: true,
    placement: "side",
    width: 900,
    height: 700,
  })
  assert.ok(findByKey(noWsTree, "rail-no-workspace"))

  // Command toggles panel
  host.contributions.commands.get("open").run()
  assert.deepEqual(host.toggledPanels, ["rail"])

  // Switch to workspace -> initial RPC fails -> renders error + Retry button
  host.setRoutedSession({ id: "s1", serverId: "local", directory: "/home/kit" })
  await flushMicrotasks()
  const errTree = panelSpec.render(view, {
    sessionId: "s1",
    directory: "/home/kit",
    active: true,
    placement: "side",
    width: 900,
    height: 700,
  })
  assert.ok(findByKey(errTree, "rail-error"))
  assert.ok(collectText(errTree).includes("Rail could not load the latest data. Try refreshing the board."))

  // Retry succeeds with display toggles off & autoRefreshSeconds = 0
  findByKey(errTree, "rail-error-retry").props.onPress({})
  await flushMicrotasks()

  assert.equal(host.scheduler.pendingTimerCount(), 0)
  const readyTree = panelSpec.render(view, {
    sessionId: "s1",
    directory: "/home/kit",
    active: true,
    placement: "side",
    width: 900,
    height: 700,
  })
  const texts = collectText(readyTree)
  assert.equal(texts.includes("Approval"), false)
  assert.equal(texts.some((t) => t.includes("head-chef")), false)
  assert.equal(findByKey(readyTree, "rail-order-row-ORD-1").props.borderWidth, 0)

  host.dispose()
})

test("regression: late response from location A does not cancel active polling timer for location B", async () => {
  let resolveA = null
  const host = createMockGuiHost({
    routedSession: { id: "s-a", serverId: "local", directory: "/repo/a" },
    rpcHandler: (_rpcId, _method, _input, options) => {
      if (options.directory === "/repo/a") {
        return new Promise((resolve) => {
          resolveA = resolve
        })
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        json: makeSnapshot({ settings: { autoRefreshSeconds: 10 } }),
      })
    },
  })

  setupRailWindow(host.ctx, host.ui, host.scheduler)
  assert.ok(resolveA)

  // Switch to B and let B finish and schedule its 10s poll timer
  host.setRoutedSession({ id: "s-b", serverId: "local", directory: "/repo/b" })
  await flushMicrotasks()
  assert.equal(host.scheduler.pendingTimerCount(), 1)
  const callsBeforeLateA = host.rpcCalls.length

  // Late response for A arrives while B is active -> must NOT cancel B's poll timer
  resolveA({
    ok: true,
    status: 200,
    json: makeSnapshot({ settings: { autoRefreshSeconds: 10 } }),
  })
  await flushMicrotasks()
  assert.equal(host.scheduler.pendingTimerCount(), 1)

  // Advancing 10s still polls B
  host.scheduler.advanceSeconds(10)
  await flushMicrotasks()
  assert.equal(host.rpcCalls.length, callsBeforeLateA + 1)
  assert.equal(host.rpcCalls.at(-1).options.directory, "/repo/b")

  host.dispose()
})

test("regression: switching away during search debounce refetches pending query on return and never shows old snapshot", async () => {
  const host = createMockGuiHost({
    routedSession: { id: "s-a", serverId: "local", directory: "/repo/a" },
    rpcHandler: async (_rpcId, _method, input, options) => {
      if (options.directory === "/repo/b") {
        return {
          ok: true,
          status: 200,
          json: makeSnapshot({
            counts: { orders: 1, cooking: 0, served: 0 },
            total: 1,
            cards: [
              {
                id: "CARD-B",
                column: "orders",
                stage: "queued",
                stations: ["b"],
                agent: null,
                createdAt: 1_700_000_000_000,
                updatedAt: 1_700_000_000_000,
                needsApproval: false,
                blocked: false,
                nodes: [],
              },
            ],
          }),
        }
      }
      if (input.query === "orchard") {
        return {
          ok: true,
          status: 200,
          json: makeSnapshot({
            counts: { orders: 1, cooking: 0, served: 0 },
            total: 1,
            cards: [
              {
                id: "MATCH-ORCHARD",
                column: "orders",
                stage: "queued",
                stations: ["core"],
                agent: null,
                createdAt: 1_700_000_000_000,
                updatedAt: 1_700_000_000_000,
                needsApproval: false,
                blocked: false,
                nodes: [],
              },
            ],
          }),
        }
      }
      return {
        ok: true,
        status: 200,
        json: makeSnapshot({
          counts: { orders: 1, cooking: 0, served: 0 },
          total: 1,
          cards: [
            {
              id: "LIVE-A",
              column: "orders",
              stage: "queued",
              stations: ["core"],
              agent: null,
              createdAt: 1_700_000_000_000,
              updatedAt: 1_700_000_000_000,
              needsApproval: false,
              blocked: false,
              nodes: [],
            },
          ],
        }),
      }
    },
  })

  const { searchEditor } = setupRailWindow(host.ctx, host.ui, host.scheduler)
  await flushMicrotasks()

  const panelSpec = host.contributions.panels.get("rail")
  const view = createMockView()
  const renderA = () =>
    panelSpec.render(view, {
      sessionId: "s-a",
      directory: "/repo/a",
      active: true,
      placement: "side",
      width: 900,
      height: 700,
    })

  assert.ok(collectText(renderA()).includes("LIVE-A"))

  // Type a search query (debounce active, not yet fired)
  searchEditor.type("orchard")
  const duringDebounce = renderA()
  assert.ok(findByKey(duringDebounce, "rail-loading"))
  assert.equal(collectText(duringDebounce).includes("LIVE-A"), false)

  // Switch away to B before debounce fires, then switch back to A
  host.setRoutedSession({ id: "s-b", serverId: "local", directory: "/repo/b" })
  await flushMicrotasks()
  host.setRoutedSession({ id: "s-a", serverId: "local", directory: "/repo/a" })
  await flushMicrotasks()

  // Must have refetched query="orchard" for /repo/a on return
  const lastCall = host.rpcCalls.at(-1)
  assert.equal(lastCall.options.directory, "/repo/a")
  assert.deepEqual(lastCall.input, { query: "orchard", offset: 0 })

  const afterReturn = renderA()
  assert.ok(collectText(afterReturn).includes("MATCH-ORCHARD"))
  assert.equal(collectText(afterReturn).includes("LIVE-A"), false)

  host.dispose()
})

test("regression: sidebar labels page-local approval/blocked counts when paginated and avoids false all-clear", async () => {
  let pageWithIssues = true
  const host = createMockGuiHost({
    routedSession: { id: "s1", serverId: "local", directory: "/home/kit" },
    rpcHandler: async () => {
      const cards = Array.from({ length: 60 }, (_, i) => ({
        id: `ORD-${i + 1}`,
        column: "orders",
        stage: "queued",
        stations: ["core"],
        agent: null,
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
        needsApproval: pageWithIssues && i === 0,
        blocked: pageWithIssues && i === 1,
        nodes: [],
      }))
      return {
        ok: true,
        status: 200,
        json: makeSnapshot({
          counts: { orders: 75, cooking: 0, served: 0 },
          total: 75,
          cards,
        }),
      }
    },
  })

  setupRailWindow(host.ctx, host.ui, host.scheduler)
  await flushMicrotasks()

  const sidebarSpec = host.contributions.slots.get("sidebar")
  const view = createMockView()

  // Paginated with approval + blocked on current page
  const treeWithIssues = sidebarSpec.render(view, { server: "local", directory: "/home/kit" })
  const textsWithIssues = collectText(treeWithIssues)
  assert.ok(textsWithIssues.includes("1 on page"))
  assert.ok(textsWithIssues.includes("1 awaiting approval (this page)"))
  assert.ok(textsWithIssues.includes("1 blocked (this page)"))
  assert.ok(findByKey(treeWithIssues, "rail-sidebar-page-scope"))
  assert.ok(
    textsWithIssues.includes("Page 1–60 of 75 · approval/blocked counts are page-local"),
  )

  // Paginated with zero approvals/blocks on current page -> still warns page-local (no false all-clear)
  pageWithIssues = false
  findByKey(treeWithIssues, "rail-sidebar-refresh").props.onPress({})
  await flushMicrotasks()

  const treeCleanPage = sidebarSpec.render(view, { server: "local", directory: "/home/kit" })
  assert.ok(findByKey(treeCleanPage, "rail-sidebar-page-scope"))
  assert.ok(
    collectText(treeCleanPage).includes(
      "Page 1–60 of 75 · approval/blocked counts are page-local",
    ),
  )

  host.dispose()
})

test("regression: sidebar explicitly labels History and Search modes so filtered counts are never shown as live", async () => {
  const host = createMockGuiHost({
    routedSession: { id: "s1", serverId: "local", directory: "/home/kit" },
    rpcHandler: async (_rpcId, _method, input) => {
      if (input.query === "*") {
        return {
          ok: true,
          status: 200,
          json: makeSnapshot({
            counts: { orders: 10, cooking: 2, served: 40 },
            total: 52,
            cards: [
              {
                id: "HIST-1",
                column: "served",
                stage: "served",
                stations: ["core"],
                agent: null,
                createdAt: 1_700_000_000_000,
                updatedAt: 1_700_000_000_000,
                needsApproval: false,
                blocked: false,
                nodes: [],
              },
            ],
          }),
        }
      }
      if (input.query === "orchard") {
        return {
          ok: true,
          status: 200,
          json: makeSnapshot({
            counts: { orders: 1, cooking: 0, served: 2 },
            total: 3,
            cards: [
              {
                id: "ORD-ORCHARD",
                column: "orders",
                stage: "queued",
                stations: ["core"],
                agent: null,
                createdAt: 1_700_000_000_000,
                updatedAt: 1_700_000_000_000,
                needsApproval: false,
                blocked: false,
                nodes: [],
              },
            ],
          }),
        }
      }
      return { ok: true, status: 200, json: makeSnapshot() }
    },
  })

  const { searchEditor } = setupRailWindow(host.ctx, host.ui, host.scheduler)
  await flushMicrotasks()

  const sidebarSpec = host.contributions.slots.get("sidebar")
  const panelSpec = host.contributions.panels.get("rail")
  const view = createMockView()

  // Live mode has standard title and no filter scope note
  const liveSidebar = sidebarSpec.render(view, { server: "local", directory: "/home/kit" })
  assert.equal(
    findByKey(liveSidebar, "escoffier-rail-sidebar-collapsible").props.title,
    "Escoffier Rail",
  )
  assert.equal(findByKey(liveSidebar, "rail-sidebar-filter-scope"), null)

  // History mode explicitly labels header and counts
  const panelTree = panelSpec.render(view, {
    sessionId: "s1",
    directory: "/home/kit",
    active: true,
    placement: "side",
    width: 900,
    height: 700,
  })
  findByKey(panelTree, "rail-mode-segmented").props.onChange({ value: "history" })
  await flushMicrotasks()

  const historySidebar = sidebarSpec.render(view, { server: "local", directory: "/home/kit" })
  const historyCollapsible = findByKey(historySidebar, "escoffier-rail-sidebar-collapsible")
  assert.equal(historyCollapsible.props.title, "Escoffier Rail (History)")
  assert.equal(historyCollapsible.props.badge, "52 matched")
  assert.ok(findByKey(historySidebar, "rail-sidebar-filter-scope"))
  assert.ok(
    collectText(historySidebar).includes("History view · counts reflect history, not live board"),
  )

  // Text search mode explicitly labels header and counts
  searchEditor.submit("orchard")
  await flushMicrotasks()

  const searchSidebar = sidebarSpec.render(view, { server: "local", directory: "/home/kit" })
  const searchCollapsible = findByKey(searchSidebar, "escoffier-rail-sidebar-collapsible")
  assert.equal(searchCollapsible.props.title, "Escoffier Rail (Filtered)")
  assert.equal(searchCollapsible.props.badge, "3 matched")
  assert.ok(
    collectText(searchSidebar).includes(
      'Filtered by "orchard" · counts reflect search, not live board',
    ),
  )

  host.dispose()
})

test("regression: failed initial and filtered requests show error + Retry (never Updating or stale unrelated cards) and recover on retry", async () => {
  let initialAttempts = 0
  let searchAttempts = 0

  const host = createMockGuiHost({
    routedSession: { id: "s1", serverId: "local", directory: "/home/kit" },
    rpcHandler: async (_rpcId, _method, input) => {
      if (input.query === "") {
        initialAttempts += 1
        if (initialAttempts === 1) {
          return { ok: false, status: 503, error: "Initial pass down at /tmp/file.js:42 ses_technical" }
        }
        return {
          ok: true,
          status: 200,
          json: makeSnapshot({
            counts: { orders: 1, cooking: 0, served: 0 },
            total: 1,
            cards: [
              {
                id: "LIVE-ONLY-1",
                column: "orders",
                stage: "queued",
                stations: ["core"],
                agent: null,
                createdAt: 1_700_000_000_000,
                updatedAt: 1_700_000_000_000,
                needsApproval: false,
                blocked: false,
                nodes: [],
              },
            ],
          }),
        }
      }
      if (input.query === "needle") {
        searchAttempts += 1
        if (searchAttempts === 1) {
          return { ok: false, status: 504, error: "Search timeout" }
        }
        return {
          ok: true,
          status: 200,
          json: makeSnapshot({
            counts: { orders: 0, cooking: 1, served: 0 },
            total: 1,
            cards: [
              {
                id: "NEEDLE-99",
                column: "cooking",
                stage: "implementing",
                stations: ["core"],
                agent: null,
                createdAt: 1_700_000_000_000,
                updatedAt: 1_700_000_000_000,
                needsApproval: false,
                blocked: false,
                nodes: [],
              },
            ],
          }),
        }
      }
      return { ok: true, status: 200, json: makeSnapshot() }
    },
  })

  const { searchEditor } = setupRailWindow(host.ctx, host.ui, host.scheduler)
  await flushMicrotasks()

  const sidebarSpec = host.contributions.slots.get("sidebar")
  const panelSpec = host.contributions.panels.get("rail")
  const view = createMockView()
  const renderSidebar = () => sidebarSpec.render(view, { server: "local", directory: "/home/kit" })
  const renderPanel = () =>
    panelSpec.render(view, {
      sessionId: "s1",
      directory: "/home/kit",
      active: true,
      placement: "side",
      width: 900,
      height: 700,
    })

  // 1. Initial failure -> both sidebar and panel show error + Retry (NOT loading/updating)
  const initSidebarErr = renderSidebar()
  assert.equal(findByKey(initSidebarErr, "rail-sidebar-loading"), null)
  assert.ok(findByKey(initSidebarErr, "rail-sidebar-error"))
  assert.ok(collectText(initSidebarErr).includes("Rail could not load the latest data. Try refreshing the board."))

  const initPanelErr = renderPanel()
  assert.equal(findByKey(initPanelErr, "rail-loading"), null)
  assert.ok(findByKey(initPanelErr, "rail-error"))
  assert.ok(collectText(initPanelErr).includes("Rail could not load the latest data. Try refreshing the board."))

  assert.doesNotMatch(collectText(initPanelErr).join(" "), /file.js|ses_technical/)

  // Retry from sidebar recovers and loads LIVE-ONLY-1
  findByKey(initSidebarErr, "rail-sidebar-retry").props.onPress({})
  await flushMicrotasks()
  assert.ok(collectText(renderPanel()).includes("LIVE-ONLY-1"))

  // 2. Filtered search failure while live snapshot exists -> show error + Retry, NOT Updating, NOT LIVE-ONLY-1
  searchEditor.submit("needle")
  await flushMicrotasks()

  const searchSidebarErr = renderSidebar()
  assert.equal(findByKey(searchSidebarErr, "rail-sidebar-loading"), null)
  assert.ok(findByKey(searchSidebarErr, "rail-sidebar-error"))
  assert.ok(collectText(searchSidebarErr).includes("Rail could not load the latest data. Try refreshing the board."))
  assert.equal(collectText(searchSidebarErr).includes("Updating rail…"), false)

  const searchPanelErr = renderPanel()
  assert.equal(findByKey(searchPanelErr, "rail-loading"), null)
  assert.ok(findByKey(searchPanelErr, "rail-error"))
  assert.ok(collectText(searchPanelErr).includes("Rail could not load the latest data. Try refreshing the board."))
  assert.equal(collectText(searchPanelErr).includes("LIVE-ONLY-1"), false)

  // Retry from panel recovers and shows NEEDLE-99
  findByKey(searchPanelErr, "rail-error-retry").props.onPress({})
  await flushMicrotasks()

  const recoveredPanel = renderPanel()
  assert.equal(findByKey(recoveredPanel, "rail-error"), null)
  assert.ok(collectText(recoveredPanel).includes("NEEDLE-99"))
  assert.equal(collectText(recoveredPanel).includes("LIVE-ONLY-1"), false)

  const recoveredSidebar = renderSidebar()
  assert.equal(findByKey(recoveredSidebar, "rail-sidebar-error"), null)
  assert.ok(collectText(recoveredSidebar).includes("1 matched"))

  host.dispose()
})

test("renders live Stations view with ALL registered stations (idle + active), capacity pips, unknown/unassigned/stale/offline states, and preserves board search/history", async () => {
  let nowMs = 1_700_000_005_000
  let snapshotPayload = makeSnapshot({
    asOf: 1_700_000_000_000,
    stations: [
      {
        id: "core",
        status: "cooking",
        agent: "chef-core",
        capacity: 2,
        activeCount: 2,
        queuedCount: 1,
        needsApproval: false,
        blocked: false,
        active: [
          {
            orderId: "ORD-10",
            nodeId: "n1",
            status: "running",
            agent: "chef-core",
            updatedAt: 1_699_999_940_000,
            needsApproval: false,
            blocked: false,
          },
          {
            orderId: "ORD-11",
            nodeId: "n2",
            status: "leased",
            agent: "chef-core",
            updatedAt: null,
            needsApproval: false,
            blocked: false,
          },
        ],
      },
      {
        id: "held-line",
        status: "held",
        agent: null,
        capacity: null,
        activeCount: 1,
        queuedCount: 0,
        needsApproval: true,
        blocked: false,
        active: [
          {
            orderId: "ORD-12",
            nodeId: "n1",
            status: "held",
            agent: null,
            updatedAt: 1_699_999_800_000,
            needsApproval: true,
            blocked: false,
          },
        ],
      },
      {
        id: "pastry",
        status: "idle",
        agent: null,
        capacity: 3,
        activeCount: 0,
        queuedCount: 0,
        needsApproval: false,
        blocked: false,
        active: [],
      },
    ],
  })

  const host = createMockGuiHost({
    routedSession: { id: "s1", serverId: "local", directory: "/home/kitchen" },
    rpcHandler: async () => ({ ok: true, status: 200, json: snapshotPayload }),
  })

  const { searchEditor } = setupRailWindow(host.ctx, host.ui, host.scheduler, { now: () => nowMs })
  await flushMicrotasks()

  const sidebarSpec = host.contributions.slots.get("sidebar")
  const panelSpec = host.contributions.panels.get("rail")
  const view = createMockView()
  const renderPanel = (width = 900) =>
    panelSpec.render(view, {
      sessionId: "s1",
      directory: "/home/kitchen",
      active: true,
      placement: "side",
      width,
      height: 720,
    })

  // Sidebar displays Pass-scoped station summary and quick Stations button
  const sidebarTree = sidebarSpec.render(view, { server: "local", directory: "/home/kitchen" })
  const sidebarTexts = collectText(sidebarTree)
  assert.ok(sidebarTexts.some((t) => t.includes("Pass stations: 1 cooking · 1 Pass idle")))
  const openStationsBtn = findByKey(sidebarTree, "rail-sidebar-open-stations")
  assert.ok(openStationsBtn)

  // First perform a board search so we can verify Board <-> Stations preserves search state
  searchEditor.submit("ORD-1")
  await flushMicrotasks()
  assert.equal(host.rpcCalls.at(-1).input.query, "ORD-1")

  // Switch to Stations tab via sidebar button
  openStationsBtn.props.onPress({})
  assert.deepEqual(host.openedPanels, ["rail"])

  const wideStations = renderPanel(900)
  assert.ok(findByKey(wideStations, "rail-stations-view"))
  assert.ok(findByKey(wideStations, "rail-stations-scope"))
  assert.ok(findByKey(wideStations, "rail-stations-row-0"), "wide layout uses 2-column grid")
  assert.ok(findByKey(wideStations, "rail-station-summary-registered"))
  assert.ok(findByKey(wideStations, "rail-station-summary-cooking"))
  assert.ok(findByKey(wideStations, "rail-station-summary-idle"))
  assert.ok(findByKey(wideStations, "rail-station-summary-held"))

  // Verify view tabs, Pass-reservation scope labeling, order-updated timestamp labels, and unknown vs hidden agent distinction
  const viewTabs = findByKey(wideStations, "rail-view-tabs")
  assert.ok(viewTabs)
  assert.equal(viewTabs.props.value, "stations")
  assert.equal(
    viewTabs.props.items.find((item) => item.id === "stations")?.label,
    "Stations (3)",
  )

  const texts = collectText(wideStations)
  assert.ok(
    texts.some((t) =>
      t.includes("Pass reservations only — occupancy and Pass-idle status reflect Pass ledger reservations, not board-wide availability."),
    ),
  )
  assert.ok(texts.includes("Pass · Live 15s · Read-only"))
  assert.ok(texts.includes("core"))
  assert.ok(texts.includes("Agent: chef-core"))
  assert.ok(texts.includes("2/2 Pass"))
  assert.ok(texts.includes("At Pass cap"))
  assert.ok(texts.includes("ORD-10"))
  assert.ok(texts.includes("Last news 1m ago"))
  assert.ok(texts.includes("ORD-11"))
  assert.ok(texts.includes("Order update unknown"))
  assert.ok(texts.includes("held-line"))
  assert.ok(texts.includes("1 in Pass · Cap unknown"))
  assert.ok(texts.includes("Agent unknown"))
  assert.ok(texts.includes("pastry"))
  assert.ok(texts.includes("Pass idle"))
  assert.ok(texts.includes("No Pass reservations"))
  assert.ok(texts.includes("Updated 5s ago"))
  // Must never claim board-wide availability, unassigned certainty, or bare assignment elapsed time
  assert.equal(texts.some((t) => /burner clear|unassigned|time unknown/i.test(t)), false)
  assert.equal(texts.includes("Full"), false)
  assert.equal(texts.includes("1m"), false)
  assert.ok(findByKey(wideStations, "rail-station-emblem-core"))
  assert.ok(findByKey(wideStations, "rail-station-pip-core-0"))
  assert.ok(findByKey(wideStations, "rail-station-pip-core-1"))

  // Freshness label refreshes when clock advances even before stale threshold
  nowMs = 1_700_000_012_000
  const tickedStations = renderPanel(900)
  assert.ok(collectText(tickedStations).includes("Updated 12s ago"))
  assert.equal(findByKey(tickedStations, "rail-status-banner"), null)

  // Accessible labels on station cards and capacity indicators reflect Pass scope and agent status
  const coreCard = findByKey(wideStations, "rail-station-card-core")
  assert.match(
    coreCard.props.label,
    /Station core, Cooking, agent chef-core, Pass reservations 2 of 2 capacity/,
  )
  const heldCard = findByKey(wideStations, "rail-station-card-held-line")
  assert.match(
    heldCard.props.label,
    /Station held-line, Held, agent unknown, Pass reservations 1, capacity unknown/,
  )
  const capRow = findByKey(wideStations, "rail-station-cap-core")
  assert.equal(capRow.props.label, "Pass reservations 2 of 2 capacity")

  // Strictly read-only: zero mutating action buttons in Stations view
  for (const btn of findAll(wideStations, (n) => n.type === "button")) {
    assert.doesNotMatch(String(btn.props.text ?? ""), /approve|reject|cancel|dispatch|delete|kill|restart/i)
  }

  // Filter to Pass idle only -> shows only pastry; switch back to All
  const filterCtrl = findByKey(wideStations, "rail-stations-filter")
  filterCtrl.props.onChange({ value: "idle" })
  const idleOnly = renderPanel(900)
  assert.ok(findByKey(idleOnly, "rail-station-card-pastry"))
  assert.equal(findByKey(idleOnly, "rail-station-card-core"), null)

  // Compact layout (< 660px) stacks cards in single column (no 2-col row wrapper)
  const compactStations = renderPanel(480)
  assert.equal(findByKey(compactStations, "rail-stations-row-0"), null)
  assert.ok(findByKey(compactStations, "rail-station-card-pastry"))

  // Stale & offline banner appears on Stations tab using shared freshness clock
  nowMs = 1_700_000_060_000
  const staleStations = renderPanel(900)
  assert.ok(findByKey(staleStations, "rail-status-banner"))
  assert.ok(collectText(staleStations).includes("Snapshot may be stale."))
  assert.ok(collectText(staleStations).includes("Pass · Stale · Read-only"))

  host.setLive(false)
  const offlineStations = renderPanel(900)
  assert.ok(collectText(offlineStations).some((t) => t.includes("Server offline")))
  assert.ok(collectText(offlineStations).includes("Pass · Offline · Read-only"))
  host.setLive(true)

  // Refresh button reuses existing Rail refresh
  const callsBefore = host.rpcCalls.length
  nowMs = 1_700_000_061_000
  snapshotPayload = makeSnapshot({ asOf: nowMs, stations: [] })
  findByKey(staleStations, "rail-refresh-btn").props.onPress({})
  await flushMicrotasks()
  assert.equal(host.rpcCalls.length, callsBefore + 1)

  // Empty stations array renders explicit empty state (distinct from unknown)
  const emptyStations = renderPanel(900)
  assert.ok(findByKey(emptyStations, "rail-stations-empty"))
  assert.ok(collectText(emptyStations).includes("No stations registered"))

  // Missing stations field renders explicit unknown state
  snapshotPayload = makeSnapshot({ asOf: nowMs })
  delete snapshotPayload.stations
  findByKey(emptyStations, "rail-refresh-btn").props.onPress({})
  await flushMicrotasks()
  const unknownStations = renderPanel(900)
  assert.ok(findByKey(unknownStations, "rail-stations-unknown"))
  assert.ok(collectText(unknownStations).includes("Station inventory unknown"))

  // Clicking an active assignment on Stations jumps straight to that order on the Board Inspector
  findByKey(wideStations, "rail-station-assignment-core-ORD-10-n1").props.onPress({})
  const jumpedBoard = renderPanel(900)
  assert.ok(findByKey(jumpedBoard, "rail-split-board"))
  findByKey(jumpedBoard, "rail-view-tabs").props.onChange({ value: "stations" })

  // Switching back to Board tab preserves previous search query "ORD-1"
  findByKey(unknownStations, "rail-view-tabs").props.onChange({ value: "board" })
  const backToBoard = renderPanel(900)
  assert.ok(findByKey(backToBoard, "rail-split-board"))
  assert.equal(searchEditor.Text(), "ORD-1")

  host.dispose()
})

test("Stations tab isolates Home and Work station inventories and per-location tab/filter state", async () => {
  const host = createMockGuiHost({
    routedSession: { id: "s-work", serverId: "work-srv", directory: "/work/hq" },
    rpcHandler: async (_rpcId, _method, _input, options) => {
      if (options.directory === "/work/hq") {
        return {
          ok: true,
          status: 200,
          json: makeSnapshot({
            stations: [
              {
                id: "work-billing",
                status: "cooking",
                agent: "chef-work",
                capacity: 2,
                activeCount: 1,
                queuedCount: 0,
                needsApproval: false,
                blocked: false,
                active: [
                  {
                    orderId: "WORK-77",
                    nodeId: "n1",
                    status: "running",
                    agent: "chef-work",
                    updatedAt: 1_700_000_000_000,
                    needsApproval: false,
                    blocked: false,
                  },
                ],
              },
            ],
          }),
        }
      }
      return {
        ok: true,
        status: 200,
        json: makeSnapshot({
          stations: [
            {
              id: "home-garden",
              status: "idle",
              agent: null,
              capacity: 1,
              activeCount: 0,
              queuedCount: 0,
              needsApproval: false,
              blocked: false,
              active: [],
            },
          ],
        }),
      }
    },
  })

  setupRailWindow(host.ctx, host.ui, host.scheduler)
  await flushMicrotasks()

  const panelSpec = host.contributions.panels.get("rail")
  const view = createMockView()

  // Open Stations tab in Work
  const workBoard = panelSpec.render(view, {
    sessionId: "s-work",
    directory: "/work/hq",
    active: true,
    placement: "side",
    width: 900,
    height: 700,
  })
  findByKey(workBoard, "rail-view-tabs").props.onChange({ value: "stations" })
  const workStations = panelSpec.render(view, {
    sessionId: "s-work",
    directory: "/work/hq",
    active: true,
    placement: "side",
    width: 900,
    height: 700,
  })
  assert.ok(collectText(workStations).includes("work-billing"))
  assert.ok(collectText(workStations).includes("WORK-77"))
  assert.equal(collectText(workStations).includes("home-garden"), false)

  // Switch to Home -> defaults to Board tab (per-location tab state), and its Stations tab shows ONLY home-garden
  host.setRoutedSession({ id: "s-home", serverId: "local", directory: "/home/hq" })
  await flushMicrotasks()

  const homeBoard = panelSpec.render(view, {
    sessionId: "s-home",
    directory: "/home/hq",
    active: true,
    placement: "side",
    width: 900,
    height: 700,
  })
  assert.ok(findByKey(homeBoard, "rail-split-board"))
  findByKey(homeBoard, "rail-view-tabs").props.onChange({ value: "stations" })

  const homeStations = panelSpec.render(view, {
    sessionId: "s-home",
    directory: "/home/hq",
    active: true,
    placement: "side",
    width: 900,
    height: 700,
  })
  const homeTexts = collectText(homeStations)
  assert.ok(homeTexts.includes("home-garden"))
  assert.equal(homeTexts.includes("work-billing"), false)
  assert.equal(homeTexts.includes("WORK-77"), false)

  host.dispose()
})

test("Stations tab supports stations command, queued/blocked/overflow states, display settings, and ignores board search debounce staleness", async () => {
  const nowMs = 1_700_000_005_000
  let settingsOverrides = {}
  const host = createMockGuiHost({
    routedSession: { id: "s1", serverId: "local", directory: "/home/kitchen" },
    rpcHandler: async () => ({
      ok: true,
      status: 200,
      json: makeSnapshot({
        asOf: 1_700_000_000_000,
        settings: settingsOverrides,
        stations: [
          {
            id: "grill",
            status: "blocked",
            agent: "chef-grill",
            capacity: 4,
            activeCount: 3,
            queuedCount: 0,
            needsApproval: true,
            blocked: true,
            active: [
              {
                orderId: "ORD-50",
                nodeId: "n1",
                status: "failed",
                agent: "chef-grill",
                updatedAt: 1_699_999_940_000,
                needsApproval: true,
                blocked: true,
              },
            ],
          },
          {
            id: "prep",
            status: "queued",
            agent: "cook-prep",
            capacity: 2,
            activeCount: 0,
            queuedCount: 2,
            needsApproval: false,
            blocked: false,
            active: [],
          },
          {
            id: "sauces",
            status: "idle",
            agent: null,
            capacity: 1,
            activeCount: 0,
            queuedCount: 0,
            needsApproval: false,
            blocked: false,
            active: [],
          },
        ],
      }),
    }),
  })

  const { searchEditor } = setupRailWindow(host.ctx, host.ui, host.scheduler, { now: () => nowMs })
  await flushMicrotasks()

  const panelSpec = host.contributions.panels.get("rail")
  const view = createMockView()
  const renderPanel = () =>
    panelSpec.render(view, {
      sessionId: "s1",
      directory: "/home/kitchen",
      active: true,
      placement: "side",
      width: 900,
      height: 700,
    })

  // Open Stations via dedicated command
  host.contributions.commands.get("stations").run()
  assert.deepEqual(host.openedPanels, ["rail"])

  const stationsTree = renderPanel()
  assert.ok(findByKey(stationsTree, "rail-station-summary-queued"))
  assert.ok(findByKey(stationsTree, "rail-station-summary-blocked"))
  assert.ok(findByKey(stationsTree, "rail-station-more-grill"))
  const texts = collectText(stationsTree)
  assert.ok(texts.includes("+2 more Pass reservations"))
  assert.ok(texts.includes("Queued in Pass · 2 nodes waiting"))
  assert.ok(texts.includes("Order updated 1m ago"))
  assert.ok(texts.includes("Agent: chef-grill"))
  assert.ok(texts.includes("Agent unknown"))
  assert.equal(texts.includes("Agent hidden"), false)

  // Typing in board search (pending debounce) must NOT mark Stations tab stale
  searchEditor.type("pending-query")
  const duringBoardDebounce = renderPanel()
  assert.equal(findByKey(duringBoardDebounce, "rail-status-banner"), null)
  assert.ok(collectText(duringBoardDebounce).includes("Pass · Live 15s · Read-only"))

  // Display settings off + manual refresh: showAgent:false must hide agents across Stations and Board, showing "Agent hidden" (not unknown/unassigned)
  settingsOverrides = {
    autoRefreshSeconds: 0,
    showAgent: false,
    showElapsedTime: false,
    highlightApprovals: false,
  }
  findByKey(duringBoardDebounce, "rail-refresh-btn").props.onPress({})
  await flushMicrotasks()

  const minimalTree = renderPanel()
  const minimalTexts = collectText(minimalTree)
  assert.ok(minimalTexts.includes("Pass · Manual · Read-only"))
  assert.ok(minimalTexts.includes("Agent hidden"))
  assert.equal(minimalTexts.includes("Agent unknown"), false)
  assert.equal(minimalTexts.some((t) => /unassigned/i.test(t)), false)
  assert.equal(minimalTexts.some((t) => t.includes("chef-grill")), false)
  assert.equal(minimalTexts.some((t) => t.includes("cook-prep")), false)
  assert.equal(minimalTexts.includes("Approval"), false)
  assert.equal(minimalTexts.some((t) => t.includes("Order updated")), false)
  assert.match(findByKey(minimalTree, "rail-station-card-grill").props.label, /agent hidden/)
  assert.equal(
    findByKey(minimalTree, "rail-station-card-grill").props.label.includes("chef-grill"),
    false,
  )

  // Board tab also respects showAgent:false
  findByKey(minimalTree, "rail-view-tabs").props.onChange({ value: "board" })
  const minimalBoard = renderPanel()
  const minimalBoardTexts = collectText(minimalBoard)
  assert.equal(minimalBoardTexts.some((t) => t.includes("head-chef")), false)
  assert.equal(minimalBoardTexts.some((t) => t.includes("cook-coder")), false)

  host.dispose()
})

test("regression: queued-only stations label 'in Pass' (not 'reserved') and 256+ station cap shows bounded inventory warnings", async () => {
  let stationList = [
    {
      id: "prep-a",
      status: "queued",
      agent: null,
      capacity: 2,
      activeCount: 0,
      queuedCount: 1,
      needsApproval: false,
      blocked: false,
      active: [],
    },
    {
      id: "prep-b",
      status: "queued",
      agent: null,
      capacity: 2,
      activeCount: 0,
      queuedCount: 2,
      needsApproval: false,
      blocked: false,
      active: [],
    },
    {
      id: "pastry",
      status: "idle",
      agent: null,
      capacity: 1,
      activeCount: 0,
      queuedCount: 0,
      needsApproval: false,
      blocked: false,
      active: [],
    },
  ]

  const host = createMockGuiHost({
    routedSession: { id: "s1", serverId: "local", directory: "/home/kitchen" },
    rpcHandler: async () => ({
      ok: true,
      status: 200,
      json: makeSnapshot({ stations: stationList }),
    }),
  })

  setupRailWindow(host.ctx, host.ui, host.scheduler)
  await flushMicrotasks()

  const sidebarSpec = host.contributions.slots.get("sidebar")
  const panelSpec = host.contributions.panels.get("rail")
  const view = createMockView()
  const renderSidebar = () => sidebarSpec.render(view, { server: "local", directory: "/home/kitchen" })
  const renderPanel = () =>
    panelSpec.render(view, {
      sessionId: "s1",
      directory: "/home/kitchen",
      active: true,
      placement: "side",
      width: 900,
      height: 700,
    })

  // 1. Queued-only stations (no cooking/reservations) must say "in Pass", never "reserved"
  const queuedSidebar = renderSidebar()
  const queuedSidebarTexts = collectText(queuedSidebar)
  assert.ok(queuedSidebarTexts.includes("Pass stations: 2 in Pass · 1 Pass idle"))
  assert.equal(queuedSidebarTexts.some((t) => /reserved/i.test(t)), false)
  assert.equal(findByKey(queuedSidebar, "rail-sidebar-stations-capped"), null)

  // 2. At server cap (256 stations), UI indicates bounded first-256 inventory across sidebar, header tab, banner, summary tiles, filter bar, and empty filter state
  stationList = Array.from({ length: 256 }, (_, i) => ({
    id: `st-${String(i).padStart(3, "0")}`,
    status: "idle",
    agent: null,
    capacity: 1,
    activeCount: 0,
    queuedCount: 0,
    needsApproval: false,
    blocked: false,
    active: [],
  }))

  findByKey(queuedSidebar, "rail-sidebar-refresh").props.onPress({})
  await flushMicrotasks()

  const cappedSidebar = renderSidebar()
  const cappedSidebarTexts = collectText(cappedSidebar)
  assert.ok(cappedSidebarTexts.includes("Pass stations (first 256): 256 Pass idle"))
  assert.ok(findByKey(cappedSidebar, "rail-sidebar-stations-capped"))
  assert.ok(
    cappedSidebarTexts.some((t) => t.includes("Showing first 256 stations; more may exist")),
  )

  // Open Stations tab
  host.contributions.commands.get("stations").run()
  const cappedPanel = renderPanel()

  // Tab label uses bounded 256+, never exact (256)
  const tabs = findByKey(cappedPanel, "rail-view-tabs")
  assert.equal(tabs.props.items.find((item) => item.id === "stations")?.label, "Stations (256+)")

  // Bounded cap banner & bounded summary tiles
  assert.ok(findByKey(cappedPanel, "rail-stations-capped"))
  const cappedTexts = collectText(cappedPanel)
  assert.ok(cappedTexts.some((t) => t.includes("Showing first 256 stations; more may exist")))
  assert.ok(cappedTexts.includes("256+"))
  assert.ok(cappedTexts.includes("Shown (first 256)"))
  assert.ok(cappedTexts.includes("Cooking (in 256)"))
  assert.ok(cappedTexts.includes("Pass idle (in 256)"))
  assert.equal(cappedTexts.includes("Registered"), false)

  // Filter bar labels are bounded
  const filterCtrl = findByKey(cappedPanel, "rail-stations-filter")
  assert.deepEqual(
    filterCtrl.props.items.map((item) => item.label),
    ["All shown (256+)", "In Pass (0 shown)", "Pass idle (256 shown)"],
  )

  // Filtering to In Pass (0 in first 256) avoids claiming exact registered inventory
  filterCtrl.props.onChange({ value: "active" })
  const emptyCappedActive = renderPanel()
  assert.ok(
    collectText(emptyCappedActive).some((t) =>
      t.includes("None of the first 256 stations have active or queued Pass work; more stations may exist."),
    ),
  )

  host.dispose()
})

test("regression: unwraps { output } RPC envelope for valid snapshots and surfaces errors for invalid wrapped payloads", async () => {
  const nowMs = 1_700_000_002_000
  const host = createMockGuiHost({
    routedSession: { id: "s1", serverId: "local", directory: "/work/valid" },
    rpcHandler: async (_rpcId, _method, _input, options) => {
      if (options.directory === "/work/invalid") {
        return { ok: true, status: 200, json: { output: { asOf: "bad" } } }
      }
      return { ok: true, status: 200, json: { output: makeSnapshot({ asOf: nowMs }) } }
    },
  })

  setupRailWindow(host.ctx, host.ui, host.scheduler, { now: () => nowMs })
  await flushMicrotasks()

  const panelSpec = host.contributions.panels.get("rail")
  const view = createMockView()

  // Valid wrapped response loads cleanly
  const validTree = panelSpec.render(view, {
    sessionId: "s1",
    directory: "/work/valid",
    active: true,
    placement: "side",
    width: 900,
    height: 700,
  })
  assert.equal(findByKey(validTree, "rail-error"), null)
  assert.ok(findByKey(validTree, "rail-split-board"))
  const validTexts = collectText(validTree)
  assert.ok(validTexts.some((t) => t.includes("ORD-1")))
  assert.ok(validTexts.some((t) => t.includes("ORD-2")))
  assert.ok(validTexts.some((t) => t.includes("ORD-3")))

  // Invalid wrapped response fails cleanly with validation error
  host.setRoutedSession({ id: "s2", serverId: "local", directory: "/work/invalid" })
  await flushMicrotasks()

  const invalidTree = panelSpec.render(view, {
    sessionId: "s2",
    directory: "/work/invalid",
    active: true,
    placement: "side",
    width: 900,
    height: 700,
  })
  assert.ok(findByKey(invalidTree, "rail-error"))
  assert.ok(collectText(invalidTree).includes("Rail could not load the latest data. Try refreshing the board."))

  host.dispose()
})

test("shows unpicked work as waiting for a cook and silent work as having no news", async () => {
  const asOf = 1_700_000_000_000
  const assignment = (orderId, status, updatedAt) => ({
    orderId, nodeId: "n1", status, agent: null, updatedAt, needsApproval: false, blocked: false,
  })
  const card = (id, column, stage) => ({
    id, column, stage, stations: ["core"], agent: null, createdAt: asOf, updatedAt: asOf,
    needsApproval: false, blocked: false, nodes: [{ id: "n1", station: "core", state: stage }],
  })
  const quiet = "running, no news for 2h"
  const host = createMockGuiHost({
    routedSession: { id: "s1", serverId: "local", directory: "/home/kit" },
    rpcHandler: async () => ({
      ok: true,
      status: 200,
      json: makeSnapshot({
        asOf,
        cards: [card("ORD-WAIT", "orders", "waiting for a cook"), card("ORD-QUIET", "cooking", quiet)],
        stations: [{
          id: "core", status: "cooking", agent: null, capacity: 4, activeCount: 3, queuedCount: 0,
          needsApproval: false, blocked: false,
          active: [
            assignment("ORD-QUIET", "running", asOf - RAIL_QUIET_MS),
            assignment("ORD-BUSY", "running", asOf - RAIL_QUIET_MS + 1),
            assignment("ORD-WAIT", "reserved", asOf),
          ],
        }],
      }),
    }),
  })
  // This computer's clock runs an hour ahead; silence is judged on the snapshot's clock.
  const { store } = setupRailWindow(host.ctx, host.ui, host.scheduler, { now: () => asOf + 3_600_000 })
  await flushMicrotasks()
  const render = () => host.contributions.panels.get("rail").render(createMockView(), {
    sessionId: "s1", directory: "/home/kit", active: true, placement: "side", width: 900, height: 700,
  })

  assert.ok(collectText(findByKey(render(), "rail-order-row-ORD-QUIET")).includes(quiet))
  assert.ok(collectText(findByKey(render(), "rail-order-row-ORD-WAIT")).includes("waiting for a cook"))
  const quietRow = findByKey(render(), "rail-order-row-ORD-QUIET")
  quietRow.props.onPress({})
  const quietInspectorTexts = collectText(findByKey(render(), "rail-inspector"))
  assert.ok(quietInspectorTexts.some((t) => t.includes(quiet)))

  store.setActiveTab("stations")
  const row = (id) => collectText(findByKey(render(), `rail-station-assignment-core-${id}-n1`))
  assert.ok(row("ORD-QUIET").includes("Running, no news for 2h"))
  assert.ok(row("ORD-BUSY").includes("Cooking"))
  assert.ok(row("ORD-WAIT").includes("Waiting for a cook"))
  assert.equal(row("ORD-WAIT").some((t) => /agent/i.test(t)), false)
  host.dispose()
})
