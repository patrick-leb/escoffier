import { execFile } from "node:child_process"
import os from "node:os"
import { randomUUID } from "node:crypto"
import { setTimeout as sleep } from "node:timers/promises"
import { promisify } from "node:util"
import { Plugin } from "@opencode/plugin"
import * as service from "../service/index.js"
import * as product from "../product/index.js"
import { runAdminForge } from "./admin.js"
import { registerAndVerifyAgents } from "./agents.js"
import { registerCompactionModelTransform, registerPreCompactionHook } from "./compaction.js"
import { STATION_AGENT_ID } from "./constants.js"
import { handleCompactionEvent } from "./knowledge.js"
import { loadAndIntersectPolicy, resolveKitchenHome, safeRealpath } from "./policy.js"
import { bindProviders, subscribeSlack } from "./providers.js"
import { reportProblem } from "./problems.js"
import { registerRailRpc } from "./rail.js"
import { createRailPrReader } from "./rail-pr.js"
import { followSettings, mergePersistedSettingsIntoPolicy, readSettingsFile, sleepingProjects } from "./settings.js"
import { registerTools } from "./tools.js"
import { createWorker, wakeScope } from "./worker.js"

export { consentMessage, createSignedConsentVerifier } from "./approval.js"
export { createGitHubBacklogBinding, preflightBacklogJob } from "./backlog.js"
export {
  advancePrograms,
  expandProgramBlueprint,
  listProgramBlueprints,
  readConfinedStageManifest,
  summarizeProgramPlan,
  validateProgramSpec,
} from "./programs.js"

const SUPERVISOR_BINDING_PREFIX = "supervisor:"

/**
 * Resolves a validated station ID from a binding record against `policy.stationsById`.
 * Supports explicit `data.stationId`, `supervisor:<stationId>`, and per-order
 * `<stationId>:<orderId>` / `<stationId>:<orderId>:<nodeId>` station bindings.
 */
export function resolveStationIdFromBinding(binding, policy) {
  const stationsById = policy?.stationsById
  if (!binding || !stationsById || typeof stationsById.has !== "function") {
    return null
  }
  const explicitStationId = binding?.data?.stationId
  if (typeof explicitStationId === "string" && stationsById.has(explicitStationId)) {
    return explicitStationId
  }
  if (binding?.data?.agent === STATION_AGENT_ID && typeof binding.key === "string") {
    let stationId = ""
    if (binding.key.startsWith(SUPERVISOR_BINDING_PREFIX)) {
      stationId = binding.key.slice(SUPERVISOR_BINDING_PREFIX.length)
    } else {
      const colon = binding.key.indexOf(":")
      if (colon > 0) stationId = binding.key.slice(0, colon)
    }
    if (stationId && stationsById.has(stationId)) {
      return stationId
    }
  }
  return null
}

// Read-only by construction: the evidence reader refuses any command outside its allowlist.
async function runForge(cmd, args) {
  const { stdout } = await promisify(execFile)(cmd, args, { timeout: 30_000, maxBuffer: 32 * 1024 * 1024 })
  return stdout
}

// Short-timeout read-only forge runner for Rail PR reconciliation.
async function runRailForge(cmd, args) {
  const { stdout } = await promisify(execFile)(cmd, args, { timeout: 3_000, maxBuffer: 2 * 1024 * 1024 })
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
      const railPr = createRailPrReader({ run: runRailForge })
      const boot = () =>
        start(ctx, {
          service,
          product,
          providers: providers ?? {},
          forgeRead: product.createGitHubEvidenceReader({ run: runForge }),
          verifyGitHubClaim: product.createGitHubClaimVerifier({ run: runForge }),
          adminForge: runAdminForge,
          backlogGh: (args) => runForge("gh", args),
          readPrStatus: railPr.read,
          readPrBatch: railPr.readBatch,
          installedProfile: process.env.ESCOFFIER_PROFILE ?? providers?.profile,
          async openPass(options) {
            const mod = await import("../pass/index.js")
            pass = await mod.openPass({
              ...options,
              onWrite: (cmd, info) => {
                wakeScope(options.profile, ctx.location?.directory, { cmd, rev: info?.rev })
              },
            })
            return pass
          },
        })
      try {
        let cleanup = await boot()
        const root = safeRealpath(ctx.location?.directory)
        const wake = async () => {
          await cleanup()
          cleanup = await boot()
          if (cleanup.controller.state.policy.ok) sleepingProjects.delete(root)
        }
        if (root && !cleanup.controller.state.policy.ok) sleepingProjects.set(root, wake)
        return async () => {
          if (sleepingProjects.get(root) === wake) sleepingProjects.delete(root)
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

async function probeMemoryHttp(url, timeoutMs) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  if (typeof timer.unref === "function") timer.unref()
  try {
    const res = await fetch(url, { method: "GET", signal: controller.signal })
    await res.body?.cancel?.().catch(() => {})
    return res.status < 500
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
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

  const policy = loadAndIntersectPolicy({
    options: ctx?.options ?? {},
    locationDirectory: ctx?.location?.directory,
    installedProfile,
    kitchenHome,
    homeDir,
  })

  // Optional Kitchen Memory probe: failure/absence marks degraded and NEVER halts dispatch
  let memoryHealth = "disabled"
  if (policy.ok && policy.memory) {
    const timeoutMs = deps.memoryTimeoutMs ?? 500
    if (typeof deps.probeMemory === "function") {
      let timer = null
      try {
        const ok = await Promise.race([
          Promise.resolve(deps.probeMemory()),
          new Promise((resolve) => {
            timer = setTimeout(() => resolve(false), timeoutMs)
            if (typeof timer.unref === "function") timer.unref()
          }),
        ])
        memoryHealth = ok ? "enabled" : "degraded"
      } catch {
        memoryHealth = "degraded"
      } finally {
        if (timer) clearTimeout(timer)
      }
    } else {
      const memoryUrl =
        deps.memoryUrl ??
        (deps.env ?? process.env).KITCHEN_MEMORY_URL ??
        "http://127.0.0.1:8765/mcp"
      const ok = await probeMemoryHttp(memoryUrl, timeoutMs)
      memoryHealth = ok ? "enabled" : "degraded"
    }
  }

  let persistedSettings = { models: {}, instructions: {}, rail: null, compaction: null, sousChef: null, backlog: {} }
  let settingsError = null
  if (policy.ok) {
    const settingsRes = readSettingsFile({ profile: policy.profile, kitchenHome })
    if (settingsRes.ok) {
      persistedSettings = settingsRes.settings
      mergePersistedSettingsIntoPolicy(policy, persistedSettings)
    } else {
      settingsError = settingsRes.reason
    }
  }

  const state = {
    policy,
    settings: persistedSettings,
    settingsError,
    memoryHealth,
    enabledAgents: {},
    verificationErrors: {},
  }

  let pass = policy.ok ? deps.pass ?? null : null
  if (policy.ok && deps.openPass) {
    try {
      pass = await deps.openPass({
        file: policy.dbPath,
        profile: policy.profile,
        onWrite: (cmd, info) => wakeScope(policy.profile, ctx.location?.directory, { cmd, rev: info?.rev }),
      })
    } catch (error) {
      pass = null
      await reportProblem({ pass, policy, kitchenHome, now, where: "open-pass", error })
    }
  }
  const service = deps.service ?? null
  const product = deps.product ?? null

  const registrations = []

  const providers = pass && deps.providers?.profile === policy.profile ? deps.providers : null
  state.headSessionID = providers?.headSessionID
  if (deps.providers) {
    // Only installation code supplies attestations. Never copy ctx.options into deps.
    deps = {
      ...deps,
      verifyConsent: Object.hasOwn(providers ?? {}, "verifyConsent") ? providers.verifyConsent : null,
      verifyJiraScope: Object.hasOwn(providers ?? {}, "verifyJiraScope") ? providers.verifyJiraScope : null,
    }
  }

  // Register and verify agents (fail closed if isolation cannot be verified)
  const agentResult = await registerAndVerifyAgents(ctx, state, pass && deps.verifyJiraScope)
  registrations.push(...agentResult.registrations)
  state.enabledAgents = agentResult.enabledAgents
  state.verificationErrors = agentResult.verificationErrors

  if (policy.ok) {
    const unfollow = followSettings({ ctx, state, profile: policy.profile, kitchenHome })
    registrations.push({ dispose: async () => unfollow() })
  }

  // Register opt-in HQ compaction model window cap (no-op unless compaction is enabled)
  const compactionRegs = await registerCompactionModelTransform({ ctx, policy, state, registrations })
  registrations.push(...compactionRegs)

  // Register pre-compaction knowledge consolidation hook (never blocks compaction)
  if (policy.ok && pass) {
    const preCompactionRegs = await registerPreCompactionHook({
      ctx,
      pass,
      stationIdForSession: async (sessionID) => {
        const snap = await pass.read().catch(() => null)
        const binding = snap?.records?.find((r) => r.space === "binding" && r.data?.sessionID === sessionID)
        const stationId = resolveStationIdFromBinding(binding, policy)
        if (!stationId && binding?.data?.agent === STATION_AGENT_ID) {
          void reportProblem({ pass, policy, kitchenHome, now, where: "pre-compaction", error: "unmapped_station_binding" })
        }
        return stationId
      },
      now,
      onError: (err) => { void reportProblem({ pass, policy, kitchenHome, now, where: "pre-compaction", error: err }) },
    })
    registrations.push(...preCompactionRegs)
  }

  if (pass && deps.providers) {
    const jobHandlers = bindProviders({ ctx, state, providers, backlogGh: deps.backlogGh })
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
    deps: {
      ...deps,
      enableSupervisors: deps.enableSupervisors ?? (deps.disableTimer !== true),
    },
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

  // Subscribe to real OpenCode SDK 2.5.1 events; resubscribe with backoff on overflow/error.
  const eventController = new AbortController()
  let eventLoopPromise = null
  if (policy.ok && pass && ctx?.event?.subscribe && deps.disableEventLoop !== true) {
    const EVENT_TYPES = [
      "config.updated",
      "session.execution.succeeded",
      "session.execution.failed",
      "session.execution.interrupted",
      "session.compaction.ended",
      "session.compaction.failed",
    ]
    eventLoopPromise = (async () => {
      let backoffMs = 1_000
      while (!eventController.signal.aborted) {
        try {
          for await (const ev of ctx.event.subscribe({
            types: EVENT_TYPES,
            signal: eventController.signal,
          })) {
            if (eventController.signal.aborted) break
            backoffMs = 1_000
            if (ev?.type === "config.updated") {
              void worker.wake().catch(() => {})
              continue
            }
            const sid = ev?.data?.sessionID ?? ev?.data?.session?.id ?? null
            if (!sid) continue
            const snap = await pass.read().catch(() => null)
            if (!snap) {
              void worker.wake().catch(() => {})
              continue
            }
            const binding = snap.records?.find((r) => r.space === "binding" && r.data?.sessionID === sid)
            if (!binding) continue
            if (ev?.type === "session.compaction.ended" || ev?.type === "session.compaction.failed") {
              const stationId = resolveStationIdFromBinding(binding, policy)
              if (stationId) {
                try {
                  await handleCompactionEvent({
                    pass,
                    ev,
                    sessionID: sid,
                    stationId,
                    now,
                    memoryWriter: deps.memoryWriter ?? null,
                  })
                } catch {}
              }
            }
            if (typeof deps.onSessionEvent === "function") {
              try { await deps.onSessionEvent(ev, sid) } catch {}
            }
            void worker.wake().catch(() => {})
          }
          if (eventController.signal.aborted) break
        } catch {
          if (eventController.signal.aborted) break
        }
        await sleep(backoffMs, null, { signal: eventController.signal, ref: false }).catch(() => {})
        backoffMs = Math.min(30_000, backoffMs * 2)
        if (!eventController.signal.aborted) {
          void worker.wake().catch(() => {})
        }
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
