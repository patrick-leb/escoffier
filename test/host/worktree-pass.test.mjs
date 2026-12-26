import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import { isValidSubject } from "../../.github/scripts/check-commit-titles.mjs"
import { WORKTREE_SPACE } from "../../src/host/constants.js"
import {
  cleanupHostWorktree,
  collectStationOccupancy,
  isSafeDisposableIgnored,
  prepareHostWorktree,
  saveDirtyWorktreeBranch,
  worktreeKey,
} from "../../src/host/board.js"
import { checkExternalMerges } from "../../src/host/supervisor.js"
import { createWorker } from "../../src/host/worker.js"
import { openPass } from "../../src/pass/index.js"
import * as product from "../../src/product/index.js"
import * as service from "../../src/service/index.js"
import { createFakeCtx, makeTempSandbox, reviewHead } from "./helpers.mjs"

function setupFixture(t) {
  const sb = makeTempSandbox("escoffier-wt-pass-")
  const repoRoot = path.join(fs.realpathSync(sb.base), "repo")
  fs.mkdirSync(repoRoot, { recursive: true })
  const dbDir = path.join(sb.kitchenHome, "escoffier", "home")
  fs.mkdirSync(dbDir, { recursive: true, mode: 0o700 })
  const stationReg = { id: "demo", root: repoRoot, forgeRepo: "org/demo", jiraSite: null, legacy: {} }
  const manifest = { id: "demo", sensitivePaths: ["secrets/"] }
  const policy = {
    ok: true,
    profile: "home",
    mode: "auto",
    canonicalDir: repoRoot,
    headRoot: repoRoot,
    isHeadLocation: true,
    dbPath: path.join(dbDir, "pass.sqlite"),
    stationsById: new Map([["demo", stationReg]]),
    manifestsById: new Map([["demo", manifest]]),
    activeLocalStationIds: new Set(["demo"]),
    jobs: [],
    localJobs: [],
  }
  t.after(() => sb.cleanup())
  return { sb, repoRoot, stationReg, manifest, policy }
}

test("Pass worktree record overrides legacy board.json; legacy fallback stays read-only", async (t) => {
  const { sb, stationReg } = setupFixture(t)
  const pass = await openPass({ file: path.join(sb.kitchenHome, "escoffier", "home", "pass.sqlite"), profile: "home" })
  t.after(() => pass.close())

  // 1. Legacy board.json fallback when NO Pass worktree record exists
  const legacyBoard = {
    stationId: "demo",
    active: { "7": { worktreePath: path.join(sb.kitchenHome, "worktrees", "demo", "7") } },
    history: [],
  }
  const occLegacy = collectStationOccupancy({
    stationReg,
    profile: "home",
    kitchenHome: sb.kitchenHome,
    records: [],
    readBoard: () => ({ ok: true, missing: false, board: legacyBoard }),
  })
  assert.equal(occLegacy.ok, true)
  assert.deepEqual(occLegacy.occupied, ["github:org/demo#7"])

  // 2. Once a Pass worktree record exists for that source and is cleaned, legacy board.json is IGNORED!
  await pass.apply({
    type: "put",
    id: "wt:cleaned:7",
    now: 100,
    space: WORKTREE_SPACE,
    key: worktreeKey("demo", "github:org/demo#7"),
    version: 0,
    data: {
      stationId: "demo",
      source: "github:org/demo#7",
      ticket: "7",
      worktreePath: path.join(sb.kitchenHome, "worktrees", "demo", "7"),
      state: "cleaned",
    },
  })
  const snap = await pass.read()
  const occPass = collectStationOccupancy({
    stationReg,
    profile: "home",
    kitchenHome: sb.kitchenHome,
    records: snap.records,
    readBoard: () => ({ ok: true, missing: false, board: legacyBoard }),
  })
  assert.equal(occPass.ok, true)
  assert.deepEqual(occPass.occupied, [])
})

test("safe cleanup removes ignored node_modules without --force and holds on .env", async (t) => {
  const { sb, stationReg, manifest } = setupFixture(t)
  const pass = await openPass({ file: path.join(sb.kitchenHome, "escoffier", "home", "pass.sqlite"), profile: "home" })
  t.after(() => pass.close())

  assert.equal(isSafeDisposableIgnored("node_modules/pkg/index.js"), true)
  assert.equal(isSafeDisposableIgnored(".env"), false)
  assert.equal(isSafeDisposableIgnored("apps/web/.env.local"), false)
  assert.equal(isSafeDisposableIgnored("secrets/key.pem", manifest.sensitivePaths), false)

  const gitCalls = []
  const removedDirs = []
  const wtPath = path.join(fs.realpathSync(sb.kitchenHome), "worktrees", "demo", "o1-n1")
  const prep = await prepareHostWorktree({
    pass,
    stationReg,
    orderId: "o1",
    nodeId: "n1",
    source: "build:o1:n1",
    ticket: "o1-n1",
    baseBranch: "main",
    kitchenHome: sb.kitchenHome,
    now: () => 10,
    runGit: async (args) => {
      gitCalls.push(args)
      if (args.includes("rev-parse")) return "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n"
      return ""
    },
  })
  assert.equal(prep.ok, true)
  assert.equal(prep.worktreePath, wtPath)
  fs.mkdirSync(path.join(wtPath, "node_modules"), { recursive: true })

  // Case A: `.env` in ignored files -> REFUSE cleanup, mark held, NEVER call git worktree remove
  const heldRes = await cleanupHostWorktree({
    pass,
    stationReg,
    worktreeRecord: prep.record,
    manifest,
    kitchenHome: sb.kitchenHome,
    now: () => 20,
    inspectWorktree: async () => ({
      verified: true,
      exists: true,
      canonicalPath: fs.realpathSync(wtPath),
      isSymlinkEscape: false,
      activeCooks: 0,
      branch: prep.branch,
      head: prep.head,
      trackedDirty: false,
      stagedDirty: false,
      untrackedFiles: [],
      ignoredFiles: ["node_modules/foo", ".env"],
    }),
    runGit: async (args) => { gitCalls.push(args); return "" },
    removeIgnoredDir: (dir) => { removedDirs.push(dir) },
  })
  assert.equal(heldRes.ok, false)
  assert.equal(heldRes.holdReason, "sensitive_ignored_file")
  assert.equal(removedDirs.length, 0)
  assert.equal(gitCalls.some((c) => c.includes("remove")), false)

  // Case B: only ignored `node_modules` -> remove dir, call `git worktree remove` WITHOUT `--force`, mark cleaned
  const snapAfterHold = await pass.read()
  const wtRec = snapAfterHold.records.find((r) => r.space === WORKTREE_SPACE)
  const cleanRes = await cleanupHostWorktree({
    pass,
    stationReg,
    worktreeRecord: wtRec,
    manifest,
    kitchenHome: sb.kitchenHome,
    now: () => 30,
    inspectWorktree: async () => ({
      verified: true,
      exists: true,
      canonicalPath: fs.realpathSync(wtPath),
      isSymlinkEscape: false,
      activeCooks: 0,
      branch: prep.branch,
      head: prep.head,
      trackedDirty: false,
      stagedDirty: false,
      untrackedFiles: [],
      ignoredFiles: ["node_modules/foo"],
    }),
    runGit: async (args) => { gitCalls.push(args); return "" },
    removeIgnoredDir: (dir) => { removedDirs.push(dir) },
  })
  assert.equal(cleanRes.ok, true)
  assert.equal(cleanRes.action, "cleanup")
  assert.deepEqual(removedDirs, [path.join(fs.realpathSync(wtPath), "node_modules")])
  const removeCall = gitCalls.find((c) => c.includes("remove"))
  assert.ok(removeCall)
  assert.equal(removeCall.includes("--force"), false)
  assert.equal(cleanRes.record.data.state, "cleaned")
})

test("held worktree refusal is idempotent (no hot-loop event writes) and unreadable board.json fails closed", async (t) => {
  const { sb, stationReg, manifest } = setupFixture(t)
  const pass = await openPass({ file: path.join(sb.kitchenHome, "escoffier", "home", "pass.sqlite"), profile: "home" })
  t.after(() => pass.close())

  const wtPath = path.join(fs.realpathSync(sb.kitchenHome), "worktrees", "demo", "held-loop")
  fs.mkdirSync(wtPath, { recursive: true })
  const rec = (await pass.apply({
    type: "put", id: "wt:held:1", now: 10, space: WORKTREE_SPACE, key: worktreeKey("demo", "build:h1:n1"), version: 0,
    data: { stationId: "demo", source: "build:h1:n1", ticket: "held-loop", worktreePath: wtPath, branch: "chef/demo/held-loop", head: "a".repeat(40), state: "held", holdReason: "sensitive_ignored_file" },
  })).value
  const revBefore = (await pass.read()).rev
  const refused = await cleanupHostWorktree({
    pass, stationReg, worktreeRecord: rec, manifest, kitchenHome: sb.kitchenHome, now: () => 20,
    inspectWorktree: async () => ({
      verified: true, exists: true, canonicalPath: fs.realpathSync(wtPath), isSymlinkEscape: false,
      activeCooks: 0, branch: rec.data.branch, head: rec.data.head,
      trackedDirty: false, stagedDirty: false, untrackedFiles: [], ignoredFiles: [".env"],
    }),
    runGit: async () => "",
  })
  assert.equal(refused.ok, false)
  assert.equal((await pass.read()).rev, revBefore)

  const unreadable = collectStationOccupancy({
    stationReg, profile: "home", kitchenHome: sb.kitchenHome, records: (await pass.read()).records,
    readBoard: () => ({ ok: false, reason: "unreadable_board_json", stationId: "demo" }),
  })
  assert.equal(unreadable.ok, false)
  assert.equal(unreadable.reason, "unreadable_board_json")
})

test("saveDirtyWorktreeBranch refuses sensitive files and commits/pushes safe failed work", async (t) => {
  const { sb, stationReg } = setupFixture(t)
  const pass = await openPass({ file: path.join(sb.kitchenHome, "escoffier", "home", "pass.sqlite"), profile: "home" })
  t.after(() => pass.close())

  const calls = []
  const rec = (await pass.apply({
    type: "put",
    id: "wt:dirty:1",
    now: 10,
    space: WORKTREE_SPACE,
    key: worktreeKey("demo", "build:o2:n1"),
    version: 0,
    data: {
      stationId: "demo",
      source: "build:o2:n1",
      ticket: "o2-n1",
      worktreePath: "/tmp/wt/o2-n1",
      branch: "chef/demo/o2-n1",
      state: "active",
    },
  })).value
  const secretRefused = await saveDirtyWorktreeBranch({
    pass,
    stationReg,
    worktreeRecord: rec,
    now: () => 15,
    runGit: async (args) => {
      if (args.includes("rev-parse")) return "chef/demo/o2-n1\n"
      if (args.includes("status")) return "?? .env.local\n"
      throw new Error("must never add/commit/push when sensitive file is dirty")
    },
  })
  assert.equal(secretRefused.ok, false)
  assert.equal(secretRefused.reason, "dirty_sensitive_file")

  const res = await saveDirtyWorktreeBranch({
    pass,
    stationReg,
    worktreeRecord: (await pass.read()).records.find((r) => r.space === WORKTREE_SPACE),
    now: () => 20,
    runGit: async (args) => {
      calls.push(args)
      if (args.includes("rev-parse")) return "chef/demo/o2-n1\n"
      if (args.includes("status")) return "M  src/foo.js\n"
      return ""
    },
  })
  assert.equal(res.ok, true)
  assert.equal(res.pushed, true)
  assert.equal(res.record.data.state, "held")
  assert.equal(res.record.data.savedBranch, "chef/demo/o2-n1")
  const commitArgs = calls.find((c) => c.includes("commit"))
  assert.equal(isValidSubject(commitArgs.at(-1)), true, "recovery commit subject follows the default rule")
  assert.equal(calls.some((c) => c.includes("push") && c.includes("chef/demo/o2-n1")), true)
})

test("PR #7 externally-merged scenario: open PR held -> merge detected -> clean worktree removed -> slot released", async (t) => {
  const { sb, policy, stationReg } = setupFixture(t)
  const pass = await openPass({ file: policy.dbPath, profile: "home" })
  t.after(() => pass.close())

  const sha = "1234567890abcdef1234567890abcdef12345678"
  const wtPath = path.join(fs.realpathSync(sb.kitchenHome), "worktrees", "demo", "7")
  fs.mkdirSync(wtPath, { recursive: true })
  const source = "github:org/demo#7"
  const ref = { forge: "github", repo: "org/demo", number: 7, base: "main", head: sha }

  // Submit, reserve, send, finish done (simulating PR #7 held waiting for merge)
  let ts = 1_700_000_000_000
  const now = () => ts
  await pass.apply({
    type: "submit", id: "sub:pr7", now: ts,
    order: { id: "pr7", nodes: [{ id: "n1", station: "demo", source, after: [], brief: "Fix scheduler" }] },
  })
  await pass.apply({ type: "reserve", id: "res:pr7", now: ts, orderId: "pr7", nodeId: "n1", limit: 1, occupied: [] })
  const leased = (await pass.apply({ type: "lease", id: "lease:pr7", now: ts, kind: "station", target: "demo", worker: "w1", ttl: 60_000 })).value
  const ctx = createFakeCtx({ directory: stationReg.root })
  const { id: sessionID } = await ctx.session.create({ agent: "chef-de-partie" })
  await pass.apply({ type: "put", id: "binding:pr7", now: ts, space: "binding", key: "demo:pr7", version: 0,
    data: { status: "ready", profile: "home", root: stationReg.root, agent: "chef-de-partie", sessionID } })
  await pass.apply({ type: "settle", id: "sent:pr7", now: ts, taskId: leased.id, fence: leased.fence, state: "sent", due: null, result: { sessionID } })
  await reviewHead(ctx, sessionID, sha, ts)
  await pass.apply({
    type: "batch", id: "done:pr7", now: ts,
    commands: [
      { type: "put", id: "del:pr7", now: ts, space: "delivery", key: leased.id, version: 0, data: { taskId: leased.id, stationId: "demo", source, outcome: "done", summary: "PR #7 open", ref, reportedAt: ts } },
      { type: "finish", id: "fin:pr7", now: ts, taskId: leased.id, state: "done", result: { outcome: "done", summary: "PR #7 open", ref } },
    ],
  })
  await pass.apply({
    type: "put", id: "wt:pr7", now: ts, space: WORKTREE_SPACE, key: worktreeKey("demo", source), version: 0,
    data: {
      stationId: "demo", orderId: "pr7", nodeId: "n1", source, ticket: "7",
      worktreePath: wtPath, branch: "chef/demo/7", head: sha, headSha: sha, pr: 7,
      internalReviewVerdict: "PASS", sharedAudited: true, humanApproved: false, state: "active",
    },
  })

  let prState = "open"
  const gitCalls = []
  const deps = {
    forgeRead: async (r) => ({
      forge: r.forge,
      repo: r.repo,
      number: r.number,
      base: r.base,
      head: sha,
      state: prState,
      mergeSha: prState === "merged" ? "fedcba9876543210fedcba9876543210fedcba98" : null,
      files: ["src/scheduler.js"],
      ci: "passed",
      approvals: 1,
      unresolved: 0,
      mergeable: true,
      complete: true,
    }),
    inspectWorktree: async (p) => {
      if (!fs.existsSync(p)) return { verified: true, exists: false, activeCooks: 0 }
      return {
        verified: true,
        exists: true,
        canonicalPath: fs.realpathSync(p),
        isSymlinkEscape: false,
        activeCooks: 0,
        branch: "chef/demo/7",
        head: sha,
        trackedDirty: false,
        stagedDirty: false,
        untrackedFiles: [],
        ignoredFiles: [],
      }
    },
    runGit: async (args) => {
      gitCalls.push(args)
      if (args.includes("remove")) fs.rmSync(wtPath, { recursive: true, force: true })
      return ""
    },
    listGitWorktrees: () => ({ ok: true, entries: [] }),
    readBoard: () => ({ ok: true, missing: true, board: { stationId: "demo", active: {}, history: [] } }),
  }

  const worker = createWorker({
    ctx: { location: { directory: stationReg.root } },
    pass,
    service,
    product,
    policy,
    state: { policy, settings: {}, enabledAgents: {}, verificationErrors: {} },
    now,
    kitchenHome: sb.kitchenHome,
    workerId: "w1",
    deps: { ...deps, disableTimer: true },
  })

  // 1. While PR #7 is open, checkExternalMerges keeps it held with backoff
  const firstCheck = await checkExternalMerges({ ctx, pass, product, state: { policy }, now, kitchenHome: sb.kitchenHome, deps, worker })
  assert.equal(firstCheck.merged, 0)
  assert.equal((await pass.read()).orders[0].nodes[0].held, true)

  // 2. External merge happens on GitHub; after 5 min backoff, checkExternalMerges detects merge, cleans worktree, releases slot!
  prState = "merged"
  ts += 5 * 60_000
  const secondCheck = await checkExternalMerges({ ctx, pass, product, state: { policy }, now, kitchenHome: sb.kitchenHome, deps, worker })
  assert.equal(secondCheck.merged, 1)

  const finalSnap = await pass.read()
  const wtAfter = finalSnap.records.find((r) => r.space === WORKTREE_SPACE)
  assert.equal(wtAfter.data.state, "cleaned")
  assert.equal(finalSnap.orders[0].nodes[0].held, false)
  const removeCall = gitCalls.find((c) => c.includes("remove"))
  assert.ok(removeCall)
  assert.equal(removeCall.includes("--force"), false)
})
