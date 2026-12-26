import assert from "node:assert/strict"
import { generateKeyPairSync, sign } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import test from "node:test"
import { setImmediate } from "node:timers/promises"
import * as entry from "opencode-escoffier"
import { consentMessage, createEscoffierPlugin, createSignedConsentVerifier } from "opencode-escoffier/host"
import { openPass } from "../../src/pass/index.js"
import { runWeeklyRetro } from "../../src/host/weekly-retro.js"
import {
  createDemoManifest, createFakeCtx, makeTempSandbox, writePrivatePolicy, writeStationManifest,
} from "../host/helpers.mjs"

const target = { product: "Demo", area: "Core", station: "core", forge: "github", repo: "org/core", base: "main" }
const policies = [{
  id: "api", product: "Demo", upstreamArea: "Core", upstreamStation: "core",
  downstreamArea: "Web", downstreamStation: "web", matchPaths: ["api/**"],
}]

const retro = { id: "weekly-retro", kind: "deterministic", cron: "0 15 * * 5",
  zone: "America/Toronto", paused: true, catchupMs: 3600000 }

async function fixture(t, profile, ids, { formBehavior = "reject", jira = false, weekly = false } = {}) {
  const sb = makeTempSandbox()
  const root = fs.realpathSync(sb.base)
  const previous = { home: process.env.OPENCODE_KITCHEN_HOME, profile: process.env.ESCOFFIER_PROFILE }
  process.env.OPENCODE_KITCHEN_HOME = sb.kitchenHome
  process.env.ESCOFFIER_PROFILE = profile
  const work = profile === "work"
  const primary = weekly ? "kitchen" : "core"
  const stations = [primary, "web"].map(id => {
    const manifest = `.opencode/stations/${id}.json`
    writeStationManifest(root, manifest, createDemoManifest(id, root,
      work ? { profile, intake: { provider: "jira-mcp", mcpServer: "jira", jql: "project = DEMO" } } : {}))
    const forgeRepo = id === "kitchen" ? "patrick-leb/kitchen" : `org/${id}`
    return { id, manifest, forgeRepo, jiraSite: work ? "jira.example.com" : null, legacy: {} }
  })
  const { dir } = writePrivatePolicy(sb.kitchenHome, profile, {
    version: 1, profile, headRoot: root, mode: "auto", memory: false, locations: [{ root, stations }],
    jobs: ids.map(id => ({
      root, stations: [primary],
      job: weekly ? retro : { id, kind: jira ? "agent" : "deterministic", cron: "0 0 * * *", zone: "UTC", paused: false, catchupMs: 60000 },
    })),
    catalog: [weekly ? "Kitchen" : "Core", "Web"].map(area => ({ product: "Demo", area, station: area.toLowerCase(), requires: [] })),
    jiraReadTools: jira ? ["jira_search_issues"] : [],
    slack: work ? { enabled: true, team: "T123", channels: ["C123", "C456"] }
      : { enabled: false, team: null, channels: [] },
  })
  const file = path.join(dir, "pass.sqlite")
  const pass = await openPass({ file, profile })
  const ctx = createFakeCtx({
    directory: root, options: { profile, stations: [stations[0].manifest] }, formBehavior,
  })
  const { id: headSessionID } = await ctx.session.create({})
  await ctx.session.switchAgent({ sessionID: headSessionID, agent: "head-chef" })
  const cleanups = []
  t.after(async () => {
    for (const cleanup of cleanups) await cleanup()
    await pass.close()
    if (previous.home === undefined) delete process.env.OPENCODE_KITCHEN_HOME
    else process.env.OPENCODE_KITCHEN_HOME = previous.home
    if (previous.profile === undefined) delete process.env.ESCOFFIER_PROFILE
    else process.env.ESCOFFIER_PROFILE = previous.profile
    sb.cleanup()
  })
  async function setup(ports) {
    const plugin = ports ? createEscoffierPlugin({ profile, headSessionID, ...ports }) : entry.default
    const cleanup = await plugin.setup(ctx)
    cleanups.push(cleanup)
    return cleanup
  }
  async function run(...names) {
    for (const target of names) {
      const taskId = `manual:${target}`
      assert.ok((await pass.apply({
        type: "enqueue", id: taskId, now: 1, taskId, kind: "job", target, due: 1, payload: {},
      })).ok)
    }
    ctx.__test.emitEvent({ type: "config.updated" })
    await setImmediate()
    return pass.read()
  }
  return { ctx, pass, setup, run, headSessionID, root }
}

function retroData(t, root) {
  const previous = process.env.XDG_DATA_HOME
  process.env.XDG_DATA_HOME = root
  t.after(() => {
    if (previous === undefined) delete process.env.XDG_DATA_HOME
    else process.env.XDG_DATA_HOME = previous
  })
  fs.mkdirSync(path.join(root, "opencode"))
  new DatabaseSync(path.join(root, "opencode/opencode.db")).close()
  return {
    authorized: true, complete: true,
    coverage: { openIssues: true, recentIssuesIncludingClosed: true, openPRs: true,
      recentPRsIncludingClosed: true, cookReviewer: true, kitchenMemory: true, passKnowledge: true },
    items: [1, 1, 2, 3].map(number => ({
      repo: "patrick-leb/escoffier", kind: "pr", state: "closed", number, matches: [],
      cookReviewer: ["missing-regression-test", ...(number < 3 ? ["private-log-output"] : [])],
      body: "private text",
    })),
    knowledge: ["aaaaaaaaaaaaaaaa", "aaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbb", "cccccccccccccccc"].map(
      fingerprint => ({ source: "pass_knowledge", reason: "contradicted", fingerprint })),
  }
}

test("paused kitchen declaration resumes into a passive, bounded weekly report only", async t => {
  const { ctx, setup, run, root, headSessionID } = await fixture(t, "home", [retro.id], { weekly: true })
  const evidence = retroData(t, root)
  let reads = 0
  await setup({ jobs: { [retro.id]: { handler: retro.id, readEvidence({ repos, since, until }) {
    reads++
    assert.deepEqual(repos, ["patrick-leb/kitchen", "patrick-leb/escoffier"])
    assert.equal(until - since, 35 * 86400000)
    return evidence
  } } } })
  assert.equal((await run(retro.id)).tasks[0].state, "pending")
  assert.equal(reads, 0)
  assert.equal((await ctx.__test.invokeTool("pass_schedule", { jobId: retro.id, action: "resume" },
    { agent: "head-chef", sessionID: headSessionID })).ok, true)
  const snap = await run()
  assert.equal(reads, 1)
  const { briefing, recommendations } = snap.tasks[0].result
  assert.match(briefing, /7d vs preceding 28d/)
  assert.equal(recommendations.length, 3)
  assert.match(recommendations[0], /regression test.*pull\/1 .*pull\/2 .*pull\/3/)
  assert.match(recommendations[1], /contradicted/)
  assert.match(recommendations[2], /bbbbbbbbbbbbbbbb/)
  assert.doesNotMatch(JSON.stringify(snap), /private text|private-log-output|cccccccccccccccc/)
  assert.deepEqual(ctx.__test.prompts, [])
  assert.deepEqual(snap.orders, [])
  assert.ok(!snap.records.some(r => ["candidate", "knowledge", "delivery"].includes(r.space)))
})

test("documented weekly retro queries separate the last report from newer attempts", t => {
  const docs = fs.readFileSync(new URL("../../docs/providers.md", import.meta.url), "utf8")
  const sql = docs.split("## Weekly retro (report only)")[1].split("```sql")[1].split("```")[0]
  const db = new DatabaseSync(":memory:")
  t.after(() => db.close())
  db.exec("CREATE TABLE tasks (id TEXT PRIMARY KEY, body TEXT NOT NULL)")
  const [report, attempt] = sql.trim().split(";").slice(0, 2).map(query => db.prepare(query))
  function add(due, state, result, target = retro.id) {
    db.prepare("INSERT INTO tasks VALUES (?,?)").run(String(due), JSON.stringify({ kind: "job", target, due, state, result }))
  }
  add(1, "done", { briefing: "older" })
  add(2, "done", { briefing: "latest" })
  add(3, "done", {})
  add(4, "failed", { reason: "job_failed" })
  assert.equal(JSON.parse(report.get().report).briefing, "latest")
  assert.equal(attempt.get().reason, "job_failed")
  add(5, "pending")
  add(6, "done", { briefing: "unrelated" }, "other")
  assert.equal(report.get().due, 2)
  assert.equal(attempt.get().state, "pending")
})

test("weekly retro cannot fall back to prompting or read without authorization", async t => {
  const { ctx, setup, run, headSessionID } = await fixture(t, "home", [retro.id], { weekly: true })
  const denied = { jobs: { [retro.id]: { handler: retro.id, readEvidence: () => ({
    authorized: false, private: "private text",
  }) } } }
  const dispose = await setup(denied)
  assert.equal((await ctx.__test.invokeTool("pass_schedule", { jobId: retro.id, action: "resume" },
    { agent: "head-chef", sessionID: headSessionID })).ok, true)
  await dispose()
  for (const handler of ["briefing", retro.id]) {
    const cleanup = await setup({ jobs: { [retro.id]: { handler } } })
    assert.equal((await run(retro.id)).tasks[0].state, "pending")
    await cleanup()
  }
  await setup(denied)
  const snap = await run()
  assert.equal(snap.tasks[0].state, "failed")
  assert.equal(snap.records.find(r => r.space === "schedule").data.paused, true)
  assert.doesNotMatch(JSON.stringify(snap), /private text/)
  assert.deepEqual(ctx.__test.prompts, [])
})

test("weekly retro checks closed duplicates, uses real scorecard windows and sanitizes failures", async t => {
  const { root } = await fixture(t, "home", [retro.id], { weekly: true })
  const evidence = retroData(t, root)
  const at = Date.now()
  const args = { policy: { profile: "home" }, now: () => at, job: retro, stations: [{
    reg: { id: "kitchen", forgeRepo: "patrick-leb/kitchen" }, manifest: { forge: { type: "github" } },
  }] }
  const db = new DatabaseSync(path.join(process.env.OPENCODE_KITCHEN_HOME, "escoffier/home/pass.sqlite"))
  for (const days of [1, 10, 36]) {
    const updatedAt = at - days * 86400000
    db.prepare("INSERT INTO orders VALUES (?,?)").run(`private-${days}`, JSON.stringify({
      createdAt: updatedAt - days * 1000, updatedAt, nodes: [{ attempt: 3 }],
    }))
  }
  db.close()
  evidence.items.pop()
  evidence.knowledge = []
  const report = () => runWeeklyRetro(args, () => evidence)
  const result = await report()
  assert.match(result.briefing, /durationMs 1000 vs 10000/)
  assert.equal(result.recommendations.length, 1)
  assert.match(result.recommendations[0], /Issue draft:.*separate consented admin/)
  evidence.items.push({ repo: "patrick-leb/kitchen", number: 7, kind: "issue", state: "closed", matches: ["reviewChurn"] })
  assert.match((await report()).recommendations[0], /Already tracked.*issues\/7/)
  evidence.coverage.openPRs = false
  await assert.rejects(report, /Weekly retro unavailable/)
  evidence.coverage.openPRs = true
  await assert.rejects(() => runWeeklyRetro(args, () => { throw Object.assign(Error("private text"), { status: 403 }) }),
    { message: "Weekly retro unavailable", authFailure: true })
  fs.unlinkSync(path.join(root, "opencode/opencode.db"))
  const degraded = await report()
  assert.deepEqual(degraded.recommendations, [])
  assert.match(degraded.warnings.join(), /opencode: missing; comparison incomplete/)
  assert.ok(!JSON.stringify(degraded).includes(root))
})

test("Work opt-in verifyConsent requires a pinned signature on this form and proposal; without verifyConsent, Work proceeds permissively", async t => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519")
  let mode = "missing"
  const { ctx, pass, setup, headSessionID, root } = await fixture(t, "work", ["daily"], {
    async formBehavior(form) {
      const { proposalId, digest } = form.metadata
      const { proposal } = (await pass.read()).records.find(r => r.key === proposalId).data
      if (mode !== "missing") {
        const bytes = consentMessage({ proposal, sessionID: form.sessionID,
          formID: mode === "foreign" ? "different-form" : form.id })
        fs.writeFileSync(path.join(directory, `${digest}.sig`), sign(null, bytes, privateKey), { mode: 0o600 })
      }
      form.state = { status: "answered", answer: { approve: true, digest } }
    },
  })
  const directory = path.join(root, "approvals")
  fs.mkdirSync(directory, { mode: 0o700 })
  const verifyConsent = createSignedConsentVerifier({
    publicKey: publicKey.export({ type: "spki", format: "pem" }), directory,
  })
  const schedule = (action = "pause") => ctx.__test.invokeTool("pass_schedule", { jobId: "daily", action },
    { agent: "head-chef", sessionID: headSessionID })
  ctx.options.verifyConsent = async () => true
  const untrusted = await setup()
  await assert.rejects(() => schedule("pause"), /workflow disabled/)
  await untrusted()
  delete ctx.options.verifyConsent
  const strictDispose = await setup({ verifyConsent })
  assert.equal((await schedule("pause")).reason, "unverified_consent_provenance")
  mode = "foreign"
  assert.equal((await schedule("pause")).reason, "unverified_consent_provenance")
  assert.equal((await pass.read()).records.some(r => r.space === "schedule"), false)
  mode = "signed"
  assert.equal((await schedule("pause")).ok, true)
  assert.equal((await pass.read()).records.find(r => r.space === "schedule").data.paused, true)
  await strictDispose()
  const permissiveDispose = await setup()
  assert.equal((await schedule("resume")).ok, true)
  assert.equal((await pass.read()).records.find(r => r.space === "schedule").data.paused, false)
  await permissiveDispose()
})

test("Work grants no MCP actions until the operator verifies the exact registered scope", async t => {
  const { ctx, setup } = await fixture(t, "work", ["intake"], { jira: true })
  for (const verifyJiraScope of [undefined, async () => ({ verified: true }), async () => { throw Error() }]) {
    const dispose = await setup({ verifyJiraScope })
    assert.equal(await ctx.agent.get({ agentID: "aboyeur-jira" }), undefined)
    assert.deepEqual(ctx.__test.runContextHooks("aboyeur-jira", { jira_search_issues: {}, pass_intake_report: {} }), {})
    await dispose()
  }
  await setup({ verifyJiraScope: async scope =>
    scope.profile === "work" && scope.tools.join() === "jira_search_issues" &&
    scope.mcpServer === "jira" && scope.station.jiraSite === "jira.example.com" &&
    scope.station.id === "core" && scope.jql === "project = DEMO" })
  const agent = await ctx.agent.get({ agentID: "aboyeur-jira" })
  assert.ok(agent.permissions.some(r => r.action === "jira_search_issues" && r.effect === "allow"))
})

test("factory runs scoped Home reads and briefing through the real worker, without consent or dispatch", async t => {
  assert.deepEqual(Object.keys(entry), ["default"])
  assert.throws(() => createEscoffierPlugin({ jobs: {} }), /pin a profile/)
  const { ctx, pass, setup, run, headSessionID } = await fixture(t, "home", ["issues", "poll", "impact", "daily"])
  const ref = { forge: "github", repo: "org/core", base: "main", number: 4, head: "abcdef1" }
  assert.ok((await pass.apply({
    type: "put", id: "report", space: "delivery", key: "dispatch:ord:n", version: 0, now: 1,
    data: { stationId: "core", outcome: "pr-open", ref, summary: "private text" },
  })).ok)
  const calls = []
  await setup({ jobs: {
    issues: { handler: "github", gh(argv) {
      calls.push(argv)
      return { incomplete_results: false, total_count: 1, items: [{
        repository_url: "https://api.github.com/repos/org/core", number: 7, state: "open",
        assignee: null, assignees: [], labels: [{ name: "chef-ready" }], updated_at: "v1", title: "private text",
      }] }
    } },
    poll: { handler: "forge", forgeRead(input) {
      calls.push(input)
      return { ...input, state: "open", mergeSha: null, files: ["api/orders"], ci: "passed",
        approvals: 1, unresolved: 0, mergeable: true, complete: true }
    } },
    impact: { handler: "drift", targets: [target], policies, readMergedChanges(input, watermark) {
      calls.push({ input, watermark })
      return { ...input, headSha: "abcdef2", watermarkAncestry: "none", complete: true,
        changes: [{ mergeSha: "abcdef2", number: 4, files: ["api/orders"], source: "pr", complete: true }] }
    } },
    daily: { handler: "briefing" },
  } })
  const snap = await run("issues", "poll", "impact", "daily")
  assert.deepEqual(snap.tasks.map(task => task.state), Array(4).fill("done"))
  assert.ok(calls[0].includes("GET") && calls[0].some(arg => arg.startsWith("q=repo:org/core ")))
  assert.deepEqual(calls.slice(1), [ref, { input: target, watermark: null }])
  const candidates = snap.records.filter(r => r.space === "candidate")
  assert.equal(candidates.length, 2)
  assert.equal(candidates[0].key, "github:org/core#7")
  assert.equal(candidates[0].data.action, "propose")
  assert.equal(candidates[1].data.proposal.autoApproved, false)
  assert.equal(candidates[1].data.stationId, "web")
  assert.ok(snap.records.some(r => r.space === "drift" && r.data.obligations.length === 1))
  assert.equal(ctx.__test.prompts.length, 1)
  assert.equal(ctx.__test.prompts[0].sessionID, headSessionID)
  assert.match(ctx.__test.prompts[0].text, /Demo \/ core/)
  assert.doesNotMatch(JSON.stringify([ctx.__test.prompts, candidates]), /private text/)
  assert.deepEqual(snap.orders, [])
  assert.equal(ctx.__test.forms.size, 0)
})

test("default, narrowed options, untrusted config and profile mismatch cannot activate providers", async t => {
  const { ctx, setup, run } = await fixture(t, "home", ["issues"])
  let calls = 0
  const jobs = { issues: { handler: "github", gh() { calls++ } } }
  const dispose = await setup()
  assert.equal((await run("issues")).tasks[0].state, "pending")
  await dispose()
  for (const [options, profile] of [
    [{ stations: [] }, "home"], [{ jobs: [] }, "home"], [{ providers: { jobs } }, "home"], [{}, "work"],
  ]) {
    ctx.options = { profile: "home", stations: [".opencode/stations/core.json"], ...options }
    const cleanup = await setup({ profile, jobs })
    assert.equal((await run()).tasks[0].state, "pending")
    await cleanup()
  }
  assert.equal(calls, 0)
})

test("rejects foreign drift reads and pauses GitHub auth failures without persisting provider errors", async t => {
  const { setup, run } = await fixture(t, "home", ["issues", "impact"])
  let reads = 0
  await setup({ jobs: {
    issues: { handler: "github", gh() { throw Object.assign(new Error("private text"), { status: 401 }) } },
    impact: { handler: "drift", targets: [{ ...target, repo: "other/repo" }], policies,
      readMergedChanges() { reads++ } },
  } })
  const snap = await run("issues", "impact")
  assert.deepEqual(snap.tasks.map(task => task.state), ["failed", "failed"])
  assert.equal(reads, 0)
  assert.ok(snap.records.find(r => r.space === "schedule" && r.key === "issues").data.paused)
  assert.doesNotMatch(JSON.stringify(snap), /private text/)
})

test("paused schedules block even a queued manual read; observe stores IDs without revisions", async t => {
  const { ctx, pass, setup, run } = await fixture(t, "home", ["issues"])
  ctx.options.mode = "observe"
  let reads = 0
  await setup({ jobs: { issues: { handler: "github", gh() {
    reads++
    return { incomplete_results: false, total_count: 1, items: [{
      repository_url: "https://api.github.com/repos/org/core", number: 9, state: "open",
      assignee: null, assignees: [], labels: [{ name: "chef-ready" }], updated_at: "v1",
    }] }
  } } } })
  const paused = { jobId: "issues", paused: true, cursor: Math.floor(Date.now() / 60000) * 60000 }
  assert.ok((await pass.apply({
    type: "put", space: "schedule", key: "issues", version: 0, id: "pause", now: 1, data: paused,
  })).ok)
  const snap = await run("issues")
  assert.equal(reads, 0)
  assert.equal(snap.tasks[0].state, "pending")
  const schedule = snap.records.find(r => r.space === "schedule")
  assert.ok((await pass.apply({
    type: "put", space: "schedule", key: "issues", version: schedule.version, id: "resume",
    now: Date.now(), data: { ...schedule.data, paused: false },
  })).ok)
  const resumed = await run()
  assert.equal(reads, 1)
  const candidate = resumed.records.find(r => r.space === "candidate")
  assert.equal(candidate.data.action, "observe")
  assert.equal(candidate.data.revision, undefined)
})

test("Work subscribes only to narrowed public metadata, queues opaque asks once, and fences disposal", async t => {
  const { ctx, pass, setup, run, headSessionID } = await fixture(t, "work", ["issues"])
  ctx.options.slack = { enabled: true, team: "T123", channels: ["C123"] }
  let receive, scope, stopped = 0, reads = 0, posts = 0
  const slack = {
    publicOnly: true,
    subscribe(options, callback) { scope = options; receive = callback; return () => { stopped++ } },
    metadata: (team, id) => ({ team, id, type: "channel", shared: false, private: false }),
    read() { reads++; return { topic: "private text" } },
    fact: () => null,
    post() { posts++ },
  }
  await (await setup({ slack: { ...slack, publicOnly: false } }))()
  assert.equal(receive, undefined)
  const cleanup = await setup({ slack, jobs: { issues: { handler: "github", gh() { reads++ } } } })
  assert.equal((await run("issues")).tasks[0].state, "pending")
  assert.deepEqual(scope.channels, ["C123"])
  const event = { team: "T123", channel: "C123", ts: "123.45", threadTs: null, bot: false }
  assert.equal((await receive({ ...event, channel: "C456" })).action, "deny")
  assert.equal((await receive(event)).action, "ask")
  assert.equal((await receive(event)).action, "deny")
  assert.equal(reads, 1)
  const decision = (await pass.read()).records.find(r => r.space === "decision")
  assert.equal(decision.data.status, "pending")
  assert.ok(ctx.__test.prompts[0].text.includes(decision.key))
  assert.doesNotMatch(ctx.__test.prompts[0].text, /private text|C123|123\.45/)
  assert.equal(posts, 0)
  slack.fact = () => ({
    approved: true, verified: true, public: true, lowRisk: true, expires: Date.now() + 60000, text: "Ready",
  })
  slack.post = (...args) => {
    assert.deepEqual(args, ["T123", "C123", "120.45", "Verified update: Ready"])
    posts++
    return { ts: "128.45" }
  }
  assert.equal((await receive({ ...event, ts: "126.45", threadTs: "120.45" })).action, "posted")
  slack.fact = () => null
  await ctx.session.switchAgent({ sessionID: headSessionID, agent: "build" })
  await receive({ ...event, ts: "124.45" })
  assert.equal(ctx.__test.prompts.length, 1)
  assert.equal(posts, 1)
  await cleanup()
  assert.equal(stopped, 1)
  assert.equal(scope.signal.aborted, true)
  await receive({ ...event, ts: "125.45" })
  assert.equal(reads, 3)
})

const trackerOrder = (id, source) => ({ order: { id, nodes: [{ id: "n1", station: "core", source, after: [], brief: "Fix it" }] } })

test("the default Home install verifies a GitHub claim through gh and refuses orders no verifier can claim", async t => {
  const { ctx, pass, setup, headSessionID, root } = await fixture(t, "home", [])
  const bin = path.join(root, "bin")
  fs.mkdirSync(bin)
  const answer = path.join(root, "issue.json")
  const calls = path.join(root, "calls")
  fs.writeFileSync(path.join(bin, "gh"), `#!/bin/sh\necho "$*" >> "${calls}"\ncat "${answer}"\n`, { mode: 0o755 })
  const previous = process.env.PATH
  process.env.PATH = `${bin}:${previous}`
  t.after(() => { process.env.PATH = previous })
  await setup()
  const head = { agent: "head-chef", sessionID: headSessionID }
  const plan = (id, source) => ctx.__test.invokeTool("pass_plan", trackerOrder(id, source), head)

  const jira = await plan("j1", "jira:jira.example.com:CART-1")
  assert.deepEqual([jira.ok, jira.reason, jira.nodeId], [false, "claim_verifier_unavailable", "n1"])
  assert.match(jira.nextAction, /build: source/)
  assert.equal((await plan("g0", "github:org/other#7")).reason, "source_outside_station_repo")

  const { proposalId } = await plan("g1", "github:org/core#7")
  assert.equal((await ctx.__test.invokeTool("pass_dispatch", { proposalId }, head)).ok, true)
  while (!ctx.__test.prompts.length) await setImmediate()
  // The prompt is delivered before the task settles as sent; a claim is accepted in either state.
  const claim = () => ctx.__test.invokeTool("pass_report",
    { taskId: "dispatch:g1:n1", outcome: "claimed", summary: "claimed", ref: null },
    { agent: "chef-de-partie", sessionID: ctx.__test.prompts[0].sessionID })
  const issue = { number: 7, state: "open", labels: [], assignees: [], repository_url: "https://api.github.com/repos/org/core" }
  fs.writeFileSync(answer, JSON.stringify(issue))
  assert.equal((await claim()).reason, "claim_ownership_unverified")
  fs.writeFileSync(answer, JSON.stringify({ ...issue, labels: [{ name: "in-progress" }] }))
  assert.equal((await claim()).ok, true)
  assert.deepEqual([...new Set(fs.readFileSync(calls, "utf8").trim().split("\n"))], ["api repos/org/core/issues/7 -X GET"])
  assert.equal((await pass.read()).orders.length, 1)
})

test("a default Work install refuses tracker orders before dispatch", async t => {
  const { ctx, pass, setup, headSessionID } = await fixture(t, "work", [])
  await setup()
  for (const source of ["jira:jira.example.com:CART-1", "github:org/core#7"]) {
    const res = await ctx.__test.invokeTool("pass_plan", trackerOrder("w1", source), { agent: "head-chef", sessionID: headSessionID })
    assert.equal(res.reason, "claim_verifier_unavailable")
    assert.doesNotMatch(res.nextAction, /build:/)
  }
  assert.equal((await pass.read()).records.some(r => r.space === "decision"), false)
})
