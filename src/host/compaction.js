import { KNOWLEDGE_SPACE, hasOnlyAllowedKeys, isPlainObject, isSafeId } from "./constants.js"
import { KNOWLEDGE_PROMPT_TAG, buildConsolidationPrompt, enqueueKnowledgeTask } from "./knowledge.js"

// OpenCode v2.6.7 default automatic compaction uses a 15% free buffer with a
// 16k-token floor (when effective window >= 32k). Capping an effective model
// window to 324,705 tokens yields:
//   324,705 - max(floor(324,705 * 0.15), 16,000) = 324,705 - 48,705 = 276,000.
export const DEFAULT_HQ_AUTOCOMPACT_TOKENS = 276_000
export const OPENCODE_DEFAULT_BUFFER_RATIO = 0.15
export const OPENCODE_DEFAULT_BUFFER_MIN_TOKENS = 16_000
export const COMPACTION_TARGET_BOUNDS = Object.freeze({
  min: 16_000,
  max: 10_000_000,
})

const ALLOWED_COMPACTION_OPTION_KEYS = new Set(["autoCompactTokens"])

function isPositiveFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0
}

/**
 * Mirrors OpenCode v2.6.7's effective model window calculation:
 * min(input, context) when both are positive; otherwise whichever is positive;
 * otherwise 0 (unknown window).
 */
export function effectiveModelWindow(limit) {
  if (!isPlainObject(limit)) return 0
  const hasInput = isPositiveFiniteNumber(limit.input)
  const hasContext = isPositiveFiniteNumber(limit.context)
  if (hasInput && hasContext) return Math.min(limit.input, limit.context)
  if (hasInput) return limit.input
  if (hasContext) return limit.context
  return 0
}

/**
 * Mirrors OpenCode v2.6.7's automatic compaction trigger threshold when
 * `compaction.buffer` is left at its default (15%, floor 16k when window >= 32k).
 */
export function computeDefaultCompactionTrigger(limit) {
  const windowTokens = effectiveModelWindow(limit)
  if (windowTokens <= 0) return Number.POSITIVE_INFINITY
  const floor = windowTokens >= 2 * OPENCODE_DEFAULT_BUFFER_MIN_TOKENS ? OPENCODE_DEFAULT_BUFFER_MIN_TOKENS : 0
  const buffer = Math.max(Math.floor(windowTokens * OPENCODE_DEFAULT_BUFFER_RATIO), floor)
  return windowTokens - buffer
}

/**
 * Computes the largest integer effective model window whose default OpenCode
 * v2.6.7 compaction trigger is <= targetTokens.
 * For 276,000 tokens this returns exactly 324,705 (trigger = 276,000).
 */
export function computeWindowCapForTarget(targetTokens) {
  if (!Number.isInteger(targetTokens) || targetTokens < COMPACTION_TARGET_BOUNDS.min || targetTokens > COMPACTION_TARGET_BOUNDS.max) {
    throw new RangeError(
      `Invalid autoCompactTokens (${targetTokens}); expected integer ${COMPACTION_TARGET_BOUNDS.min}..${COMPACTION_TARGET_BOUNDS.max}`,
    )
  }
  const floorCandidate = targetTokens + OPENCODE_DEFAULT_BUFFER_MIN_TOKENS
  const ratioCandidate = Math.floor(targetTokens / (1 - OPENCODE_DEFAULT_BUFFER_RATIO))
  let windowCap = Math.max(floorCandidate, ratioCandidate)
  while (windowCap > 1 && computeDefaultCompactionTrigger({ context: windowCap }) > targetTokens) {
    windowCap -= 1
  }
  while (computeDefaultCompactionTrigger({ context: windowCap + 1 }) <= targetTokens) {
    windowCap += 1
  }
  return windowCap
}

export const DEFAULT_HQ_WINDOW_CAP_TOKENS = computeWindowCapForTarget(DEFAULT_HQ_AUTOCOMPACT_TOKENS)

/**
 * Validates optional plugin `options.compaction`.
 * Omitted => opt-in disabled (`settings: null`), preserving non-HQ/standalone behavior.
 */
export function validateCompactionOptions(rawCompaction) {
  if (rawCompaction === undefined) {
    return { ok: true, settings: null }
  }
  if (!isPlainObject(rawCompaction)) {
    return { ok: false, reason: "invalid_options_compaction" }
  }
  if (!hasOnlyAllowedKeys(rawCompaction, ALLOWED_COMPACTION_OPTION_KEYS)) {
    return { ok: false, reason: "unknown_options_compaction_fields" }
  }
  const target = rawCompaction.autoCompactTokens
  const { min, max } = COMPACTION_TARGET_BOUNDS
  if (!Number.isInteger(target) || target < min || target > max) {
    return { ok: false, reason: "invalid_options_compaction_auto_compact_tokens" }
  }
  return {
    ok: true,
    settings: {
      autoCompactTokens: target,
      windowCapTokens: computeWindowCapForTarget(target),
    },
  }
}

/**
 * Computes which positive limit fields exceed `windowCap` when the model's
 * effective window exceeds `windowCap`.
 * Never raises smaller limits, never invents missing/zero limits, and never
 * touches `limit.output`.
 */
export function planModelLimitCap(limit, windowCap) {
  if (!isPlainObject(limit) || !isPositiveFiniteNumber(windowCap)) {
    return { changed: false, capContext: false, capInput: false }
  }
  const effective = effectiveModelWindow(limit)
  if (effective <= 0 || effective <= windowCap) {
    return { changed: false, capContext: false, capInput: false }
  }
  const capContext = isPositiveFiniteNumber(limit.context) && limit.context > windowCap
  const capInput = isPositiveFiniteNumber(limit.input) && limit.input > windowCap
  return {
    changed: capContext || capInput,
    capContext,
    capInput,
  }
}

/**
 * Registers an opt-in `ctx.model.transform` that caps effective model windows
 * in isolated HQ locations so all agents (including switched models) trigger
 * OpenCode automatic compaction at `policy.compaction.autoCompactTokens`.
 * Reads `state.policy.compaction` dynamically so runtime updates take effect on reload.
 */
export async function registerCompactionModelTransform({ ctx, policy, state = null, registrations = null }) {
  const getPolicy = () => state?.policy ?? policy
  if (!getPolicy()?.ok) return []
  if (typeof ctx?.model?.transform !== "function") return []

  let registered = false
  const ensureRegistered = async () => {
    if (registered) return true
    if (!getPolicy()?.ok) return false
    const reg = await ctx.model.transform((editor) => {
      const currentPolicy = getPolicy()
      if (!currentPolicy?.ok) return
      const windowCap = currentPolicy.compaction?.windowCapTokens
      if (!isPositiveFiniteNumber(windowCap)) return
      const models = typeof editor?.list === "function" ? editor.list() : []
      for (const model of models) {
        if (!model || typeof model.providerID !== "string" || typeof model.id !== "string") continue
        const plan = planModelLimitCap(model.limit, windowCap)
        if (!plan.changed) continue
        editor.update(model.providerID, model.id, (draft) => {
          if (!draft || !isPlainObject(draft.limit)) return
          const draftPlan = planModelLimitCap(draft.limit, windowCap)
          if (!draftPlan.changed) return
          if (draftPlan.capContext) {
            draft.limit.context = windowCap
          }
          if (draftPlan.capInput) {
            draft.limit.input = windowCap
          }
        })
      }
    })
    registered = true
    if (reg) {
      if (Array.isArray(registrations)) registrations.push(reg)
      return reg
    }
    return true
  }

  if (state) {
    state.ensureCompactionTransform = ensureRegistered
  }

  const initialCap = getPolicy()?.compaction?.windowCapTokens
  if (!isPositiveFiniteNumber(initialCap)) return []

  const reg = await ensureRegistered()
  if (reg && typeof reg === "object" && !Array.isArray(registrations)) {
    return [reg]
  }
  return []
}

/**
 * Registers the OpenCode SDK 2.5.1 pre-compaction hook (`ctx.session.hook("compaction")`)
 * to enqueue a durable `kind: "knowledge"` consolidation task and inject a minimal
 * ID-based diff prompt for bound station/supervisor sessions.
 * Never throws or blocks compaction.
 */
export async function registerPreCompactionHook({
  ctx,
  pass,
  stationIdForSession,
  now = () => Date.now(),
  onError = null,
}) {
  if (typeof ctx?.session?.hook !== "function" || !pass || typeof stationIdForSession !== "function") {
    return []
  }

  const reportError = (error) => {
    try {
      onError?.(error)
    } catch {
      // Never let error reporting break compaction.
    }
  }

  let reg = null
  try {
    reg = await ctx.session.hook("compaction", async (input) => {
      try {
        const sessionID = input?.sessionID
        if (!sessionID) return
        const stationId = await stationIdForSession(sessionID, input)
        if (!isSafeId(stationId)) return

        const snap = await pass.read()
        const rec = snap?.records?.find((r) => r.space === KNOWLEDGE_SPACE && r.key === stationId)
        const entries = Array.isArray(rec?.data?.entries) ? rec.data.entries : []

        await enqueueKnowledgeTask({
          pass,
          stationId,
          sessionID,
          phase: "consolidate",
          now,
          snap,
        })

        const prompt = buildConsolidationPrompt({ stationId, entries })
        if (!Array.isArray(input.system)) {
          input.system = []
        }
        input.system.push({
          type: "text",
          text: prompt,
          metadata: { escoffier: KNOWLEDGE_PROMPT_TAG, stationId },
        })
      } catch (error) {
        reportError(error)
      }
    })
  } catch (error) {
    reportError(error)
    return []
  }

  return reg && typeof reg === "object" ? [reg] : []
}
