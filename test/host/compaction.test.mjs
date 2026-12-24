import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

import {
  COMPACTION_TARGET_BOUNDS,
  DEFAULT_HQ_AUTOCOMPACT_TOKENS,
  DEFAULT_HQ_WINDOW_CAP_TOKENS,
  computeDefaultCompactionTrigger,
  computeWindowCapForTarget,
  effectiveModelWindow,
  planModelLimitCap,
  validateCompactionOptions,
} from "../../src/host/compaction.js"
import { start } from "../../src/host/index.js"
import { loadAndIntersectPolicy } from "../../src/host/policy.js"
import { openPass } from "../../src/pass/index.js"

const PACKAGE_ROOT = fileURLToPath(new URL("../../", import.meta.url))

function makeTempSandbox() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "escoffier-compaction-"))
  const kitchenHome = path.join(base, "kitchen-home")
  fs.mkdirSync(kitchenHome, { recursive: true, mode: 0o700 })
  return {
    base,
    kitchenHome,
    cleanup() {
      fs.rmSync(base, { recursive: true, force: true })
    },
  }
}

function writePrivatePolicy(kitchenHome, profile, policyObj) {
  const dir = path.join(kitchenHome, "escoffier", profile)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  fs.chmodSync(dir, 0o700)
  const file = path.join(dir, "policy.json")
  fs.writeFileSync(file, JSON.stringify(policyObj, null, 2), { mode: 0o600 })
  fs.chmodSync(file, 0o600)
  return file
}

function writeStationManifest(repoRoot, relPath, manifestObj) {
  const full = path.join(repoRoot, relPath)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, JSON.stringify(manifestObj, null, 2))
  return full
}

function buildPolicy(profile, headRoot, stations) {
  return {
    version: 1,
    profile,
    headRoot,
    mode: "observe",
    memory: false,
    locations: [{ root: headRoot, stations }],
    jobs: [],
    catalog: [],
    jiraReadTools: [],
    slack: { enabled: false, team: null, channels: [] },
  }
}

function createFakeCtx({ directory, options, initialModels = [], enableModelTransform = true }) {
  const agentStore = new Map()
  const toolStore = new Map()
  const modelTransforms = []
  let transformCalls = 0
  let transformDisposed = 0

  function materializeModels(sourceModels) {
    const models = sourceModels.map((m) => structuredClone(m))
    const editor = {
      list(providerID) {
        return providerID ? models.filter((m) => m.providerID === providerID) : [...models]
      },
      get(providerID, modelID) {
        return models.find((m) => m.providerID === providerID && m.id === modelID)
      },
      update(providerID, modelID, fn) {
        const target = models.find((m) => m.providerID === providerID && m.id === modelID)
        if (target) fn(target)
      },
      remove(providerID, modelID) {
        const idx = models.findIndex((m) => m.providerID === providerID && m.id === modelID)
        if (idx >= 0) models.splice(idx, 1)
      },
    }
    for (const fn of modelTransforms) fn(editor)
    return models
  }

  return {
    options,
    location: { directory, project: { id: "p1", directory, canonical: directory } },
    agent: {
      async list() {
        return { data: [...agentStore.values()] }
      },
      async get({ agentID }) {
        return { data: agentStore.get(agentID) }
      },
      async transform(cb) {
        const editor = {
          list: () => [...agentStore.values()],
          get: (id) => agentStore.get(id),
          default: () => {},
          update: (id, fn) => {
            const cur = agentStore.get(id) ?? { id, permissions: [] }
            fn(cur)
            agentStore.set(id, cur)
          },
          remove: (id) => agentStore.delete(id),
        }
        cb(editor)
        return { async dispose() {} }
      },
    },
    tool: {
      async transform(cb) {
        const editor = {
          add: (def) => toolStore.set(def.id, def),
          remove: (id) => toolStore.delete(id),
        }
        cb(editor)
        return { async dispose() {} }
      },
    },
    model: enableModelTransform
      ? {
          async list() {
            return { data: materializeModels(initialModels) }
          },
          async transform(cb) {
            transformCalls += 1
            modelTransforms.push(cb)
            return {
              async dispose() {
                transformDisposed += 1
                const idx = modelTransforms.indexOf(cb)
                if (idx >= 0) modelTransforms.splice(idx, 1)
              },
            }
          },
        }
      : undefined,
    _inspect: {
      materialize: (source = initialModels) => materializeModels(source),
      getTransformCalls: () => transformCalls,
      getTransformDisposed: () => transformDisposed,
    },
  }
}

test("compaction math matches OpenCode v2.6.7 default 15% buffer (16k floor) and yields exact 276,000 trigger", () => {
  assert.equal(DEFAULT_HQ_AUTOCOMPACT_TOKENS, 276_000)
  assert.equal(DEFAULT_HQ_WINDOW_CAP_TOKENS, 324_705)
  assert.equal(computeWindowCapForTarget(276_000), 324_705)

  // Exact trigger check for 324,705 vs neighbors
  assert.equal(computeDefaultCompactionTrigger({ context: 324_705 }), 276_000)
  assert.equal(computeDefaultCompactionTrigger({ context: 324_706 }), 276_001)
  assert.equal(computeDefaultCompactionTrigger({ context: 324_704 }), 275_999)

  // 16k floor region (e.g. 64k window => 16k buffer => 48k trigger)
  assert.equal(computeDefaultCompactionTrigger({ context: 64_000 }), 48_000)
  assert.equal(computeWindowCapForTarget(48_000), 64_000)

  // Effective window mirrors OpenCode nJ(limit)
  assert.equal(effectiveModelWindow({ context: 1_000_000 }), 1_000_000)
  assert.equal(effectiveModelWindow({ context: 1_050_000, input: 1_000_000 }), 1_000_000)
  assert.equal(effectiveModelWindow({ context: 200_000, input: 400_000 }), 200_000)
  assert.equal(effectiveModelWindow({ context: 0, input: 500_000 }), 500_000)
  assert.equal(effectiveModelWindow({ context: 0, output: 8_000 }), 0)
  assert.equal(effectiveModelWindow(null), 0)
  assert.equal(computeDefaultCompactionTrigger({ context: 0 }), Number.POSITIVE_INFINITY)
})

test("validateCompactionOptions enforces opt-in, closed schema, and integer bounds", () => {
  assert.deepEqual(validateCompactionOptions(undefined), { ok: true, settings: null })
  assert.deepEqual(validateCompactionOptions({ autoCompactTokens: 276_000 }), {
    ok: true,
    settings: { autoCompactTokens: 276_000, windowCapTokens: 324_705 },
  })
  assert.equal(validateCompactionOptions({ autoCompactTokens: COMPACTION_TARGET_BOUNDS.min }).ok, true)
  assert.equal(validateCompactionOptions({ autoCompactTokens: COMPACTION_TARGET_BOUNDS.max }).ok, true)

  for (const bad of [
    null,
    true,
    276_000,
    "276000",
    [],
    {},
    { autoCompactTokens: 276_000, extra: true },
    { autoCompactTokens: 0 },
    { autoCompactTokens: -1 },
    { autoCompactTokens: 15_999 },
    { autoCompactTokens: 10_000_001 },
    { autoCompactTokens: 276_000.5 },
    { autoCompactTokens: "276000" },
    { autoCompactTokens: Number.NaN },
    { buffer: 276_000 },
  ]) {
    assert.equal(validateCompactionOptions(bad).ok, false, `Expected rejection for ${JSON.stringify(bad)}`)
  }
})

test("planModelLimitCap caps only oversized positive limits, protects smaller models, and never invents unknown limits", () => {
  const cap = DEFAULT_HQ_WINDOW_CAP_TOKENS

  // Large context only -> caps context only, does not invent input
  assert.deepEqual(planModelLimitCap({ context: 1_000_000, output: 64_000 }, cap), {
    changed: true,
    capContext: true,
    capInput: false,
  })

  // Large context + large input -> caps both
  assert.deepEqual(planModelLimitCap({ context: 1_050_000, input: 1_000_000, output: 128_000 }, cap), {
    changed: true,
    capContext: true,
    capInput: true,
  })

  // Input-only positive limit > cap -> caps input only, does not raise context from 0
  assert.deepEqual(planModelLimitCap({ context: 0, input: 500_000, output: 32_000 }, cap), {
    changed: true,
    capContext: false,
    capInput: true,
  })

  // Smaller models and exact cap -> untouched
  for (const smaller of [
    { context: 128_000, output: 16_000 },
    { context: 200_000, output: 32_000 },
    { context: 324_705, output: 32_000 },
    { context: 400_000, input: 200_000, output: 32_000 },
    { context: 200_000, input: 400_000, output: 32_000 },
  ]) {
    assert.deepEqual(planModelLimitCap(smaller, cap), {
      changed: false,
      capContext: false,
      capInput: false,
    })
  }

  // Unknown / missing limits -> untouched
  for (const unknown of [null, undefined, {}, { context: 0, output: 8_000 }, { context: -1, input: 0 }]) {
    assert.deepEqual(planModelLimitCap(unknown, cap), {
      changed: false,
      capContext: false,
      capInput: false,
    })
  }
})

for (const profile of ["home", "work"]) {
  test(`host start() (${profile}): opt-in compaction caps large models, protects smaller/unknown models, handles replay, and disposes cleanly`, async () => {
    const sb = makeTempSandbox()
    let pass
    let cleanup
    try {
      const repo = path.join(sb.base, "hq")
      fs.mkdirSync(repo, { recursive: true })
      const realRepo = fs.realpathSync(repo)
      const jiraSite = profile === "work" ? "jira.example.invalid" : null
      writeStationManifest(realRepo, ".opencode/stations/demo.json", {
        stationId: "demo",
        profile,
        repoRoot: realRepo,
        maxConcurrentWorktrees: 1,
        forge: { type: profile === "home" ? "github" : "gitlab", repo: "example/demo" },
        intake: { provider: profile === "home" ? "github-issues" : "jira-mcp", ...(jiraSite ? { jiraSite } : {}) },
      })
      writePrivatePolicy(
        sb.kitchenHome,
        profile,
        buildPolicy(profile, realRepo, [
          { id: "demo", manifest: ".opencode/stations/demo.json", forgeRepo: "example/demo", jiraSite, legacy: {} },
        ]),
      )

      const options = {
        profile,
        mode: "observe",
        compaction: { autoCompactTokens: DEFAULT_HQ_AUTOCOMPACT_TOKENS },
      }
      const policy = loadAndIntersectPolicy({
        options,
        locationDirectory: realRepo,
        installedProfile: profile,
        kitchenHome: sb.kitchenHome,
      })
      assert.equal(policy.ok, true, policy.reason)
      assert.deepEqual(policy.compaction, {
        autoCompactTokens: 276_000,
        windowCapTokens: 324_705,
      })

      pass = await openPass({ file: policy.dbPath, profile })
      const sampleModels = [
        { providerID: "anthropic", id: "large-ctx", limit: { context: 1_000_000, output: 64_000 } },
        { providerID: "openai", id: "large-both", limit: { context: 1_050_000, input: 1_000_000, output: 128_000 } },
        { providerID: "custom", id: "input-only", limit: { context: 0, input: 500_000, output: 32_000 } },
        { providerID: "anthropic", id: "small-200k", limit: { context: 200_000, output: 32_000 } },
        { providerID: "openai", id: "mixed-small-input", limit: { context: 400_000, input: 200_000, output: 32_000 } },
        { providerID: "local", id: "unknown-zero", limit: { context: 0, output: 8_000 } },
      ]
      const ctx = createFakeCtx({ directory: realRepo, options, initialModels: sampleModels })

      cleanup = await start(ctx, {
        pass,
        installedProfile: profile,
        kitchenHome: sb.kitchenHome,
        disableEventLoop: true,
      })

      assert.equal(ctx._inspect.getTransformCalls(), 1)
      const after = (await ctx.model.list()).data
      const byId = new Map(after.map((m) => [m.id, m]))

      assert.deepEqual(byId.get("large-ctx").limit, { context: 324_705, output: 64_000 })
      assert.equal(Object.hasOwn(byId.get("large-ctx").limit, "input"), false)
      assert.equal(computeDefaultCompactionTrigger(byId.get("large-ctx").limit), 276_000)

      assert.deepEqual(byId.get("large-both").limit, { context: 324_705, input: 324_705, output: 128_000 })
      assert.equal(computeDefaultCompactionTrigger(byId.get("large-both").limit), 276_000)

      assert.deepEqual(byId.get("input-only").limit, { context: 0, input: 324_705, output: 32_000 })
      assert.equal(computeDefaultCompactionTrigger(byId.get("input-only").limit), 276_000)

      assert.deepEqual(byId.get("small-200k").limit, { context: 200_000, output: 32_000 })
      assert.deepEqual(byId.get("mixed-small-input").limit, { context: 400_000, input: 200_000, output: 32_000 })
      assert.deepEqual(byId.get("unknown-zero").limit, { context: 0, output: 8_000 })

      // Simulate switching / refreshing to a newly materialized model
      const refreshed = ctx._inspect.materialize([
        { providerID: "google", id: "switched-2m", limit: { context: 2_000_000, output: 65_536 } },
      ])
      assert.deepEqual(refreshed[0].limit, { context: 324_705, output: 65_536 })
      assert.equal(computeDefaultCompactionTrigger(refreshed[0].limit), 276_000)

      await cleanup()
      cleanup = null
      assert.equal(ctx._inspect.getTransformDisposed(), 1)
    } finally {
      await cleanup?.()
      await pass?.close()
      sb.cleanup()
    }
  })
}

test("host start(): omitted compaction option (non-HQ) and failed policy never register model transform", async () => {
  const sb = makeTempSandbox()
  let pass
  let cleanup
  try {
    const repo = path.join(sb.base, "hq")
    const foreign = path.join(sb.base, "foreign")
    fs.mkdirSync(repo, { recursive: true })
    fs.mkdirSync(foreign, { recursive: true })
    const realRepo = fs.realpathSync(repo)
    const realForeign = fs.realpathSync(foreign)
    writeStationManifest(realRepo, ".opencode/stations/demo.json", {
      stationId: "demo",
      profile: "home",
      repoRoot: realRepo,
      maxConcurrentWorktrees: 1,
      forge: { type: "github", repo: "example/demo" },
      intake: { provider: "github-issues" },
    })
    writePrivatePolicy(
      sb.kitchenHome,
      "home",
      buildPolicy("home", realRepo, [
        { id: "demo", manifest: ".opencode/stations/demo.json", forgeRepo: "example/demo", jiraSite: null, legacy: {} },
      ]),
    )

    const largeModel = [{ providerID: "anthropic", id: "large-ctx", limit: { context: 1_000_000, output: 64_000 } }]

    // Case 1: valid policy, NO compaction option -> opt-in disabled
    const ctxNoOptIn = createFakeCtx({
      directory: realRepo,
      options: { profile: "home", mode: "observe" },
      initialModels: largeModel,
    })
    cleanup = await start(ctxNoOptIn, {
      installedProfile: "home",
      kitchenHome: sb.kitchenHome,
      disableEventLoop: true,
    })
    assert.equal(ctxNoOptIn._inspect.getTransformCalls(), 0)
    assert.equal((await ctxNoOptIn.model.list()).data[0].limit.context, 1_000_000)
    await cleanup()
    cleanup = null

    // Case 2: unregistered foreign directory with compaction option -> fails closed, no transform
    const ctxForeign = createFakeCtx({
      directory: realForeign,
      options: { profile: "home", mode: "observe", compaction: { autoCompactTokens: 276_000 } },
      initialModels: largeModel,
    })
    cleanup = await start(ctxForeign, {
      installedProfile: "home",
      kitchenHome: sb.kitchenHome,
      disableEventLoop: true,
    })
    assert.equal(ctxForeign._inspect.getTransformCalls(), 0)
    assert.equal((await ctxForeign.model.list()).data[0].limit.context, 1_000_000)
    await cleanup()
    cleanup = null

    // Case 3: host without ctx.model.transform -> safe no-op
    const ctxOldHost = createFakeCtx({
      directory: realRepo,
      options: { profile: "home", mode: "observe", compaction: { autoCompactTokens: 276_000 } },
      initialModels: largeModel,
      enableModelTransform: false,
    })
    cleanup = await start(ctxOldHost, {
      installedProfile: "home",
      kitchenHome: sb.kitchenHome,
      disableEventLoop: true,
    })
    await cleanup()
    cleanup = null
  } finally {
    await cleanup?.()
    await pass?.close()
    sb.cleanup()
  }
})

function hasOpenCode26() {
  const res = spawnSync("opencode", ["--version"], { encoding: "utf8" })
  return res.status === 0 && typeof res.stdout === "string" && /\bv?2\.(?:[5-9]|[1-9]\d)\./.test(res.stdout)
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.on("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address()
      const port = typeof addr === "object" && addr ? addr.port : 0
      srv.close(() => resolve(port))
    })
  })
}

async function waitForPassword(proc, logChunks, timeoutMs = 15_000) {
  const startMs = Date.now()
  while (Date.now() - startMs < timeoutMs) {
    const combined = logChunks.join("")
    const match = /^server password (\S+)/m.exec(combined)
    if (match) return match[1]
    if (proc.exitCode !== null) {
      throw new Error(`opencode serve exited early (${proc.exitCode}): ${combined.slice(0, 800)}`)
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`Timed out waiting for opencode serve password: ${logChunks.join("").slice(0, 800)}`)
}

test(
  "Native OpenCode 2.6.7 loopback smoke (isolated temp HOME/XDG): HQ opt-in caps large models to 324,705 (trigger 276k), protects smaller/unknown models, and leaves foreign locations untouched",
  { skip: !hasOpenCode26(), timeout: 30_000 },
  async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "escoffier-compaction-native-"))
    const isoHome = path.join(base, "home")
    const isoConfig = path.join(base, "config")
    const isoData = path.join(base, "data")
    const isoCache = path.join(base, "cache")
    const isoState = path.join(base, "state")
    const isoTmp = path.join(base, "tmp")
    const kitchenHome = path.join(base, "kitchen-home")
    const hqDir = path.join(base, "hq")
    const foreignDir = path.join(base, "foreign")

    for (const d of [isoHome, isoConfig, isoData, isoCache, isoState, isoTmp, kitchenHome, hqDir, foreignDir]) {
      fs.mkdirSync(d, { recursive: true, mode: 0o700 })
    }

    const realBase = fs.realpathSync(base)
    const realHq = fs.realpathSync(hqDir)
    const realForeign = fs.realpathSync(foreignDir)
    const realKitchenHome = fs.realpathSync(kitchenHome)
    const realPkgRoot = fs.realpathSync(PACKAGE_ROOT)
    let proc = null

    try {
      writeStationManifest(realHq, ".opencode/stations/demo.json", {
        stationId: "demo",
        profile: "home",
        repoRoot: realHq,
        maxConcurrentWorktrees: 1,
        forge: { type: "github", repo: "example/demo" },
        intake: { provider: "github-issues" },
      })
      writePrivatePolicy(
        realKitchenHome,
        "home",
        buildPolicy("home", realHq, [
          { id: "demo", manifest: ".opencode/stations/demo.json", forgeRepo: "example/demo", jiraSite: null, legacy: {} },
        ]),
      )

      const opencodeConfigFile = path.join(realBase, "opencode.json")
      fs.writeFileSync(
        opencodeConfigFile,
        JSON.stringify(
          {
            $schema: "https://opencode.ai/config.json",
            default_agent: "head-chef",
            compaction: { auto: true },
            plugins: [
              {
                package: realPkgRoot,
                options: {
                  profile: "home",
                  mode: "observe",
                  compaction: { autoCompactTokens: DEFAULT_HQ_AUTOCOMPACT_TOKENS },
                },
              },
            ],
          },
          null,
          2,
        ),
        { mode: 0o600 },
      )

      const port = await getFreePort()
      const logChunks = []
      proc = spawn("opencode", ["serve", "--hostname", "127.0.0.1", "--port", String(port)], {
        cwd: realHq,
        env: {
          PATH: process.env.PATH ?? "",
          HOME: isoHome,
          XDG_CONFIG_HOME: isoConfig,
          XDG_DATA_HOME: isoData,
          XDG_CACHE_HOME: isoCache,
          XDG_STATE_HOME: isoState,
          TMPDIR: isoTmp,
          OPENCODE_CONFIG: opencodeConfigFile,
          OPENCODE_KITCHEN_HOME: realKitchenHome,
          ESCOFFIER_PROFILE: "home",
          OPENCODE_DISABLE_AUTOUPDATE: "true",
        },
        stdio: ["ignore", "pipe", "pipe"],
      })
      proc.stdout.on("data", (d) => logChunks.push(d.toString("utf8")))
      proc.stderr.on("data", (d) => logChunks.push(d.toString("utf8")))

      const password = await waitForPassword(proc, logChunks)
      const authHeader = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`

      async function waitForLocationReady(directory) {
        const deadline = Date.now() + 12_000
        let lastPlugins = null
        while (Date.now() < deadline) {
          const res = await fetch(
            `http://127.0.0.1:${port}/api/plugin?location%5Bdirectory%5D=${encodeURIComponent(directory)}`,
            { headers: { authorization: authHeader } },
          )
          assert.equal(res.status, 200, `Expected 200 from /api/plugin for ${directory}, got ${res.status}`)
          const body = await res.json()
          lastPlugins = Array.isArray(body) ? body : body.data
          const items = Array.isArray(lastPlugins) ? lastPlugins : []
          const escoffierReady = items.some((p) => p.id === "escoffier" && p.state?.status === "active")
          if (escoffierReady) return
          await new Promise((r) => setTimeout(r, 150))
        }
        throw new Error(
          `Plugins did not activate at ${directory}. plugins=${JSON.stringify(lastPlugins)} logs=${logChunks.join("").slice(-1200)}`,
        )
      }

      async function fetchModelsFor(directory) {
        await waitForLocationReady(directory)
        const res = await fetch(
          `http://127.0.0.1:${port}/api/model?location%5Bdirectory%5D=${encodeURIComponent(directory)}`,
          { headers: { authorization: authHeader } },
        )
        assert.equal(res.status, 200, `Expected 200 from /api/model for ${directory}, got ${res.status}`)
        const body = await res.json()
        const list = Array.isArray(body) ? body : body.data
        assert.ok(Array.isArray(list), `Expected model list array, got ${JSON.stringify(body)}`)
        return new Map(list.map((m) => [`${m.providerID}/${m.id}`, m]))
      }

      // 1. Foreign unregistered directory: Escoffier fails closed -> uncapped catalog limits
      const foreignModels = await fetchModelsFor(realForeign)
      assert.ok(foreignModels.size > 0, "Expected at least one built-in model from OpenCode 2.6.7")

      // 2. Valid HQ location: large models capped to 324,705 (trigger 276,000); smaller/unknown untouched
      const hqModels = await fetchModelsFor(realHq)
      assert.ok(hqModels.size > 0, "Expected at least one model in HQ model list")
      const commonKeys = [...foreignModels.keys()].filter((key) => hqModels.has(key))
      assert.ok(commonKeys.length > 0, "Expected overlapping models between foreign and HQ locations")

      let checkedLargeContextOnly = 0
      let checkedLargeContextAndInput = 0
      let checkedSmaller = 0

      for (const key of commonKeys) {
        const foreignModel = foreignModels.get(key)
        const hqModel = hqModels.get(key)
        const foreignWindow = effectiveModelWindow(foreignModel.limit)
        if (foreignWindow > DEFAULT_HQ_WINDOW_CAP_TOKENS) {
          assert.equal(effectiveModelWindow(hqModel.limit), DEFAULT_HQ_WINDOW_CAP_TOKENS, `Expected ${key} capped`)
          assert.equal(
            computeDefaultCompactionTrigger(hqModel.limit),
            DEFAULT_HQ_AUTOCOMPACT_TOKENS,
            `Expected ${key} trigger 276,000`,
          )
          assert.equal(hqModel.limit.output, foreignModel.limit.output, `Expected ${key} output limit preserved`)
          if (foreignModel.limit.input === undefined) {
            assert.equal(hqModel.limit.input, undefined, `Expected ${key} not to invent input limit`)
            checkedLargeContextOnly += 1
          } else {
            assert.equal(hqModel.limit.input, DEFAULT_HQ_WINDOW_CAP_TOKENS, `Expected ${key} input limit capped`)
            checkedLargeContextAndInput += 1
          }
        } else {
          assert.deepEqual(hqModel.limit, foreignModel.limit, `Expected smaller/unknown model ${key} untouched`)
          checkedSmaller += 1
        }
      }

      assert.ok(checkedLargeContextOnly > 0, "Expected at least one oversized context-only model in OpenCode catalog")
      assert.ok(
        checkedLargeContextAndInput > 0,
        "Expected at least one oversized context+input model in OpenCode catalog",
      )
      assert.ok(checkedSmaller > 0, "Expected at least one smaller (<=324,705) model in OpenCode catalog")

      // 3. Confirm HQ agents (head-chef, sous-chef) are active at the same HQ location
      const agentRes = await fetch(
        `http://127.0.0.1:${port}/api/agent?location%5Bdirectory%5D=${encodeURIComponent(realHq)}`,
        { headers: { authorization: authHeader } },
      )
      assert.equal(agentRes.status, 200)
      const agentBody = await agentRes.json()
      const agentIds = new Set((Array.isArray(agentBody) ? agentBody : agentBody.data).map((a) => a.id))
      assert.equal(agentIds.has("head-chef"), true)
      assert.equal(agentIds.has("sous-chef"), true)
    } finally {
      if (proc && proc.exitCode === null) {
        proc.kill("SIGTERM")
        await new Promise((r) => setTimeout(r, 300))
        if (proc.exitCode === null) proc.kill("SIGKILL")
      }
      fs.rmSync(base, { recursive: true, force: true })
    }
  },
)
