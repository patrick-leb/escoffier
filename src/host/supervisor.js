import { attemptKey, backlogJob, bindingKey } from "../pass/validate.js"
import { decisionNode, dispatchTarget, inDecisionProfile } from "../pass/decisions.js"
import { DEFAULT_HQ_AUTOCOMPACT_TOKENS } from "./compaction.js"
import {
  HEAD_AGENT_ID,
  STATION_AGENT_ID,
  TERMINAL_OUTCOMES,
  clampString,
  hasOnlyAllowedKeys,
  isBuildSource,
  isPlainObject,
  isSafeId,
  sha256Hex,
  supervisorBindingKey,
} from "./constants.js"
import { LANDING_SPACE, landingKey } from "./landing.js"
import { SUPERVISOR_RECIPIENT, enqueueNotifyEvent, resolveOrderOrigin } from "./notifications.js"
import { safeRealpath } from "./policy.js"
import { readSessionActivity } from "./rail.js"
import { executeRecoverAction } from "./recover-tool.js"
import { ensureBoundRoot, revalidateBoundRoot } from "./sessions.js"
import { STALL_MS, UNCERTAIN_MS } from "./sous-chef.js"
import { verifyDelivery } from "./tools.js"
import { holdLanded, RECONCILE } from "./review.js"

export const SUPERVISOR_TOKEN_CAP = DEFAULT_HQ_AUTOCOMPACT_TOKENS
export const MAX_IDLE_NUDGES = 2
export const MAX_AUTO_RECOVERS = 3
export const FOLLOW_THROUGH_COOLDOWN_MS = 5 * 60_000
export const EXTERNAL_MERGE_BACKOFF_MS = Object.freeze([
  5 * 60_000,
  10 * 60_000,
  20 * 60_000,
  40 * 60_000,
  60 * 60_000,
])
export const FOLLOW_THROUGH_SPACE = "followthrough"
export const EXTERNAL_MERGE_SPACE = "extmerge"

const MIN_DEADLINE_FLOOR_MS = 1_000
const MAX_REASON_LEN = 500
const MAX_ESC_SUMMARY_LEN = 1_000
const MAX_ESCALATE_QUESTION_LEN = 400
const MAX_ESCALATE_OPTIONS = 4
const MAX_ESCALATE_OPTION_LABEL_LEN = 80
const MAX_ESCALATE_OPTION_DESC_LEN = 160
const ALLOWED_ESCALATE_KEYS = new Set(["orderId", "nodeId", "taskId", "stationId", "reason", "summary", "question", "options"])
const ALLOWED_ESCALATE_OPTION_KEYS = new Set(["id", "label", "description", "recommended"])

function normalizeEscalateOptions(rawOptions) {
  if (rawOptions === undefined || rawOptions === null) return { ok: true, options: [] }
  if (!Array.isArray(rawOptions) || rawOptions.length === 0 || rawOptions.length > MAX_ESCALATE_OPTIONS) {
    return { ok: false, code: "invalid", reason: "invalid_escalate_options" }
  }
  const seenIds = new Set()
  let recommendedCount = 0
  const parsed = []
  for (let i = 0; i < rawOptions.length; i++) {
    const item = rawOptions[i]
    if (!isPlainObject(item) || !hasOnlyAllowedKeys(item, ALLOWED_ESCALATE_OPTION_KEYS)) {
      return { ok: false, code: "invalid", reason: "invalid_escalate_options" }
    }
    if (typeof item.label !== "string") {
      return { ok: false, code: "invalid", reason: "invalid_escalate_options" }
    }
    const label = clampString(item.label, MAX_ESCALATE_OPTION_LABEL_LEN)
    if (!label) {
      return { ok: false, code: "invalid", reason: "invalid_escalate_options" }
    }
    let id = `opt-${i + 1}`
    if (item.id !== undefined) {
      if (!isSafeId(item.id)) return { ok: false, code: "invalid", reason: "invalid_escalate_options" }
      id = item.id
    }
    if (seenIds.has(id)) return { ok: false, code: "invalid", reason: "invalid_escalate_options" }
    seenIds.add(id)

    let description = null
    if (item.description !== undefined && item.description !== null) {
      if (typeof item.description !== "string") {
        return { ok: false, code: "invalid", reason: "invalid_escalate_options" }
      }
      const clampedDesc = clampString(item.description, MAX_ESCALATE_OPTION_DESC_LEN)
      if (clampedDesc) description = clampedDesc
    }

    let recommended = false
    if (item.recommended !== undefined) {
      if (typeof item.recommended !== "boolean") {
        return { ok: false, code: "invalid", reason: "invalid_escalate_options" }
      }
      recommended = item.recommended
      if (recommended) recommendedCount++
    }
    if (recommendedCount > 1) {
      return { ok: false, code: "invalid", reason: "multiple_recommended_options" }
    }

    parsed.push({
      id,
      label,
      ...(description !== null ? { description } : {}),
      ...(recommended ? { recommended: true } : {}),
    })
  }

  parsed.sort((a, b) => (b.recommended ? 1 : 0) - (a.recommended ? 1 : 0))
  return { ok: true, options: parsed }
}
const REBIND_REASONS = new Set([
  "bound_session_missing",
  "bound_session_not_found",
  "bound_session_switched_agent",
  "bound_session_wrong_location",
  "bound_session_is_child",
  "binding_agent_mismatch",
  "binding_root_mismatch",
  "bound_session_metadata_binding_mismatch",
  "bound_session_metadata_profile_mismatch",
])

const findRecord = (snap, space, key) => snap.records.find((r) => r.space === space && r.key === key) ?? null
const safeErrorText = (err) => clampString(String(err?.message ?? err ?? "unknown_error"), 200)
const isSessionNotFound = (err) => err?._tag === "SessionNotFoundError" || err?.status === 404 || err?.code === 404
const isPrRef = (ref) =>
  isPlainObject(ref) &&
  (ref.forge === "github" || ref.forge === "gitlab") &&
  typeof ref.repo === "string" &&
  ref.repo.length > 0 &&
  Number.isInteger(ref.number) &&
  ref.number >= 1 &&
  typeof ref.base === "string" &&
  typeof ref.head === "string"

function supervisorTokenCap(policy, existingData) {
  const configured = policy?.compaction?.autoCompactTokens
  if (Number.isInteger(configured) && configured > 0) return configured
  const saved = existingData?.tokenCap
  if (Number.isInteger(saved) && saved > 0) return saved
  return SUPERVISOR_TOKEN_CAP
}

function defaultTelemetry(existingData, policy, at) {
  const tokenCap = supervisorTokenCap(policy, existingData)
  const estimatedTokens = Number.isFinite(existingData?.estimatedTokens) ? Math.max(0, existingData.estimatedTokens) : 0
  return {
    kind: "supervisor",
    lastSeenAt: at,
    lastEventAt: Number.isFinite(existingData?.lastEventAt) ? existingData.lastEventAt : null,
    estimatedTokens,
    tokenCap,
    compactions: Number.isInteger(existingData?.compactions) ? existingData.compactions : 0,
    rebinds: Number.isInteger(existingData?.rebinds) ? existingData.rebinds : 0,
    lastCompactedAt: Number.isFinite(existingData?.lastCompactedAt) ? existingData.lastCompactedAt : null,
    lastError: existingData?.lastError ?? null,
  }
}

async function patchBinding(pass, record, patch, now, tag) {
  const ts = now()
  const res = await pass.apply({
    type: "put",
    id: `supervisor:${tag}:${record.key}:${record.version}:${ts}`,
    now: ts,
    space: "binding",
    key: record.key,
    version: record.version,
    data: { ...record.data, ...patch },
  })
  return res.ok ? res.value : null
}

/**
 * Ensures one persistent Chef de Partie supervisor binding under `binding` key
 * `supervisor:<stationId>`. Consumes zero WIP slots, leaves per-order
 * `station:orderId` sessions untouched, and rebinds only on confirmed missing
 * (`SessionNotFoundError` / 404) or allowlisted agent/root/child/metadata mismatch.
 */
export async function ensureSupervisorBinding({
  ctx,
  pass,
  stationReg,
  profile,
  policy = null,
  workerId = "supervisor",
  now,
}) {
  if (!pass || !stationReg?.id || !stationReg?.root || !profile) {
    return { ok: false, reason: "invalid_supervisor_args" }
  }
  const currentDir = safeRealpath(ctx?.location?.directory) ?? ctx?.location?.directory
  if (currentDir !== stationReg.root) {
    return { ok: false, reason: "wrong_location_for_binding", currentDir, expectedRoot: stationReg.root }
  }

  const key = supervisorBindingKey(stationReg.id)
  const snap = await pass.read()
  const existing = findRecord(snap, "binding", key)
  let priorTelemetry = defaultTelemetry(existing?.data, policy, now())
  let rebound = false
  let rebindReason = null

  if (existing?.data?.status === "ready") {
    let liveSession
    let missing = false
    try {
      liveSession = await ctx.session.get({ sessionID: existing.data.sessionID })
      if (!liveSession) missing = true
    } catch (err) {
      if (isSessionNotFound(err)) {
        missing = true
      } else {
        await patchBinding(pass, existing, { lastSeenAt: now(), lastError: safeErrorText(err) }, now, "error")
        return { ok: false, reason: "supervisor_session_unreadable", binding: existing.data }
      }
    }

    if (!missing) {
      const check = await revalidateBoundRoot({
        ctx,
        binding: existing.data,
        expectedRoot: stationReg.root,
        expectedAgent: STATION_AGENT_ID,
      })
      if (check.ok) {
        const shouldTouch = existing.data.lastError != null || !Number.isFinite(existing.data.lastSeenAt)
        const updated = shouldTouch
          ? (await patchBinding(
              pass,
              existing,
              { ...priorTelemetry, status: "ready", lastSeenAt: now(), lastError: null },
              now,
              "seen",
            ))?.data ?? existing.data
          : existing.data
        return { ok: true, sessionID: existing.data.sessionID, binding: updated, created: false, rebound: false }
      }
      if (!REBIND_REASONS.has(check.reason)) {
        await patchBinding(pass, existing, { lastSeenAt: now(), lastError: check.reason }, now, "error")
        return { ok: false, reason: check.reason, binding: existing.data }
      }
      rebindReason = check.reason
    } else {
      rebindReason = "bound_session_missing"
    }

    // Confirmed missing or allowlisted mismatch: unbind via CAS so ensureBoundRoot creates a fresh root.
    const unbound = await patchBinding(
      pass,
      existing,
      { status: "unbound", sessionID: null, lastError: rebindReason, lastSeenAt: now() },
      now,
      "unbind",
    )
    if (!unbound) {
      const latest = findRecord(await pass.read(), "binding", key)
      if (latest?.data?.status === "ready") {
        const check = await revalidateBoundRoot({
          ctx,
          binding: latest.data,
          expectedRoot: stationReg.root,
          expectedAgent: STATION_AGENT_ID,
        })
        if (check.ok) {
          return { ok: true, sessionID: latest.data.sessionID, binding: latest.data, created: false, rebound: false }
        }
      }
      return { ok: false, reason: "supervisor_rebind_conflict" }
    }
    rebound = true
    priorTelemetry = { ...priorTelemetry, estimatedTokens: 0, rebinds: priorTelemetry.rebinds + 1 }
  }

  const bound = await ensureBoundRoot({
    ctx,
    pass,
    now,
    bindingKey: key,
    title: `escoffier:supervisor:${stationReg.id}`,
    expectedRoot: stationReg.root,
    expectedAgent: STATION_AGENT_ID,
    profile,
    workerId,
  })
  if (!bound.ok) return { ok: false, ...bound }

  let finalBinding = bound.binding
  if (bound.created) {
    const fresh = findRecord(await pass.read(), "binding", key)
    if (fresh?.data?.sessionID === bound.sessionID) {
      const patched = await patchBinding(
        pass,
        fresh,
        {
          ...priorTelemetry,
          stationId: stationReg.id,
          status: "ready",
          lastSeenAt: now(),
          lastError: null,
        },
        now,
        "telemetry",
      )
      if (patched) finalBinding = patched.data
    }
  }

  return {
    ok: true,
    sessionID: bound.sessionID,
    binding: finalBinding,
    created: bound.created,
    rebound,
    ...(rebound ? { rebindReason } : {}),
  }
}

/**
 * Updates compact telemetry on a station's `supervisor:<stationId>` binding record.
 * Triggers `ctx.session.compact` (when available) once `estimatedTokens >= tokenCap`.
 */
export async function recordSupervisorTelemetry({
  ctx = null,
  pass,
  stationId,
  now,
  lastEventAt = null,
  estimatedTokens = null,
  tokenCap = null,
  compacted = false,
  lastError = undefined,
}) {
  if (!pass || !stationId) return { ok: false, reason: "invalid_telemetry_args" }
  const key = supervisorBindingKey(stationId)
  const record = findRecord(await pass.read(), "binding", key)
  if (!record?.data) return { ok: false, reason: "supervisor_binding_missing" }

  const ts = now()
  const cap = Number.isInteger(tokenCap) && tokenCap > 0 ? tokenCap : supervisorTokenCap(null, record.data)
  let nextTokens = Number.isFinite(estimatedTokens)
    ? Math.max(0, Math.floor(estimatedTokens))
    : (Number.isFinite(record.data.estimatedTokens) ? record.data.estimatedTokens : 0)
  let nextCompactions = Number.isInteger(record.data.compactions) ? record.data.compactions : 0
  let lastCompactedAt = Number.isFinite(record.data.lastCompactedAt) ? record.data.lastCompactedAt : null
  let didCompact = false

  if (compacted) {
    nextCompactions += 1
    nextTokens = Number.isFinite(estimatedTokens) ? Math.max(0, Math.floor(estimatedTokens)) : 0
    lastCompactedAt = ts
    didCompact = true
  } else if (nextTokens >= cap && record.data.sessionID && typeof ctx?.session?.compact === "function") {
    try {
      await ctx.session.compact({ sessionID: record.data.sessionID })
      nextCompactions += 1
      nextTokens = 0
      lastCompactedAt = ts
      didCompact = true
    } catch (err) {
      lastError = safeErrorText(err)
    }
  }

  const patch = {
    kind: "supervisor",
    stationId,
    lastSeenAt: ts,
    lastEventAt: Number.isFinite(lastEventAt) ? lastEventAt : (record.data.lastEventAt ?? null),
    estimatedTokens: nextTokens,
    tokenCap: cap,
    compactions: nextCompactions,
    lastCompactedAt,
    ...(lastError !== undefined ? { lastError } : {}),
  }
  const updated = await patchBinding(pass, record, patch, now, "tel")
  if (!updated) return { ok: false, reason: "telemetry_update_conflict" }
  return { ok: true, binding: updated.data, compacted: didCompact, needsCompaction: nextTokens >= cap }
}

/**
 * Escalates a decision to the Executive Chef by creating a pending `human_decision`
 * record in Pass `decision` space. Never sets `humanApproved: true`.
 */
export async function escalateDecision({
  pass,
  state,
  now,
  orderId = null,
  nodeId = null,
  taskId = null,
  stationId = null,
  reason,
  summary = null,
  question = null,
  options = null,
  actor = "supervisor",
  snapshot = null,
}) {
  if (!pass || !state?.policy?.ok) return { ok: false, code: "denied", reason: "policy_disabled" }
  const safeReason = clampString(reason, MAX_REASON_LEN)
  if (!safeReason) return { ok: false, code: "invalid", reason: "invalid_escalate_reason" }
  const normOpts = normalizeEscalateOptions(options)
  if (!normOpts.ok) return normOpts
  const safeSummary = clampString(summary ?? safeReason, MAX_ESC_SUMMARY_LEN)
  const safeQuestion = clampString(question ?? "", MAX_ESCALATE_QUESTION_LEN) || safeSummary || safeReason

  const snap = snapshot ?? await pass.read()
  const target = dispatchTarget(taskId)
  if (target) {
    orderId ??= target.orderId
    nodeId ??= target.nodeId
    if (target.orderId !== orderId || target.nodeId !== nodeId)
      return { ok: false, code: "stale", reason: "decision_attempt_changed" }
  }
  const node = decisionNode(snap.orders, { orderId, nodeId })
  if (node) {
    taskId ??= `dispatch:${attemptKey(orderId, node)}`
    if (taskId !== `dispatch:${attemptKey(orderId, node)}` || (stationId && stationId !== node.station)) {
      return { ok: false, code: "stale", reason: "decision_attempt_changed" }
    }
    if (node.state === "done" && !(node.held && safeReason === "external_merge_unverified")) {
      return { ok: false, code: "stale", reason: "decision_node_completed" }
    }
  }
  const fingerprint = JSON.stringify([stationId, orderId, nodeId, taskId, safeReason, safeSummary, safeQuestion, normOpts.options])
  const base = `esc-${sha256Hex(fingerprint).slice(0, 16)}`
  let id = base
  for (let generation = 1; ; generation++) {
    const previous = findRecord(snap, "decision", id)
    if (!previous) break
    if (previous.data?.kind !== "human_decision" || !inDecisionProfile(previous.data, state.policy.profile))
      return { ok: false, code: "conflict", reason: "escalate_store_failed" }
    if (previous.data.status === "pending") return { ok: true, existing: true, decisionId: id, record: previous }
    id = `${base}-${generation}`
  }
  const resolvedOrigin = orderId ? resolveOrderOrigin(snap, orderId, state.policy.profile) : null
  const ts = now()

  const data = {
    kind: "human_decision",
    notifyOrigin: true,
    status: "pending",
    proposal: {
      proposalId: id,
      profile: state.policy.profile,
      actor,
      action: "human_decision",
      targets: stationId ? [stationId] : [],
      payload: {
        orderId: orderId ?? null,
        nodeId: nodeId ?? null,
        taskId: taskId ?? null,
        stationId: stationId ?? null,
        reason: safeReason,
      },
      policyRev: state.policy.policyRev ?? null,
      createdAt: ts,
    },
    orderId: orderId ?? null,
    nodeId: nodeId ?? null,
    taskId: taskId ?? null,
    stationId: stationId ?? null,
    question: safeQuestion,
    ...(normOpts.options.length > 0 ? { options: normOpts.options } : {}),
    reason: safeReason,
    summary: safeSummary,
    origin: resolvedOrigin
      ? {
          sessionID: resolvedOrigin.sessionID,
          orderId: orderId ?? resolvedOrigin.orderId ?? null,
          root: resolvedOrigin.root ?? null,
          profile: resolvedOrigin.profile ?? state.policy.profile,
        }
      : null,
    createdAt: ts,
    consumedAt: null,
    settledAt: null,
    answer: null,
  }

  const res = await pass.apply({
    type: "put",
    id: `decision:escalate:${id}`,
    now: ts,
    rev: snap.rev,
    space: "decision",
    key: id,
    version: 0,
    data,
  })
  if (res.ok) return { ok: true, existing: false, decisionId: id, record: res.value }
  if (res.code === "conflict" || res.code === "stale") {
    const record = findRecord(await pass.read(), "decision", id)
    if (record?.data?.kind === "human_decision" && record.data.status === "pending" &&
        inDecisionProfile(record.data, state.policy.profile)) {
      return { ok: true, existing: true, decisionId: id, record }
    }
    return { ok: false, code: res.code, reason: "decision_changed" }
  }
  return { ok: false, code: res.code, reason: "escalate_store_failed" }
}

/**
 * Verifies that a station caller owns the session bound to `supervisor:<stationId>`
 * or `<stationId>:<orderId>` for the requested station/order.
 */
function verifyEscalateStationCaller(snap, policy, context, input) {
  if (!context?.sessionID) return { ok: false, code: "denied", reason: "missing_session_id" }
  const matches = []
  for (const rec of snap.records) {
    if (rec.space !== "binding") continue
    const d = rec.data
    if (d?.status !== "ready" || d.profile !== policy.profile || d.agent !== STATION_AGENT_ID) continue
    if (d.sessionID !== context.sessionID) continue
    const parts = rec.key.split(":")
    if (parts.length === 2) {
      if (parts[0] === "supervisor") {
        matches.push({ kind: "supervisor", stationId: parts[1], orderId: null, nodeId: null })
      } else {
        matches.push({ kind: "order", stationId: parts[0], orderId: parts[1], nodeId: null })
      }
    } else if (parts.length === 3) {
      matches.push({ kind: "order", stationId: parts[0], orderId: parts[1], nodeId: parts[2] })
    }
  }
  if (matches.length === 0) return { ok: false, code: "denied", reason: "unbound_station_caller" }

  const requestedStation = input.stationId ?? null
  const requestedOrder = input.orderId ?? null
  const requestedNode = input.nodeId ?? null
  const match = matches.find(
    (m) =>
      (!requestedStation || m.stationId === requestedStation) &&
      (m.kind === "supervisor" || !requestedOrder || m.orderId === requestedOrder) &&
      (m.kind === "supervisor" || !requestedNode || !m.nodeId || m.nodeId === requestedNode),
  )
  if (!match) return { ok: false, code: "denied", reason: "station_binding_mismatch" }
  return {
    ok: true,
    stationId: requestedStation ?? match.stationId,
    orderId: requestedOrder ?? match.orderId,
    nodeId: requestedNode ?? match.nodeId ?? null,
  }
}

/**
 * Tool descriptor (`pass_escalate`) for Step 3 registration in `src/host/tools.js`.
 * Lets a bound station supervisor/cook or Head Chef escalate a pending `human_decision`.
 * Never approves sensitive actions automatically.
 */
export function createEscalateTool({ pass, state, now }) {
  return {
    name: "pass_escalate",
    description:
      "Escalate a blocked or ambiguous station decision to the Executive Chef as a pending human_decision record. Provide a crisp plain-English question (1-2 sentences, no worktree paths/SHAs) and 3 structured options (recommended first, then 2 alternatives). Never approves sensitive actions automatically.",
    input: {
      type: "object",
      properties: {
        orderId: { type: "string" },
        nodeId: { type: "string" },
        taskId: { type: "string" },
        stationId: { type: "string" },
        reason: { type: "string" },
        summary: { type: "string" },
        question: { type: "string" },
        options: {
          type: "array",
          maxItems: MAX_ESCALATE_OPTIONS,
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              label: { type: "string" },
              description: { type: "string" },
              recommended: { type: "boolean" },
            },
            required: ["label"],
            additionalProperties: false,
          },
        },
      },
      required: ["reason"],
      additionalProperties: false,
    },
    options: { permission: "pass_escalate", codemode: false },
    execute: async (input, context) => {
      const content = (payload) => ({ content: JSON.stringify(payload) })
      if (!state?.policy?.ok) return content({ ok: false, code: "denied", reason: "policy_disabled" })
      if (context?.agent !== STATION_AGENT_ID && context?.agent !== HEAD_AGENT_ID) {
        return content({ ok: false, code: "denied", reason: "caller_not_authorized_to_escalate" })
      }
      if (!isPlainObject(input) || !hasOnlyAllowedKeys(input, ALLOWED_ESCALATE_KEYS)) {
        return content({ ok: false, code: "invalid", reason: "invalid_escalate_args" })
      }
      if (input.orderId !== undefined && !isSafeId(input.orderId)) {
        return content({ ok: false, code: "invalid", reason: "invalid_order_id" })
      }
      if (input.nodeId !== undefined && !isSafeId(input.nodeId)) {
        return content({ ok: false, code: "invalid", reason: "invalid_node_id" })
      }
      if (input.stationId !== undefined && !isSafeId(input.stationId)) {
        return content({ ok: false, code: "invalid", reason: "invalid_station_id" })
      }

      let stationId = input.stationId ?? null
      let orderId = input.orderId ?? null
      let nodeId = input.nodeId ?? null
      let snapshot = null
      if (context.agent === HEAD_AGENT_ID) {
        if (!state.policy.isHeadLocation) return content({ ok: false, code: "denied", reason: "head_location_required" })
      } else {
        snapshot = await pass.read()
        const verified = verifyEscalateStationCaller(snapshot, state.policy, context, input)
        if (!verified.ok) return content(verified)
        stationId = verified.stationId
        orderId = verified.orderId
        nodeId = verified.nodeId ?? nodeId
      }

      return content(
        await escalateDecision({
          pass,
          state,
          now,
          snapshot,
          orderId,
          nodeId,
          taskId: typeof input.taskId === "string" ? input.taskId : null,
          stationId,
          reason: input.reason,
          summary: input.summary ?? null,
          question: input.question ?? null,
          options: input.options ?? null,
          actor: context.agent,
        }),
      )
    },
  }
}

const EXTERNAL_BLOCKER_REASONS = new Set(["external_blocker", "external_outage", "auth_failure"])
const EXTERNAL_BLOCKER_PATTERNS = [
  /\bno route to host\b/i,
  /\bEHOSTUNREACH\b/,
  /\bENETUNREACH\b/,
  /\bremote hosts?\s+(?:(?:is|are|was|were|remained?)\s+)?unreachable\b/i,
  /\b(?:ssh|lan)\s+outage\b/i,
  /\bexternal\s+(?:blocker|outage|(?:ssh|lan|infra(?:structure)?)\s+(?:blocker|outage))\b/i,
  /\bupstream\s+(?:[\w.]+[\s/-]+){0,3}(?:provider|api|service)\s+(?:outage|bug|error|http\s*4(?!08\b|29\b)\d\d|unavailable)\b/i,
  /\bprovider\.invalid-request\b/i,
  /\bnot in (?:this project|escoffier)(?:'s)?\s+code\b/i,
]

/** Returns true when a failed task represents an external/non-project blocker that auto-retry cannot fix. */
export function isExternalBlockerFailure({ task, delivery = null } = {}) {
  if (task?.state !== "failed") return false
  const reason = typeof task?.result?.reason === "string" ? task.result.reason.trim() : ""
  if (EXTERNAL_BLOCKER_REASONS.has(reason)) return true
  const text = [task?.result?.summary, delivery?.data?.summary]
    .filter((s) => typeof s === "string" && s.trim().length > 0)
    .join("\n")
  if (!text) return false
  return EXTERNAL_BLOCKER_PATTERNS.some((re) => re.test(text))
}

/**
 * Pure cheapest-first decision helper for autonomous follow-through:
 *   1. Idle cook nudge (max 2, only for `sent` tasks)
 *   2. Notify station supervisor (`recipient: "supervisor"`)
 *   3. Non-auto mode or strict/omitted consent -> escalate-only (`human_decision`)
 *   4. Deliberate external/non-project blocker -> escalate (`external_blocker`)
 *   5. Autonomous `pass_recover` `retry` (max 3 attempts)
 *   6. Escalate to Executive Chef (`human_decision`)
 */
export function evaluateFollowThrough({ task, followRecord, strictConsent = true, delivery = null }) {
  const data = followRecord?.data ?? {}
  if (data.escalated === true) return { step: "done", reason: "already_escalated" }

  const nudges = Number.isInteger(data.nudges) ? data.nudges : 0
  const recovers = Number.isInteger(data.recovers) ? data.recovers : 0
  const supervisorNotified = data.supervisorNotified === true

  if (task?.state === "sent" && nudges < MAX_IDLE_NUDGES) {
    return { step: "nudge", nextNudges: nudges + 1 }
  }
  if (!supervisorNotified) {
    return { step: "notify_supervisor" }
  }
  if (strictConsent) {
    return { step: "escalate", reason: "strict_consent_requires_human" }
  }
  if (isExternalBlockerFailure({ task, delivery })) {
    return { step: "escalate", reason: "external_blocker" }
  }
  if (recovers < MAX_AUTO_RECOVERS) {
    return { step: "recover", action: "retry", nextRecovers: recovers + 1 }
  }
  return { step: "escalate", reason: "max_auto_recovers_exceeded" }
}

/** Earliest future follow-through cooldown deadline for `worker.js`'s `nextDeadline`. */
export function nextFollowThroughDeadline(snap, at) {
  if (!snap || !Array.isArray(snap.records)) return null
  let earliest = Infinity
  for (const rec of snap.records) {
    if (rec.space !== FOLLOW_THROUGH_SPACE) continue
    if (rec.data?.escalated === true) continue
    const nextAt = rec.data?.nextActionAt
    if (!Number.isFinite(nextAt)) continue
    const candidate = Math.max(nextAt, at + MIN_DEADLINE_FLOOR_MS)
    if (candidate < earliest) earliest = candidate
  }
  return Number.isFinite(earliest) ? earliest : null
}

async function saveFollowRecord(pass, existing, key, data, now) {
  const ts = now()
  const version = existing?.version ?? 0
  const res = await pass.apply({
    type: "put",
    id: `follow:${key}:v${version}:${ts}`,
    now: ts,
    space: FOLLOW_THROUGH_SPACE,
    key,
    version,
    data: { ...data, updatedAt: ts },
  })
  return res.ok ? res.value : null
}

async function sendCookNudge({ ctx, task, sessionID, nudgeNumber }) {
  const text = [
    `[ESCOFFIER NUDGE ${nudgeNumber}/${MAX_IDLE_NUDGES}]`,
    `taskId: ${task.id}`,
    `No recent progress was detected on this task. Post an updated pass_progress plan or report status via pass_report.`,
  ].join("\n")
  const metadata = {
    escoffierNudgeId: `nudge:${task.id}:${nudgeNumber}`,
    escoffierDispatchId: task.id,
    orderId: task.payload?.orderId ?? null,
    nodeId: task.payload?.nodeId ?? null,
  }
  if (typeof ctx?.session?.synthetic === "function") {
    const id = `msg_escoffier_nudge_${sha256Hex(`${task.id}:${nudgeNumber}`).slice(0, 28)}`
    await ctx.session.synthetic({
      sessionID,
      id,
      text,
      description: `Escoffier idle nudge ${nudgeNumber}/${MAX_IDLE_NUDGES}: ${task.id}`.slice(0, 120),
      metadata,
      delivery: "queue",
      resume: true,
    })
    return true
  }
  if (typeof ctx?.session?.prompt === "function") {
    await ctx.session.prompt({ sessionID, text, delivery: "queue", metadata })
    return true
  }
  return false
}

function dismissalCovers(record, node) {
  if (!record) return false
  // Keep order-only or unreadable dismissals quiet.
  const ids = record.data?.taskIds
  if (!Array.isArray(ids) || !ids.length) return true
  return ids.some(id => {
    // Older snapshots can spell an attempt as dispatch:order:node:1.
    const legacy = typeof id === "string" && /^(dispatch:[\w-]+:[\w-]+):([1-9]\d*)$/.exec(id)
    const target = dispatchTarget(legacy ? legacy[1] : id)
    if (target?.orderId !== record.key) return true
    const attempt = legacy ? Number(legacy[2]) : target.attempt
    return target.nodeId === node.id && attempt >= (node.attempt ?? 1)
  })
}

/**
 * Executes one cheapest-first autonomous follow-through step per stuck local station node.
 * Fails closed to escalate-only when `deps` is omitted, `deps.verifyConsent` is installed,
 * or `state.policy.mode !== "auto"`.
 */
export async function followThroughTick({
  ctx,
  pass,
  state,
  worker,
  now,
  deps,
  stallMs = STALL_MS,
  uncertainMs = UNCERTAIN_MS,
  cooldownMs = FOLLOW_THROUGH_COOLDOWN_MS,
  readActivity = null,
  report = null,
}) {
  const stats = { nudged: 0, notified: 0, recovered: 0, recoverRefused: 0, escalated: 0, skipped: 0, actions: [] }
  if (!pass || !state?.policy?.ok) return stats

  const at = now()
  const snap = await pass.read()
  const ordersById = new Map(snap.orders.map((o) => [o.id, o]))
  const localStations = state.policy.activeLocalStationIds
  // Fail closed when deps is omitted, policy isn't auto, or a custom consent verifier is installed.
  const strictConsent =
    !deps ||
    typeof deps.verifyConsent === "function" ||
    state.policy.mode !== "auto"

  for (const task of snap.tasks) {
    if (task.kind !== "station") continue
    if (!localStations?.has(task.target)) continue
    const orderId = task.payload?.orderId
    const nodeId = task.payload?.nodeId
    if (!orderId || !nodeId) continue
    const order = ordersById.get(orderId)
    const node = order?.nodes.find((n) => n.id === nodeId)
    if (!order || !node) continue
    if (task.state === "superseded" || node.state === "done") continue
    if (findRecord(snap, "delivery", task.id)?.data?.outcome === RECONCILE) continue
    if (task.state === "failed" && task.result?.reason === "cancelled") continue
    // Backlog failures are suppressed, not retried. The terminal sweep assigns
    // unsaved work to the station independently of the recovery ladder.
    if (task.state === "failed") {
      const save = findRecord(snap, "notify", `supervisor:save:${attemptKey(orderId, node)}`)?.data
      if (backlogJob(order) || (node.held && save?.taskId === task.id && save.status === "delivered")) continue
    }
    if (!["sent", "uncertain", "failed"].includes(task.state)) continue

    // Only act on the current attempt's task.
    if (task.id !== `dispatch:${attemptKey(orderId, node)}`) continue
    if (dismissalCovers(findRecord(snap, "dismissed", orderId), node)) continue

    if (task.state === "sent") {
      const sessionID = task.result?.sessionID
      if (!sessionID) continue
      const activity = typeof readActivity === "function"
        ? await readActivity({ ctx, sessionID, task })
        : await readSessionActivity({ ctx, sessionID, since: 0, processStartedAt: 0, timeoutMs: 2_000 })
      if (!activity || at - activity.lastAt < stallMs) continue
    } else if (task.state === "uncertain") {
      const quietSince = findRecord(snap, "delivery", task.id)?.data?.reportedAt ?? order.updatedAt
      if (!Number.isFinite(quietSince) || at - quietSince < uncertainMs) continue
    }

    const followKey = `${orderId}:${nodeId}`
    let existing = findRecord(snap, FOLLOW_THROUGH_SPACE, followKey)
    // A newer taskId after escalation can only come from a human retry: reset ladder state.
    if (existing?.data?.escalated === true && existing.data.lastTaskId && existing.data.lastTaskId !== task.id) {
      const reset = await saveFollowRecord(
        pass,
        existing,
        followKey,
        {
          orderId,
          nodeId,
          stationId: task.target,
          lastTaskId: task.id,
          nudges: 0,
          supervisorNotified: false,
          recovers: 0,
          escalated: false,
          decisionId: null,
          nextActionAt: null,
        },
        now,
      )
      if (!reset) continue
      existing = reset
    }

    if (Number.isFinite(existing?.data?.nextActionAt) && existing.data.nextActionAt > at) {
      stats.skipped++
      continue
    }

    const baseData = existing?.data ?? {
      orderId,
      nodeId,
      stationId: task.target,
      nudges: 0,
      supervisorNotified: false,
      recovers: 0,
      escalated: false,
      decisionId: null,
      nextActionAt: null,
    }

    const delivery = task.state === "failed" ? findRecord(snap, "delivery", task.id) : null
    const plan = evaluateFollowThrough({ task, followRecord: existing, strictConsent, delivery })
    if (plan.step === "done") {
      stats.skipped++
      continue
    }

    const nextActionAt = cooldownMs > 0 ? at + cooldownMs : null

    if (plan.step === "nudge") {
      // Reserve nudge count before sending so crashes cannot exceed MAX_IDLE_NUDGES.
      const reserved = await saveFollowRecord(
        pass,
        existing,
        followKey,
        { ...baseData, lastTaskId: task.id, nudges: plan.nextNudges, lastNudgeAt: at, nextActionAt },
        now,
      )
      if (!reserved) continue
      let nudged = false
      try {
        nudged = await sendCookNudge({ ctx, task, sessionID: task.result.sessionID, nudgeNumber: plan.nextNudges })
      } catch (err) {
        if (typeof report === "function") await report("follow-through", err)
        nudged = false
      }
      if (!nudged) {
        await saveFollowRecord(
          pass,
          reserved,
          followKey,
          { ...reserved.data, nudges: MAX_IDLE_NUDGES, nudgeSkippedReason: "nudge_send_failed" },
          now,
        )
        stats.skipped++
      } else {
        stats.nudged++
        stats.actions.push({ orderId, nodeId, step: "nudge", count: plan.nextNudges })
      }
      continue
    }

    if (plan.step === "notify_supervisor") {
      const enq = await enqueueNotifyEvent({
        pass,
        now,
        eventKey: `supervisor:follow:${orderId}:${nodeId}:${task.id}`,
        orderId,
        nodeId,
        taskId: task.id,
        stationId: task.target,
        kind: task.state === "failed" ? "node_failed" : task.state === "uncertain" ? "dispatch_uncertain" : "cook_stalled",
        reason: task.state,
        recipient: SUPERVISOR_RECIPIENT,
      })
      if (!enq.ok) {
        stats.skipped++
        continue
      }
      await saveFollowRecord(
        pass,
        existing,
        followKey,
        { ...baseData, lastTaskId: task.id, supervisorNotified: true, supervisorNotifiedAt: at, nextActionAt },
        now,
      )
      stats.notified++
      stats.actions.push({ orderId, nodeId, step: "notify_supervisor" })
      continue
    }

    if (plan.step === "recover") {
      // Increment recover count before side effects so crashes never exceed MAX_AUTO_RECOVERS.
      const reserved = await saveFollowRecord(
        pass,
        existing,
        followKey,
        { ...baseData, lastTaskId: task.id, recovers: plan.nextRecovers, lastRecoverAt: at, nextActionAt },
        now,
      )
      if (!reserved) continue
      let recRes
      try {
        recRes = await executeRecoverAction({
          ctx,
          pass,
          state,
          worker,
          now,
          orderId,
          nodeId,
          action: plan.action,
          reason: `autonomous_follow_through_${plan.nextRecovers}`,
          proposalId: `auto-rec-${orderId}-${nodeId}-${plan.nextRecovers}-${at}`,
          approvedTaskId: task.id,
        })
      } catch (err) {
        if (typeof report === "function") await report("follow-through", err)
        recRes = { ok: false, reason: safeErrorText(err) }
      }
      await saveFollowRecord(
        pass,
        reserved,
        followKey,
        {
          ...reserved.data,
          lastRecoverOk: Boolean(recRes?.ok),
          lastRecoverReason: recRes?.reason ?? null,
        },
        now,
      )
      if (recRes?.ok) {
        stats.recovered++
      } else {
        stats.recoverRefused++
      }
      stats.actions.push({
        orderId,
        nodeId,
        step: "recover",
        action: plan.action,
        ok: Boolean(recRes?.ok),
        reason: recRes?.reason ?? null,
        count: plan.nextRecovers,
      })
      continue
    }

    if (plan.step === "escalate") {
      const esc = await escalateDecision({
        pass,
        state,
        now,
        orderId,
        nodeId,
        taskId: task.id,
        stationId: task.target,
        reason: plan.reason,
        summary: `Node ${orderId}:${nodeId} on ${task.target} requires Executive Chef decision (${plan.reason}).`,
      })
      await saveFollowRecord(
        pass,
        existing,
        followKey,
        {
          ...baseData,
          lastTaskId: task.id,
          escalated: Boolean(esc?.ok),
          escalatedAt: at,
          decisionId: esc?.decisionId ?? null,
          nextActionAt: null,
        },
        now,
      )
      if (esc?.ok) {
        stats.escalated++
        stats.actions.push({ orderId, nodeId, step: "escalate", reason: plan.reason, decisionId: esc.decisionId })
      }
    }
  }

  return stats
}

/** Exponential backoff for held open PR external-merge checks: 5m -> 10m -> 20m -> 40m -> 60m. */
export function externalMergeDelayMs(attempts) {
  const idx = Math.min(Math.max(0, (attempts ?? 1) - 1), EXTERNAL_MERGE_BACKOFF_MS.length - 1)
  return EXTERNAL_MERGE_BACKOFF_MS[idx]
}

/** Earliest future (or floored overdue) external-merge check deadline for `worker.js`'s `nextDeadline`. */
export function nextExternalMergeDeadline(snap, at) {
  if (!snap || !Array.isArray(snap.records)) return null
  let earliest = Infinity
  for (const rec of snap.records) {
    if (rec.space !== EXTERNAL_MERGE_SPACE) continue
    if (rec.data?.status !== "waiting") continue
    const nextAt = rec.data.nextCheckAt
    if (!Number.isFinite(nextAt)) continue
    const candidate = Math.max(nextAt, at + MIN_DEADLINE_FLOOR_MS)
    if (candidate < earliest) earliest = candidate
  }
  return Number.isFinite(earliest) ? earliest : null
}

/**
 * Checks held open PR nodes on local stations using `verifyDelivery()` with exponential
 * backoff from 5 min -> 60 min while the PR remains open.
 * Keyed by `taskId` so retried attempts with a new PR get fresh state.
 * Never releases a node unless `verification.ok` is strictly true.
 */
export async function checkExternalMerges({
  ctx,
  pass,
  product,
  state,
  now,
  kitchenHome,
  deps = {},
  worker = null,
}) {
  const stats = { checked: 0, merged: 0, closed: 0, unverified: 0, stillOpen: 0, results: [] }
  if (!pass || !product || !state?.policy?.ok) return stats

  const at = now()
  const snap = await pass.read()
  const localStations = state.policy.activeLocalStationIds

  for (const order of snap.orders) {
    for (const node of order.nodes) {
      if (!localStations?.has(node.station)) continue
      if (!node.held || (node.state !== "done" && node.state !== "reserved")) continue
      const taskId = `dispatch:${attemptKey(order.id, node)}`
      const receipt = findRecord(snap, "delivery", taskId)
      const delivery = receipt?.data
      if (node.state === "reserved" && TERMINAL_OUTCOMES.has(delivery?.outcome)) continue
      const task = snap.tasks.find((t) => t.id === taskId)
      const ref = isPrRef(delivery?.ref) ? delivery.ref : isPrRef(task?.result?.ref) ? task.result.ref : null
      if (!ref) continue

      const existing = findRecord(snap, EXTERNAL_MERGE_SPACE, taskId)
      if (["merged", "closed", "escalated"].includes(existing?.data?.status)) continue
      if (Number.isFinite(existing?.data?.nextCheckAt) && existing.data.nextCheckAt > at) continue

      const stationReg = state.policy.stationsById?.get(node.station)
      const manifest = state.policy.manifestsById?.get(node.station)
      if (!stationReg || !manifest) continue

      const landingRecord = findRecord(snap, LANDING_SPACE, landingKey(order.id, node.id))
      const verification = await verifyDelivery({
        product,
        ref,
        manifest,
        stationReg,
        stationId: node.station,
        source: node.source,
        ctx, order, node, task, now,
        landingRecord,
        records: snap.records,
        profile: state.policy.profile,
        kitchenHome,
        deps,
        build: isBuildSource(node.source),
      })

      stats.checked++
      const ts = now()
      const version = existing?.version ?? 0
      const observedState = verification.evidence?.observedState ?? null
      const attempts = (existing?.data?.attempts ?? 0) + 1

      // Even a verified external merge must not be retried while waiting for the final report.
      if (node.state === "reserved" && verification.evidence?.landed && delivery?.outcome !== RECONCILE) {
        const held = await holdLanded({ pass, now, task, delivery: receipt, ref, evidence: verification.evidence })
        if (!held.ok) continue
      }

      if (observedState === "merged" && verification.ok) {
        // Notify and release BEFORE marking merged so crashes retry instead of losing side effects.
        const notified = existing?.data?.mergedNotified === true || (await enqueueNotifyEvent({
          pass,
          now,
          eventKey: `extmerge:${taskId}:merged`,
          orderId: order.id,
          nodeId: node.id,
          taskId,
          stationId: node.station,
          kind: "external_merge_detected",
          reason: "merged",
          ref,
          recipient: SUPERVISOR_RECIPIENT,
        })).ok

        let releaseOk = node.state !== "done" || typeof worker?.releaseNode !== "function"
        let releaseReason = null
        if (!releaseOk) {
          try {
            const rel = await worker.releaseNode({ orderId: order.id, nodeId: node.id })
            releaseOk = Boolean(rel?.ok)
            releaseReason = rel?.reason ?? null
          } catch (err) {
            releaseReason = safeErrorText(err)
          }
        }

        if (notified && releaseOk) {
          await pass.apply({
            type: "put",
            id: `extmerge:${taskId}:merged:${version}:${ts}`,
            now: ts,
            space: EXTERNAL_MERGE_SPACE,
            key: taskId,
            version,
            data: {
              orderId: order.id,
              nodeId: node.id,
              stationId: node.station,
              taskId,
              status: "merged",
              mergedNotified: true,
              attempts,
              mergedAt: ts,
              mergeSha: verification.evidence?.mergeSha ?? null,
              nextCheckAt: null,
              ref,
            },
          })
          stats.merged++
          stats.results.push({ orderId: order.id, nodeId: node.id, taskId, observedState: "merged" })
        } else {
          const delay = externalMergeDelayMs(attempts)
          await pass.apply({
            type: "put",
            id: `extmerge:${taskId}:wait:${version}:${ts}`,
            now: ts,
            space: EXTERNAL_MERGE_SPACE,
            key: taskId,
            version,
            data: {
              orderId: order.id,
              nodeId: node.id,
              stationId: node.station,
              taskId,
              status: "waiting",
              mergedNotified: notified,
              attempts,
              lastCheckedAt: ts,
              lastObservedState: "merged",
              lastReason: releaseReason ?? "merge_notify_or_release_pending",
              nextCheckAt: ts + delay,
              ref,
            },
          })
          stats.stillOpen++
          stats.results.push({ orderId: order.id, nodeId: node.id, taskId, observedState: "merged", releaseReason, nextCheckAt: ts + delay })
        }
      } else if (observedState === "merged" && !verification.ok) {
        // Never release an unverified merge; escalate to the Executive Chef.
        const escalation = await escalateDecision({
          pass,
          state,
          now,
          orderId: order.id,
          nodeId: node.id,
          taskId,
          stationId: node.station,
          reason: "external_merge_unverified",
          summary: `PR #${ref.number} on ${ref.repo} merged. Reconcile ${verification.evidence.observedHead} (${verification.reconciled.reasons.join(", ")}). Do not redo or land again.`,
        })
        if (!escalation.ok) continue
        await pass.apply({
          type: "put",
          id: `extmerge:${taskId}:escalated:${version}:${ts}`,
          now: ts,
          space: EXTERNAL_MERGE_SPACE,
          key: taskId,
          version,
          data: {
            orderId: order.id,
            nodeId: node.id,
            stationId: node.station,
            taskId,
            status: "escalated",
            attempts,
            lastCheckedAt: ts,
            lastObservedState: "merged",
            lastReason: verification.reason ?? "delivery_not_verified",
            nextCheckAt: null,
            ref,
          },
        })
        stats.unverified++
        stats.results.push({ orderId: order.id, nodeId: node.id, taskId, observedState: "merged", unverified: true })
      } else if (observedState === "closed") {
        await enqueueNotifyEvent({
          pass,
          now,
          eventKey: `extmerge:${taskId}:closed`,
          orderId: order.id,
          nodeId: node.id,
          taskId,
          stationId: node.station,
          kind: "external_pr_closed",
          reason: "closed",
          ref,
          recipient: SUPERVISOR_RECIPIENT,
        })
        await pass.apply({
          type: "put",
          id: `extmerge:${taskId}:closed:${version}:${ts}`,
          now: ts,
          space: EXTERNAL_MERGE_SPACE,
          key: taskId,
          version,
          data: {
            orderId: order.id,
            nodeId: node.id,
            stationId: node.station,
            taskId,
            status: "closed",
            attempts,
            closedAt: ts,
            nextCheckAt: null,
            ref,
          },
        })
        stats.closed++
        stats.results.push({ orderId: order.id, nodeId: node.id, taskId, observedState: "closed" })
      } else {
        const delay = externalMergeDelayMs(attempts)
        await pass.apply({
          type: "put",
          id: `extmerge:${taskId}:wait:${version}:${ts}`,
          now: ts,
          space: EXTERNAL_MERGE_SPACE,
          key: taskId,
          version,
          data: {
            orderId: order.id,
            nodeId: node.id,
            stationId: node.station,
            taskId,
            status: "waiting",
            attempts,
            lastCheckedAt: ts,
            lastObservedState: observedState,
            lastReason: verification.reason ?? null,
            nextCheckAt: ts + delay,
            ref,
          },
        })
        stats.stillOpen++
        stats.results.push({ orderId: order.id, nodeId: node.id, taskId, observedState, nextCheckAt: ts + delay })
      }
    }
  }

  return stats
}
