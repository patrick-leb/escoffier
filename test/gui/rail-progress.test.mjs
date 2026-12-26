import assert from "node:assert/strict"
import test from "node:test"
import { normalizeSnapshot } from "../../src/gui/contract.ts"
import { projectRail } from "../../src/rail/projection.js"
import { sanitizeSnapshotOutput } from "../../src/host/rail.js"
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
  const view = createMockView(opts)
  const render = () => host.contributions.panels.get("rail").render(view, {
    sessionId: "s1", directory: "/home/kit", active: true, placement: "side", width: 900, height: 700,
  })
  return {
    host, store, render,
    advance: (ms) => { clock += ms; host.scheduler.advanceSeconds(ms / 1000) },
    setReply: (next) => { reply = next },
  }
}
const spinners = (tree) => findAll(tree, (n) => n.type === "loader").length

function assertSelectionIgnored(page, key) {
  const before = collectText(page.render())
  const urls = [...page.host.openedUrls]
  for (const event of [{ kind: "drag", phase: "up", dx: 17 }, { kind: "press", cancelled: true }]) {
    findByKey(page.render(), key).props.onPress(event)
    assert.deepEqual(page.host.openedUrls, urls, key)
    assert.deepEqual(collectText(page.render()), before, key)
  }
}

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
  assert.equal(findByKey(tree, "rail-agents-working").props.content, "3 agents working")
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
  assert.equal(findByKey(render(), "rail-agents-working").props.content, "2 agents working")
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
  const page = await open([card({}, pr(URL), pr("javascript:alert(1)"))])
  const { host, render } = page
  assertSelectionIgnored(page, "rail-pr-ORD-1::n1")
  assertSelectionIgnored(page, "rail-task-header-ORD-1::n1")
  findByKey(render(), "rail-pr-ORD-1::n1").props.onPress({ kind: "press" })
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
  assert.match(collectText(findByKey(node, "rail-step-ORD-1::n1-1")).join(" "), /Head Chef will review/)
  assert.equal(findByKey(node, "rail-step-ORD-1::n1-1").children[0].props.label, "Stopped")
  assert.doesNotMatch(collectText(node).join(" "), /needs you|no access/i)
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
  const page = await open([card({}, progress({ steps: longSteps }))])
  const { host, render } = page
  for (const key of ["task-header", "done-steps-toggle", "pending-steps-toggle"]) {
    assertSelectionIgnored(page, `rail-${key}-ORD-1::n1`)
  }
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
  assert.equal(cur.note, "The cook paused for guidance. Head Chef will review the question.")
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

  const page = await open([cooking, escalated, adminCard, bare, served], {}, decisions)
  const { host, render } = page
  for (const key of ["rail-order-decision-esc-1-link-0", "rail-link-ORD-ESC::n1-0", "rail-row-link-ORD-COOK-0"]) {
    assertSelectionIgnored(page, key)
  }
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
  assertSelectionIgnored(page, "rail-global-decision-esc-1-link-0")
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
  assertSelectionIgnored(m, "rail-link-ORD-MULTI::n1-0")
  const mTree = m.render()
  findByKey(mTree, "rail-link-ORD-MULTI::n1-0").props.onPress({})
  assert.equal(findByKey(mTree, "rail-link-ORD-MULTI::n1-1"), null)
  assert.deepEqual(m.host.openedUrls, [issueUrl])
  m.host.dispose()
})

test("selectable text keeps its identity across polling, but changed content updates", async () => {
  const item = card({}, progress({ pr: { number: 7, url: URL } }))
  const decision = { id: "d", orderId: "ORD-1", source: "question", category: "security", question: "Allow public access?", options: [] }
  const page = await open([item], {}, [decision])
  findByKey(page.render(), "rail-task-header-ORD-1::n1").props.onPress({ kind: "press" })
  const before = page.render()
  const labels = tree => ["rail-order-row-ORD-1", "rail-inspector"].flatMap(key =>
    findAll(findByKey(tree, key), n => n.type === "text"))
  const nodes = labels(before)
  assert.ok(nodes.every(n => n.props.selectable === true && n.props.cursor === "text"))
  for (const value of ["Fix the empty cart", "ORD-1", "Fix the cart", "Allow public access?", "PR #7"]) {
    assert.ok(nodes.some(n => n.props.content === value), value)
  }
  item.updatedAt += 10_000
  item.nodes[0].progress.activity = { ...working, lastAt: item.updatedAt }
  page.setReply(async () => ({ ok: true, status: 200, json: {
    asOf: item.updatedAt, cards: [item], decisions: [decision], stations: [], total: 1, counts: {},
    settings: { autoRefreshSeconds: 10 },
  } }))
  page.advance(10_000)
  await flushMicrotasks()
  assert.equal(page.store.getActiveState().snapshot.asOf, item.updatedAt)
  const after = labels(page.render())
  for (const node of nodes.filter(n => ["Fix the empty cart", "ORD-1", "Fix the cart", "Allow public access?"].includes(n.props.content))) {
    assert.ok(after.includes(node), node.props.content)
  }
  item.nodes[0].progress.activity = { ...working, count: 4, agents: [...working.agents, { role: "cook-reviewer", title: "Review it" }] }
  page.advance(10_000)
  await flushMicrotasks()
  const expanded = labels(page.render())
  assert.ok(expanded.some(n => n.props.content === "cook-reviewer: Review it"))
  for (const node of after.filter(n => steps.some(s => s.text === n.props.content))) {
    assert.ok(expanded.includes(node), node.props.content)
  }
  item.nodes[0].progress.title = "Cart fixed"
  await page.store.refreshActive()
  assert.ok(collectText(page.render()).includes("Cart fixed"))
  page.host.dispose()
})

test("each held task explains its own slot and parked successors explain the wait", async () => {
  const nodes = ["pr_present", "unpushed_commits", null].map((holdReason, i) => {
    const text = holdReason ? "Parked" : "Parked (prerequisite ses_private parked)"
    return { id: `n${i}`, station: "demo", lane: holdReason ? "cooking" : "served", phase: "parked",
      state: "parked", nodeStage: text, holdReason, progress: progress({ claimed: false, activity: null,
        steps: [step(text, "pending", "ses_private?")] }) }
  })
  const page = await open([card({ nodes, holdReason: "pr_present" })])
  const tree = page.render()
  for (const [i, match] of [/pull request to check/, /still local/, /earlier task paused/].entries()) {
    const task = findByKey(tree, `rail-task-ORD-1::n${i}`)
    assert.ok(findAll(task, n => n.props.selectable && match.test(n.props.content)).length)
  }
  assert.doesNotMatch(collectText(tree).join(" "), /ses_private|pr_present|unpushed_commits/)
  page.host.dispose()
})

test("changing one task's activity does not replace the next task's title, steps or notes", async () => {
  const first = progress()
  const second = progress({ title: "Check delivery", steps: [step("Review delivery", "in_progress", "Checks running")] })
  const page = await open([card({}, first, second)])
  const labels = () => findAll(findByKey(page.render(), "rail-task-ORD-1::n2"), n => n.type === "text")
  const before = labels()
  for (const value of ["Check delivery", "Review delivery", "Checks running"]) {
    assert.ok(before.some(n => n.props.content === value), value)
  }
  first.activity = { ...working, count: 1, agents: working.agents.slice(0, 1) }
  await page.store.refreshActive()
  const after = labels()
  for (const node of before) assert.ok(after.includes(node), node.props.content)
  page.host.dispose()
})

test("legacy report, escalation and replaced disposition explanations use evidence, never report prose", () => {
  const raw = "Report: ses_secret /tmp/example.js:73 branch/feature 123abcdef"
  function normalized(stage, node, text, status) {
    const { snapshot } = normalizeSnapshot({ asOf, counts: {}, total: 1, stations: [], cards: [
      card({ stage, nodes: [{ id: "n", station: "demo", ...node, progress: progress({
        activity: null, steps: [step("Picked up", "completed"), step(text, status, raw)],
      }) }] }),
    ] })
    const result = snapshot.cards[0].nodes[0]
    assert.doesNotMatch(JSON.stringify(result), /ses_secret|example.js|branch\/feature|123abcdef|missing_information/)
    assert.equal(result.progress.steps[0].note, null)
    return result.progress.steps[1]
  }
  for (const node of [
    { state: "done", phase: "report-delivered" },
    { state: "done", nodeStage: "report delivered" },
  ]) {
    assert.match(normalized("served", node, "Finished", "completed").note, /delivered a report/)
  }
  assert.match(normalized("report delivered", { state: "done" }, "Finished", "completed").note, /delivered a report/)
  assert.match(normalized("served", { state: "done", outcome: "triaged" }, "Finished", "completed").note, /closed without a build/)
  assert.match(normalized("escalated", { state: "sent" }, "Investigate", "stopped").note, /paused for guidance/)
  assert.match(normalized("running", { state: "sent", phase: "blocked", nodeStage: "escalated, needs you" }, "Investigate", "stopped").note, /paused for guidance/)
  const replaced = normalized("replaced by next", { state: "Parked (missing_information)", phase: "replaced" },
    "Parked (missing_information)", "pending")
  assert.equal(replaced.text, "Parked")
  assert.match(replaced.note, /needs more information/)
})

for (const [stage, note] of [
  ["escalated, needs you", "Reason: ses_secret"],
  ["running", "Escalated: needs a person"],
]) test(`legacy escalation without lane metadata stays with Head Chef when stage is ${stage}`, async () => {
  const page = await open([card({ stage }, progress({ steps: [step("Investigate", "stopped", note)] }))])
  const tree = page.render()
  assert.ok(findByKey(tree, "rail-section-handling"))
  assert.match(collectText(tree).join(" "), /paused for guidance/)
  assert.doesNotMatch(collectText(tree).join(" "), /ses_secret|needs you|needs a person/i)
  page.host.dispose()
})

test("the card handler ignores drag and cancelled events; press opens details and copy only writes the reference", async () => {
  const page = await open([card({}, progress()), card({ id: "other-order" }, progress({ title: "Fix delivery" }))])
  const copies = []
  page.host.ctx.GetService("System").CopyText = text => copies.push(text)
  const row = findByKey(page.render(), "rail-order-row-other-order")
  assert.ok(row.props.focusable)
  assert.equal(row.props.onDrag, undefined)
  row.props.onPress({ kind: "drag", phase: "up", dx: 12 })
  row.props.onPress({ kind: "press", cancelled: true })
  assert.ok(findByKey(page.render(), "rail-copy-ORD-1"))
  row.props.onPress({ kind: "press" })
  const copy = findByKey(page.render(), "rail-copy-other-order")
  assert.equal(copy.props.text, "Copy for Head Chef")
  assert.deepEqual(copies, [])
  copy.props.onPress({ kind: "press" })
  assert.deepEqual(copies, ["[Card: Fix delivery - other-order]"])
  assert.equal(page.host.rpcCalls.length, 1)
  page.host.dispose()
})

test("only personal decisions and reserved approvals enter Needs You", async () => {
  const ids = ["security", "purpose", "approval", "legacy", "ordinary"]
  const cards = ids.map(id => card({ id, needsApproval: id === "approval", blocked: true,
    stage: "failed, needs you", column: "orders", holdReason: "ses_technical",
    nodes: [{ id: "n", station: "demo", state: "failed", progress: progress({
      facts: ["Failed: issue (github_422:title_invalid)"], steps: [step("Build", "stopped", "Reason: /tmp/code.js:12 abcde123 ses_technical")],
    }) }],
  }))
  const decisions = ["security", "product-purpose", null, "uncategorized"].flatMap((category, i) => category ? [{
    id: `q${i}`, category, question: "Which way?", orderId: ids[i], options: [], reason: "ses_technical",
  }] : [])
  const page = await open(cards, {}, decisions)
  const tree = page.render()
  for (const [i, id] of ids.entries()) {
    const group = findByKey(tree, i < 3 ? "rail-section-needs_you" : "rail-section-handling")
    assert.ok(findByKey(group, `rail-order-row-${id}`), id)
  }
  page.store.selectOrder("ordinary")
  const text = collectText(page.render()).join(" ")
  assert.doesNotMatch(text, /ses_technical|github_422|abcde123|code.js|failed, needs you/)
  assert.match(text, /Head Chef will review/)
  page.host.dispose()
})


test("program human_gate and pauseAfter approvals reach Desktop as personal decisions", async () => {
  const records = [
    ["review", "choose", "Choose the launch audience", ["Everyone", "Invited members"]],
    ["build", "pause", 'Stage "build" of program "launch" completed. Approve advancing to next stage?', ["Proceed", "Abort"]],
  ].map(([stageId, decisionId, question, options]) => ({
    space: "decision", key: `prg:launch:${stageId}:${decisionId}`,
    data: { kind: "human_decision", status: "pending", notifyOrigin: true, programId: "launch",
      stageId, decisionId, stationId: "demo", question, options, proposal: { actor: "program", action: "human_decision" } },
  }))
  records.push({ space: "decision", key: "prg:launch:other:pause", data: {
    kind: "human_decision", status: "pending", question: "ses_private?", options: ["ses_private"],
  } })
  const projected = await projectRail({
    pass: { read: async () => ({ rev: 1, orders: [], tasks: [], records }) },
    now: asOf, profile: "home", stations: [{ id: "demo", capacity: 1 }],
  })
  const rpc = sanitizeSnapshotOutput(projected)
  assert.equal(rpc.ok, true, rpc.reason)
  const page = await open([], {}, rpc.value.decisions)
  for (const { key, data } of records) {
    const text = collectText(findByKey(page.render(), `rail-global-decision-${key}`))
    assert.equal(text.includes(data.question), Boolean(data.programId))
    if (data.programId) {
      for (const [i, label] of data.options.entries()) assert.ok(text.includes(`${i + 1}. ${label}`))
    } else assert.doesNotMatch(text.join(" "), /ses_private/)
    assert.equal(text.includes("Answer in Head Chef"), Boolean(data.programId))
    assert.equal(text.includes("Head Chef handling"), !data.programId)
  }
  page.host.dispose()
})

test("mixed program choices keep structured IDs and bound sanitized string labels", async () => {
  const data = { kind: "human_decision", status: "pending", programId: "launch", stageId: "gate", decisionId: "plan",
    question: "Choose a plan", options: ["\n", "Keep\ncurrent", { id: "opt-1", label: "Other" },
      "Try /tmp/private.txt password=hunter2", "Long ".repeat(40), "A", "B", "C", "D", "E"] }
  const records = [{ space: "decision", key: "prg:launch:gate:plan", data }]
  const rpc = sanitizeSnapshotOutput(await projectRail({ pass: { read: async () => ({ records }) }, now: asOf }))
  assert.equal(rpc.ok, true, rpc.reason)
  const options = rpc.value.decisions[0].options
  assert.equal(options.length, 8)
  assert.deepEqual(options.slice(0, 2), [{ id: "opt-2", label: "Keep current" }, { id: "opt-1", label: "Other" }])
  assert.equal(new Set(options.map(o => o.id)).size, options.length)
  assert.ok(options.every(o => o.label.length <= 80))
  assert.doesNotMatch(JSON.stringify(options), /private.txt|hunter2/)
})

test("a legacy decision stays selectable without a matching card", async () => {
  const page = await open([], {}, [{ id: "global", question: "[security] ses_private /tmp/source.js?", options: [] }])
  const decision = findByKey(page.render(), "rail-global-decision-global")
  assert.ok(collectText(decision).includes("Answer in Head Chef"))
  assert.ok(findAll(decision, n => /security decision/.test(n.props.content) && n.props.selectable).length)
  assert.doesNotMatch(collectText(decision).join(" "), /ses_private|source.js/)
  page.host.dispose()
})
