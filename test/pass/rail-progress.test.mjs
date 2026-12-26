import assert from "node:assert/strict"
import { test } from "node:test"
import { githubIssue, parseCookSteps, plainText, projectProgress, pullRequest } from "../../src/rail/progress.js"
import { projectRail } from "../../src/rail/projection.js"

const PR = { number: 7, url: "https://github.com/example/demo/pull/7" }
const HOUR = 3_600_000
const base = {
  report: false, build: true, started: true, state: "sent", quiet: null, summary: null,
  board: null, outcome: undefined, pr: null, cook: null, activity: null,
}
const progress = (over) => projectProgress({ ...base, ...over })
const marks = (p) => p.steps.map((s) => ({ completed: "x", in_progress: ">", pending: ".", stopped: "!" })[s.status]).join("")
const noted = (p) => p.steps.find((s) => s.note)?.note ?? null

test("verified triage shows the closure evidence instead of a missing PR", () => {
  const shown = progress({ state: "done", build: false, outcome: "triaged", summary: "Already resolved" })
  assert.equal(marks(shown), "xxx")
  assert.equal(shown.steps.at(-1).text, "Issue closed without a build")
  assert.equal(noted(shown), "Report: Already resolved")
})

test("every board state lands on the step it proves", () => {
  const at = (state, pr = null) => marks(progress({ board: { state }, pr }))
  assert.equal(at("QUEUED"), ">....")
  for (const state of ["WORKTREE_READY", "CODING", "INTERNAL_REVIEW"]) assert.equal(at(state), "x>...", state)
  for (const state of ["PR_OPEN", "CI_RUNNING", "ADDRESSING_CI", "WAITING_REVIEW", "ADDRESSING_REVIEW", "MERGE_CHECK"]) {
    assert.equal(at(state, PR), "xxx>.", state)
    assert.equal(at(state), "xx>..", `${state} without a PR`)
  }
  for (const state of ["ESCALATED", "CANCELLED"]) {
    assert.equal(at(state), "x!...", state)
    assert.equal(at(state, PR), "xxx!.", state)
  }
  // The station's word alone never ticks the last step.
  assert.equal(at("MERGED", PR), "xxxx>")
  assert.equal(at("MERGED"), "xx>..")

  const unknown = progress({ board: { state: "BAKING\u0007 <b>" } })
  assert.equal(marks(unknown), "x>...")
  assert.equal(noted(unknown), "The station says: BAKING <b>")
})

test("without a board only The Pass counts", () => {
  assert.equal(marks(progress({})), ">....")
  assert.equal(marks(progress({ outcome: "worktree-ready" })), "x>...")
  assert.equal(marks(progress({ outcome: "pr-open", pr: PR })), "xxx>.")
  assert.equal(noted(progress({ state: "reserved" })), "Waiting for a cook")
  assert.equal(marks(progress({ state: "reserved" })), ".....")
  assert.equal(marks(progress({ state: "done", pr: PR })), "xxxxx")
  assert.equal(marks(progress({ state: "done" })), "xx...")
  assert.equal(noted(progress({ quiet: "no news for 3h" })), "no news for 3h")
})

test("a report order has its own short list and a preview of the report", () => {
  const report = { report: true, build: false }
  assert.equal(marks(progress({ ...report, state: "leased", started: false })), ">..")
  assert.equal(marks(progress(report)), "x>.")
  const done = progress({ ...report, state: "done", summary: "Cart is fine.\nNo edits." })
  assert.equal(marks(done), "xxx")
  assert.equal(noted(done), "Report: Cart is fine. No edits.")
})

test("stopped work says why, as short plain text", () => {
  const failed = progress({ state: "failed", board: { state: "CODING" }, summary: `No\u202e access\u0000 <img>${" word".repeat(4000)}` })
  assert.equal(marks(failed), "x!...")
  assert.match(noted(failed), /^Failed\. Reason: No access <img> word/)
  assert.match(noted(failed), /Head Chef has the full report\.$/)
  assert.ok(noted(failed).length < 380)
  assert.equal(noted(progress({ state: "failed" })), "Failed. No reason was recorded.")
  assert.equal(noted(progress({ state: "cancelled", summary: "Wrong repo" })), "Cancelled. Reason: Wrong repo")
  assert.match(noted(progress({ state: "uncertain", summary: "timeout" })), /check it before retrying\. Reason: timeout$/)
})

test("a cook's list replaces the fixed steps but never proves delivery", () => {
  const cook = [{ text: "Read the cart", status: "completed" }, { text: "Fix it", status: "in_progress" }]
  const working = progress({ cook, board: { state: "CI_RUNNING", internalReviewVerdict: "PASS" }, pr: PR })
  assert.equal(marks(working), "x>.")
  assert.deepEqual(working.facts, ["Checks running", "Station reports internal review passed"])
  assert.deepEqual(working.pr, PR)

  const allTicked = progress({ cook: cook.map((s) => ({ ...s, status: "completed" })) })
  assert.equal(allTicked.claimed, true)
  assert.equal(marks(allTicked), "xx>")
  assert.equal(allTicked.steps.at(-1).text, "Ready for you to merge")
  assert.equal(allTicked.steps.at(-1).note, "Not confirmed yet")
  assert.equal(marks(progress({ cook, state: "done", pr: PR })), "x.x")
  assert.equal(marks(progress({ cook, state: "failed" })), "x!.")
})

test("merged work awaiting reconciliation stops without showing success or failure", () => {
  const p = progress({ outcome: "landed-reconciliation", summary: "Do not redo", pr: PR })
  assert.equal(marks(p), "xxx!.")
  assert.match(noted(p), /Merged — reconciliation required.*Do not redo/)
})

test("cook steps are bounded plain text", () => {
  const step = (text, status = "pending") => ({ text, status })
  assert.deepEqual(parseCookSteps([step(" <b>Fix</b>\n\u001b[31mcart\u202e ")]), [step("<b>Fix</b> [31mcart")])
  for (const bad of [
    undefined, [], Array(13).fill(step("x")), [step("")], [step("\u0000")], [step("x".repeat(81))],
    [step("x", "done")], [step("a", "in_progress"), step("b", "in_progress")], [null], [{ text: 4, status: "pending" }],
  ]) assert.equal(parseCookSteps(bad), null)
  assert.equal(plainText(null), "")
})

test("a pull request link is built from the station's repository only", () => {
  const station = { forge: "github", repo: "example/demo" }
  assert.deepEqual(pullRequest({ ...station, pr: "7" }), PR)
  assert.deepEqual(pullRequest({ ...station, pr: "https://github.com/Example/Demo/pull/7" }), PR)
  assert.deepEqual(pullRequest({ ...station, prUrl: "https://github.com/example/demo/pull/7" }), PR)
  for (const prUrl of ["javascript:alert(1)", "http://github.com/example/demo/pull/7", "https://github.com.evil.test/example/demo/pull/7",
    "https://github.com/other/repo/pull/7", "https://github.com/example/demo/pull/7?x=1", 7, null]) {
    assert.equal(pullRequest({ ...station, prUrl }), null)
  }
  assert.deepEqual(pullRequest({ forge: "gitlab", repo: "a/b", pr: 3 }), { number: 3, url: null })
  assert.deepEqual(pullRequest({ forge: "gitlab", repo: "a/b", prUrl: "https://gitlab.com/a/b/-/merge_requests/3" }),
    { number: 3, url: "https://gitlab.com/a/b/-/merge_requests/3" })
  assert.deepEqual(pullRequest({ pr: "3" }), { number: 3, url: null })
})

// The ledger commands that cancel and retry land separately, so these snapshots are written by hand.
const task = (id, nodeId, state, result = null) => ({
  id, kind: "station", target: "demo", state, due: 1000, result, payload: { orderId: "o", nodeId, source: `build:o:${nodeId}` },
})
const node = (id, state, over = {}) => ({ id, station: "demo", source: `build:o:${id}`, after: [], state, held: state === "reserved", ...over })
async function board({ nodes, tasks = [], records = [], now = 5000, evidence = new Map() }) {
  const snap = { orders: [{ id: "o", nodes, createdAt: 1000, updatedAt: 3000 }], tasks, records }
  const out = await projectRail({ pass: { read: async () => snap }, now, evidence })
  return { ...out, card: out.cards[0] }
}

test("a running retry is read from its own task, delivery and progress", async () => {
  const { card, stations } = await board({
    nodes: [node("n1", "reserved", { attempt: 2 })],
    tasks: [
      task("dispatch:o:n1", "n1", "superseded", { sentAt: 1100, reason: "cancelled" }),
      task("dispatch:o:n1#2", "n1", "sent", { sentAt: 4000 }),
    ],
    records: [
      { space: "delivery", key: "dispatch:o:n1", data: { outcome: "failed", summary: "old failure", reportedAt: 2000 } },
      { space: "progress", key: "dispatch:o:n1", data: { steps: [{ text: "Old plan", status: "in_progress" }] } },
      { space: "progress", key: "dispatch:o:n1#2", data: { steps: [{ text: "New plan", status: "in_progress" }], reportedAt: 4500 } },
    ],
  })
  assert.equal(card.column, "cooking")
  assert.equal(card.nodes[0].state, "sent")
  assert.equal(card.startedAt, 4000)
  assert.equal(card.nodes[0].progress.steps[0].text, "New plan")
  assert.doesNotMatch(JSON.stringify(card), /old failure|Old plan/i)
  assert.equal(stations[0].active[0].status, "running")
  assert.equal(stations[0].active[0].updatedAt, 4500)
})

test("a cancelled node is called cancelled, not failed", async () => {
  const cancelled = { sentAt: 1100, reason: "cancelled", note: "Wrong repo" }
  let out = await board({
    nodes: [node("n1", "failed")],
    tasks: [task("dispatch:o:n1", "n1", "failed", cancelled)],
    records: [{ space: "delivery", key: "dispatch:o:n1", data: { outcome: "claimed", summary: "claimed it" } }],
  })
  assert.deepEqual([out.card.column, out.card.stage, out.card.blocked], ["served", "cancelled", false])
  assert.equal(out.card.nodes[0].state, "cancelled")
  assert.equal(noted(out.card.nodes[0].progress), "Cancelled. Reason: Wrong repo")

  // Its slot is still waiting for cleanup.
  out = await board({ nodes: [node("n1", "failed", { held: true })], tasks: [task("dispatch:o:n1", "n1", "failed", cancelled)] })
  assert.deepEqual([out.card.column, out.card.stage], ["cooking", "cancelled"])
  assert.equal(out.stations[0].active[0].status, "held")

  // Cancelled before it had a task, with later work that can no longer start.
  out = await board({ nodes: [node("n1", "failed"), node("n2", "waiting", { after: ["n1"] })] })
  assert.deepEqual([out.card.column, out.card.stage], ["orders", "cancelled"])
})

test("a failed order says why and leaves Cooking once its slot is free", async () => {
  const failed = (held, now) => board({
    now,
    nodes: [node("n1", "failed", { held })],
    tasks: [task("dispatch:o:n1", "n1", "failed", { outcome: "failed" })],
    records: [{ space: "delivery", key: "dispatch:o:n1", data: { outcome: "failed", summary: "Tests cannot run here" } }],
  })
  const held = await failed(true)
  assert.deepEqual([held.card.column, held.card.stage], ["cooking", "failed"])

  const released = await failed(false, 5000 + 500 * HOUR)
  assert.deepEqual([released.card.column, released.card.stage, released.card.blocked], ["orders", "failed, needs you", true])
  assert.deepEqual(released.counts, { orders: 1, cooking: 0, served: 0 })
  assert.equal(released.card.startedAt, null)
  assert.equal(released.stations[0]?.activeCount ?? 0, 0)
  assert.equal(noted(released.card.nodes[0].progress), "Failed. Reason: Tests cannot run here")

  // Without a report, the reason on the task is used.
  const { card } = await board({ nodes: [node("n1", "failed")], tasks: [task("dispatch:o:n1", "n1", "failed", { reason: "station_gone" })] })
  assert.equal(noted(card.nodes[0].progress), "Failed. Reason: station_gone")
})

test("board changes and agent activity count as news", async () => {
  const now = 5000 + 10 * HOUR
  const run = (found) => board({
    now, nodes: [node("n1", "reserved")], tasks: [task("dispatch:o:n1", "n1", "sent", { sentAt: 1100 })],
    evidence: new Map([["dispatch:o:n1", { board: null, pr: null, activity: null, ...found }]]),
  })
  const activity = (state, lastAt) => ({ activity: { state, count: state === "active" ? 1 : 0, lastAt, agents: [] } })
  assert.equal((await run({})).card.stage, "running, no news for 10h")
  assert.equal((await run({ board: { state: "CODING", updatedAt: new Date(now - HOUR).toISOString() } })).card.stage, "running")
  assert.equal((await run(activity("idle", now - 3 * HOUR))).card.stage, "running, no news for 3h")
  assert.equal((await run(activity("active", 0))).card.stage, "running")
})

test("githubIssue builds safe canonical GitHub issue URLs and rejects spoofed or invalid inputs", () => {
  const station = { forge: "github", repo: "Example/Demo" }
  const expected = { label: "Issue #123", url: "https://github.com/example/demo/issues/123" }

  assert.deepEqual(githubIssue({ ...station, issueUrl: "https://github.com/example/demo/issues/123" }), expected)
  assert.deepEqual(githubIssue({ ...station, issueUrl: "https://github.com/EXAMPLE/DEMO/issues/123/" }), expected)
  assert.deepEqual(githubIssue({ ...station, issue: "#123" }), expected)
  assert.deepEqual(githubIssue({ ...station, issue: 123 }), expected)
  assert.deepEqual(githubIssue({ ...station, ticket: "gh-123" }), expected)
  assert.deepEqual(githubIssue({ ...station, ticket: "123" }), expected)
  assert.deepEqual(githubIssue({ ...station, source: "github:example/demo#123" }), expected)
  assert.deepEqual(githubIssue({ source: "github:Example/Demo#123" }), expected)

  // Non-GitHub forge is rejected unless no repo is provided with an explicit github: source.
  assert.equal(githubIssue({ forge: "gitlab", repo: "example/demo", issue: "123" }), null)
  assert.equal(githubIssue({ forge: "gitlab", repo: "example/demo", source: "github:example/demo#123" }), null)
  assert.deepEqual(githubIssue({ forge: "gitlab", source: "github:example/demo#123" }), expected)

  // Cross-repo spoofing, pull URLs, traversal segments, and invalid numbers are rejected.
  assert.equal(githubIssue({ ...station, issueUrl: "https://github.com/evil/repo/issues/123" }), null)
  assert.equal(githubIssue({ ...station, issueUrl: "https://github.com/example/demo/pull/123" }), null)
  assert.equal(githubIssue({ ...station, issueUrl: "https://github.com/example/demo/issues/123?x=1" }), null)
  assert.equal(githubIssue({ ...station, source: "github:evil/repo#123" }), null)
  assert.equal(githubIssue({ ...station, ticket: "PROJ-123" }), null)
  assert.equal(githubIssue({ repo: "example/demo", ticket: "gh-123" }), null)
  for (const badRepo of ["../demo", "example/..", "example/.", "a/b/c", "a b/c", "solo"]) {
    assert.equal(githubIssue({ forge: "github", repo: badRepo, issue: "123" }), null)
  }
  for (const badNum of [0, -1, "0", "1234567890", "", null, undefined]) {
    assert.equal(githubIssue({ ...station, issue: badNum }), null)
  }
  assert.equal(githubIssue({}), null)
})

test("projectProgress includes issue links for non-admin orders, omits when absent, and preserves admin links", () => {
  const issue = { label: "Issue #42", url: "https://github.com/example/demo/issues/42" }
  const withIssue = progress({ issue })
  assert.deepEqual(withIssue.links, [issue])

  const withoutIssue = progress({})
  assert.equal("links" in withoutIssue, false)

  const admin = [{ status: "created", type: "issue", number: 9, title: "Created", url: "https://github.com/example/demo/issues/9" }]
  const adminOut = progress({ admin, issue })
  assert.deepEqual(adminOut.links, [{ label: "Issue #9 Created", url: "https://github.com/example/demo/issues/9" }])
})
