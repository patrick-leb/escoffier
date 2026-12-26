import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import { collectAdminEvidence } from "../../src/host/admin.js"
import { start } from "../../src/host/index.js"
import { sanitizeSnapshotOutput, collectRailEvidence } from "../../src/host/rail.js"
import { validateOrderAgainstPolicy } from "../../src/host/tools.js"
import { openPass } from "../../src/pass/index.js"
import * as product from "../../src/product/index.js"
import { projectRail } from "../../src/rail/projection.js"
import * as service from "../../src/service/index.js"
import { createDemoManifest, createFakeCtx, makeTempSandbox, writePrivatePolicy, writeStationManifest } from "./helpers.mjs"

const REPO = "example/demo"
const HEAD = { agent: "head-chef", sessionID: "head-1" }
const T0 = 1_700_000_000_000

/** GitHub in memory, behind the same port as the gh command. `fail(method, path, input)` may return an HTTP status. */
function fakeGitHub(clock) {
  const site = "https://github.com/Example/Demo" // GitHub keeps the real spelling, the policy does not
  const gh = { issues: [], milestones: [], comments: [], externalIssues: new Map(), blocked: new Map(), writes: [], fail: () => null, afterWrite: () => {} }
  const httpError = (status) => Object.assign(new Error("gh failed"), { stderr: `gh: secret text (HTTP ${status})`, stdout: '{"errors":[{"field":"title","code":"invalid"}]}' })
  gh.addExternalIssue = (extRepo, fields) => {
    const number = fields.number ?? 1
    const issue = {
      id: 9000 + gh.externalIssues.size + 1,
      number,
      state: "open",
      html_url: `https://github.com/${extRepo}/issues/${number}`,
      ...fields,
    }
    gh.externalIssues.set(`${extRepo.toLowerCase()}#${number}`, issue)
    return issue
  }
  const findAnyIssueById = (id) => gh.issues.find((i) => i.id === id) ?? [...gh.externalIssues.values()].find((i) => i.id === id)
  gh.addIssue = (fields) => {
    const number = gh.issues.length + gh.milestones.length + 1
    const issue = { id: 1000 + number, number, state: "open", body: null, labels: [], assignees: [], milestone: null, user: { login: "someone" },
      created_at: new Date(T0 - 1e9).toISOString(), html_url: `${site}/issues/${number}`, ...fields }
    gh.issues.push(issue)
    return issue
  }
  const applyIssue = (issue, { labels, assignees, milestone, ...rest }) => {
    Object.assign(issue, rest)
    if (labels) issue.labels = labels.map((name) => ({ name }))
    if (assignees) issue.assignees = assignees.filter((a) => a !== "stranger").map((login) => ({ login }))
    if (milestone !== undefined) issue.milestone = gh.milestones.find((m) => m.number === milestone) ?? null
    return issue
  }
  gh.run = async (args, input) => {
    const [api, endpoint, flag, method, ...rest] = args
    assert.deepEqual([api, flag, rest], ["api", "-X", input === undefined ? [] : ["--input", "-"]])
    if (endpoint === "user") {
      gh.onLogin?.()
      return JSON.stringify({ login: "Chef-Bot" })
    }
    const extMatch = method === "GET" && /^repos\/([^/]+\/[^/]+)\/issues\/(\d+)$/.exec(endpoint.split("?")[0])
    if (extMatch && extMatch[1].toLowerCase() !== REPO) {
      const ext = gh.externalIssues.get(`${extMatch[1].toLowerCase()}#${Number(extMatch[2])}`)
      if (!ext) throw httpError(404)
      return JSON.stringify(ext)
    }
    assert.ok(endpoint.startsWith(`repos/${REPO}/`), `outside the station repository: ${endpoint}`)
    const [, , , kind, num, sub, , blocker] = endpoint.split("?")[0].split("/")
    const body = input && JSON.parse(input)
    const status = gh.fail(method, endpoint, body)
    if (status) throw httpError(status)
    if (method !== "GET") gh.writes.push(`${method} ${kind}${num ? `/${num}` : ""}${sub ? `/${sub}` : ""}`)
    // GitHub accepts null to clear a due date, but not when it creates the milestone.
    if (method === "POST" && body.due_on === null) throw httpError(422)
    if (num === "comments") {
      const comment = gh.comments.find((c) => c.id === Number(sub))
      if (!comment) throw httpError(404)
      return JSON.stringify(comment)
    }
    const list = gh[kind]
    const found = num && list.find((x) => x.number === Number(num))
    if (num && !found) throw httpError(404)
    let out
    if (sub === "comments") {
      if (method === "GET") return JSON.stringify(gh.comments.filter((c) => c.number === found.number))
      const id = gh.comments.length + 1
      out = { id, number: found.number, user: { login: "chef-bot" }, html_url: `${found.html_url}#issuecomment-${id}`, ...body }
      gh.comments.push(out)
    } else if (sub) {
      const ids = gh.blocked.get(found.number) ?? []
      if (method === "POST") gh.blocked.set(found.number, [...ids, body.issue_id])
      if (method === "DELETE") gh.blocked.set(found.number, ids.filter((id) => id !== Number(blocker)))
      out = (gh.blocked.get(found.number) ?? []).map(findAnyIssueById).filter(Boolean)
    } else if (method === "GET") {
      out = found || (/[?&]page=1$/.test(endpoint) ? list : [])
    } else if (kind === "milestones") {
      out = found ?? { number: gh.milestones.length + 1, state: "open", description: null, due_on: null, creator: { login: "chef-bot" }, created_at: new Date(clock()).toISOString(), html_url: `${site}/milestone/${gh.milestones.length + 1}` }
      Object.assign(out, body)
      if (!found) list.push(out)
    } else {
      out = applyIssue(found ?? gh.addIssue({ user: { login: "chef-bot" }, created_at: new Date(clock()).toISOString() }), body)
    }
    if (method !== "GET") gh.afterWrite()
    return JSON.stringify(out)
  }
  return gh
}

async function kitchen(t, { max = 1, landing, extraStations = [] } = {}) {
  const sb = makeTempSandbox("escoffier-admin-")
  const repo = path.join(sb.base, "demo")
  fs.mkdirSync(repo, { recursive: true })
  writeStationManifest(repo, ".opencode/stations/demo.json", createDemoManifest("demo", repo, { maxConcurrentWorktrees: max, ...(landing ? { landing } : {}) }))
  const stationEntries = [
    { id: "demo", manifest: ".opencode/stations/demo.json", forgeRepo: "Example/Demo", jiraSite: null, legacy: {} },
    ...extraStations.map((st) => {
      const manifestRel = `.opencode/stations/${st.id}.json`
      writeStationManifest(repo, manifestRel, createDemoManifest(st.id, repo, { maxConcurrentWorktrees: max }))
      return { id: st.id, manifest: manifestRel, forgeRepo: st.forgeRepo, jiraSite: null, legacy: {} }
    }),
  ]
  writePrivatePolicy(sb.kitchenHome, "home", {
    version: 1, profile: "home", headRoot: repo, mode: "auto", memory: false,
    locations: [{ root: repo, stations: stationEntries }],
    jobs: [], catalog: [{ product: "Shop", area: "cart", station: "demo", requires: [] }],
    jiraReadTools: [], slack: { enabled: false, team: null, channels: [] },
  })
  const pass = await openPass({ file: path.join(sb.kitchenHome, "escoffier", "home", "pass.sqlite"), profile: "home" })
  let clock = T0
  const now = () => (clock += 100)
  const gh = fakeGitHub(() => clock)
  const ctx = createFakeCtx({ directory: repo, options: { profile: "home", stations: [".opencode/stations/demo.json"] } })
  const cleanup = await start(ctx, {
    pass, service, product, now, kitchenHome: sb.kitchenHome, disableTimer: true, disableEventLoop: true,
    adminForge: gh.run, adminPauseMs: 0,
  })
  t.after(async () => {
    await cleanup()
    await pass.close()
    sb.cleanup()
  })
  const { worker, state } = cleanup.controller
  const k = {
    ctx, gh, pass, state, worker, now, sb, repo,
    invoke: (...args) => ctx.__test.invokeTool(...args),
    async dispatch(nodes, id = "o1") {
      const plan = await k.invoke("pass_plan", { order: { id, nodes } }, HEAD)
      assert.equal(plan.ok, true, JSON.stringify(plan))
      const sent = await k.invoke("pass_dispatch", { proposalId: plan.proposalId }, HEAD)
      assert.equal(sent.ok, true, JSON.stringify(sent))
      await worker.tick()
      return plan
    },
    cook(taskId = "dispatch:o1:n1") {
      const prompt = ctx.__test.prompts.findLast((p) => p.metadata?.escoffierDispatchId === taskId)
      const who = { agent: "chef-de-partie", sessionID: prompt?.sessionID }
      return {
        prompt, who,
        admin: (operations, as = who) => k.invoke("pass_admin", { taskId, operations }, as),
        report: (outcome, ref = null) => k.invoke("pass_report", { taskId, outcome, summary: `cook says ${outcome}`, ref }, who),
      }
    },
    node: async (nodeId = "n1", id = "o1") => (await pass.read()).orders.find((o) => o.id === id).nodes.find((n) => n.id === nodeId),
  }
  return k
}

const adminNode = (extra = {}, id = "n1", order = "o1") => ({ id, station: "demo", source: `admin:${order}:${id}`, after: [], brief: "Create the backlog", ...extra })
const buildNode = (id, order = "o1", after = []) => ({ id, station: "demo", source: `build:${order}:${id}`, after, brief: "Build it" })
const issue = (n, extra = {}) => ({ type: "issue", title: `Step ${n}`, body: "Do it\r\n", ...extra })

const close = { type: "issue", number: 1, state: "closed" }

test("cancellation during login leaves the comment safe to post on retry", async (t) => {
  const k = await kitchen(t)
  k.gh.addIssue({ title: "Old" })
  await k.dispatch([adminNode({ allow: ["close"] })])
  const { admin, who, report } = k.cook()
  const op = { ...close, comment: "Resolved" }
  const controller = new AbortController()
  k.gh.onLogin = () => controller.abort()
  const stopped = await admin([op], { ...who, signal: controller.signal })
  assert.equal(stopped.items[0].reason, "order_stopped")
  assert.deepEqual(k.gh.writes, [])
  k.gh.onLogin = undefined
  assert.equal((await admin([op])).ok, true)
  assert.deepEqual(k.gh.writes, ["POST issues/1/comments", "PATCH issues/1"])
  assert.equal((await report("done")).ok, true)
})

test("the 200-item cap counts new receipt keys, not replays in the same batch", async (t) => {
  const k = await kitchen(t)
  await k.dispatch([adminNode({ allow: ["close"] })])
  const { admin } = k.cook()
  const items = {}
  for (let number = 1; number <= 199; number++) {
    const title = `Old ${number}`
    k.gh.addIssue({ title, state: "closed", state_reason: "completed" })
    items[`issue#${number}`] = { type: "issue", number, title, status: "skipped", expected: { state: "closed", stateReason: "completed" } }
  }
  const seeded = await k.pass.apply({ type: "put", id: "seed-admin", now: k.now(), space: "admin", key: "o1:n1", version: 0, data: { repo: REPO, items } })
  assert.equal(seeded.ok, true)
  k.gh.addIssue({ title: "Last" })
  const last = { ...close, number: 200, comment: "Resolved" }
  const extra = { ...close, number: 201 }
  assert.equal((await admin([close, last, extra])).reason, "too_many_items")
  assert.deepEqual(k.gh.writes, [])
  assert.equal((await admin([close, last])).ok, true)
  assert.equal((await admin([close, last])).counts.skipped, 200)
  assert.equal((await admin([last, extra])).reason, "too_many_items")
  assert.deepEqual(k.gh.writes, ["POST issues/200/comments", "PATCH issues/200"])
})

test("close alone allows an explanation, verifies it first and records reason and link", async (t) => {
  const k = await kitchen(t)
  const old = k.gh.addIssue({ title: "Old" })
  await k.dispatch([adminNode({ allow: ["close"] })])
  const { admin, report } = k.cook()
  const op = { ...close, stateReason: "not_planned", comment: "Retired. token=ghp_1234567890123456" }
  assert.equal((await admin([{ ...op, labels: ["x"] }])).reason, "update_not_allowed")
  assert.equal((await admin([{ type: "issue", number: 1, comment: op.comment }])).reason, "update_not_allowed")
  k.gh.fail = (method, path) => path.endsWith("/issues/comments/1") ? 503 : null
  assert.equal((await admin([op])).ok, false)
  assert.equal(old.state, "open")
  k.gh.fail = () => null
  const results = await Promise.all([admin([op]), admin([op])])
  assert.ok(results.every((r) => r.ok))
  assert.deepEqual(k.gh.writes, ["POST issues/1/comments", "PATCH issues/1"])
  assert.equal(old.state_reason, "not_planned")
  assert.match(k.gh.comments[0].body, /Retired. token=\[REDACTED\]/)
  assert.doesNotMatch(JSON.stringify([k.gh.comments, results, (await k.pass.read()).records]), /ghp_1234567890123456/)
  old.state_reason = "completed"
  assert.equal((await report("done")).github.items[0].reason, "changed_since:stateReason")
  old.state_reason = "not_planned"
  assert.equal((await report("done")).ok, true)
  await k.worker.tick()
  const [task] = (await k.invoke("pass_status", { orderId: "o1" }, HEAD)).tasks
  const stored = (await k.pass.read()).records.find((r) => r.space === "delivery").data.evidence
  for (const evidence of [stored, task.report.github]) {
    assert.equal(evidence.items[0].stateReason, "not_planned")
    assert.equal(evidence.items[0].commentUrl, `https://github.com/${REPO}/issues/1#issuecomment-1`)
  }
})

test("a lost comment reply matches only this operation and author, even across dispatch retries", async (t) => {
  const k = await kitchen(t)
  const old = k.gh.addIssue({ title: "Old" })
  await k.dispatch([adminNode({ allow: ["close"] })])
  const { admin, report } = k.cook()
  const op = { ...close, comment: "Already fixed" }
  k.gh.afterWrite = () => { throw new Error("lost response") }
  assert.equal((await admin([op])).ok, false)
  k.gh.afterWrite = () => {}
  const posted = k.gh.comments.pop()
  k.gh.comments.push({ ...posted, body: op.comment }, { ...posted, user: { login: "another" } })
  assert.equal((await admin([op])).ok, false)
  assert.equal((await admin([{ ...op, comment: "Different" }])).reason, "comment_unconfirmed")
  assert.equal((await admin([close])).ok, false)
  assert.equal(old.state, "open")
  assert.equal((await report("done")).reason, "admin_not_verified:unfinished_items")
  await report("failed")
  await k.worker.tick()
  await k.invoke("pass_recover", { orderId: "o1", nodeId: "n1", action: "retry", reason: "Retry" }, HEAD)
  await k.worker.tick()
  const second = k.cook("dispatch:o1:n1#2")
  k.gh.comments = [posted]
  assert.equal((await second.admin([op])).ok, true)
  assert.deepEqual(k.gh.writes, ["POST issues/1/comments", "PATCH issues/1"])
  assert.equal(old.state_reason, "completed")
  assert.equal((await second.report("done")).ok, true)
})

test("a lost close response reuses the verified comment and cannot hide pending work", async (t) => {
  const k = await kitchen(t)
  k.gh.addIssue({ title: "First" })
  k.gh.addIssue({ title: "Second", state: "closed", state_reason: "completed" })
  await k.dispatch([adminNode({ allow: ["close"] })])
  const { admin, report } = k.cook()
  const op = { ...close, comment: "Done" }
  const other = { ...close, number: 2 }
  k.gh.afterWrite = () => { if (k.gh.writes.length === 2) throw new Error("lost close") }
  assert.equal((await admin([op, other])).counts.pending, 1)
  assert.equal((await admin([op])).counts.skipped, 1)
  assert.equal((await report("done")).reason, "admin_not_verified:unfinished_items")
  assert.equal((await admin([other])).counts.skipped, 2)
  assert.deepEqual(k.gh.writes, ["POST issues/1/comments", "PATCH issues/1"])
  assert.equal((await report("done")).ok, true)
})

test("standalone comments require update except on our own issues; earlier comments still count", async (t) => {
  const k = await kitchen(t)
  k.gh.addIssue({ title: "Old" })
  await k.dispatch([adminNode()])
  const { admin, report } = k.cook()
  const op = { type: "issue", number: 1, comment: "A note" }
  assert.equal((await admin([op])).reason, "update_not_allowed")
  await admin([issue(2)])
  assert.equal((await admin([{ ...op, number: 2 }])).ok, true)
  assert.equal((await report("done")).ok, true)
  await k.worker.tick()
  await k.dispatch([adminNode({ allow: ["update"] }, "n1", "o2")], "o2")
  const second = k.cook("dispatch:o2:n1")
  assert.equal((await second.admin([{ ...close, comment: "No" }])).reason, "close_not_allowed")
  assert.equal((await second.admin([op])).counts.updated, 1)
  await second.admin([{ ...op, comment: "Another" }])
  assert.equal((await second.admin([op])).items[0].commentUrls.length, 2)
  k.gh.comments[1].body = "edited"
  assert.equal((await second.report("done")).github.items[0].reason, "changed_since:comment")
})

test("unchanged issues can finish; a reason-only correction and reopen replace old expectations", async (t) => {
  const k = await kitchen(t)
  const old = k.gh.addIssue({ title: "Old", state: "closed", state_reason: "completed" })
  await k.dispatch([adminNode({ allow: ["close"] })])
  const { admin, report } = k.cook()
  assert.equal((await admin([close])).counts.skipped, 1)
  assert.deepEqual(k.gh.writes, [])
  assert.equal((await report("done")).ok, true)
  await k.worker.tick()
  assert.equal((await k.node()).state, "done")
  await k.dispatch([adminNode({ allow: ["close"] }, "n1", "o2")], "o2")
  const second = k.cook("dispatch:o2:n1")
  await second.admin([{ ...close, stateReason: "not_planned" }])
  assert.equal(old.state_reason, "not_planned")
  await second.admin([{ ...close, state: "open" }])
  old.state_reason = "reopened"
  assert.equal((await second.admin([])).items[0].stateReason, undefined)
  assert.equal((await second.report("done")).ok, true)
})

test("invalid comments and reasons, PRs and transferred issues never trigger writes", async (t) => {
  const k = await kitchen(t)
  k.gh.addIssue({ title: "PR", pull_request: {} })
  k.gh.addIssue({ title: "Moved", html_url: "https://github.com/other/place/issues/2" })
  await k.dispatch([adminNode({ allow: ["close", "update"] })])
  const { admin } = k.cook()
  for (const fields of [{ comment: " " }, { comment: "x".repeat(65536) }, { stateReason: "duplicate" },
    { state: "open", stateReason: "completed" }, { type: "milestone", comment: "X" }, { type: "milestone", stateReason: "completed" }]) {
    assert.equal((await admin([{ ...close, ...fields }])).code, "invalid")
  }
  assert.equal((await admin([issue(3, { comment: "X" })])).code, "invalid")
  const res = await admin([1, 2].map((number) => ({ ...close, number, comment: "X" })))
  assert.deepEqual(res.items.map((i) => i.reason), ["is_a_pull_request", "outside_station_repository"])
  assert.deepEqual(k.gh.writes, [])
})

test("an admin order creates a milestone and seven issues while every worktree slot is taken", async (t) => {
  const k = await kitchen(t, { max: 1 })
  await k.dispatch([buildNode("n1", "busy"), buildNode("n2", "busy")], "busy")
  assert.deepEqual([(await k.node("n1", "busy")).held, (await k.node("n2", "busy")).state], [true, "waiting"])

  const route = { product: "Shop", areas: ["cart"], orderId: "o1", brief: "Create the milestone and seven issues", mode: "admin" }
  const plan = await k.invoke("pass_plan", route, HEAD)
  assert.deepEqual(plan.modes, [{ nodeId: "n1", station: "demo", mode: "admin" }])
  await k.invoke("pass_dispatch", { proposalId: plan.proposalId }, HEAD)
  await k.worker.tick()

  const { prompt, admin, report } = k.cook()
  assert.match(prompt.text, /mode: admin\n/)
  assert.match(prompt.text, /Never start work on the issues you create/)
  assert.match(prompt.text, /Never change existing ones/)
  assert.doesNotMatch(prompt.text, /worktree-manager|Never merge this PR|CI green|Report only/i)

  // Nothing done yet, an invented pull request, and a build checkpoint are all refused.
  assert.equal((await report("done")).reason, "admin_not_verified:nothing_changed")
  assert.equal((await report("pr-open")).reason, "admin_reports_done_or_failed_without_ref")
  assert.equal((await report("done", { forge: "github", repo: REPO, number: 1, base: "main", head: "a".repeat(40) })).reason, "admin_reports_done_or_failed_without_ref")

  const steps = [1, 2, 3, 4, 5, 6, 7].map((n) => issue(n, { milestone: "Autonomy", labels: ["priority:high"], assignees: ["octo"] }))
  const made = await admin([{ type: "milestone", title: "Autonomy", body: "Plan", dueOn: "2027-01-31" }, ...steps])
  assert.equal(made.ok, true, JSON.stringify(made))
  assert.deepEqual(made.counts, { created: 8, updated: 0, skipped: 0, failed: 0, pending: 0, withdrawn: 0 })
  assert.deepEqual([k.gh.milestones.length, k.gh.issues.length], [1, 7])
  assert.ok(k.gh.issues.every((i) => i.milestone.title === "Autonomy" && i.labels[0].name === "priority:high"))

  assert.equal((await report("done")).ok, true)
  await k.worker.tick()
  const node = await k.node()
  assert.deepEqual([node.state, node.held], ["done", false])
  assert.equal((await k.node("n2", "busy")).state, "waiting", "finished admin work frees no worktree slot")
  assert.equal((await k.pass.read()).orders.length, 2, "no work is started on the new issues")
  assert.equal((await k.pass.read()).records.some((r) => r.space === "ticket" && r.data.source.startsWith("admin:")), false)

  // Head Chef reads the checked links.
  const { report: seen } = (await k.invoke("pass_status", { orderId: "o1" }, HEAD)).tasks[0]
  assert.equal(seen.github.repo, REPO)
  assert.equal(seen.github.items.length, 8)
  assert.ok(seen.github.items.every((i) => i.verified && i.url.startsWith(`https://github.com/${REPO}/`)))
})

test("Head Chef's session is notified when an admin order ends", async (t) => {
  const k = await kitchen(t)
  const notices = []
  k.ctx.session.synthetic = async input => notices.push(input)
  const session = await k.ctx.session.create({ title: "head", location: { directory: k.repo } })
  await k.ctx.session.switchAgent({ sessionID: session.id, agent: "head-chef" })
  const head = { agent: "head-chef", sessionID: session.id }
  const plan = await k.invoke("pass_plan", { order: { id: "o1", nodes: [adminNode()] } }, head)
  await k.invoke("pass_dispatch", { proposalId: plan.proposalId }, head)
  await k.worker.tick()
  await k.cook().admin([issue(1)])
  await k.cook().report("done")
  await k.worker.tick()
  const notify = (await k.pass.read()).records.filter((r) => r.space === "notify")
  assert.deepEqual(notify.map((r) => [r.data.status, r.data.mode, r.data.outcome, r.data.orderComplete]), [["delivered", "admin", "done", true]])
  assert.deepEqual(notices.map(n => [n.sessionID, n.resume]), [[session.id, true]])
  assert.match(notices[0].text, /Do not interrupt the user/)
})

test("sending the same operations again never creates anything twice", async (t) => {
  const k = await kitchen(t)
  await k.dispatch([adminNode()])
  const { admin, report } = k.cook()
  // Two calls at the same moment, then once more.
  const [a, b] = await Promise.all([admin([issue(1), issue(2)]), admin([issue(1), issue(2)])])
  assert.deepEqual([a.ok, b.ok, k.gh.issues.length], [true, true, 2])
  k.gh.writes.length = 0
  assert.deepEqual((await admin([issue(1), issue(2)])).counts, { created: 2, updated: 0, skipped: 0, failed: 0, pending: 0, withdrawn: 0 })
  assert.deepEqual(k.gh.writes, [])

  // Someone else's open issue with the same title is linked, not copied or changed.
  k.gh.addIssue({ title: "Step 3" })
  const third = await admin([issue(3)])
  assert.deepEqual([third.counts.skipped, third.items.at(-1).reason, k.gh.writes], [1, "already_exists", []])
  assert.equal((await report("done")).ok, true)
})

test("an issue whose answer was lost is found again instead of created twice", async (t) => {
  const k = await kitchen(t)
  await k.dispatch([adminNode()])
  const { admin } = k.cook()
  k.gh.afterWrite = () => { throw new Error("socket closed") }
  const lost = await admin([issue(1), issue(2)])
  assert.deepEqual([lost.ok, lost.counts.failed, lost.counts.pending, k.gh.issues.length], [false, 1, 1, 1])
  k.gh.afterWrite = () => {}
  const again = await admin([issue(1), issue(2)])
  assert.deepEqual([again.ok, again.counts.created, k.gh.issues.length], [true, 2, 2])
})

test("a partial failure blocks done, stays readable, and a retry of the order finishes only what is missing", async (t) => {
  const k = await kitchen(t)
  await k.dispatch([adminNode()])
  const { admin, report } = k.cook()
  k.gh.fail = (method, _path, body) => (method === "POST" && body.title === "Step 2" ? 422 : null)
  const partial = await admin([issue(1), issue(2), issue(3, { assignees: ["stranger"] }), issue(4, { milestone: "Missing" })])
  assert.equal(partial.ok, false)
  assert.deepEqual(partial.items.map((i) => [i.title, i.status, i.reason]), [
    ["Step 1", "created", null],
    ["Step 2", "failed", "github_422:title_invalid"],
    ["Step 3", "failed", "not_applied:assignees"],
    ["Step 4", "failed", "milestone_not_found"],
  ])
  assert.doesNotMatch(JSON.stringify(partial), /secret text/)
  assert.equal((await report("done")).reason, "admin_not_verified:unfinished_items")
  assert.equal((await report("failed")).ok, true)
  await k.worker.tick()

  // The board says what happened, with links and nothing about code or merging.
  const progress = await railProgress(k)
  const words = JSON.stringify(progress)
  assert.match(words, /Admin order: no code changes/)
  assert.match(words, /1 created, 3 failed/)
  assert.match(words, /Failed: Step 2 \(github_422:title_invalid\)/)
  assert.deepEqual(progress.links.map((l) => l.url), [`https://github.com/${REPO}/issues/1`, `https://github.com/${REPO}/issues/2`])
  assert.doesNotMatch(words, /merge|pull request|Writing the code|review/i)

  const retried = await k.invoke("pass_recover", { orderId: "o1", nodeId: "n1", action: "retry", reason: "Fixed" }, HEAD)
  assert.equal(retried.ok, true, JSON.stringify(retried))
  await k.worker.tick()
  const second = k.cook("dispatch:o1:n1#2")
  assert.match(second.prompt.text, /This is a retry\. Call pass_admin/)
  assert.equal((await second.admin([])).counts.failed, 3)
  k.gh.fail = () => null
  const fixed = await second.admin([issue(2), issue(3, { assignees: ["octo"] }), issue(4)])
  assert.equal(fixed.ok, true, JSON.stringify(fixed))
  assert.equal(k.gh.issues.length, 4)
  assert.equal((await second.report("done")).ok, true)
})

test("a rate limit or lost login stops the list and leaves the rest pending", async (t) => {
  const k = await kitchen(t)
  await k.dispatch([adminNode()])
  let writes = 0
  k.gh.fail = (method) => (method !== "GET" && ++writes > 1 ? 403 : null)
  const res = await k.cook().admin([issue(1), issue(2), issue(3)])
  assert.deepEqual([res.counts.created, res.counts.failed, res.counts.pending, writes], [1, 1, 1, 2])
})

test("done is checked against GitHub itself, not against the receipts or the cook's word", async (t) => {
  const k = await kitchen(t)
  await k.dispatch([adminNode()])
  const { admin, report } = k.cook()
  await admin([issue(1, { labels: ["bug"] }), issue(2)])
  k.gh.issues[0].labels = []
  k.gh.issues.pop()
  const refused = await report("done")
  assert.equal(refused.reason, "admin_not_verified:items_not_verified")
  assert.deepEqual(refused.github.items.map((i) => [i.verified, i.reason]), [[false, "changed_since:labels"], [false, "github_404:title_invalid"]])
  assert.equal((await k.node()).state, "reserved")
})

test("existing issues change only with the permission the user approved", async (t) => {
  const k = await kitchen(t)
  const old = k.gh.addIssue({ title: "Old" })
  const pull = k.gh.addIssue({ title: "A pull request", pull_request: {} })
  const moved = k.gh.addIssue({ title: "Moved", html_url: "https://github.com/other/place/issues/3" })
  await k.dispatch([adminNode()])
  const plain = k.cook()
  assert.equal((await plain.admin([issue(1), { type: "issue", number: old.number, labels: ["x"] }])).reason, "update_not_allowed")
  assert.equal((await plain.admin([{ type: "issue", number: old.number, state: "closed" }])).reason, "close_not_allowed")
  assert.deepEqual(k.gh.writes, [], "a refused list changes nothing at all")
  await plain.admin([issue(1)])
  const mine = k.gh.issues.at(-1).number
  assert.equal((await plain.admin([{ type: "issue", number: mine, title: "Renamed" }])).ok, true)
  assert.equal((await plain.admin([{ type: "issue", number: mine, state: "closed" }])).reason, "close_not_allowed")
  assert.equal((await plain.report("done")).ok, true)
  await k.worker.tick()

  const plan = await k.dispatch([adminNode({ allow: ["update", "close"] }, "n1", "o2")], "o2")
  assert.deepEqual(plan.modes[0].allow, ["update", "close"])
  const proposal = (await k.pass.read()).records.find((r) => r.key === plan.proposalId).data
  assert.match(JSON.stringify(proposal), /may update and close existing issues/)
  const trusted = k.cook("dispatch:o2:n1")
  const done = await trusted.admin([{ type: "issue", number: old.number, state: "closed", labels: ["stale"], blockedBy: [mine] }])
  assert.deepEqual([done.ok, done.counts.updated, old.state, k.gh.blocked.get(old.number).length], [true, 1, "closed", 1])
  assert.equal((await trusted.admin([{ type: "issue", number: old.number, blockedBy: [] }])).ok, true)
  assert.deepEqual(k.gh.blocked.get(old.number), [])

  // Pull requests and issues that moved away are out of reach even with every permission.
  const before = k.gh.writes.length
  const outside = await trusted.admin([{ type: "issue", number: pull.number, state: "closed" }, { type: "issue", number: moved.number, state: "closed" }])
  assert.deepEqual(outside.items.slice(-2).map((i) => i.reason), ["is_a_pull_request", "outside_station_repository"])
  assert.equal(k.gh.writes.length, before)
})

test("only the bound chef de partie of a running admin order can use pass_admin", async (t) => {
  const k = await kitchen(t, { max: 2 })
  await k.dispatch([adminNode(), buildNode("n2")])
  const { admin, who } = k.cook()
  await assert.rejects(admin([issue(1)], HEAD), /head-chef cannot execute tool pass_admin/)
  assert.equal((await admin([issue(1)], { ...who, sessionID: "other" })).reason, "unbound_or_foreign_station_session")
  assert.equal((await k.cook("dispatch:o1:n2").admin([issue(1)])).reason, "not_an_admin_order")
  assert.equal((await admin([{ type: "issue", title: "X", repo: "other/repo" }])).reason, "unknown_field")
  assert.equal((await admin([{ type: "issue", title: "X", state: "closed" }])).reason, "state_needs_number")
  assert.equal((await admin([issue(1), issue(1)])).reason, "duplicate_operation")
  assert.deepEqual(k.gh.writes, [])
})

test("cancelling an order stops the operations that have not run yet", async (t) => {
  const k = await kitchen(t)
  await k.dispatch([adminNode()])
  const { admin } = k.cook()
  k.gh.afterWrite = () => { k.state.policy.activeLocalStationIds.delete("demo") } // any lost right to work
  const res = await admin([issue(1), issue(2)])
  assert.deepEqual([res.ok, res.reason, k.gh.issues.length], [false, "order_stopped", 1])
})

test("admin orders wait for each other, and their dependants start when they are done", async (t) => {
  const k = await kitchen(t, { max: 1 })
  await k.dispatch([adminNode(), buildNode("n2", "o1", ["n1"]), { id: "n3", station: "demo", source: "direct:o1:n3", after: ["n2"], brief: "Report" }])
  await k.dispatch([adminNode({}, "n1", "o2")], "o2")
  assert.deepEqual([(await k.node("n2")).state, (await k.node("n1", "o2")).state], ["waiting", "waiting"])
  await k.cook().admin([issue(1)])
  await k.cook().report("done")
  await k.worker.tick()
  assert.deepEqual([(await k.node("n2")).state, (await k.node("n1", "o2")).state], ["reserved", "reserved"])
})

test("admin nodes are Home-only, GitHub-only, and carry only known permissions", () => {
  const check = ({ source = "admin:o1:n1", profile = "home", forge = "github", allow } = {}) => validateOrderAgainstPolicy(
    { id: "o1", nodes: [{ id: "n1", station: "demo", source, after: [], brief: "Tidy", ...(allow ? { allow } : {}) }] },
    { profile, stationsById: new Map([["demo", { forgeRepo: REPO }]]), manifestsById: new Map([["demo", { forge: { type: forge } }]]) })
  assert.equal(check().ok, true)
  assert.equal(check({ profile: "work" }).reason, "admin_orders_home_only")
  assert.equal(check({ forge: "gitlab" }).reason, "admin_needs_github_station")
  assert.equal(check({ source: "admin:other:n1" }).reason, "admin_source_mismatch")
  assert.equal(check({ allow: ["delete"] }).reason, "invalid_allow")
  assert.equal(check({ source: "build:o1:n1", allow: ["close"] }).reason, "allow_is_for_admin_only")
})

async function railProgress(k) {
  const snap = await k.pass.read()
  const evidence = await collectRailEvidence({ ctx: k.ctx, snap, policy: k.state.policy, kitchenHome: k.sb.kitchenHome, processStartedAt: 0 })
  const raw = await projectRail({ pass: { read: async () => snap }, evidence, now: k.now(), stations: [{ id: "demo", capacity: 1 }] })
  const clean = sanitizeSnapshotOutput(raw)
  assert.equal(clean.ok, true, clean.reason)
  k.snapshot = clean.value
  return clean.value.cards.find((c) => c.id === "o1").nodes[0].progress
}

test("The Rail shows admin work as admin work and does not count it against worktrees", async (t) => {
  const k = await kitchen(t, { max: 1, landing: "merge" })
  await k.dispatch([adminNode()])
  const running = await railProgress(k)
  assert.deepEqual(running.steps.map((s) => s.text), ["Picked up by a cook", "Updating GitHub", "Checked on GitHub"])
  assert.match(k.snapshot.cards[0].nodes[0].nodeStage, /^admin/)
  assert.deepEqual([k.snapshot.stations[0].activeCount, k.snapshot.stations[0].active.length, k.snapshot.stations[0].status], [0, 1, "cooking"])
  await k.cook().admin([issue(1)])
  await k.cook().report("done")
  await k.worker.tick()
  const done = await railProgress(k)
  assert.ok(done.steps.every((s) => s.status === "completed"))
  assert.deepEqual([k.snapshot.cards[0].stage, k.snapshot.cards[0].column], ["admin done", "served"])
  assert.equal(done.links[0].label, "Issue #1 Step 1")
})

test("an issue that somebody else filed with the same title is never taken over", async (t) => {
  const k = await kitchen(t)
  await k.dispatch([adminNode()])
  await k.dispatch([adminNode({}, "n1", "o2")], "o2")
  const theirs = { title: "Step 1", body: "the user's own text", user: { login: "chef-bot" }, created_at: new Date(k.now() + 1000).toISOString() }
  k.gh.addIssue({ ...theirs })
  const c = k.cook()
  assert.equal((await c.admin([issue(1)])).items[0].reason, "already_exists")

  // The answer of our own create is lost, and somebody files the same title before we try again.
  k.gh.fail = (method) => (method === "POST" ? 502 : null)
  assert.equal((await c.admin([issue(2)])).counts.failed, 1)
  k.gh.fail = () => null
  k.gh.addIssue({ ...theirs, title: "Step 2" })
  assert.equal((await c.admin([issue(2)])).items.at(-1).reason, "already_exists")
  assert.deepEqual([k.gh.issues.map((i) => i.body), k.gh.writes], [["the user's own text", "the user's own text"], []])

  // Another order's issue is not this order's either.
  assert.equal((await c.admin([issue(3)])).ok, true)
  await c.report("done")
  await k.worker.tick()
  await k.worker.tick()
  const other = await k.cook("dispatch:o2:n1").admin([issue(3, { body: "other text" })])
  assert.deepEqual([other.items[0].reason, k.gh.issues.at(-1).body], ["already_exists", "Do it"])
})

test("a milestone whose answer was lost still belongs to the order", async (t) => {
  const k = await kitchen(t)
  await k.dispatch([adminNode()])
  const { admin } = k.cook()
  const plan = { type: "milestone", title: "M", body: "Plan" }
  k.gh.afterWrite = () => { throw new Error("socket closed") }
  await admin([plan])
  k.gh.afterWrite = () => {}
  assert.equal((await admin([plan])).counts.created, 1)
  assert.equal((await admin([{ type: "milestone", number: 1, dueOn: "2027-01-01" }])).ok, true)
  assert.equal(k.gh.milestones.length, 1)
})

test("a mistaken receipt can be withdrawn, but not a change that exists", async (t) => {
  const k = await kitchen(t)
  const old = k.gh.addIssue({ title: "Old" })
  await k.dispatch([adminNode({ allow: ["update"] })])
  const { admin, report } = k.cook()
  k.gh.fail = (method, _path, body) => (method === "POST" && body.title === "Bad" ? 422 : null)
  assert.equal((await admin([{ type: "issue", number: 999, labels: ["x"] }, { type: "issue", title: "Bad" }])).counts.failed, 2)
  await admin([{ type: "issue", number: old.number, labels: ["x"] }, issue(1)])
  assert.equal((await report("done")).reason, "admin_not_verified:unfinished_items")

  const refused = await admin([{ type: "issue", number: old.number, withdraw: true }])
  assert.deepEqual([refused.ok, refused.reason, refused.item.number], [false, "still_on_github", old.number])
  assert.equal((await admin([{ type: "issue", number: 12345, withdraw: true }])).reason, "no_receipt")
  assert.equal((await admin([{ type: "issue", number: 999, title: "x", withdraw: true }])).reason, "withdraw_takes_only_a_number_or_title")

  const cleared = await admin([{ type: "issue", number: 999, withdraw: true }, { type: "issue", title: "Bad", withdraw: true }])
  assert.deepEqual([cleared.ok, cleared.counts.withdrawn], [true, 2])
  // An issue of this order that a person deleted can be let go too.
  k.gh.issues.pop()
  assert.equal((await report("done")).reason, "admin_not_verified:items_not_verified")
  assert.equal((await admin([{ type: "issue", number: 2, withdraw: true }])).ok, true)
  assert.equal((await report("done")).ok, true)
})

test("withdrawing everything is not a delivery, and a withdrawn title can be created again", async (t) => {
  const k = await kitchen(t)
  await k.dispatch([adminNode()])
  const { admin, report } = k.cook()
  k.gh.fail = (method) => (method === "POST" ? 422 : null)
  await admin([issue(1)])
  await admin([{ type: "issue", title: "Step 1", withdraw: true }])
  assert.equal((await report("done")).reason, "admin_not_verified:nothing_changed")
  k.gh.fail = () => null
  assert.equal((await admin([issue(1)])).counts.created, 1)
  assert.equal((await report("done")).ok, true)
})

test("a later call cannot make an unfinished or undone change look finished", async (t) => {
  const k = await kitchen(t)
  const old = k.gh.addIssue({ title: "Old" })
  await k.dispatch([adminNode({ allow: ["update"] })])
  const { admin, report } = k.cook()
  assert.match((await admin([{ type: "issue", number: old.number, assignees: ["stranger"] }])).items[0].reason, /^not_applied:assignees/)
  await admin([{ type: "issue", title: "Old" }])
  await admin([{ type: "issue", number: old.number, labels: ["x"] }])
  assert.equal((await report("done")).reason, "admin_not_verified:items_not_verified")
  await admin([{ type: "issue", number: old.number, assignees: [] }])

  await admin([issue(1, { labels: ["bug"] })])
  await admin([issue(1)])
  const mine = k.gh.issues.at(-1)
  mine.labels = []
  assert.equal((await report("done")).github.items.at(-1).reason, "changed_since:labels")
  mine.labels = [{ name: "bug" }]
  mine.body = "somebody rewrote it"
  assert.equal((await report("done")).github.items.at(-1).reason, "changed_since:body")
  mine.body = "Do it"
  assert.equal((await report("done")).ok, true)
})

test("a renamed issue is not created again under its first title", async (t) => {
  const k = await kitchen(t)
  await k.dispatch([adminNode()])
  const { admin } = k.cook()
  await admin([issue(1)])
  await admin([{ type: "issue", number: 1, title: "Renamed" }])
  await admin([issue(1)])
  assert.deepEqual(k.gh.issues.map((i) => i.title), ["Step 1"])
})

test("receipts of a cancelled order stay readable, and do not follow the station to another repository", async (t) => {
  const k = await kitchen(t)
  await k.dispatch([adminNode()])
  const { admin, report } = k.cook()
  await admin([issue(1)])
  k.state.policy.stationsById.get("demo").forgeRepo = "example/other"
  assert.equal((await admin([{ type: "issue", number: 1, title: "x" }])).reason, "station_repository_changed")
  assert.equal((await report("done")).reason, "admin_not_verified:station_repository_changed")
  k.state.policy.stationsById.get("demo").forgeRepo = REPO
  await k.invoke("pass_recover", { orderId: "o1", nodeId: "n1", action: "cancel", reason: "stop" }, HEAD)
  const [task] = (await k.invoke("pass_status", { orderId: "o1" }, HEAD)).tasks
  assert.equal(task.github.items[0].url, `https://github.com/${REPO}/issues/1`)
})

test("an empty field is left out of a create, and still clears the field on a change", async (t) => {
  const k = await kitchen(t)
  await k.dispatch([adminNode()])
  const { admin, report } = k.cook()
  const made = await admin([{ type: "milestone", title: "M", dueOn: null }, issue(1, { milestone: null })])
  assert.deepEqual([made.ok, made.counts.created], [true, 2])
  await admin([{ type: "milestone", number: 1, dueOn: "2027-01-31" }])
  assert.equal((await admin([{ type: "milestone", number: 1, dueOn: null }])).ok, true)
  assert.equal(k.gh.milestones[0].due_on, null)
  assert.equal((await report("done")).ok, true)
})

test("cross-repo blockedBy supports registered sibling stations, normalizes own repo, and preserves unallowlisted blockers", async (t) => {
  const k = await kitchen(t, { extraStations: [{ id: "sibling", forgeRepo: "Sibling/Api" }] })
  const target = k.gh.addIssue({ title: "Target" })
  const sameBlocker = k.gh.addIssue({ title: "Same blocker" })
  const siblingIssue = k.gh.addExternalIssue("Sibling/Api", { number: 42, title: "Sibling blocker" })
  const siblingPr = k.gh.addExternalIssue("Sibling/Api", { number: 99, title: "Sibling PR", pull_request: {} })
  const unallowlisted = k.gh.addExternalIssue("Stranger/Other", { number: 7, title: "External blocker" })
  // Pre-existing unallowlisted external blocker on GitHub must never be deleted.
  k.gh.blocked.set(target.number, [unallowlisted.id])

  await k.dispatch([adminNode({ allow: ["update"] })])
  const { admin } = k.cook()

  // 1. Unregistered repo is rejected before any GitHub write.
  const writesBefore = k.gh.writes.length
  const unreg = await admin([{ type: "issue", number: target.number, blockedBy: ["Stranger/Other#7"] }])
  assert.equal(unreg.ok, false)
  assert.equal(unreg.reason, "unregistered_blocker_repo")
  assert.equal(k.gh.writes.length, writesBefore)

  // 2. Cross-repo PR is rejected with is_a_pull_request.
  const prRes = await admin([{ type: "issue", number: target.number, blockedBy: ["Sibling/Api#99"] }])
  assert.equal(prRes.ok, false)
  assert.equal(prRes.items[0].reason, "is_a_pull_request")
  assert.equal(prRes.items[0].status, "failed")

  // 3. Same-repo "Example/Demo#<N>" normalizes to integer, and sibling "Sibling/Api#42" normalizes to lowercase "sibling/api#42".
  const setRes = await admin([{
    type: "issue",
    number: target.number,
    blockedBy: [`Example/Demo#${sameBlocker.number}`, "Sibling/Api#42"],
  }])
  assert.equal(setRes.ok, true, JSON.stringify(setRes))
  assert.deepEqual(k.gh.blocked.get(target.number), [unallowlisted.id, sameBlocker.id, siblingIssue.id])

  // Verify on done via collectAdminEvidence with policy.
  const snap = await k.pass.read()
  const order = snap.orders.find((o) => o.id === "o1")
  const node = order.nodes.find((n) => n.id === "n1")
  const stationReg = k.state.policy.stationsById.get("demo")
  const verified = await collectAdminEvidence({
    snap, order, node, stationReg, policy: k.state.policy, run: k.gh.run, now: k.now, verify: true,
  })
  assert.equal(verified.ok, true, JSON.stringify(verified))
  assert.equal(verified.evidence.items[0].verified, true)

  // 4. Updating blockedBy to [] removes both same-repo and sibling blockers, but preserves unallowlisted external blocker.
  const cleared = await admin([{ type: "issue", number: target.number, blockedBy: [] }])
  assert.equal(cleared.ok, true, JSON.stringify(cleared))
  assert.deepEqual(k.gh.blocked.get(target.number), [unallowlisted.id])

  // 5. Same-repo integer blockedBy still works identically.
  const intOnly = await admin([{ type: "issue", number: target.number, blockedBy: [sameBlocker.number] }])
  assert.equal(intOnly.ok, true, JSON.stringify(intOnly))
  assert.deepEqual(k.gh.blocked.get(target.number), [unallowlisted.id, sameBlocker.id])
})
