import assert from "node:assert/strict"
import test from "node:test"
import { createRailController } from "../../src/tui/controller.js"

function makeSnapshot(overrides = {}) {
  return {
    asOf: 1_700_000_000_000,
    settings: {
      servedRetentionHours: 24,
      autoRefreshSeconds: 10,
      showAgent: true,
      showElapsedTime: true,
      highlightApprovals: true,
      ...(overrides.settings ?? {}),
    },
    counts: overrides.counts ?? { orders: 1, cooking: 1, served: 0 },
    total: overrides.total ?? 2,
    cards: overrides.cards ?? [
      {
        id: "ORD-1",
        column: "orders",
        stage: "queued",
        stations: ["core"],
        agent: null,
        createdAt: 1_699_999_000_000,
        updatedAt: 1_699_999_500_000,
        needsApproval: true,
        blocked: false,
        nodes: [{ id: "n1", station: "core", state: "waiting_approval" }],
      },
      {
        id: "ORD-2",
        column: "cooking",
        stage: "building",
        stations: ["web"],
        agent: "chef-web",
        createdAt: 1_699_998_000_000,
        updatedAt: 1_699_999_900_000,
        needsApproval: false,
        blocked: false,
        nodes: [{ id: "n2", station: "web", state: "running" }],
      },
    ],
  }
}

function createFakeTimers() {
  let nextId = 1
  const scheduled = new Map()
  return {
    setTimeoutFn(fn, ms) {
      const id = nextId++
      scheduled.set(id, { fn, ms })
      return id
    },
    clearTimeoutFn(id) {
      scheduled.delete(id)
    },
    pending() {
      return [...scheduled.entries()].map(([id, entry]) => ({ id, ms: entry.ms }))
    },
    async runNext() {
      const first = scheduled.entries().next()
      if (first.done) return false
      const [id, entry] = first.value
      scheduled.delete(id)
      entry.fn()
      await new Promise((r) => setImmediate(r))
      return true
    },
  }
}

test("controller: scopes every snapshot call to its exact location (no cross-location leakage)", async () => {
  const calls = []
  const locA = { directory: "/kitchen/alpha" }
  const locB = { directory: "/kitchen/beta" }

  const rpcClient = {
    async snapshot(input, options) {
      calls.push({ input, location: options?.location })
      const id = options?.location?.directory === "/kitchen/alpha" ? "ALPHA-1" : "BETA-1"
      return makeSnapshot({
        counts: { orders: 1, cooking: 0, served: 0 },
        total: 1,
        cards: [
          {
            id,
            column: "orders",
            stage: "queued",
            stations: ["s1"],
            agent: null,
            createdAt: 1000,
            updatedAt: 2000,
            needsApproval: false,
            blocked: false,
            nodes: [],
          },
        ],
      })
    },
  }

  const timers = createFakeTimers()
  const ctrlA = createRailController({ rpcClient, location: locA, ...timers })
  const ctrlB = createRailController({ rpcClient, location: locB, ...timers })

  try {
    await Promise.all([ctrlA.refresh(), ctrlB.refresh()])
    assert.equal(ctrlA.getState().snapshot.cards[0].id, "ALPHA-1")
    assert.equal(ctrlB.getState().snapshot.cards[0].id, "BETA-1")
    assert.equal(calls.length, 2)
    assert.deepEqual(calls[0].location, locA)
    assert.deepEqual(calls[1].location, locB)
  } finally {
    ctrlA.dispose()
    ctrlB.dispose()
  }
})

test("controller: auto-refresh follows settings.autoRefreshSeconds and stops when 0 or disposed", async () => {
  const timers = createFakeTimers()
  let callCount = 0
  const intervals = [12, 30, 0]

  const rpcClient = {
    async snapshot() {
      const sec = intervals[Math.min(callCount, intervals.length - 1)]
      callCount += 1
      return makeSnapshot({ settings: { autoRefreshSeconds: sec } })
    },
  }

  const ctrl = createRailController({ rpcClient, location: { directory: "/repo" }, ...timers })
  await ctrl.refresh()
  assert.equal(callCount, 1)
  assert.deepEqual(
    timers.pending().map((t) => t.ms),
    [12_000],
  )

  await timers.runNext()
  assert.equal(callCount, 2)
  assert.deepEqual(
    timers.pending().map((t) => t.ms),
    [30_000],
  )

  await timers.runNext()
  assert.equal(callCount, 3)
  assert.equal(timers.pending().length, 0, "autoRefreshSeconds === 0 must disable timer")

  ctrl.dispose()
  assert.equal(timers.pending().length, 0)
})

test("controller: search, history toggle, clear, and 60/page paging send exact RPC inputs", async () => {
  const timers = createFakeTimers()
  const inputs = []

  const rpcClient = {
    async snapshot(input) {
      inputs.push(input)
      return makeSnapshot({
        total: 130,
        settings: { autoRefreshSeconds: 0 },
      })
    },
  }

  const ctrl = createRailController({ rpcClient, location: { directory: "/repo" }, ...timers })
  try {
    await ctrl.refresh()
    await ctrl.toggleHistory()
    await ctrl.nextPage()
    await ctrl.nextPage()
    await ctrl.nextPage() // already on last page (offset 120 of 130) -> no-op
    await ctrl.prevPage()
    await ctrl.setQuery("frontend")
    await ctrl.clearQuery()

    assert.deepEqual(inputs, [
      { query: "", offset: 0 },
      { query: "*", offset: 0 },
      { query: "*", offset: 60 },
      { query: "*", offset: 120 },
      { query: "*", offset: 60 },
      { query: "frontend", offset: 0 },
      { query: "", offset: 0 },
    ])
  } finally {
    ctrl.dispose()
  }
})

test("controller: aborts superseded in-flight request and ignores stale late responses", async () => {
  const timers = createFakeTimers()
  const pending = []

  const rpcClient = {
    snapshot(input, options) {
      return new Promise((resolve, reject) => {
        pending.push({ input, signal: options.signal, resolve, reject })
      })
    },
  }

  const ctrl = createRailController({ rpcClient, location: { directory: "/repo" }, ...timers })
  try {
    const firstPromise = ctrl.setQuery("slow")
    const secondPromise = ctrl.setQuery("fast")

    assert.equal(pending.length, 2)
    assert.equal(pending[0].signal.aborted, true, "superseded request must be aborted")
    assert.equal(pending[1].signal.aborted, false)

    // Resolve the second request first
    pending[1].resolve(
      makeSnapshot({
        settings: { autoRefreshSeconds: 0 },
        cards: [
          {
            id: "FAST-CARD",
            column: "orders",
            stage: "queued",
            stations: [],
            agent: null,
            createdAt: null,
            updatedAt: null,
            needsApproval: false,
            blocked: false,
            nodes: [],
          },
        ],
      }),
    )
    await secondPromise

    // Now resolve the stale first request late — must be ignored!
    pending[0].resolve(
      makeSnapshot({
        settings: { autoRefreshSeconds: 0 },
        cards: [
          {
            id: "STALE-CARD",
            column: "orders",
            stage: "queued",
            stations: [],
            agent: null,
            createdAt: null,
            updatedAt: null,
            needsApproval: false,
            blocked: false,
            nodes: [],
          },
        ],
      }),
    )
    await firstPromise

    assert.equal(ctrl.getState().snapshot.cards[0].id, "FAST-CARD")
    assert.equal(ctrl.getState().error, null)
  } finally {
    ctrl.dispose()
  }
})

test("controller: preserves stale snapshot on transient error and recovers on retry; dispose aborts cleanly", async () => {
  const timers = createFakeTimers()
  let shouldFail = false
  let lastSignal = null

  const rpcClient = {
    async snapshot(_input, options) {
      lastSignal = options.signal
      if (shouldFail) {
        const err = new Error("upstream down")
        err.type = "rpc.unavailable"
        throw err
      }
      return makeSnapshot({ settings: { autoRefreshSeconds: 5 } })
    },
  }

  const ctrl = createRailController({ rpcClient, location: { directory: "/repo" }, ...timers })
  await ctrl.refresh()
  assert.equal(ctrl.getState().error, null)
  assert.equal(ctrl.getState().snapshot.cards.length, 2)

  shouldFail = true
  await ctrl.refresh()
  assert.match(ctrl.getState().error, /unavailable/i)
  assert.equal(ctrl.getState().snapshot.cards.length, 2, "must retain last good snapshot")

  shouldFail = false
  await ctrl.refresh()
  assert.equal(ctrl.getState().error, null)
  assert.ok(lastSignal)

  assert.equal(timers.pending().length, 1)
  ctrl.dispose()
  assert.equal(ctrl.getState().disposed, true)
  assert.equal(timers.pending().length, 0)
  // Idempotent dispose and no-op after dispose
  ctrl.dispose()
  assert.equal(await ctrl.refresh(), null)
})

test("controller: tracks lastSuccessAt across failures/recovery, selects clicked card by ID, and keeps live sidebar independent from board search/history", async () => {
  const timers = createFakeTimers()
  let clock = 500_000
  let failNext = false

  const rpcClient = {
    async snapshot(input) {
      if (failNext) {
        const err = new Error("timeout")
        err.type = "unavailable"
        throw err
      }
      const isHistory = input.query === "*"
      return makeSnapshot({
        settings: { autoRefreshSeconds: 0 },
        counts: isHistory ? { orders: 10, cooking: 5, served: 50 } : { orders: 2, cooking: 1, served: 0 },
        total: isHistory ? 65 : 3,
        cards: [
          {
            id: isHistory ? "HIST-1" : "LIVE-1",
            column: "orders",
            stage: "queued",
            stations: ["core"],
            agent: null,
            createdAt: 400_000,
            updatedAt: 450_000,
            needsApproval: false,
            blocked: false,
            nodes: [],
          },
          {
            id: isHistory ? "HIST-2" : "LIVE-2",
            column: "orders",
            stage: "queued",
            stations: ["tui"],
            agent: null,
            createdAt: 410_000,
            updatedAt: 460_000,
            needsApproval: true,
            blocked: false,
            nodes: [],
          },
          {
            id: isHistory ? "HIST-3" : "LIVE-3",
            column: "cooking",
            stage: "running",
            stations: ["web"],
            agent: "cook-coder",
            createdAt: 420_000,
            updatedAt: 470_000,
            needsApproval: false,
            blocked: false,
            nodes: [],
          },
        ],
      })
    },
  }

  const liveCtrl = createRailController({
    rpcClient,
    location: { directory: "/repo" },
    now: () => clock,
    ...timers,
  })
  const boardCtrl = createRailController({
    rpcClient,
    location: { directory: "/repo" },
    now: () => clock,
    ...timers,
  })

  try {
    await liveCtrl.refresh()
    assert.equal(liveCtrl.getState().lastSuccessAt, 500_000)

    // Board switches to history and selects 2nd card by ID
    clock = 510_000
    await boardCtrl.toggleHistory()
    assert.equal(boardCtrl.getState().query, "*")
    assert.equal(boardCtrl.getState().snapshot.counts.served, 50)
    // Sidebar live controller stays live and unaffected!
    assert.equal(liveCtrl.getState().query, "")
    assert.equal(liveCtrl.getState().snapshot.counts.served, 0)
    assert.equal(liveCtrl.getState().snapshot.cards[0].id, "LIVE-1")

    // Clicking a non-first card by ID selects its exact column/index and opens its detail
    const sel = boardCtrl.selectCard("HIST-2", { openDetail: true })
    assert.deepEqual(sel, { column: "orders", index: 1, detailCardId: "HIST-2" })
    assert.deepEqual(boardCtrl.getState().selection, {
      column: "orders",
      index: 1,
      detailCardId: "HIST-2",
    })

    // Transient failure preserves lastSuccessAt from previous success
    clock = 520_000
    failNext = true
    await boardCtrl.refresh()
    assert.equal(boardCtrl.getState().lastSuccessAt, 510_000)
    assert.match(boardCtrl.getState().error, /unavailable/i)

    // Recovery advances lastSuccessAt
    clock = 530_000
    failNext = false
    await boardCtrl.refresh()
    assert.equal(boardCtrl.getState().lastSuccessAt, 530_000)
    assert.equal(boardCtrl.getState().error, null)
  } finally {
    liveCtrl.dispose()
    boardCtrl.dispose()
  }
})

test("controller: manages Stations view/filter/navigation, preserves board search/history, and isolates locations", async () => {
  const timers = createFakeTimers()
  const homeStations = [
    {
      id: "home-core",
      status: "cooking",
      agent: "chef-de-partie",
      capacity: 2,
      activeCount: 1,
      queuedCount: 0,
      needsApproval: false,
      blocked: false,
      active: [
        {
          orderId: "ORD-H1",
          nodeId: "n1",
          status: "running",
          agent: "chef-de-partie",
          updatedAt: 1_700_000_000_000,
          needsApproval: false,
          blocked: false,
        },
      ],
    },
    {
      id: "home-idle",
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
  const workStations = [
    {
      id: "work-billing",
      status: "queued",
      agent: null,
      capacity: 4,
      activeCount: 0,
      queuedCount: 2,
      needsApproval: true,
      blocked: false,
      active: [],
    },
  ]

  const rpcClient = {
    async snapshot(_input, options) {
      const isWork = options?.location?.directory === "/kitchen/work"
      return {
        ...makeSnapshot({ settings: { autoRefreshSeconds: 0 } }),
        stations: isWork ? workStations : homeStations,
      }
    },
  }

  const homeCtrl = createRailController({
    rpcClient,
    location: { directory: "/kitchen/home" },
    ...timers,
  })
  const workCtrl = createRailController({
    rpcClient,
    location: { directory: "/kitchen/work" },
    ...timers,
  })

  try {
    await Promise.all([homeCtrl.refresh(), workCtrl.refresh()])
    await homeCtrl.setQuery("ORD-H1")

    // Switch to Stations view: preserves board query & closes detail
    homeCtrl.selectCard("ORD-1", { openDetail: true })
    assert.equal(homeCtrl.setView("stations"), "stations")
    assert.equal(homeCtrl.getState().view, "stations")
    assert.equal(homeCtrl.getState().query, "ORD-H1")
    assert.equal(homeCtrl.getState().selection.detailCardId, null)

    // Navigate & filter stations
    assert.equal(homeCtrl.navigateStation("down"), 1)
    assert.equal(homeCtrl.getState().stationIndex, 1)
    assert.equal(homeCtrl.cycleStationFilter(), "active")
    assert.equal(homeCtrl.getState().stationIndex, 0)
    assert.equal(homeCtrl.cycleStationFilter(), "idle")
    assert.equal(homeCtrl.cycleStationFilter(), "all")

    // Cycle stations -> automations -> board preserves query
    assert.equal(homeCtrl.toggleView(), "automations")
    assert.equal(homeCtrl.toggleView(), "board")
    assert.equal(homeCtrl.getState().query, "ORD-H1")

    // Work controller has completely isolated station inventory & view state
    assert.equal(workCtrl.getState().view, "board")
    assert.deepEqual(
      workCtrl.getState().snapshot.stations.map((s) => s.id),
      ["work-billing"],
    )
    assert.deepEqual(
      homeCtrl.getState().snapshot.stations.map((s) => s.id),
      ["home-core", "home-idle"],
    )
  } finally {
    homeCtrl.dispose()
    workCtrl.dispose()
  }
})

test("controller: isolates selected order across lanes and clears isolation before query", async () => {
  const timers = createFakeTimers()
  const ctrl = createRailController({
    rpcClient: {
      snapshot: async () =>
        makeSnapshot({
          cards: [
            {
              id: "ORD-A",
              column: "orders",
              stage: "queued",
              stations: ["core"],
              nodes: [
                { id: "n1", station: "core", state: "waiting", lane: "orders", phase: "waiting", nodeStage: "waiting" },
                { id: "n2", station: "core", state: "done", lane: "served", phase: "served", nodeStage: "merged" },
              ],
            },
            {
              id: "ORD-B",
              column: "orders",
              stage: "queued",
              stations: ["web"],
              nodes: [{ id: "n1", station: "web", state: "waiting", lane: "orders", phase: "waiting", nodeStage: "waiting" }],
            },
          ],
        }),
    },
    location: { directory: "/repo/home" },
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  })

  try {
    await ctrl.refresh()
    assert.equal(ctrl.getState().isolatedOrderId, null)

    // Toggle isolates the selected order (ORD-A)
    assert.equal(ctrl.toggleIsolateSelected(), "ORD-A")
    assert.equal(ctrl.getState().isolatedOrderId, "ORD-A")

    // Toggling same order clears it
    assert.equal(ctrl.toggleIsolatedOrder("ORD-A"), null)
    assert.equal(ctrl.getState().isolatedOrderId, null)

    // clearQuery clears active isolation before clearing search query
    ctrl.setIsolatedOrder("ORD-B")
    assert.equal(ctrl.getState().isolatedOrderId, "ORD-B")
    await ctrl.clearQuery()
    assert.equal(ctrl.getState().isolatedOrderId, null)
  } finally {
    ctrl.dispose()
  }
})
