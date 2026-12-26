import assert from "node:assert/strict"
import { reviewHead } from "./helpers.mjs"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import { MAX_BRIEF_LEN } from "../../src/host/constants.js"
import { start } from "../../src/host/index.js"
import { validateOrderAgainstPolicy } from "../../src/host/tools.js"
import { openPass } from "../../src/pass/index.js"
import * as product from "../../src/product/index.js"
import * as service from "../../src/service/index.js"
import { createDemoManifest, createFakeCtx, makeTempSandbox, writePrivatePolicy, writeStationManifest } from "./helpers.mjs"

const HEAD = "a".repeat(40)
const REF = { forge: "github", repo: "Example/Demo", number: 5, base: "main", head: HEAD }
const TICKET = "fix-cart-n1"

test("a chat build is dispatched as build, finishes only on a verified PR, and holds its slot until cleanup", async () => {
  const sb = makeTempSandbox("escoffier-build-")
  let pass, cleanup
  try {
    const repo = path.join(sb.base, "demo")
    fs.mkdirSync(repo, { recursive: true })
    writeStationManifest(repo, ".opencode/stations/demo.json", createDemoManifest("demo", repo))
    writePrivatePolicy(sb.kitchenHome, "home", {
      version: 1, profile: "home", headRoot: repo, mode: "auto", memory: false,
      locations: [{ root: repo, stations: [
        { id: "demo", manifest: ".opencode/stations/demo.json", forgeRepo: "Example/Demo", jiraSite: null, legacy: {} },
      ] }],
      jobs: [], catalog: [{ product: "Shop", area: "cart", station: "demo", requires: [] }],
      jiraReadTools: [], slack: { enabled: false, team: null, channels: [] },
    })
    pass = await openPass({ file: path.join(sb.kitchenHome, "escoffier", "home", "pass.sqlite"), profile: "home" })
    let t = 1_700_000_000_000
    const now = () => (t += 100)
    let observed = null
    const ctx = createFakeCtx({ directory: repo, options: { profile: "home", stations: [".opencode/stations/demo.json"] } })
    cleanup = await start(ctx, {
      pass, service, product, now, kitchenHome: sb.kitchenHome, disableTimer: true, disableEventLoop: true,
      forgeRead: async () => observed,
    })
    const head = { agent: "head-chef", sessionID: "head-1" }
    const route = { product: "Shop", areas: ["cart"], orderId: "Fix-Cart", brief: "漢".repeat(MAX_BRIEF_LEN - 3) + "END" }

    // The mode is never guessed.
    assert.equal((await ctx.__test.invokeTool("pass_plan", route, head)).reason, "mode_required")

    // A brief is refused when too long, never cut.
    const refused = await ctx.__test.invokeTool("pass_plan", { ...route, mode: "build", brief: `${route.brief}!` }, head)
    assert.deepEqual([refused.ok, refused.reason, refused.limit], [false, "brief_too_long", MAX_BRIEF_LEN])

    const plan = await ctx.__test.invokeTool("pass_plan", { ...route, mode: "build" }, head)
    assert.deepEqual(plan.modes, [{ nodeId: "n1", station: "demo", mode: "build" }])
    assert.equal((await ctx.__test.invokeTool("pass_dispatch", { proposalId: plan.proposalId }, head)).ok, true)
    await cleanup.controller.worker.tick()

    const [prompt] = ctx.__test.prompts
    assert.match(prompt.text, /mode: direct-build/)
    assert.ok(prompt.text.includes(`brief: ${route.brief}\n`))
    assert.match(prompt.text, /Never merge this PR/)
    assert.ok(prompt.text.includes(`"${TICKET}"`))
    assert.doesNotMatch(prompt.text, /Do not modify source files/)

    const taskId = "dispatch:Fix-Cart:n1"
    const report = (outcome, ref = null) => ctx.__test.invokeTool(
      "pass_report", { taskId, outcome, summary: outcome, ref }, { agent: "chef-de-partie", sessionID: prompt.sessionID })

    assert.equal((await report("claimed")).ok, true)

    // An audit summary, someone else's PR, a SHA passed as base branch, and an unreadable forge are all refused.
    assert.equal((await report("done")).reason, "ref_required_for_delivery_done")
    assert.equal((await report("done", { ...REF, repo: "other/repo" })).reason, "ref_outside_station_repo")
    assert.equal((await report("done", { ...REF, forge: "gitlab" })).reason, "ref_outside_station_repo")
    const badBase = await report("pr-open", { ...REF, base: "b".repeat(40) })
    assert.deepEqual([badBase.ok, badBase.code, badBase.reason, badBase.expectedBase], [false, "denied", "ref_base_branch_mismatch", "main"])
    assert.equal((await report("done", REF)).reason, "forge_observation_unavailable")

    // The board accepts the mapped ticket, and the review must be of the PR's head.
    const worktreePath = path.join(sb.kitchenHome, "worktrees", "demo", TICKET)
    const boardPath = path.join(sb.kitchenHome, "state", "demo", "board.json")
    const entry = { worktreePath, state: "CI_RUNNING", internalReviewVerdict: "PASS", headSha: HEAD, counters: {}, errorSignatures: {} }
    const board = (active) => fs.writeFileSync(boardPath, JSON.stringify({ stationId: "demo", active, history: [] }))
    fs.mkdirSync(path.dirname(boardPath), { recursive: true })
    fs.mkdirSync(worktreePath, { recursive: true })
    observed = {
      ...REF, state: "open", mergeSha: null, files: ["src/auth/login.js"], ci: "passed",
      approvals: 0, unresolved: 0, mergeable: true, complete: true,
    }
    board({ [TICKET]: { ...entry, headSha: "b".repeat(40) } })
    assert.equal((await report("done", REF)).reason, "delivery_not_verified")
    board({ [TICKET]: entry })
    assert.deepEqual((await report("done", REF)).reconcile.reasons, ["missing-review-evidence"])
    await reviewHead(ctx, prompt.sessionID, HEAD, now())
    observed = { ...observed, ci: "failed" }
    assert.equal((await report("done", REF)).reason, "delivery_not_verified")

    // Sensitive files do not block an open PR: a person still has to merge it.
    observed = { ...observed, ci: "passed" }
    assert.equal((await report("done", REF)).ok, true)

    await cleanup.controller.worker.tick()
    let node = (await pass.read()).orders[0].nodes[0]
    assert.deepEqual([node.state, node.held], ["done", true])

    fs.rmSync(worktreePath, { recursive: true })
    board({})
    await cleanup.controller.worker.tick()
    node = (await pass.read()).orders[0].nodes[0]
    assert.deepEqual([node.state, node.held], ["done", false])
  } finally {
    await cleanup?.()
    await pass?.close()
    sb.cleanup()
  }
})

test("build sources are Home-only and must name their own order and node", () => {
  const check = (source, profile = "home", id = "o1") => validateOrderAgainstPolicy(
    { id, nodes: [{ id: "n1", station: "demo", source, after: [], brief: "Build" }] },
    { profile, stationsById: new Map([["demo", {}]]) })
  assert.equal(check("build:o1:n1").ok, true)
  assert.equal(check("build:o1:n1", "work").reason, "build_orders_home_only")
  assert.equal(check("build:other:n1").reason, "build_source_mismatch")
  const long = "o".repeat(63)
  assert.equal(check(`build:${long}:n1`, "home", long).reason, "build_order_id_too_long")
})

test("HQ loads the project of a station that holds a slot, and no others", async () => {
  const sb = makeTempSandbox("escoffier-wake-")
  let pass, cleanup
  try {
    const root = fs.realpathSync(sb.base)
    const [hq, demo, idle] = ["hq", "demo", "idle"].map((d) => path.join(root, d))
    for (const [id, dir] of [["demo", demo], ["idle", idle]]) {
      fs.mkdirSync(dir, { recursive: true })
      writeStationManifest(dir, `.opencode/stations/${id}.json`, createDemoManifest(id, dir))
    }
    fs.mkdirSync(hq)
    writePrivatePolicy(sb.kitchenHome, "home", {
      version: 1, profile: "home", headRoot: hq, mode: "auto", memory: false,
      locations: [{ root: hq, stations: [] }, ...[["demo", demo], ["idle", idle]].map(([id, dir]) => ({
        root: dir,
        stations: [{ id, manifest: `.opencode/stations/${id}.json`, forgeRepo: `example/${id}`, jiraSite: null, legacy: {} }],
      }))],
      jobs: [], catalog: [], jiraReadTools: [], slack: { enabled: false, team: null, channels: [] },
    })
    pass = await openPass({ file: path.join(sb.kitchenHome, "escoffier", "home", "pass.sqlite"), profile: "home" })
    let t = 1_700_000_000_000
    const ctx = createFakeCtx({ directory: hq, options: { profile: "home" } })
    const loaded = []
    let broken = false
    const list = ctx.agent.list
    ctx.agent.list = async (input) => {
      if (input?.location) loaded.push(input.location.directory)
      if (input?.location && broken) throw new Error("gone")
      return list(input)
    }
    cleanup = await start(ctx, {
      pass, service, product, now: () => (t += 100), kitchenHome: sb.kitchenHome, disableTimer: true, disableEventLoop: true,
    })
    const { worker } = cleanup.controller
    await worker.tick()
    assert.deepEqual(loaded, [])

    const order = { id: "o1", nodes: [{ id: "n1", station: "demo", source: "build:o1:n1", after: [], brief: "Build" }] }
    assert.ok((await pass.apply({ type: "submit", id: "submit:o1", now: t, order })).ok)
    await worker.tick()
    assert.deepEqual(loaded, [demo])

    // A project that cannot load is recorded once, not on every tick.
    broken = true
    await worker.tick()
    await worker.tick()
    const health = (await pass.read()).records.filter((r) => r.key.startsWith("project:"))
    assert.deepEqual(health.map((r) => [r.version, r.data.status]), [[1, "unavailable"]])
  } finally {
    await cleanup?.()
    await pass?.close()
    sb.cleanup()
  }
})

test("an installed verifyClaim opens Jira planning and takes precedence over the bundled GitHub check", async () => {
  const sb = makeTempSandbox("escoffier-claim-")
  let pass, cleanup
  try {
    const repo = path.join(sb.base, "demo")
    fs.mkdirSync(repo, { recursive: true })
    writeStationManifest(repo, ".opencode/stations/demo.json", createDemoManifest("demo", repo, { maxConcurrentWorktrees: 2 }))
    writePrivatePolicy(sb.kitchenHome, "home", {
      version: 1, profile: "home", headRoot: repo, mode: "auto", memory: false,
      locations: [{ root: repo, stations: [
        { id: "demo", manifest: ".opencode/stations/demo.json", forgeRepo: "example/demo", jiraSite: null, legacy: {} },
      ] }],
      jobs: [], catalog: [], jiraReadTools: [], slack: { enabled: false, team: null, channels: [] },
    })
    pass = await openPass({ file: path.join(sb.kitchenHome, "escoffier", "home", "pass.sqlite"), profile: "home" })
    let t = 1_700_000_000_000
    const seen = []
    const ctx = createFakeCtx({ directory: repo, options: { profile: "home", stations: [".opencode/stations/demo.json"] } })
    cleanup = await start(ctx, {
      pass, service, product, now: () => (t += 100), kitchenHome: sb.kitchenHome, disableTimer: true, disableEventLoop: true,
      verifyClaim: async ({ source }) => { seen.push(source); return true },
      verifyGitHubClaim: async () => { throw new Error("must not run") },
    })
    const nodes = ["jira:jira.example.com:CART-1", "github:example/demo#7"].map((source, i) => (
      { id: `n${i + 1}`, station: "demo", source, after: [], brief: "Fix" }))
    const head = { agent: "head-chef", sessionID: "head-1" }
    const plan = await ctx.__test.invokeTool("pass_plan", { order: { id: "o1", nodes } }, head)
    assert.equal(plan.ok, true, JSON.stringify(plan))
    assert.equal((await ctx.__test.invokeTool("pass_dispatch", { proposalId: plan.proposalId }, head)).ok, true)
    await cleanup.controller.worker.tick()
    await cleanup.controller.worker.tick()
    for (const { sessionID, metadata } of ctx.__test.prompts) {
      const res = await ctx.__test.invokeTool("pass_report",
        { taskId: metadata.escoffierDispatchId, outcome: "claimed", summary: "claimed", ref: null }, { agent: "chef-de-partie", sessionID })
      assert.equal(res.ok, true, JSON.stringify(res))
    }
    assert.deepEqual(seen.sort(), nodes.map((n) => n.source).sort())
  } finally {
    await cleanup?.()
    await pass?.close()
    sb.cleanup()
  }
})
