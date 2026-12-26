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
    ["coder text", ({ final }) => final.agent = "cook-coder"],
    ["user text", ({ final }) => final.type = "user"],
    ["tool text", ({ final }) => final.content[0].type = "tool"],
    ["incomplete", ({ final }) => delete final.time.completed],
    ["error", ({ final }) => final.error = {}],
    ["truncated", ({ final }) => final.finish = "length"],
    ["conflict", ({ final }) => final.content[0].text += "\n**VERDICT: FAIL**"],
    ["other head", ({ final }) => final.content[0].text += `\nREVIEWED_HEAD: ${head}`],
    ["same prefix", ({ final }) => final.content[0].text = final.content[0].text.replace(head, head.slice(0, -1) + "b")],
    ["quoted", ({ final }) => final.content[0].text = "> " + final.content[0].text],
  ]) {
    const ctx = createFakeCtx({ directory: "/shop" })
    const review = await reviewHead(ctx, parentID, head, 200)
    assert.equal((await reviewerEvidence({ ...request, ctx })).ok, true)
    mutate(review)
    assert.equal((await reviewerEvidence({ ...request, ctx })).ok, false, label)
  }
})

test("only one exact final verdict decides; findings and recommendations are not decision fields", async () => {
  const ctx = createFakeCtx({ directory: "/shop" })
  const { final } = await reviewHead(ctx, parentID, head, 200)
  const check = async text => {
    final.content[0].text = `REVIEWED_HEAD: ${head}\r\n${text}`
    return reviewerEvidence({ ...request, ctx })
  }
  for (const prose of ["No changes required", "Tests pass after restart.", "Decision: hold. Do not merge.", "The verdict parser rejects invalid input."]) {
    assert.equal((await check(`${prose}\r\nVERDICT: PASS\r\n`)).ok, true, prose)
    assert.equal((await check(`${prose}\nVERDICT: CHANGES_REQUESTED`)).reason, "internal-review-changes-requested", prose)
  }
  for (const text of [
    "", "No changes required", "VERDICT: APPROVED", "VERDICT: PASS pending tests", "VERDICT: PASS.",
    "VERDICT: PASS\nMore findings.", "VERDICT: PASS\nVERDICT: PASS", "VERDICT: CHANGES_REQUESTED\nVERDICT: PASS",
    "VERDICT: UNKNOWN\nVERDICT: PASS", "**VERDICT: FAIL**\nVERDICT: PASS", "**VERDICT**: FAIL\nVERDICT: PASS",
    "> VERDICT: PASS", "verdict: pass",
  ]) assert.equal((await check(text)).reason, "invalid-review-verdict", text)
})

test("switching a coder session to reviewer cannot attest to the coder's own diff", async () => {
  const ctx = createFakeCtx({ directory: "/shop" })
  const { child } = await reviewHead(ctx, parentID, head, 200)
  ctx.__test.sessionHistory.get(child.id).unshift({ type: "assistant", agent: "cook-coder" })
  assert.equal((await reviewerEvidence({ ...request, ctx })).reason, "review-not-independent")
})

test("a fresh-looking verdict after compaction cannot prove reviewer independence", async () => {
  const ctx = createFakeCtx({ directory: "/shop" })
  const { child } = await reviewHead(ctx, parentID, head, 200)
  ctx.__test.sessionHistory.get(child.id).unshift({
    type: "compaction", status: "completed", summary: "Earlier activity omitted.",
  })
  assert.equal((await reviewerEvidence({ ...request, ctx })).reason, "review-context-unavailable")
})

test("only a final step in the latest successful execution can attest", async () => {
  const ctx = createFakeCtx({ directory: "/shop" })
  const { child, final } = await reviewHead(ctx, parentID, head, 200)
  const messages = ctx.__test.sessionHistory.get(child.id)
  const idle = messages.at(-1)
  const read = () => reviewerEvidence({ ...request, ctx })
  Object.assign(child.time, { busy: 300, idle: 400 })
  idle.time.created = 400
  assert.equal((await read()).reason, "review-not-completed", "earlier PASS followed by a new execution")
  final.time = { created: 280, completed: 350 }
  assert.equal((await read()).ok, false, "step started before execution")
  final.time = { created: 310, completed: 350 }
  assert.equal((await read()).ok, true)
  const previous = { type: "idle", time: { created: 320 }, outcome: "succeeded" }
  messages.unshift(previous)
  assert.equal((await read()).ok, false, "previous turn ended after this step began")
  previous.time.created = 290
  assert.equal((await read()).ok, true)
  idle.time.created = 320
  assert.equal((await read()).ok, false, "idle event before completion")
  idle.time.created = 400
  messages.pop()
  assert.equal((await read()).ok, false, "no terminal marker")
  messages.push(idle)
  delete child.time.busy
  assert.equal((await read()).ok, false, "unknown execution start")
  child.time.busy = 190
  assert.equal((await read()).ok, false, "execution before session creation")
})

test("a newer reviewer on another page revokes PASS; API errors fail closed", async () => {
  const ctx = createFakeCtx({ directory: "/shop" })
  const first = await reviewHead(ctx, parentID, head, 200)
  const last = await reviewHead(ctx, parentID, head, 300)
  last.final.content[0].text = `REVIEWED_HEAD: ${head}\nVERDICT: CHANGES_REQUESTED`
  ctx.session.list = async ({ cursor }) => cursor
    ? { data: [last.child], cursor: { next: null } }
    : { data: [first.child], cursor: { next: "next" } }
  assert.equal((await reviewerEvidence({ ...request, ctx })).reason, "internal-review-changes-requested")
  last.final.content[0].text = "VERDICT: CHANGES_REQUESTED"
  assert.equal((await reviewerEvidence({ ...request, ctx })).reason, "review-full-head-required")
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
