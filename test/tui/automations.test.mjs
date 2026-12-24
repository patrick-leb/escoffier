import assert from "node:assert/strict"
import test from "node:test"
import { createRailController } from "../../src/tui/controller.js"
import {
  RAIL_VIEWS,
  formatAutomationCadence,
  formatAutomationsTabLabel,
  normalizeSnapshot,
  parseRailNavigationInput,
} from "../../src/tui/model.js"

const NOW = 1_700_000_000_000

function makeSnap(automations) {
  const base = {
    asOf: NOW,
    settings: { servedRetentionHours: 24, autoRefreshSeconds: 10, showAgent: true, showElapsedTime: true, highlightApprovals: true },
    counts: { orders: 1, cooking: 0, served: 0 },
    total: 1,
    cards: [
      { id: "ord-1", column: "orders", stage: "queued", stations: ["demo"], agent: null, createdAt: NOW, updatedAt: NOW, needsApproval: false, blocked: false, nodes: [] },
    ],
    stations: [],
  }
  if (automations !== undefined) base.automations = automations
  return base
}

function makeAuto(overrides = {}) {
  return {
    jobId: "nightly-backlog",
    kind: "deterministic",
    paused: false,
    nextDue: NOW + 60_000,
    lastAttempt: null,
    lastSuccess: null,
    skipped: 0,
    lastError: null,
    lockActive: false,
    lockState: null,
    activeOrderId: "ord-1",
    activeSource: "github:example/demo#1",
    activeIssueUrl: "https://github.com/example/demo/issues/1",
    history: [],
    stations: ["demo"],
    cron: "*/15 * * * *",
    zone: "UTC",
    catchupMs: 0,
    repo: "example/demo",
    counts: { runs: 1, agents: 0, skips: null },
    controls: { available: true, mode: "head_session", reason: null },
    ...overrides,
  }
}

test("TUI automations model: RAIL_VIEWS, parseRailNavigationInput, normalization, and formatting", () => {
  assert.deepEqual(RAIL_VIEWS, ["board", "stations", "automations"])
  assert.deepEqual(parseRailNavigationInput("automations"), { view: "automations", query: "", offset: 0 })
  assert.deepEqual(parseRailNavigationInput("AUTOMATIONS"), { view: "automations", query: "", offset: 0 })

  const legacy = normalizeSnapshot(makeSnap(undefined))
  assert.equal(legacy.automations, null)
  assert.equal(formatAutomationsTabLabel(null), "Automations")

  const empty = normalizeSnapshot(makeSnap([]))
  assert.deepEqual(empty.automations, [])
  assert.equal(formatAutomationsTabLabel([]), "Automations (0)")

  const sanitized = normalizeSnapshot(
    makeSnap([makeAuto({ activeIssueUrl: "javascript:alert(1)", activeSource: null, counts: { runs: null, agents: 0, skips: null } })]),
  )
  assert.equal(sanitized.automations[0].activeIssueUrl, null)
  assert.deepEqual(sanitized.automations[0].counts, { runs: null, agents: 0, skips: null })
  assert.equal(formatAutomationCadence(sanitized.automations[0]), "*/15 * * * * · UTC · no catchup")
})

test("TUI controller cycles views, navigates automations, builds consent-gated notices, and opens linked orders", async () => {
  let calls = 0
  const ctrl = createRailController({
    rpcClient: {
      snapshot: async () => {
        calls += 1
        return makeSnap([
          makeAuto({ jobId: "job-a", activeOrderId: "ord-1" }),
          makeAuto({ jobId: "job-b", paused: true, controls: { available: false, mode: "unavailable", reason: "not_head_location" } }),
        ])
      },
    },
    now: () => NOW,
  })
  try {
    await ctrl.refresh()
    assert.equal(ctrl.getState().view, "board")
    assert.equal(ctrl.toggleView(), "stations")
    assert.equal(ctrl.toggleView(), "automations")
    assert.equal(ctrl.toggleView(), "board")

    ctrl.setView("automations")
    assert.equal(ctrl.navigateAutomation("down"), 1)
    assert.equal(ctrl.navigateAutomation("up"), 0)

    const callsBefore = calls
    const allowed = ctrl.requestAutomationAction("job-a", "pause")
    assert.equal(allowed.allowed, true)
    assert.equal(allowed.command, 'pass_schedule({ jobId: "job-a", action: "pause" })')

    const denied = ctrl.requestAutomationAction("job-b", "resume")
    assert.equal(denied.allowed, false)
    assert.equal(denied.command, null)
    assert.match(denied.message, /not the Head Chef location/)

    ctrl.clearAutomationNotice()
    assert.equal(ctrl.getState().automationNotice, null)

    ctrl.openOrderFromAutomation("ord-1")
    assert.equal(ctrl.getState().view, "board")
    assert.equal(ctrl.getState().isolatedOrderId, "ord-1")
    assert.equal(calls, callsBefore, "automation actions and order jumps must never call RPC")

    // With an active Board search query, openOrderFromAutomation clears query, resets offset, and refreshes
    await ctrl.setQuery("unmatched-filter")
    ctrl.setView("automations")
    const callsBeforeQueryJump = calls
    ctrl.openOrderFromAutomation("ord-1")
    await Promise.resolve()
    assert.equal(ctrl.getState().view, "board")
    assert.equal(ctrl.getState().isolatedOrderId, "ord-1")
    assert.equal(ctrl.getState().query, "")
    assert.equal(ctrl.getState().offset, 0)
    assert.equal(calls, callsBeforeQueryJump + 1)
  } finally {
    ctrl.dispose()
  }
})
