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
  assert.ok(findByKey(tree, "rail-split-board"))
  assert.ok(findByKey(tree, "rail-triage-list"))
  assert.ok(findByKey(tree, "rail-inspector"))
  assert.equal(findByKey(tree, "rail-section-count-needs_you").props.content, "1")
  assert.equal(findByKey(tree, "rail-section-cooking"), null)
  assert.equal(findByKey(tree, "rail-section-queued"), null)
  assert.equal(findByKey(tree, "rail-section-served"), null)
  assert.equal(findByKey(tree, "rail-agents-working"), null)

  // Multi-node order renders vertical timeline with notify collapsed and PR #6 link inline
  assert.ok(findByKey(tree, "rail-task-escoffier-automation-rollout::notify"))
  assert.ok(findByKey(tree, "rail-task-escoffier-automation-rollout::scheduler"))
  assert.ok(findByKey(tree, "rail-task-escoffier-automation-rollout::rail"))
  assert.ok(findByKey(tree, "rail-task-escoffier-automation-rollout::preflight"))
  assert.ok(findByKey(tree, "rail-pr-escoffier-automation-rollout::notify"))
  assert.equal(findByKey(tree, "rail-steps-escoffier-automation-rollout::notify"), null)

  // Clicking completed node header expands its recorded cook checklist
  const toggle = findByKey(tree, "rail-task-header-escoffier-automation-rollout::notify")
  assert.ok(toggle)
  toggle.props.onPress({})

  const expanded = render()
  const stepsText = collectText(findByKey(expanded, "rail-steps-escoffier-automation-rollout::notify"))
  assert.ok(stepsText.includes("Implement notifications"))
  assert.ok(collectText(findByKey(expanded, "rail-inspector")).some((t) => t.includes("1 of 4 tasks done")))
  assert.equal(collectText(expanded).some((t) => /Ready for you to merge/i.test(t)), false)
  assert.ok(collectText(findByKey(expanded, "rail-inspector")).some((t) => /Recorded cook checklist|Cook-reported steps/i.test(t)))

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

test("Desktop GUI switches selected order, uses compact detail/back at width 480, and resets on location switch", async () => {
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
  assert.equal(findByKey(tree, "rail-section-count-needs_you").props.content, "1")
  assert.equal(findByKey(tree, "rail-section-count-cooking").props.content, "1")
  assert.ok(findByKey(tree, "rail-task-escoffier-automation-rollout::notify"))

  // Select other order in left triage list -> updates inspector
  findByKey(tree, "rail-order-row-other-order-9").props.onPress({})
  tree = render(960)
  assert.ok(collectText(findByKey(tree, "rail-inspector")).some((t) => t.includes("other-order-9")))
  assert.equal(findByKey(tree, "rail-task-escoffier-automation-rollout::notify"), null)

  // Narrow width 480 shows compact detail with Back button since an order was just selected
  const compactDetail = render(480)
  assert.ok(findByKey(compactDetail, "rail-compact-detail"))
  assert.ok(findByKey(compactDetail, "rail-inspector-back"))

  // Location switch resets compact detail back to list
  host.setRoutedSession({ id: "s2", serverId: "local", directory: "/work/other" })
  host.scheduler.flushDeferred()
  await flushMicrotasks()
  const otherCompact = render(480, { sessionId: "s2", directory: "/work/other" })
  assert.ok(findByKey(otherCompact, "rail-compact-board"))
  assert.equal(findByKey(otherCompact, "rail-compact-detail"), null)

  host.dispose()
})

test("Desktop GUI uses collision-free keys for hyphenated orderId/nodeId pairs", async () => {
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
    nodes: [
      { id: nodeId, station: "core", state: "queued", lane: "orders", phase: "queued", nodeStage: "queued", dependsOn: [], waitingOn: [], dismissed: false, progress: null },
      { id: `${nodeId}-2`, station: "core", state: "queued", lane: "orders", phase: "queued", nodeStage: "queued", dependsOn: [], waitingOn: [], dismissed: false, progress: null },
    ],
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

  const panel = host.contributions.panels.get("rail")
  const render = () => panel.render(createMockView(), {
    sessionId: "s1",
    directory: "/home/kit",
    active: true,
    placement: "side",
    width: 960,
    height: 760,
  })
  const tree = render()
  const r1 = findByKey(tree, "rail-order-row-foo-bar")
  const r2 = findByKey(tree, "rail-order-row-foo")
  assert.ok(r1 && r2 && r1 !== r2)
  r1.props.onPress({})
  assert.ok(findByKey(render(), "rail-task-foo-bar::baz"))
  r2.props.onPress({})
  assert.ok(findByKey(render(), "rail-task-foo::bar-baz"))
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
