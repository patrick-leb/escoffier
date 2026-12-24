import { stationRules } from "./activation.js"

export const LANDING_SPACE = "landing"

export const landingKey = (orderId, nodeId) => `dispatch:${orderId}:${nodeId}`

/**
 * Computes the monotonic effective landing policy for a node.
 * Legacy orders without a valid bound record fail closed to "pull-request".
 */
export function computeEffectiveLanding({ stationLanding, boundRecord, manifest } = {}) {
  const currentLanding = manifest !== undefined
    ? stationRules(manifest).landing
    : (stationLanding === "merge" ? "merge" : "pull-request")
  const rawBound = boundRecord?.data?.landing
  const hasValidBound = rawBound === "merge" || rawBound === "pull-request"
  const boundLanding = hasValidBound ? rawBound : "pull-request"
  const source = hasValidBound ? "bound" : "legacy"
  const landing = boundLanding === "merge" && currentLanding === "merge"
    ? "merge"
    : "pull-request"
  return { landing, source, boundLanding, currentLanding }
}

/**
 * Records the write-once landing policy for an order node at dispatch/prompt time.
 * Monotonic narrowing only: explicit `requestedLanding: "pull-request"` narrows a `merge` station,
 * while `requestedLanding: "merge"` can never broaden a `pull-request` station.
 */
export async function recordNodeLanding({
  pass,
  now,
  orderId,
  node,
  manifest,
  requestedLanding = null,
  reason = null,
}) {
  if (
    !pass ||
    typeof orderId !== "string" || !orderId ||
    !node || typeof node.id !== "string" || !node.id ||
    typeof node.station !== "string" || !node.station ||
    !manifest
  ) {
    return { ok: false, code: "invalid", reason: "invalid_landing_args" }
  }
  const taskId = landingKey(orderId, node.id)
  const stationLanding = stationRules(manifest).landing
  const normalizedRequested = requestedLanding === "pull-request" || requestedLanding === "merge"
    ? requestedLanding
    : null
  const landing = stationLanding === "merge" && normalizedRequested !== "pull-request"
    ? "merge"
    : "pull-request"
  const ts = now()
  const res = await pass.apply({
    type: "put",
    id: `landing:${taskId}:0`,
    now: ts,
    space: LANDING_SPACE,
    key: taskId,
    version: 0,
    data: {
      taskId,
      orderId,
      nodeId: node.id,
      stationId: node.station,
      stationLanding,
      requestedLanding: normalizedRequested,
      landing,
      recordedAt: ts,
      reason: typeof reason === "string" && reason.length > 0 ? reason : null,
    },
  })
  if (res.ok) return { ok: true, existing: false, record: res.value }
  if (res.code === "conflict" || res.code === "stale") return { ok: true, existing: true }
  return { ok: false, code: res.code, reason: "landing_store_failed" }
}
