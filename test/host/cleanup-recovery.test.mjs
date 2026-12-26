import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import { openPass } from "../../src/pass/index.js"
import { start } from "../../src/host/index.js"
import { verifySafeForRelease } from "../../src/host/board.js"
import {
  createDemoManifest,
  createFakeCtx,
  makeTempSandbox,
  writePrivatePolicy,
  writeStationManifest,
} from "./helpers.mjs"

test("B+D cleanup: dirty, ignored, mismatched branch/head, or clean existing worktree blocks automatic release; direct no-tree releases safely", () => {
  const sb = makeTempSandbox()
  try {
    const repo = path.join(sb.base, "demo")
    const wtRoot = path.join(sb.kitchenHome, "worktrees")
    const treePath = path.join(wtRoot, "demo", "gh-42")
    fs.mkdirSync(repo, { recursive: true })
    fs.mkdirSync(treePath, { recursive: true })

    const stationReg = { id: "demo", root: fs.realpathSync(repo) }
    const boardEntry = { worktreePath: treePath, state: "MERGED" }

    // 1. Dirty or ignored files -> blocked
    const dirty = verifySafeForRelease({
      source: "github:example/demo#42",
      stationReg,
      boardEntry,
      expectedBranch: "feat/gh-42",
      expectedHead: "abc1234",
      kitchenHome: sb.kitchenHome,
      inspectGit: () => ({ branch: "feat/gh-42", head: "abc1234", dirtyLines: ["!! .env.local"] }),
    })
    assert.equal(dirty.ok, false)
    assert.equal(dirty.reason, "dirty_or_ignored_worktree")
    assert.equal(fs.existsSync(treePath), true, "worktree must NEVER be deleted")

    // 2. Mismatched branch -> blocked
    const badBranch = verifySafeForRelease({
      source: "github:example/demo#42",
      stationReg,
      boardEntry,
      expectedBranch: "feat/gh-42",
      expectedHead: "abc1234",
      kitchenHome: sb.kitchenHome,
      inspectGit: () => ({ branch: "main", head: "abc1234", dirtyLines: [] }),
    })
    assert.equal(badBranch.ok, false)
    assert.equal(badBranch.reason, "mismatched_worktree_branch")

    // 3. Clean tree still requires supervised non-forcing cleanup
    const cleanTree = verifySafeForRelease({
      source: "github:example/demo#42",
      stationReg,
      boardEntry,
      expectedBranch: "feat/gh-42",
      expectedHead: "abc1234",
      kitchenHome: sb.kitchenHome,
      inspectGit: () => ({ branch: "feat/gh-42", head: "abc1234", dirtyLines: [] }),
    })
    assert.equal(cleanTree.ok, false)
    assert.equal(cleanTree.reason, "supervised_cleanup_required")
    assert.equal(fs.existsSync(treePath), true, "clean tree preserved for supervised cleanup")

    // 4. Primary checkout path -> strictly forbidden
    const primary = verifySafeForRelease({
      source: "github:example/demo#42",
      stationReg,
      boardEntry: { worktreePath: repo },
      kitchenHome: sb.kitchenHome,
    })
    assert.equal(primary.ok, false)

    // 5. Direct report-only task with no board entry -> safe release allowed
    const directOk = verifySafeForRelease({
      source: "direct:o1:n1",
      stationReg,
      boardEntry: null,
      kitchenHome: sb.kitchenHome,
    })
    assert.equal(directOk.ok, true)
    assert.equal(directOk.mode, "direct_no_tree")
    const priorPr = verifySafeForRelease({
      source: "direct:o1:n1", stationReg, boardEntry: null, kitchenHome: sb.kitchenHome,
      failed: { hasPr: true }, deliveryRecord: { data: { hadPr: true } },
    })
    assert.equal(priorPr.ok, false)
    assert.equal(priorPr.reason, "pr_present")
    assert.equal(priorPr.needsSave, undefined)
    assert.equal(priorPr.needsReconciliation, true)
  } finally {
    sb.cleanup()
  }
})

test("B recovery: exact admission metadata resolves to sent; missing history stays uncertain", async () => {
  for (const mode of ["after-admit", "before-admit"]) {
    const sb = makeTempSandbox()
    let pass = null
    let cleanup = null
    try {
      const repo = path.join(sb.base, "demo")
      fs.mkdirSync(repo, { recursive: true })
      writeStationManifest(repo, ".opencode/stations/demo.json", createDemoManifest("demo", repo))
      writePrivatePolicy(sb.kitchenHome, "home", {
        version: 1,
        profile: "home",
        headRoot: repo,
        mode: "observe",
        memory: false,
        locations: [
          {
            root: repo,
            stations: [
              { id: "demo", manifest: ".opencode/stations/demo.json", forgeRepo: "example/demo", jiraSite: null, legacy: {} },
            ],
          },
        ],
        jobs: [],
        catalog: [],
        jiraReadTools: [],
        slack: { enabled: false, team: null, channels: [] },
      })

      pass = await openPass({
        file: path.join(sb.kitchenHome, "escoffier", "home", "pass.sqlite"),
        profile: "home",
      })
      let t = 1_700_000_000_000
      const now = () => (t += 100)

      const ctx = createFakeCtx({
        directory: repo,
        options: { profile: "home", stations: [".opencode/stations/demo.json"] },
        failPrompt: mode,
      })

      cleanup = await start(ctx, {
        pass,
        now,
        kitchenHome: sb.kitchenHome,
        disableTimer: true,
        disableEventLoop: true,
      })

      const order = {
        id: "o1",
        nodes: [{ id: "n1", station: "demo", source: "direct:o1:n1", after: [], brief: "Investigate" }],
      }
      assert.ok((await pass.apply({ type: "submit", id: "submit:o1", now: now(), order })).ok)
      assert.ok(
        (await pass.apply({ type: "reserve", id: "slot:o1:n1", now: now(), orderId: "o1", nodeId: "n1", limit: 1, occupied: [] }))
          .ok,
      )

      // First tick: prompt throws ambiguously -> task moves to uncertain
      await cleanup.controller.worker.tick()
      let snap = await pass.read()
      assert.equal(snap.tasks[0].state, "uncertain")
      assert.equal(ctx.__test.prompts.length, 1)

      // Reconcile uncertain dispatch via session history inspection
      await cleanup.controller.worker.recoverAndReconcile()
      snap = await pass.read()
      if (mode === "after-admit") {
        // Confirmed in session history -> resolved to "sent", NO duplicate prompt!
        assert.equal(snap.tasks[0].state, "sent")
        assert.equal(ctx.__test.prompts.length, 1)
      } else {
        // An empty context does not prove non-admission.
        assert.equal(snap.tasks[0].state, "uncertain")
        await cleanup.controller.worker.tick()
        assert.equal(ctx.__test.prompts.length, 1)
      }
    } finally {
      if (cleanup) await cleanup()
      if (pass) await pass.close()
      sb.cleanup()
    }
  }
})
