import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import { openPass } from "../../src/pass/index.js"
import * as service from "../../src/service/index.js"
import * as product from "../../src/product/index.js"
import { start } from "../../src/host/index.js"
import { RailRpc } from "../../src/rail/rpc.js"
import {
  SETTINGS_FILENAME,
  VALID_MODEL_AGENTS,
  getPrivateSettingsPath,
  readSettingsFile,
  validateModelRef,
} from "../../src/host/settings.js"
import {
  createDemoManifest,
  createFakeCtx,
  makeTempSandbox,
  writePrivatePolicy,
  writeStationManifest,
} from "./helpers.mjs"

function setupSettingsSandbox(sb, { policyOverrides = {}, manifestOverrides = {} } = {}) {
  const repo = path.join(sb.base, "demo")
  fs.mkdirSync(repo, { recursive: true })
  const realRepo = fs.realpathSync(repo)
  const manifestPath = writeStationManifest(
    realRepo,
    ".opencode/stations/demo.json",
    createDemoManifest("demo", realRepo, manifestOverrides),
  )
  const policy = {
    version: 1,
    profile: "home",
    headRoot: realRepo,
    mode: "observe",
    memory: false,
    locations: [
      {
        root: realRepo,
        stations: [
          {
            id: "demo",
            manifest: ".opencode/stations/demo.json",
            forgeRepo: "example/demo",
            jiraSite: null,
            legacy: {},
          },
        ],
      },
    ],
    jobs: [],
    catalog: [],
    jiraReadTools: [],
    slack: { enabled: false, team: null, channels: [] },
    ...policyOverrides,
  }
  const { dir: profileDir, file: policyPath } = writePrivatePolicy(sb.kitchenHome, "home", policy)
  const dbPath = path.join(profileDir, "pass.sqlite")
  const settingsPath = getPrivateSettingsPath("home", sb.kitchenHome)
  return { repo: realRepo, profileDir, policyPath, settingsPath, manifestPath, dbPath }
}

function attachModelDomain(ctx, availableModels) {
  ctx.model = {
    async list() {
      return availableModels.map((m) => structuredClone(m))
    },
    async transform() {
      return { async dispose() {} }
    },
    async reload() {},
  }
  // Support ctx.agent.reload re-running registered transforms in fake ctx
  const origTransform = ctx.agent.transform
  const transforms = []
  ctx.agent.transform = async (cb) => {
    transforms.push(cb)
    return origTransform(cb)
  }
  ctx.agent.reload = async () => {
    for (const cb of transforms) {
      await origTransform(cb)
    }
  }
}

test("validateModelRef validates providerID/modelID and optional #variant", () => {
  assert.equal(validateModelRef("anthropic/claude-sonnet-4-5").ok, true)
  const withVariant = validateModelRef("google-ai-plan/gemini-4-neon#high")
  assert.equal(withVariant.ok, true)
  assert.equal(withVariant.providerID, "google-ai-plan")
  assert.equal(withVariant.modelID, "gemini-4-neon")
  assert.equal(withVariant.variant, "high")
  assert.equal(withVariant.normalized, "google-ai-plan/gemini-4-neon#high")

  assert.equal(validateModelRef("openrouter/anthropic/claude-sonnet-4").ok, true)
  assert.equal(validateModelRef("no-slash").ok, false)
  assert.equal(validateModelRef("/missing-provider").ok, false)
  assert.equal(validateModelRef("missing-model/").ok, false)
  assert.equal(validateModelRef("provider/model#").ok, false)
  assert.equal(validateModelRef("provider/model#a#b").ok, false)
  assert.equal(validateModelRef("provider/model with space").ok, false)
  assert.equal(validateModelRef(null).ok, false)
  assert.ok(VALID_MODEL_AGENTS.includes("head-chef"))
  assert.ok(VALID_MODEL_AGENTS.includes("cook-coder"))
})

test("pass_settings({ action: 'get' }) returns effective settings and availableModels without consent", async () => {
  const sb = makeTempSandbox()
  let pass = null
  let cleanup = null
  try {
    const { repo, dbPath } = setupSettingsSandbox(sb)
    pass = await openPass({ file: dbPath, profile: "home" })
    const ctx = createFakeCtx({
      directory: repo,
      options: { profile: "home", stations: [".opencode/stations/demo.json"] },
      disablePermission: true,
      disableForm: true,
    })
    attachModelDomain(ctx, [
      { providerID: "anthropic", id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", variants: { high: {} } },
      { providerID: "openai", id: "gpt-5.4", name: "GPT-5.4" },
    ])

    cleanup = await start(ctx, {
      pass,
      service,
      product,
      now: () => 1_700_000_000_000,
      kitchenHome: sb.kitchenHome,
      disableTimer: true,
      disableEventLoop: true,
    })

    const res = await ctx.__test.invokeTool("pass_settings", { action: "get" }, { agent: "head-chef", sessionID: "h1" })
    assert.equal(res.ok, true)
    assert.equal(res.settings.profile, "home")
    assert.equal(res.settings.mode, "observe")
    assert.equal(res.settings.memory, false)
    assert.deepEqual(res.settings.models, {})
    assert.equal(res.settings.compaction, null)
    assert.equal(res.settings.rail.autoRefreshSeconds, 10)
    assert.equal(res.settings.stations.length, 1)
    assert.equal(res.settings.stations[0].id, "demo")
    assert.equal(res.settings.stations[0].maxConcurrentWorktrees, 1)
    assert.equal(res.settings.availableModels.length, 2)
    assert.equal(res.settings.availableModels[0].ref, "anthropic/claude-sonnet-4-5")
    assert.deepEqual(res.settings.availableModels[0].variants, ["high"])

    // Rejects forged approved flag or unexpected changes on get
    const forged = await ctx.__test.invokeTool(
      "pass_settings",
      { action: "get", approved: true },
      { agent: "head-chef", sessionID: "h1" },
    )
    assert.equal(forged.ok, false)
    assert.equal(forged.reason, "invalid_settings_args")
  } finally {
    if (cleanup) await cleanup()
    if (pass) await pass.close()
    sb.cleanup()
  }
})

test("pass_settings fails closed when consent is missing or rejected and modifies zero files", async () => {
  const cases = [
    { name: "missing verifier", noVerifier: true, permissionBehavior: "once", formBehavior: "auto-approve", expectReason: "trusted_consent_unavailable" },
    { name: "permission rejected", noVerifier: false, permissionBehavior: "reject", formBehavior: "auto-approve", expectReason: "consent_permission_rejected" },
    { name: "form rejected", noVerifier: false, permissionBehavior: "once", formBehavior: "reject", expectReason: "consent_rejected" },
    { name: "auto-allow forbidden", noVerifier: false, permissionBehavior: "auto-allow", formBehavior: "auto-approve", expectReason: "consent_auto_allowed_forbidden" },
  ]

  for (const tc of cases) {
    const sb = makeTempSandbox()
    let pass = null
    let cleanup = null
    try {
      const { repo, policyPath, settingsPath, manifestPath, dbPath } = setupSettingsSandbox(sb)
      const origPolicy = fs.readFileSync(policyPath, "utf8")
      const origManifest = fs.readFileSync(manifestPath, "utf8")

      pass = await openPass({ file: dbPath, profile: "home" })
      let t = 1_700_000_000_000
      const ctx = createFakeCtx({
        directory: repo,
        options: { profile: "home", stations: [".opencode/stations/demo.json"] },
        permissionBehavior: tc.permissionBehavior,
        formBehavior: tc.formBehavior,
      })

      cleanup = await start(ctx, {
        pass,
        service,
        product,
        now: () => (t += 10),
        kitchenHome: sb.kitchenHome,
        verifyConsent: tc.noVerifier ? undefined : async () => true,
        disableTimer: true,
        disableEventLoop: true,
      })

      const res = await ctx.__test.invokeTool(
        "pass_settings",
        {
          action: "apply",
          changes: {
            policy: { mode: "triage", memory: true },
            models: { "head-chef": "anthropic/claude-sonnet-4-5" },
            station: { id: "demo", patch: { maxConcurrentWorktrees: 3 } },
          },
        },
        { agent: "head-chef", sessionID: "h1" },
      )
      assert.equal(res.ok, false, tc.name)
      assert.equal(res.reason, tc.expectReason, tc.name)

      // Zero files modified
      assert.equal(fs.readFileSync(policyPath, "utf8"), origPolicy, `${tc.name}: policy.json unchanged`)
      assert.equal(fs.readFileSync(manifestPath, "utf8"), origManifest, `${tc.name}: manifest unchanged`)
      assert.equal(fs.existsSync(settingsPath), false, `${tc.name}: settings.json not created`)
    } finally {
      if (cleanup) await cleanup()
      if (pass) await pass.close()
      sb.cleanup()
    }
  }
})

test("pass_settings consented apply updates models, verifies model availability, and persists 0600 settings.json", async () => {
  const sb = makeTempSandbox()
  let pass = null
  let cleanup = null
  try {
    const { repo, settingsPath, dbPath } = setupSettingsSandbox(sb)
    pass = await openPass({ file: dbPath, profile: "home" })
    let t = 1_700_000_000_000
    const ctx = createFakeCtx({
      directory: repo,
      options: { profile: "home", stations: [".opencode/stations/demo.json"] },
      formBehavior: "auto-approve",
    })
    attachModelDomain(ctx, [
      { providerID: "anthropic", id: "claude-sonnet-4-5", variants: { high: {} } },
      { providerID: "openai", id: "gpt-5.4" },
    ])

    cleanup = await start(ctx, {
      pass,
      service,
      product,
      now: () => (t += 10),
      kitchenHome: sb.kitchenHome,
      verifyConsent: async ({ proposal }) => proposal.action === "update_settings",
      disableTimer: true,
      disableEventLoop: true,
    })

    // Unavailable model rejected BEFORE consent is even requested
    const badModel = await ctx.__test.invokeTool(
      "pass_settings",
      {
        action: "apply",
        changes: { models: { "head-chef": "anthropic/does-not-exist" } },
      },
      { agent: "head-chef", sessionID: "h1" },
    )
    assert.equal(badModel.ok, false)
    assert.equal(badModel.reason, "model_not_available")
    assert.equal(ctx.__test.permissionAsserts.length, 0)

    // Unknown agent rejected
    const badAgent = await ctx.__test.invokeTool(
      "pass_settings",
      {
        action: "apply",
        changes: { models: { "random-agent": "openai/gpt-5.4" } },
      },
      { agent: "head-chef", sessionID: "h1" },
    )
    assert.equal(badAgent.ok, false)
    assert.equal(badAgent.reason, "invalid_model_agent")

    // Valid consented model update
    const okRes = await ctx.__test.invokeTool(
      "pass_settings",
      {
        action: "apply",
        changes: {
          models: {
            "head-chef": "anthropic/claude-sonnet-4-5#high",
            "cook-coder": "openai/gpt-5.4",
          },
        },
      },
      { agent: "head-chef", sessionID: "h1" },
    )
    assert.equal(okRes.ok, true)
    assert.deepEqual(okRes.settings.models, {
      "head-chef": "anthropic/claude-sonnet-4-5#high",
      "cook-coder": "openai/gpt-5.4",
    })

    // Verify 0600 settings.json on disk
    assert.equal(fs.existsSync(settingsPath), true)
    assert.equal(path.basename(settingsPath), SETTINGS_FILENAME)
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(settingsPath).mode & 0o777, 0o600)
    }

    // Verify agent.model was applied via reload
    const headAgent = await ctx.agent.get({ agentID: "head-chef" })
    assert.deepEqual(headAgent.model, {
      providerID: "anthropic",
      id: "claude-sonnet-4-5",
      variant: "high",
    })

    // Verify readSettingsFile reads it cleanly
    const readBack = readSettingsFile({ profile: "home", kitchenHome: sb.kitchenHome })
    assert.equal(readBack.ok, true)
    assert.deepEqual(readBack.settings.models, {
      "head-chef": "anthropic/claude-sonnet-4-5#high",
      "cook-coder": "openai/gpt-5.4",
    })
  } finally {
    if (cleanup) await cleanup()
    if (pass) await pass.close()
    sb.cleanup()
  }
})

test("pass_settings consented apply updates policy, rail, compaction, catalog, jobs, and station concurrency", async () => {
  const sb = makeTempSandbox()
  let pass = null
  let cleanup = null
  let cleanup2 = null
  try {
    const { repo, policyPath, settingsPath, manifestPath, dbPath } = setupSettingsSandbox(sb)
    pass = await openPass({ file: dbPath, profile: "home" })
    let t = 1_700_000_000_000
    const ctx = createFakeCtx({
      directory: repo,
      options: { profile: "home", stations: [".opencode/stations/demo.json"] },
      formBehavior: "auto-approve",
    })

    cleanup = await start(ctx, {
      pass,
      service,
      product,
      now: () => (t += 10),
      kitchenHome: sb.kitchenHome,
      verifyConsent: async ({ proposal }) => proposal.action === "update_settings",
      disableTimer: true,
      disableEventLoop: true,
    })

    const initialRev = cleanup.controller.state.policy.policyRev

    // 1. Policy (mode, memory) + rail + compaction
    const res1 = await ctx.__test.invokeTool(
      "pass_settings",
      {
        action: "apply",
        changes: {
          policy: { mode: "triage", memory: true },
          rail: { autoRefreshSeconds: 15, showAgent: false },
          compaction: { autoCompactTokens: 200_000 },
        },
      },
      { agent: "head-chef", sessionID: "h1" },
    )
    assert.equal(res1.ok, true)
    assert.notEqual(res1.policyRev, initialRev)
    assert.equal(res1.settings.mode, "triage")
    assert.equal(res1.settings.memory, true)
    assert.equal(res1.settings.rail.autoRefreshSeconds, 15)
    assert.equal(res1.settings.rail.showAgent, false)
    assert.equal(res1.settings.rail.servedRetentionHours, 24)
    assert.equal(res1.settings.compaction.autoCompactTokens, 200_000)

    // Verify policy.json keeps exact 10-key schema & 0600 permissions
    const rawPolicy = JSON.parse(fs.readFileSync(policyPath, "utf8"))
    assert.equal(Object.keys(rawPolicy).length, 10)
    assert.equal(rawPolicy.mode, "triage")
    assert.equal(rawPolicy.memory, true)
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(policyPath).mode & 0o777, 0o600)
      assert.equal(fs.statSync(settingsPath).mode & 0o777, 0o600)
    }

    // 2. Catalog, jobs, and station.maxConcurrentWorktrees
    const res2 = await ctx.__test.invokeTool(
      "pass_settings",
      {
        action: "apply",
        changes: {
          catalog: [{ product: "Orchard", area: "Core", station: "demo", requires: [] }],
          jobs: [
            {
              root: repo,
              stations: ["demo"],
              job: {
                id: "gh-poll",
                kind: "deterministic",
                cron: "*/10 * * * *",
                zone: "America/Toronto",
                paused: false,
                catchupMs: 300_000,
              },
            },
          ],
          station: { id: "demo", patch: { maxConcurrentWorktrees: 4 } },
        },
      },
      { agent: "head-chef", sessionID: "h1" },
    )
    assert.equal(res2.ok, true)
    assert.notEqual(res2.policyRev, res1.policyRev)
    assert.equal(res2.settings.catalog.length, 1)
    assert.equal(res2.settings.catalog[0].product, "Orchard")
    assert.equal(res2.settings.jobs.length, 1)
    assert.equal(res2.settings.jobs[0].job.id, "gh-poll")
    assert.equal(res2.settings.stations[0].maxConcurrentWorktrees, 4)

    const diskManifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"))
    assert.equal(diskManifest.maxConcurrentWorktrees, 4)

    // Out-of-bounds station concurrency rejected
    const badStation = await ctx.__test.invokeTool(
      "pass_settings",
      {
        action: "apply",
        changes: { station: { id: "demo", patch: { maxConcurrentWorktrees: 99 } } },
      },
      { agent: "head-chef", sessionID: "h1" },
    )
    assert.equal(badStation.ok, false)
    assert.equal(badStation.reason, "invalid_station_concurrency")

    // Verify persisted settings reload cleanly on restart
    await cleanup()
    cleanup = null

    cleanup2 = await start(ctx, {
      pass,
      service,
      product,
      now: () => (t += 10),
      kitchenHome: sb.kitchenHome,
      disableTimer: true,
      disableEventLoop: true,
    })
    assert.equal(cleanup2.controller.state.policy.mode, "triage")
    assert.equal(cleanup2.controller.state.policy.rail.autoRefreshSeconds, 15)
    assert.equal(cleanup2.controller.state.policy.rail.showAgent, false)
    assert.equal(cleanup2.controller.state.policy.compaction.autoCompactTokens, 200_000)
    assert.equal(cleanup2.controller.state.policy.manifestsById.get("demo").maxConcurrentWorktrees, 4)
  } finally {
    if (cleanup) await cleanup()
    if (cleanup2) await cleanup2()
    if (pass) await pass.close()
    sb.cleanup()
  }
})

test("pass_settings rejects non-Head callers", async () => {
  const sb = makeTempSandbox()
  let pass = null
  let cleanup = null
  try {
    const { repo, dbPath } = setupSettingsSandbox(sb)
    pass = await openPass({ file: dbPath, profile: "home" })
    const ctx = createFakeCtx({
      directory: repo,
      options: { profile: "home", stations: [".opencode/stations/demo.json"] },
    })

    cleanup = await start(ctx, {
      pass,
      service,
      product,
      now: () => 1_700_000_000_000,
      kitchenHome: sb.kitchenHome,
      disableTimer: true,
      disableEventLoop: true,
    })

    await assert.rejects(
      () => ctx.__test.invokeTool("pass_settings", { action: "get" }, { agent: "build", sessionID: "s1" }),
      /cannot invoke pass_settings/,
    )
    await assert.rejects(
      () => ctx.__test.invokeTool("pass_settings", { action: "get" }, { agent: "sous-chef", sessionID: "s2" }),
      /zero tool permissions/,
    )
    await assert.rejects(
      () => ctx.__test.invokeTool("pass_settings", { action: "get" }, { agent: "chef-de-partie", sessionID: "s3" }),
      /cannot invoke pass_settings/,
    )
  } finally {
    if (cleanup) await cleanup()
    if (pass) await pass.close()
    sb.cleanup()
  }
})

test("Rail continues working after consented pass_settings changes policyRev, and still fails closed on external tamper", async () => {
  const sb = makeTempSandbox()
  let pass = null
  let cleanup = null
  try {
    const { repo, policyPath, dbPath } = setupSettingsSandbox(sb)
    pass = await openPass({ file: dbPath, profile: "home" })
    let t = 1_700_000_000_000
    const ctx = createFakeCtx({
      directory: repo,
      options: { profile: "home", stations: [".opencode/stations/demo.json"] },
      formBehavior: "auto-approve",
      enableRpc: true,
    })

    cleanup = await start(ctx, {
      pass,
      service,
      product,
      now: () => (t += 10),
      kitchenHome: sb.kitchenHome,
      verifyConsent: async ({ proposal }) => proposal.action === "update_settings",
      disableTimer: true,
      disableEventLoop: true,
    })

    const railClient = ctx.rpc(RailRpc)
    const beforeSnap = await railClient.snapshot({ query: "", offset: 0 })
    assert.equal(beforeSnap.settings.autoRefreshSeconds, 10)
    assert.equal(beforeSnap.stations[0].capacity, 1)

    // Consented pass_settings update changes policy.json (new policyRev), rail settings, and station capacity
    const applied = await ctx.__test.invokeTool(
      "pass_settings",
      {
        action: "apply",
        changes: {
          policy: { mode: "triage" },
          rail: { autoRefreshSeconds: 25 },
          station: { id: "demo", patch: { maxConcurrentWorktrees: 3 } },
        },
      },
      { agent: "head-chef", sessionID: "h1" },
    )
    assert.equal(applied.ok, true)

    // Rail continues working seamlessly and reflects updated settings + station capacity
    const afterSnap = await railClient.snapshot({ query: "", offset: 0 })
    assert.equal(afterSnap.settings.autoRefreshSeconds, 25)
    assert.equal(afterSnap.stations[0].capacity, 3)

    // External unconsented tamper on disk still fails closed with policy_mismatch
    const tampered = JSON.parse(fs.readFileSync(policyPath, "utf8"))
    tampered.mode = "auto"
    fs.writeFileSync(policyPath, JSON.stringify(tampered, null, 2) + "\n", "utf8")
    fs.chmodSync(policyPath, 0o600)

    await assert.rejects(
      () => railClient.snapshot({ query: "", offset: 0 }),
      (err) => err?.type === "policy_denied" && err?.data?.reason === "policy_mismatch",
    )
  } finally {
    if (cleanup) await cleanup()
    if (pass) await pass.close()
    sb.cleanup()
  }
})
