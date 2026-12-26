import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import { start } from "../../src/host/index.js"
import { buildNotificationEvents, recordOrderOrigin } from "../../src/host/notifications.js"
import { linkedIssue } from "../../src/host/ticket.js"
import { formatNotificationText } from "../../src/host/notifications.js"
import { sanitizeSnapshotOutput } from "../../src/host/rail.js"
import { nextDeadline } from "../../src/host/worker.js"
import { openPass } from "../../src/pass/index.js"
import * as product from "../../src/product/index.js"
import * as service from "../../src/service/index.js"
import { projectRail } from "../../src/rail/projection.js"
import { flattenCardsToTaskItems as terminal } from "../../src/rail/grouping.js"
import { normalizeSnapshot } from "../../src/tui/model.js"
import { normalizeSnapshot as gui, flattenCardsToTaskItems as desktop } from "../../src/gui/contract.ts"
import { createDemoManifest, createFakeCtx, makeTempSandbox, writePrivatePolicy, writeStationManifest } from "./helpers.mjs"

const url = "https://github.com/example/demo/issues/42"
const taskId = "dispatch:check:n"
const head = { agent: "head-chef", sessionID: "head" }
const tracker = "github:example/demo#42"
const build = "build:check:n"

async function kitchen(t, { source = build, resolved = false, early = false, dependents = [] } = {}) {
  const sb = makeTempSandbox("escoffier-ticket-")
  const root = path.join(fs.realpathSync(sb.base), "demo")
  fs.mkdirSync(root)
  const manifest = ".opencode/stations/demo.json"
  writeStationManifest(root, manifest, createDemoManifest("demo", root))
  const { dir } = writePrivatePolicy(sb.kitchenHome, "home", {
    version: 1, profile: "home", headRoot: root, mode: "auto", memory: false, jobs: [], catalog: [], jiraReadTools: [],
    locations: [{ root, stations: [{ id: "demo", manifest, forgeRepo: "example/demo", jiraSite: null, legacy: {} }] }],
    slack: { enabled: false, team: null, channels: [] },
  })
  const summary = resolved ? "Already fixed in release 2." : "Missing: which client and version reproduce this?"
  const input = { taskId, outcome: resolved ? "resolved-without-change" : "parked", ref: null, summary, work: "none" }
  const k = {
    root, sb, input, now: 1_700_000_000_000, calls: [],
    issue: { html_url: url, number: 42, state: resolved ? "closed" : "open", state_reason: resolved ? "completed" : null, labels: [{ name: "needs-info" }] },
    comments: [{ id: 3, html_url: `${url}#issuecomment-3`, body: summary, user: { login: "Cook" } }],
    async boot() {
      k.pass = await openPass({ file: path.join(dir, "pass.sqlite"), profile: "home" })
      k.ctx = createFakeCtx({ directory: root, options: { profile: "home", stations: [manifest] } })
      const prompt = k.ctx.session.prompt
      k.ctx.session.prompt = async p => {
        const receipt = await prompt(p)
        if (early && p.metadata.escoffierDispatchId === taskId) {
          k.early = await k.report({}, p.sessionID)
          if (early === "uncertain") throw new Error("receipt lost")
        }
        return receipt
      }
      k.cleanup = await start(k.ctx, {
        pass: k.pass, service, product, now: () => ++k.now, kitchenHome: sb.kitchenHome,
        disableTimer: true, disableEventLoop: true, enableSupervisors: true,
        adminForge: async args => {
          k.calls.push(args)
          if (k.down) throw new Error("offline")
          if (args.at(-1) === "user") return JSON.stringify({ login: "cook" })
          return JSON.stringify(args.at(-1).includes("/comments?") ? k.comments : k.issue)
        },
      })
      k.worker = k.cleanup.controller.worker
    },
    async stop() { await k.cleanup(); await k.pass.close() },
    report(change = {}, sessionID = k.sessionID) {
      return k.ctx.__test.invokeTool("pass_report", { ...input, ...change }, { agent: "chef-de-partie", sessionID })
    },
    async submit(id, fields) {
      const node = { id: "n", station: "demo", after: [], brief: "Check", ...fields }
      assert.ok((await k.pass.apply({ type: "submit", id, now: k.now, order: { id, nodes: [node, ...dependents] } })).ok)
      await k.worker.tick()
    },
  }
  await k.boot()
  t.after(async () => { await k.stop(); sb.cleanup() })
  await k.submit("check", { source, ...(source === build ? { issue: 42 } : {}) })
  k.sessionID = k.ctx.__test.prompts.find(p => p.metadata.escoffierDispatchId === taskId).sessionID
  return k
}

async function views(k, phase) {
  const rail = await projectRail({ pass: k.pass, now: k.now, evidence: new Map(), stations: [{ id: "demo", capacity: 1 }] })
  assert.equal(sanitizeSnapshotOutput(rail).ok, true)
  assert.equal(rail.decisions, undefined)
  for (const board of [desktop(gui(rail).snapshot.cards), terminal(normalizeSnapshot(rail).cards)]) {
    const item = board.items[0]
    assert.equal(item.phase, phase)
    assert.equal(item.lane, phase === "verifying" ? "cooking" : "served")
    assert.equal(item.blocked, false)
    assert.equal(item.progress.links[0].url, url)
    assert.equal(item.progress.steps[0].note, k.input.summary)
    assert.equal(board.orderSummaries.get("check").done, Number(phase === "resolved-without-change"))
  }
  const status = await k.ctx.__test.invokeTool("pass_status", { orderId: "check" }, head)
  const { briefing } = await k.ctx.__test.invokeTool("pass_briefing", {}, head)
  for (const text of [JSON.stringify(status.tasks), briefing]) {
    assert.ok(text.includes(url), text)
    assert.ok(text.includes(k.input.summary), text)
    assert.doesNotMatch(text, /failed|blocked|needs you/i)
  }
  assert.equal(status.pendingDecisions.length, 0)
  const retry = await k.ctx.__test.invokeTool("pass_recover", {
    orderId: "check", nodeId: "n", action: "retry", reason: "Do not restart this",
  }, head)
  assert.equal(retry.ok, false)
  assert.equal(briefing.includes("Delivered since 1970-01-01T00:00:00.000Z: check:n"), phase === "resolved-without-change")
}

for (const resolved of [true, false]) test(`verified ticket, resolved=${resolved}: wakes Head once without prompting or replaying history`, async t => {
  const k = await kitchen(t, { resolved })
  const { id: sessionID } = await k.ctx.session.create({ agent: head.agent })
  const notices = []
  k.ctx.session.synthetic = async input => notices.push(input)
  await recordOrderOrigin({ pass: k.pass, now: () => ++k.now, orderId: "check", sessionID, root: k.root, profile: "home" })
  k.down = true
  const pending = await k.report()
  await k.worker.tick()
  assert.equal(notices.length, 0)
  k.down = false
  k.now = pending.ticket.retryAt + 1
  await k.worker.tick()
  await k.worker.tick()
  assert.equal(notices.length, 1)
  assert.equal(notices[0].sessionID, sessionID)
  assert.equal(notices[0].resume, true)
  assert.match(notices[0].text, resolved ? /outcome: done/ : /outcome: parked/)
  assert.match(notices[0].text, /Do not interrupt the user/)
  assert.ok(!notices[0].text.includes(k.input.summary))
  const snap = await k.pass.read()
  const stale = await k.pass.apply({ type: "put", id: "late", now: ++k.now, space: "notify", key: "late", version: 0,
    data: { status: "sending", kind: "ticket_refused", taskId } })
  assert.equal(stale.code, "stale")
  delete snap.records.find(r => r.space === "delivery").data.notifyHead
  assert.deepEqual(buildNotificationEvents(snap, { profile: "home" }), [])
})

for (const resolved of [true, false]) test(`verified ticket, resolved=${resolved}: quiet, visible and frees the slot`, async t => {
  const k = await kitchen(t, { resolved, source: resolved ? build : tracker })
  const result = await k.report()
  assert.equal(result.finished, true, JSON.stringify(result))
  assert.equal(result.ticket.author, "cook")
  assert.equal(result.ticket.stateReason, resolved ? "completed" : undefined)
  assert.equal((await k.report()).idempotent, true)
  assert.equal((await k.report({ work: "preserved" })).code, "conflict")
  assert.deepEqual(k.calls[0], ["api", "--hostname", "github.com", "repos/example/demo/issues/42"])
  await k.worker.tick()
  const snap = await k.pass.read()
  assert.equal(snap.orders[0].nodes[0].held, false)
  assert.equal(snap.tasks.find(t => t.id === taskId).state, resolved ? "done" : "parked")
  assert.ok(!snap.records.some(r => ["notify", "followthrough", "decision"].includes(r.space)))
  await views(k, k.input.outcome)
  const later = { pass: k.pass, now: k.now + 90_000_000, evidence: new Map() }
  assert.equal((await projectRail(later)).cards.length, 0)
  const history = await projectRail({ ...later, query: "*" })
  assert.equal(history.cards[0].nodes[0].progress.links[0].url, url)
  assert.equal(history.cards[0].nodes[0].progress.steps[0].note, k.input.summary)
  await k.submit("next", { source: "github:example/demo#43" })
  assert.equal((await k.pass.read()).tasks.find(t => t.id === "dispatch:next:n").state, "sent")
})

test("closure requires a GitHub close reason and both outcomes require our own comment", async t => {
  const k = await kitchen(t, { resolved: true })
  for (const reason of [null, "reopened"]) {
    k.issue.state_reason = reason
    assert.equal((await k.report()).reason, "invalid_closure_reason")
  }
  k.issue.state_reason = "not_planned"
  k.comments[0].user.login = "stranger"
  assert.equal((await k.report()).reason, "closure_explanation_not_found")
  k.issue.state = "open"
  assert.equal((await k.report({ outcome: "parked" })).reason, "missing_information_comment_not_found")
  k.issue.state = "closed"
  k.comments[0].user.login = "cook"
  assert.equal((await k.report()).finished, true)
  const ticket = (await k.pass.read()).records.find(r => r.space === "delivery").data.ticket
  assert.equal(ticket.stateReason, "not_planned")
  assert.equal(ticket.author, "cook")
})

for (const source of [tracker, build]) test(`pending ${source} refuses repository drift without another forge read`, async t => {
  const k = await kitchen(t, { source })
  k.down = true
  const pending = await k.report()
  const calls = k.calls.length
  const policy = k.cleanup.controller.state.policy
  const original = policy.stationsById.get("demo")
  policy.stationsById.set("demo", { ...original, forgeRepo: "other/demo" })
  k.now = pending.ticket.retryAt + 1
  await k.worker.tick()
  await k.worker.tick()
  const snap = await k.pass.read()
  const receipt = snap.records.find(r => r.space === "delivery")
  assert.equal(receipt.version, 2)
  assert.equal(receipt.data.ticket.status, "refused")
  assert.equal(receipt.data.ticket.reason, "linked_github_issue_changed")
  assert.equal(receipt.data.ticket.issue.url, url)
  assert.equal(receipt.data.ticket.retryAt, undefined)
  assert.equal(snap.records.filter(r => r.space === "notify" && r.data.kind === "ticket_refused").length, 1)
  assert.equal(snap.tasks.find(t => t.id === taskId).state, "sent")
  k.down = false
  const changedUrl = "https://github.com/other/demo/issues/42"
  k.issue.html_url = changedUrl
  k.comments[0].html_url = `${changedUrl}#issuecomment-3`
  assert.equal((await k.report()).reason, "linked_github_issue_changed")
  assert.deepEqual((await k.pass.read()).records.find(r => r.space === "delivery"), receipt)
  if (source === build) {
    assert.ok((await k.report({ outcome: "worktree-ready", work: undefined })).ok)
    assert.equal((await k.report({ outcome: "resolved-without-change" })).reason, "linked_github_issue_changed")
  }
  assert.equal(k.calls.length, calls)
  policy.stationsById.set("demo", original)
  k.issue.html_url = url
  k.comments[0].html_url = `${url}#issuecomment-3`
  assert.equal((await k.report()).finished, true)
})

test("status, briefing and Rail keep the receipt link across build registration drift", async t => {
  const k = await kitchen(t)
  k.down = true
  const pending = await k.report()
  const policy = k.cleanup.controller.state.policy
  policy.stationsById.set("demo", { ...policy.stationsById.get("demo"), forgeRepo: "other/demo" })
  const evidence = new Map([[taskId, { issue: { url: "https://github.com/other/demo/issues/42", label: "#42" } }]])
  for (const verification of ["pending", "refused"]) {
    const status = await k.ctx.__test.invokeTool("pass_status", { orderId: "check" }, head)
    const { briefing } = await k.ctx.__test.invokeTool("pass_briefing", {}, head)
    const rail = await projectRail({ pass: k.pass, now: k.now, evidence })
    assert.equal(status.orders[0].nodes[0].verification, verification)
    assert.equal(status.orders[0].nodes[0].issueUrl, url)
    assert.ok(briefing.includes(url), briefing)
    assert.doesNotMatch(briefing, /other\/demo/)
    assert.equal(rail.cards[0].nodes[0].progress.links[0].url, url)
    k.now = pending.ticket.retryAt + 1
    await k.worker.tick()
  }
})

test("parked prerequisites park waiting descendants without dispatch or success", async t => {
  const dependents = [["last", "middle"], ["middle", "n"]].map(([id, parent]) =>
    ({ id, after: [parent], station: "demo", source: `direct:check:${id}`, brief: "Follow up" }))
  const k = await kitchen(t, { dependents })
  assert.equal((await k.report()).finished, true)
  await k.worker.tick()
  const snap = await k.pass.read()
  assert.deepEqual(snap.orders[0].nodes.map(n => n.state), ["parked", "parked", "parked"])
  assert.equal(snap.tasks.filter(t => t.kind === "station").length, 1)
  const status = await k.ctx.__test.invokeTool("pass_status", { orderId: "check" }, head)
  assert.equal(status.orders[0].nodes[1].parkReason, "prerequisite middle parked")
  const { briefing } = await k.ctx.__test.invokeTool("pass_briefing", {}, head)
  assert.match(briefing, /Parked check:middle · prerequisite n parked/)
  const rail = await projectRail({ pass: k.pass, now: k.now, evidence: new Map() })
  assert.match(rail.cards[0].nodes[1].nodeStage, /prerequisite middle parked/)
  assert.equal((await k.pass.apply({ type: "reserve", id: "force", orderId: "check", nodeId: "middle", now: k.now, limit: 2, occupied: [] })).code, "blocked")
  assert.ok((await k.pass.apply({ type: "submit", id: "replace", now: k.now, order: {
    id: "next", replaces: ["check"], nodes: [{ id: "n", station: "demo", source: "direct:next:n", after: [], brief: "Follow up" }],
  } })).ok)
  assert.equal((await k.pass.read()).orders[0].replacedBy, "next")
})

test("replacement preserves parked evidence in History without a checkout", async t => {
  const k = await kitchen(t)
  assert.equal((await k.report()).finished, true)
  await k.worker.tick()
  assert.ok((await k.pass.apply({ type: "submit", id: "replace", now: k.now, order: {
    id: "next", replaces: ["check"], nodes: [{ id: "n", station: "demo", source: "direct:next:n", after: [], brief: "Follow up" }],
  } })).ok)
  for (const evidence of [null, new Map()]) {
    const history = await projectRail({ pass: k.pass, now: k.now + 90_000_000, query: "*", evidence })
    const node = history.cards.find(c => c.id === "check").nodes[0]
    assert.equal(node.phase, "replaced")
    assert.equal(node.nodeStage, "replaced by next")
    assert.equal(node.progress.steps[0].note, k.input.summary)
    assert.equal(node.progress.links[0].url, url)
  }
})

test("tracker verification survives a restart and retries without waking the cook", async t => {
  const k = await kitchen(t)
  k.down = true
  const pending = await k.report()
  assert.equal(pending.ticket.status, "pending")
  assert.equal(pending.finished, false)
  assert.equal((await k.report({ outcome: "failed", work: undefined })).code, "conflict")
  assert.equal(nextDeadline(await k.pass.read(), k.cleanup.controller.state.policy, k.now), pending.ticket.retryAt)
  await views(k, "verifying")
  await k.stop()
  k.now += 4_000_000
  await k.boot()
  await k.worker.tick()
  assert.equal(k.ctx.__test.prompts.length, 0)
  assert.ok(!(await k.pass.read()).records.some(r => ["notify", "followthrough", "decision"].includes(r.space)))
  k.down = false
  k.now += 70_000
  await k.worker.tick()
  await views(k, "parked")
})

test("an offline false claim is refused after retry, not settled or lost", async t => {
  const k = await kitchen(t)
  k.down = true
  await k.report()
  k.down = false
  k.issue.labels = []
  k.now += 70_000
  await k.worker.tick()
  const snap = await k.pass.read()
  assert.equal(snap.records.find(r => r.space === "delivery").data.ticket.reason, "missing_no_pickup_label")
  assert.equal(snap.records.find(r => r.space === "notify").data.kind, "ticket_refused")
  assert.equal(snap.tasks.find(t => t.id === taskId).state, "sent")
  k.issue.labels = [{ name: "blocked" }]
  assert.equal((await k.report()).finished, true)
})

test("an intervening genuine failure wins over a slow GitHub verification", async t => {
  const k = await kitchen(t)
  const apply = k.pass.apply
  let injected = false
  k.pass.apply = async command => {
    if (command.id.startsWith("verify:") && !injected) {
      injected = true
      assert.equal((await k.report({ outcome: "failed", work: undefined, summary: "Broken build" })).finished, true)
    }
    return apply(command)
  }
  assert.equal((await k.report()).reason, "ticket_report_conflict")
  const snap = await k.pass.read()
  assert.equal(snap.records.find(r => r.space === "delivery").data.outcome, "failed")
  assert.equal(snap.tasks.find(t => t.id === taskId).state, "failed")
})

for (const early of ["sent", "uncertain"]) test(`early ticket receipt replays across ${early} settlement`, async t => {
  const k = await kitchen(t, { early })
  assert.equal(k.early.earlyTerminal, true)
  await k.worker.tick()
  assert.equal((await k.pass.read()).tasks.find(t => t.id === taskId).state, "parked")
})

test("no inferred, conflicting, foreign or non-build issue links", () => {
  for (const node of [{ source: build }, { source: tracker, issue: 41 }, { source: "github:other/demo#42" },
    { source: "direct:check:n", issue: 42 }, { source: "admin:check:n", issue: 42 }, { source: "jira:x:T-1", issue: 42 }])
    assert.equal(linkedIssue(node, { forgeRepo: "example/demo" }, { forge: { type: "github" } }), null)
})

test("false ticket reports never overwrite a checkpoint or finish", async t => {
  const k = await kitchen(t)
  await k.report({ outcome: "claimed", work: undefined })
  assert.equal((await k.report({ work: undefined })).code, "invalid")
  assert.equal((await k.report({ work: "preserved" })).reason, "preserved_branch_not_verified")
  assert.equal((await k.report({ ref: {} })).reason, "ticket_requires_null_ref")
  assert.equal((await k.report({ outcome: "resolved-without-change" })).reason, "issue_not_closed")
  for (const [change, reason] of [
    [{ pull_request: {} }, "not_the_linked_github_issue"], [{ number: 43 }, "not_the_linked_github_issue"],
    [{ html_url: url.replace("demo", "other") }, "not_the_linked_github_issue"],
    [{ state: "closed" }, "issue_not_open"], [{ labels: ["in-progress"] }, "missing_no_pickup_label"],
    [{ labels: ["made-up"] }, "missing_no_pickup_label"],
  ]) {
    const original = k.issue
    k.issue = { ...original, ...change }
    assert.equal((await k.report()).reason, reason)
    k.issue = original
  }
  k.comments[0].body = "An unrelated comment"
  assert.equal((await k.report()).reason, "missing_information_comment_not_found")
  k.issue.state = "closed"
  k.issue.state_reason = "completed"
  assert.equal((await k.report({ outcome: "resolved-without-change" })).reason, "closure_explanation_not_found")
  assert.equal((await k.pass.read()).records.find(r => r.space === "delivery").data.outcome, "claimed")
})

test("a PR checkpoint cannot be hidden by parking, even during an outage", async t => {
  const k = await kitchen(t)
  const ref = { forge: "github", repo: "example/demo", number: 77, base: "main", head: "a".repeat(40) }
  assert.ok((await k.report({ outcome: "pr-open", ref, work: undefined })).ok)
  k.down = true
  assert.equal((await k.report()).reason, "pr_present")
  assert.equal((await k.pass.read()).records.find(r => r.space === "delivery").data.ref.number, 77)
})

test("PR evidence without a board holds the slot and requests read-only reconciliation", async t => {
  const k = await kitchen(t)
  const ref = { forge: "github", repo: "example/demo", number: 77, base: "main", head: "a".repeat(40) }
  assert.ok((await k.report({ outcome: "pr-open", ref, work: undefined })).ok)
  assert.ok((await k.report({ outcome: "failed", ref: null, work: undefined })).ok)
  await k.worker.tick()
  const snap = await k.pass.read()
  assert.equal(snap.records.find(r => r.space === "delivery").data.hadPr, true)
  assert.equal(snap.orders[0].nodes[0].held, true)
  const note = snap.records.find(r => r.key === "supervisor:save:check:n")
  assert.equal(note.data.saveReason, "pr_present")
  assert.equal(note.data.worktreePath, null)
  assert.match(formatNotificationText(note.data), /read-only\. No checkout is verified/)
  await k.worker.tick()
  assert.equal((await k.pass.read()).records.find(r => r.key === note.key).version, note.version)
})

for (const [source, slug] of [[tracker, "42"], [tracker, "gh-42"], [build, "check-n"]]) {
  test(`ordinary failure with only an unpushed branch holds for reconciliation: ${slug}`, async t => {
    const k = await kitchen(t, { source })
    const branch = `chef/demo/${slug}`
    const git = (...args) => execFileSync("git", ["-C", k.root, "-c", "user.name=test", "-c", "user.email=test@example.org", "-c", "commit.gpgsign=false", ...args], { stdio: "pipe" })
    git("init", "-b", "main")
    git("commit", "--allow-empty", "-m", "base")
    git("update-ref", "refs/remotes/origin/main", "HEAD")
    git("switch", "-c", branch)
    git("commit", "--allow-empty", "-m", "local")
    git("switch", "main")
    assert.ok((await k.report({ outcome: "failed", work: undefined })).ok)
    await k.worker.tick()
    const snap = await k.pass.read()
    assert.equal(snap.orders[0].nodes[0].held, true)
    const note = snap.records.find(r => r.key === "supervisor:save:check:n")
    assert.equal(note.data.saveReason, "unpushed_commits")
    assert.equal(note.data.worktreePath, null)
    assert.equal(note.data.saveBranch, branch)
    assert.match(formatNotificationText(note.data), /read-only\. No checkout is verified/)
    assert.equal((await k.worker.releaseNode({ orderId: "check", nodeId: "n", checkOnly: true })).reason, "unpushed_commits")
    git("update-ref", `refs/remotes/origin/${branch}`, branch)
    await k.worker.tick()
    assert.equal((await k.pass.read()).orders[0].nodes[0].held, false)
    git("show-ref", "--verify", `refs/heads/${branch}`)
  })
}

test("dirty, unpushed and undeclared unmerged work cannot disappear behind resolution", async t => {
  const k = await kitchen(t, { source: tracker, resolved: true })
  const tree = path.join(k.sb.kitchenHome, "worktrees/demo/42")
  const branch = "chef/demo/42"
  const git = (dir, ...args) => execFileSync("git", ["-C", dir, "-c", "user.name=test", "-c", "user.email=test@example.org", "-c", "commit.gpgsign=false", ...args], { stdio: "pipe" })
  git(k.root, "init", "-b", "main")
  git(k.root, "commit", "--allow-empty", "-m", "base")
  git(k.root, "update-ref", "refs/remotes/origin/main", "HEAD")
  git(k.root, "worktree", "add", "-b", branch, tree)
  const entry = { state: "held", stationId: "demo", source: tracker, ticket: "42", branch, worktreePath: tree }
  await k.pass.apply({ type: "put", id: "managed", now: ++k.now, space: "worktree", key: `demo:${tracker}`, version: 0, data: entry })
  fs.writeFileSync(path.join(tree, "work"), "keep")
  assert.equal((await k.report()).reason, "dirty_or_ignored_worktree")
  git(tree, "add", "work")
  git(tree, "commit", "-m", "work")
  assert.equal((await k.report()).reason, "unpushed_commits")
  git(tree, "update-ref", `refs/remotes/origin/${branch}`, "HEAD")
  assert.equal((await k.report()).reason, "declare_unmerged_work_preserved")
  assert.equal((await k.report({ work: "preserved" })).finished, true)
  fs.appendFileSync(path.join(tree, "work"), "new")
  await k.worker.tick()
  assert.equal((await k.pass.read()).orders[0].nodes[0].held, true)
  git(tree, "commit", "-am", "more work")
  git(tree, "update-ref", `refs/remotes/origin/${branch}`, "HEAD")
  await k.worker.tick()
  assert.equal((await k.pass.read()).orders[0].nodes[0].held, false)
  assert.equal(fs.readFileSync(path.join(tree, "work"), "utf8"), "keepnew")
})
