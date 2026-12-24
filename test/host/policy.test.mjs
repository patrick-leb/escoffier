import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { openPass } from "../../src/pass/index.js"
import { start } from "../../src/host/index.js"
import { loadAndIntersectPolicy, validatePolicyDocument } from "../../src/host/policy.js"
import {
  createDemoManifest,
  createFakeCtx,
  makeTempSandbox,
  writePrivatePolicy,
  writeStationManifest,
} from "./helpers.mjs"

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

function buildHomePolicy(rootDir, stations) {
  return {
    version: 1,
    profile: "home",
    headRoot: rootDir,
    mode: "observe",
    memory: false,
    locations: [{ root: rootDir, stations }],
    jobs: [],
    catalog: [],
    jiraReadTools: [],
    slack: { enabled: false, team: null, channels: [] },
  }
}

test("B policy: missing, group-writable, or symlinked private policy fails closed", () => {
  const sb = makeTempSandbox()
  try {
    const repo = path.join(sb.base, "demo")
    fs.mkdirSync(repo, { recursive: true })
    writeStationManifest(repo, ".opencode/stations/demo.json", createDemoManifest("demo", repo))
    const policy = buildHomePolicy(repo, [
      { id: "demo", manifest: ".opencode/stations/demo.json", forgeRepo: "example/demo", jiraSite: null, legacy: {} },
    ])

    // 1. Missing private policy
    const missing = loadAndIntersectPolicy({
      options: { profile: "home", stations: [".opencode/stations/demo.json"] },
      locationDirectory: repo,
      kitchenHome: sb.kitchenHome,
    })
    assert.equal(missing.ok, false)
    assert.equal(missing.reason, "missing_dir")

    // 2. Group-writable policy file (0644) -> reject
    writePrivatePolicy(sb.kitchenHome, "home", policy, { dirMode: 0o700, fileMode: 0o644 })
    const writableFile = loadAndIntersectPolicy({
      options: { profile: "home", stations: [".opencode/stations/demo.json"] },
      locationDirectory: repo,
      kitchenHome: sb.kitchenHome,
    })
    assert.equal(writableFile.ok, false)
    assert.equal(writableFile.reason, "insecure_file_permissions")

    // 3. Group-accessible policy directory (0755) -> reject
    writePrivatePolicy(sb.kitchenHome, "home", policy, { dirMode: 0o755, fileMode: 0o600 })
    const writableDir = loadAndIntersectPolicy({
      options: { profile: "home", stations: [".opencode/stations/demo.json"] },
      locationDirectory: repo,
      kitchenHome: sb.kitchenHome,
    })
    assert.equal(writableDir.ok, false)
    assert.equal(writableDir.reason, "insecure_dir_permissions")

    // 4. Symlinked policy.json -> reject
    const dir = path.join(sb.kitchenHome, "escoffier", "home")
    fs.chmodSync(dir, 0o700)
    const targetFile = path.join(sb.base, "real-policy.json")
    fs.writeFileSync(targetFile, JSON.stringify(policy), { mode: 0o600 })
    fs.unlinkSync(path.join(dir, "policy.json"))
    fs.symlinkSync(targetFile, path.join(dir, "policy.json"))
    const symlinked = loadAndIntersectPolicy({
      options: { profile: "home", stations: [".opencode/stations/demo.json"] },
      locationDirectory: repo,
      kitchenHome: sb.kitchenHome,
    })
    assert.equal(symlinked.ok, false)
    assert.equal(symlinked.reason, "symlink_file")
  } finally {
    sb.cleanup()
  }
})

test("B policy: rejects changed repoRoot, unknown station, legacy collision, and project widening", () => {
  const sb = makeTempSandbox()
  try {
    const repo = path.join(sb.base, "demo")
    const other = path.join(sb.base, "other")
    fs.mkdirSync(repo, { recursive: true })
    fs.mkdirSync(other, { recursive: true })

    // Changed repoRoot in manifest -> reject
    writeStationManifest(repo, ".opencode/stations/demo.json", createDemoManifest("demo", other))
    const policy = buildHomePolicy(repo, [
      { id: "demo", manifest: ".opencode/stations/demo.json", forgeRepo: "example/demo", jiraSite: null, legacy: {} },
    ])
    writePrivatePolicy(sb.kitchenHome, "home", policy)
    const changedRoot = loadAndIntersectPolicy({
      options: { profile: "home", stations: [".opencode/stations/demo.json"] },
      locationDirectory: repo,
      kitchenHome: sb.kitchenHome,
    })
    assert.equal(changedRoot.ok, false)
    assert.equal(changedRoot.reason, "manifest_repo_root_mismatch")

    // Fix manifest repoRoot
    writeStationManifest(repo, ".opencode/stations/demo.json", createDemoManifest("demo", repo))

    // Legacy source collision -> reject
    const badLegacy = buildHomePolicy(repo, [
      {
        id: "demo",
        manifest: ".opencode/stations/demo.json",
        forgeRepo: "example/demo",
        jiraSite: null,
        legacy: { t1: "github:example/demo#1", t2: "github:example/demo#1" },
      },
    ])
    const legacyCheck = validatePolicyDocument(badLegacy, "home")
    assert.equal(legacyCheck.ok, false)
    assert.equal(legacyCheck.reason, "legacy_source_collision")

    // Project option widening tests against valid observe/memory:false policy
    // 1) mode observe -> auto
    const widenMode = loadAndIntersectPolicy({
      options: { profile: "home", stations: [".opencode/stations/demo.json"], mode: "auto" },
      locationDirectory: repo,
      kitchenHome: sb.kitchenHome,
    })
    assert.equal(widenMode.ok, false)
    assert.equal(widenMode.reason, "options_widens_mode")

    // 2) memory false -> true
    const widenMemory = loadAndIntersectPolicy({
      options: { profile: "home", stations: [".opencode/stations/demo.json"], memory: true },
      locationDirectory: repo,
      kitchenHome: sb.kitchenHome,
    })
    assert.equal(widenMemory.ok, false)
    assert.equal(widenMemory.reason, "options_widens_memory")

    // 3) unknown option key
    const unknownKey = loadAndIntersectPolicy({
      options: { profile: "home", stations: [], shellCommand: "id" },
      locationDirectory: repo,
      kitchenHome: sb.kitchenHome,
    })
    assert.equal(unknownKey.ok, false)
    assert.equal(unknownKey.reason, "unknown_option_fields")

    // 4) unknown / unregistered station
    writeStationManifest(repo, ".opencode/stations/rogue.json", createDemoManifest("rogue", repo))
    const rogueStation = loadAndIntersectPolicy({
      options: { profile: "home", stations: [".opencode/stations/rogue.json"] },
      locationDirectory: repo,
      kitchenHome: sb.kitchenHome,
    })
    assert.equal(rogueStation.ok, false)
    assert.equal(rogueStation.reason, "options_unregistered_station")

    // 5) path traversal in options.stations
    const traversal = loadAndIntersectPolicy({
      options: { profile: "home", stations: ["../other/demo.json"] },
      locationDirectory: repo,
      kitchenHome: sb.kitchenHome,
    })
    assert.equal(traversal.ok, false)
    assert.equal(traversal.reason, "invalid_options_station_path")

    // 6) valid options pass cleanly
    const ok = loadAndIntersectPolicy({
      options: { profile: "home", stations: [".opencode/stations/demo.json"], mode: "observe", memory: false },
      locationDirectory: repo,
      kitchenHome: sb.kitchenHome,
    })
    assert.equal(ok.ok, true)
    assert.equal(ok.isHeadLocation, true)
    assert.ok(ok.activeLocalStationIds.has("demo"))
  } finally {
    sb.cleanup()
  }
})

test("B policy: two registered roots — only assigned location worker leases its station", async () => {
  const sb = makeTempSandbox()
  const dbPath = path.join(sb.kitchenHome, "escoffier", "home", "pass.sqlite")
  let pass = null
  let cleanupA = null
  let cleanupB = null
  try {
    const repoA = path.join(sb.base, "repo-a")
    const repoB = path.join(sb.base, "repo-b")
    fs.mkdirSync(repoA, { recursive: true })
    fs.mkdirSync(repoB, { recursive: true })
    writeStationManifest(repoA, ".opencode/stations/alpha.json", createDemoManifest("alpha", repoA))
    writeStationManifest(repoB, ".opencode/stations/beta.json", createDemoManifest("beta", repoB))

    const policy = {
      version: 1,
      profile: "home",
      headRoot: repoA,
      mode: "observe",
      memory: false,
      locations: [
        {
          root: repoA,
          stations: [
            { id: "alpha", manifest: ".opencode/stations/alpha.json", forgeRepo: "example/alpha", jiraSite: null, legacy: {} },
          ],
        },
        {
          root: repoB,
          stations: [
            { id: "beta", manifest: ".opencode/stations/beta.json", forgeRepo: "example/beta", jiraSite: null, legacy: {} },
          ],
        },
      ],
      jobs: [],
      catalog: [],
      jiraReadTools: [],
      slack: { enabled: false, team: null, channels: [] },
    }
    writePrivatePolicy(sb.kitchenHome, "home", policy)

    pass = await openPass({ file: dbPath, profile: "home" })
    let t = 1_700_000_000_000
    const now = () => (t += 100)

    const ctxA = createFakeCtx({
      directory: repoA,
      options: { profile: "home", stations: [".opencode/stations/alpha.json"] },
    })
    const ctxB = createFakeCtx({
      directory: repoB,
      options: { profile: "home", stations: [".opencode/stations/beta.json"] },
    })

    cleanupA = await start(ctxA, { pass, now, kitchenHome: sb.kitchenHome, disableTimer: true, disableEventLoop: true })
    cleanupB = await start(ctxB, { pass, now, kitchenHome: sb.kitchenHome, disableTimer: true, disableEventLoop: true })

    // Submit & reserve a task targeting ONLY station "beta"
    const order = {
      id: "ord1",
      nodes: [{ id: "n1", station: "beta", source: "direct:ord1:n1", after: [], brief: "Report only on beta" }],
    }
    assert.ok((await pass.apply({ type: "submit", id: "submit:ord1", now: now(), order })).ok)
    assert.ok(
      (await pass.apply({ type: "reserve", id: "slot:ord1:n1", now: now(), orderId: "ord1", nodeId: "n1", limit: 1, occupied: [] }))
        .ok,
    )

    // Worker A ticks -> MUST NOT lease or prompt beta!
    await cleanupA.controller.worker.tick()
    assert.equal(ctxA.__test.prompts.length, 0)
    assert.equal(ctxA.__test.sessions.size, 0)

    // Worker B ticks -> leases beta, creates root in repoB, sends 1 queued prompt
    await cleanupB.controller.worker.tick()
    assert.equal(ctxB.__test.prompts.length, 1)
    assert.equal(ctxB.__test.prompts[0].delivery, "queue")
    assert.equal(ctxA.__test.prompts.length, 0)
  } finally {
    if (cleanupA) await cleanupA()
    if (cleanupB) await cleanupB()
    if (pass) await pass.close()
    sb.cleanup()
  }
})

test("B policy: validates shipped example policy shapes against schema rules", () => {
  const sb = makeTempSandbox()
  try {
    const homeEx = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, "examples/home.policy.json"), "utf8"))
    const workEx = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, "examples/work.policy.json"), "utf8"))
    const homeRoot = path.join(sb.base, "demo")
    const workRoot = path.join(sb.base, "platform")
    fs.mkdirSync(homeRoot, { recursive: true })
    fs.mkdirSync(workRoot, { recursive: true })
    homeEx.headRoot = homeRoot
    homeEx.locations[0].root = homeRoot
    workEx.headRoot = workRoot
    workEx.locations[0].root = workRoot

    assert.equal(validatePolicyDocument(homeEx, "home").ok, true)
    assert.equal(validatePolicyDocument(workEx, "work").ok, true)
  } finally {
    sb.cleanup()
  }
})

test("B policy: omitted options.stations activates every station at that root, [] activates none", async () => {
  const sb = makeTempSandbox()
  let pass = null
  let cleanup = null
  try {
    const hq = path.join(sb.base, "hq")
    const repo = path.join(sb.base, "repo")
    const locations = [[hq, ["alpha"]], [repo, ["beta", "gamma"]]].map(([root, ids]) => ({
      root,
      stations: ids.map((id) => {
        const manifest = `.opencode/stations/${id}.json`
        writeStationManifest(root, manifest, createDemoManifest(id, root))
        return { id, manifest, forgeRepo: `example/${id}`, jiraSite: null, legacy: {} }
      }),
    }))
    writePrivatePolicy(sb.kitchenHome, "home", { ...buildHomePolicy(hq, []), locations })

    const active = (locationDirectory, options) => {
      const res = loadAndIntersectPolicy({ options: { profile: "home", ...options }, locationDirectory, kitchenHome: sb.kitchenHome })
      assert.equal(res.ok, true)
      return [...res.activeLocalStationIds]
    }
    assert.deepEqual(active(hq, {}), ["alpha"])
    assert.deepEqual(active(repo, {}), ["beta", "gamma"])
    assert.deepEqual(active(repo, { stations: [".opencode/stations/gamma.json"] }), ["gamma"])
    assert.deepEqual(active(repo, { stations: [] }), [])

    // A reserved dispatch is picked up with the same shared options used at HQ
    pass = await openPass({ file: path.join(sb.kitchenHome, "escoffier", "home", "pass.sqlite"), profile: "home" })
    let t = 1_700_000_000_000
    const now = () => (t += 100)
    const order = { id: "o1", nodes: [{ id: "n1", station: "beta", source: "direct:o1:n1", after: [], brief: "Report only" }] }
    assert.ok((await pass.apply({ type: "submit", id: "submit:o1", now: now(), order })).ok)
    const ctx = createFakeCtx({ directory: repo, options: { profile: "home" } })
    cleanup = await start(ctx, { pass, now, kitchenHome: sb.kitchenHome, disableTimer: true, disableEventLoop: true })
    await cleanup.controller.worker.tick()
    assert.equal(ctx.__test.prompts.length, 1)
    assert.equal((await pass.read()).tasks[0].state, "sent")
  } finally {
    await cleanup?.()
    await pass?.close()
    sb.cleanup()
  }
})
