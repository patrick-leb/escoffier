import { execFile } from "node:child_process"
import os from "node:os"
import { randomUUID } from "node:crypto"
import { promisify } from "node:util"
import { Plugin } from "@opencode/plugin"
import * as service from "../service/index.js"
import * as product from "../product/index.js"
import { registerAndVerifyAgents } from "./agents.js"
import { registerCompactionModelTransform } from "./compaction.js"
import { createDiagLog } from "./diag-log.js"
import { probeMemoryStatus } from "./memory.js"
import { loadAndIntersectPolicy, resolveKitchenHome } from "./policy.js"
import { bindProviders, subscribeSlack } from "./providers.js"
import { registerRailRpc } from "./rail.js"
import { mergePersistedSettingsIntoPolicy, readSettingsFile } from "./settings.js"
import { registerTools } from "./tools.js"
import { createWorker } from "./worker.js"

export { consentMessage, createSignedConsentVerifier } from "./approval.js"

// Read-only by construction: the evidence reader refuses any command outside its allowlist.
async function runForge(cmd, args) {
  const { stdout } = await promisify(execFile)(cmd, args, { timeout: 30_000, maxBuffer: 32 * 1024 * 1024 })
  return stdout
}

// Only a trusted installation wrapper supplies ports. Never resolve code or
// handler names from project options, manifests, or queued task payloads.
export function createEscoffierPlugin(providers) {
  if (providers !== undefined && !["home", "work"].includes(providers?.profile)) {
    throw new TypeError("Provider installations must pin a profile")
  }
  return Plugin.define({
    id: "escoffier",
    async setup(ctx) {
      let pass
      try {
        const cleanup = await start(ctx, {
          service,
          product,
          providers: providers ?? {},
          forgeRead: product.createGitHubEvidenceReader({ run: runForge }),
          installedProfile: process.env.ESCOFFIER_PROFILE ?? providers?.profile,
          async openPass(options) {
            const mod = await import("../pass/index.js")
            pass = await mod.openPass(options)
            return pass
          },
        })
        return async () => {
          try {
            await cleanup()
          } finally {
            await pass?.close()
          }
        }
      } catch (error) {
        await pass?.close()
        throw error
      }
    },
  })
}

/**
 * Starts the Escoffier host runtime for a single OpenCode location context.
 * Contract (`docs/escoffier/contracts.md`):
 *   `async start(ctx, { pass, service, product, now })` -> async cleanup function.
 */
export async function start(ctx, deps = {}) {
  const now = typeof deps.now === "function" ? deps.now : () => Date.now()
  const homeDir = deps.homeDir ?? os.homedir()
  const kitchenHome = deps.kitchenHome ?? resolveKitchenHome(deps.env ?? process.env, homeDir)
  const installedProfile = deps.installedProfile ?? deps.env?.ESCOFFIER_PROFILE ?? null
  const workerId = deps.workerId ?? `worker-${randomUUID()}`
  const diagLog = createDiagLog({
    maxEntries: deps.diagLogMaxEntries ?? 500,
    now,
    homeDir,
  })

  const policy = loadAndIntersectPolicy({
    options: ctx?.options ?? {},
    locationDirectory: ctx?.location?.directory,
    installedProfile,
    kitchenHome,
    homeDir,
  })
  if (policy.ok) {
    diagLog.record({
      level: "info",
      component: "host",
      event: "policy_loaded",
      code: policy.profile,
      message: `Loaded ${policy.profile} policy (mode=${policy.mode})`,
      meta: { profile: policy.profile, mode: policy.mode, policyRev: policy.policyRev, stations: policy.stationsById.size },
    })
  } else {
    diagLog.record({
      level: "error",
      component: "host",
      event: "policy_failed",
      code: policy.reason ?? "invalid_policy",
      message: `Policy load failed: ${policy.reason ?? "unknown"}`,
      meta: { location: ctx?.location?.directory ?? null },
    })
  }

  // Optional Kitchen Memory probe: failure/absence degrades cleanly and NEVER halts dispatch
  const memoryStatus = await probeMemoryStatus({
    policy,
    env: deps.env ?? process.env,
    deps,
    now,
    homeDir,
  })
  const memoryHealth = memoryStatus.legacyHealth
  diagLog.record({
    level: memoryStatus.state === "enabled" || memoryStatus.state === "disabled" ? "info" : "warn",
    component: "memory",
    event: "memory_probe",
    code: memoryStatus.reason,
    message: `Memory probe: ${memoryStatus.state}`,
    meta: { state: memoryStatus.state, backend: memoryStatus.backend, latencyMs: memoryStatus.latencyMs, httpStatus: memoryStatus.httpStatus },
  })

  let persistedSettings = { models: {}, rail: null, compaction: null }
  let settingsError = null
  if (policy.ok) {
    const settingsRes = readSettingsFile({ profile: policy.profile, kitchenHome })
    if (settingsRes.ok) {
      persistedSettings = settingsRes.settings
      mergePersistedSettingsIntoPolicy(policy, persistedSettings)
    } else {
      settingsError = settingsRes.reason
      diagLog.record({
        level: "warn",
        component: "settings",
        event: "settings_error",
        code: settingsError,
        message: `Persisted settings failed to load: ${settingsError}`,
      })
    }
  }

  const state = {
    policy,
    settings: persistedSettings,
    settingsError,
    memoryHealth,
    memoryStatus,
    diagLog,
    hasVerifyConsent: false,
    enabledAgents: {},
    verificationErrors: {},
  }

  let pass = policy.ok ? deps.pass ?? null : null
  if (policy.ok && deps.openPass) {
    try {
      pass = await deps.openPass({ file: policy.dbPath, profile: policy.profile })
      diagLog.record({
        level: "info",
        component: "pass",
        event: "pass_ready",
        code: policy.profile,
        message: "Pass ledger opened",
      })
    } catch (err) {
      pass = null
      diagLog.record({
        level: "error",
        component: "pass",
        event: "pass_open_failed",
        code: err?.code ?? "open_failed",
        message: err?.message ?? "Failed to open Pass ledger",
      })
    }
  } else if (policy.ok && pass) {
    diagLog.record({
      level: "info",
      component: "pass",
      event: "pass_ready",
      code: policy.profile,
      message: "Pass ledger attached",
    })
  }
  const service = deps.service ?? null
  const product = deps.product ?? null

  const registrations = []

  const providers = pass && deps.providers?.profile === policy.profile ? deps.providers : null
  if (deps.providers) {
    // Only installation code supplies attestations. Never copy ctx.options into deps.
    deps = {
      ...deps,
      verifyConsent: Object.hasOwn(providers ?? {}, "verifyConsent") ? providers.verifyConsent : null,
      verifyJiraScope: Object.hasOwn(providers ?? {}, "verifyJiraScope") ? providers.verifyJiraScope : null,
    }
  }
  state.hasVerifyConsent = typeof deps.verifyConsent === "function"

  // Register and verify agents (fail closed if isolation cannot be verified)
  const agentResult = await registerAndVerifyAgents(ctx, state, pass && deps.verifyJiraScope)
  registrations.push(...agentResult.registrations)
  state.enabledAgents = agentResult.enabledAgents
  state.verificationErrors = agentResult.verificationErrors
  diagLog.record({
    level: Object.keys(agentResult.verificationErrors).length > 0 ? "warn" : "info",
    component: "agents",
    event: "agents_verified",
    code: Object.keys(agentResult.verificationErrors).length > 0 ? "verification_errors" : "ok",
    message: `Agents verified (head=${Boolean(agentResult.enabledAgents["head-chef"])}, sous=${Boolean(agentResult.enabledAgents["sous-chef"])}, aboyeur=${Boolean(agentResult.enabledAgents["aboyeur-jira"])})`,
    meta: { enabledAgents: agentResult.enabledAgents, errorCount: Object.keys(agentResult.verificationErrors).length },
  })

  // Register opt-in HQ compaction model window cap (no-op unless compaction is enabled)
  const compactionRegs = await registerCompactionModelTransform({ ctx, policy, state, registrations })
  registrations.push(...compactionRegs)

  if (pass && deps.providers) {
    const jobHandlers = bindProviders({ ctx, state, providers })
    // An unconfigured location must not lease another installation's jobs.
    const filterLocalJobs = (pol) => {
      pol.localJobs = pol.localJobs.filter(({ job }) =>
        job.kind === "agent" ? state.enabledAgents["aboyeur-jira"] : Object.hasOwn(jobHandlers, job.id))
    }
    filterLocalJobs(policy)
    state.filterLocalJobs = filterLocalJobs
    deps = { ...deps, jobHandlers }
  }

  // Create worker pump (disabled automatically if policy failed or pass is null)
  const worker = createWorker({
    ctx,
    pass,
    service,
    product,
    policy,
    state,
    now,
    kitchenHome,
    workerId,
    deps,
  })

  // Register scoped tools (pass_status remains available to Head to inspect disabled/degraded state)
  const toolRegs = await registerTools({
    ctx,
    pass,
    service,
    product,
    state,
    worker,
    now,
    kitchenHome,
    homeDir,
    installedProfile,
    deps,
  })
  registrations.push(...toolRegs)
  diagLog.record({
    level: toolRegs.length > 0 ? "info" : "warn",
    component: "tools",
    event: "tool_registered",
    code: toolRegs.length > 0 ? "ok" : "unavailable",
    message: `Registered ${toolRegs.length} tool transform(s)`,
  })

  // Register read-only rail RPC for validated location/profile (zero tool grants, safe on old hosts)
  const railRegs = await registerRailRpc({
    ctx,
    pass,
    state,
    now,
    installedProfile,
    kitchenHome,
    homeDir,
    deps,
  })
  registrations.push(...railRegs)

  const stopSlack = await subscribeSlack({ ctx, state, providers, worker, now })

  // Subscribe to relevant events as hints only (reconcile on wake/tick)
  const eventController = new AbortController()
  let eventLoopPromise = null
  if (policy.ok && pass && ctx?.event?.subscribe && deps.disableEventLoop !== true) {
    eventLoopPromise = (async () => {
      try {
        for await (const ev of ctx.event.subscribe({
          types: ["config.updated", "session.idle"],
          signal: eventController.signal,
        })) {
          if (eventController.signal.aborted) break
          if (ev?.type === "config.updated" || ev?.type === "session.idle") {
            void worker.tick().catch(() => {})
          }
        }
      } catch {
        // Stream aborted during cleanup
      }
    })()
  }

  if (policy.ok && pass) {
    worker.startLoop()
  }

  let cleaned = false
  const cleanup = async () => {
    if (cleaned) return
    cleaned = true
    eventController.abort()
    await Promise.all([stopSlack?.(), worker.stop()])
    if (eventLoopPromise) {
      await eventLoopPromise.catch(() => {})
    }
    for (const reg of registrations) {
      if (reg && typeof reg.dispose === "function") {
        await reg.dispose().catch(() => {})
      }
    }
  }

  // Attach controller handle for deterministic test driving (no effect on Plugin cleanup contract)
  cleanup.controller = {
    state,
    worker,
  }

  return cleanup
}
