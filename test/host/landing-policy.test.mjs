import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import { start } from "../../src/host/index.js"
import { followThroughTick } from "../../src/host/supervisor.js"
import {
  LANDING_SPACE,
  computeEffectiveLanding,
  landingKey,
  recordNodeLanding,
} from "../../src/host/landing.js"
import { openPass } from "../../src/pass/index.js"
import * as product from "../../src/product/index.js"
import * as service from "../../src/service/index.js"
import {
  createDemoManifest,
  createFakeCtx,
  makeTempSandbox,
  reviewHead,
  writePrivatePolicy,
  writeStationManifest,
} from "./helpers.mjs"

const HEAD = { agent: "head-chef", sessionID: "head-1" }

function makeRepo(base, name) {
  const dir = path.join(base, name)
  fs.mkdirSync(path.join(dir, ".git", "refs", "remotes", "origin"), { recursive: true })
  fs.mkdirSync(path.join(dir, ".git", "objects"))
  fs.writeFileSync(path.join(dir, ".git", "HEAD"), "ref: refs/heads/feature\n")
  fs.writeFileSync(
    path.join(dir, ".git", "config"),
    `[core]\n\trepositoryformatversion = 0\n\tbare = false\n[remote "origin"]\n\turl = https://github.com/example/${name}.git\n`,
  )
  fs.writeFileSync(path.join(dir, ".git", "refs", "remotes", "origin", "HEAD"), "ref: refs/remotes/origin/main\n")
  fs.mkdirSync(path.join(dir, ".github", "workflows"), { recursive: true })
  fs.writeFileSync(path.join(dir, ".github", "workflows", "ci.yml"), "on: [push, pull_request]\n")
  return fs.realpathSync(dir)
}

async function setupKitchen(t, { landing = "pull-request", requireCi = true, wrapPass = null, verifyClaim = null } = {}) {
  const sb = makeTempSandbox("escoffier-landing-")
  const base = fs.realpathSync(sb.base)
  const hq = path.join(base, "hq")
  const shop = makeRepo(base, "shop")
  fs.mkdirSync(hq)
  writeStationManifest(hq, ".opencode/stations/hq.json", createDemoManifest("hq", hq))
  writeStationManifest(
    shop,
    ".opencode/stations/shop.json",
    createDemoManifest("shop", shop, {
      landing,
      sharedPaths: ["**/shared/**"],
      maxConcurrentWorktrees: 2,
      approvalGate: {
        requireInternalReviewer: true,
        requireCiGreen: requireCi,
        requireExternalApproval: false,
        minExternalApprovals: 0,
        requireAllThreadsResolved: false,
      },
    }),
  )
  writePrivatePolicy(sb.kitchenHome, "home", {
    version: 1,
    profile: "home",
    headRoot: hq,
    mode: "auto",
    memory: false,
    locations: [
      { root: hq, stations: [{ id: "hq", manifest: ".opencode/stations/hq.json", forgeRepo: "example/hq", jiraSite: null, legacy: {} }] },
      { root: shop, stations: [{ id: "shop", manifest: ".opencode/stations/shop.json", forgeRepo: "example/shop", jiraSite: null, legacy: {} }] },
    ],
    jobs: [],
    catalog: [{ product: "Shop", area: "main", station: "shop", requires: [] }],
    jiraReadTools: [],
    slack: { enabled: false, team: null, channels: [] },
  })
  const forge = { pr: null }
  const rawPass = await openPass({ file: path.join(sb.kitchenHome, "escoffier", "home", "pass.sqlite"), profile: "home" })
  const pass = wrapPass ? wrapPass(rawPass) : rawPass
  let ts = 1_700_000_000_000
  const now = () => (ts += 100)
  const deps = {
    pass,
    service,
    product,
    now,
    kitchenHome: sb.kitchenHome,
    disableTimer: true,
    disableEventLoop: true,
    forgeRead: async () => forge.pr,
    ...(verifyClaim ? { verifyClaim } : {}),
  }
  const headCtx = createFakeCtx({ directory: hq, options: { profile: "home" } })
  const shopCtx = createFakeCtx({ directory: shop, options: { profile: "home" } })
  const cleanups = [await start(headCtx, deps), await start(shopCtx, deps)]
  t.after(async () => {
    for (const c of cleanups) await c()
    await rawPass.close()
    sb.cleanup()
  })

  const headCall = (tool, input) => headCtx.__test.invokeTool(tool, input, HEAD)
  const shopWorker = cleanups[1].controller.worker
  const setLanding = (next) => headCall("pass_settings", { action: "apply", changes: { station: { id: "shop", patch: { landing: next } } } })
  const ref = { forge: "github", repo: "example/shop", number: 12, base: "main", head: "a".repeat(40) }
  const boardPath = path.join(sb.kitchenHome, "state", "shop", "board.json")

  const writeBoard = (orderId, nodeId, overrides = {}) => {
    fs.mkdirSync(path.dirname(boardPath), { recursive: true })
    fs.writeFileSync(
      boardPath,
      JSON.stringify({
        stationId: "shop",
        history: [],
        active: {
          [`${orderId}-${nodeId}`]: {
            worktreePath: path.join(sb.kitchenHome, "worktrees", "shop", `${orderId}-${nodeId}`),
            state: "PR_OPEN",
            internalReviewVerdict: "PASS",
            headSha: ref.head,
            counters: {},
            errorSignatures: {},
            ...overrides,
          },
        },
      }),
    )
  }

  const setPr = (overrides = {}) => {
    forge.pr = {
      ...ref,
      state: "open",
      mergeSha: null,
      files: ["src/app.js"],
      ci: "passed",
      approvals: 0,
      unresolved: 0,
      mergeable: true,
      complete: true,
      ...overrides,
    }
  }

  const report = (taskId, sessionID, outcome, summary, repRef = ref) =>
    shopCtx.__test.invokeTool(
      "pass_report",
      { taskId, outcome, summary, ref: repRef },
      { agent: "chef-de-partie", sessionID },
    )

  return {
    sb,
    pass,
    now,
    shopDir: shop,
    headCall,
    shopCtx,
    shopWorker,
    async restart() {
      await cleanups[1]()
      cleanups[1] = await start(shopCtx, deps)
      return cleanups[1].controller
    },
    setLanding,
    ref,
    boardPath,
    writeBoard,
    setPr,
    report,
  }
}

test("train #1696: short-only review holds the merged PR across restart; exact independent review reconciles after cleanup", async t => {
  const k = await setupKitchen(t, { verifyClaim: async () => true })
  const orderId = "bl-lazysail-backlog-1419"
  const taskId = `dispatch:${orderId}:n1`
  const plan = await k.headCall("pass_plan", { order: { id: orderId, nodes: [
    { id: "n1", station: "shop", source: "github:example/shop#1419", after: [], brief: "Fix tablet" },
  ] } })
  assert.equal(plan.ok, true, JSON.stringify(plan))
  const dispatch = await k.headCall("pass_dispatch", { proposalId: plan.proposalId })
  assert.equal(dispatch.ok, true, JSON.stringify(dispatch))
  await k.shopWorker.tick()
  const { sessionID, text } = k.shopCtx.__test.prompts.at(-1)
  assert.match(text, /preflight_verified/)
  assert.match(text, /VERDICT: PASS only when nothing must change before merge, otherwise VERDICT: CHANGES_REQUESTED/)
  const dispatchTask = (await k.pass.read()).tasks.find(t => t.id === taskId)
  assert.ok(dispatchTask.result.dispatchAt < dispatchTask.result.sentAt)
  const head = "9d2ac7b0809e2ee35937c0cf60a96fc1a8adb0af"
  Object.assign(k.ref, { head, number: 1696 })
  const report = (outcome = "done", ref = k.ref) => k.report(taskId, sessionID, outcome, `REVIEWED_HEAD: ${head}\nVERDICT: PASS`, ref)
  assert.equal((await report("pr-open")).ok, true)
  k.setPr()
  const missing = await report()
  assert.deepEqual(missing.reconcile.reasons, ["missing-review-evidence"])
  assert.match(missing.nextAction, /Do not fail the order.*cook-reviewer.*VERDICT: CHANGES_REQUESTED/s)
  const { child, final } = await reviewHead(k.shopCtx, sessionID, head, k.now())
  final.content[0].text = "**Acceptance Criteria Check**\nI reviewed clean commit `9d2ac7b0` against `main`.\nVERDICT: PASS"
  const workdir = path.join(k.sb.kitchenHome, "worktrees", "shop", "1419")
  k.shopCtx.__test.sessionHistory.get(child.id).unshift(
    { type: "user", content: [{ type: "text", text: "Review 9d2ac7b" }] },
    { type: "assistant", agent: "cook-reviewer", finish: "tool-calls", content: [
      { type: "tool", name: "shell", state: { status: "completed",
        input: { workdir, command: "git status; git log -1 --oneline; git diff --stat main...HEAD; gh issue view 1419 -R patrick-leb/lazysail --json title,body; rg -n ..." },
        content: [{ type: "text", text: "On branch chef/wayfarers-path/1419\nnothing to commit, working tree clean\n9d2ac7b0 fix(tablet): ..." }] } },
    ] })
  assert.deepEqual((await report()).reconcile.reasons, ["review-full-head-required"])
  const board = path.join(k.sb.kitchenHome, "state", "shop", "board.json")
  fs.mkdirSync(path.dirname(board), { recursive: true })
  fs.writeFileSync(board, JSON.stringify({ stationId: "shop", active: {}, history: [
    { ticket: "1419", state: "MERGED", headSha: "b".repeat(40), internalReviewVerdict: "PASS" },
  ] }))
  k.setPr({ state: "merged", mergeSha: "e0fba663" + "0".repeat(32), mergeable: false })
  const refused = await report()
  assert.equal(refused.reconciliation, "landed-reconciliation")
  assert.match(refused.nextAction, /Already merged.*REVIEWED_HEAD/s)
  const { state, worker } = await k.restart()
  assert.equal((await report("failed", null)).reason, "landed-reconciliation")
  assert.equal((await report("done", { ...k.ref, number: 2 })).reason, "landed-reconciliation")
  for (const action of ["retry", "cancel"]) {
    assert.equal((await k.headCall("pass_recover", { orderId, nodeId: "n1", action, reason: "stalled" })).reason, "landed-reconciliation")
  }
  const stats = await followThroughTick({ ctx: k.shopCtx, pass: k.pass, state, worker, now: k.now,
    deps: {}, readActivity: async () => ({ lastAt: 0 }) })
  assert.deepEqual(stats.actions, [])
  const status = await k.headCall("pass_status", { orderId })
  assert.equal(status.tasks.find(x => x.id === taskId).report.outcome, "landed-reconciliation")
  const fresh = await reviewHead(k.shopCtx, sessionID, head, k.now())
  fresh.final.content[0].text = "**Acceptance Criteria Check:** PASS\nNo changes required.\nTests pass after restart.\n" + fresh.final.content[0].text
  await k.restart()
  const done = await report()
  assert.equal(done.ok, true, JSON.stringify(done))
  const delivery = (await k.pass.read()).records.find(r => r.space === "delivery" && r.key === taskId)
  assert.equal(delivery.data.evidence.review.sessionID, fresh.child.id)
  assert.equal(delivery.data.evidence.review.head, head)
})

test("ticket preflight rechecks later decisions and accepts exact proof after train cleanup and reboot", async t => {
  const k = await setupKitchen(t, { verifyClaim: async () => true })
  const order = { id: "train", nodes: [
    { id: "n1", station: "shop", source: "github:example/shop#42", after: [], brief: "Fix tablet" },
  ] }
  const plan = await k.headCall("pass_plan", { order })
  assert.equal((await k.headCall("pass_dispatch", { proposalId: plan.proposalId })).ok, true)
  await k.shopWorker.tick()
  const { sessionID } = k.shopCtx.__test.prompts.at(-1)
  const done = () => k.report("dispatch:train:n1", sessionID, "done", "Ready")
  k.setPr()
  await reviewHead(k.shopCtx, sessionID, k.ref.head, k.now())
  const preflight = await done()
  assert.equal(preflight.reason, "preflight_verified")
  assert.match(preflight.nextAction, /does not authorize landing.*the project's own commit and title rule \(.*AGENTS\.md.*if none, type\(scope\): summary\)/)
  const malformed = await reviewHead(k.shopCtx, sessionID, k.ref.head, k.now())
  malformed.final.content[0].text = "VERDICT: CHANGES_REQUESTED"
  assert.deepEqual((await done()).reconcile.reasons, ["review-full-head-required"])
  await reviewHead(k.shopCtx, sessionID, k.ref.head, k.now())
  assert.equal((await done()).reason, "preflight_verified")
  const newer = await reviewHead(k.shopCtx, sessionID, k.ref.head, k.now())
  newer.final.content[0].text = `REVIEWED_HEAD: ${k.ref.head}\nVERDICT: CHANGES_REQUESTED`
  const rejected = await done()
  assert.deepEqual(rejected.reconcile, { action: "fix", reasons: ["internal-review-changes-requested"] })
  assert.match(rejected.nextAction, /Address the requested changes first/)
  await reviewHead(k.shopCtx, sessionID, k.ref.head, k.now())
  assert.equal((await done()).reason, "preflight_verified")
  await k.restart()
  k.setPr({ state: "merged", mergeSha: "c".repeat(40), mergeable: false })
  assert.equal((await done()).ok, true)
})

test("typed landing on pass_plan narrows monotonically and never broadens a pull-request station", async (t) => {
  const kMerge = await setupKitchen(t, { landing: "merge" })
  const explicitPlan = await kMerge.headCall("pass_plan", {
    order: {
      id: "typed-pr",
      nodes: [{ id: "n1", station: "shop", mode: "build", landing: "pull-request", after: [], brief: "Implement feature with explicit PR-only landing." }],
    },
  })
  assert.equal(explicitPlan.ok, true)
  assert.equal((await kMerge.headCall("pass_dispatch", { proposalId: explicitPlan.proposalId })).ok, true)
  const snap = await kMerge.pass.read()
  const rec = snap.records.find((r) => r.space === LANDING_SPACE && r.key === landingKey("typed-pr", "n1"))
  assert.equal(rec.data.landing, "pull-request")
  assert.equal(rec.data.requestedLanding, "pull-request")

  const kPr = await setupKitchen(t, { landing: "pull-request" })
  const broaden = await kPr.headCall("pass_plan", {
    product: "Shop",
    areas: ["main"],
    orderId: "no-broaden",
    brief: "Try requesting merge on a pull-request station",
    mode: "build",
    landing: "merge",
  })
  assert.equal(broaden.ok, true)
  assert.equal((await kPr.headCall("pass_dispatch", { proposalId: broaden.proposalId })).ok, true)
  const prRec = (await kPr.pass.read()).records.find((r) => r.space === LANDING_SPACE && r.key === landingKey("no-broaden", "n1"))
  assert.equal(prRec.data.landing, "pull-request")
  assert.equal(prRec.data.requestedLanding, "merge")

  const mismatch = await kPr.headCall("pass_plan", {
    order: {
      id: "bad-mode",
      nodes: [{ id: "n1", station: "shop", source: "github:example/shop#9", mode: "report", after: [], brief: "Mismatch" }],
    },
  })
  assert.equal(mismatch.ok, false)
  assert.equal(mismatch.reason, "node_mode_source_mismatch")
})

test("dispatch-time pull-request or PR-only brief stays pull-request even after station switches to merge", async (t) => {
  // Case A: dispatched when station is pull-request, switched to merge BEFORE prompt & pass_report
  const k1 = await setupKitchen(t, { landing: "pull-request" })
  const p1 = await k1.headCall("pass_plan", {
    product: "Shop",
    areas: ["main"],
    orderId: "o1",
    brief: "Implement feature A.",
    mode: "build",
  })
  assert.equal((await k1.headCall("pass_dispatch", { proposalId: p1.proposalId })).ok, true)
  assert.equal((await k1.setLanding("merge")).ok, true)

  await k1.shopWorker.tick()
  const prompt1 = k1.shopCtx.__test.prompts.at(-1)
  assert.match(prompt1.text, /Never merge this PR/)
  assert.doesNotMatch(prompt1.text, /ready_to_land/)

  k1.writeBoard("o1", "n1")
  await reviewHead(k1.shopCtx, prompt1.sessionID, k1.ref.head, k1.now())
  k1.setPr()
  const done1 = await k1.report("dispatch:o1:n1", prompt1.sessionID, "done", "PR ready for human merge")
  assert.equal(done1.ok, true, JSON.stringify(done1))
  assert.equal(done1.finished, true)

  // Case B: dispatched when station is merge WITH explicit typed landing: "pull-request"
  const k2 = await setupKitchen(t, { landing: "merge" })
  const p2 = await k2.headCall("pass_plan", {
    product: "Shop",
    areas: ["main"],
    orderId: "o2",
    brief: "Implement feature B.",
    mode: "build",
    landing: "pull-request",
  })
  assert.equal((await k2.headCall("pass_dispatch", { proposalId: p2.proposalId })).ok, true)
  await k2.shopWorker.tick()
  const prompt2 = k2.shopCtx.__test.prompts.at(-1)
  assert.match(prompt2.text, /Never merge this PR/)
  assert.doesNotMatch(prompt2.text, /ready_to_land/)

  k2.writeBoard("o2", "n1")
  await reviewHead(k2.shopCtx, prompt2.sessionID, k2.ref.head, k2.now())
  k2.setPr()
  const done2 = await k2.report("dispatch:o2:n1", prompt2.sessionID, "done", "Checked PR ready")
  assert.equal(done2.ok, true, JSON.stringify(done2))
  assert.equal(done2.finished, true)
})

test("later restriction narrows dispatch-time merge to pull-request", async (t) => {
  const k = await setupKitchen(t, { landing: "merge" })
  const plan = await k.headCall("pass_plan", {
    product: "Shop",
    areas: ["main"],
    orderId: "o-narrow",
    brief: "Fix bug with no merge conflicts.",
    mode: "build",
  })
  assert.equal((await k.headCall("pass_dispatch", { proposalId: plan.proposalId })).ok, true)
  await k.shopWorker.tick()
  const prompt = k.shopCtx.__test.prompts.at(-1)
  // Brief said "no merge conflicts", so prompt allowed landing while station was "merge".
  assert.match(prompt.text, /Never land before that answer/)

  // Now operator switches station to pull-request BEFORE pass_report(done).
  assert.equal((await k.setLanding("pull-request")).ok, true)
  k.writeBoard("o-narrow", "n1")
  await reviewHead(k.shopCtx, prompt.sessionID, k.ref.head, k.now())
  k.setPr()
  const done = await k.report("dispatch:o-narrow:n1", prompt.sessionID, "done", "PR ready")
  assert.equal(done.ok, true, JSON.stringify(done))
  assert.equal(done.finished, true)
  const snap = await k.pass.read()
  const delRec = snap.records.find((r) => r.space === "delivery" && r.key === "dispatch:o-narrow:n1")
  assert.equal(delRec.data.evidence.effectiveLanding, "pull-request")
})

test("legacy pre-binding order without landing record fails closed to pull-request", async (t) => {
  const k = await setupKitchen(t, { landing: "merge" })
  for (const [orderId, brief] of [
    ["leg1", "Deliver this change"],
    ["leg2", "Checked PR only; do not merge"],
  ]) {
    const order = {
      id: orderId,
      nodes: [{ id: "n1", station: "shop", source: `build:${orderId}:n1`, after: [], brief }],
    }
    assert.ok((await k.pass.apply({ type: "submit", id: `submit:${orderId}`, now: k.now(), order })).ok)
    assert.ok(
      (await k.pass.apply({ type: "reserve", id: `slot:${orderId}:n1`, now: k.now(), orderId, nodeId: "n1", limit: 2, occupied: [] })).ok,
    )
    const lease = await k.pass.apply({ type: "lease", id: `lease:${orderId}`, now: k.now(), kind: "station", target: "shop", worker: "w", ttl: 60_000 })
    assert.ok(lease.ok)
    const session = await k.shopCtx.session.create({ title: `escoffier:shop:${orderId}`, agent: "chef-de-partie" })
    assert.ok(
      (await k.pass.apply({
        type: "put",
        id: `bind:${orderId}`,
        now: k.now(),
        space: "binding",
        key: `shop:${orderId}`,
        version: 0,
        data: {
          status: "ready",
          profile: "home",
          root: k.shopDir,
          agent: "chef-de-partie",
          sessionID: session.id,
        },
      })).ok,
    )
    assert.ok(
      (await k.pass.apply({
        type: "put",
        id: `ticket:${orderId}`,
        now: k.now(),
        space: "ticket",
        key: `shop:${orderId}-n1`,
        version: 0,
        data: { source: `build:${orderId}:n1` },
      })).ok,
    )
    assert.ok(
      (await k.pass.apply({
        type: "settle",
        id: `sent:${orderId}`,
        now: k.now(),
        taskId: lease.value.id,
        fence: lease.value.fence,
        state: "sent",
        due: null,
        result: { sessionID: session.id },
      })).ok,
    )

    k.writeBoard(orderId, "n1")
    await reviewHead(k.shopCtx, session.id, k.ref.head, k.now())
    k.setPr()
    const res = await k.report(`dispatch:${orderId}:n1`, session.id, "done", "Legacy PR done")
    assert.equal(res.ok, true, `${orderId}: ${JSON.stringify(res)}`)
    const snap = await k.pass.read()
    const delRec = snap.records.find((r) => r.space === "delivery" && r.key === `dispatch:${orderId}:n1`)
    assert.equal(delRec.data.evidence.effectiveLanding, "pull-request")
    assert.equal(delRec.data.evidence.landingSource, "legacy")
  }

  // Unit assertion as well
  assert.deepEqual(
    computeEffectiveLanding({ manifest: { landing: "merge", profile: "home" }, boundRecord: null }),
    { landing: "pull-request", source: "legacy", boundLanding: "pull-request", currentLanding: "merge" },
  )
})

test("confirmed merge without receipt holds immediately until the matching receipt arrives", async t => {
  const k = await setupKitchen(t)
  const orderId = "receipt"
  const plan = await k.headCall("pass_plan", { product: "Shop", areas: ["main"], orderId, mode: "build", brief: "Fix tablet" })
  assert.equal((await k.headCall("pass_dispatch", { proposalId: plan.proposalId })).ok, true)
  await k.shopWorker.tick()
  const { sessionID } = k.shopCtx.__test.prompts.at(-1)
  await reviewHead(k.shopCtx, sessionID, k.ref.head, k.now())
  const report = (outcome = "done", ref = k.ref) => k.report("dispatch:receipt:n1", sessionID, outcome, "Report", ref)
  const merged = { state: "merged", mergeable: false, mergeSha: null }
  const taskId = "dispatch:receipt:n1"
  const issue = { repo: "example/shop", number: 42, url: "https://github.com/example/shop/issues/42" }
  assert.ok((await k.pass.apply({
    type: "put", id: "refusal", now: k.now(), space: "delivery", key: taskId, version: 0,
    data: { taskId, stationId: "shop", source: "build:receipt:n1", outcome: "verification-refused",
      ticket: { status: "refused", issue } },
  })).ok)
  const receipt = async () => (await k.pass.read()).records.find(r => r.space === "delivery" && r.key === taskId).data
  k.setPr(merged)
  const refused = await report()
  assert.equal(refused.ok, false)
  assert.equal(refused.reconciliation, "landed-reconciliation")
  assert.deepEqual(refused.reconcile.reasons, ["missing-merge-receipt"])
  assert.deepEqual((await receipt()).ticketIssue, issue)
  await k.restart()
  assert.equal((await report("failed", null)).reason, "landed-reconciliation")
  const retry = await k.headCall("pass_recover", { orderId, nodeId: "n1", action: "retry", reason: "missing receipt" })
  assert.equal(retry.reason, "landed-reconciliation")
  k.setPr({ ...merged, head: "b".repeat(40) })
  assert.equal((await report()).reason, "landed-reconciliation")
  const mergeSha = "c".repeat(40)
  k.setPr({ ...merged, mergeSha, ci: "failed" })
  assert.deepEqual((await report()).reconcile.reasons, ["ci-not-passed:failed"])
  k.setPr({ ...merged, mergeSha: "d".repeat(40) })
  assert.equal((await report()).reason, "landed-reconciliation")
  k.setPr({ ...merged, mergeSha })
  const accepted = await report()
  assert.equal(accepted.ok, true)
  assert.equal(accepted.reconciliation.mergeSha, mergeSha)
  assert.deepEqual((await receipt()).ticketIssue, issue)
})

test("archived sensitive-path approval after cleanup requires one exact archived entry and no active entry", async (t) => {
  const k = await setupKitchen(t)
  const plan = await k.headCall("pass_plan", {
    product: "Shop", areas: ["main"], orderId: "archive", brief: "Build feature", mode: "build",
  })
  assert.equal((await k.headCall("pass_dispatch", { proposalId: plan.proposalId })).ok, true)
  await k.shopWorker.tick()
  const sessionID = k.shopCtx.__test.prompts.at(-1).sessionID
  await reviewHead(k.shopCtx, sessionID, k.ref.head, k.now())
  const report = () => k.report("dispatch:archive:n1", sessionID, "done", "Cleaned up")
  k.writeBoard("archive", "n1")
  const ticket = "archive-n1"
  const board = JSON.parse(fs.readFileSync(k.boardPath))
  const entry = { ...board.active[ticket], ticket, state: "MERGED", pr: k.ref.number, humanApproved: true, sharedAudited: true }
  const merged = { state: "merged", mergeSha: "c".repeat(40), mergeable: false, files: ["src/auth/login.js"] }
  const write = (history, active = {}, stationId = "shop") =>
    fs.writeFileSync(k.boardPath, JSON.stringify({ stationId, active, history }))

  for (const [label, history, observation = merged, active, station] of [
    ["open", [entry], { files: ["src/shared/types.js"] }],
    ["wrong station", [entry], merged, {}, "elsewhere"],
    ["wrong entry station", [{ ...entry, stationId: "elsewhere" }]],
    ["wrong source", [{ ...entry, source: "build:other:n1" }]],
    ["wrong ticket", [{ ...entry, ticket: "other", source: "build:archive:n1" }]],
    ["wrong PR", [{ ...entry, pr: 13 }]],
    ["missing PR", [{ ...entry, pr: null }]],
    ["conflicting URL", [{ ...entry, prUrl: "https://github.com/example/shop/pull/13" }]],
    ["stale head", [{ ...entry, headSha: "b".repeat(40) }]],
    ["missing head", [{ ...entry, headSha: null }]],
    ["not merged", [{ ...entry, state: "FAILED" }]],
    ["not passed", [{ ...entry, internalReviewVerdict: "CHANGES_REQUESTED" }]],
    ["ambiguous", [entry, entry]],
    ["active veto", [entry], merged, { [ticket]: { ...entry, state: "ESCALATED", humanApproved: false } }],
    ["red CI", [entry], { ...merged, ci: "failed" }],
    ["unapproved sensitive", [{ ...entry, humanApproved: false }]],
  ]) {
    write(history, active, station)
    k.setPr(observation)
    const refused = await report()
    assert.equal(refused.ok, false, label)
  }

  write([entry])
  k.setPr(merged)
  fs.mkdirSync(entry.worktreePath, { recursive: true })
  assert.equal((await report()).ok, false, "archived approval cannot override an orphan checkout")
  fs.rmdirSync(entry.worktreePath)
  const done = await report()
  assert.equal(done.ok, true, JSON.stringify(done))
  assert.equal(done.reconciliation.action, "external-merge")
  assert.deepEqual(JSON.parse(fs.readFileSync(k.boardPath)).active, {})
})

for (const [flag, file, reason] of [
  ["humanApproved", "src/auth/login.js", "sensitive-paths-unapproved"],
  ["sharedAudited", "src/shared/types.js", "shared-paths-unaudited"],
]) {
  test(`archived ${flag} must be literal true for merged delivery`, async (t) => {
    const k = await setupKitchen(t)
    const plan = await k.headCall("pass_plan", {
      product: "Shop", areas: ["main"], orderId: "flags", brief: "Build feature", mode: "build",
    })
    assert.equal((await k.headCall("pass_dispatch", { proposalId: plan.proposalId })).ok, true)
    await k.shopWorker.tick()
    const sessionID = k.shopCtx.__test.prompts.at(-1).sessionID
    await reviewHead(k.shopCtx, sessionID, k.ref.head, k.now())
    k.setPr({ state: "merged", mergeSha: "c".repeat(40), files: [file] })
    const report = (value) => {
      const entry = {
        ticket: "flags-n1", state: "MERGED", pr: k.ref.number, headSha: k.ref.head,
        internalReviewVerdict: "PASS", [flag]: value,
      }
      fs.mkdirSync(path.dirname(k.boardPath), { recursive: true })
      fs.writeFileSync(k.boardPath, JSON.stringify({ stationId: "shop", active: {}, history: [entry] }))
      return k.report("dispatch:flags:n1", sessionID, "done", "Cleaned up")
    }
    for (const value of ["false", "true", 1, {}, []]) {
      const refused = await report(value)
      assert.equal(refused.reason, "delivery_not_verified", JSON.stringify(refused))
      assert.deepEqual(refused.reconcile.reasons, [`${reason}:${file}`])
    }
    assert.equal((await report(true)).ok, true)
  })
}
test("externally merged squash PR requires strict verification and only then unlocks downstream node", async (t) => {
  const k = await setupKitchen(t, { landing: "pull-request" })
  const order = {
    id: "ext1",
    nodes: [
      { id: "n1", station: "shop", source: "build:ext1:n1", after: [], brief: "PR 1" },
      { id: "n2", station: "shop", source: "direct:ext1:n2", after: ["n1"], brief: "Follow up" },
    ],
  }
  const plan = await k.headCall("pass_plan", { order })
  assert.equal((await k.headCall("pass_dispatch", { proposalId: plan.proposalId })).ok, true)
  await k.shopWorker.tick()
  const sessionID = k.shopCtx.__test.prompts.at(-1).sessionID
  const squashSha = "c".repeat(40)
  const merged = { state: "merged", mergeSha: squashSha, mergeable: false }

  const refusedCases = [
    ["wrong base", () => { k.writeBoard("ext1", "n1"); k.setPr({ ...merged, base: "develop" }) }],
    ["wrong repo", () => { k.writeBoard("ext1", "n1"); k.setPr({ ...merged, repo: "other/shop" }) }],
    ["wrong head", () => { k.writeBoard("ext1", "n1"); k.setPr(merged) }, { ...k.ref, head: "b".repeat(40) }],
    ["ESCALATED board state", () => { k.writeBoard("ext1", "n1", { state: "ESCALATED" }); k.setPr(merged) }],
    ["non-PASS review", () => { k.writeBoard("ext1", "n1", { internalReviewVerdict: "CHANGES_REQUESTED" }); k.setPr(merged) }],
    ["red CI", () => { k.writeBoard("ext1", "n1"); k.setPr({ ...merged, ci: "failed" }) }],
    ["unapproved sensitive path", () => { k.writeBoard("ext1", "n1"); k.setPr({ ...merged, files: ["src/auth/login.js"] }) }],
    ["truncated forge evidence", () => { k.writeBoard("ext1", "n1"); k.setPr({ ...merged, complete: false }) }],
  ]

  await reviewHead(k.shopCtx, sessionID, k.ref.head, k.now())
  for (const [label, arrange, reported] of refusedCases) {
    arrange()
    const bad = await k.report("dispatch:ext1:n1", sessionID, "done", "Attempt", reported)
    assert.equal(bad.ok, false, label)
    assert.equal(bad.reason, "delivery_not_verified", label)
    const snap = await k.pass.read()
    assert.equal(snap.orders.find((o) => o.id === "ext1").nodes.find((n) => n.id === "n2").state, "waiting", label)
  }

  // Now clear ESCALATED / present valid PASS + green CI + clean files + squash mergeSha
  k.writeBoard("ext1", "n1", { state: "PR_OPEN", internalReviewVerdict: "PASS", headSha: k.ref.head })
  k.setPr(merged)
  const ok = await k.report("dispatch:ext1:n1", sessionID, "done", "Verified squash merge")
  assert.equal(ok.ok, true, JSON.stringify(ok))
  assert.deepEqual(ok.reconciliation, {
    observedState: "merged",
    action: "external-merge",
    mergeSha: squashSha,
    mergeKind: "merge-or-squash",
    effectiveLanding: "pull-request",
    landingSource: "bound",
  })

  const snap = await k.pass.read()
  const delRec = snap.records.find((r) => r.space === "delivery" && r.key === "dispatch:ext1:n1")
  assert.equal(delRec.data.evidence.mergeSha, squashSha)
  assert.equal(delRec.data.evidence.mergeKind, "merge-or-squash")
  assert.equal(delRec.data.evidence.effectiveLanding, "pull-request")
  assert.equal(delRec.data.evidence.landingSource, "bound")

  // Downstream node is only admitted after verified done
  const admission = await k.shopWorker.admitWaitingNodes()
  assert.equal(admission.admitted.some((a) => a.orderId === "ext1" && a.nodeId === "n2"), true)
})

test("idempotent repeated pr-open and done succeed while conflicting repeats return conflict", async (t) => {
  const k = await setupKitchen(t, { landing: "pull-request" })
  const plan = await k.headCall("pass_plan", {
    product: "Shop",
    areas: ["main"],
    orderId: "idem1",
    brief: "Implement idempotent test",
    mode: "build",
  })
  assert.equal((await k.headCall("pass_dispatch", { proposalId: plan.proposalId })).ok, true)
  await k.shopWorker.tick()
  const sessionID = k.shopCtx.__test.prompts.at(-1).sessionID

  // Non-terminal checkpoint replay
  const cp1 = await k.report("dispatch:idem1:n1", sessionID, "pr-open", "PR opened")
  assert.equal(cp1.ok, true)
  assert.equal(cp1.finished, false)
  const cp2 = await k.report("dispatch:idem1:n1", sessionID, "pr-open", "PR opened")
  assert.equal(cp2.ok, true)
  assert.equal(cp2.idempotent, true)
  assert.equal(cp2.finished, false)
  const cpConflict = await k.report("dispatch:idem1:n1", sessionID, "pr-open", "Different summary")
  assert.equal(cpConflict.ok, false)
  assert.equal(cpConflict.code, "conflict")
  assert.equal(cpConflict.reason, "delivery_checkpoint_already_recorded")

  // Terminal replay (after task is already done)
  k.writeBoard("idem1", "n1")
  await reviewHead(k.shopCtx, sessionID, k.ref.head, k.now())
  k.setPr()
  const d1 = await k.report("dispatch:idem1:n1", sessionID, "done", "Done cleanly")
  assert.equal(d1.ok, true)
  assert.equal(d1.finished, true)
  const d2 = await k.report("dispatch:idem1:n1", sessionID, "done", "Done cleanly")
  assert.equal(d2.ok, true)
  assert.equal(d2.idempotent, true)
  assert.equal(d2.finished, true)
  const dConflict = await k.report("dispatch:idem1:n1", sessionID, "done", "Other summary")
  assert.equal(dConflict.ok, false)
  assert.equal(dConflict.code, "conflict")
  const dOutcomeConflict = await k.report("dispatch:idem1:n1", sessionID, "failed", "Done cleanly")
  assert.equal(dOutcomeConflict.ok, false)
  assert.equal(dOutcomeConflict.code, "conflict")
  const dRefConflict = await k.report("dispatch:idem1:n1", sessionID, "done", "Done cleanly", { ...k.ref, head: "e".repeat(40) })
  assert.equal(dRefConflict.ok, false)
  assert.equal(dRefConflict.code, "conflict")

  // Terminal replay still succeeds after slot release (`held: false`)
  assert.ok((await k.pass.apply({ type: "release", id: "rel:idem1:n1", now: k.now(), orderId: "idem1", nodeId: "n1" })).ok)
  const dAfterRelease = await k.report("dispatch:idem1:n1", sessionID, "done", "Done cleanly")
  assert.equal(dAfterRelease.ok, true)
  assert.equal(dAfterRelease.idempotent, true)
  assert.equal(dAfterRelease.finished, true)
  assert.equal(dAfterRelease.held, false)
})

test("terminal replay against superseded attempt #1 is refused and retry #2 keeps original bound landing", async (t) => {
  const k = await setupKitchen(t, { landing: "pull-request" })
  const plan = await k.headCall("pass_plan", {
    product: "Shop",
    areas: ["main"],
    orderId: "ret1",
    brief: "Implement retry test",
    mode: "build",
  })
  assert.equal((await k.headCall("pass_dispatch", { proposalId: plan.proposalId })).ok, true)
  await k.shopWorker.tick()
  const sessionID = k.shopCtx.__test.prompts.at(-1).sessionID

  // Complete attempt #1 as failed, release slot, and retry as attempt #2
  const f1 = await k.report("dispatch:ret1:n1", sessionID, "failed", "First attempt failed", null)
  assert.equal(f1.ok, true)
  assert.ok((await k.pass.apply({ type: "release", id: "rel:ret1:n1", now: k.now(), orderId: "ret1", nodeId: "n1" })).ok)
  const snapBefore = await k.pass.read()
  assert.ok(
    (await k.pass.apply({
      type: "retry",
      id: "retry:ret1:n1",
      now: k.now(),
      orderId: "ret1",
      nodeId: "n1",
      rev: snapBefore.rev,
      rebind: false,
      reason: "Retry after transient error",
    })).ok,
  )

  // Replay against superseded attempt #1 must be refused
  const replaySuperseded = await k.report("dispatch:ret1:n1", sessionID, "failed", "First attempt failed", null)
  assert.equal(replaySuperseded.ok, false)
  assert.equal(replaySuperseded.code, "conflict")
  assert.equal(replaySuperseded.reason, "dispatch_already_terminal")

  // Switch station to merge before attempt #2 runs -> attempt #2 must still stay pull-request
  assert.equal((await k.setLanding("merge")).ok, true)
  await k.shopWorker.admitWaitingNodes()
  await k.shopWorker.tick()
  const prompt2 = k.shopCtx.__test.prompts.at(-1)
  assert.match(prompt2.text, /Never merge this PR/)
  assert.doesNotMatch(prompt2.text, /ready_to_land/)

  k.writeBoard("ret1", "n1")
  await reviewHead(k.shopCtx, prompt2.sessionID, k.ref.head, k.now())
  k.setPr()
  const done2 = await k.report("dispatch:ret1:n1#2", prompt2.sessionID, "done", "Attempt 2 PR ready")
  assert.equal(done2.ok, true, JSON.stringify(done2))
  const snapAfter = await k.pass.read()
  const delRec = snapAfter.records.find((r) => r.space === "delivery" && r.key === "dispatch:ret1:n1#2")
  assert.equal(delRec.data.evidence.effectiveLanding, "pull-request")
  assert.equal(delRec.data.evidence.landingSource, "bound")
})

test("pass_dispatch landing write failure emits warning and prompt fails closed when origin exists without landing", async (t) => {
  let failLandingPut = true
  const k = await setupKitchen(t, {
    landing: "merge",
    wrapPass: (raw) => ({
      read: () => raw.read(),
      close: () => raw.close(),
      apply: (cmd) => {
        if (failLandingPut && cmd?.type === "put" && cmd.space === LANDING_SPACE) {
          return Promise.resolve({ ok: false, code: "storage_error" })
        }
        return raw.apply(cmd)
      },
    }),
  })
  const plan = await k.headCall("pass_plan", {
    product: "Shop",
    areas: ["main"],
    orderId: "failbind1",
    brief: "Deliver change",
    mode: "build",
  })
  const disp = await k.headCall("pass_dispatch", { proposalId: plan.proposalId })
  assert.equal(disp.ok, true)
  assert.ok(Array.isArray(disp.landingBindingWarnings) && disp.landingBindingWarnings.length === 1)
  assert.equal(disp.landingBindingWarnings[0].nodeId, "n1")
  assert.equal(disp.landingBindingWarnings[0].reason, "landing_store_failed")

  // Even after landing writes start succeeding again, origin exists without landing -> prompt must NOT broaden to merge
  failLandingPut = false
  await k.shopWorker.tick()
  const prompt = k.shopCtx.__test.prompts.at(-1)
  assert.match(prompt.text, /Never merge this PR/)
  assert.doesNotMatch(prompt.text, /ready_to_land/)

  k.writeBoard("failbind1", "n1")
  await reviewHead(k.shopCtx, prompt.sessionID, k.ref.head, k.now())
  k.setPr()
  const done = await k.report("dispatch:failbind1:n1", prompt.sessionID, "done", "Closed safely")
  assert.equal(done.ok, true, JSON.stringify(done))
  const snap = await k.pass.read()
  assert.equal(snap.records.find((r) => r.space === LANDING_SPACE && r.key === landingKey("failbind1", "n1")), undefined)
  const delRec = snap.records.find((r) => r.space === "delivery" && r.key === "dispatch:failbind1:n1")
  assert.equal(delRec.data.evidence.effectiveLanding, "pull-request")
  assert.equal(delRec.data.evidence.landingSource, "legacy")
})

test("exact non-terminal claimed replay succeeds even when tracker verification fails", async (t) => {
  let claimCalls = 0
  let claimOk = true
  const k = await setupKitchen(t, {
    landing: "pull-request",
    verifyClaim: async () => {
      claimCalls++
      return claimOk
    },
  })
  const order = {
    id: "clm1",
    nodes: [{ id: "n1", station: "shop", source: "github:example/shop#42", after: [], brief: "Fix issue 42" }],
  }
  const plan = await k.headCall("pass_plan", { order })
  assert.equal((await k.headCall("pass_dispatch", { proposalId: plan.proposalId })).ok, true)
  await k.shopWorker.tick()
  const sessionID = k.shopCtx.__test.prompts.at(-1).sessionID

  const first = await k.report("dispatch:clm1:n1", sessionID, "claimed", "Claimed issue 42", null)
  assert.equal(first.ok, true)
  assert.equal(claimCalls, 1)

  // Tracker starts failing transiently; exact replay must still short-circuit as idempotent
  claimOk = false
  const replay = await k.report("dispatch:clm1:n1", sessionID, "claimed", "Claimed issue 42", null)
  assert.equal(replay.ok, true)
  assert.equal(replay.idempotent, true)
  assert.equal(replay.finished, false)
  assert.equal(claimCalls, 1)

  // Mismatched claimed repeat still conflicts without calling verifyClaim
  const conflict = await k.report("dispatch:clm1:n1", sessionID, "claimed", "Different claim summary", null)
  assert.equal(conflict.ok, false)
  assert.equal(conflict.code, "conflict")
  assert.equal(conflict.reason, "delivery_checkpoint_already_recorded")
  assert.equal(claimCalls, 1)
})

test("recordNodeLanding is write-once and cannot broaden pull-request to merge", async (t) => {
  const sb = makeTempSandbox("escoffier-landing-wo-")
  const pass = await openPass({ file: path.join(sb.kitchenHome, "escoffier", "home", "pass.sqlite"), profile: "home" })
  t.after(async () => {
    await pass.close()
    sb.cleanup()
  })
  let ts = 1_700_000_000_000
  const now = () => (ts += 100)
  const node = { id: "n1", station: "shop", brief: "Ship it" }

  const first = await recordNodeLanding({
    pass,
    now,
    orderId: "wo1",
    node,
    manifest: { profile: "home", landing: "pull-request" },
    reason: "dispatch",
  })
  assert.equal(first.ok, true)
  assert.equal(first.existing, false)

  const second = await recordNodeLanding({
    pass,
    now,
    orderId: "wo1",
    node,
    manifest: { profile: "home", landing: "merge" },
    reason: "prompt",
  })
  assert.equal(second.ok, true)
  assert.equal(second.existing, true)

  const snap = await pass.read()
  const rec = snap.records.find((r) => r.space === LANDING_SPACE && r.key === landingKey("wo1", "n1"))
  assert.equal(rec.data.landing, "pull-request")
  assert.equal(
    computeEffectiveLanding({ manifest: { profile: "home", landing: "merge" }, brief: node.brief, boundRecord: rec }).landing,
    "pull-request",
  )
})
