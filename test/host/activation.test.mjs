import assert from "node:assert/strict"
import { reviewHead } from "./helpers.mjs"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import { createEscoffierPlugin, start } from "../../src/host/index.js"
import { openPass } from "../../src/pass/index.js"
import * as product from "../../src/product/index.js"
import * as service from "../../src/service/index.js"
import { createDemoManifest, createFakeCtx, makeTempSandbox, writePrivatePolicy, writeStationManifest } from "./helpers.mjs"

const HEAD = { agent: "head-chef", sessionID: "head-1" }

function repo(base, name, { branch = "main", workflow = "on: [push, pull_request]\n" } = {}) {
  const dir = path.join(base, name)
  fs.mkdirSync(path.join(dir, ".git", "refs", "remotes", "origin"), { recursive: true })
  fs.writeFileSync(path.join(dir, ".git", "HEAD"), "ref: refs/heads/feature\n")
  fs.writeFileSync(path.join(dir, ".git", "config"),
    `[core]\n\trepositoryformatversion = 0\n\tbare = false\n[remote "origin"]\n\turl = https://github.com/example/${name}.git\n`)
  if (branch) fs.writeFileSync(path.join(dir, ".git", "refs", "remotes", "origin", "HEAD"), `ref: refs/remotes/origin/${branch}\n`)
  fs.mkdirSync(path.join(dir, ".github", "workflows"), { recursive: true })
  fs.writeFileSync(path.join(dir, ".github", "workflows", "ci.yml"), workflow)
  return fs.realpathSync(dir)
}

async function kitchen(t, projects) {
  const sb = makeTempSandbox("escoffier-activate-")
  const base = fs.realpathSync(sb.base)
  const hq = path.join(base, "hq")
  fs.mkdirSync(hq)
  writeStationManifest(hq, ".opencode/stations/hq.json", createDemoManifest("hq", hq))
  const { file } = writePrivatePolicy(sb.kitchenHome, "home", {
    version: 1, profile: "home", headRoot: hq, mode: "auto", memory: false,
    locations: [{ root: hq, stations: [{ id: "hq", manifest: ".opencode/stations/hq.json", forgeRepo: "example/hq", jiraSite: null, legacy: {} }] }],
    jobs: [], catalog: [{ product: "HQ", area: "main", station: "hq", requires: [] }],
    jiraReadTools: [], slack: { enabled: false, team: null, channels: [] },
  })
  const forge = { pr: null }
  const pass = await openPass({ file: path.join(sb.kitchenHome, "escoffier", "home", "pass.sqlite"), profile: "home" })
  const deps = { pass, service, product, kitchenHome: sb.kitchenHome, disableTimer: true, disableEventLoop: true, forgeRead: async () => forge.pr }
  const ctx = createFakeCtx({ directory: hq, options: { profile: "home" } })
  const cleanups = [await start(ctx, deps)]
  t.after(async () => {
    for (const cleanup of cleanups) await cleanup()
    await pass.close()
    sb.cleanup()
  })
  const call = (tool, input) => ctx.__test.invokeTool(tool, input, HEAD)
  const roots = {}
  for (const [name, options] of Object.entries(projects)) {
    roots[name] = repo(base, name, options)
    assert.equal((await call("pass_register_project", { path: roots[name], product: name, station: name })).registered, true)
  }
  return {
    sb, pass, roots, call, file, forge,
    policy: () => fs.readFileSync(file, "utf8"),
    manifest: (name) => path.join(roots[name], ".opencode", "stations", `${name}.json`),
    activate: (...activate) => call("pass_settings", { action: "apply", changes: { activate } }),
    async boot(root) {
      const other = createFakeCtx({ directory: root, options: { profile: "home" } })
      const cleanup = await start(other, deps)
      cleanups.push(cleanup)
      return { ctx: other, ...cleanup.controller }
    },
    async station(name) {
      return (await call("pass_status", {})).stations.filter((s) => s.id === name)
    },
  }
}

test("activate turns observe-only projects into stations that receive orders", async (t) => {
  const k = await kitchen(t, {
    shop: { branch: "develop" },
    docs: { workflow: "# not on pull_request here\non:\n  workflow_dispatch: # never pull_request\n" },
  })
  assert.equal((await k.station("shop"))[0].bindingStatus, "observe-only")

  const done = await k.activate({ station: "shop" }, { station: "docs" })
  assert.equal(done.ok, true, JSON.stringify(done))
  assert.deepEqual(done.activated.map((a) => [a.station, a.baseBranch, a.newFile, a.requireCi]), [
    ["shop", "develop", k.manifest("shop"), true], ["docs", "main", k.manifest("docs"), false],
  ])
  const status = await k.call("pass_status", {})
  assert.deepEqual(status.stations.map((s) => [s.id, s.bindingStatus, s.limit]), [["hq", "unbound", 1], ["shop", "unbound", 2], ["docs", "unbound", 2]])
  assert.ok(status.products.every((p) => p.dispatchable && p.source === "policy" && p.entries.length === 1))
  assert.equal((await k.activate({ station: "shop" })).reason, "station_already_active")

  const plan = await k.call("pass_plan", { product: "shop", areas: ["main"], orderId: "o1", brief: "Look", mode: "report" })
  assert.equal(plan.ok, true, JSON.stringify(plan))
  assert.equal((await k.call("pass_dispatch", { proposalId: plan.proposalId })).ok, true)
  const shop = await k.boot(k.roots.shop)
  await shop.worker.tick()
  assert.match(shop.ctx.__test.prompts[0].text, /station: shop/)
})

test("activate refuses what it cannot prove and then changes nothing", async (t) => {
  const k = await kitchen(t, { good: {}, nobranch: { branch: null }, broken: {} })
  fs.mkdirSync(path.dirname(k.manifest("broken")), { recursive: true })
  fs.writeFileSync(k.manifest("broken"), "{")
  const before = k.policy()
  for (const [items, reason] of [
    [[{ station: "good" }, { station: "nope" }], "station_not_registered"],
    [[{ station: "good" }, { station: "nobranch" }], "base_branch_unknown"],
    [[{ station: "good" }, { station: "broken" }], "invalid_manifest_json"],
    [[{ station: "good" }, { station: "good" }], "invalid_activate_change"],
    [[{ station: "nobranch", baseBranch: "../x y" }], "invalid_station_base_branch"],
    [[{ station: "good", requireCi: "no" }], "invalid_station_require_ci"],
    [[{ station: "good", notes: "x".repeat(4001) }], "station_notes_too_long"],
    [[{ station: "good", landing: "yolo" }], "invalid_station_landing"],
    [[{ station: "good", color: "red" }], "invalid_station_patch"],
    [[], "invalid_activate_change"],
  ]) assert.equal((await k.activate(...items)).reason, reason)
  assert.equal(k.policy(), before)
  assert.equal(fs.existsSync(k.manifest("good")), false)
  assert.equal(fs.readFileSync(k.manifest("broken"), "utf8"), "{", "a file someone wrote is never replaced")
  assert.equal((await k.activate({ station: "nobranch", baseBranch: "trunk" })).activated[0].baseBranch, "trunk")
})

test("a lost station file stops only its own station, and activate writes it again", async (t) => {
  const k = await kitchen(t, { shop: {}, docs: {} })
  assert.equal((await k.activate({ station: "shop" }, { station: "docs" })).ok, true)
  const policy = k.policy()
  fs.rmSync(k.manifest("shop"))

  const docs = await k.boot(k.roots.docs)
  assert.equal(docs.state.policy.ok, true)
  assert.deepEqual(docs.state.policy.brokenStations, [{ id: "shop", reason: "missing_manifest" }])
  assert.deepEqual([...docs.state.policy.stationsById.keys()], ["hq", "docs"])
  assert.equal((await k.boot(k.roots.shop)).state.policy.reason, "missing_manifest")

  // Head started before the file was lost, so start it again.
  const head = await k.boot(path.join(path.dirname(k.roots.docs), "hq"))
  const call = (tool, input) => head.ctx.__test.invokeTool(tool, input, HEAD)
  assert.deepEqual((await call("pass_status", {})).brokenStations, [{ id: "shop", reason: "missing_manifest" }])
  assert.equal((await call("pass_settings", { action: "apply", changes: { activate: [{ station: "shop" }] } })).ok, true)
  assert.deepEqual(JSON.parse(k.policy()), JSON.parse(policy), "the policy keeps one entry per station")
  assert.equal((await call("pass_status", {})).brokenStations, undefined)
})

test("a project that was already open starts its station without a server restart", async (t) => {
  const k = await kitchen(t, { shop: {} })
  const env = { OPENCODE_KITCHEN_HOME: process.env.OPENCODE_KITCHEN_HOME, ESCOFFIER_PROFILE: process.env.ESCOFFIER_PROFILE }
  Object.assign(process.env, { OPENCODE_KITCHEN_HOME: k.sb.kitchenHome, ESCOFFIER_PROFILE: "home" })
  const ctx = createFakeCtx({ directory: k.roots.shop, options: { profile: "home" } })
  const stop = await createEscoffierPlugin().setup(ctx)
  t.after(async () => {
    await stop()
    for (const [name, value] of Object.entries(env)) value === undefined ? delete process.env[name] : (process.env[name] = value)
  })
  const plan = async () => {
    const res = await k.call("pass_plan", { product: "shop", areas: ["main"], orderId: "o1", brief: "Look", mode: "report" })
    return res.ok ? k.call("pass_dispatch", { proposalId: res.proposalId }) : res
  }
  assert.equal((await plan()).reason, "observe_only_registration_cannot_dispatch")
  assert.equal((await k.activate({ station: "shop" })).reloadErrors, undefined)
  assert.equal((await plan()).ok, true)
  // Dispatch wakes the project's own worker, which only exists after the restart.
  for (let i = 0; i < 100 && ctx.__test.prompts.length === 0; i++) await new Promise((r) => setTimeout(r, 20))
  assert.equal(ctx.__test.prompts.length, 1)
})

test("each station keeps its own rules, and a change reaches its cooks without a restart", async (t) => {
  const k = await kitchen(t, { shop: {}, docs: {} })
  const notes = "Run make check.\nEvery commit needs an issue number."
  assert.equal((await k.activate({ station: "shop", requireCi: false, maxConcurrentWorktrees: 4, notes }, { station: "docs" })).ok, true)
  const rules = async (id) => {
    const { requireCi, maxConcurrentWorktrees, baseBranch, landing, notes } = (await k.call("pass_settings", { action: "get" })).settings.stations.find((s) => s.id === id)
    return { requireCi, maxConcurrentWorktrees, baseBranch, landing, notes }
  }
  assert.deepEqual(await rules("shop"), { requireCi: false, maxConcurrentWorktrees: 4, baseBranch: "main", landing: "pull-request", notes })
  assert.deepEqual(await rules("docs"), { requireCi: true, maxConcurrentWorktrees: 2, baseBranch: "main", landing: "pull-request", notes: null })

  const booted = { shop: await k.boot(k.roots.shop), docs: await k.boot(k.roots.docs) }
  let order = 0
  const prompt = async (station) => {
    const plan = await k.call("pass_plan", { product: station, areas: ["main"], orderId: `o${++order}`, brief: "Add it", mode: "build" })
    assert.equal(plan.ok, true, JSON.stringify(plan))
    assert.equal((await k.call("pass_dispatch", { proposalId: plan.proposalId })).ok, true)
    await booted[station].worker.tick()
    return booted[station].ctx.__test.prompts.at(-1).text
  }
  const shop = await prompt("shop")
  assert.ok(shop.endsWith(notes))
  assert.match(shop, /does not require CI/)
  assert.doesNotMatch(shop, /get CI green/)
  const docs = await prompt("docs")
  assert.match(docs, /get CI green and an internal review PASS/)
  assert.doesNotMatch(docs, /does not require CI|How this project works/)

  const patch = (patch) => k.call("pass_settings", { action: "apply", changes: { station: { id: "shop", patch } } })
  assert.equal((await patch({ requireCi: true, baseBranch: "trunk", notes: null })).ok, true)
  assert.deepEqual(await rules("shop"), { requireCi: true, maxConcurrentWorktrees: 4, baseBranch: "trunk", landing: "pull-request", notes: null })
  const file = JSON.parse(fs.readFileSync(k.manifest("shop"), "utf8"))
  assert.deepEqual([file.forge.type, file.approvalGate.requireInternalReviewer, "notes" in file], ["github", true, false])
  assert.equal(booted.shop.state.policy.manifestsById.get("shop").forge.baseBranch, "trunk")
  const changed = await prompt("shop")
  assert.match(changed, /get CI green/)
  assert.doesNotMatch(changed, /How this project works/)
  assert.equal((await patch({})).reason, "invalid_station_patch")
})

test("a project's own station file is used as it is", async (t) => {
  const k = await kitchen(t, { shop: {} })
  writeStationManifest(k.roots.shop, ".opencode/stations/shop.json", { ...createDemoManifest("shop", k.roots.shop), notes: "Ours" })
  const before = fs.readFileSync(k.manifest("shop"), "utf8")
  assert.equal((await k.activate({ station: "shop", requireCi: false })).reason, "station_file_exists")
  const done = await k.activate({ station: "shop" })
  assert.equal(done.activated[0].notes, "Ours")
  assert.equal(done.activated[0].newFile, undefined)
  assert.equal(fs.readFileSync(k.manifest("shop"), "utf8"), before)
})

test("a station that lands its own changes needs a go-ahead first and proof after", async (t) => {
  const k = await kitchen(t, { shop: {}, docs: {} })
  const notes = "Land with ./land.sh <branch>."
  assert.equal((await k.activate({ station: "shop", requireCi: false, landing: "merge", notes }, { station: "docs" })).ok, true)
  const build = async (station, orderId) => {
    const { ctx, worker } = await k.boot(k.roots[station])
    const plan = await k.call("pass_plan", { product: station, areas: ["main"], orderId, brief: "Add it", mode: "build" })
    assert.equal((await k.call("pass_dispatch", { proposalId: plan.proposalId })).ok, true)
    await worker.tick()
    const { text, sessionID } = ctx.__test.prompts.at(-1)
    const ref = { forge: "github", repo: `example/${station}`, number: 5, base: "main", head: "a".repeat(40) }
    const board = path.join(k.sb.kitchenHome, "state", station, "board.json")
    fs.mkdirSync(path.dirname(board), { recursive: true })
    const pr = (change = {}, verdict = "PASS") => {
      k.forge.pr = { ...ref, state: "open", mergeSha: null, files: ["src/a.js"], ci: "unknown", approvals: 0, unresolved: 0, mergeable: true, complete: true, ...change }
      fs.writeFileSync(board, JSON.stringify({ stationId: station, history: [], active: { [`${orderId}-n1`]: {
        worktreePath: path.join(k.sb.kitchenHome, "worktrees", station, `${orderId}-n1`), state: "PR_OPEN",
        internalReviewVerdict: verdict, headSha: ref.head, counters: {}, errorSignatures: {} } } }))
    }
    await reviewHead(ctx, sessionID, ref.head)
    const done = (reported = ref) => ctx.__test.invokeTool("pass_report", { taskId: `dispatch:${orderId}:n1`, outcome: "done", summary: "Done", ref: reported }, { agent: "chef-de-partie", sessionID })
    return { text, pr, done, ref }
  }

  const landed = await build("shop", "o1")
  assert.match(landed.text, /Never land before that answer/)
  assert.doesNotMatch(landed.text, /Never merge this PR/)
  assert.ok(landed.text.endsWith(notes))
  landed.pr({}, "PENDING")
  assert.equal((await landed.done()).reason, "delivery_not_verified")
  landed.pr()
  const ready = await landed.done()
  assert.equal(ready.reason, "ready_to_land")
  assert.match(ready.nextAction, /every commit subject against the project's own commit and title rule \(.*AGENTS\.md.*if none, type\(scope\): summary\)/)
  const merged = { state: "merged", mergeSha: "c".repeat(40), mergeable: false }
  landed.pr(merged)
  assert.equal((await landed.done({ ...landed.ref, head: "b".repeat(40) })).reconciliation, "landed-reconciliation", "another commit landed")
  landed.pr({ ...merged, files: ["src/auth/login.js"] })
  assert.equal((await landed.done()).reason, "delivery_not_verified", "sensitive files are not the station's to land")
  landed.pr(merged)
  const accepted = await landed.done()
  assert.equal(accepted.ok, true, JSON.stringify(accepted))

  const sensitive = await build("shop", "o2")
  sensitive.pr({ files: ["src/auth/login.js"] })
  assert.equal((await sensitive.done()).ok, true, "left open for the user to merge")

  const normal = await build("docs", "o3")
  assert.match(normal.text, /Never merge this PR/)
  normal.pr({ ci: "passed" })
  assert.equal((await normal.done()).ok, true)
})
