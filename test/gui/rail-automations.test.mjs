import test from "node:test"
import assert from "node:assert/strict"

import { setupRailWindow } from "../../src/gui/rail-window.ts"
import {
  buildScheduleGuidance,
  deriveAutomationStatus,
  formatCadence,
  formatSkipBreakdown,
  formatTimestampLabel,
  isSafeGitHubIssueUrl,
  normalizeSnapshot,
  summarizeAutomations,
} from "../../src/gui/contract.ts"
import { normalizeSnapshot as normalizeTuiSnapshot } from "../../src/tui/model.js"
import {
  collectText,
  createMockGuiHost,
  createMockView,
  findAll,
  findByKey,
  flushMicrotasks,
} from "./helpers.mjs"

const BASE_NOW = 1_700_000_000_000

function makeSnapshot(overrides = {}) {
  const snap = {
    asOf: BASE_NOW,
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
        id: "ord-backlog-9",
        column: "orders",
        stage: "queued",
        stations: ["demo"],
        agent: null,
        createdAt: BASE_NOW - 10_000,
        updatedAt: BASE_NOW - 5_000,
        needsApproval: false,
        blocked: false,
        nodes: [{ id: "n1", station: "demo", state: "queued" }],
      },
    ],
    stations: [],
    ...overrides,
  }
  return snap
}

function makeAutomation(overrides = {}) {
  return {
    jobId: "nightly-backlog",
    kind: "deterministic",
    paused: false,
    nextDue: BASE_NOW + 300_000,
    lastAttempt: BASE_NOW - 60_000,
    lastSuccess: BASE_NOW - 60_000,
    skipped: 0,
    lastError: null,
    lockActive: false,
    lockState: null,
    activeOrderId: null,
    activeSource: null,
    activeIssueUrl: null,
    history: [],
    stations: ["demo"],
    cron: "*/15 * * * *",
    zone: "UTC",
    catchupMs: 0,
    repo: "example/demo",
    counts: { runs: 0, agents: 0, skips: 0 },
    controls: { available: true, mode: "head_session", reason: null },
    ...overrides,
  }
}

test("contract helpers validate URLs, cadence, timestamps, nullable counts, and guidance", () => {
  assert.equal(isSafeGitHubIssueUrl("https://github.com/example/demo/issues/42"), true)
  const unsafeUrls = [
    "http://github.com/example/demo/issues/42",
    "javascript:alert(1)",
    "https://github.com/example/demo/pull/42",
    "https://github.com/example/demo/issues/42?redirect=https://evil.example",
    "https://github.com/example/demo/issues/42#frag",
    "https://github.com/example/demo/../other/issues/42",
    "https://github.com/example/demo/issues/42/comments",
    "https://github.com/example/demo/issues/42/",
    "https://github.com@evil.com/example/demo/issues/42",
    "https://github.com/example/demo/issues/0",
    "https://github.com/example/demo/issues/01",
  ]
  for (const url of unsafeUrls) {
    assert.equal(isSafeGitHubIssueUrl(url), false, `expected unsafe URL rejected: ${url}`)
  }

  assert.equal(
    formatCadence(makeAutomation({ cron: "0 9 * * *", zone: "America/Toronto", catchupMs: 0 })),
    "0 9 * * * · America/Toronto · no catchup",
  )
  assert.equal(
    formatCadence(makeAutomation({ cron: null, zone: null, catchupMs: null })),
    "Unknown cadence",
  )
  assert.equal(formatTimestampLabel(null, "Unknown"), "Unknown")
  assert.equal(formatTimestampLabel(null, "Never"), "Never")
  assert.equal(formatTimestampLabel(BASE_NOW), "2023-11-14 22:13:20Z")

  assert.equal(
    formatSkipBreakdown({ pull_request: 1, assigned: 0, label: 2, too_new: 0, already_tracked: 0, suppressed: 0, linked_pr: 0, blocked_by: 1, milestone: 2 }),
    "1 PR · 2 label · 1 blocked · 2 milestone",
  )
  assert.equal(
    formatSkipBreakdown({ pull_request: 0, assigned: 0, label: 0, too_new: 0, already_tracked: 0, suppressed: 0, linked_pr: 0 }),
    "0 skips",
  )

  const okGuide = buildScheduleGuidance("nightly-backlog", "pause", { available: true, mode: "head_session", reason: null })
  assert.equal(okGuide.allowed, true)
  assert.equal(okGuide.command, 'pass_schedule({ jobId: "nightly-backlog", action: "pause" })')
  assert.match(okGuide.message, /consent/)

  const blockedGuide = buildScheduleGuidance("nightly-backlog", "run", { available: false, mode: "unavailable", reason: "not_head_location" })
  assert.equal(blockedGuide.allowed, false)
  assert.equal(blockedGuide.command, null)
  assert.match(blockedGuide.message, /not the Head Chef location/)

  const unknownGuide = buildScheduleGuidance("nightly-backlog", "resume", null)
  assert.equal(unknownGuide.allowed, false)
  assert.match(unknownGuide.message, /unknown/i)

  const summary = summarizeAutomations([
    makeAutomation({ jobId: "a" }),
    makeAutomation({ jobId: "b", paused: true }),
    makeAutomation({ jobId: "c", lockActive: true }),
    makeAutomation({ jobId: "d", lastError: "rate_limited" }),
  ])
  assert.deepEqual(summary, { total: 4, active: 1, paused: 1, locked: 1, errors: 1, unknown: 0 })
  assert.equal(deriveAutomationStatus(null), "unknown")

  // Omitted automations -> null; empty -> []; unsafe URLs stripped; null counts preserved
  const legacy = normalizeSnapshot(makeSnapshot())
  assert.equal(legacy.ok, true)
  assert.equal(legacy.snapshot.automations, null)

  const withUnsafe = normalizeSnapshot(
    makeSnapshot({
      automations: [
        makeAutomation({
          activeIssueUrl: "javascript:alert(1)",
          activeSource: null,
          counts: { runs: null, agents: 0, skips: null },
          history: [
            {
              runId: "r-1",
              at: BASE_NOW,
              status: "dispatched",
              reason: "raw secret",
              orderId: "ord-backlog-9",
              source: null,
              issueNumber: 9,
              issueUrl: "http://evil.example.com/issues/9",
              skips: { pull_request: 0, assigned: 0, label: 0, too_new: 0, already_tracked: 0, suppressed: 0, linked_pr: 0 },
            },
          ],
        }),
      ],
    }),
  )
  assert.equal(withUnsafe.ok, true)
  const item = withUnsafe.snapshot.automations[0]
  assert.equal(item.activeIssueUrl, null)
  assert.equal(item.history[0].issueUrl, null)
  assert.equal(item.history[0].reason, "redacted_error")
  assert.deepEqual(item.counts, { runs: null, agents: 0, skips: null })
})

test("GUI Automations tab renders unknown, empty, populated, consent-gated notices, disabled controls, links, and compact accessibility", async () => {
  let rpcCalls = 0
  let nextSnap = makeSnapshot()
  const host = createMockGuiHost({
    routedSession: { directory: "/work/demo" },
    rpcHandler: async () => {
      rpcCalls += 1
      return { ok: true, status: 200, json: nextSnap }
    },
  })

  const { store, searchEditor } = setupRailWindow(host.ctx, host.ui, host.scheduler, { now: () => BASE_NOW })
  await flushMicrotasks()

  const panel = host.contributions.panels.get("rail")
  const sidebar = host.contributions.slots.get("sidebar")
  const view = createMockView()

  // 1. Omitted automations -> sidebar button hidden, tab shows "Automation inventory unknown"
  const sidebarLegacy = sidebar.render(view, { server: "local", directory: "/work/demo" })
  assert.equal(findByKey(sidebarLegacy, "rail-sidebar-open-automations"), null)

  store.setActiveTab("automations")
  const unknownTree = panel.render(view, { server: "local", directory: "/work/demo", width: 900 })
  assert.match(collectText(unknownTree).join(" "), /Automation inventory unknown/)

  // 2. Empty automations -> "No automations configured", sidebar button hidden
  nextSnap = makeSnapshot({ automations: [] })
  await store.refreshActive()
  const emptyTree = panel.render(view, { server: "local", directory: "/work/demo", width: 900 })
  assert.match(collectText(emptyTree).join(" "), /No automations configured/)
  assert.equal(findByKey(sidebar.render(view, { server: "local", directory: "/work/demo" }), "rail-sidebar-open-automations"), null)

  // 3. Populated: active (with unknown counts + links + history), paused, locked, error + unavailable controls
  nextSnap = makeSnapshot({
    automations: [
      makeAutomation({
        jobId: "intake-main",
        lockActive: true,
        lockState: "awaiting_terminal_release",
        activeOrderId: "ord-backlog-9",
        activeSource: "github:example/demo#9",
        activeIssueUrl: "https://github.com/example/demo/issues/9",
        counts: { runs: 2, agents: 0, skips: null },
        lastAttempt: null,
        lastSuccess: null,
        history: [
          {
            runId: "run-1",
            at: BASE_NOW - 120_000,
            status: "capacity_full",
            reason: "ses_private",
            orderId: "ord-backlog-9",
            source: "github:example/demo#9",
            issueNumber: 9,
            issueUrl: "https://github.com/example/demo/issues/9",
            skips: { pull_request: 1, assigned: 0, label: 2, too_new: 0, already_tracked: 0, suppressed: 0, linked_pr: 0, blocked_by: 1, milestone: 2 },
          },
        ],
      }),
      makeAutomation({
        jobId: "paused-job",
        paused: true,
        lastError: "rate_limited",
        controls: { available: false, mode: "unavailable", reason: "not_head_location" },
      }),
    ],
  })
  await store.refreshActive()

  const sidebarPop = sidebar.render(view, { server: "local", directory: "/work/demo" })
  assert.ok(findByKey(sidebarPop, "rail-sidebar-open-automations"))

  const callsBeforeUi = rpcCalls
  const tree = panel.render(view, { server: "local", directory: "/work/demo", width: 900 })
  const text = collectText(tree).join(" ")

  // Distinguishes measured 0 ("Agents: 0") from unknown ("Skips: Unknown") and missing schedule record ("Unknown")
  assert.match(text, /Runs: 2/)
  assert.match(text, /Agents: 0/)
  assert.match(text, /Skips: Unknown/)
  assert.match(text, /1 PR · 2 label/)
  assert.match(text, /A run is already active/)
  assert.match(text, /The last run had a problem/)
  assert.doesNotMatch(text, /rate_limited|awaiting_terminal_release/)
  const card = findByKey(tree, "rail-automation-card-intake-main")
  assert.ok(findAll(card, n => n.type === "text").every(n => n.props.selectable))
  assert.match(text, /Running/)
  assert.match(text, /Paused/)

  // Validated clickable GitHub issue link
  const issueBtn = findByKey(tree, "rail-automation-issue-intake-main")
  assert.ok(issueBtn)
  issueBtn.props.onPress()
  assert.deepEqual(host.openedUrls, ["https://github.com/example/demo/issues/9"])

  // Expandable history toggle (collapsed by default)
  assert.equal(findByKey(tree, "rail-automation-history-intake-main"), null)
  findByKey(tree, "rail-automation-history-toggle-intake-main").props.onPress()
  const expandedTree = panel.render(view, { server: "local", directory: "/work/demo", width: 900 })
  assert.ok(findByKey(expandedTree, "rail-automation-history-intake-main"))
  assert.ok(findByKey(expandedTree, "rail-automation-hist-issue-intake-main-0"))
  assert.match(collectText(expandedTree).join(" "), /No space available/)
  assert.doesNotMatch(collectText(expandedTree).join(" "), /capacity_full|ses_private/)

  // Controls enabled on head_session -> consent-gated notice ONLY (zero extra RPC calls!)
  const runBtn = findByKey(expandedTree, "rail-automation-run-intake-main")
  assert.equal(runBtn.props.disabled, false)
  assert.match(runBtn.props.label, /pass_schedule/)
  runBtn.props.onPress()
  const noticedTree = panel.render(view, { server: "local", directory: "/work/demo", width: 900 })
  assert.ok(findByKey(noticedTree, "rail-automations-notice"))
  assert.equal(
    findByKey(noticedTree, "rail-automations-notice-cmd").props.content,
    'pass_schedule({ jobId: "intake-main", action: "run" })',
  )
  assert.equal(rpcCalls, callsBeforeUi, "clicking Run now must never mutate or call RPC")

  // Dismiss notice
  findByKey(noticedTree, "rail-automations-notice-dismiss").props.onPress()
  const dismissedTree = panel.render(view, { server: "local", directory: "/work/demo", width: 900 })
  assert.equal(findByKey(dismissedTree, "rail-automations-notice"), null)

  // Controls disabled when unavailable on non-head location
  const pausedRunBtn = findByKey(dismissedTree, "rail-automation-run-paused-job")
  const resumeBtn = findByKey(dismissedTree, "rail-automation-toggle-paused-job")
  assert.equal(pausedRunBtn.props.disabled, true)
  assert.equal(resumeBtn.props.disabled, true)
  assert.equal(resumeBtn.props.text, "Resume")
  assert.match(collectText(dismissedTree).join(" "), /Controls unavailable: not the Head Chef location/)

  // Compact layout renders cleanly with accessible card label
  const compactTree = panel.render(view, { server: "local", directory: "/work/demo", width: 520 })
  assert.match(findByKey(compactTree, "rail-automation-card-intake-main").props.label, /Automation intake-main, status Running/)

  // Order jump switches to Board tab & isolates orderId
  findByKey(compactTree, "rail-automation-order-intake-main").props.onPress()
  assert.equal(store.getActiveState().activeTab, "board")
  assert.equal(store.getActiveState().isolatedOrderId, "ord-backlog-9")
  assert.equal(rpcCalls, callsBeforeUi, "tab switching and order jumps must never call RPC or AI")

  // requestAutomationAction when controls.available === false and controls === null -> safe notice, zero RPC calls
  store.setActiveTab("automations")
  store.requestAutomationAction("paused-job", "run")
  assert.equal(store.getActiveState().automationNotice.allowed, false)
  assert.equal(store.getActiveState().automationNotice.command, null)
  assert.match(store.getActiveState().automationNotice.message, /not the Head Chef location/)
  assert.equal(rpcCalls, callsBeforeUi)

  nextSnap = makeSnapshot({
    automations: [makeAutomation({ jobId: "legacy-job", controls: undefined })],
  })
  await store.refreshActive()
  const callsAfterLegacy = rpcCalls
  store.requestAutomationAction("legacy-job", "run")
  assert.equal(store.getActiveState().automationNotice.allowed, false)
  assert.equal(store.getActiveState().automationNotice.command, null)
  assert.match(store.getActiveState().automationNotice.message, /unknown/i)
  assert.equal(rpcCalls, callsAfterLegacy)

  // Order jump clears active Board search query, resets offset, syncs searchEditor, and refreshes
  nextSnap = makeSnapshot({
    automations: [makeAutomation({ jobId: "intake-main", activeOrderId: "ord-backlog-9" })],
  })
  await store.refreshActive()
  store.setQuery("unmatched-filter", { immediate: true })
  await flushMicrotasks()
  store.setActiveTab("automations")
  searchEditor.SetText("unmatched-filter")
  const callsBeforeOrderJump = rpcCalls
  const jumpTree = panel.render(view, { server: "local", directory: "/work/demo", width: 900 })
  findByKey(jumpTree, "rail-automation-order-intake-main").props.onPress()
  await flushMicrotasks()
  assert.equal(store.getActiveState().activeTab, "board")
  assert.equal(store.getActiveState().isolatedOrderId, "ord-backlog-9")
  assert.equal(store.getActiveState().query, "")
  assert.equal(store.getActiveState().offset, 0)
  assert.equal(searchEditor.Text(), "")
  assert.equal(rpcCalls, callsBeforeOrderJump + 1)

  host.dispose()
})

test("GUI and TUI normalizeSnapshot normalize programs and default to [] when absent", () => {
  const withoutPrograms = makeSnapshot()
  const guiMissing = normalizeSnapshot(withoutPrograms)
  assert.equal(guiMissing.ok, true)
  assert.deepEqual(guiMissing.snapshot.programs, [])

  const tuiMissing = normalizeTuiSnapshot(withoutPrograms)
  assert.deepEqual(tuiMissing.programs, [])

  const withPrograms = makeSnapshot({
    programs: [
      {
        programId: "prg-1",
        name: "Release\n Train",
        blueprint: "release-train",
        status: "waiting_human",
        currentStageIndex: 1,
        totalStages: 3,
        currentStageId: "gate",
        pendingDecisions: 2,
        updatedAt: BASE_NOW,
      },
    ],
  })
  const guiWith = normalizeSnapshot(withPrograms)
  assert.equal(guiWith.ok, true)
  assert.equal(guiWith.snapshot.programs.length, 1)
  assert.equal(guiWith.snapshot.programs[0].programId, "prg-1")
  assert.equal(guiWith.snapshot.programs[0].name, "Release Train")
  assert.equal(guiWith.snapshot.programs[0].pendingDecisions, 2)

  const tuiWith = normalizeTuiSnapshot(withPrograms)
  assert.equal(tuiWith.programs.length, 1)
  assert.equal(tuiWith.programs[0].programId, "prg-1")
  assert.equal(tuiWith.programs[0].name, "Release Train")
  assert.equal(tuiWith.programs[0].pendingDecisions, 2)

  assert.equal(normalizeSnapshot(makeSnapshot({ programs: "bad" })).ok, false)
  assert.throws(() => normalizeTuiSnapshot(makeSnapshot({ programs: "bad" })), /programs/)
})
