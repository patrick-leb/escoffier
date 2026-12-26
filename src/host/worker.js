import { randomUUID } from "node:crypto"
import { reportTicket } from "./ticket.js"
import { isSaveAssignment, terminalResult } from "../pass/failures.js"
import {
  DEFAULT_LEASE_TTL_MS,
  JIRA_SOURCE_RE,
  PROGRAM_SPACE,
  RETRY_DELAYS_MS,
  TERMINAL_OUTCOMES,
  taskStateForOutcome,
  clampString,
  isAdminSource,
  isDirectSource,
  isPlainObject,
  serverWide,
  sha256Hex,
} from "./constants.js"
import { attemptKey } from "../pass/validate.js"
import { checkRetainedCheckout, cleanupHostWorktree, collectProfileOccupancy, recoverRetirementLock, retireFailedBoard, verifySafeForRelease, worktreeKey } from "./board.js"
import {
  ensureAboyeurRoot,
  reconcileUncertainDispatch,
  submitQueuedStationPrompt,
} from "./sessions.js"
import { ORDER_RECIPIENT, SUPERVISOR_RECIPIENT, drainHeadNotifications, enqueueNotifyEvent } from "./notifications.js"
import { TERMINAL_PROGRAM_STATUSES, advancePrograms } from "./programs.js"
import { reportProblem } from "./problems.js"
import { failedCookIdle } from "./recover-tool.js"
import { STALL_MS, UNCERTAIN_MS, SOUS_ORDER_PREFIX, orderKitchenFixes } from "./sous-chef.js"
import { SOUS_CHEF_MODEL_AGENT, toModelRef } from "./settings.js"
import {
  checkExternalMerges,
  ensureSupervisorBinding,
  followThroughTick,
  nextExternalMergeDeadline,
  nextFollowThroughDeadline,
} from "./supervisor.js"
import { pumpKnowledgeTasks } from "./knowledge.js"
import {
  MAX_RETRY_AFTER_MS,
  buildBacklogStateData,
  extractRetryAfterMs,
  isGitHubRateLimitError,
  isTaskLiveOrUncertain,
  normalizeStatusNumber,
  readBacklogActiveOrders,
  reconcilePendingBacklogRecords,
  resolveEffectiveMaxConcurrent,
} from "./backlog.js"

function findRecord(snapshot, space, key) {
  return snapshot.records.find((r) => r.space === space && r.key === key) ?? null
}

const unfinishedRetirement = rec => rec?.space === "board-retire" &&
  (rec.data?.state === "preparing" || rec.data?.state === "pending")

async function advanceAndNotifyPrograms({ pass, policy, now, readManifest }) {
  const beforeSnap = await pass.read()
  const beforeById = new Map()
  for (const r of beforeSnap.records) {
    if (r.space === PROGRAM_SPACE && isPlainObject(r.data)) {
      beforeById.set(r.key, { status: r.data.status, stageIndex: r.data.currentStageIndex })
    }
  }

  const res = await advancePrograms({ pass, policy, now, readManifest })
  if (!res?.ok) return res

  const afterSnap = await pass.read()
  for (const rec of afterSnap.records) {
    if (rec.space !== PROGRAM_SPACE || !isPlainObject(rec.data)) continue
    if (rec.data.profile != null && rec.data.profile !== policy.profile) continue
    const prev = beforeById.get(rec.key)
    if (prev?.status === rec.data.status) continue

    const stageIdx = Math.min(rec.data.currentStageIndex ?? 0, Math.max(0, (rec.data.stages?.length ?? 1) - 1))
    const stage = rec.data.stages?.[stageIdx] ?? null
    const stationId = stage?.station ?? stage?.stations?.[0] ?? null
    await enqueueNotifyEvent({
      pass,
      now,
      eventKey: `program:${rec.key}:v${rec.version}:${rec.data.status}`,
      orderId: `program:${rec.key}`,
      stationId,
      kind: `program_${rec.data.status}`,
      reason: rec.data.error ?? stage?.id ?? rec.data.status,
      orderComplete: TERMINAL_PROGRAM_STATUSES.has(rec.data.status),
    }).catch(() => {})
  }
  return res
}

function getOrderNode(snapshot, orderId, nodeId) {
  const order = snapshot.orders.find((o) => o.id === orderId)
  if (!order) return null
  const node = order.nodes.find((n) => n.id === nodeId)
  return node ? { order, node } : null
}

function arePredecessorsDone(order, node) {
  if (!Array.isArray(node.after) || node.after.length === 0) return true
  const byId = new Map(order.nodes.map((n) => [n.id, n]))
  for (const depId of node.after) {
    const dep = byId.get(depId)
    if (!dep || dep.state !== "done") return false
  }
  return true
}

// Running workers in this server process, by canonical project root.
const liveWorkers = serverWide("liveWorkers", () => new Map())
const pendingWakeScopes = serverWide("pendingWakeScopes", () => new Set())
const railListeners = serverWide("railListeners", () => new Set())

export function onRailChanged(listener) {
  if (typeof listener !== "function") return () => {}
  railListeners.add(listener)
  return () => railListeners.delete(listener)
}

export function wakeHead(headRoot) {
  if (!headRoot) return
  void liveWorkers.get(headRoot)?.()?.catch?.(() => {})
}

/** Coalesced wake triggered by Pass `onWrite` for all live workers of a profile. */
export function wakeScope(profile, _originRoot, info = {}) {
  for (const listener of [...railListeners]) {
    try { listener({ profile, rev: info?.rev ?? null }) } catch {}
  }
  const key = profile || "default"
  if (pendingWakeScopes.has(key)) return
  pendingWakeScopes.add(key)
  queueMicrotask(() => {
    pendingWakeScopes.delete(key)
    for (const [, fn] of liveWorkers) {
      if (fn.profile && profile && fn.profile !== profile) continue
      void fn()?.catch?.(() => {})
    }
  })
}

const MAX_TIMEOUT_MS = 2_147_483_647
const WAKE_STATION_TIMEOUT_MS = 3_000
const ERROR_RETRY_MS = 30_000
const MIN_LEASE_FLOOR_MS = 1_000

/**
 * Computes the single earliest future deadline across local schedules, active/pending/stalled
 * tasks, and retrying notifications. Never includes remote jobs owned by other stations.
 */
export function nextDeadline(snap, policy, at) {
  if (!snap || !policy?.ok) return null
  let earliest = Infinity
  const consider = (ts) => {
    if (Number.isFinite(ts) && ts < earliest) earliest = ts
  }

  for (const entry of policy.localJobs ?? []) {
    const schedRec = findRecord(snap, "schedule", entry.job.id)
    const paused = typeof schedRec?.data?.paused === "boolean" ? schedRec.data.paused : entry.job.paused
    if (paused) continue
    const due = schedRec?.data?.nextDue
    if (Number.isFinite(due) && due > at) consider(due)
  }

  const orders = new Map(snap.orders.map((o) => [o.id, o]))
  // Saving a worktree outside Pass does not emit an onWrite wake.
  const retained = (order, node) => node.held && policy.activeLocalStationIds?.has(node.station) &&
    (node.state === "failed" || node.state === "parked" ||
      node.state === "done" && findRecord(snap, "delivery", `dispatch:${attemptKey(order.id, node)}`)?.data?.ticket)
  if (snap.orders.some(o => o.nodes.some(n => retained(o, n)))) {
    consider(at + 60_000)
  }
  for (const task of snap.tasks) {
    if (task.state === "leased" && Number.isFinite(task.until)) {
      consider(Math.max(task.until, at + MIN_LEASE_FLOOR_MS))
    } else if (task.state === "pending" && Number.isFinite(task.due) && task.due > at) {
      consider(task.due)
    } else if (task.kind === "station" && task.state === "uncertain") {
      const order = orders.get(task.payload?.orderId)
      const base = findRecord(snap, "delivery", task.id)?.data?.reportedAt ?? order?.updatedAt
      if (Number.isFinite(base) && base + UNCERTAIN_MS > at) consider(base + UNCERTAIN_MS)
    } else if (task.kind === "station" && task.state === "sent" && task.result?.sessionID) {
      const order = orders.get(task.payload?.orderId)
      const base = findRecord(snap, "delivery", task.id)?.data?.reportedAt ?? task.result?.sentAt ?? order?.updatedAt
      if (Number.isFinite(base) && base + STALL_MS > at) consider(base + STALL_MS)
    }
  }

  for (const rec of snap.records) {
    if (rec.space === "delivery" && rec.data?.ticket?.status === "pending" && policy.activeLocalStationIds?.has(rec.data.stationId))
      consider(Math.max(at + MIN_LEASE_FLOOR_MS, rec.data.ticket.retryAt))
    if (unfinishedRetirement(rec) && (policy.activeLocalStationIds?.has(rec.data.stationId) ||
        (policy.isHeadLocation && policy.stationsById?.has(rec.data.stationId)))) {
      consider(at + 60_000)
    }
    if (rec.space === "notify" && rec.data?.status === "retrying" &&
        (isSaveAssignment(rec.data) || !orders.get(rec.data.orderId)?.replacedBy)) {
      const nextAt = rec.data.nextAttemptAt
      if (Number.isFinite(nextAt) && nextAt > at) consider(nextAt)
    }
  }

  consider(nextFollowThroughDeadline(snap, at, policy.profile))
  consider(nextExternalMergeDeadline(snap, at))

  return Number.isFinite(earliest) ? earliest : null
}

export function createWorker({
  ctx,
  pass,
  service,
  product,
  policy: initialPolicy,
  state,
  now,
  kitchenHome,
  workerId,
  deps = {},
}) {
  const getPolicy = () => state?.policy ?? initialPolicy
  const leaseTtlMs = deps.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS
  const setTimeoutFn = deps.setTimeoutFn ?? setTimeout
  const clearTimeoutFn = deps.clearTimeoutFn ?? clearTimeout
  let timer = null
  let inFlight = null
  let nextRound = null
  let stopped = false
  let slackSeq = 0
  let statsSeq = 0
  const unloadedRoots = new Set()

  /** Saves an error of the kitchen itself, and wakes the Sous Chef at HQ once it keeps coming back. */
  async function report(where, error) {
    const policy = getPolicy()
    if (!await reportProblem({ pass, policy, kitchenHome, now, where, error })) return
    wakeHead(policy.headRoot)
  }

  async function recordHealth(component, status, detail = null) {
    if (!pass) return
    try {
      const snap = await pass.read()
      const existing = findRecord(snap, "health", component)
      if (existing?.data?.status === status && (existing.data.detail ?? null) === (detail ?? null)) {
        return
      }
      await pass.apply({
        type: "put",
        id: `health:${component}:${now()}:${existing?.version ?? 0}`,
        now: now(),
        space: "health",
        key: component,
        version: existing?.version ?? 0,
        data: { component, status, detail, updatedAt: now() },
      })
    } catch {
      // Best-effort health update
    }
  }

  /**
   * Scans waiting nodes across orders, verifies dependencies, station registration,
   * cross-station board occupancy, and reserves eligible slots via Pass.
   */
  async function admitWaitingNodes() {
    const policy = getPolicy()
    if (!pass || !policy?.ok) return { admitted: [], blocked: [] }
    const snap = await pass.read()
    const occupancy = collectProfileOccupancy({
      stationsById: policy.stationsById,
      profile: policy.profile,
      kitchenHome,
      records: snap.records,
      readBoard: deps.readBoard,
    })

    if (!occupancy.ok) {
      await recordHealth("board", "degraded", occupancy.reason)
      await report("board", occupancy.reason)
      return { admitted: [], blocked: [{ reason: occupancy.reason }] }
    }

    const admitted = []
    const blocked = []

    for (const order of snap.orders) {
      if (order.replacedBy) continue
      for (const node of order.nodes) {
        if (node.state !== "waiting") continue
        if (!arePredecessorsDone(order, node)) continue

        const stationReg = policy.stationsById.get(node.station)
        const manifest = policy.manifestsById.get(node.station)
        if (!stationReg || !manifest) {
          blocked.push({ orderId: order.id, nodeId: node.id, reason: "unregistered_station" })
          continue
        }

        // Cross-station board occupancy check: reject if occupied at ANY registered station
        const existingOwner = occupancy.sourceOwners.get(node.source)
        if (existingOwner) {
          blocked.push({
            orderId: order.id,
            nodeId: node.id,
            reason: "source_occupied_on_board",
            station: existingOwner,
          })
          continue
        }

        // One admin order at a time per station, whatever its worktrees are doing.
        const admin = isAdminSource(node.source)
        const stationOcc = admin ? [] : occupancy.byStation.get(node.station)?.occupied ?? []
        const reserveRes = await pass.apply({
          type: "reserve",
          id: `slot:${attemptKey(order.id, node)}`,
          now: now(),
          orderId: order.id,
          nodeId: node.id,
          limit: admin ? 1 : manifest.maxConcurrentWorktrees,
          occupied: stationOcc,
        })

        if (reserveRes.ok) {
          admitted.push({ orderId: order.id, nodeId: node.id, taskId: reserveRes.value.id })
        } else {
          blocked.push({ orderId: order.id, nodeId: node.id, reason: reserveRes.code })
        }
      }
    }

    return { admitted, blocked }
  }

  /**
   * Reconciles expired leases -> uncertain, finishes any `sent` station tasks that already
   * have an exact durable terminal `delivery` report (crash recovery without reprompting),
   * and reconciles `uncertain` dispatches for this location.
   */
  async function recoverAndReconcile() {
    const policy = getPolicy()
    if (!pass || !policy?.ok) return { recovered: 0, reconciled: [] }
    const recRes = await pass.apply({
      type: "recover",
      id: `recover:${workerId}:${now()}`,
      now: now(),
    })
    const recovered = recRes.ok ? recRes.value : 0

    const snap = await pass.read()
    const reconciled = []
    for (const task of snap.tasks) {
      if (task.kind === "knowledge" && task.state === "uncertain") {
        const res = await pass.apply({
          type: "resolve",
          id: `resolve:knowledge:${task.id}:${task.attempt ?? 0}:${now()}`,
          now: now(),
          taskId: task.id,
          state: "pending",
          result: null,
        })
        reconciled.push({
          taskId: task.id,
          ok: res.ok,
          code: res.code ?? null,
          reconciledFrom: "uncertain_knowledge_task",
        })
        continue
      }
      if (task.kind !== "station" || !["sent", "uncertain"].includes(task.state)) continue
      if (!policy.activeLocalStationIds.has(task.target)) continue
      const stationReg = policy.stationsById.get(task.target)
      if (!stationReg) continue

      const delivery = findRecord(snap, "delivery", task.id)
      if (delivery?.data?.ticket?.status === "pending") {
        const { ticket, summary } = delivery.data
        if (ticket.retryAt <= now()) {
          const { order, node } = getOrderNode(snap, task.payload.orderId, task.payload.nodeId) ?? {}
          if (!node?.held || node.state !== "reserved") continue
          await reportTicket({ pass, policy, settings: state?.settings, order, task, node, prior: delivery, outcome: ticket.outcome, summary, work: ticket.work,
            snap, kitchenHome, deps, releaseNode, retry: true, now })
        }
        continue
      }

      if (task.state === "sent") {
        if (
          delivery?.data &&
          delivery.data.taskId === task.id &&
          delivery.data.stationId === stationReg.id &&
          delivery.data.source === task.payload?.source &&
          TERMINAL_OUTCOMES.has(delivery.data.outcome)
        ) {
          const finRes = await pass.apply({
            type: "finish",
            id: `finish:${task.id}:${delivery.data.outcome}`,
            now: now(),
            taskId: task.id,
            state: taskStateForOutcome(delivery.data.outcome),
            result: terminalResult(delivery.data),
          })
          reconciled.push({
            taskId: task.id,
            ok: finRes.ok,
            code: finRes.code ?? null,
            reconciledFrom: "stranded_sent_delivery_report",
          })
        }
        continue
      }

      if (task.state === "uncertain") {
        const res = await reconcileUncertainDispatch({ ctx, pass, now, task, stationReg })
        reconciled.push({ taskId: task.id, ok: res.ok, code: res.code ?? null })
      }
    }

    return { recovered, reconciled }
  }

  async function requeueUnsent(task, reason) {
    const ts = now()
    const result = { reason }
    const settled = await pass.apply({
      type: "settle",
      id: `settle:unsent:${task.id}:${task.fence}`,
      now: ts,
      taskId: task.id,
      fence: task.fence,
      state: "pending",
      due: ts + RETRY_DELAYS_MS[Math.min(task.attempt, RETRY_DELAYS_MS.length) - 1],
      result,
    })
    if (settled.ok) return
    // The lease ran out first. Only this worker knows that nothing was sent; a cancelled task stays cancelled.
    await pass.apply({ type: "recover", id: `recover:unsent:${task.id}:${task.fence}`, now: ts })
    await pass.apply({
      type: "resolve",
      id: `resolve:unsent:${task.id}:${task.fence}`,
      now: ts,
      taskId: task.id,
      state: "pending",
      result,
    })
  }

  /**
   * Leases and submits pending station dispatches ONLY for active stations registered at THIS location.
   */
  async function pumpStationDispatches() {
    const policy = getPolicy()
    if (!pass || !policy?.ok) return []
    const dispatched = []

    for (const stationId of policy.activeLocalStationIds) {
      const stationReg = policy.stationsById.get(stationId)
      if (!stationReg || stationReg.root !== policy.canonicalDir) continue

      let guard = 0
      while (!stopped && guard < 16) {
        guard++
        const leaseTs = now()
        const leaseRes = await pass.apply({
          type: "lease",
          id: `lease:station:${stationId}:${workerId}:${leaseTs}:${guard}`,
          now: leaseTs,
          kind: "station",
          target: stationId,
          worker: workerId,
          ttl: leaseTtlMs,
        })
        if (!leaseRes.ok || !leaseRes.value) break

        const task = leaseRes.value
        const isSousTask = typeof task.payload?.orderId === "string" && task.payload.orderId.startsWith(SOUS_ORDER_PREFIX)
        const rawSousModel = isSousTask && !state?.invalidPersistedModels?.has(SOUS_CHEF_MODEL_AGENT)
          ? state?.settings?.models?.[SOUS_CHEF_MODEL_AGENT]
          : null
        const modelOverride = toModelRef(rawSousModel)
        const sendRes = await submitQueuedStationPrompt({
          ctx,
          pass,
          now,
          task,
          stationReg,
          manifest: policy.manifestsById.get(stationId),
          profile: policy.profile,
          workerId,
          modelOverride,
        })
        dispatched.push({ taskId: task.id, stationId, ...sendRes })
        if (!sendRes.ok) {
          // Nothing was sent at these stages, so the dispatch can safely wait and try again.
          if (["binding", "fence", "ticket", "model"].includes(sendRes.stage)) await requeueUnsent(task, sendRes.reason)
          break
        }
      }
    }

    return dispatched
  }

  /**
   * Evaluates due schedules for jobs registered at THIS location using C's `service.due`.
   */
  async function tickSchedules() {
    const policy = getPolicy()
    if (!pass || !policy?.ok || !service?.due) return []
    const results = []
    const snap = await pass.read()

    for (const jobEntry of policy.localJobs) {
      const baseJob = jobEntry.job
      const schedRec = findRecord(snap, "schedule", baseJob.id)
      const currentTs = now()
      const flooredNow = Math.floor(currentTs / 60_000) * 60_000

      // Initialize durable schedule record on first encounter with computed nextDue
      if (!schedRec) {
        const spec = `${baseJob.cron} ${baseJob.zone}`
        let initNextDue = null
        if (!baseJob.paused) {
          try {
            const plan = service.due(baseJob, flooredNow, currentTs)
            initNextDue = plan?.nextDue ?? null
          } catch {
            initNextDue = null
          }
        }
        const initRes = await pass.apply({
          type: "put",
          id: `schedule:init:${baseJob.id}`,
          now: currentTs,
          space: "schedule",
          key: baseJob.id,
          version: 0,
          data: {
            jobId: baseJob.id,
            paused: baseJob.paused,
            cursor: flooredNow,
            spec,
            skipped: 0,
            nextDue: initNextDue,
            lastAttempt: null,
            lastSuccess: null,
            lag: 0,
            lastError: null,
          },
        })
        results.push({ jobId: baseJob.id, action: "initialized", ok: initRes.ok })
        continue
      }

      const effectiveJob = {
        ...baseJob,
        paused: typeof schedRec.data.paused === "boolean" ? schedRec.data.paused : baseJob.paused,
      }

      // An edited schedule starts from now: the saved cursor belongs to the old one.
      const spec = `${baseJob.cron} ${baseJob.zone}`
      const cursor = (schedRec.data.spec ?? spec) === spec ? schedRec.data.cursor : flooredNow

      const advance = async (plan) => {
        // No slot passed, so due() answers the same from the saved cursor. Skip the write.
        if (!plan.run && !plan.skipped && (plan.nextDue ?? null) === schedRec.data.nextDue && schedRec.data.spec === spec) {
          return true
        }
        const advRes = await pass.apply({
          type: "put",
          id: `schedule:tick:${baseJob.id}:${schedRec.version}:${plan.nextCursor}`,
          now: currentTs,
          space: "schedule",
          key: baseJob.id,
          version: schedRec.version,
          data: {
            ...schedRec.data,
            spec,
            paused: effectiveJob.paused,
            cursor: plan.nextCursor,
            skipped: (schedRec.data.skipped ?? 0) + (plan.skipped ?? 0),
            nextDue: plan.nextDue ?? null,
            lag: plan.run ? Math.max(0, currentTs - plan.run.at) : schedRec.data.lag ?? 0,
          },
        })
        return advRes.ok
      }

      // Use C's `service.tick` when available, otherwise `service.due` directly
      if (typeof service.tick === "function") {
        let capturedPlan = null
        const ok = await service.tick(
          effectiveJob,
          { cursor, version: schedRec.version },
          currentTs,
          {
            enqueue: async ({ taskId, kind, target, payload, due }) => {
              const enqRes = await pass.apply({
                type: "enqueue",
                id: `enqueue:job:${taskId}`,
                now: currentTs,
                taskId: `job:${taskId}`,
                kind,
                target,
                payload: { ...payload, runId: taskId, manual: false },
                due,
              })
              return enqRes.ok || enqRes.code === "conflict"
            },
            advance: (_jobId, _version, plan) => {
              capturedPlan = plan
              return advance(plan)
            },
          },
        )
        results.push({
          jobId: baseJob.id,
          action: capturedPlan?.run ? "enqueued" : "advanced",
          ok,
          plan: capturedPlan,
        })
        continue
      }

      const plan = service.due(effectiveJob, cursor, currentTs)

      // Enqueue before advancing cursor (contracts.md)
      if (plan.run) {
        const enqRes = await pass.apply({
          type: "enqueue",
          id: `enqueue:job:${plan.run.id}`,
          now: currentTs,
          taskId: `job:${plan.run.id}`,
          kind: "job",
          target: baseJob.id,
          payload: { at: plan.run.at, runId: plan.run.id, manual: false },
          due: plan.run.at,
        })
        if (!enqRes.ok && enqRes.code !== "conflict") {
          results.push({ jobId: baseJob.id, action: "enqueue_failed", code: enqRes.code })
          continue
        }
      }

      const ok = await advance(plan)
      results.push({ jobId: baseJob.id, action: plan.run ? "enqueued" : "advanced", ok, plan })
    }

    return results
  }

  /**
   * Leases and executes pending job tasks for THIS location with active-run CAS (no overlap).
   */
  async function pumpJobs() {
    const policy = getPolicy()
    if (!pass || !policy?.ok) return []
    const executed = []

    for (const jobEntry of policy.localJobs) {
      const jobId = jobEntry.job.id
      const snap = await pass.read()
      const schedRec = findRecord(snap, "schedule", jobId)
      const isPaused = schedRec ? Boolean(schedRec.data?.paused) : jobEntry.job.paused
      if (isPaused) continue

      // Check active-run lock in `jobrun` space to prevent overlap (including while an agent report is pending)
      const activeRec = findRecord(snap, "jobrun", jobId)
      if (activeRec?.data?.active === true) continue

      const leaseTs = now()
      const leaseRes = await pass.apply({
        type: "lease",
        id: `lease:job:${jobId}:${workerId}:${leaseTs}`,
        now: leaseTs,
        kind: "job",
        target: jobId,
        worker: workerId,
        ttl: leaseTtlMs,
      })
      if (!leaseRes.ok || !leaseRes.value) continue

      const task = leaseRes.value
      const runId = task.payload?.runId ?? task.id

      // Acquire active-run CAS lock before any I/O
      const lockRes = await pass.apply({
        type: "put",
        id: `jobrun:lock:${jobId}:${runId}`,
        now: now(),
        space: "jobrun",
        key: jobId,
        version: activeRec?.version ?? 0,
        data: {
          active: true,
          jobId,
          taskId: task.id,
          runId,
          startedAt: now(),
        },
      })
      if (!lockRes.ok) {
        // Release lease back to pending if another runner locked concurrently
        await pass.apply({
          type: "settle",
          id: `settle:job:retry:${task.id}:${task.fence}`,
          now: now(),
          taskId: task.id,
          fence: task.fence,
          state: "pending",
          due: now() + RETRY_DELAYS_MS[0],
          result: { reason: "active_run_lock_busy" },
        })
        continue
      }

      const runOutcome = await executeJobTask({
        jobEntry,
        task,
        runId,
        activeLockRecord: lockRes.value,
      })
      executed.push({ jobId, taskId: task.id, ...runOutcome })
    }

    return executed
  }

  function buildUnlockJobCommand(activeLockRecord, finalStatus, errorText = null, ts = now()) {
    return {
      type: "put",
      id: `jobrun:unlock:${activeLockRecord.key}:${activeLockRecord.version}:${finalStatus}`,
      now: ts,
      space: "jobrun",
      key: activeLockRecord.key,
      version: activeLockRecord.version,
      data: {
        ...activeLockRecord.data,
        active: false,
        finishedAt: ts,
        status: finalStatus,
        error: errorText,
      },
    }
  }

  async function settleAndUnlockJob(activeLockRecord, settleCmd, finalStatus, errorText = null) {
    const ts = settleCmd.now ?? now()
    return pass.apply({
      type: "batch",
      id: `jobrun:settle-unlock:${settleCmd.id}`,
      now: ts,
      commands: [
        { ...settleCmd, now: ts },
        buildUnlockJobCommand(activeLockRecord, finalStatus, errorText, ts),
      ],
    })
  }

  async function updateScheduleStats(jobId, patch) {
    const snap = await pass.read()
    const schedRec = findRecord(snap, "schedule", jobId)
    if (!schedRec) return
    await pass.apply({
      type: "put",
      id: `schedule:stats:${jobId}:${schedRec.version}:${workerId}:${++statsSeq}`,
      now: now(),
      space: "schedule",
      key: jobId,
      version: schedRec.version,
      data: { ...schedRec.data, ...patch },
    })
  }

  /**
   * Explicit trusted Jira MCP scope verifier before queuing any `aboyeur-jira` prompt
   * (applies to BOTH `service.discoverJira` and fallback paths).
   *
   * Agreed `deps.verifyJiraScope` contract:
   *   async (request: {
   *     profile: "work",
   *     jobId: string,
   *     runId: string,
   *     root: string,
   *     tools: string[],
   *     jql: string,
   *     mcpServer: string | null,
   *     station: { id, root, jiraSite, forgeRepo, intake },
   *     stations: Array<{ id, root, jiraSite, forgeRepo, intake }>,
   *   }) => Promise<boolean> | boolean
   *
   * Must return strictly `true` after verifying real MCP tool identity, schema, and
   * server-side query restrictions; missing verifier, falsy return, or throw fails closed.
   */
  async function verifyTrustedJiraScope(jobEntry, runId) {
    const policy = getPolicy()
    if (policy.profile !== "work" || state.enabledAgents?.["aboyeur-jira"] !== true) {
      return { ok: false, reason: "aboyeur_agent_disabled" }
    }
    if (!Array.isArray(policy.jiraReadTools) || policy.jiraReadTools.length === 0) {
      return { ok: false, reason: "jira_read_tools_empty" }
    }
    if (typeof deps.verifyJiraScope !== "function") {
      return { ok: false, reason: "jira_scope_verifier_unavailable" }
    }

    const stations = []
    for (const sid of jobEntry.stations) {
      const reg = policy.stationsById.get(sid)
      const manifest = policy.manifestsById.get(sid)
      if (
        !reg ||
        !manifest ||
        !reg.jiraSite ||
        manifest.intake?.provider !== "jira-mcp" ||
        typeof manifest.intake?.jql !== "string" ||
        manifest.intake.jql.trim().length === 0
      ) {
        return { ok: false, reason: "invalid_jira_station_config" }
      }
      stations.push({
        id: reg.id,
        root: reg.root,
        jiraSite: reg.jiraSite,
        forgeRepo: reg.forgeRepo,
        intake: { ...manifest.intake },
      })
    }
    if (stations.length === 0) {
      return { ok: false, reason: "empty_jira_job_stations" }
    }

    const primary = stations[0]
    const request = {
      profile: policy.profile,
      jobId: jobEntry.job.id,
      runId,
      root: jobEntry.root,
      tools: [...policy.jiraReadTools],
      jql: primary.intake.jql,
      mcpServer: primary.intake.mcpServer ?? null,
      station: primary,
      stations,
    }

    let verified = false
    try {
      verified = (await deps.verifyJiraScope(structuredClone(request))) === true
    } catch {
      verified = false
    }
    if (!verified) {
      return { ok: false, reason: "jira_scope_unverified" }
    }
    return { ok: true, request }
  }

  async function executeJobTask({ jobEntry, task, runId, activeLockRecord }) {
    const policy = getPolicy()
    const job = jobEntry.job
    await updateScheduleStats(job.id, { lastAttempt: now() })

    if (job.kind === "agent") {
      // Work Jira MCP agent intake ONLY: require explicit trusted verifyJiraScope BEFORE root/prompt
      const scopeCheck = await verifyTrustedJiraScope(jobEntry, runId)
      if (!scopeCheck.ok) {
        await settleAndUnlockJob(
          activeLockRecord,
          {
            type: "settle",
            id: `settle:job:fail:${task.id}:${task.fence}`,
            now: now(),
            taskId: task.id,
            fence: task.fence,
            state: "failed",
            due: null,
            result: { reason: scopeCheck.reason },
          },
          "failed",
          scopeCheck.reason,
        )
        await updateScheduleStats(job.id, { lastError: scopeCheck.reason })
        await recordHealth(`job:${job.id}`, "blocked_unverified_jira_scope", scopeCheck.reason)
        return { ok: false, reason: scopeCheck.reason }
      }

      const bound = await ensureAboyeurRoot({
        ctx,
        pass,
        now,
        jobEntry,
        profile: policy.profile,
        workerId,
      })
      if (!bound.ok) {
        await settleAndUnlockJob(
          activeLockRecord,
          {
            type: "settle",
            id: `settle:job:fail:${task.id}:${task.fence}`,
            now: now(),
            taskId: task.id,
            fence: task.fence,
            state: "failed",
            due: null,
            result: { reason: bound.reason },
          },
          "failed",
          bound.reason,
        )
        await updateScheduleStats(job.id, { lastError: bound.reason })
        return { ok: false, reason: bound.reason }
      }

      const primaryStationId = jobEntry.stations[0]
      const primaryReg = policy.stationsById.get(primaryStationId)
      const primaryManifest = policy.manifestsById.get(primaryStationId)

      // Prefer C's `service.discoverJira` when available so Work Jira prompt & scope checks match C exactly
      if (typeof service?.discoverJira === "function" && primaryReg && primaryManifest) {
        let queued = false
        const disc = await service.discoverJira(
          {
            profile: policy.profile,
            station: { ...primaryReg, intake: primaryManifest.intake },
            jobId: job.id,
            runId,
            jiraReadTools: policy.jiraReadTools,
            isolated: state.enabledAgents?.["aboyeur-jira"] === true,
          },
          {
            verifyScope: async () => (await verifyTrustedJiraScope(jobEntry, runId)).ok === true,
            queueAgent: async ({ text }) => {
              await ctx.session.prompt({
                sessionID: bound.sessionID,
                text,
                delivery: "queue",
                metadata: { escoffierJobId: job.id, escoffierRunId: runId },
              })
              queued = true
              return true
            },
            escalate: async ({ id, reason }) => {
              await recordHealth(`job:${id}`, "escalated", reason)
            },
          },
        )
        if (queued && disc.action === "pending") {
          await pass.apply({
            type: "settle",
            id: `settle:job:sent:${task.id}:${task.fence}`,
            now: now(),
            taskId: task.id,
            fence: task.fence,
            state: "sent",
            due: null,
            result: { sessionID: bound.sessionID, runId },
          })
          return { ok: true, state: "sent", sessionID: bound.sessionID, runId }
        }
        const discStatus = disc.reason === "uncertain" ? "uncertain" : "failed"
        const discReason = disc.reason ?? "jira_discover_failed"
        await settleAndUnlockJob(
          activeLockRecord,
          {
            type: "settle",
            id: `settle:job:fail:${task.id}:${task.fence}`,
            now: now(),
            taskId: task.id,
            fence: task.fence,
            state: discStatus,
            due: null,
            result: { reason: discReason },
          },
          discStatus,
          discReason,
        )
        await updateScheduleStats(job.id, { lastError: discReason })
        return { ok: false, reason: discReason }
      }

      // Fallback path (when service.discoverJira is absent): re-verify trusted Jira scope right before prompt
      const recheck = await verifyTrustedJiraScope(jobEntry, runId)
      if (!recheck.ok) {
        await settleAndUnlockJob(
          activeLockRecord,
          {
            type: "settle",
            id: `settle:job:fail:${task.id}:${task.fence}`,
            now: now(),
            taskId: task.id,
            fence: task.fence,
            state: "failed",
            due: null,
            result: { reason: recheck.reason },
          },
          "failed",
          recheck.reason,
        )
        await updateScheduleStats(job.id, { lastError: recheck.reason })
        return { ok: false, reason: recheck.reason }
      }

      const stationSummaries = jobEntry.stations.map((sid) => {
        const reg = policy.stationsById.get(sid)
        const manifest = policy.manifestsById.get(sid)
        return `- station=${sid} jiraSite=${reg?.jiraSite} jql=${JSON.stringify(manifest?.intake?.jql ?? "")}`
      })

      const promptText = [
        `[ESCOFFIER WORK JIRA INTAKE]`,
        `jobId: ${job.id}`,
        `runId: ${runId}`,
        `stations:`,
        ...stationSummaries,
        `Use only your permitted read-only Jira MCP tool(s). Do not mutate Jira.`,
        `Submit at most 100 items via pass_intake_report({ jobId: "${job.id}", runId: "${runId}", items: [{ source, provider: "jira", revision, eligible }] }).`,
      ].join("\n")

      try {
        await ctx.session.prompt({
          sessionID: bound.sessionID,
          text: promptText,
          delivery: "queue",
          metadata: { escoffierJobId: job.id, escoffierRunId: runId },
        })
        await pass.apply({
          type: "settle",
          id: `settle:job:sent:${task.id}:${task.fence}`,
          now: now(),
          taskId: task.id,
          fence: task.fence,
          state: "sent",
          due: null,
          result: { sessionID: bound.sessionID, runId },
        })
        // Keep active-run lock held until pass_intake_report closes the run!
        return { ok: true, state: "sent", sessionID: bound.sessionID, runId }
      } catch (err) {
        const msg = clampString(String(err?.message ?? err), 200)
        await settleAndUnlockJob(
          activeLockRecord,
          {
            type: "settle",
            id: `settle:job:uncertain:${task.id}:${task.fence}`,
            now: now(),
            taskId: task.id,
            fence: task.fence,
            state: "uncertain",
            due: null,
            result: { reason: "aboyeur_prompt_failed", error: msg },
          },
          "uncertain",
          msg,
        )
        return { ok: false, reason: "aboyeur_prompt_failed" }
      }
    }

    // Deterministic job handler (injected via deps.jobHandlers[job.id] or default read-only handlers)
    const handler = deps.jobHandlers?.[job.id] ?? deps.deterministicHandler
    if (typeof handler !== "function") {
      await settleAndUnlockJob(
        activeLockRecord,
        {
          type: "settle",
          id: `settle:job:unsupported:${task.id}:${task.fence}`,
          now: now(),
          taskId: task.id,
          fence: task.fence,
          state: "failed",
          due: null,
          result: { reason: "unsupported_job_handler" },
        },
        "failed",
        "unsupported_job_handler",
      )
      await updateScheduleStats(job.id, { lastError: "unsupported_job_handler" })
      await recordHealth(`job:${job.id}`, "unsupported", "unsupported_job_handler")
      await report(`job:${job.id}`, "unsupported_job_handler")
      return { ok: false, state: "failed", reason: "unsupported_job_handler" }
    }

    try {
      const outcome = await handler({
        job,
        runId,
        stations: jobEntry.stations.map((id) => ({
          reg: policy.stationsById.get(id),
          manifest: policy.manifestsById.get(id),
        })),
        pass,
        service,
        product,
        policy,
        now,
        kitchenHome,
        readBoard: deps.readBoard,
        activeLock: {
          key: activeLockRecord.key,
          version: activeLockRecord.version,
          taskId: activeLockRecord.data.taskId,
        },
      })

      // Reject handler returning explicit ok:false (never record lastSuccess or settle done!)
      if (outcome && typeof outcome === "object" && !Array.isArray(outcome) && outcome.ok === false) {
        const failReason = clampString(String(outcome.reason ?? outcome.error ?? "handler_returned_not_ok"), 200)
        await settleAndUnlockJob(
          activeLockRecord,
          {
            type: "settle",
            id: `settle:job:notok:${task.id}:${task.fence}`,
            now: now(),
            taskId: task.id,
            fence: task.fence,
            state: "failed",
            due: null,
            result: { reason: failReason },
          },
          "failed",
          failReason,
        )
        await updateScheduleStats(job.id, { lastError: failReason })
        await report(`job:${job.id}`, failReason)
        return { ok: false, state: "failed", reason: failReason }
      }

      const safeResult =
        outcome !== null && typeof outcome === "object" && !Array.isArray(outcome)
          ? outcome
          : { ok: true, value: outcome ?? null }

      const doneTs = now()
      const settleDoneCmd = {
        type: "settle",
        id: `settle:job:done:${task.id}:${task.fence}`,
        now: doneTs,
        taskId: task.id,
        fence: task.fence,
        state: "done",
        due: null,
        result: safeResult,
      }
      if (safeResult.keepLock === true && typeof safeResult.orderId === "string" && safeResult.orderId.length > 0) {
        const handoffCmd = {
          type: "put",
          id: `jobrun:handoff:${activeLockRecord.key}:${activeLockRecord.version}:${safeResult.orderId}`,
          now: doneTs,
          space: "jobrun",
          key: activeLockRecord.key,
          version: activeLockRecord.version,
          data: {
            ...activeLockRecord.data,
            active: true,
            state: "awaiting_terminal_release",
            handedOffOrderId: safeResult.orderId,
            handedOffNodeId: typeof safeResult.nodeId === "string" ? safeResult.nodeId : "n1",
            handedOffSource: typeof safeResult.source === "string" ? safeResult.source : null,
            ...(Number.isSafeInteger(safeResult.effectiveMax) ? { effectiveMax: safeResult.effectiveMax } : {}),
          },
        }
        const batchRes = await pass.apply({
          type: "batch",
          id: `jobrun:settle-handoff:${settleDoneCmd.id}`,
          now: doneTs,
          commands: [settleDoneCmd, handoffCmd],
        })
        if (!batchRes?.ok) {
          await pass.apply(settleDoneCmd)
          await updateScheduleStats(job.id, { lastSuccess: now(), lastError: null })
          await recordHealth(`job:${job.id}`, "lock_handoff_unrecorded", "jobrun_handoff_update_failed")
          await report(`job:${job.id}`, "jobrun_handoff_update_failed")
        } else {
          await updateScheduleStats(job.id, { lastSuccess: now(), lastError: null })
        }
        return { ok: true, state: "done", lockHeld: true, outcome }
      }
      await settleAndUnlockJob(activeLockRecord, settleDoneCmd, "done")
      await updateScheduleStats(job.id, { lastSuccess: now(), lastError: null })
      return { ok: true, state: "done", outcome }
    } catch (err) {
      const status = normalizeStatusNumber(err) ?? err?.status ?? err?.code
      const rateLimited = isGitHubRateLimitError(err)
      const isAuthError = !rateLimited && (status === 401 || status === 403 || err?.authFailure === true)
      const isTransient =
        !isAuthError &&
        (rateLimited ||
          err?.transient === true ||
          status === 429 ||
          status === 502 ||
          status === 503 ||
          status === 504)
      const sanitizedError = clampString(String(err?.message ?? err), 200)

      if (isAuthError) {
        await updateScheduleStats(job.id, { paused: true, lastError: `auth_failed:${sanitizedError}` })
        await recordHealth(`job:${job.id}`, "paused_auth_failure", sanitizedError)
        await settleAndUnlockJob(
          activeLockRecord,
          {
            type: "settle",
            id: `settle:job:authfail:${task.id}:${task.fence}`,
            now: now(),
            taskId: task.id,
            fence: task.fence,
            state: "failed",
            due: null,
            result: { reason: "auth_failure" },
          },
          "failed",
          sanitizedError,
        )
        return { ok: false, reason: "auth_failure" }
      }

      if (isTransient && task.attempt <= RETRY_DELAYS_MS.length) {
        const ts = now()
        const baseDelay = RETRY_DELAYS_MS[Math.min(task.attempt - 1, RETRY_DELAYS_MS.length - 1)]
        const hinted = extractRetryAfterMs(err, ts)
        const providerBackoff = hinted !== null && hinted > baseDelay ? hinted : Math.min(MAX_RETRY_AFTER_MS, baseDelay)
        const retryAt = ts + providerBackoff
        await settleAndUnlockJob(
          activeLockRecord,
          {
            type: "settle",
            id: `settle:job:retry:${task.id}:${task.fence}`,
            now: ts,
            taskId: task.id,
            fence: task.fence,
            state: "pending",
            due: retryAt,
            result: { reason: "transient_retry", retryAt },
          },
          "retrying",
          sanitizedError,
        )
        await updateScheduleStats(job.id, { lastError: sanitizedError })
        return { ok: false, reason: "transient_retry", retryAt }
      }

      await settleAndUnlockJob(
        activeLockRecord,
        {
          type: "settle",
          id: `settle:job:fail:${task.id}:${task.fence}`,
          now: now(),
          taskId: task.id,
          fence: task.fence,
          state: "failed",
          due: null,
          result: { reason: "job_failed", error: sanitizedError },
        },
        "failed",
        sanitizedError,
      )
      // An outage or a rate limit is not a bug in the kitchen.
      if (!isTransient) await report(`job:${job.id}`, err)
      await updateScheduleStats(job.id, { lastError: sanitizedError })
      return { ok: false, reason: "job_failed" }
    }
  }

  /**
   * Verifies safe release for a terminal node (never invokes forced worktree cleanup!).
   * With `checkOnly`, runs the same checks on a node in any state and releases nothing.
   */
  async function releaseNode({ orderId, nodeId, expectedBranch, expectedHead, checkOnly = false, ticketWork = null }) {
    const policy = getPolicy()
    if (!pass || !policy?.ok) return { ok: false, code: "denied", reason: "policy_disabled" }
    const snap = await pass.read()
    const found = getOrderNode(snap, orderId, nodeId)
    if (!found) return { ok: false, code: "missing", reason: "node_not_found" }
    const { node } = found
    if (!checkOnly && !TERMINAL_OUTCOMES.has(node.state)) {
      return { ok: false, code: "conflict", reason: "node_not_terminal", state: node.state }
    }
    const retirementKey = attemptKey(orderId, node)
    const ticket = findRecord(snap, "delivery", `dispatch:${retirementKey}`)?.data.ticket
    const work = checkOnly ? ticketWork : ticket?.status === "verified" ? ticket.work : null
    const preserve = node.state === "failed" || Boolean(work)
    const retirement = findRecord(snap, "board-retire", retirementKey)
    const preparation = unfinishedRetirement(retirement) ? retirement.data : null
    const pending = preparation?.state === "pending"
    if (!node.held && !checkOnly && !preparation) {
      return { ok: true, alreadyReleased: true, node }
    }

    const stationReg = policy.stationsById.get(node.station)
    if (!stationReg) return { ok: false, code: "missing", reason: "unregistered_station" }
    if (preparation) {
      const expectedHeld = preparation.state === "preparing"
      if (checkOnly || node.held !== expectedHeld || !preserve || preparation.stationId !== node.station || preparation.source !== node.source) {
        return { ok: false, code: "blocked", reason: "board_retirement_pending" }
      }
      if (!recoverRetirementLock(node.station, kitchenHome, preparation.token)) {
        return { ok: false, code: "blocked", reason: "board_locked" }
      }
    }

    // Always read board & occupancy for BOTH direct and tracker sources (never bypass board/fs checks!)
    const occ = collectProfileOccupancy({
      stationsById: new Map([[stationReg.id, stationReg]]),
      profile: policy.profile,
      kitchenHome,
      records: snap.records,
      readBoard: deps.readBoard,
    })
    if (!occ.ok) return { ok: false, code: "blocked", reason: occ.reason }

    const stationOcc = occ.byStation.get(stationReg.id)
    const passWorktreeRec = stationOcc?.passWorktreeRecords?.get(node.source) ?? null
    if (checkOnly && !node.held) {
      const prior = passWorktreeRec?.data?.state === "released" ? passWorktreeRec :
        findRecord(snap, "failed-release", worktreeKey(node.station, node.source))
      if (prior?.data?.worktreePath) {
        const check = checkRetainedCheckout(stationReg, prior.data)
        if (!check.ok) return { ...check, code: "blocked" }
      }
    }
    // Any attempt may have left work behind.
    const taskId = `dispatch:${orderId}:${nodeId}`
    const deliveries = snap.records.filter((r) => r.space === "delivery" && r.key.split("#")[0] === taskId)
    const deliveryRecord = deliveries.find((r) => r.data?.ref) ?? deliveries.at(-1) ?? null

    let activeSnap = snap
    let activeStationOcc = stationOcc
    let didCleanup = false
    if (
      !checkOnly &&
      !preserve &&
      node.state === "done" &&
      passWorktreeRec &&
      (passWorktreeRec.data?.state === "active" || passWorktreeRec.data?.state === "held") &&
      deps.cleanupWorktree !== false &&
      (typeof deps.inspectWorktree === "function" || typeof deps.runGit === "function")
    ) {
      const manifest = policy.manifestsById.get(stationReg.id) ?? null
      const cleaned = await cleanupHostWorktree({
        pass,
        stationReg,
        worktreeRecord: passWorktreeRec,
        manifest,
        kitchenHome,
        now,
        delivered: true,
        activeCooks: 0,
        inspectWorktree: deps.inspectWorktree,
        runGit: deps.runGit,
        removeIgnoredDir: deps.removeIgnoredDir,
      })
      if (!cleaned.ok) {
        return { ok: false, code: "blocked", reason: cleaned.holdReason ?? "cleanup_refused", cleanup: cleaned }
      }
      didCleanup = true
      activeSnap = await pass.read()
      const nextOcc = collectProfileOccupancy({
        stationsById: new Map([[stationReg.id, stationReg]]),
        profile: policy.profile,
        kitchenHome,
        records: activeSnap.records,
        readBoard: deps.readBoard,
      })
      if (!nextOcc.ok) return { ok: false, code: "blocked", reason: nextOcc.reason }
      activeStationOcc = nextOcc.byStation.get(stationReg.id)
    }

    const owner = activeStationOcc?.entriesBySource?.get(node.source)
    const boardEntry = owner?.entry ?? null
    const legacyOwner = activeStationOcc.legacyBySource.get(node.source)
    const legacy = legacyOwner?.entry
    const completeRetirement = data => pass.apply({
      type: "put", id: `archived:${data.token}`, now: now(), space: "board-retire", key: retirementKey,
      version: retirement.version + (pending ? 0 : 1), data: { ...data, state: "done" },
    })
    if (preparation) {
      if (pending && activeStationOcc.board.history?.some(e => e?.retirementId === preparation.token && e.ticket === preparation.ticket)) {
        await completeRetirement(preparation)
        return { ok: true, alreadyReleased: true, node }
      }
      if (!legacy || (pending && owner?.fromPass) || legacyOwner.ticket !== preparation.ticket ||
          sha256Hex(JSON.stringify(legacy)) !== preparation.entryHash) {
        return { ok: false, code: "blocked", reason: "board_changed" }
      }
    }
    const failed = preserve && (!checkOnly || work || !boardEntry) ? {
      orderId, nodeId, source: node.source, ticket: owner?.ticket, fromPass: owner?.fromPass,
      work, baseBranch: policy.manifestsById?.get(node.station)?.forge?.baseBranch,
      sensitivePaths: policy.manifestsById?.get(node.station)?.sensitivePaths,
      hasPr: legacy?.pr || legacy?.prUrl || deliveries.some(r => r.data?.ref || r.data?.hadPr || r.data?.outcome === "pr-open"),
      busy: snap.tasks.some(t => t.kind === "station" && !TERMINAL_OUTCOMES.has(t.state) && t.state !== "superseded" &&
        !(checkOnly && t.id === `dispatch:${retirementKey}`) &&
        (t.payload?.source === node.source || t.id.split("#")[0] === taskId)),
    } : null
    if (failed) {
      const task = snap.tasks.find(t => t.id === `dispatch:${attemptKey(orderId, node)}`)
      if (work && failed.hasPr) return { ok: false, reason: "pr_present" }
      if (failed.busy || (!checkOnly && !(await failedCookIdle(ctx, snap, task)))) {
        return { ok: false, code: "blocked", reason: "active_cooks", worktreePath: boardEntry?.worktreePath }
      }
      const collision = [...activeStationOcc.entriesBySource.values()].some(other =>
        other !== owner && boardEntry?.worktreePath && other.entry?.worktreePath === boardEntry.worktreePath)
      const mismatch = legacy && (legacyOwner.ticket !== owner?.ticket || legacy.branch !== boardEntry?.branch || legacy.worktreePath !== boardEntry?.worktreePath ||
        !["ESCALATED", "FAILED"].includes(legacy.state) || legacy.activeCooks ||
        (legacy.orderId && legacy.orderId !== orderId) || (legacy.nodeId && legacy.nodeId !== nodeId) ||
        (legacy.source && legacy.source !== node.source) || (legacy.stationId && legacy.stationId !== node.station) ||
        (legacy.ticket && legacy.ticket !== owner?.ticket))
      if (collision || mismatch || (owner?.fromPass && owner.record.key !== worktreeKey(node.station, node.source))) {
        return { ok: false, code: "blocked", reason: "unverified_worktree_owner", worktreePath: boardEntry?.worktreePath }
      }
    }

    const verify = () => verifySafeForRelease({
      source: node.source,
      stationReg,
      profile: policy.profile,
      boardEntry,
      failed,
      board: activeStationOcc?.board ?? null,
      boardMissing: Boolean(activeStationOcc?.missing),
      records: activeSnap.records,
      deliveryRecord,
      expectedBranch,
      expectedHead,
      kitchenHome,
      inspectGit: deps.inspectGit,
      listGitWorktrees: deps.listGitWorktrees,
    })
    const safety = verify()
    if (!safety.ok) {
      return { ok: false, code: "blocked", worktreePath: safety.path ?? boardEntry?.worktreePath, ...safety }
    }
    if (checkOnly) return { ok: true, mode: safety.mode }

    const release = {
      type: "release",
      id: `release:${attemptKey(orderId, node)}`,
      now: now(),
      orderId,
      nodeId,
    }
    if (failed && owner) {
      // Retire occupancy and release the Pass hold together, fenced against new attempts.
      const key = worktreeKey(node.station, node.source)
      const space = owner.fromPass ? "worktree" : "failed-release"
      const prior = findRecord(snap, space, key)
      // Persist the lock identity before taking the manager mutex. Re-read the
      // ledger and revalidate ownership rather than carrying proof across writes.
      if (legacy && !preparation) {
        const token = randomUUID()
        const prepared = await pass.apply({
          type: "put", id: `prepare:${token}`, now: release.now, space: "board-retire", key: retirementKey,
          rev: snap.rev, version: 0, data: {
            state: "preparing", token, stationId: node.station, source: node.source,
            ticket: owner.ticket, entryHash: sha256Hex(JSON.stringify(legacy)),
          },
        })
        if (!prepared.ok) return prepared
        return releaseNode({ orderId, nodeId, expectedBranch, expectedHead })
      }
      const intent = preparation && { ...preparation, state: "pending" }
      const commit = () => pass.apply({
        type: "batch", id: `${release.id}:${snap.rev}`, now: release.now,
        commands: [{
          type: "put", id: `retire:${key}`, now: release.now, space, key, rev: snap.rev, version: prior?.version ?? 0,
          data: owner.fromPass
            ? { ...boardEntry, state: "released", holdReason: null, updatedAt: release.now }
            : { orderId, nodeId, worktreePath: boardEntry.worktreePath, branch: boardEntry.branch },
        }, release, ...(intent ? [{
          type: "put", id: `archive:${intent.token}`, now: release.now, space: "board-retire", key: retirementKey,
          version: retirement.version, data: intent,
        }] : [])],
      })
      const result = legacy ? await retireFailedBoard({
        stationId: node.station, kitchenHome, board: activeStationOcc.board, ticket: owner.ticket, now,
        token: intent.token,
        commit: async () => {
          if (pending && (await pass.read()).rev !== snap.rev) return { ok: false, code: "stale" }
          const checked = verify()
          if (!checked.ok) return checked
          return pending ? { ok: true } : commit()
        },
      }) : await commit()
      if (result.ok && intent) await completeRetirement(intent)
      return result.ok ? { ok: true, node: pending ? node : result.value[1], mode: safety.mode } : result
    }
    const relRes = await pass.apply(release)
    return relRes.ok ? { ok: true, node: relRes.value, mode: safety.mode, ...(didCleanup ? { cleaned: true } : {}) } : relRes
  }

  /**
   * Guarded Work Slack event entrypoint wired to C's `service.handleSlack` / `service.slack`.
   * Fails closed unless Work profile + enabled policy + provider-enforced `publicOnly === true`.
   * Reserves one durable key per (team,channel,ts) BEFORE calling C; never replays uncertain posts.
   */
  async function handleSlackEvent(event, slackIo) {
    const policy = getPolicy()
    if (!pass || !policy?.ok || (!service?.handleSlack && !service?.slack)) {
      return { action: "deny", reason: "slack_host_disabled", receipt: null }
    }
    if (policy.profile !== "work" || !policy.slack.enabled) {
      return { action: "deny", reason: "slack_policy_disabled", receipt: null }
    }
    // Fail closed if transport does not attest provider-enforced public-only boundary
    if (slackIo?.publicOnly !== true) {
      return { action: "deny", reason: "slack_public_only_unsupported", receipt: null }
    }

    const slackPolicy = {
      profile: policy.profile,
      team: policy.slack.team,
      channels: [...policy.slack.channels],
      enabled: policy.slack.enabled,
    }

    if (typeof service.handleSlack === "function") {
      return service.handleSlack(event, slackPolicy, {
        ...slackIo,
        publicOnly: true,
        reserve: async (opaqueId) => {
          const dedupKey = `slack:${opaqueId}`
          const reserveRes = await pass.apply({
            type: "put",
            id: `slack:reserve:${opaqueId}:${workerId}:${++slackSeq}`,
            now: now(),
            space: "delivery",
            key: dedupKey,
            version: 0,
            data: {
              kind: "slack",
              eventId: opaqueId,
              status: "reserved",
              reservedAt: now(),
            },
          })
          return reserveRes.ok
        },
        escalate: async ({ id, reason }) => {
          const safeReason = clampString(String(reason ?? "unknown"), 64) || "unknown"
          const escRes = await pass.apply({
            type: "put",
            id: `decision:slack:${id}:${workerId}:${++slackSeq}`,
            now: now(),
            space: "decision",
            key: `slack:${id}`,
            version: 0,
            data: {
              status: "pending",
              kind: "slack_escalation",
              eventId: id,
              reason: safeReason,
              createdAt: now(),
            },
          })
          return escRes.ok
        },
      })
    }

    const team = typeof event?.team === "string" ? event.team : ""
    const channel = typeof event?.channel === "string" ? event.channel : ""
    const ts = typeof event?.ts === "string" ? event.ts : ""
    if (!team || !channel || !ts) {
      return { action: "deny", reason: "invalid_slack_envelope", receipt: null }
    }

    const opaqueId = sha256Hex(`${team}:${channel}:${ts}`)
    const dedupKey = `slack:${opaqueId}`
    const reserveRes = await pass.apply({
      type: "put",
      id: `slack:reserve:${opaqueId}:${workerId}:${++slackSeq}`,
      now: now(),
      space: "delivery",
      key: dedupKey,
      version: 0,
      data: {
        kind: "slack",
        eventId: opaqueId,
        status: "reserved",
        reservedAt: now(),
      },
    })
    if (!reserveRes.ok) {
      return { action: "deny", reason: "duplicate_slack_event", receipt: null }
    }

    let result
    try {
      result = await service.slack(event, slackPolicy, slackIo)
    } catch {
      await pass.apply({
        type: "put",
        id: `slack:uncertain:${opaqueId}:${workerId}:${++slackSeq}`,
        now: now(),
        space: "delivery",
        key: dedupKey,
        version: reserveRes.value.version,
        data: {
          kind: "slack",
          eventId: opaqueId,
          status: "uncertain",
          updatedAt: now(),
        },
      })
      return { action: "deny", reason: "slack_uncertain_no_replay", receipt: null }
    }

    await pass.apply({
      type: "put",
      id: `slack:settled:${opaqueId}:${result.action}:${workerId}:${++slackSeq}`,
      now: now(),
      space: "delivery",
      key: dedupKey,
      version: reserveRes.value.version,
      data: {
        kind: "slack",
        eventId: opaqueId,
        status: result.action,
        reason: result.reason,
        receipt: result.receipt ?? null,
        updatedAt: now(),
      },
    })

    // Route `ask` to Head with ONLY opaque event ID and fixed reason code (zero message text)
    if (result.action === "ask") {
      await pass.apply({
        type: "put",
        id: `decision:slack:${opaqueId}:${workerId}:${++slackSeq}`,
        now: now(),
        space: "decision",
        key: `slack:${opaqueId}`,
        version: 0,
        data: {
          status: "pending",
          kind: "slack_escalation",
          eventId: opaqueId,
          reason: clampString(String(result.reason ?? "unknown"), 64) || "unknown",
          createdAt: now(),
        },
      })
    }

    return result
  }

  /**
   * Scans terminal held nodes for stations active at THIS location and releases ONLY those
   * verified safe by `releaseNode`. A failed checkout is never deleted.
   */
  async function releaseVerifiedTerminalHolds() {
    const policy = getPolicy()
    if (!pass || !policy?.ok) return { released: [], preserved: [] }
    const snap = await pass.read()
    const pending = new Set(snap.records.filter(unfinishedRetirement).map(r => r.key))
    const released = []
    const preserved = []

    for (const order of snap.orders) {
      for (const node of order.nodes) {
        if (!TERMINAL_OUTCOMES.has(node.state)) continue
        if (!node.held && !pending.has(attemptKey(order.id, node))) continue
        if (!policy.activeLocalStationIds.has(node.station)) continue
        const res = await releaseNode({ orderId: order.id, nodeId: node.id })
        if (node.state === "failed" || findRecord(snap, "delivery", `dispatch:${attemptKey(order.id, node)}`)?.data.ticket) {
          const attempt = attemptKey(order.id, node)
          const eventKey = `supervisor:save:${attempt}`
          const prior = findRecord(snap, "notify", eventKey)
          const data = prior?.data
          const assigned = res.needsSave || res.needsReconciliation
          const stale = data && (!assigned || data.worktreePath !== res.worktreePath || data.saveReason !== res.reason ||
            data.saveBranch !== res.branch)
          const due = data && now() - data.updatedAt >= 300_000
          const retry = due && ["unavailable", "failed", "skipped"].includes(data.status)
          const reminders = data?.saveReminders ?? 0
          const remind = due && data.status === "delivered" && reminders < 2
          if (assigned && (!prior || stale || retry || remind)) {
            await enqueueNotifyEvent({
              pass, now, eventKey, orderId: order.id, nodeId: node.id, stationId: node.station, taskId: `dispatch:${attempt}`,
              kind: "save_failed_worktree", reason: res.reason, worktreePath: res.worktreePath,
              saveBranch: res.branch,
              saveGeneration: stale || remind ? prior.version + 1 : data?.saveGeneration ?? 1,
              saveReminders: stale ? 0 : reminders + Number(Boolean(remind)),
              recipient: SUPERVISOR_RECIPIENT, replaceVersion: prior?.version ?? 0,
            })
          } else if (stale && data.status !== "skipped") {
            await pass.apply({
              type: "put", id: `expire:${eventKey}:${prior.version}`, now: now(), space: "notify", key: eventKey,
              version: prior.version, data: { ...data, status: "skipped", reason: "stale_save_assignment", nextAttemptAt: null },
            })
          }
        }
        if (res.ok) {
          released.push({ orderId: order.id, nodeId: node.id, station: node.station, mode: res.mode ?? "released" })
        } else {
          const reason = res.reason ?? res.code
          preserved.push({ orderId: order.id, nodeId: node.id, station: node.station, reason, worktreePath: res.worktreePath })
        }
      }
    }

    return { released, preserved }
  }

  async function releaseBacklogLocks() {
    const policy = getPolicy()
    if (!pass || !policy?.ok) return []
    const reconciled = await reconcilePendingBacklogRecords({ pass, now })
    const reconciledByJobId = new Map(reconciled.map((entry) => [entry.jobId, entry]))
    const snap = await pass.read()
    const released = []
    const handledBacklogKeys = new Set()
    const reportOnce = async (component, status, detail) => {
      await report(component, detail)
      const existing = findRecord(snap, "health", component)
      if (existing?.data?.status === status && existing?.data?.detail === detail) return
      await recordHealth(component, status, detail)
    }
    const resolveJobEffectiveMax = (jobId, backlogRec, jobrunRec) => {
      const settingMax = state?.settings?.backlog?.[jobId]?.maxConcurrent
      const stationId = backlogRec?.data?.stationId
      const stationManifest = stationId ? policy.manifestsById?.get?.(stationId) : null
      if (Number.isSafeInteger(settingMax) && settingMax >= 1) {
        return stationManifest
          ? resolveEffectiveMaxConcurrent({ maxConcurrent: settingMax }, { manifest: stationManifest })
          : settingMax
      }
      const storedMax = backlogRec?.data?.effectiveMax ?? jobrunRec?.data?.effectiveMax ?? 1
      if (stationManifest) {
        return resolveEffectiveMaxConcurrent({ maxConcurrent: storedMax }, { manifest: stationManifest })
      }
      return Number.isSafeInteger(storedMax) && storedMax >= 1 ? storedMax : 1
    }
    for (const rec of snap.records) {
      if (rec.space !== "jobrun" || rec.data?.active !== true) continue
      const recOutcome = reconciledByJobId.get(rec.key)
      if (recOutcome?.action === "deferred_live_task") {
        // Owning task is still live/leased/sent/uncertain; fail closed and keep lock active.
        handledBacklogKeys.add(rec.key)
        continue
      }
      const backlogRec = findRecord(snap, "backlog", rec.key)
      let orderId = typeof rec.data.handedOffOrderId === "string" && rec.data.handedOffOrderId.length > 0
        ? rec.data.handedOffOrderId
        : null
      let nodeId = typeof rec.data.handedOffNodeId === "string" ? rec.data.handedOffNodeId : "n1"
      let source = typeof rec.data.handedOffSource === "string" ? rec.data.handedOffSource : null
      let adoptedFromBacklog = false

      if (recOutcome && (recOutcome.action === "submit_failed" || recOutcome.action === "already_tracked")) {
        const matchesIntentTask = Boolean(recOutcome.lockTaskId && rec.data.taskId === recOutcome.lockTaskId)
        const checkOrderId = orderId ?? recOutcome.orderId ?? null
        const matchesIntentOrder = !orderId || (recOutcome.orderId && orderId === recOutcome.orderId)
        const orderStillPresent = checkOrderId ? Boolean(getOrderNode(snap, checkOrderId, nodeId)) : false
        if (matchesIntentTask && matchesIntentOrder && !orderStillPresent) {
          const ts = now()
          const unlockRes = await pass.apply({
            type: "put",
            id: `jobrun:unlock:${rec.key}:${rec.version}:${recOutcome.action}`,
            now: ts,
            space: "jobrun",
            key: rec.key,
            version: rec.version,
            data: {
              ...rec.data,
              active: false,
              state: recOutcome.action,
              outcome: recOutcome.action,
              handedOffOrderId: null,
              handedOffNodeId: null,
              handedOffSource: null,
              releasedAt: ts,
              finishedAt: ts,
              status: recOutcome.action,
              error: null,
            },
          })
          if (unlockRes.ok) {
            released.push({ jobId: rec.key, orderId: null, nodeId: null, status: recOutcome.action })
          }
          continue
        }
      }

      if (!orderId) {
        // Promotion can precede settlement. Adopting now would invalidate the owner's jobrun CAS.
        const task = snap.tasks.find((t) => t.id === rec.data.taskId)
        if (isTaskLiveOrUncertain(task)) {
          // Pruning a released order would erase the fallback link if settlement fails.
          handledBacklogKeys.add(rec.key)
          continue
        }
        if (
          backlogRec?.data?.lockTaskId &&
          backlogRec.data.lockTaskId === rec.data.taskId &&
          typeof backlogRec.data.orderId === "string" &&
          backlogRec.data.orderId.length > 0
        ) {
          orderId = backlogRec.data.orderId
          nodeId = typeof backlogRec.data.nodeId === "string" ? backlogRec.data.nodeId : "n1"
          source = typeof backlogRec.data.source === "string" ? backlogRec.data.source : null
          adoptedFromBacklog = true
        } else {
          if (task && TERMINAL_OUTCOMES.has(task.state)) {
            await reportOnce(`job:${rec.key}`, "lock_orphaned", "active_lock_without_handoff")
          }
          continue
        }
      }

      const activeOrders = readBacklogActiveOrders(backlogRec?.data)
      if (backlogRec && activeOrders.length > 0) {
        handledBacklogKeys.add(rec.key)
        const remaining = []
        const pruned = []
        let missingOrder = false
        for (const entry of activeOrders) {
          if (entry.state === "pending_submit") {
            remaining.push(entry)
            continue
          }
          const found = getOrderNode(snap, entry.orderId, entry.nodeId ?? "n1")
          if (!found || (entry.source && entry.source !== found.node.source)) {
            missingOrder = true
            break
          }
          if (TERMINAL_OUTCOMES.has(found.node.state)) {
            pruned.push({ ...entry, finalStatus: found.node.state })
          } else {
            remaining.push(entry)
          }
        }
        if (missingOrder || (!activeOrders.some((e) => e.orderId === orderId) && !getOrderNode(snap, orderId, nodeId))) {
          await reportOnce(`job:${rec.key}`, "lock_missing_order", "handed_off_order_missing")
          continue
        }
        const effectiveMax = resolveJobEffectiveMax(rec.key, backlogRec, rec)
        const ts = now()
        const finalStatus = pruned.length > 0 ? pruned[pruned.length - 1].finalStatus : "done"
        if (pruned.length > 0) {
          await pass.apply({
            type: "put",
            id: `backlog:done:${rec.key}:${backlogRec.version}:${finalStatus}`,
            now: ts,
            space: "backlog",
            key: rec.key,
            version: backlogRec.version,
            data: buildBacklogStateData(backlogRec.data, remaining, { state: finalStatus, finishedAt: ts }),
          }).catch(() => {})
        }
        if (remaining.length >= effectiveMax) {
          if (adoptedFromBacklog) {
            await pass.apply({
              type: "put",
              id: `jobrun:adopt:${rec.key}:${rec.version}:${orderId}`,
              now: ts,
              space: "jobrun",
              key: rec.key,
              version: rec.version,
              data: {
                ...rec.data,
                active: true,
                state: "awaiting_terminal_release",
                handedOffOrderId: orderId,
                handedOffNodeId: nodeId,
                handedOffSource: source,
              },
            })
          }
          continue
        }
        const res = await pass.apply({
          type: "put",
          id: `jobrun:unlock:${rec.key}:${rec.version}:${finalStatus}`,
          now: ts,
          space: "jobrun",
          key: rec.key,
          version: rec.version,
          data: {
            ...rec.data,
            active: false,
            state: finalStatus,
            handedOffOrderId: orderId,
            handedOffNodeId: nodeId,
            handedOffSource: source,
            finishedAt: ts,
            status: finalStatus,
            error: null,
          },
        })
        if (res.ok) {
          released.push({ jobId: rec.key, orderId, nodeId, status: finalStatus })
        }
        continue
      }

      const found = getOrderNode(snap, orderId, nodeId)
      if (!found || (source && source !== found.node.source)) {
        // Fail closed: never auto-unlock when the handed-off order/node is missing.
        await reportOnce(`job:${rec.key}`, "lock_missing_order", "handed_off_order_missing")
        continue
      }
      // A retained worktree consumes station capacity, not the single running job.
      if (!TERMINAL_OUTCOMES.has(found.node.state)) {
        if (adoptedFromBacklog) {
          await pass.apply({
            type: "put",
            id: `jobrun:adopt:${rec.key}:${rec.version}:${orderId}`,
            now: now(),
            space: "jobrun",
            key: rec.key,
            version: rec.version,
            data: {
              ...rec.data,
              active: true,
              state: "awaiting_terminal_release",
              handedOffOrderId: orderId,
              handedOffNodeId: nodeId,
              handedOffSource: source,
            },
          })
        }
        continue
      }
      const finalStatus = found.node.state
      const ts = now()
      const unlock = {
        type: "put",
        id: `jobrun:unlock:${rec.key}:${rec.version}:${finalStatus}`,
        rev: snap.rev,
        now: ts,
        space: "jobrun",
        key: rec.key,
        version: rec.version,
        data: {
          ...rec.data,
          active: false,
          state: finalStatus,
          handedOffOrderId: orderId,
          handedOffNodeId: nodeId,
          handedOffSource: source,
          finishedAt: ts,
          status: finalStatus,
          error: null,
        },
      }
      const finish = backlogRec?.data?.orderId === orderId && ["active", "pending_submit"].includes(backlogRec.data.state)
      const res = await pass.apply(finish ? {
        type: "batch", id: unlock.id, now: ts,
        commands: [unlock, {
          type: "put", id: `backlog:done:${rec.key}:${backlogRec.version}:${finalStatus}`,
          now: ts, space: "backlog", key: rec.key, version: backlogRec.version,
          data: { ...backlogRec.data, state: finalStatus, finishedAt: ts },
        }],
      } : unlock)
      if (res.ok) released.push({ jobId: rec.key, orderId, nodeId, status: finalStatus })
    }

    for (const backlogRec of snap.records) {
      if (backlogRec.space !== "backlog" || handledBacklogKeys.has(backlogRec.key)) continue
      const activeOrders = readBacklogActiveOrders(backlogRec.data)
      if (activeOrders.length === 0) continue
      const remaining = []
      const pruned = []
      let missingOrder = false
      for (const entry of activeOrders) {
        if (entry.state === "pending_submit") {
          remaining.push(entry)
          continue
        }
        const found = getOrderNode(snap, entry.orderId, entry.nodeId ?? "n1")
        if (!found || (entry.source && entry.source !== found.node.source)) {
          missingOrder = true
          break
        }
        if (TERMINAL_OUTCOMES.has(found.node.state) && !found.node.held) {
          pruned.push({ ...entry, finalStatus: found.node.state })
        } else {
          remaining.push(entry)
        }
      }
      if (missingOrder || pruned.length === 0) continue
      const ts = now()
      const finalStatus = pruned[pruned.length - 1].finalStatus
      await pass.apply({
        type: "put",
        id: `backlog:done:${backlogRec.key}:${backlogRec.version}:${finalStatus}`,
        now: ts,
        space: "backlog",
        key: backlogRec.key,
        version: backlogRec.version,
        data: buildBacklogStateData(backlogRec.data, remaining, { state: finalStatus, finishedAt: ts }),
      }).catch(() => {})
    }
    return released
  }

  /**
   * Stations only work while OpenCode has their project loaded, and a server restart unloads them.
   * From HQ, also wake stations with unfinished board publication even after the slot is free.
   */
  async function wakeStations() {
    const policy = getPolicy()
    if (stopped || !pass || !policy?.ok || !policy.isHeadLocation) return
    const snap = await pass.read()
    const held = snap.orders.flatMap((o) => o.nodes).filter((n) => n.held)
    const roots = new Set(held.map((n) => policy.stationsById.get(n.station)?.root))
    for (const entry of policy.jobs ?? []) {
      const schedRec = findRecord(snap, "schedule", entry.job.id)
      const paused = typeof schedRec?.data?.paused === "boolean" ? schedRec.data.paused : entry.job.paused
      if (!paused && entry.root) roots.add(entry.root)
    }
    for (const rec of snap.records ?? []) {
      if (unfinishedRetirement(rec)) {
        const root = policy.stationsById.get(rec.data.stationId)?.root
        if (root) roots.add(root)
      }
      if (rec.space !== "notify") continue
      const d = rec.data
      if (
        (d?.recipient === SUPERVISOR_RECIPIENT || d?.recipient === ORDER_RECIPIENT) &&
        (d?.status === "pending" || d?.status === "retrying") &&
        typeof d?.stationId === "string"
      ) {
        const root = policy.stationsById.get(d.stationId)?.root
        if (root) roots.add(root)
      }
    }
    for (const root of roots) {
      if (!root || root === policy.canonicalDir) continue
      const existing = liveWorkers.get(root)
      if (existing) {
        unloadedRoots.delete(root)
        void existing()?.catch?.(() => {})
        continue
      }
      let t = null
      try {
        // Any location-scoped read boots that project and its plugins; bound wait so one slow project never blocks HQ.
        await Promise.race([
          ctx.agent.list({ location: { directory: root } }),
          new Promise((_, reject) => {
            t = setTimeoutFn(() => reject(new Error("wake_station_timeout")), WAKE_STATION_TIMEOUT_MS)
            if (t && typeof t.unref === "function") t.unref()
          }),
        ])
        unloadedRoots.delete(root)
        void liveWorkers.get(root)?.()?.catch?.(() => {})
      } catch (err) {
        if (unloadedRoots.has(root)) continue
        unloadedRoots.add(root)
        await report("project", err)
        await recordHealth(`project:${sha256Hex(root).slice(0, 12)}`, "unavailable", clampString(String(err?.message ?? err), 200))
      } finally {
        if (t) clearTimeoutFn(t)
      }
    }
  }

  function scheduleNextDeadline(snap, policy, at, fallbackAt = null) {
    if (timer) {
      clearTimeoutFn(timer)
      timer = null
    }
    if (stopped || deps.disableTimer === true || !policy?.ok) return
    const nextDue = snap ? nextDeadline(snap, policy, at) : null
    const due = nextDue !== null && fallbackAt !== null
      ? Math.min(nextDue, fallbackAt)
      : (nextDue ?? fallbackAt)
    if (due === null) return
    const delay = due <= at
      ? MIN_LEASE_FLOOR_MS
      : Math.min(MAX_TIMEOUT_MS, Math.ceil(due - at))
    timer = setTimeoutFn(() => {
      timer = null
      if (!stopped) void wake().catch(() => {})
    }, delay)
    if (timer && typeof timer.unref === "function") timer.unref()
  }

  /**
   * Single-flight event-driven tick combining recovery, verified terminal hold release,
   * DAG admission, station dispatch, notifications, and due automations.
   * If a job hands off a new order, admits and dispatches it immediately in the same tick.
   */
  async function tick() {
    const policy = getPolicy()
    if (stopped || !pass || !policy?.ok) return { skipped: true }
    if (inFlight) return inFlight

    // One broken step must not stop the others: the fix for it needs them.
    let stepFailed = false
    const step = async (where, run) => {
      try {
        return await run()
      } catch (error) {
        stepFailed = true
        await report(where, error)
        return null
      }
    }
    inFlight = (async () => {
      const recovery = await step("recover", recoverAndReconcile)
      const releases = await step("release", releaseVerifiedTerminalHolds)
      await step("job-locks", releaseBacklogLocks)
      const fixes = await step("sous-chef", () => orderKitchenFixes({ ctx, pass, state, now, kitchenHome, deps, report }))
      if (deps.enableSupervisors === true && policy.mode !== "observe") {
        if (typeof ctx?.session?.create === "function" && policy.activeLocalStationIds?.size > 0) {
          await step("supervisors", async () => {
            for (const stationId of policy.activeLocalStationIds) {
              const stationReg = policy.stationsById.get(stationId)
              if (!stationReg || stationReg.root !== policy.canonicalDir) continue
              await ensureSupervisorBinding({ ctx, pass, stationReg, profile: policy.profile, policy, workerId, now })
            }
          })
        }
      }
      const programs = policy.isHeadLocation === true
        ? await step("programs", () => advanceAndNotifyPrograms({ pass, policy, now, readManifest: deps.readManifest }))
        : null
      const admission = await step("admit", admitWaitingNodes)
      const dispatches = await step("dispatch", pumpStationDispatches)
      await step("external-merges", () => checkExternalMerges({ ctx, pass, product, state, now, kitchenHome, deps, worker: { releaseNode } }))
      if (deps.enableSupervisors === true) {
        await step("follow-through", () => followThroughTick({ ctx, pass, state, worker: { releaseNode, admitWaitingNodes, wakeStations }, now, deps, report }))
      }
      await step("knowledge", () => pumpKnowledgeTasks({ pass, now, workerId, memoryWriter: deps.memoryWriter ?? null }))
      const notifications = await step("notify", () => drainHeadNotifications({ ctx, pass, state, now }))
      const schedules = await step("schedule", tickSchedules)
      const jobs = await step("jobs", pumpJobs)
      if (Array.isArray(jobs) && jobs.some((j) => j?.outcome === "handed_off" || j?.outcome?.status === "dispatched" || j?.lockHeld)) {
        const extraAdmit = await step("admit", admitWaitingNodes)
        if (extraAdmit?.admitted?.length) {
          admission?.admitted?.push?.(...extraAdmit.admitted)
          const extraDispatch = await step("dispatch", pumpStationDispatches)
          if (extraDispatch?.length && Array.isArray(dispatches)) dispatches.push(...extraDispatch)
        }
      }
      await step("wake-stations", wakeStations)
      if (!stopped && deps.disableTimer !== true) {
        const at = now()
        const finalSnap = await pass.read().catch(() => null)
        const fallbackAt = stepFailed || !finalSnap ? at + ERROR_RETRY_MS : null
        scheduleNextDeadline(finalSnap, policy, at, fallbackAt)
      }
      return { recovery, releases, fixes, programs, admission, dispatches, notifications, schedules, jobs }
    })()

    try {
      return await inFlight
    } finally {
      inFlight = null
    }
  }

  /** Runs a round now. During a round it queues one more, because that round may already be past the new work. */
  function wake() {
    if (!inFlight) return tick()
    return (nextRound ??= inFlight.then(() => {
      nextRound = null
      return tick()
    }))
  }

  function startLoop() {
    const policy = getPolicy()
    if (stopped || !pass || !policy?.ok || deps.disableTimer === true) return
    wake.profile = policy.profile
    liveWorkers.set(policy.canonicalDir, wake)
    void tick().catch(() => {})
  }

  async function stop() {
    stopped = true
    for (const [root, live] of liveWorkers) if (live === wake) liveWorkers.delete(root)
    if (timer) {
      clearTimeoutFn(timer)
      timer = null
    }
    if (inFlight) {
      await inFlight.catch(() => {})
    }
  }

  return {
    tick,
    wake,
    admitWaitingNodes,
    recoverAndReconcile,
    releaseVerifiedTerminalHolds,
    pumpStationDispatches,
    tickSchedules,
    pumpJobs,
    releaseNode,
    handleSlackEvent,
    wakeStations,
    startLoop,
    stop,
  }
}
