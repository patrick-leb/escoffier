import { stationRules } from "./activation.js"

export const LANDING_SPACE = "landing"

const BRIEF_NO_MERGE_PATTERNS = [
  /\bno\s+merge(?!\s+conflicts?\b)\b/i,
  /\bno\s+merging(?!\s+conflicts?\b)\b/i,
  /\bno\s+auto[-\s]?merge\b/i,
  /\b(?:do\s+not|don['’]t|never)\s+(?:auto[-\s]?)?(?:merge|land)\b/i,
  /\bleave\s+(?:the\s+|this\s+)?(?:pr|pull[-\s]+request)\s+open\b/i,
  /\b(?:checked\s+)?pr[-\s]+only\b/i,
  /\bpull[-\s]+request[-\s]+only\b/i,
  /\bwithout\s+merging\b/i,
]

export const landingKey = (orderId, nodeId) => `dispatch:${orderId}:${nodeId}`

/**
 * Detects unambiguous explicit no-merge / PR-only instructions in a node brief.
 * Avoids false positives such as "no merge conflicts".
 */
export function briefForbidsLanding(brief) {
  if (typeof brief !== "string" || brief.length === 0) return false
  return BRIEF_NO_MERGE_PATTERNS.some((re) => re.test(brief))
}

/**
 * Computes the monotonic effective landing policy for a node.
 * Legacy orders without a valid bound record fail closed to "pull-request".
 */
export function computeEffectiveLanding({ stationLanding, brief, boundRecord, manifest } = {}) {
  const currentLanding = manifest !== undefined
    ? stationRules(manifest).landing
    : (stationLanding === "merge" ? "merge" : "pull-request")
  const briefRestricted = briefForbidsLanding(brief)
  const rawBound = boundRecord?.data?.landing
  const hasValidBound = rawBound === "merge" || rawBound === "pull-request"
  const boundLanding = hasValidBound ? rawBound : "pull-request"
  const source = hasValidBound ? "bound" : "legacy"
  const landing = boundLanding === "merge" && currentLanding === "merge" && !briefRestricted
    ? "merge"
    : "pull-request"
  return { landing, source, boundLanding, currentLanding, briefRestricted }
}

/**
 * Records the write-once landing policy for an order node at dispatch/prompt time.
 * Stores only safe policy metadata; never stores brief text or secrets.
 */
export async function recordNodeLanding({ pass, now, orderId, node, manifest, reason = null }) {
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
  const briefRestricted = briefForbidsLanding(node.brief)
  const landing = stationLanding === "merge" && !briefRestricted ? "merge" : "pull-request"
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
      briefRestricted,
      landing,
      recordedAt: ts,
      reason: typeof reason === "string" && reason.length > 0 ? reason : null,
    },
  })
  if (res.ok) return { ok: true, existing: false, record: res.value }
  if (res.code === "conflict" || res.code === "stale") return { ok: true, existing: true }
  return { ok: false, code: res.code, reason: "landing_store_failed" }
}
