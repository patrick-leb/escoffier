// Pure order-grouping and per-node lane classification helpers. Zero I/O; safe to import anywhere.

export const ORDER_SYMBOLS = Object.freeze(["◆", "●", "▲", "■", "◇", "○", "★", "✚"])
export const ORDER_TONES = Object.freeze(["accent", "neutral", "warning", "success", "subtle"])
export const RAIL_LANES = Object.freeze(["orders", "cooking", "served"])

const MAX_BADGE_LABEL = 16
const FNV_OFFSET = 2166136261
const FNV_PRIME = 16777619
const MOD_36_4 = 36 ** 4

function fnv1a32(str) {
  let hash = FNV_OFFSET
  for (let i = 0; i < str.length; i += 1) {
    hash ^= str.charCodeAt(i)
    hash = Math.imul(hash, FNV_PRIME)
  }
  return hash >>> 0
}

function hashSuffix(str) {
  return (fnv1a32(str) % MOD_36_4).toString(36).padStart(4, "0")
}

function tokenizeId(id) {
  return String(id).split(/[-_]+/).filter(Boolean)
}

function clampLabel(text, maxLen = MAX_BADGE_LABEL) {
  if (text.length <= maxLen) return text
  return text.slice(0, maxLen).replace(/[-_]+$/, "")
}

function pickInitialLabel(tokens, fullId) {
  if (tokens.length === 0) return hashSuffix(fullId)
  if (tokens.length === 1) {
    return tokens[0].length <= MAX_BADGE_LABEL
      ? tokens[0]
      : `${tokens[0].slice(0, MAX_BADGE_LABEL - 5)}-${hashSuffix(fullId)}`
  }
  const last = tokens.at(-1)
  if (last.length <= 2) {
    const joined = `${tokens.at(-2)}-${last}`
    if (joined.length <= MAX_BADGE_LABEL) return joined
  }
  if (last.length <= MAX_BADGE_LABEL) return last
  return `${last.slice(0, MAX_BADGE_LABEL - 5)}-${hashSuffix(fullId)}`
}

function findDifferingLabel(tokens, allTokenLists, fullId) {
  const diffIndices = []
  const maxLen = tokens.length
  for (let i = 0; i < maxLen; i += 1) {
    const val = tokens[i]
    if (allTokenLists.some((other) => other !== tokens && other[i] !== val)) {
      diffIndices.push(i)
    }
  }
  if (diffIndices.length > 0) {
    const joined = diffIndices.map((i) => tokens[i]).join("-")
    if (joined.length <= MAX_BADGE_LABEL) return joined
    const tail = joined.slice(joined.length - MAX_BADGE_LABEL).replace(/^[-_]+/, "")
    if (tail.length > 0) return tail
  }
  const suf = hashSuffix(fullId)
  const stem = clampLabel(tokens.at(-1) ?? fullId, MAX_BADGE_LABEL - 5)
  return stem ? `${stem}-${suf}` : suf
}

/**
 * Assigns a deterministic, collision-free, human-readable badge (label + non-color symbol + tone)
 * to every unique order ID. Guarantees unique labels for any input set.
 * @param {Iterable<string>} orderIds
 * @returns {Map<string, { label: string, symbol: string, tone: "accent"|"neutral"|"warning"|"success"|"subtle" }>}
 */
export function assignOrderBadges(orderIds) {
  const unique = [...new Set([...orderIds].map(String))].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  const tokenMap = new Map(unique.map((id) => [id, tokenizeId(id)]))
  const labels = new Map()

  for (const id of unique) {
    labels.set(id, pickInitialLabel(tokenMap.get(id), id))
  }

  // Widen colliding labels to their differing tokens first.
  const findCollisions = () => {
    const groups = new Map()
    for (const id of unique) {
      const lbl = labels.get(id)
      const list = groups.get(lbl)
      if (list) list.push(id)
      else groups.set(lbl, [id])
    }
    return [...groups.values()].filter((g) => g.length > 1)
  }

  for (const group of findCollisions()) {
    const groupTokens = group.map((id) => tokenMap.get(id))
    for (const id of group) {
      labels.set(id, findDifferingLabel(tokenMap.get(id), groupTokens, id))
    }
  }

  // Any remaining collisions get a stable 4-char FNV-1a base36 suffix.
  for (const group of findCollisions()) {
    for (const id of group) {
      const current = labels.get(id)
      const suf = hashSuffix(id)
      const stem = clampLabel(current, MAX_BADGE_LABEL - 5)
      labels.set(id, stem ? `${stem}-${suf}` : suf)
    }
  }

  // Final deterministic tie-break in the astronomically unlikely event of a 32-bit FNV collision.
  const used = new Set()
  const result = new Map()
  for (const id of unique) {
    let label = labels.get(id) || hashSuffix(id)
    if (used.has(label)) {
      let n = 2
      while (used.has(`${clampLabel(label, MAX_BADGE_LABEL - 3)}-${n}`)) n += 1
      label = `${clampLabel(label, MAX_BADGE_LABEL - 3)}-${n}`
    }
    used.add(label)
    const h = fnv1a32(id)
    result.set(id, {
      label,
      symbol: ORDER_SYMBOLS[h % ORDER_SYMBOLS.length],
      tone: ORDER_TONES[Math.floor(h / ORDER_SYMBOLS.length) % ORDER_TONES.length],
    })
  }
  return result
}

function isActiveVerified(activity) {
  return Boolean(activity?.state === "active" && activity.count > 0)
}

function normalizeNodeState(nodeState) {
  const s = String(nodeState ?? "").toLowerCase().trim()
  if (s === "waiting for a cook") return "reserved"
  if (s.startsWith("running, no news") || s === "running") return "sent"
  return s
}

/**
 * Classifies one node strictly from its own evidence, independent of parent or sibling nodes.
 * `sent` alone is never proof of a running agent.
 */
export function classifyNodeLane({
  nodeState,
  held = false,
  needsApproval = false,
  dismissed = false,
  boardState = null,
  outcome = null,
  activity = null,
  prState = null,
  report = false,
  admin = false,
  waitingOn = null,
} = {}) {
  const activeVerified = isActiveVerified(activity)
  const state = normalizeNodeState(nodeState)
  const board = typeof boardState === "string" ? boardState.toUpperCase() : null
  const pr = prState?.state ?? null

  if (outcome === "landed-reconciliation") {
    return { lane: "orders", phase: "blocked", stage: "merged, reconcile evidence", blocked: true, activeVerified: false, dismissed: false }
  }

  if (dismissed) {
    return {
      lane: "served",
      phase: "dismissed",
      stage: "dismissed",
      blocked: false,
      activeVerified: false,
      dismissed: true,
    }
  }

  if (state === "done" && !held && !needsApproval) {
    if (report) {
      return { lane: "served", phase: "report-delivered", stage: "report delivered", blocked: false, activeVerified: false, dismissed: false }
    }
    if (admin) {
      return { lane: "served", phase: "served", stage: "admin done", blocked: false, activeVerified: false, dismissed: false }
    }
    if (pr === "merged") {
      return { lane: "served", phase: "served", stage: "merged", blocked: false, activeVerified: false, dismissed: false }
    }
    if (pr === "closed") {
      return { lane: "served", phase: "served", stage: "PR closed", blocked: false, activeVerified: false, dismissed: false }
    }
    return { lane: "served", phase: "served", stage: "served", blocked: false, activeVerified: false, dismissed: false }
  }

  if (state === "cancelled" && !held) {
    return { lane: "served", phase: "cancelled", stage: "cancelled", blocked: false, activeVerified: false, dismissed: false }
  }

  if (state === "failed" || state === "uncertain" || board === "ESCALATED") {
    const stage =
      board === "ESCALATED"
        ? "escalated"
        : state === "uncertain"
          ? "uncertain"
          : "failed"
    return { lane: "orders", phase: "blocked", stage, blocked: true, activeVerified: false, dismissed: false }
  }

  if (needsApproval) {
    return { lane: "orders", phase: "awaiting-approval", stage: "awaiting approval", blocked: false, activeVerified: false, dismissed: false }
  }

  if (state === "reserved") {
    return { lane: "orders", phase: "reserved", stage: "waiting for a cook", blocked: false, activeVerified: false, dismissed: false }
  }

  if (state === "leased") {
    return { lane: "orders", phase: "awaiting-pickup", stage: "leased", blocked: false, activeVerified: false, dismissed: false }
  }

  if (state === "waiting" || state === "queued") {
    const hasPendingDeps = Array.isArray(waitingOn) && waitingOn.length > 0
    const isWaiting = state === "waiting" && (waitingOn === null || hasPendingDeps)
    return {
      lane: "orders",
      phase: isWaiting ? "waiting" : "queued",
      stage: isWaiting ? "waiting" : "queued",
      blocked: false,
      activeVerified: false,
      dismissed: false,
    }
  }

  if (admin && state === "sent") {
    return {
      lane: "cooking",
      phase: "admin",
      stage: activeVerified ? "admin · updating GitHub" : "admin · sent",
      blocked: false,
      activeVerified,
      dismissed: false,
    }
  }

  if (admin && held) {
    return { lane: "cooking", phase: "admin", stage: "admin · finishing", blocked: false, activeVerified, dismissed: false }
  }

  // A running node always holds its slot, so only ended work reads "slot held".
  if (held && state !== "sent") {
    return {
      lane: "cooking",
      phase: "merge-wait",
      stage: state === "cancelled" ? "cancelled · slot held" : "finishing · slot held",
      blocked: false,
      activeVerified,
      dismissed: false,
    }
  }

  if (state === "sent") {
    if (board === "CANCELLED") {
      return {
        lane: held ? "cooking" : "served",
        phase: "cancelled",
        stage: held ? "cancelled · slot held" : "cancelled",
        blocked: false,
        activeVerified,
        dismissed: false,
      }
    }
    if (pr === "closed") {
      return { lane: "orders", phase: "blocked", stage: "PR closed", blocked: true, activeVerified, dismissed: false }
    }
    if (pr === "merged") {
      return { lane: "cooking", phase: "merge-wait", stage: "PR merged · awaiting Pass", blocked: false, activeVerified, dismissed: false }
    }
    if (board === "CI_RUNNING") {
      return { lane: "cooking", phase: "ci-wait", stage: "CI wait", blocked: false, activeVerified, dismissed: false }
    }
    if (board === "WAITING_REVIEW") {
      return { lane: "cooking", phase: "review-wait", stage: "review wait", blocked: false, activeVerified, dismissed: false }
    }
    if (board === "MERGE_CHECK" || board === "MERGED") {
      return { lane: "cooking", phase: "merge-wait", stage: "merge wait", blocked: false, activeVerified, dismissed: false }
    }
    if (board === "PR_OPEN" || outcome === "pr-open") {
      return { lane: "cooking", phase: "ci-wait", stage: "PR open · CI wait", blocked: false, activeVerified, dismissed: false }
    }
    if (activeVerified) {
      const stage =
        board === "ADDRESSING_CI"
          ? "fixing checks"
          : board === "ADDRESSING_REVIEW"
            ? "addressing review"
            : board === "INTERNAL_REVIEW"
              ? "internal review"
              : "coding"
      return { lane: "cooking", phase: "coding", stage, blocked: false, activeVerified: true, dismissed: false }
    }
    return {
      lane: "orders",
      phase: "awaiting-pickup",
      stage: "awaiting pickup",
      blocked: false,
      activeVerified: false,
      dismissed: false,
    }
  }

  return { lane: "orders", phase: "queued", stage: state || "queued", blocked: false, activeVerified: false, dismissed: false }
}

const WAIT_PHASES = new Set(["ci-wait", "review-wait", "merge-wait"])

function inferBoardStateFromProgress(progress) {
  const facts = Array.isArray(progress?.facts) ? progress.facts : []
  const notes = Array.isArray(progress?.steps) ? progress.steps.map((s) => s?.note).filter(Boolean) : []
  const all = [...facts, ...notes].join(" ")
  if (/Escalated/i.test(all)) return "ESCALATED"
  if (/Cancelled/i.test(all)) return "CANCELLED"
  if (/Checks running/i.test(all)) return "CI_RUNNING"
  if (/Waiting for review/i.test(all)) return "WAITING_REVIEW"
  if (/Final merge check|station says it is merged/i.test(all)) return "MERGE_CHECK"
  if (/Fixing failed checks/i.test(all)) return "ADDRESSING_CI"
  if (/Addressing review comments/i.test(all)) return "ADDRESSING_REVIEW"
  if (/Internal review/i.test(all)) return "INTERNAL_REVIEW"
  return null
}

function classifyFallbackNode(card, node) {
  const state = String(node?.state ?? "").toLowerCase().trim()
  const dismissed = node?.dismissed === true || card?.stage === "dismissed"
  const progress = node?.progress ?? null
  const prState = progress?.prState ?? null
  const activity = progress?.activity ?? null

  if (dismissed) {
    return classifyNodeLane({ nodeState: state, dismissed: true })
  }
  if (state === "blocked-ci" || (state.includes("block") && !state.includes("unblock"))) {
    return {
      lane: "orders",
      phase: "blocked",
      stage: node.state,
      blocked: true,
      activeVerified: false,
      dismissed: false,
    }
  }
  if (state === "pending-approval" || state === "waiting_approval" || state === "awaiting-approval") {
    return classifyNodeLane({ nodeState: "waiting", needsApproval: true })
  }
  if (state === "done" || state === "held" || state === "failed" || state === "cancelled" || state === "uncertain" || state === "reserved" || state === "leased" || state === "waiting" || state === "queued" || state === "sent" || state === "waiting for a cook" || state.startsWith("running, no news")) {
    const isHeld = state === "held"
    const normalized = isHeld ? "done" : state
    const stage = node.nodeStage ?? (card.nodes?.length === 1 ? card.stage : null)
    const boardState = stage === "escalated" ? "ESCALATED" : inferBoardStateFromProgress(progress)
    const report =
      card?.stage === "report delivered" ||
      progress?.steps?.at(-1)?.text === "Report delivered"
    return classifyNodeLane({
      nodeState: normalized,
      held: isHeld,
      needsApproval: Boolean(card?.needsApproval && normalized !== "done" && normalized !== "cancelled"),
      boardState,
      activity,
      prState,
      report,
      waitingOn: Array.isArray(node?.waitingOn) ? node.waitingOn : null,
    })
  }
  // Legacy free-form card states (e.g. "implementing", "building", "running")
  const col = RAIL_LANES.includes(card?.column) ? card.column : "orders"
  const activeVerified = isActiveVerified(activity)
  const blocked = Boolean(card?.blocked && col !== "served")
  if (col === "served") {
    return { lane: "served", phase: "served", stage: card.stage || state || "served", blocked: false, activeVerified: false, dismissed: false }
  }
  if (col === "cooking") {
    return {
      lane: "cooking",
      phase: blocked ? "blocked" : "coding",
      stage: card.stage || state || "coding",
      blocked,
      activeVerified,
      dismissed: false,
    }
  }
  return {
    lane: "orders",
    phase: card?.needsApproval ? "awaiting-approval" : blocked ? "blocked" : "queued",
    stage: card.stage || state || "queued",
    blocked,
    activeVerified: false,
    dismissed: false,
  }
}

/**
 * Flattens RailCard[] into independent per-node task items with deterministic order badges,
 * per-order summaries, and accurate lane/agent counts.
 */
export function flattenCardsToTaskItems(cards) {
  const safeCards = Array.isArray(cards) ? cards : []
  const badges = assignOrderBadges(safeCards.map((c) => c.id))
  const items = []

  for (const card of safeCards) {
    const badge = badges.get(card.id)
    const rawNodes = Array.isArray(card.nodes) ? card.nodes : []
    const nodeList = rawNodes.length > 0
      ? rawNodes.map((n) => ({ node: n, synthetic: false }))
      : [{ node: { id: "order", station: card.stations?.[0] ?? "unknown", state: card.stage, progress: null }, synthetic: true }]

    for (const { node, synthetic } of nodeList) {
      const hasServerLane =
        RAIL_LANES.includes(node.lane) &&
        typeof node.phase === "string" &&
        typeof node.nodeStage === "string"

      const progress = node.progress ?? null
      const activity = progress?.activity ?? null
      const activeVerified = isActiveVerified(activity)

      const classified = card.replacedBy
        ? { lane: "served", phase: "replaced", stage: `replaced by ${card.replacedBy}`, blocked: false, activeVerified: false, dismissed: false }
        : hasServerLane
        ? {
            lane: node.lane,
            phase: node.phase,
            stage: node.nodeStage,
            blocked: node.phase === "blocked",
            activeVerified,
            dismissed: node.dismissed === true || node.phase === "dismissed" || card.stage === "dismissed",
          }
        : classifyFallbackNode(card, node)

      const dismissed = Boolean(classified.dismissed || node.dismissed === true || card.stage === "dismissed")
      const lane = dismissed ? "served" : classified.lane
      const dependsOn = Array.isArray(node.dependsOn) ? node.dependsOn : []
      const waitingOn = Array.isArray(node.waitingOn) ? node.waitingOn : []
      const title = progress?.title || null
      const taskName = title || (synthetic ? card.id : node.id)

      items.push({
        key: `${card.id}::${node.id}`,
        orderId: card.id,
        nodeId: node.id,
        station: node.station,
        state: node.state,
        taskName,
        badge,
        lane,
        phase: classified.phase,
        stage: classified.stage,
        blocked: classified.blocked && !dismissed,
        activeVerified: classified.activeVerified,
        activeCount: classified.activeVerified ? activity.count : 0,
        dismissed,
        needsApproval: Boolean(card.needsApproval && lane !== "served" && !dismissed),
        dependsOn,
        waitingOn,
        agent: card.agent ?? null,
        createdAt: card.createdAt ?? null,
        updatedAt: card.updatedAt ?? null,
        startedAt: card.startedAt ?? null,
        progress,
        card,
        node,
        synthetic,
      })
    }
  }

  const orderSummaries = new Map()
  const counts = {
    orders: 0,
    cooking: 0,
    served: 0,
    verifiedActiveAgents: 0,
    coding: 0,
    waitingChecks: 0,
    blocked: 0,
  }

  for (const item of items) {
    if (item.lane === "orders") counts.orders += 1
    else if (item.lane === "cooking") counts.cooking += 1
    else counts.served += 1

    if (item.activeVerified) counts.verifiedActiveAgents += item.activeCount
    if (item.lane === "cooking" && item.phase === "coding" && item.activeVerified) counts.coding += 1
    if (item.lane === "cooking" && WAIT_PHASES.has(item.phase)) counts.waitingChecks += 1
    if (item.blocked) counts.blocked += 1

    let summary = orderSummaries.get(item.orderId)
    if (!summary) {
      summary = {
        orderId: item.orderId,
        badge: item.badge,
        total: 0,
        done: 0,
        cooking: 0,
        orders: 0,
        blocked: 0,
        dismissed: 0,
        activeAgents: 0,
        progressLabel: "",
      }
      orderSummaries.set(item.orderId, summary)
    }
    if (item.phase === "replaced") {
      summary.progressLabel = "replaced"
      continue
    }
    if (item.dismissed) {
      summary.dismissed += 1
      continue
    }
    summary.total += 1
    if (item.lane === "served") {
      if (item.phase !== "parked") summary.done += 1
    }
    else if (item.lane === "cooking") summary.cooking += 1
    else summary.orders += 1
    if (item.blocked) summary.blocked += 1
    if (item.activeVerified) summary.activeAgents += item.activeCount
  }

  for (const summary of orderSummaries.values()) {
    if (summary.progressLabel) continue
    if (summary.total === 0 && summary.dismissed > 0) {
      summary.progressLabel = `${summary.dismissed} dismissed`
    } else {
      summary.progressLabel =
        summary.blocked > 0
          ? `${summary.done}/${summary.total} done · ${summary.blocked} blocked`
          : `${summary.done}/${summary.total} done`
    }
  }

  return { items, counts, orderSummaries, badges }
}
