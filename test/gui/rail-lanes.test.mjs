import assert from "node:assert/strict"
import test from "node:test"
import { classifyNodeLane } from "../../src/gui/contract.ts"
import { setupRailWindow } from "../../src/gui/rail-window.ts"
import { collectText, createMockGuiHost, createMockView, findAll, findByKey, flushMicrotasks } from "./helpers.mjs"

const AS_OF = 1_700_000_000_000

function rolloutSnapshot(extraCards = []) {
  return {
    asOf: AS_OF,
    settings: {
      servedRetentionHours: 24,
      autoRefreshSeconds: 15,
      showAgent: true,
      showElapsedTime: true,
      highlightApprovals: true,
    },
    counts: { orders: 1, cooking: 0, served: 0 },
    total: 1 + extraCards.length,
    stations: [],
    cards: [
      {
        id: "escoffier-automation-rollout",
        column: "orders",
        stage: "failed, needs you",
        stations: ["escoffier"],
        agent: null,
        createdAt: AS_OF - 10_000,
        updatedAt: AS_OF - 1_000,
        startedAt: AS_OF - 9_000,
        needsApproval: false,
        blocked: true,
        nodes: [
          {
            id: "notify",
            station: "escoffier",
            state: "done",
            lane: "served",
            phase: "served",
            nodeStage: "merged",
            dependsOn: [],
            waitingOn: [],
            dismissed: false,
            progress: {
              claimed: true,
              title: "Notify origin sessions",
              steps: [
                { text: "Implement notifications", status: "pending", note: null },
                { text: "Merged", status: "completed", note: null },
              ],
              facts: [],
              pr: { number: 6, url: "https://github.com/patrick-leb/escoffier/pull/6" },
              prState: { state: "merged", checkedAt: AS_OF, source: "forge", stale: false },
              activity: null,
            },
          },
          {
            id: "scheduler",
            station: "escoffier",
            state: "reserved",
            lane: "orders",
            phase: "blocked",
            nodeStage: "escalated, needs you",
            dependsOn: [],
            waitingOn: [],
            dismissed: false,
            progress: {
              claimed: false,
              title: "Schedule backlog ticks",
              steps: [{ text: "Merged", status: "completed", note: null }],
              facts: ["Escalated"],
              pr: { number: 7, url: "https://github.com/patrick-leb/escoffier/pull/7" },
              prState: { state: "merged", checkedAt: AS_OF, source: "forge", stale: false },
              activity: null,
            },
          },
          {
            id: "rail",
            station: "escoffier",
            state: "waiting",
            lane: "orders",
            phase: "waiting",
            nodeStage: "waiting",
            dependsOn: ["scheduler"],
            waitingOn: ["scheduler"],
            dismissed: false,
            progress: null,
          },
          {
            id: "preflight",
            station: "escoffier",
            state: "waiting",
            lane: "orders",
            phase: "waiting",
            nodeStage: "waiting",
            dependsOn: ["rail", "notify"],
            waitingOn: ["rail"],
            dismissed: false,
            progress: null,
          },
        ],
      },
      ...extraCards,
    ],
  }
}

test("Desktop GUI renders exact rollout repro, collapsed honest checklist, and zero mutation buttons", async () => {
  const host = createMockGuiHost({
    routedSession: { id: "s1", serverId: "local", directory: "/home/kit" },
    rpcHandler: async () => ({ ok: true, status: 200, json: rolloutSnapshot() }),
  })
  setupRailWindow(host.ctx, host.ui, host.scheduler, { now: () => AS_OF })
  await flushMicrotasks()

  const panel = host.contributions.panels.get("rail")
  const render = () =>
    panel.render(createMockView(), {
      sessionId: "s1",
      directory: "/home/kit",
      active: true,
      placement: "side",
      width: 960,
      height: 760,
    })

  const tree = render()
  assert.equal(findByKey(tree, "rail-col-count-orders").props.text, "3")
  assert.equal(findByKey(tree, "rail-col-count-cooking").props.text, "0")
  assert.equal(findByKey(tree, "rail-col-count-served").props.text, "1")
  assert.equal(findByKey(tree, "rail-agents-working"), null)

  // Completed claimed checklist starts collapsed and expands with honest notice.
  assert.equal(findByKey(tree, "rail-steps-escoffier-automation-rollout::notify"), null)
  const toggle = findByKey(tree, "rail-checklist-toggle-escoffier-automation-rollout::notify")
  assert.ok(toggle)
  assert.equal(toggle.props.text, "Cook checklist (1/2 checked)")
  toggle.props.onPress({})

  const expanded = render()
  const stepsText = collectText(findByKey(expanded, "rail-steps-escoffier-automation-rollout::notify"))
  assert.ok(stepsText.includes("Recorded cook checklist (not updated after completion)"))
  assert.equal(collectText(expanded).some((t) => /Ready for you to merge/i.test(t)), false)
  assert.ok(collectText(expanded).some((t) => t.includes("1/4 done")))

  // Sidebar counts match per-node lane counts when unpaginated (3 / 0 / 1).
  const sidebarTree = host.contributions.slots.get("sidebar").render(createMockView(), { server: "local", directory: "/home/kit" })
  assert.equal(collectText(findByKey(sidebarTree, "rail-sidebar-count-orders"))[0], "3")
  assert.equal(collectText(findByKey(sidebarTree, "rail-sidebar-count-cooking"))[0], "0")
  assert.equal(collectText(findByKey(sidebarTree, "rail-sidebar-count-served"))[0], "1")

  for (const btn of findAll(expanded, (n) => n.type === "button")) {
    assert.doesNotMatch(String(btn.props.text ?? ""), /approve|reject|cancel|dispatch|delete|mutate/i)
  }
  host.dispose()
})

test("Desktop GUI isolates orders across lanes, clears on button & location switch, and works at width 480", async () => {
  const otherCard = {
    id: "other-order-9",
    column: "cooking",
    stage: "running",
    stations: ["web"],
    agent: null,
    createdAt: AS_OF - 5_000,
    updatedAt: AS_OF - 500,
    startedAt: AS_OF - 4_000,
    needsApproval: false,
    blocked: false,
    nodes: [{ id: "build", station: "web", state: "sent", lane: "cooking", phase: "coding", nodeStage: "coding", dependsOn: [], waitingOn: [], dismissed: false, progress: null }],
  }
  const host = createMockGuiHost({
    routedSession: { id: "s1", serverId: "local", directory: "/home/kit" },
    rpcHandler: async () => ({ ok: true, status: 200, json: rolloutSnapshot([otherCard]) }),
  })
  setupRailWindow(host.ctx, host.ui, host.scheduler, { now: () => AS_OF })
  await flushMicrotasks()

  const panel = host.contributions.panels.get("rail")
  const render = (width = 960, target = { sessionId: "s1", directory: "/home/kit" }) =>
    panel.render(createMockView(), {
      sessionId: target.sessionId,
      directory: target.directory,
      active: true,
      placement: "side",
      width,
      height: 760,
    })

  let tree = render(960)
  assert.equal(findByKey(tree, "rail-col-count-orders").props.text, "3")
  assert.equal(findByKey(tree, "rail-col-count-cooking").props.text, "1")
  assert.equal(findByKey(tree, "rail-col-count-served").props.text, "1")

  // Isolate rollout order via badge button
  findByKey(tree, "rail-order-badge-escoffier-automation-rollout::notify").props.onPress({})
  tree = render(960)
  assert.ok(findByKey(tree, "rail-order-isolation-banner"))
  assert.equal(findByKey(tree, "rail-col-count-orders").props.text, "3")
  assert.equal(findByKey(tree, "rail-col-count-cooking").props.text, "0")
  assert.equal(findByKey(tree, "rail-col-count-served").props.text, "1")
  assert.equal(findByKey(tree, "rail-card-other-order-9::build"), null)

  // Narrow width 480 renders compact board with isolation banner & accurate counts
  const compact = render(480)
  assert.ok(findByKey(compact, "rail-compact-board"))
  assert.ok(findByKey(compact, "rail-order-isolation-banner"))
  assert.equal(findByKey(compact, "rail-col-count-orders").props.text, "3")
  assert.equal(findByKey(compact, "rail-col-count-cooking").props.text, "0")
  assert.equal(findByKey(compact, "rail-col-count-served").props.text, "1")

  // Clear filter restores all items
  findByKey(compact, "rail-order-isolation-clear").props.onPress({})
  tree = render(960)
  assert.equal(findByKey(tree, "rail-order-isolation-banner"), null)
  assert.equal(findByKey(tree, "rail-col-count-cooking").props.text, "1")

  // Location switch clears active isolation filter
  findByKey(tree, "rail-order-badge-escoffier-automation-rollout::notify").props.onPress({})
  assert.ok(findByKey(render(960), "rail-order-isolation-banner"))
  host.setRoutedSession({ id: "s2", serverId: "local", directory: "/work/other" })
  host.scheduler.flushDeferred()
  await flushMicrotasks()
  assert.equal(findByKey(render(960, { sessionId: "s2", directory: "/work/other" }), "rail-order-isolation-banner"), null)
  host.setRoutedSession({ id: "s1", serverId: "local", directory: "/home/kit" })
  host.scheduler.flushDeferred()
  await flushMicrotasks()
  assert.equal(findByKey(render(960), "rail-order-isolation-banner"), null)

  host.dispose()
})

test("Desktop GUI uses collision-free card keys for hyphenated orderId/nodeId pairs", async () => {
  const mkCard = (orderId, nodeId) => ({
    id: orderId,
    column: "orders",
    stage: "queued",
    stations: ["core"],
    agent: null,
    createdAt: AS_OF,
    updatedAt: AS_OF,
    startedAt: null,
    needsApproval: false,
    blocked: false,
    nodes: [{ id: nodeId, station: "core", state: "queued", lane: "orders", phase: "queued", nodeStage: "queued", dependsOn: [], waitingOn: [], dismissed: false, progress: null }],
  })
  const host = createMockGuiHost({
    routedSession: { id: "s1", serverId: "local", directory: "/home/kit" },
    rpcHandler: async () => ({
      ok: true,
      status: 200,
      json: {
        ...rolloutSnapshot(),
        counts: { orders: 2, cooking: 0, served: 0 },
        total: 2,
        cards: [mkCard("foo-bar", "baz"), mkCard("foo", "bar-baz")],
      },
    }),
  })
  setupRailWindow(host.ctx, host.ui, host.scheduler, { now: () => AS_OF })
  await flushMicrotasks()

  const tree = host.contributions.panels.get("rail").render(createMockView(), {
    sessionId: "s1",
    directory: "/home/kit",
    active: true,
    placement: "side",
    width: 960,
    height: 760,
  })
  const k1 = findByKey(tree, "rail-card-foo-bar::baz")
  const k2 = findByKey(tree, "rail-card-foo::bar-baz")
  assert.ok(k1)
  assert.ok(k2)
  assert.notEqual(k1, k2)
  host.dispose()
})

test("Desktop lanes: a running node that holds its slot shows its real stage", () => {
  const stage = (nodeState, over) => classifyNodeLane({ nodeState, held: true, ...over }).stage
  assert.equal(stage("sent", { activity: { state: "active", count: 1, lastAt: AS_OF, agents: [] } }), "coding")
  assert.equal(stage("sent", { boardState: "WAITING_REVIEW" }), "review wait")
  assert.equal(stage("sent", { boardState: "CI_RUNNING" }), "CI wait")
  assert.equal(stage("sent", { boardState: "CANCELLED" }), "cancelled · slot held")
  assert.equal(stage("done"), "finishing · slot held")
  assert.equal(stage("cancelled"), "cancelled · slot held")
})
