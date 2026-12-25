import assert from "node:assert/strict"
import test from "node:test"
import { setupRailWindow } from "../../src/gui/rail-window.ts"
import { collectText, createMockGuiHost, createMockView, findAll, findByKey, flushMicrotasks } from "./helpers.mjs"

const asOf = 1_700_000_000_000
const URL = "https://github.com/example/demo/pull/7"
const step = (text, status, note = null) => ({ text, status, note })
const steps = [step("Read the code", "completed"), step("Fix the cart", "in_progress"), step("Ready for you to merge", "pending")]
const working = {
  state: "active", count: 3, lastAt: asOf,
  agents: [{ role: "chef-de-partie", title: "" }, { role: "cook-coder", title: "Write it" }, { role: "cook-tester", title: "Test it" }],
}
const progress = (over = {}) => ({ claimed: true, steps, facts: [], title: "Fix the empty cart", pr: null, activity: working, ...over })
const card = (over = {}, ...lists) => ({
  id: "ORD-1", column: "cooking", stage: "running", stations: ["demo"], agent: null, createdAt: asOf - 7_200_000,
  updatedAt: asOf, startedAt: asOf - 1_920_000, needsApproval: false, blocked: false,
  nodes: lists.map((p, i) => ({ id: `n${i + 1}`, station: "demo", state: "sent", progress: p })), ...over,
})

async function open(cards, opts = {}, decisions = undefined) {
  let clock = asOf
  let reply = async () => ({ ok: true, status: 200, json: {
    asOf, counts: {}, total: cards.length, cards, stations: [],
    ...(decisions ? { decisions } : {}),
    settings: { servedRetentionHours: 24, autoRefreshSeconds: 10, showAgent: true, showElapsedTime: true, highlightApprovals: true },
  } })
  const host = createMockGuiHost({ routedSession: { id: "s1", serverId: "local", directory: "/home/kit" }, rpcHandler: () => reply() })
  const { store } = setupRailWindow(host.ctx, host.ui, host.scheduler, { now: () => clock })
  await flushMicrotasks()
  const render = () => host.contributions.panels.get("rail").render(createMockView(opts), {
    sessionId: "s1", directory: "/home/kit", active: true, placement: "side", width: 900, height: 700,
  })
  return {
    host, store, render,
    advance: (ms) => { clock += ms; host.scheduler.advanceSeconds(ms / 1000) },
    setReply: (next) => { reply = next },
  }
}
const spinners = (tree) => findAll(tree, (n) => n.type === "loader").length

test("the current step spins and names its agents while they work", async () => {
  const { host, render } = await open([card({}, progress())])
  const tree = render()
  const current = findByKey(tree, "rail-step-ORD-1::n1-1")
  assert.equal(current.children[0].type, "loader")
  assert.equal(current.children[0].props.label, "Working on this step")
  assert.equal(spinners(tree), 1)
  const texts = collectText(findByKey(tree, "rail-inspector"))
  for (const t of ["Fix the empty cart", "ORD-1", "32m", "3 agents working", "cook-coder: Write it", "cook-tester: Test it"]) {
    assert.ok(texts.includes(t), t)
  }
  assert.equal(findByKey(tree, "rail-agents-working").props.text, "3 agents working")
  // The header folds a live node checklist.
  findByKey(tree, "rail-task-header-ORD-1::n1").props.onPress({})
  assert.equal(findByKey(render(), "rail-steps-ORD-1::n1"), null)
  host.dispose()
})

test("every worked-on node of an order spins, and one agent is singular", async () => {
  const one = progress({ activity: { ...working, count: 1, agents: [] } })
  const { host, render } = await open([card({}, one, one)])
  assert.equal(spinners(render()), 2)
  assert.ok(collectText(render()).includes("1 agent working"))
  assert.equal(findByKey(render(), "rail-agents-working").props.text, "2 agents working")
  host.dispose()
})

test("idle, unknown and reduced motion keep a still icon with words", async () => {
  const idle = progress({ activity: { state: "idle", count: 0, lastAt: asOf - 360_000, agents: [] } })
  const unknown = progress({ activity: { state: "unknown", count: 0, lastAt: null, agents: [] } })
  let { host, render } = await open([card({}, idle, unknown)])
  let tree = render()
  assert.equal(spinners(tree), 0)
  assert.equal(findByKey(tree, "rail-step-ORD-1::n1-1").children[0].props.label, "Current step")
  assert.ok(collectText(tree).includes("No agent working right now (last activity 6m ago)"))
  assert.ok(collectText(tree).includes("Activity unknown"))
  host.dispose()

  ;({ host, render } = await open([card({}, progress())], { reducedMotion: true }))
  tree = render()
  assert.equal(spinners(tree), 0)
  assert.ok(collectText(tree).includes("Fix the cart (working)"))
  host.dispose()
})

test("the spinner stops when a refresh fails, and when data goes stale without polling", async () => {
  let page = await open([card({}, progress())])
  page.setReply(async () => ({ ok: false, status: 500, error: "down" }))
  page.advance(10_000)
  await flushMicrotasks()
  assert.equal(spinners(page.render()), 0)
  assert.ok(collectText(page.render()).includes("Activity unknown"))
  assert.equal(findByKey(page.render(), "rail-agents-working"), null)
  page.host.dispose()

  for (const pause of [(p) => p.host.setFocused(false), (p) => p.setReply(() => new Promise(() => {}))]) {
    page = await open([card({}, progress())])
    pause(page)
    page.advance(10_000)
    const calls = page.host.rpcCalls.length
    assert.equal(spinners(page.render()), 1)
    page.advance(25_000)
    await flushMicrotasks()
    assert.equal(spinners(page.render()), 0)
    assert.equal(page.host.rpcCalls.length, calls)
    page.host.dispose()
  }
})

test("the pull request opens only through a checked link", async () => {
  const pr = (url) => progress({ activity: null, pr: { number: 7, url }, facts: ["Checks running"] })
  const { host, render } = await open([card({}, pr(URL), pr("javascript:alert(1)"))])
  findByKey(render(), "rail-pr-ORD-1::n1").props.onPress({})
  assert.deepEqual(host.openedUrls, [URL])
  assert.equal(findByKey(render(), "rail-pr-ORD-1::n2"), null)
  assert.ok(collectText(render()).includes("PR #7"))
  assert.ok(collectText(render()).some((t) => t.includes("Checks running")))
  host.dispose()
})

test("a failed order shows its reason at the step where it stopped, with one status", async () => {
  const why = "Failed. Reason: no access"
  const failed = progress({ activity: null, claimed: false, steps: [steps[0], step("Fix the cart", "stopped", why)] })
  const { host, render } = await open([
    card({
      column: "orders",
      stage: "failed, needs you",
      blocked: true,
      startedAt: null,
      nodes: [{ id: "n1", station: "demo", state: "failed", progress: failed }],
    }),
  ])
  const node = findByKey(render(), "rail-inspector")
  assert.ok(collectText(findByKey(node, "rail-step-ORD-1::n1-1")).includes(why))
  assert.equal(findByKey(node, "rail-step-ORD-1::n1-1").children[0].props.label, "Stopped")
  assert.ok(collectText(node).some((t) => t.includes("failed, needs you")))
  assert.equal(findAll(node, (n) => n.type === "badge" && n.props.text === "Blocked").length, 0)
  host.dispose()
})

test("long active checklists collapse completed and distant pending steps with disclosure toggles", async () => {
  const longSteps = [
    step("Done 1", "completed"),
    step("Done 2", "completed"),
    step("Done 3", "completed"),
    step("Working now", "in_progress"),
    step("Next 1", "pending"),
    step("Next 2", "pending"),
    step("Later 1", "pending"),
    step("Later 2", "pending"),
  ]
  const { host, render } = await open([card({}, progress({ steps: longSteps }))])
  let tree = render()
  assert.equal(findByKey(tree, "rail-step-ORD-1::n1-0"), null)
  assert.ok(findByKey(tree, "rail-done-steps-toggle-ORD-1::n1"))
  assert.ok(findByKey(tree, "rail-step-ORD-1::n1-3"))
  assert.ok(findByKey(tree, "rail-step-ORD-1::n1-4"))
  assert.ok(findByKey(tree, "rail-step-ORD-1::n1-5"))
  assert.equal(findByKey(tree, "rail-step-ORD-1::n1-6"), null)
  assert.ok(findByKey(tree, "rail-pending-steps-toggle-ORD-1::n1"))

  findByKey(tree, "rail-done-steps-toggle-ORD-1::n1").props.onPress({})
  findByKey(tree, "rail-pending-steps-toggle-ORD-1::n1").props.onPress({})
  tree = render()
  assert.ok(findByKey(tree, "rail-step-ORD-1::n1-0"))
  assert.ok(findByKey(tree, "rail-step-ORD-1::n1-6"))
  assert.ok(findByKey(tree, "rail-step-ORD-1::n1-7"))
  host.dispose()
})

test("an admin order opens only checked issue and milestone links", async () => {
  const issue = "https://github.com/example/demo/issues/12"
  const links = [
    { label: "Issue #12", url: issue },
    { label: "Script", url: "javascript:alert(1)" },
    { label: "Elsewhere", url: "https://github.com/example/demo/pull/3" },
  ]
  const { host, render } = await open([card({}, progress({ activity: null, facts: ["1 created"], links }))])
  findByKey(render(), "rail-link-ORD-1::n1-0").props.onPress({})
  assert.deepEqual(host.openedUrls, [issue])
  assert.equal(findByKey(render(), "rail-link-ORD-1::n1-1"), null)
  assert.ok(collectText(render()).includes("1 created"))
  host.dispose()
})

test("ESCALATED board state does not label prior worktree-ready delivery summary as Reason", async () => {
  const { projectProgress } = await import("../../src/rail/progress.js")
  const p = projectProgress({
    report: false,
    build: true,
    started: true,
    state: "sent",
    quiet: null,
    summary: "Created issue #1691 and isolated worktree /Users/me/.opencode/wt. Ready to brief cook-coder.",
    board: { state: "ESCALATED" },
    outcome: "worktree-ready",
    pr: null,
    cook: [
      { text: "Inspect wind math", status: "completed" },
      { text: "Escalated (esc-123): awaiting choice", status: "in_progress" },
      { text: "Implement fix", status: "pending" },
    ],
    activity: { state: "idle", count: 0, lastAt: asOf - 60_000, agents: [] },
    prState: undefined,
    landing: "merge",
  })
  const cur = p.steps.find((s) => s.status === "stopped")
  assert.ok(cur, "expected stopped step")
  assert.equal(cur.note, null)
})

test("active and escalated Rail rows, decision notices, and inspector cards show clickable GitHub issue/PR links and omit empty/admin ones", async () => {
  const issueUrl = "https://github.com/example/demo/issues/42"
  const prUrl = "https://github.com/example/demo/pull/7"
  const escIssueUrl = "https://github.com/example/demo/issues/99"
  const adminIssueUrl = "https://github.com/example/demo/issues/5"

  const cooking = card(
    { id: "ORD-COOK", column: "cooking", stage: "running" },
    progress({
      activity: null,
      pr: { number: 7, url: prUrl },
      links: [{ label: "Issue #42", url: issueUrl }],
    }),
  )
  const escalated = card({
    id: "ORD-ESC",
    column: "orders",
    stage: "failed, needs you",
    blocked: true,
    nodes: [{
      id: "n1",
      station: "demo",
      state: "failed",
      progress: progress({
        activity: null,
        pr: null,
        links: [
          { label: "Issue #99", url: escIssueUrl },
          { label: "Issue #99", url: escIssueUrl },
        ],
      }),
    }],
  })
  const adminCard = card(
    { id: "ORD-ADMIN", column: "cooking", stage: "running" },
    progress({
      activity: null,
      facts: ["Admin order: no code changes", "1 created"],
      links: [{ label: "Issue #5", url: adminIssueUrl }],
    }),
  )
  const bare = card(
    { id: "ORD-BARE", column: "cooking", stage: "running" },
    progress({ activity: null, pr: null }),
  )
  const served = card(
    { id: "ORD-DONE", column: "served", stage: "served", nodes: [{ id: "n1", station: "demo", state: "done", progress: progress({ activity: null, pr: { number: 7, url: prUrl }, links: [{ label: "Issue #42", url: issueUrl }] }) }] },
  )
  const decisions = [
    {
      id: "esc-1",
      stationId: "demo",
      orderId: "ORD-ESC",
      question: "Pick a direction?",
      options: [{ id: "a", label: "Option A", recommended: true }],
      createdAt: asOf - 1000,
      reason: "blocked",
    },
  ]

  const { host, render } = await open([cooking, escalated, adminCard, bare, served], {}, decisions)
  const tree = render()

  // Escalated order is selected first: inspector decision notice & compact GitHub bar show deduplicated Issue #99 (no "Created on GitHub" heading).
  findByKey(tree, "rail-order-decision-esc-1-link-0").props.onPress({})
  findByKey(tree, "rail-link-ORD-ESC::n1-0").props.onPress({})
  assert.equal(findByKey(tree, "rail-link-ORD-ESC::n1-1"), null)
  assert.equal(collectText(findByKey(tree, "rail-inspector")).includes("Created on GitHub"), false)

  // Non-admin escalated row must keep its real blocked/failed stage subtitle, never "Admin · 1 item".
  const escRowText = collectText(findByKey(tree, "rail-order-row-ORD-ESC"))
  assert.equal(escRowText.some((t) => t.startsWith("Admin ·")), false)
  assert.equal(escRowText.some((t) => /failed/i.test(t)), true, JSON.stringify(escRowText))

  // Triage rows show links for active cooking & escalated orders, and omit them for admin, bare, and served orders.
  findByKey(tree, "rail-row-link-ORD-COOK-0").props.onPress({})
  findByKey(tree, "rail-row-link-ORD-COOK-1").props.onPress({})
  findByKey(tree, "rail-row-link-ORD-ESC-0").props.onPress({})
  assert.equal(findByKey(tree, "rail-row-link-ORD-ESC-1"), null)
  assert.equal(findByKey(tree, "rail-row-link-ORD-ADMIN-0"), null)
  assert.equal(findByKey(tree, "rail-row-link-ORD-BARE-0"), null)
  assert.equal(findByKey(tree, "rail-row-link-ORD-DONE-0"), null)

  assert.deepEqual(host.openedUrls, [escIssueUrl, escIssueUrl, prUrl, issueUrl, escIssueUrl])

  // Selecting the cooking order shows the escalated decision notice in the triage list WITH its Issue #99 link.
  findByKey(tree, "rail-order-row-ORD-COOK").props.onPress({})
  const tree2 = render()
  findByKey(tree2, "rail-global-decision-esc-1-link-0").props.onPress({})
  assert.equal(host.openedUrls.at(-1), escIssueUrl)

  // Multi-task order shows deduplicated non-admin issue links inline on the task card.
  host.dispose()
  const multi = card(
    { id: "ORD-MULTI", column: "cooking", stage: "running" },
    progress({
      activity: null,
      pr: { number: 7, url: prUrl },
      links: [
        { label: "Issue #42", url: issueUrl },
        { label: "Issue #42", url: issueUrl },
      ],
    }),
    progress({ activity: null, pr: null }),
  )
  const m = await open([multi])
  const mTree = m.render()
  findByKey(mTree, "rail-link-ORD-MULTI::n1-0").props.onPress({})
  assert.equal(findByKey(mTree, "rail-link-ORD-MULTI::n1-1"), null)
  assert.deepEqual(m.host.openedUrls, [issueUrl])
  m.host.dispose()
})
