import assert from "node:assert/strict"
import test from "node:test"
import { reviewerEvidence } from "../../src/host/review.js"
import { createFakeCtx, reviewHead } from "./helpers.mjs"

const head = "9d2ac7b0" + "a".repeat(32)
const parentID = "ses_chef"
const node = { id: "n1", station: "shop", attempt: 2 }
const request = {
  head, node, order: { id: "order", nodes: [node] },
  task: { id: "dispatch:order:n1#2", result: { sessionID: parentID, sentAt: 100 } },
  profile: "home", root: "/shop", now: 500,
  records: [{ space: "binding", key: "shop:order", data: {
    sessionID: parentID, agent: "chef-de-partie", status: "ready", profile: "home", root: "/shop",
  } }],
}

test("only the final successful current child can attest to the exact reviewed head", async () => {
  for (const [label, mutate] of [
    ["foreign parent", ({ child }) => child.parentID = "other"],
    ["coder", ({ child }) => child.agent = "cook-coder"],
    ["fork", ({ child }) => child.fork = {}],
    ["old attempt", ({ child }) => child.time.created = 99],
    ["future", ({ child }) => child.time.idle = 501],
    ["running", ({ child }) => child.time.busy = 250],
    ["failed", ({ child }) => child.outcome = "failed"],
    ["interrupted", ({ child }) => child.outcome = "interrupted"],
    ["station text", ({ final }) => final.agent = "chef-de-partie"],
    ["user text", ({ final }) => final.type = "user"],
    ["tool text", ({ final }) => final.content[0].type = "tool"],
    ["incomplete", ({ final }) => delete final.time.completed],
    ["error", ({ final }) => final.error = {}],
    ["truncated", ({ final }) => final.finish = "length"],
    ["conflict", ({ final }) => final.content[0].text += "\n**VERDICT: FAIL**"],
    ["other head", ({ final }) => final.content[0].text += `\nREVIEWED_HEAD: ${head}`],
    ["same prefix", ({ final }) => final.content[0].text = final.content[0].text.slice(0, -1) + "b"],
    ["quoted", ({ final }) => final.content[0].text = "> " + final.content[0].text],
  ]) {
    const ctx = createFakeCtx({ directory: "/shop" })
    const review = await reviewHead(ctx, parentID, head, 200)
    assert.equal((await reviewerEvidence({ ...request, ctx })).ok, true)
    mutate(review)
    assert.equal((await reviewerEvidence({ ...request, ctx })).ok, false, label)
  }
})

test("reject contradictory Markdown decisions but allow test descriptions", async () => {
  const ctx = createFakeCtx({ directory: "/shop" })
  const { final } = await reviewHead(ctx, parentID, head, 200)
  const header = final.content[0].text
  for (const line of [
    "- **FAIL**: acceptance criteria not met.", "Final decision: REJECTED", "* **Decision:** `BLOCKED`",
    "1. __FAILED__: not ready", "### Review outcome — REQUEST_CHANGES", "> - **Reject**", "- _FAIL_: not ready",
    "**Acceptance Criteria Check:** FAIL", "**Overall result:** FAIL", "Final decision: DO NOT MERGE",
    "## Arbitrary label: **FAILED**", "| Quality gate | ❌ `BLOCKED` |", "The outcome is rejected.",
    "Decision: hold for further investigation", "I cannot approve this PR.", "This should not ship.",
    "I’m requesting changes.", "Acceptance criteria are not met.", "Please don’t merge yet.",
    "- Release: NO-GO", "Final decision — not ready for merge", "Needs work. DO NOT LAND.",
    "1) **Rejected**", "- [x] BLOCKED", "**Quality bar** - **FAIL**", "Overall result FAIL",
    "Changes are required before merge.", "Changes have been requested.", "Changes will be needed.",
    "A change is still needed.", "Changes are being requested.",
    "Failure handling: FAIL. No changes required.", "Failure handling: PASS. Changes are required.",
    "FAIL: PASS", "Rejected by reviewer. PASS", "Final decision: rejected by reviewer: PASS",
  ]) {
    final.content[0].text = `${header}\n\n${line}`
    assert.equal((await reviewerEvidence({ ...request, ctx })).reason, "review-not-unambiguous-pass", line)
  }
  for (const line of [
    "- Tests: 20 passed, 0 failed.\nFailed tests: 0\nThe test used to fail on rejected input.",
    "**Acceptance Criteria Check:** PASS\nOverall result: **Approved**",
    "The tests cover rejected input, blocked requests and failure recovery. No blockers.",
    "| Checks | 42 passed | 0 failed |\n- Verified that invalid inputs fail safely.",
    "The invalid token was rejected. Fail-closed behavior is covered by the tests.",
    "Failure handling: PASS. No changes required.", "**Rejected inputs:** PASS", "| Blocked requests | Passed |",
    "No changes are needed.", "Changes are not required.", "Final decision: No changes have been requested.",
  ]) {
    final.content[0].text = `${header}\n\n${line}`
    assert.equal((await reviewerEvidence({ ...request, ctx })).ok, true, line)
  }
})

test("no changes required, needed or requested negates only that phrase", async () => {
  const ctx = createFakeCtx({ directory: "/shop" })
  const { final } = await reviewHead(ctx, parentID, head, 200)
  const header = final.content[0].text
  for (const word of ["required", "needed", "requested"]) {
    const clear = `No changes ${word}.`
    const conflict = `Changes ${word}.`
    for (const text of [clear, `**Final decision:** ${clear}`, `- **No changes ${word}.**`]) {
      final.content[0].text = `${header}\n\n${text}`
      assert.equal((await reviewerEvidence({ ...request, ctx })).ok, true, text)
    }
    for (const text of [
      conflict, `${clear} ${conflict}`, `${conflict} ${clear}`, `${clear} I request changes.`,
      `No changes are ${word}. Changes are ${word} before merge.`,
      `Changes are not ${word} here, but changes are ${word} elsewhere.`,
      `${clear} **Overall result:** FAIL`, `${clear}\nFinal decision: DO NOT MERGE`,
    ]) {
      final.content[0].text = `${header}\n\n${text}`
      assert.equal((await reviewerEvidence({ ...request, ctx })).reason, "review-not-unambiguous-pass", text)
    }
  }
})

test("a newer reviewer on another page revokes PASS; API errors fail closed", async () => {
  const ctx = createFakeCtx({ directory: "/shop" })
  const first = await reviewHead(ctx, parentID, head, 200)
  const last = await reviewHead(ctx, parentID, head, 300)
  last.final.content[0].text = "VERDICT: CHANGES_REQUESTED"
  ctx.session.list = async ({ cursor }) => cursor
    ? { data: [last.child], cursor: { next: null } }
    : { data: [first.child], cursor: { next: "next" } }
  assert.equal((await reviewerEvidence({ ...request, ctx })).reason, "review-not-unambiguous-pass")
  last.child.outcome = "failed"
  assert.equal((await reviewerEvidence({ ...request, ctx })).reason, "review-not-completed")
  last.child.outcome = "succeeded"
  ctx.session.context = async () => [{ type: "compaction", summary: first.final.content[0].text }]
  assert.equal((await reviewerEvidence({ ...request, ctx })).reason, "review-context-unavailable")
  ctx.session.context = async () => { throw new Error("unavailable") }
  assert.equal((await reviewerEvidence({ ...request, ctx })).reason, "review-session-unavailable")
})

test("the dispatch starts before prompt receipt; finishing does not widen the review window", async () => {
  const ctx = createFakeCtx({ directory: "/shop" })
  const task = { ...request.task, due: 10, result: { sessionID: parentID, dispatchAt: 80, sentAt: 100 } }
  await reviewHead(ctx, parentID, head, 75)
  assert.equal((await reviewerEvidence({ ...request, task, ctx })).reason, "missing-review-evidence")
  const current = await reviewHead(ctx, parentID, head, 90)
  const review = await reviewerEvidence({ ...request, task, ctx })
  assert.equal(review.ok, true)
  const records = [...request.records, { space: "delivery", key: task.id, data: { evidence: { review } } }]
  await ctx.session.remove({ sessionID: current.child.id })
  const finished = { ...task, state: "done", result: { outcome: "done" } }
  assert.equal((await reviewerEvidence({ ...request, task: finished, ctx, records })).ok, false)
})
