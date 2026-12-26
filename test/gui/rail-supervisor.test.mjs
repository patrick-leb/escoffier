import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"

import { projectRail } from "../../src/rail/projection.js"
import { RailRpc } from "../../src/rail/rpc.js"
import { registerRailRpc, sanitizeSnapshotOutput } from "../../src/host/rail.js"
import { wakeScope } from "../../src/host/worker.js"
import { loadAndIntersectPolicy } from "../../src/host/policy.js"
import {
  formatHoldReason,
  isSupervisorAttentionNeeded,
  normalizeSnapshot as normalizeGuiSnapshot,
} from "../../src/gui/contract.ts"
import { setupRailWindow } from "../../src/gui/rail-window.ts"
import {
  formatHoldReason as formatTuiHoldReason,
  normalizeSnapshot as normalizeTuiSnapshot,
} from "../../src/tui/model.js"
import {
  collectText,
  createMockGuiHost,
  createMockView,
  createSignal,
  findAll,
  findByKey,
  flushMicrotasks,
} from "./helpers.mjs"
import {
  createDemoManifest,
  createFakeCtx,
  makeTempSandbox,
  writePrivatePolicy,
  writeStationManifest,
} from "../host/helpers.mjs"

function makeFakePass(snap) {
  return {
    async read() {
      return snap
    },
  }
}

function makeBaseGuiSnapshot(overrides = {}) {
  return {
    asOf: 1_700_000_000_000,
    settings: {
      servedRetentionHours: 24,
      autoRefreshSeconds: 15,
      showAgent: true,
      showElapsedTime: true,
      highlightApprovals: true,
    },
    counts: { orders: 1, cooking: 0, served: 0 },
    total: 1,
    cards: [
      {
        id: "ORD-1",
        column: "orders",
        stage: "queued",
        stations: ["core"],
        agent: "chef-de-partie",
        createdAt: 1_699_999_900_000,
        updatedAt: 1_699_999_950_000,
        needsApproval: false,
        blocked: false,
        nodes: [{ id: "n1", station: "core", state: "waiting" }],
      },
    ],
    stations: [
      {
        id: "core",
        status: "idle",
        agent: "chef-de-partie",
        capacity: 2,
        activeCount: 0,
        queuedCount: 0,
        needsApproval: false,
        blocked: false,
        active: [],
      },
    ],
    ...overrides,
  }
}

function makeGuiHostWithEvents(opts = {}) {
  const host = createMockGuiHost(opts)
  const rpcEventSignals = new Map()
  const server = host.ctx.GetService("Server")
  server.OnRpcEvent = (rpcId, eventName, cb) => {
    const key = `${rpcId}:${eventName}`
    if (!rpcEventSignals.has(key)) rpcEventSignals.set(key, createSignal())
    return rpcEventSignals.get(key).Connect(cb)
  }
  host.emitRpcEvent = (rpcId, eventName, payload) => {
    rpcEventSignals.get(`${rpcId}:${eventName}`)?.Fire(payload)
  }
  host.rpcEventListenerCount = (rpcId, eventName) =>
    rpcEventSignals.get(`${rpcId}:${eventName}`)?.listenerCount() ?? 0
  return host
}

function buildHomePolicy(rootDir, stations) {
  return {
    version: 1,
    profile: "home",
    headRoot: rootDir,
    mode: "observe",
    memory: false,
    locations: [{ root: rootDir, stations }],
    jobs: [],
    catalog: [],
    jiraReadTools: [],
    slack: { enabled: false, team: null, channels: [] },
  }
}

test("projection: extracts supervisor state, knowledgePending count, open human_decisions, and holdReasons with secret redaction", async () => {
  const now = 1_700_000_100_000
  const pass = makeFakePass({
    orders: [
      {
        id: "ord-held",
        createdAt: now - 60_000,
        updatedAt: now - 10_000,
        nodes: [
          {
            id: "n1",
            station: "core",
            state: "done",
            held: true,
            holdReason: "worktree_dirty",
          },
        ],
      },
      {
        id: "ord-secret-hold",
        createdAt: now - 50_000,
        updatedAt: now - 5_000,
        nodes: [
          {
            id: "n1",
            station: "web",
            state: "failed",
            held: true,
            holdReason: "TOKEN=ghp_1234567890abcdef1234567890",
          },
        ],
      },
      {
        id: "ord-clean",
        createdAt: now - 40_000,
        updatedAt: now - 20_000,
        nodes: [{ id: "n1", station: "ops", state: "done", held: false }],
      },
      {
        id: "ord-dismissed",
        createdAt: now - 40_000,
        updatedAt: now - 15_000,
        nodes: [{ id: "n1", station: "ops", state: "failed", held: false, holdReason: "worktree_dirty" }],
      },
    ],
    tasks: [
      {
        id: "know-1",
        kind: "knowledge",
        state: "pending",
        payload: { station: "core" },
      },
      {
        id: "know-2",
        kind: "knowledge",
        state: "retrying",
        payload: { stationId: "core" },
      },
      {
        id: "know-done",
        kind: "knowledge",
        state: "done",
        payload: { station: "core" },
      },
      {
        id: "know-only",
        kind: "knowledge",
        state: "pending",
        target: "ops",
      },
      {
        id: "dispatch:ord-secret-hold:n1:1",
        kind: "station",
        state: "failed",
        payload: { orderId: "ord-secret-hold", nodeId: "n1" },
        result: { reason: "failed" },
      },
    ],
    records: [
      {
        space: "binding",
        key: "supervisor:core",
        data: {
          status: "degraded",
          lastSeenAt: now - 5_000,
          lastEventAt: now - 15_000,
          estimatedTokens: 120_500,
          compactions: 2,
          lastError: "token_limit_exceeded",
          sessionID: "ses-private-secret",
        },
      },
      {
        space: "binding",
        key: "supervisor:web",
        data: {
          status: "error",
          lastSeenAt: now - 8_000,
          lastEventAt: now - 8_000,
          estimatedTokens: 250_000,
          compactions: 5,
          lastError: "Authorization: Bearer sk-live-secret-1234567890",
        },
      },
      {
        space: "dismissed",
        key: "ord-dismissed",
        data: { taskIds: ["dispatch:ord-dismissed:n1:1"] },
      },
      {
        space: "decision",
        key: "dec-open-1",
        data: {
          kind: "human_decision",
          status: "pending",
          profile: "home",
          stationId: "core",
          orderId: "ord-held",
          category: "security",
          questionSource: "question",
          question: "Worktree has uncommitted changes. Use glpat-1234567890abcdef password=hunter2 at /Users/alice/secret.env? " + "x".repeat(450),
          options: [
            { id: "save", label: "Save & clean" },
            { id: "drop", label: "Drop changes" },
          ],
          createdAt: now - 12_000,
          reason: "worktree_dirty",
          payload: { secret: "MUST_NOT_LEAK" },
          origin: { sessionID: "ses-origin-hidden" },
        },
      },
      {
        space: "decision",
        key: "dec-foreign-profile",
        data: {
          kind: "human_decision",
          status: "pending",
          profile: "work",
          question: "Foreign profile decision",
        },
      },
      {
        space: "decision",
        key: "dec-invalid-order",
        data: {
          kind: "human_decision",
          status: "pending",
          orderId: "bad order id!",
          question: "Invalid order decision",
        },
      },
      {
        space: "decision",
        key: "dec-out-of-scope-order",
        data: {
          kind: "human_decision",
          status: "pending",
          orderId: "ord-not-in-scope",
          question: "Out of scope order decision",
        },
      },
      {
        space: "decision",
        key: "dec-kitchen-wide",
        data: {
          kind: "human_decision",
          status: "pending",
          question: "Pause intake overnight?",
          options: [{ id: "yes", label: "Yes" }],
          createdAt: now - 3_000,
          reason: "approval_needed",
        },
      },
      {
        space: "decision",
        key: "dec-consumed",
        data: {
          kind: "human_decision",
          status: "consumed",
          stationId: "core",
          question: "Already answered",
          options: [],
        },
      },
      {
        space: "decision",
        key: "dec-expired",
        data: {
          kind: "human_decision",
          status: "pending",
          stationId: "core",
          question: "Expired question",
          expiresAt: now - 1,
        },
      },
      {
        space: "decision",
        key: "dec-foreign-station",
        data: {
          kind: "human_decision",
          status: "pending",
          stationId: "corp-secret",
          question: "Foreign work decision",
        },
      },
      {
        space: "decision",
        key: "dec-proposal",
        data: {
          status: "pending",
          proposal: {
            action: "dispatch_order",
            expiresAt: now + 60_000,
            payload: { order: { id: "ord-prop", nodes: [{ id: "n1", station: "core" }] } },
          },
        },
      },
    ],
  })

  const snap = await projectRail({
    pass,
    now,
    profile: "home",
    stations: [
      { id: "core", capacity: 2 },
      { id: "web", capacity: 1 },
      { id: "ops", capacity: 1 },
      { id: "idle-no-sup", capacity: 1 },
    ],
  })

  const byStation = new Map(snap.stations.map((s) => [s.id, s]))
  assert.deepEqual(byStation.get("core").supervisor, {
    status: "degraded",
    lastSeenAt: now - 5_000,
    lastEventAt: now - 15_000,
    estimatedTokens: 120_500,
    compactions: 2,
    lastError: "token_limit_exceeded",
    knowledgePending: 2,
  })
  assert.equal(byStation.get("web").supervisor.lastError, "redacted_error")
  assert.equal(byStation.get("ops").supervisor.knowledgePending, 1)
  assert.equal(byStation.get("ops").supervisor.status, "unknown")
  assert.equal("supervisor" in byStation.get("idle-no-sup"), false)

  // Decisions: only pending non-expired human_decision in scope (plus kitchen-wide)
  assert.equal(snap.decisions.length, 2)
  assert.deepEqual(
    snap.decisions.map((d) => d.id),
    ["dec-kitchen-wide", "dec-open-1"],
  )
  const d1 = snap.decisions.find((d) => d.id === "dec-open-1")
  assert.equal(d1.category, "security")
  assert.equal(d1.stationId, "core")
  assert.equal(d1.orderId, "ord-held")
  assert.equal(d1.reason, "worktree_dirty")
  assert.ok(d1.question.length <= 400)
  assert.equal(d1.question.endsWith("…"), true)
  assert.equal(d1.question.includes("glpat-1234567890abcdef"), false)
  assert.equal(d1.question.includes("hunter2"), false)
  assert.equal(d1.question.includes("/Users/alice/secret.env"), false)
  assert.equal(JSON.stringify(snap).includes("MUST_NOT_LEAK"), false)
  assert.equal(JSON.stringify(snap).includes("ses-private-secret"), false)
  assert.equal(JSON.stringify(snap).includes("ses-origin-hidden"), false)
  assert.equal(JSON.stringify(snap).includes("sk-live-secret"), false)
  assert.equal(JSON.stringify(snap).includes("Foreign work decision"), false)
  assert.equal(JSON.stringify(snap).includes("Foreign profile decision"), false)
  assert.equal(JSON.stringify(snap).includes("Invalid order decision"), false)
  assert.equal(JSON.stringify(snap).includes("Out of scope order decision"), false)

  // Hold reasons
  const byCard = new Map(snap.cards.map((c) => [c.id, c]))
  assert.equal(byCard.get("ord-held").holdReason, "worktree_dirty")
  assert.equal(byCard.get("ord-held").nodes[0].holdReason, "worktree_dirty")
  assert.equal(byCard.get("ord-secret-hold").holdReason, "redacted_reason")
  assert.equal("holdReason" in byCard.get("ord-clean"), false)

  const history = await projectRail({
    pass,
    now,
    profile: "home",
    query: "*",
    stations: [{ id: "ops", capacity: 1 }],
  })
  const dismissedCard = history.cards.find((c) => c.id === "ord-dismissed")
  assert.ok(dismissedCard)
  assert.equal("holdReason" in dismissedCard, false)
})

test("RPC schema and sanitizeSnapshotOutput accept optional observability fields and reject extras", () => {
  assert.ok(RailRpc.events.changed, "RailRpc.events.changed must be defined")
  assert.equal(RailRpc.events.changed.schema.additionalProperties, false)
  assert.deepEqual(RailRpc.events.changed.schema.required, ["profile", "rev"])

  const valid = sanitizeSnapshotOutput({
    ...makeBaseGuiSnapshot({
      decisions: [
        {
          id: "dec-1",
          stationId: "core",
          orderId: "ORD-1",
          category: "product-purpose",
          question: "Merge PR?",
          options: [{ id: "yes", label: "Yes" }],
          createdAt: 1_700_000_000_000,
          reason: "approval_needed",
        },
      ],
    }),
    cards: [
      {
        id: "ORD-1",
        column: "orders",
        stage: "held",
        stations: ["core"],
        agent: "chef-de-partie",
        createdAt: 1_699_999_900_000,
        updatedAt: 1_699_999_950_000,
        needsApproval: false,
        blocked: false,
        holdReason: "worktree_dirty",
        nodes: [{ id: "n1", station: "core", state: "held", holdReason: "worktree_dirty" }],
      },
    ],
    stations: [
      {
        id: "core",
        status: "held",
        agent: "chef-de-partie",
        capacity: 2,
        activeCount: 1,
        queuedCount: 0,
        needsApproval: false,
        blocked: false,
        active: [],
        supervisor: {
          status: "idle",
          lastSeenAt: 1_700_000_000_000,
          lastEventAt: null,
          estimatedTokens: 1200,
          compactions: 0,
          lastError: null,
          knowledgePending: 1,
        },
      },
    ],
  })
  assert.equal(valid.ok, true)
  assert.equal(valid.value.decisions.length, 1)
  assert.equal(valid.value.decisions[0].category, "product-purpose")
  assert.equal(sanitizeSnapshotOutput({
    ...valid.value, decisions: [{ ...valid.value.decisions[0], category: "operational" }],
  }).ok, false)
  assert.equal(sanitizeSnapshotOutput({
    ...valid.value, decisions: [{ ...valid.value.decisions[0], source: "unknown" }],
  }).ok, false)
  assert.equal(valid.value.cards[0].holdReason, "worktree_dirty")
  assert.equal(valid.value.stations[0].supervisor.knowledgePending, 1)

  // Extra secret field inside supervisor fails closed
  const badSup = sanitizeSnapshotOutput({
    ...makeBaseGuiSnapshot(),
    stations: [
      {
        ...makeBaseGuiSnapshot().stations[0],
        supervisor: {
          status: "idle",
          lastSeenAt: null,
          lastEventAt: null,
          estimatedTokens: null,
          compactions: 0,
          lastError: null,
          knowledgePending: 0,
          secret: "sk-live-oops",
        },
      },
    ],
  })
  assert.equal(badSup.ok, false)

  // Extra secret field inside decision fails closed
  const badDec = sanitizeSnapshotOutput({
    ...makeBaseGuiSnapshot(),
    decisions: [
      {
        id: "dec-1",
        stationId: null,
        orderId: null,
        question: "ok?",
        options: [],
        createdAt: null,
        reason: null,
        rawPayload: { token: "nope" },
      },
    ],
  })
  assert.equal(badDec.ok, false)
})

test("registerRailRpc emits profile-scoped changed events on onRailChanged, tolerates missing emit, and unsubscribes on dispose", async () => {
  const sb = makeTempSandbox()
  let handles = []
  let handlesOldHost = []
  try {
    const repo = path.join(sb.base, "demo")
    fs.mkdirSync(repo, { recursive: true })
    const realRepo = fs.realpathSync(repo)
    writeStationManifest(realRepo, ".opencode/stations/demo.json", createDemoManifest("demo", realRepo))
    writePrivatePolicy(
      sb.kitchenHome,
      "home",
      buildHomePolicy(realRepo, [
        { id: "demo", manifest: ".opencode/stations/demo.json", forgeRepo: "example/demo", jiraSite: null, legacy: {} },
      ]),
    )
    const options = { profile: "home", stations: [".opencode/stations/demo.json"] }
    const policy = loadAndIntersectPolicy({ options, locationDirectory: realRepo, kitchenHome: sb.kitchenHome })
    const pass = makeFakePass({ orders: [], tasks: [], records: [] })
    const emitted = []

    const ctx = createFakeCtx({ directory: realRepo, options, enableRpc: true, serverID: "srv-1" })
    const origRegister = ctx.rpc.register
    ctx.rpc.register = async (def, h) => {
      const reg = await origRegister(def, h)
      return {
        ...reg,
        events: {
          emit(name, payload) {
            emitted.push({ name, payload })
          },
        },
      }
    }

    handles = await registerRailRpc({
      ctx,
      pass,
      state: { policy, enabledAgents: {} },
      now: () => 1_700_000_000_000,
      installedProfile: "home",
      kitchenHome: sb.kitchenHome,
    })

    // Same profile emits { profile, rev } with zero private fields
    wakeScope("home", realRepo, { rev: 42 })
    // Different profile must NOT emit
    wakeScope("work", "/other/work", { rev: 99 })
    assert.deepEqual(emitted, [{ name: "changed", payload: { profile: "home", rev: 42 } }])

    // Old host where events.emit throws or is absent does not break
    const ctxOld = createFakeCtx({ directory: realRepo, options, enableRpc: true, serverID: "srv-2" })
    const origOldReg = ctxOld.rpc.register
    ctxOld.rpc.register = async (def, h) => {
      const reg = await origOldReg(def, h)
      return {
        ...reg,
        events: {
          emit() {
            throw new Error("events unsupported")
          },
        },
      }
    }
    handlesOldHost = await registerRailRpc({
      ctx: ctxOld,
      pass,
      state: { policy, enabledAgents: {} },
      now: () => 1_700_000_000_000,
      installedProfile: "home",
      kitchenHome: sb.kitchenHome,
    })
    assert.doesNotThrow(() => wakeScope("home", realRepo, { rev: 43 }))
    assert.equal(emitted.length, 2)

    // Dispose unsubscribes cleanly
    for (const h of handles) await h.dispose()
    handles = []
    wakeScope("home", realRepo, { rev: 44 })
    assert.equal(emitted.length, 2)
  } finally {
    for (const h of handles) await h.dispose()
    for (const h of handlesOldHost) await h.dispose()
    sb.cleanup()
  }
})

test("Desktop GUI: coalesces changed events, refreshes on focus and reconnect, preserves polling, and cleans up listeners", async () => {
  let nowMs = 1_700_000_000_000
  const host = makeGuiHostWithEvents({
    routedSession: { id: "s1", serverId: "local", directory: "/home/kit" },
    rpcHandler: async () => ({
      ok: true,
      status: 200,
      json: makeBaseGuiSnapshot({ asOf: nowMs }),
    }),
  })

  setupRailWindow(host.ctx, host.ui, host.scheduler, { now: () => nowMs })
  await flushMicrotasks()
  assert.equal(host.rpcCalls.length, 1)
  assert.equal(host.rpcEventListenerCount("escoffier.rail", "changed"), 1)

  // Burst of changed events coalesces into ONE refresh
  host.emitRpcEvent("escoffier.rail", "changed", { profile: "home", rev: 1 })
  host.emitRpcEvent("escoffier.rail", "changed", { profile: "home", rev: 2 })
  host.emitRpcEvent("escoffier.rail", "changed", { profile: "home", rev: 3 })
  assert.equal(host.rpcCalls.length, 1)
  host.scheduler.advanceSeconds(0.2)
  await flushMicrotasks()
  assert.equal(host.rpcCalls.length, 2)

  // Blur then refocus refreshes immediately even though snapshot is fresh
  host.setFocused(false)
  host.setFocused(true)
  await flushMicrotasks()
  assert.equal(host.rpcCalls.length, 3)

  // Reconnect refreshes immediately
  host.setLive(false)
  host.setLive(true)
  await flushMicrotasks()
  assert.equal(host.rpcCalls.length, 4)

  // Fallback polling still works
  host.scheduler.advanceSeconds(15)
  await flushMicrotasks()
  assert.equal(host.rpcCalls.length, 5)

  // Dispose disconnects RPC event listener and leaves zero pending timers
  host.dispose("close")
  assert.equal(host.rpcEventListenerCount("escoffier.rail", "changed"), 0)
  assert.equal(host.scheduler.pendingTimerCount(), 0)
})

test("Desktop GUI: renders calm supervisor status, knowledgePending, open decisions, and holdReason read-only (passes checkStyle)", async () => {
  const nowMs = 1_700_000_000_000
  const host = makeGuiHostWithEvents({
    routedSession: { id: "s1", serverId: "local", directory: "/home/kit" },
    rpcHandler: async () => ({
      ok: true,
      status: 200,
      json: {
        ...makeBaseGuiSnapshot({ asOf: nowMs }),
        cards: [
          {
            id: "ORD-HELD",
            column: "cooking",
            stage: "held",
            stations: ["core"],
            agent: "chef-de-partie",
            createdAt: nowMs - 60_000,
            updatedAt: nowMs - 10_000,
            needsApproval: false,
            blocked: false,
            holdReason: "worktree_dirty",
            nodes: [
              { id: "n1", station: "core", state: "held", holdReason: "worktree_dirty" },
            ],
          },
        ],
        stations: [
          {
            id: "core",
            status: "held",
            agent: "chef-de-partie",
            capacity: 2,
            activeCount: 1,
            queuedCount: 0,
            needsApproval: false,
            blocked: false,
            active: [],
            supervisor: {
              status: "degraded",
              lastSeenAt: nowMs - 5_000,
              lastEventAt: nowMs - 15_000,
              estimatedTokens: 120_000,
              compactions: 1,
              lastError: "rate_limited",
              knowledgePending: 3,
            },
          },
          {
            id: "quiet",
            status: "idle",
            agent: null,
            capacity: 1,
            activeCount: 0,
            queuedCount: 0,
            needsApproval: false,
            blocked: false,
            active: [],
            supervisor: {
              status: "idle",
              lastSeenAt: nowMs - 1_000,
              lastEventAt: nowMs - 1_000,
              estimatedTokens: 1000,
              compactions: 0,
              lastError: null,
              knowledgePending: 0,
            },
          },
        ],
        decisions: [
          {
            id: "dec-ord",
            stationId: "core",
            orderId: "ORD-HELD",
            source: "question",
            question: "Keep uncommitted edits?",
            options: [
              { id: "keep", label: "Keep" },
              { id: "discard", label: "Discard" },
            ],
            createdAt: nowMs - 5_000,
            reason: "worktree_dirty",
          },
          {
            id: "dec-global",
            stationId: null,
            orderId: null,
            source: "question",
            question: "Pause overnight intake?",
            options: [{ id: "pause", label: "Pause" }],
            createdAt: nowMs - 2_000,
            reason: "approval_needed",
          },
        ],
      },
    }),
  })

  const { store } = setupRailWindow(host.ctx, host.ui, host.scheduler, { now: () => nowMs })
  await flushMicrotasks()

  const panelSpec = host.contributions.panels.get("rail")
  const view = createMockView()

  // Board tab (desktop): shows holdReason and both order-scoped & global open decisions, ZERO mutation buttons
  const boardTree = panelSpec.render(view, {
    sessionId: "s1",
    directory: "/home/kit",
    active: true,
    placement: "side",
    width: 900,
    height: 700,
  })
  const boardText = collectText(boardTree).join(" | ")
  assert.match(boardText, /workspace has unsaved changes/i)
  assert.match(boardText, /Keep uncommitted edits\?/)
  assert.match(boardText, /Pause overnight intake\?/)
  assert.match(boardText, /ORD-HELD/)
  assert.match(boardText, /core/)
  assert.match(boardText, /Head Chef/i)

  // Compact list mode (width 480) still surfaces the selected order's decision!
  const compactBoardTree = panelSpec.render(view, {
    sessionId: "s1",
    directory: "/home/kit",
    active: true,
    placement: "side",
    width: 480,
    height: 700,
  })
  const compactBoardText = collectText(compactBoardTree).join(" | ")
  assert.match(compactBoardText, /Keep uncommitted edits\?/)
  assert.match(compactBoardText, /Pause overnight intake\?/)

  const buttonTexts = findAll(boardTree, (n) => n.type === "button").map((b) => String(b.props?.text ?? ""))
  for (const label of buttonTexts) {
    assert.doesNotMatch(label, /approve|reject|answer|recover|discard|keep|pause|dismiss/i)
  }

  // Stations tab: shows compact supervisor status, knowledgePending, redacted error, stays quiet when idle
  store.setActiveTab("stations")
  const stationsTree = panelSpec.render(view, {
    sessionId: "s1",
    directory: "/home/kit",
    active: true,
    placement: "side",
    width: 900,
    height: 700,
  })
  const coreCard = findByKey(stationsTree, "rail-station-card-core")
  const quietCard = findByKey(stationsTree, "rail-station-card-quiet")
  assert.ok(coreCard)
  assert.ok(quietCard)
  const coreText = collectText(coreCard).join(" | ")
  assert.match(coreText, /degraded/i)
  assert.match(coreText, /3.*knowledge/i)
  assert.match(coreText, /Head Chef will check the station/)
  assert.doesNotMatch(coreText, /rate_limited/)
  assert.ok(findAll(coreCard, n => n.type === "text").every(n => n.props.selectable))
  const quietText = collectText(quietCard).join(" | ")
  assert.match(quietText, /Supervisor: idle/i)
  assert.doesNotMatch(quietText, /error|warning|degraded|knowledge|0k tok/i)

  host.dispose()
})

test("Desktop GUI: trailing changed event stays debounced and switching location cancels pending invalidation", async () => {
  let resolveFirst
  let callCount = 0
  const host = makeGuiHostWithEvents({
    routedSession: { id: "s1", serverId: "local", directory: "/home/a" },
    rpcHandler: async () => {
      callCount += 1
      if (callCount === 1) {
        return new Promise((resolve) => {
          resolveFirst = () => resolve({ ok: true, status: 200, json: makeBaseGuiSnapshot() })
        })
      }
      return { ok: true, status: 200, json: makeBaseGuiSnapshot() }
    },
  })

  setupRailWindow(host.ctx, host.ui, host.scheduler)
  assert.equal(callCount, 1)

  // Event fires during in-flight fetch -> should NOT fire back-to-back on resolve; waits debounce
  host.emitRpcEvent("escoffier.rail", "changed", { profile: "home", rev: 2 })
  resolveFirst()
  await flushMicrotasks()
  assert.equal(callCount, 1)
  host.scheduler.advanceSeconds(0.2)
  await flushMicrotasks()
  assert.equal(callCount, 2)

  // Switch location cancels pending invalidation timer from location A
  host.emitRpcEvent("escoffier.rail", "changed", { profile: "home", rev: 3 })
  host.setRoutedSession({ id: "s2", serverId: "local", directory: "/home/b" })
  await flushMicrotasks()
  assert.equal(callCount, 3)
  host.scheduler.advanceSeconds(0.2)
  await flushMicrotasks()
  assert.equal(callCount, 3)

  host.dispose()
})

test("GUI and TUI contract normalizers handle optional supervisor, decisions, and holdReason safely", () => {
  const guiMinimal = normalizeGuiSnapshot({ asOf: 1000, cards: [] })
  assert.equal(guiMinimal.ok, true)
  assert.equal(guiMinimal.snapshot.decisions, null)
  assert.equal(isSupervisorAttentionNeeded(null), false)
  assert.match(formatHoldReason("worktree_dirty"), /workspace has unsaved changes/)
  assert.match(formatTuiHoldReason("external_pr_open"), /pull request is still open/)
  for (const format of [formatTuiHoldReason, formatHoldReason]) {
    assert.match(format("pr_present"), /pull request to check/)
    assert.match(format("unpushed_commits"), /still local/)
    assert.match(format("declare_unmerged_work_preserved"), /not been merged/)
    assert.match(format("dirty_or_ignored_worktree"), /unsaved changes/)
    assert.match(format("ses_private"), /workspace is still reserved/)
  }

  const raw = makeBaseGuiSnapshot({
    cards: [
      {
        id: "ORD-1",
        column: "cooking",
        stage: "held",
        stations: ["core"],
        agent: "chef-de-partie",
        createdAt: 1000,
        updatedAt: 2000,
        needsApproval: false,
        blocked: false,
        holdReason: "sensitive_path",
        nodes: [{ id: "n1", station: "core", state: "held", holdReason: "sensitive_path" }],
      },
    ],
    stations: [
      {
        id: "core",
        status: "held",
        agent: null,
        capacity: 1,
        activeCount: 1,
        queuedCount: 0,
        needsApproval: false,
        blocked: false,
        active: [],
        supervisor: {
          status: "error",
          lastSeenAt: 1000,
          lastEventAt: 1500,
          estimatedTokens: 45_000,
          compactions: 3,
          lastError: "sk-live-secret-token-1234567890",
          knowledgePending: 2,
        },
      },
    ],
    decisions: [
      {
        id: "d1",
        stationId: "core",
        orderId: "ORD-1",
        question: "Proceed?",
        options: [{ id: "ok", label: "OK" }],
        createdAt: 1500,
        reason: "sensitive_path",
      },
    ],
  })

  const gui = normalizeGuiSnapshot(raw)
  assert.equal(gui.ok, true)
  assert.equal(gui.snapshot.cards[0].holdReason, "sensitive_path")
  assert.equal(gui.snapshot.cards[0].nodes[0].holdReason, "sensitive_path")
  assert.equal(gui.snapshot.stations[0].supervisor.lastError, "redacted_error")
  assert.equal(gui.snapshot.stations[0].supervisor.knowledgePending, 2)
  assert.equal(isSupervisorAttentionNeeded(gui.snapshot.stations[0].supervisor), true)
  assert.equal(gui.snapshot.decisions.length, 1)

  const tui = normalizeTuiSnapshot(raw)
  assert.equal(tui.cards[0].holdReason, "sensitive_path")
  assert.equal(tui.cards[0].nodes[0].holdReason, "sensitive_path")
  assert.equal(tui.stations[0].supervisor.lastError, "redacted_error")
  assert.equal(tui.stations[0].supervisor.knowledgePending, 2)
  assert.equal(tui.decisions.length, 1)
})

test("generated escalation reports stay out of Rail, including legacy decision notices", async () => {
  const summary = "PR #19 on team/site merged. Reconcile abc123def (head_mismatch). Do not redo or land again."
  const report = "Report: ses_private /tmp/source.js:47 abc123def"
  const records = [
    { reason: "external_merge_unverified", category: "security", summary, question: summary },
    { reason: "failed", summary: report, question: report },
    { reason: "failed", summary: report },
    { reason: "failed", category: "product-purpose", questionSource: "question", summary: report, question: "Keep the free plan?" },
    { reason: "failed", category: "security", questionSource: "question", summary: report, question: "Choose a sign-in policy" },
    { reason: "failed", summary: `${report}?`, question: `${report}?` },
    { reason: "failed", summary: report, question: `${report}?` },
    { reason: "failed", questionSource: "question", summary: report },
    { reason: "external_merge_unverified", category: "security", questionSource: "question", summary,
      question: "Should we keep the new sign-in policy?", options: [{ id: "keep", label: "Keep it" }] },
    { reason: "external_merge_unverified", category: "security", questionSource: "generated", summary, question: `${report}?` },
  ].map((data, i) => ({
    space: "decision", key: `esc-${i}`,
    data: { kind: "human_decision", status: "pending", notifyOrigin: true, ...data },
  }))
  const projected = await projectRail({
    pass: { read: async () => ({ rev: 1, orders: [], tasks: [], records }) },
    now: 2000, profile: "home", stations: [],
  })
  assert.doesNotMatch(JSON.stringify(projected.decisions), /head_mismatch|abc123def|ses_private|source.js/)
  const rpc = sanitizeSnapshotOutput(projected)
  assert.equal(rpc.ok, true, rpc.reason)
  const gui = normalizeGuiSnapshot(rpc.value).snapshot.decisions
  assert.match(gui[0].question, /merged outside/)
  for (const i of [1, 2, 5, 6, 7]) assert.match(gui[i].question, /paused for guidance/)
  assert.equal(gui[3].question, "Keep the free plan?")
  assert.equal(gui[4].question, "Choose a sign-in policy")
  for (const decisions of [gui, normalizeTuiSnapshot(rpc.value).decisions]) {
    assert.equal(decisions[8].question, "Should we keep the new sign-in policy?")
    assert.equal(decisions[8].personal, true)
    assert.equal(decisions[8].options[0].label, "Keep it")
    assert.equal(decisions[9].question, gui[0].question)
  }
  const raw = makeBaseGuiSnapshot({ decisions: [
    { id: "esc-1", reason: "external_merge_unverified", question: `[security] ${summary}` },
    { id: "esc-2", question: `[uncategorized] ${report}` },
    { id: "esc-3", question: `[product-purpose] ${report} chef/demo/topic?`, options: [{ id: "keep", label: "Keep it" }] },
    { id: "esc-4", category: "security", question: `${report}?` },
    { id: "esc-5", question: `${report}?` },
  ] })
  for (const legacy of [normalizeGuiSnapshot(raw).snapshot.decisions, normalizeTuiSnapshot(raw).decisions]) {
    assert.equal(legacy[0].question, gui[0].question)
    assert.equal(legacy[1].question, gui[1].question)
    assert.match(legacy[2].question, /product goal/)
    assert.equal(legacy[2].options[0].label, "Keep it")
    assert.match(legacy[3].question, /security decision/)
    assert.equal(legacy[4].question, gui[1].question)
    assert.doesNotMatch(JSON.stringify(legacy), /ses_private|source.js|abc123def|chef\/demo/)
  }
})

test("legacy summaries stay hidden even when copied to question or ending in a question mark", async () => {
  const projected = await projectRail({
    pass: {
      read: async () => ({
        rev: 1,
        orders: [],
        tasks: [],
        records: [
          {
            space: "decision",
            key: "esc-prose-1",
            version: 1,
            createdAt: 1000,
            updatedAt: 1000,
            data: {
              kind: "human_decision",
              status: "pending",
              stationId: "lazysail",
              orderId: "lazysail-cove-crosswind",
              question: "Should we widen the cove channel?",
              summary: "Should we widen the cove channel?",
              reason: "Cook needs confirmation before editing harbor geometry",
            },
          },
          {
            space: "decision",
            key: "esc-prose-2",
            version: 1,
            createdAt: 1100,
            updatedAt: 1100,
            data: {
              kind: "human_decision",
              status: "pending",
              stationId: "lazysail",
              orderId: "lazysail-cove-crosswind",
              summary: "Which target branch?",
              reason: "Need target branch",
            },
          },
          {
            space: "decision",
            key: "esc-secret-3",
            version: 1,
            createdAt: 1200,
            updatedAt: 1200,
            data: {
              kind: "human_decision",
              status: "pending",
              stationId: "lazysail",
              orderId: "lazysail-cove-crosswind",
              summary: "Token issue",
              reason: "sk-live-secret-token-1234567890",
            },
          },
        ],
      }),
    },
    now: 2000,
    profile: "home",
    stations: [{ id: "lazysail", capacity: 1 }],
  })

  assert.equal(projected.decisions.length, 3)
  assert.match(projected.decisions[0].question, /paused for guidance/)
  assert.equal(projected.decisions[0].reason, null)
  assert.match(projected.decisions[1].question, /paused for guidance/)
  assert.equal(projected.decisions[1].reason, null)
  assert.match(projected.decisions[2].question, /paused for guidance/)
  assert.equal(projected.decisions[2].reason, "redacted_reason")
})

test("structured escalation options project through RPC and render cleanly without idle noise or mid-word truncation", async () => {
  const longWords =
    "Choose the placement strategy for the starting anticyclone so wind at the cove blows from north to south across both departure and return approaches while preserving useful wind speed and respecting existing cove breeze overrides without collapsing high pressure lift across the subtropical ridge even when trades push weather vectors southwestward in outer waters near the archipelago channel boundary marker."
  const projected = await projectRail({
    pass: {
      read: async () => ({
        rev: 1,
        orders: [],
        tasks: [],
        records: [
          {
            space: "decision",
            key: "esc-structured-1",
            version: 1,
            createdAt: 1000,
            updatedAt: 1000,
            data: {
              kind: "human_decision",
              status: "pending",
              stationId: "wayfarers-path",
              orderId: "lazysail-cove-crosswind",
              questionSource: "question",
              question: longWords,
              options: [
                { id: "opt-1", label: "Optimize for 180 deg", description: "Preserve lift & cove_breeze", recommended: true },
                { id: "opt-2", label: "Due west (-0.8 sigma)", description: "Closer to 180 deg with trades" },
                { id: "opt-3", label: "Broaden scope", description: "Adjust lift & cove_breeze" },
              ],
            },
          },
        ],
      }),
    },
    now: 2000,
    profile: "home",
    stations: [{ id: "wayfarers-path", capacity: 1 }],
  })

  assert.equal(projected.decisions.length, 1)
  const d = projected.decisions[0]
  assert.ok(d.question.length <= 400)
  assert.equal(d.question.endsWith("…"), true)
  // Word-boundary check: truncation cut cleanly at a space before "…".
  assert.equal((`[uncategorized] ${longWords}`).startsWith(`${d.question.slice(0, -1)} `), true)
  assert.equal(d.options.length, 3)
  assert.equal(d.options[0].recommended, true)
  assert.equal(d.options[0].description, "Preserve lift & cove_breeze")

  const host = createMockGuiHost({
    routedSession: { id: "s1", serverId: "local", directory: "/home/kit" },
    rpcHandler: async () => ({
      ok: true,
      status: 200,
      json: {
        asOf: 2000,
        counts: { orders: 0, cooking: 1, served: 0 },
        total: 1,
        settings: { servedRetentionHours: 24, autoRefreshSeconds: 10, showAgent: true, showElapsedTime: true, highlightApprovals: true },
        cards: [
          {
            id: "lazysail-cove-crosswind",
            column: "cooking",
            stage: "escalated",
            stations: ["wayfarers-path"],
            agent: "chef-de-partie",
            createdAt: 1000,
            updatedAt: 2000,
            needsApproval: true,
            blocked: true,
            nodes: [
              {
                id: "n1",
                station: "wayfarers-path",
                state: "sent",
                progress: {
                  claimed: true,
                  steps: [
                    { text: "Inspect wind math", status: "completed", note: null },
                    { text: "Escalated: awaiting choice", status: "stopped", note: null },
                    { text: "Implement placement", status: "pending", note: null },
                  ],
                  facts: [],
                  title: "Reposition anticyclone",
                  pr: null,
                  activity: { state: "idle", count: 0, lastAt: 1500, agents: [] },
                },
              },
            ],
          },
        ],
        stations: [{ id: "wayfarers-path", status: "running", agent: "chef-de-partie", capacity: 1, activeCount: 1, queuedCount: 0, needsApproval: true, blocked: true, active: [] }],
        decisions: [d],
      },
    }),
  })
  setupRailWindow(host.ctx, host.ui, host.scheduler, { now: () => 2000 })
  await flushMicrotasks()

  const panelSpec = host.contributions.panels.get("rail")
  const view = createMockView()
  const tree = panelSpec.render(view, { sessionId: "s1", directory: "/home/kit", active: true, placement: "side", width: 900, height: 700 })
  const txt = collectText(tree).join(" | ")
  assert.match(txt, /1\. Optimize for 180 deg/)
  assert.match(txt, /Recommended/)
  assert.match(txt, /Preserve lift & cove_breeze/)
  assert.doesNotMatch(txt, /No agent working right now/)
  // Progress checklist is collapsed by default when an order decision is open.
  assert.equal(findByKey(tree, "rail-steps-lazysail-cove-crosswind::n1"), null)
  host.dispose()
})
