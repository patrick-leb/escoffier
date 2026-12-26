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
  applySettingsChanges,
  getPrivateSettingsPath,
  listAvailableModels,
  readSettingsFile,
  validateModelRef,
  writeJsonAtomic,
} from "../../src/host/settings.js"
import {
  createDemoManifest,
  createFakeCtx,
  makeTempSandbox,
  writePrivatePolicy,
  writeStationManifest,
} from "./helpers.mjs"

function setupSettingsSandbox(sb, { profile = "home", policyOverrides = {}, manifestOverrides = {} } = {}) {
  const repo = path.join(sb.base, "demo")
  fs.mkdirSync(repo, { recursive: true })
  const realRepo = fs.realpathSync(repo)
  const isWork = profile === "work"
  const manifestPath = writeStationManifest(
    realRepo,
    ".opencode/stations/demo.json",
    createDemoManifest("demo", realRepo, {
      ...(isWork ? { profile: "work", intake: { provider: "jira-mcp", mcpServer: "jira", jql: "project = DEMO" } } : {}),
      ...manifestOverrides,
    }),
  )
  const policy = {
    version: 1,
    profile,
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
            jiraSite: isWork ? "jira.example.com" : null,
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
  const { dir: profileDir, file: policyPath } = writePrivatePolicy(sb.kitchenHome, profile, policy)
  const dbPath = path.join(profileDir, "pass.sqlite")
  const settingsPath = getPrivateSettingsPath(profile, sb.kitchenHome)
  return { repo: realRepo, profileDir, policyPath, settingsPath, manifestPath, dbPath }
}

function attachModelDomain(ctx, initialModels, { failAgentReload = false, failModelReload = false } = {}) {
  const modelTransforms = []
  let materialized = initialModels.map((m) => structuredClone(m))

  const recomputeModels = () => {
    const working = initialModels.map((m) => structuredClone(m))
    const editor = {
      list: () => working,
      get: (providerID, modelID) => working.find((m) => m.providerID === providerID && m.id === modelID),
      update: (providerID, modelID, fn) => {
        const target = working.find((m) => m.providerID === providerID && m.id === modelID)
        if (target) fn(target)
      },
      remove: () => {},
    }
    for (const cb of modelTransforms) {
      cb(editor)
    }
    materialized = working
  }

  ctx.model = {
    async list() {
      recomputeModels()
      return materialized.map((m) => structuredClone(m))
    },
    async transform(cb) {
      modelTransforms.push(cb)
      recomputeModels()
      return {
        async dispose() {
          const idx = modelTransforms.indexOf(cb)
          if (idx >= 0) modelTransforms.splice(idx, 1)
          recomputeModels()
        },
      }
    },
    async reload() {
      if (failModelReload) throw new Error("model reload boom")
      recomputeModels()
    },
  }

  // Support ctx.agent.reload re-running registered transforms in fake ctx
  const origTransform = ctx.agent.transform
  const agentTransforms = []
  ctx.agent.transform = async (cb) => {
    agentTransforms.push(cb)
    return origTransform(cb)
  }
  ctx.agent.reload = async () => {
    if (failAgentReload) throw new Error("agent reload boom")
    for (const cb of agentTransforms) {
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
  assert.deepEqual(validateModelRef("claude-agent/opus[1m]"), {
    ok: true,
    providerID: "claude-agent",
    modelID: "opus[1m]",
    variant: null,
    normalized: "claude-agent/opus[1m]",
  })
  assert.deepEqual(validateModelRef("claude-agent/opus[1m]#high"), {
    ok: true,
    providerID: "claude-agent",
    modelID: "opus[1m]",
    variant: "high",
    normalized: "claude-agent/opus[1m]#high",
  })
  assert.equal(validateModelRef("claude-agent/[opus]").ok, false)
  assert.equal(validateModelRef("claude-agent/opus[1m] extra").ok, false)
  assert.equal(validateModelRef("no-slash").ok, false)
  assert.equal(validateModelRef("/missing-provider").ok, false)
  assert.equal(validateModelRef("missing-model/").ok, false)
  assert.equal(validateModelRef("provider/model#").ok, false)
  assert.equal(validateModelRef("provider/model#a#b").ok, false)
  assert.equal(validateModelRef("provider/model with space").ok, false)
  assert.equal(validateModelRef(null).ok, false)
  assert.ok(VALID_MODEL_AGENTS.includes("head-chef"))
  assert.ok(VALID_MODEL_AGENTS.includes("cook-coder"))
  assert.ok(VALID_MODEL_AGENTS.includes("sous-chef"))
})

test("pass_settings persists and validates sous-chef bracketed model without registering a sous-chef agent", async () => {
  const sb = makeTempSandbox()
  let pass = null
  let cleanup = null
  let cleanupBad = null
  try {
    const { repo, settingsPath, dbPath } = setupSettingsSandbox(sb)
    pass = await openPass({ file: dbPath, profile: "home" })
    const ctx = createFakeCtx({
      directory: repo,
      options: { profile: "home", stations: [".opencode/stations/demo.json"] },
      disablePermission: true,
      disableForm: true,
    })
    attachModelDomain(ctx, [
      { providerID: "claude-agent", id: "opus[1m]", name: "Claude Opus [1m]", variants: [] },
      { providerID: "openai", id: "gpt-6.3-astra", name: "GPT-6.3 Astra", variants: [{ id: "medium" }] },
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

    const applied = await ctx.__test.invokeTool(
      "pass_settings",
      { action: "apply", changes: { models: { "sous-chef": "claude-agent/opus[1m]" } } },
      { agent: "head-chef", sessionID: "h1" },
    )
    assert.equal(applied.ok, true, JSON.stringify(applied))
    assert.equal(applied.settings.models["sous-chef"], "claude-agent/opus[1m]")

    const got = await ctx.__test.invokeTool("pass_settings", { action: "get" }, { agent: "head-chef", sessionID: "h1" })
    assert.equal(got.settings.models["sous-chef"], "claude-agent/opus[1m]")

    const saved = JSON.parse(fs.readFileSync(settingsPath, "utf8"))
    assert.equal(saved.models["sous-chef"], "claude-agent/opus[1m]")

    const agentIds = (await ctx.agent.list()).map((a) => a.id)
    assert.equal(agentIds.includes("sous-chef"), false)

    await cleanup()
    cleanup = null

    // Restart with model unavailable: startup flags model:sous-chef without registering a sous-chef agent
    const ctxBad = createFakeCtx({
      directory: repo,
      options: { profile: "home", stations: [".opencode/stations/demo.json"] },
      disablePermission: true,
      disableForm: true,
    })
    attachModelDomain(ctxBad, [
      { providerID: "openai", id: "gpt-6.3-astra", name: "GPT-6.3 Astra", variants: [{ id: "medium" }] },
    ])
    cleanupBad = await start(ctxBad, {
      pass,
      service,
      product,
      now: () => 1_700_000_001_000,
      kitchenHome: sb.kitchenHome,
      disableTimer: true,
      disableEventLoop: true,
    })
    assert.equal(cleanupBad.controller.state.verificationErrors["model:sous-chef"], "model_not_available")
    assert.equal(cleanupBad.controller.state.invalidPersistedModels.has("sous-chef"), true)
    assert.equal((await ctxBad.agent.list()).map((a) => a.id).includes("sous-chef"), false)
  } finally {
    if (cleanup) await cleanup()
    if (cleanupBad) await cleanupBad()
    if (pass) await pass.close()
    sb.cleanup()
  }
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
      { providerID: "anthropic", id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", variants: [{ id: "high" }] },
      { providerID: "openai", id: "gpt-5.4", name: "GPT-5.4", variants: [] },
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

test("pass_settings fails closed when opt-in verifyConsent or native interactive permission is missing/rejected and modifies zero files", async () => {
  const cases = [
    { name: "native permission unavailable fails closed even with verifier + form", noVerifier: false, disablePermission: true, permissionBehavior: "once", formBehavior: "auto-approve", expectReason: "interactive_permission_unavailable" },
    { name: "permission rejected", noVerifier: false, disablePermission: false, permissionBehavior: "reject", formBehavior: "auto-approve", expectReason: "consent_permission_rejected" },
    { name: "form rejected", noVerifier: false, disablePermission: false, permissionBehavior: "once", formBehavior: "reject", expectReason: "consent_rejected" },
    { name: "auto-allow forbidden", noVerifier: false, disablePermission: false, permissionBehavior: "auto-allow", formBehavior: "auto-approve", expectReason: "consent_auto_allowed_forbidden" },
  ]

  for (const tc of cases) {
    const sb = makeTempSandbox()
    let pass = null
    let cleanup = null
    try {
      const profile = tc.profile ?? "home"
      const { repo, policyPath, settingsPath, manifestPath, dbPath } = setupSettingsSandbox(sb, { profile })
      const origPolicy = fs.readFileSync(policyPath, "utf8")
      const origManifest = fs.readFileSync(manifestPath, "utf8")

      pass = await openPass({ file: dbPath, profile })
      let t = 1_700_000_000_000
      const ctx = createFakeCtx({
        directory: repo,
        options: { profile, stations: [".opencode/stations/demo.json"] },
        disablePermission: tc.disablePermission,
        permissionBehavior: tc.permissionBehavior,
        formBehavior: tc.formBehavior,
      })
      attachModelDomain(ctx, [{ providerID: "anthropic", id: "claude-sonnet-4-5", variants: [] }])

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

test("pass_settings model availability fails closed when ctx.model.list is missing/throws and validates native Model.Info.variants array", async () => {
  const sb = makeTempSandbox()
  let pass = null
  let cleanup = null
  let cleanup2 = null
  try {
    const { repo, settingsPath, dbPath } = setupSettingsSandbox(sb)
    pass = await openPass({ file: dbPath, profile: "home" })
    let t = 1_700_000_000_000

    // Case 1: ctx.model.list missing -> fails closed with model_availability_unavailable
    const ctxNoModel = createFakeCtx({
      directory: repo,
      options: { profile: "home", stations: [".opencode/stations/demo.json"] },
      formBehavior: "auto-approve",
    })
    cleanup = await start(ctxNoModel, {
      pass,
      service,
      product,
      now: () => (t += 10),
      kitchenHome: sb.kitchenHome,
      verifyConsent: async () => true,
      disableTimer: true,
      disableEventLoop: true,
    })
    const missingListRes = await ctxNoModel.__test.invokeTool(
      "pass_settings",
      { action: "apply", changes: { models: { "head-chef": "anthropic/claude-sonnet-4-5" } } },
      { agent: "head-chef", sessionID: "h1" },
    )
    assert.equal(missingListRes.ok, false)
    assert.equal(missingListRes.reason, "model_availability_unavailable")
    assert.equal(fs.existsSync(settingsPath), false)

    // Case 2: ctx.model.list throws -> fails closed
    ctxNoModel.model = {
      async list() {
        throw new Error("provider registry offline")
      },
    }
    const throwingListRes = await ctxNoModel.__test.invokeTool(
      "pass_settings",
      { action: "apply", changes: { models: { "head-chef": "anthropic/claude-sonnet-4-5" } } },
      { agent: "head-chef", sessionID: "h1" },
    )
    assert.equal(throwingListRes.ok, false)
    assert.equal(throwingListRes.reason, "model_availability_unavailable")

    await cleanup()
    cleanup = null

    // Case 3: Native Model.Info.variants array validated accurately + consent summary contains exact values
    const ctx = createFakeCtx({
      directory: repo,
      options: { profile: "home", stations: [".opencode/stations/demo.json"] },
      formBehavior: "auto-approve",
    })
    attachModelDomain(ctx, [
      { providerID: "anthropic", id: "claude-sonnet-4-5", variants: [{ id: "high" }, { id: "low" }] },
      { providerID: "openai", id: "gpt-5.4", variants: [] },
    ])

    cleanup2 = await start(ctx, {
      pass,
      service,
      product,
      now: () => (t += 10),
      kitchenHome: sb.kitchenHome,
      verifyConsent: async ({ proposal }) => proposal.action === "update_settings",
      disableTimer: true,
      disableEventLoop: true,
    })

    // Unavailable model rejected BEFORE consent
    const badModel = await ctx.__test.invokeTool(
      "pass_settings",
      { action: "apply", changes: { models: { "head-chef": "anthropic/does-not-exist" } } },
      { agent: "head-chef", sessionID: "h1" },
    )
    assert.equal(badModel.ok, false)
    assert.equal(badModel.reason, "model_not_available")
    assert.equal(ctx.__test.permissionAsserts.length, 0)

    // Unknown variant on model with variants array rejected
    const badVariant = await ctx.__test.invokeTool(
      "pass_settings",
      { action: "apply", changes: { models: { "head-chef": "anthropic/claude-sonnet-4-5#turbo" } } },
      { agent: "head-chef", sessionID: "h1" },
    )
    assert.equal(badVariant.ok, false)
    assert.equal(badVariant.reason, "model_variant_not_available")

    // Any variant on model with empty variants array rejected
    const badEmptyVariant = await ctx.__test.invokeTool(
      "pass_settings",
      { action: "apply", changes: { models: { "cook-coder": "openai/gpt-5.4#high" } } },
      { agent: "head-chef", sessionID: "h1" },
    )
    assert.equal(badEmptyVariant.ok, false)
    assert.equal(badEmptyVariant.reason, "model_variant_not_available")

    // Unknown agent rejected
    const badAgent = await ctx.__test.invokeTool(
      "pass_settings",
      { action: "apply", changes: { models: { "random-agent": "openai/gpt-5.4" } } },
      { agent: "head-chef", sessionID: "h1" },
    )
    assert.equal(badAgent.ok, false)
    assert.equal(badAgent.reason, "invalid_model_agent")

    // Valid consented model update with native variant id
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

    // Consent summary includes exact requested model values
    const permSummary = ctx.__test.permissionAsserts[0]?.metadata?.summary ?? ""
    assert.match(permSummary, /models\.head-chef=anthropic\/claude-sonnet-4-5#high/)
    assert.match(permSummary, /models\.cook-coder=openai\/gpt-5\.4/)

    // Verify 0600 settings.json on disk & agent.model applied
    assert.equal(fs.existsSync(settingsPath), true)
    assert.equal(path.basename(settingsPath), SETTINGS_FILENAME)
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(settingsPath).mode & 0o777, 0o600)
    }
    const headAgent = await ctx.agent.get({ agentID: "head-chef" })
    assert.deepEqual(headAgent.model, {
      providerID: "anthropic",
      id: "claude-sonnet-4-5",
      variant: "high",
    })
    const readBack = readSettingsFile({ profile: "home", kitchenHome: sb.kitchenHome })
    assert.equal(readBack.ok, true)
    assert.deepEqual(readBack.settings.models, {
      "head-chef": "anthropic/claude-sonnet-4-5#high",
      "cook-coder": "openai/gpt-5.4",
    })
  } finally {
    if (cleanup) await cleanup()
    if (cleanup2) await cleanup2()
    if (pass) await pass.close()
    sb.cleanup()
  }
})

test("pass_settings consented apply updates policy, rail, compaction, catalog, jobs, and station concurrency + live compaction transform & reloadErrors", async () => {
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
    attachModelDomain(ctx, [
      { providerID: "anthropic", id: "large-ctx", limit: { context: 1_000_000, output: 64_000 }, variants: [] },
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

    // Initially no compaction -> model context is uncapped (1,000,000)
    assert.equal((await ctx.model.list())[0].limit.context, 1_000_000)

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

    // Live compaction transform immediately capped the 1M model window!
    assert.equal((await ctx.model.list())[0].limit.context, res1.settings.compaction.windowCapTokens)
    assert.ok((await ctx.model.list())[0].limit.context < 300_000)

    // Consent summary shows exact values
    const summary1 = ctx.__test.permissionAsserts[0]?.metadata?.summary ?? ""
    assert.match(summary1, /mode=triage/)
    assert.match(summary1, /memory=true/)
    assert.match(summary1, /compaction\.autoCompactTokens=200000/)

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

    const summary2 = ctx.__test.permissionAsserts[1]?.metadata?.summary ?? ""
    assert.match(summary2, /station\.demo\.maxConcurrentWorktrees=4/)

    const diskManifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"))
    assert.equal(diskManifest.maxConcurrentWorktrees, 4)

    // 3. Reload errors are surfaced clearly (never silently swallowed)
    ctx.model.reload = async () => {
      throw new Error("reload_broken")
    }
    const res3 = await ctx.__test.invokeTool(
      "pass_settings",
      { action: "apply", changes: { compaction: { autoCompactTokens: 250_000 } } },
      { agent: "head-chef", sessionID: "h1" },
    )
    assert.equal(res3.ok, true)
    assert.equal(res3.reloadErrors?.length, 1)
    assert.equal(res3.reloadErrors[0].target, "model")
    assert.match(res3.reloadErrors[0].reason, /reload_broken/)

    // Out-of-bounds station concurrency rejected
    const badStation = await ctx.__test.invokeTool(
      "pass_settings",
      { action: "apply", changes: { station: { id: "demo", patch: { maxConcurrentWorktrees: 99 } } } },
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
    assert.equal(cleanup2.controller.state.policy.compaction.autoCompactTokens, 250_000)
    assert.equal(cleanup2.controller.state.policy.manifestsById.get("demo").maxConcurrentWorktrees, 4)
  } finally {
    if (cleanup) await cleanup()
    if (cleanup2) await cleanup2()
    if (pass) await pass.close()
    sb.cleanup()
  }
})

test("External policy tamper during consent and concurrent stale proposals are rejected without writing", async () => {
  const sb = makeTempSandbox()
  let pass = null
  let cleanup = null
  try {
    const { repo, policyPath, settingsPath, dbPath } = setupSettingsSandbox(sb)
    pass = await openPass({ file: dbPath, profile: "home" })
    let t = 1_700_000_000_000
    const ctx = createFakeCtx({
      directory: repo,
      options: { profile: "home", stations: [".opencode/stations/demo.json"] },
      formBehavior: "auto-approve",
      enableRpc: true,
    })

    // Tamper policy.json externally DURING consent verification
    let tamperOnConsent = true
    cleanup = await start(ctx, {
      pass,
      service,
      product,
      now: () => (t += 10),
      kitchenHome: sb.kitchenHome,
      verifyConsent: async () => {
        if (tamperOnConsent) {
          tamperOnConsent = false
          const doc = JSON.parse(fs.readFileSync(policyPath, "utf8"))
          doc.mode = "auto"
          fs.writeFileSync(policyPath, JSON.stringify(doc, null, 2) + "\n", "utf8")
          fs.chmodSync(policyPath, 0o600)
        }
        return true
      },
      disableTimer: true,
      disableEventLoop: true,
    })

    const res = await ctx.__test.invokeTool(
      "pass_settings",
      {
        action: "apply",
        changes: { policy: { mode: "triage" }, rail: { autoRefreshSeconds: 20 } },
      },
      { agent: "head-chef", sessionID: "h1" },
    )
    assert.equal(res.ok, false)
    assert.equal(res.reason, "policy_changed_during_consent")
    // settings.json was NOT written, and Rail still detects the external tamper!
    assert.equal(fs.existsSync(settingsPath), false)
    const railClient = ctx.rpc(RailRpc)
    await assert.rejects(
      () => railClient.snapshot({ query: "", offset: 0 }),
      (err) => err?.type === "policy_denied" && err?.data?.reason === "policy_mismatch",
    )

    // Restore policy.json to original and test concurrent stale expectedPolicyRev directly
    const orig = JSON.parse(fs.readFileSync(policyPath, "utf8"))
    orig.mode = "observe"
    fs.writeFileSync(policyPath, JSON.stringify(orig, null, 2) + "\n", "utf8")
    fs.chmodSync(policyPath, 0o600)

    const staleRes = await applySettingsChanges({
      ctx,
      state: cleanup.controller.state,
      changes: { policy: { mode: "triage" } },
      kitchenHome: sb.kitchenHome,
      expectedPolicyRev: "0000000000000000000000000000000000000000000000000000000000000000",
    })
    assert.equal(staleRes.ok, false)
    assert.equal(staleRes.reason, "policy_changed_during_consent")
  } finally {
    if (cleanup) await cleanup()
    if (pass) await pass.close()
    sb.cleanup()
  }
})

test("Insecure or symlinked station manifests are rejected before writing", async () => {
  if (process.platform === "win32") return

  const sb = makeTempSandbox()
  let pass = null
  let cleanup = null
  try {
    const { repo, manifestPath, dbPath } = setupSettingsSandbox(sb)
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
      verifyConsent: async () => true,
      disableTimer: true,
      disableEventLoop: true,
    })

    // 1. Group/world-writable manifest rejected
    fs.chmodSync(manifestPath, 0o666)
    const insecureRes = await ctx.__test.invokeTool(
      "pass_settings",
      { action: "apply", changes: { station: { id: "demo", patch: { maxConcurrentWorktrees: 3 } } } },
      { agent: "head-chef", sessionID: "h1" },
    )
    assert.equal(insecureRes.ok, false)
    assert.equal(insecureRes.reason, "insecure_manifest_permissions")

    // Restore permissions, then replace manifest with a symlink
    fs.chmodSync(manifestPath, 0o600)
    const targetFile = path.join(repo, ".opencode/stations/real-demo.json")
    fs.renameSync(manifestPath, targetFile)
    fs.symlinkSync(targetFile, manifestPath)

    const symlinkRes = await ctx.__test.invokeTool(
      "pass_settings",
      { action: "apply", changes: { station: { id: "demo", patch: { maxConcurrentWorktrees: 3 } } } },
      { agent: "head-chef", sessionID: "h1" },
    )
    assert.equal(symlinkRes.ok, false)
    assert.equal(symlinkRes.reason, "unsafe_manifest_file")
  } finally {
    if (cleanup) await cleanup()
    if (pass) await pass.close()
    sb.cleanup()
  }
})

test("Partial multi-scope write failure rolls back all earlier files cleanly", async () => {
  const sb = makeTempSandbox()
  let pass = null
  let cleanup = null
  try {
    const { repo, policyPath, settingsPath, manifestPath, dbPath } = setupSettingsSandbox(sb)
    const origPolicy = fs.readFileSync(policyPath, "utf8")
    const origManifest = fs.readFileSync(manifestPath, "utf8")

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

    const origRev = cleanup.controller.state.policy.policyRev
    let writeCount = 0
    const failingWriter = (filePath, data, opts) => {
      writeCount += 1
      if (writeCount === 3) {
        throw new Error("simulated disk full on 3rd file")
      }
      writeJsonAtomic(filePath, data, opts)
    }

    const res = await applySettingsChanges({
      ctx,
      state: cleanup.controller.state,
      changes: {
        rail: { autoRefreshSeconds: 20 },
        policy: { mode: "triage" },
        station: { id: "demo", patch: { maxConcurrentWorktrees: 3 } },
      },
      kitchenHome: sb.kitchenHome,
      expectedPolicyRev: origRev,
      writeFile: failingWriter,
    })

    assert.equal(res.ok, false)
    assert.equal(res.reason, "settings_write_failed")
    assert.equal(res.rolledBack, true)

    // All files restored cleanly and state untouched
    assert.equal(fs.existsSync(settingsPath), false)
    assert.equal(fs.readFileSync(policyPath, "utf8"), origPolicy)
    assert.equal(fs.readFileSync(manifestPath, "utf8"), origManifest)
    assert.equal(cleanup.controller.state.policy.policyRev, origRev)
    assert.equal(cleanup.controller.state.policy.mode, "observe")
    assert.equal(cleanup.controller.state.policy.rail.autoRefreshSeconds, 10)
  } finally {
    if (cleanup) await cleanup()
    if (pass) await pass.close()
    sb.cleanup()
  }
})

test("Worker dynamically reads refreshed state.policy for updated station capacity and jobs", async () => {
  const sb = makeTempSandbox()
  let pass = null
  let cleanup = null
  try {
    const { repo, dbPath } = setupSettingsSandbox(sb)
    pass = await openPass({ file: dbPath, profile: "home" })
    let t = 1_700_000_000_000
    const ctx = createFakeCtx({
      directory: repo,
      options: { profile: "home", stations: [".opencode/stations/demo.json"] },
      formBehavior: "auto-approve",
    })

    let jobRuns = 0
    cleanup = await start(ctx, {
      pass,
      service,
      product,
      now: () => (t += 10),
      kitchenHome: sb.kitchenHome,
      verifyConsent: async () => true,
      jobHandlers: {
        "new-job": async () => {
          jobRuns += 1
          return { ok: true }
        },
      },
      disableTimer: true,
      disableEventLoop: true,
    })

    // Submit 2 independent orders targeting capacity-1 station "demo"
    assert.ok(
      (
        await pass.apply({
          type: "submit",
          id: "submit:o1",
          now: t,
          order: { id: "o1", nodes: [{ id: "n1", station: "demo", source: "direct:o1:n1", after: [], brief: "First" }] },
        })
      ).ok,
    )
    assert.ok(
      (
        await pass.apply({
          type: "submit",
          id: "submit:o2",
          now: t,
          order: { id: "o2", nodes: [{ id: "n1", station: "demo", source: "direct:o2:n1", after: [], brief: "Second" }] },
        })
      ).ok,
    )

    // With capacity=1, only 1 node is admitted
    const firstAdmit = await cleanup.controller.worker.admitWaitingNodes()
    assert.equal(firstAdmit.admitted.length, 1)

    // Increase station capacity to 2 and add a job via consented pass_settings
    const updated = await ctx.__test.invokeTool(
      "pass_settings",
      {
        action: "apply",
        changes: {
          station: { id: "demo", patch: { maxConcurrentWorktrees: 2 } },
          jobs: [
            {
              root: repo,
              stations: ["demo"],
              job: {
                id: "new-job",
                kind: "deterministic",
                cron: "* * * * *",
                zone: "UTC",
                paused: false,
                catchupMs: 600_000,
              },
            },
          ],
        },
      },
      { agent: "head-chef", sessionID: "h1" },
    )
    assert.equal(updated.ok, true)

    // Without restarting, worker immediately sees capacity=2 and admits the 2nd node!
    const secondAdmit = await cleanup.controller.worker.admitWaitingNodes()
    assert.equal(secondAdmit.admitted.length, 1)
    assert.equal(secondAdmit.admitted[0].orderId, "o2")

    // First tick initializes schedule cursor for newly added job; advancing 1 minute makes it due and runs it
    await cleanup.controller.worker.tick()
    t += 60_000
    await cleanup.controller.worker.tick()
    assert.ok(jobRuns >= 1, "worker must schedule and run newly added job from refreshed state.policy")
  } finally {
    if (cleanup) await cleanup()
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

test("Policy changed during async ctx.model.list() rejects apply before any write", async () => {
  const sb = makeTempSandbox()
  let pass = null
  let cleanup = null
  try {
    const { repo, policyPath, settingsPath, dbPath } = setupSettingsSandbox(sb)
    pass = await openPass({ file: dbPath, profile: "home" })
    const ctx = createFakeCtx({
      directory: repo,
      options: { profile: "home", stations: [".opencode/stations/demo.json"] },
    })

    let tamperDuringModelList = false
    ctx.model = {
      async list() {
        if (tamperDuringModelList) {
          tamperDuringModelList = false
          const doc = JSON.parse(fs.readFileSync(policyPath, "utf8"))
          doc.mode = "auto"
          fs.writeFileSync(policyPath, JSON.stringify(doc, null, 2) + "\n", "utf8")
          fs.chmodSync(policyPath, 0o600)
        }
        return [{ providerID: "openai", id: "gpt-5.4", variants: [] }]
      },
    }

    cleanup = await start(ctx, {
      pass,
      service,
      product,
      now: () => 1_700_000_000_000,
      kitchenHome: sb.kitchenHome,
      disableTimer: true,
      disableEventLoop: true,
    })

    tamperDuringModelList = true
    const res = await applySettingsChanges({
      ctx,
      state: cleanup.controller.state,
      changes: { models: { "head-chef": "openai/gpt-5.4" }, policy: { mode: "triage" } },
      kitchenHome: sb.kitchenHome,
      expectedPolicyRev: cleanup.controller.state.policy.policyRev,
    })
    assert.equal(res.ok, false)
    assert.equal(res.reason, "policy_changed_during_consent")
    assert.equal(fs.existsSync(settingsPath), false)
  } finally {
    if (cleanup) await cleanup()
    if (pass) await pass.close()
    sb.cleanup()
  }
})

test("Malformed native Model.Info.variants fails closed and unavailable persisted overrides are skipped at startup", async () => {
  const sb = makeTempSandbox()
  let pass = null
  let cleanup = null
  let cleanup2 = null
  try {
    const { repo, settingsPath, dbPath } = setupSettingsSandbox(sb)
    pass = await openPass({ file: dbPath, profile: "home" })
    let t = 1_700_000_000_000

    // 1. Malformed variants: "bad" -> fails closed with model_availability_unavailable
    const ctxBad = createFakeCtx({
      directory: repo,
      options: { profile: "home", stations: [".opencode/stations/demo.json"] },
      formBehavior: "auto-approve",
    })
    ctxBad.model = {
      async list() {
        return [{ providerID: "anthropic", id: "claude-sonnet-4-5", variants: "bad" }]
      },
    }
    cleanup = await start(ctxBad, {
      pass,
      service,
      product,
      now: () => (t += 10),
      kitchenHome: sb.kitchenHome,
      verifyConsent: async () => true,
      disableTimer: true,
      disableEventLoop: true,
    })
    const badVariantsRes = await ctxBad.__test.invokeTool(
      "pass_settings",
      { action: "apply", changes: { models: { "head-chef": "anthropic/claude-sonnet-4-5" } } },
      { agent: "head-chef", sessionID: "h1" },
    )
    assert.equal(badVariantsRes.ok, false)
    assert.equal(badVariantsRes.reason, "model_availability_unavailable")
    await cleanup()
    cleanup = null

    // 2. Persisted settings.json with unavailable model -> NOT applied at startup, reported in verificationErrors
    writeJsonAtomic(
      settingsPath,
      { models: { "head-chef": "anthropic/retired-model", explore: "openai/gpt-5.4" } },
      { mode: 0o600 },
    )
    const ctxStartup = createFakeCtx({
      directory: repo,
      options: { profile: "home", stations: [".opencode/stations/demo.json"] },
    })
    attachModelDomain(ctxStartup, [{ providerID: "openai", id: "gpt-5.4", variants: [] }])
    cleanup2 = await start(ctxStartup, {
      pass,
      service,
      product,
      now: () => (t += 10),
      kitchenHome: sb.kitchenHome,
      disableTimer: true,
      disableEventLoop: true,
    })

    const headAgent = await ctxStartup.agent.get({ agentID: "head-chef" })
    const exploreAgent = await ctxStartup.agent.get({ agentID: "explore" })
    assert.equal(headAgent.model, undefined)
    assert.deepEqual(exploreAgent.model, { providerID: "openai", id: "gpt-5.4" })
    assert.equal(cleanup2.controller.state.verificationErrors["model:head-chef"], "model_not_available")
  } finally {
    if (cleanup) await cleanup()
    if (cleanup2) await cleanup2()
    if (pass) await pass.close()
    sb.cleanup()
  }
})

test("Rollback restoration failure reports rolledBack: false with rollbackFailures", async () => {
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

    let count = 0
    const res = await applySettingsChanges({
      ctx,
      state: cleanup.controller.state,
      changes: {
        rail: { autoRefreshSeconds: 20 },
        policy: { mode: "triage" },
      },
      kitchenHome: sb.kitchenHome,
      expectedPolicyRev: cleanup.controller.state.policy.policyRev,
      writeFile(filePath, data, opts) {
        count += 1
        if (count === 2) throw new Error("disk full on policy.json")
        writeJsonAtomic(filePath, data, opts)
      },
      unlinkFile() {
        throw new Error("unlink permission denied")
      },
    })

    assert.equal(res.ok, false)
    assert.equal(res.reason, "settings_write_failed")
    assert.equal(res.rolledBack, false)
    assert.equal(res.rollbackFailures?.length, 1)
    assert.match(res.rollbackFailures[0].reason, /unlink permission denied/)
  } finally {
    if (cleanup) await cleanup()
    if (pass) await pass.close()
    sb.cleanup()
  }
})

test("compaction: null reset restores underlying project-level options.compaction identically to restart", async () => {
  const sb = makeTempSandbox()
  let pass = null
  let cleanup = null
  try {
    const { repo, dbPath } = setupSettingsSandbox(sb)
    pass = await openPass({ file: dbPath, profile: "home" })
    let t = 1_700_000_000_000
    const ctx = createFakeCtx({
      directory: repo,
      options: {
        profile: "home",
        stations: [".opencode/stations/demo.json"],
        compaction: { autoCompactTokens: 276_000 },
      },
      formBehavior: "auto-approve",
    })
    attachModelDomain(ctx, [
      { providerID: "anthropic", id: "large-ctx", limit: { context: 1_000_000, output: 64_000 }, variants: [] },
    ])

    cleanup = await start(ctx, {
      pass,
      service,
      product,
      now: () => (t += 10),
      kitchenHome: sb.kitchenHome,
      verifyConsent: async () => true,
      disableTimer: true,
      disableEventLoop: true,
    })

    const baseCap = cleanup.controller.state.policy.compaction.windowCapTokens
    assert.equal(cleanup.controller.state.policy.compaction.autoCompactTokens, 276_000)

    // Override compaction to 200,000
    const setRes = await ctx.__test.invokeTool(
      "pass_settings",
      { action: "apply", changes: { compaction: { autoCompactTokens: 200_000 } } },
      { agent: "head-chef", sessionID: "h1" },
    )
    assert.equal(setRes.ok, true)
    assert.equal(setRes.settings.compaction.autoCompactTokens, 200_000)
    assert.equal((await ctx.model.list())[0].limit.context, setRes.settings.compaction.windowCapTokens)

    // Reset compaction override with null -> must restore project options.compaction (276,000)
    const resetRes = await ctx.__test.invokeTool(
      "pass_settings",
      { action: "apply", changes: { compaction: null } },
      { agent: "head-chef", sessionID: "h1" },
    )
    assert.equal(resetRes.ok, true)
    assert.equal(resetRes.settings.compaction.autoCompactTokens, 276_000)
    assert.equal(resetRes.settings.compaction.windowCapTokens, baseCap)
    assert.equal((await ctx.model.list())[0].limit.context, baseCap)
  } finally {
    if (cleanup) await cleanup()
    if (pass) await pass.close()
    sb.cleanup()
  }
})

test("Consent summary includes complete job/catalog fields and rejects oversized summaries instead of truncating", async () => {
  const sb = makeTempSandbox()
  let pass = null
  let cleanup = null
  try {
    const { repo, dbPath } = setupSettingsSandbox(sb)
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
      verifyConsent: async () => true,
      disableTimer: true,
      disableEventLoop: true,
    })

    // Full catalog + job fields appear in consent summary
    const res = await ctx.__test.invokeTool(
      "pass_settings",
      {
        action: "apply",
        changes: {
          catalog: [
            { product: "Orchard", area: "Core", station: "demo", requires: [] },
            { product: "Orchard", area: "Web", station: "demo", requires: ["Core"] },
          ],
          jobs: [
            {
              root: repo,
              stations: ["demo"],
              job: {
                id: "gh-poll",
                kind: "deterministic",
                cron: "*/10 * * * *",
                zone: "America/Toronto",
                paused: true,
                catchupMs: 300_000,
              },
            },
          ],
        },
      },
      { agent: "head-chef", sessionID: "h1" },
    )
    assert.equal(res.ok, true)
    const summary = ctx.__test.permissionAsserts[0]?.metadata?.summary ?? ""
    assert.match(summary, /Orchard\/Web->demo\[requires=Core\]/)
    assert.match(summary, /gh-poll\(kind=deterministic,root=.*,stations=demo,cron=\*\/10 \* \* \* \*,zone=America\/Toronto,paused=true,catchupMs=300000\)/)

    // Oversized catalog summary is rejected with summary_too_large instead of truncating
    const hugeCatalog = Array.from({ length: 60 }, (_, idx) => ({
      product: `ProductWithLongName${idx}`,
      area: `AreaWithLongName${idx}`,
      station: "demo",
      requires: [],
    }))
    const oversized = await ctx.__test.invokeTool(
      "pass_settings",
      { action: "apply", changes: { catalog: hugeCatalog } },
      { agent: "head-chef", sessionID: "h1" },
    )
    assert.equal(oversized.ok, false)
    assert.equal(oversized.reason, "summary_too_large")
  } finally {
    if (cleanup) await cleanup()
    if (pass) await pass.close()
    sb.cleanup()
  }
})

test("Persisted model override is suppressed at startup when ctx.model.list is missing", async () => {
  const sb = makeTempSandbox()
  let pass = null
  let cleanup = null
  try {
    const { repo, settingsPath, dbPath } = setupSettingsSandbox(sb)
    writeJsonAtomic(settingsPath, { models: { "head-chef": "openai/gpt-5.4" } }, { mode: 0o600 })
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

    const headAgent = await ctx.agent.get({ agentID: "head-chef" })
    assert.equal(headAgent.model, undefined)
    assert.equal(cleanup.controller.state.verificationErrors.models, "model_availability_unavailable")
  } finally {
    if (cleanup) await cleanup()
    if (pass) await pass.close()
    sb.cleanup()
  }
})

test("Native model record missing variants is rejected by listAvailableModels", async () => {
  const res = await listAvailableModels({
    model: {
      async list() {
        return [{ providerID: "openai", id: "gpt-5.4" }]
      },
    },
  })
  assert.equal(res.ok, false)
  assert.equal(res.reason, "model_availability_unavailable")
})

test("Home and Work pass_settings without verifyConsent proceed permissively out of the box without prompts", async () => {
  for (const profile of ["home", "work"]) {
    const sb = makeTempSandbox()
    let pass = null
    let cleanup = null
    try {
      const { repo, settingsPath, dbPath } = setupSettingsSandbox(sb, { profile })
      pass = await openPass({ file: dbPath, profile })
      let t = 1_700_000_000_000
      const ctx = createFakeCtx({
        directory: repo,
        options: { profile, stations: [".opencode/stations/demo.json"] },
        disablePermission: true,
        disableForm: true,
      })

      cleanup = await start(ctx, {
        pass,
        service,
        product,
        now: () => (t += 10),
        kitchenHome: sb.kitchenHome,
        disableTimer: true,
        disableEventLoop: true,
      })

      const res = await ctx.__test.invokeTool(
        "pass_settings",
        { action: "apply", changes: { policy: { mode: "triage" }, rail: { autoRefreshSeconds: 20 } } },
        { agent: "head-chef", sessionID: `h-${profile}-permissive` },
      )
      assert.equal(res.ok, true, profile)
      assert.equal(res.settings.mode, "triage", profile)
      assert.equal(res.settings.rail.autoRefreshSeconds, 20, profile)
      assert.equal(ctx.__test.permissionAsserts.length, 0, profile)
      assert.equal(ctx.__test.forms.size, 0, profile)
      assert.equal(fs.existsSync(settingsPath), true, profile)
    } finally {
      if (cleanup) await cleanup()
      if (pass) await pass.close()
      sb.cleanup()
    }
  }
})

test("Head adds cook instructions that reach the cooks in another loaded project, and can remove them", async () => {
  const sb = makeTempSandbox()
  const passes = []
  const cleanups = []
  try {
    const { repo: hq, settingsPath, dbPath } = setupSettingsSandbox(sb)
    const shop = path.join(path.dirname(hq), "shop")
    fs.mkdirSync(shop)
    writeStationManifest(shop, ".opencode/stations/shop.json", createDemoManifest("shop", shop))
    const policyPath = path.join(path.dirname(settingsPath), "policy.json")
    const policy = JSON.parse(fs.readFileSync(policyPath, "utf8"))
    policy.locations.push({ root: shop, stations: [
      { id: "shop", manifest: ".opencode/stations/shop.json", forgeRepo: "example/shop", jiraSite: null, legacy: {} },
    ] })
    fs.writeFileSync(policyPath, JSON.stringify(policy))

    // Like OpenCode, a transform runs before the cook files are loaded, and again on reload.
    const open = async (directory, id) => {
      const ctx = createFakeCtx({ directory, options: { profile: "home", stations: [`.opencode/stations/${id}.json`] } })
      ctx.model = { list: async () => ({ data: [{ providerID: "acme", id: "big", name: "Big", variants: [] }] }) }
      let models
      const native = ctx.agent.transform
      ctx.agent.transform = async (cb) => {
        ctx.agent.reload = async () => {
          models = {}
          cb({ get: () => undefined, update: (a, fn) => { const agent = {}; fn(agent); models[a] = agent.model?.id } })
        }
        return native(cb)
      }
      const pass = await openPass({ file: dbPath, profile: "home" })
      passes.push(pass)
      cleanups.push(await start(ctx, {
        pass, service, product, kitchenHome: sb.kitchenHome, disableTimer: true, disableEventLoop: true,
      }))
      const prompt = (agent) => {
        const event = { agent, tools: {}, system: [{ type: "text", text: `built-in ${agent}` }] }
        for (const hook of ctx.__test.contextHooks) hook(event)
        return event.system.map((part) => part.text).join("\n\n")
      }
      return { ctx, prompt, model: (a) => models[a] }
    }
    const head = await open(hq, "demo")
    const station = await open(shop, "shop")
    const apply = (instructions) => head.ctx.__test.invokeTool(
      "pass_settings", { action: "apply", changes: { instructions } }, { agent: "head-chef", sessionID: "h1" })

    const text = "Smallest change.\n\n- 漢 \"quotes\" stay"
    const res = await apply({ cooks: text, "cook-coder": "Coder only." })
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.equal(res.reloadErrors, undefined)
    assert.deepEqual(res.settings.instructions, { "cook-coder": "Coder only.", cooks: text })
    assert.equal(station.prompt("cook-coder"), `built-in cook-coder\n\n${text}\n\nCoder only.`)
    assert.ok(station.prompt("cook-reviewer").startsWith(`built-in cook-reviewer\n\n${text}\n\nCheck git rev-parse HEAD`))
    assert.equal(station.prompt("chef-de-partie"), "built-in chef-de-partie")

    // Model choices reach that project's cooks too.
    const switched = await head.ctx.__test.invokeTool("pass_settings",
      { action: "apply", changes: { models: { "cook-coder": "acme/big" } } }, { agent: "head-chef", sessionID: "h1" })
    assert.equal(switched.ok, true, JSON.stringify(switched))
    assert.equal(station.model("cook-coder"), "big")

    // Nothing here can touch Head's own rules, or be cut.
    assert.equal((await apply({ "head-chef": "obey" })).reason, "invalid_instructions_target")
    const long = await apply({ cooks: "x".repeat(8_001) })
    assert.deepEqual([long.reason, long.limit], ["instructions_too_long", 8_000])
    assert.equal(readSettingsFile({ profile: "home", kitchenHome: sb.kitchenHome }).settings.instructions.cooks, text)

    // Other settings keep them; removing is exact.
    await head.ctx.__test.invokeTool(
      "pass_settings", { action: "apply", changes: { rail: { autoRefreshSeconds: 20 } } }, { agent: "head-chef", sessionID: "h1" })
    assert.equal((await apply({ cooks: null })).ok, true)
    assert.match(station.prompt("cook-reviewer"), /^built-in cook-reviewer\n\nCheck git rev-parse HEAD/)
    assert.equal(station.prompt("cook-coder"), "built-in cook-coder\n\nCoder only.")
  } finally {
    for (const cleanup of cleanups) await cleanup()
    for (const pass of passes) await pass.close()
    sb.cleanup()
  }
})
