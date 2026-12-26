import { decisionPrompt, reasons } from "../gui/reasons.js"
import { isSaveAssignment, parkedAttempts, ticketIssue } from "../pass/failures.js"
import { classifyNodeLane } from "./grouping.js"
import { decisionCategory, inDecisionProfile } from "../pass/decisions.js"
import { attemptKey, githubIssue, isDismissed, parseCookSteps, projectProgress } from "./progress.js"
import { RAIL_PUBLIC_ROLES, RAIL_QUIET_MS } from "./settings.js"

const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
const APPROVED_PUBLIC_ROLES = new Set(RAIL_PUBLIC_ROLES)
const MS_PER_HOUR = 60 * 60 * 1000
const WAITING_FOR_COOK = "waiting for a cook"
const COLUMN_RANK = { orders: 0, cooking: 1, served: 2 }
const STATION_STATUS_RANK = { blocked: 0, cooking: 1, held: 2, queued: 3, idle: 4 }
const ASSIGNMENT_STATUS_RANK = {
  failed: 0,
  uncertain: 1,
  running: 2,
  leased: 3,
  reserved: 4,
  held: 5,
}

export const MAX_RAIL_PAGE_SIZE = 60
export const MAX_RAIL_STATIONS = 256
export const MAX_RAIL_STATION_ACTIVE = 256
export const MAX_RAIL_DECISIONS = 50

const SAFE_CODE_RE = /^[A-Za-z0-9][A-Za-z0-9_:-]{0,63}$/
const SAFE_DECISION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/
const SECRET_TOKEN_RE = /\b(gh[pousr]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,}|glpat-[A-Za-z0-9_-]{10,}|sk-[A-Za-z0-9_-]{10,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16}|Bearer\s+\S+)\b/gi
const SECRET_ASSIGN_RE = /\b(secret|token|password|passwd|api[_-]?key|authorization|credential|private[_-]?key)\s*[:=]\s*\S+/gi
const ABS_PATH_RE = /(^|[\s"'(\[])(\/(?:Users|home|private|var|tmp|srv|opt|etc)\/[^\s"')\]]+)/g
const SUPERVISOR_KEY_PREFIX = "supervisor:"
const MAX_DECISION_QUESTION_LEN = 400
const MAX_DECISION_OPTION_LABEL_LEN = 80
const MAX_DECISION_OPTION_DESC_LEN = 160
const MAX_DECISION_OPTIONS = 8

export const DEFAULT_RAIL_SETTINGS = Object.freeze({
  servedRetentionHours: 24,
  autoRefreshSeconds: 10,
  showAgent: true,
  showElapsedTime: true,
  highlightApprovals: true,
})

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function isSafeSlug(value) {
  return typeof value === "string" && SLUG_RE.test(value)
}

function isApprovedPublicRole(value) {
  return typeof value === "string" && APPROVED_PUBLIC_ROLES.has(value)
}

function isReliableTimestamp(value) {
  return Number.isSafeInteger(value) && value >= 0
}

export function isPendingDecisionExpired(data, nowMs) {
  if (!isPlainObject(data)) return false
  if (isPlainObject(data.proposal) && data.kind !== "human_decision") {
    // Pending approval proposals require a reliable future expiresAt timestamp.
    return !isReliableTimestamp(data.proposal.expiresAt) || nowMs >= data.proposal.expiresAt
  }
  return isReliableTimestamp(data.expiresAt) && nowMs >= data.expiresAt
}

function isSecretLike(value) {
  SECRET_TOKEN_RE.lastIndex = 0
  SECRET_ASSIGN_RE.lastIndex = 0
  return SECRET_TOKEN_RE.test(value) || SECRET_ASSIGN_RE.test(value)
}

function sanitizeCode(value, maxLen = 64, fallback = "redacted_error") {
  if (typeof value !== "string" || value.length === 0) return null
  if (value.length > maxLen || !SAFE_CODE_RE.test(value) || isSecretLike(value)) return fallback
  return value
}

export function sanitizePlainText(value, maxLen, fallback = "") {
  if (typeof value !== "string") return fallback
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
  if (!cleaned) return fallback
  const redacted = cleaned
    .replace(SECRET_TOKEN_RE, "[redacted]")
    .replace(SECRET_ASSIGN_RE, "$1=[redacted]")
    .replace(ABS_PATH_RE, "$1[path]")
  if (redacted.length <= maxLen) return redacted
  if (maxLen <= 1) return redacted.slice(0, maxLen)
  const slice = redacted.slice(0, maxLen - 1)
  const lastSpace = slice.lastIndexOf(" ")
  const cut = lastSpace >= Math.floor(maxLen * 0.6) ? slice.slice(0, lastSpace).trimEnd() : slice.trimEnd()
  return `${cut}…`
}

function indexKnowledgePending(tasks) {
  const counts = new Map()
  for (const task of tasks) {
    if (!isPlainObject(task) || task.kind !== "knowledge") continue
    if (task.state !== "pending" && task.state !== "retrying") continue
    const rawStation = task.payload?.station ?? task.payload?.stationId ?? task.target
    if (!isSafeSlug(rawStation)) continue
    counts.set(rawStation, (counts.get(rawStation) ?? 0) + 1)
  }
  return counts
}

function indexSupervisors(records) {
  const byStation = new Map()
  for (const record of records) {
    if (!isPlainObject(record) || record.space !== "binding" || !isPlainObject(record.data)) continue
    const key = typeof record.key === "string" ? record.key : ""
    if (!key.startsWith(SUPERVISOR_KEY_PREFIX)) continue
    const stationId = key.slice(SUPERVISOR_KEY_PREFIX.length)
    if (!isSafeSlug(stationId)) continue
    byStation.set(stationId, record.data)
  }
  return byStation
}

function projectSupervisor(data, knowledgePending) {
  if (!data && knowledgePending === 0) return null
  const status = data ? sanitizeCode(data.status, 32, "unknown") ?? "unknown" : "unknown"
  const lastSeenAt = data && isReliableTimestamp(data.lastSeenAt) ? data.lastSeenAt : null
  const lastEventAt = data && isReliableTimestamp(data.lastEventAt) ? data.lastEventAt : null
  const estimatedTokens =
    data && Number.isSafeInteger(data.estimatedTokens) && data.estimatedTokens >= 0
      ? data.estimatedTokens
      : null
  const compactions =
    data && Number.isSafeInteger(data.compactions) && data.compactions >= 0
      ? data.compactions
      : 0
  const lastError = data ? sanitizeCode(data.lastError, 64, "redacted_error") : null
  return {
    status,
    lastSeenAt,
    lastEventAt,
    estimatedTokens,
    compactions,
    lastError,
    knowledgePending,
  }
}

function decisionSource(id, data) {
  // Both human_gate and pauseAfter use this record. An ID prefix alone
  // is not evidence that an approval belongs to the user.
  if ([data.programId, data.stageId, data.decisionId].every(isSafeSlug) &&
      id === `prg:${data.programId}:${data.stageId}:${data.decisionId}`) return "program"
  // Older records may have copied a technical report into the question.
  return data.questionSource === "question" && typeof data.question === "string" && data.question.trim()
    ? "question" : "generated"
}

function collectHumanDecisions(records, now, registeredStations, { profile = null, inScopeOrderIds = null } = {}) {
  const out = []
  for (const record of records) {
    if (!isPlainObject(record) || record.space !== "decision" || !isPlainObject(record.data)) continue
    const data = record.data
    if (data.kind !== "human_decision" || data.status !== "pending") continue
    if (isPendingDecisionExpired(data, now)) continue
    if (profile !== null && !inDecisionProfile(data, profile)) continue

    const id = typeof record.key === "string" && SAFE_DECISION_ID_RE.test(record.key) ? record.key : null
    if (!id) continue

    const rawStation = data.stationId ?? null
    const stationId = isSafeSlug(rawStation) ? rawStation : null
    if (rawStation !== null && rawStation !== undefined && stationId === null) continue
    if (stationId !== null && registeredStations !== null && !registeredStations.has(stationId)) continue

    const rawOrder = data.orderId ?? null
    const orderId = isSafeSlug(rawOrder) ? rawOrder : null
    if (rawOrder !== null && rawOrder !== undefined && orderId === null) continue
    if (orderId !== null && stationId === null && inScopeOrderIds !== null && !inScopeOrderIds.has(orderId)) continue

    const source = decisionSource(id, data)
    const options = []
    if (Array.isArray(data.options)) {
      const reservedIds = new Set(data.options.map(opt => opt?.id))
      let nextId = 1
      for (const opt of data.options) {
        if (options.length >= MAX_DECISION_OPTIONS) break
        if (source === "program" && typeof opt === "string") {
          const label = sanitizePlainText(opt, MAX_DECISION_OPTION_LABEL_LEN)
          if (!label) continue
          // IDs key Rail rows only. Head Chef answers with the choice text.
          while (reservedIds.has(`opt-${nextId}`)) nextId++
          options.push({ id: `opt-${nextId++}`, label })
          continue
        }
        if (!isPlainObject(opt) || !isSafeSlug(opt.id)) continue
        const label = sanitizePlainText(opt.label, MAX_DECISION_OPTION_LABEL_LEN, opt.id)
        const description =
          typeof opt.description === "string"
            ? sanitizePlainText(opt.description, MAX_DECISION_OPTION_DESC_LEN, "")
            : ""
        options.push({
          id: opt.id,
          label,
          ...(description ? { description } : {}),
          ...(opt.recommended === true ? { recommended: true } : {}),
        })
      }
    }

    const createdAt = isReliableTimestamp(data.createdAt) ? data.createdAt : null
    const rawReason = typeof data.reason === "string" ? data.reason : null
    const reason = rawReason
      ? isSecretLike(rawReason)
        ? "redacted_reason"
        : SAFE_CODE_RE.test(rawReason)
          ? rawReason
          : null
      : null

    const category = decisionCategory(data)
    const prefix = `[${category}] `
    const prompt = decisionPrompt(data.question, rawReason, source, category)
    out.push({
      id,
      stationId,
      orderId,
      category,
      source,
      question: prefix + sanitizePlainText(prompt, MAX_DECISION_QUESTION_LEN - prefix.length, "Decision needed"),
      options,
      createdAt,
      reason,
    })
  }
  out.sort((a, b) => {
    const tsDiff = (b.createdAt ?? -1) - (a.createdAt ?? -1)
    if (tsDiff !== 0) return tsDiff
    return compareLex(a.id, b.id)
  })
  return out.slice(0, MAX_RAIL_DECISIONS)
}

function resolveNodeHoldReason(node, state, task, board, save) {
  if (node.held !== true && state !== "held" && state !== "failed" && state !== "uncertain") {
    return null
  }
  const raw =
    (node.held && isSaveAssignment(save) && save.status !== "skipped" ? save.saveReason : null) ??
    node.holdReason ??
    task?.result?.holdReason ??
    board?.holdReason ??
    (node.held === true && typeof task?.result?.reason === "string" && task.result.reason !== "cancelled"
      ? task.result.reason
      : null)
  // Running work also reserves a slot. Only terminal reservations are holds.
  const terminalHold = node.held === true && ["done", "failed", "parked"].includes(node.state)
  return sanitizeCode(raw, 64, "redacted_reason") ?? (terminalHold ? "held" : null)
}

function compareLex(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

function cardTimestamp(card) {
  if (card.updatedAt !== null) return card.updatedAt
  if (card.createdAt !== null) return card.createdAt
  return -1
}

export function validateRailSettings(input) {
  if (input === undefined || input === null) {
    return { ...DEFAULT_RAIL_SETTINGS }
  }
  if (!isPlainObject(input)) {
    throw new TypeError("Invalid rail settings")
  }

  const servedRetentionHours =
    input.servedRetentionHours === undefined
      ? DEFAULT_RAIL_SETTINGS.servedRetentionHours
      : input.servedRetentionHours
  if (!Number.isInteger(servedRetentionHours) || servedRetentionHours < 1 || servedRetentionHours > 8760) {
    throw new RangeError("servedRetentionHours must be an integer between 1 and 8760")
  }

  const autoRefreshSeconds =
    input.autoRefreshSeconds === undefined
      ? DEFAULT_RAIL_SETTINGS.autoRefreshSeconds
      : input.autoRefreshSeconds
  if (!Number.isInteger(autoRefreshSeconds) || autoRefreshSeconds < 5 || autoRefreshSeconds > 300) {
    throw new RangeError("autoRefreshSeconds must be an integer between 5 and 300")
  }

  const showAgent = input.showAgent === undefined ? DEFAULT_RAIL_SETTINGS.showAgent : input.showAgent
  if (typeof showAgent !== "boolean") {
    throw new TypeError("showAgent must be a boolean")
  }

  const showElapsedTime =
    input.showElapsedTime === undefined ? DEFAULT_RAIL_SETTINGS.showElapsedTime : input.showElapsedTime
  if (typeof showElapsedTime !== "boolean") {
    throw new TypeError("showElapsedTime must be a boolean")
  }

  const highlightApprovals =
    input.highlightApprovals === undefined ? DEFAULT_RAIL_SETTINGS.highlightApprovals : input.highlightApprovals
  if (typeof highlightApprovals !== "boolean") {
    throw new TypeError("highlightApprovals must be a boolean")
  }

  return {
    servedRetentionHours,
    autoRefreshSeconds,
    showAgent,
    showElapsedTime,
    highlightApprovals,
  }
}

function indexStationTasks(tasks) {
  const byKey = new Map()
  for (const task of tasks) {
    if (!isPlainObject(task) || task.kind !== "station" || task.state === "superseded") continue
    const orderId = task.payload?.orderId
    const nodeId = task.payload?.nodeId
    if (!isSafeSlug(orderId) || !isSafeSlug(nodeId)) continue
    byKey.set(task.id, task)
  }
  return byKey
}

const isAdminNode = (node) => typeof node.source === "string" && node.source.startsWith("admin:")
const taskIdOf = (order, node) => `dispatch:${attemptKey(order.id, node)}`

function indexRecords(records, space) {
  const byKey = new Map()
  for (const record of records) {
    if (isPlainObject(record) && record.space === space && isPlainObject(record.data)) byKey.set(record.key, record.data)
  }
  return byKey
}

function lastNewsAt(order, node, { deliveries, reported, evidence, asOf }) {
  const id = taskIdOf(order, node)
  const { board, activity } = evidence?.get(id) ?? {}
  if (activity?.state === "active") return asOf
  const times = [
    order.updatedAt,
    deliveries.get(id)?.reportedAt,
    reported.get(id)?.reportedAt,
    Date.parse(board?.updatedAt),
    activity?.lastAt,
  ].filter(isReliableTimestamp)
  return times.length > 0 ? Math.max(...times) : null
}

// A hint only: silence does not prove that the cook stopped.
function runningLabel(newsAt, asOf) {
  if (newsAt === null || asOf - newsAt < RAIL_QUIET_MS) return "running"
  const hours = Math.floor((asOf - newsAt) / MS_PER_HOUR)
  return `running, no news for ${hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`}`
}

function indexStationAgents(records) {
  const byStation = new Map()
  for (const record of records) {
    if (!isPlainObject(record) || record.space !== "binding") continue
    const station = String(record.key).split(":")[0]
    if (!isSafeSlug(station) || !isPlainObject(record.data)) continue
    if (record.data.status !== "ready") continue
    if (!isApprovedPublicRole(record.data.agent)) continue
    byStation.set(station, record.data.agent)
  }
  return byStation
}

function validateProposalOrder(order) {
  if (!isPlainObject(order) || !isSafeSlug(order.id)) return null
  if (!Array.isArray(order.nodes) || order.nodes.length === 0) return null
  const seenNodeIds = new Set()
  const safeNodes = []
  for (const node of order.nodes) {
    if (!isPlainObject(node) || !isSafeSlug(node.id) || !isSafeSlug(node.station)) return null
    if (seenNodeIds.has(node.id)) return null
    seenNodeIds.add(node.id)
    safeNodes.push({ id: node.id, station: node.station, state: "waiting" })
  }
  return { id: order.id, nodes: safeNodes }
}

function collectPendingDecisions(records, now) {
  const pendingOrderProposals = new Map()
  const pendingApprovalOrderIds = new Set()

  for (const record of records) {
    if (!isPlainObject(record) || record.space !== "decision" || !isPlainObject(record.data)) continue
    if (record.data.status !== "pending") continue
    if (record.data.kind === "human_decision") continue
    const proposal = record.data.proposal
    if (!isPlainObject(proposal)) continue

    // Require a reliable future expiration timestamp on pending proposals.
    if (isPendingDecisionExpired(record.data, now)) continue

    const payload = proposal.payload
    if (!isPlainObject(payload)) continue

    if (proposal.action === "dispatch_order" && payload.order !== undefined) {
      const safeOrder = validateProposalOrder(payload.order)
      if (!safeOrder) continue
      pendingApprovalOrderIds.add(safeOrder.id)

      const createdAt = isReliableTimestamp(proposal.createdAt) ? proposal.createdAt : null
      const candidate = {
        key: typeof record.key === "string" ? record.key : safeOrder.id,
        order: safeOrder,
        agent: isApprovedPublicRole(proposal.actor) ? proposal.actor : null,
        createdAt,
      }
      const existing = pendingOrderProposals.get(safeOrder.id)
      if (!existing) {
        pendingOrderProposals.set(safeOrder.id, candidate)
      } else {
        const existingTs = existing.createdAt ?? -1
        const candidateTs = candidate.createdAt ?? -1
        if (candidateTs > existingTs || (candidateTs === existingTs && compareLex(candidate.key, existing.key) < 0)) {
          pendingOrderProposals.set(safeOrder.id, candidate)
        }
      }
      continue
    }

    if (isSafeSlug(payload.orderId)) {
      pendingApprovalOrderIds.add(payload.orderId)
    }
  }

  return { pendingOrderProposals, pendingApprovalOrderIds }
}

function resolveOrderAgent(projectedNodes, stationAgents) {
  const activeStations = new Set()
  const allStations = new Set()
  for (const node of projectedNodes) {
    allStations.add(node.station)
    if (!["done", "waiting", "reserved", "cancelled"].includes(node.state)) {
      activeStations.add(node.station)
    }
  }

  const pickSingleAgent = (stationSet) => {
    const agents = new Set()
    for (const station of stationSet) {
      const agent = stationAgents.get(station)
      if (agent) agents.add(agent)
    }
    return agents.size === 1 ? [...agents][0] : null
  }

  if (activeStations.size > 0) {
    const activeAgent = pickSingleAgent(activeStations)
    if (activeAgent) return activeAgent
  }

  // Work nobody has started must not look like a chef is on it.
  if (activeStations.size === 0 && projectedNodes.some((n) => n.state !== "done")) return null

  if (allStations.size > 0) {
    const boundAgents = new Set()
    for (const station of allStations) {
      const agent = stationAgents.get(station)
      if (!agent) return null
      boundAgents.add(agent)
    }
    if (boundAgents.size === 1) return [...boundAgents][0]
  }

  return null
}

function projectNodeState(node, task) {
  if (node.state === "failed" || task?.state === "failed") {
    // Only a cancel can end a node that never had a task.
    return !task || task.result?.reason === "cancelled" ? "cancelled" : "failed"
  }
  if (node.state === "done") return node.held === true ? "held" : "done"
  if (node.state === "reserved") {
    if (task?.state === "uncertain") return "uncertain"
    if (task?.state === "sent") return "sent"
    if (task?.state === "leased") return "leased"
    return "reserved"
  }
  return "waiting"
}

function nodeProgress(order, node, state, task, news, disposition) {
  const id = taskIdOf(order, node)
  const { admin = null, board = null, pr = null, issue = null, prState, landing, activity = null } = news.evidence?.get(id) ?? {}
  const label = state === "sent" ? runningLabel(lastNewsAt(order, node, news), news.asOf) : "running"
  const delivery = news.deliveries.get(id)
  const original = ticketIssue(delivery)
  const pinned = original && githubIssue({ forge: "github", repo: original.repo, issue: original.number ?? node.issue })
  if (disposition) {
    const link = githubIssue({ source: node.source }) ?? pinned ?? issue
    const reason = reasons.get(disposition.phase === "parked"
      ? news.parked.get(id) ?? (node.after?.length ? "prerequisite" : "parked")
      : disposition.phase)
    return {
      claimed: false, title: sanitizePlainText(board?.title, 120, null), activity: null, pr,
      steps: [{ text: disposition.stage, status: disposition.phase === "resolved-without-change" ? "completed" : "pending", note: reason }],
      facts: delivery?.ticket?.work === "preserved" ? ["Work preserved"] : [],
      ...(link ? { links: [link] } : {}),
    }
  }
  return projectProgress({
    report: typeof node.source === "string" && node.source.startsWith("direct:"),
    build: typeof node.source === "string" && node.source.startsWith("build:"),
    admin: isAdminNode(node) ? admin ?? [] : null,
    started: state === "sent" || state === "failed" || isReliableTimestamp(task?.result?.sentAt),
    state,
    quiet: label === "running" ? null : label.slice("running, ".length),
    board,
    failure: task?.result?.reason,
    outcome: delivery?.outcome,
    pr,
    issue: pinned ?? issue,
    ...(prState !== undefined ? { prState } : {}),
    ...(landing !== undefined ? { landing } : {}),
    cook: parseCookSteps(news.reported.get(id)?.steps),
    activity,
  })
}

function projectSubmittedOrder(order, stationTasks, stationAgents, pendingApprovalOrderIds, news) {
  const { asOf, evidence } = news
  if (!isPlainObject(order) || !isSafeSlug(order.id)) return null
  if (!Array.isArray(order.nodes) || order.nodes.length === 0) return null

  const seenNodeIds = new Set()
  const projectedNodes = []
  let hasHeld = false
  let allRawDone = true
  let noneStarted = true
  const sentNewsAt = []
  const startTimes = []
  const replacedBy = isSafeSlug(order.replacedBy) ? order.replacedBy : null
  const needsApproval = !replacedBy && pendingApprovalOrderIds.has(order.id)
  const orderDismissal = news.dismissals.get(order.id)
  const doneUnheldIds = new Set(
    order.nodes
      .filter((n) => isPlainObject(n) && isSafeSlug(n.id) && n.state === "done" && n.held !== true)
      .map((n) => n.id),
  )

  for (const node of order.nodes) {
    if (!isPlainObject(node) || !isSafeSlug(node.id) || !isSafeSlug(node.station)) return null
    if (seenNodeIds.has(node.id)) return null
    seenNodeIds.add(node.id)

    const id = taskIdOf(order, node)
    const task = stationTasks.get(id) ?? null
    const ticket = news.deliveries.get(id)?.ticket
    // Replacement changes the lane, not the verified ticket's historical evidence.
    const parked = node.state === "parked" || (!replacedBy && node.state === "failed") ? node.parkReason ?? news.parked.get(id) : null
    const pending = ticket?.status === "pending" && node.state === "reserved"
    const resolved = ticket?.status === "verified" && node.state === "done"
    const state = parked ? "parked" : pending ? "verifying" : projectNodeState(node, task)
    const disposition = parked || pending || resolved ? {
      phase: parked ? "parked" : pending ? "verifying" : "resolved-without-change",
      lane: node.held ? "cooking" : "served",
      stage: pending ? "unverified · checking GitHub" :
        (parked ? "Parked" : "resolved without change") + (node.held ? " · slot held" : ""),
      dismissed: false,
    } : null
    const save = news.notifications.get(`supervisor:save:${attemptKey(order.id, node)}`)
    const holdReason = resolveNodeHoldReason(node, state, task, evidence?.get(id)?.board ?? null, save)
    const progress = evidence || disposition ? nodeProgress(order, node, state, task, news, disposition) : undefined
    let laneMeta = {}
    if (evidence || disposition) {
      const ev = evidence?.get(id) ?? {}
      const dependsOn = Array.isArray(node.after) ? node.after.filter(isSafeSlug) : []
      const waitingOn = dependsOn.filter((dep) => !doneUnheldIds.has(dep))
      const nodeDismissed =
        node.state === "failed" &&
        node.held !== true &&
        !needsApproval &&
        Array.isArray(orderDismissal?.taskIds) &&
        orderDismissal.taskIds.includes(id)
      const classified = replacedBy ? {
        lane: "served", phase: "replaced", stage: `replaced by ${replacedBy}`, dismissed: false,
      } : disposition && !nodeDismissed ? disposition : classifyNodeLane({
        nodeState: nodeDismissed ? "failed" : state,
        held: node.held === true,
        needsApproval: needsApproval && state !== "done" && state !== "cancelled",
        dismissed: nodeDismissed,
        boardState: ev.board?.state ?? null,
        outcome: news.deliveries.get(id)?.outcome ?? null,
        activity: ev.activity ?? null,
        prState: ev.prState ?? null,
        report: typeof node.source === "string" && node.source.startsWith("direct:"),
        admin: isAdminNode(node),
        waitingOn,
      })
      laneMeta = {
        progress,
        lane: classified.lane,
        phase: classified.phase,
        nodeStage: classified.stage,
        dependsOn,
        waitingOn: replacedBy ? [] : waitingOn,
        dismissed: classified.dismissed,
      }
    }
    projectedNodes.push({
      id: node.id,
      station: node.station,
      state,
      label: disposition ? disposition.stage
        : state === "reserved" ? WAITING_FOR_COOK
        : state === "sent" ? runningLabel(lastNewsAt(order, node, news), asOf)
          : state,
      ...(!replacedBy && holdReason !== null ? { holdReason } : {}),
      ...laneMeta,
    })
    // A finished task keeps no send time, so its admission time stands in.
    const startedAt = task?.result?.sentAt ?? task?.due
    if (state !== "reserved" && isReliableTimestamp(startedAt)) startTimes.push(startedAt)

    if (node.held === true) hasHeld = true
    if (node.state !== "done") allRawDone = false
    if (state === "sent") sentNewsAt.push(lastNewsAt(order, node, news))
    if (state !== "reserved" && (node.state !== "waiting" || node.held === true)) noneStarted = false
  }

  const hasFailed = projectedNodes.some((n) => n.state === "failed")
  const hasUncertain = projectedNodes.some((n) => n.state === "uncertain")
  const allDone = projectedNodes.every((n) => n.state === "done")
  const blocked = hasFailed || hasUncertain

  const nothingActive = !hasHeld && projectedNodes.every((n) => ["done", "waiting", "failed", "cancelled", "parked"].includes(n.state))
  const dismissed = nothingActive && !needsApproval && isDismissed(order, news.dismissals.get(order.id))

  let column
  let stage
  if (replacedBy) {
    column = "served"
    stage = `replaced by ${replacedBy}`
  } else if (allDone && !hasHeld && !needsApproval && !blocked) {
    column = "served"
    // A finished report changed no code; do not let it read as delivered work.
    stage = projectedNodes.every(n => n.phase === "resolved-without-change") ? "resolved without change"
      : order.nodes.every((n) => typeof n.source === "string" && n.source.startsWith("direct:"))
      ? "report delivered"
      : order.nodes.every(isAdminNode) ? "admin done" : "served"
  } else if (dismissed) {
    column = "served"
    stage = "dismissed"
  } else if (hasFailed && nothingActive) {
    // Nobody cooks it any more, and unlike served work it must not expire unseen.
    column = "orders"
    stage = "failed"
  } else if (nothingActive && projectedNodes.some(n => n.state === "parked")) {
    column = "served"
    stage = "parked"
  } else if (nothingActive && !needsApproval && projectedNodes.some((n) => n.state === "cancelled")) {
    column = projectedNodes.some((n) => n.state === "waiting") ? "orders" : "served"
    stage = "cancelled"
  } else if (noneStarted && !hasFailed && !hasUncertain) {
    column = "orders"
    if (needsApproval) stage = "awaiting-approval"
    else stage = projectedNodes.some((n) => n.state === "reserved") ? WAITING_FOR_COOK : "queued"
  } else {
    column = "cooking"
    if (hasFailed) stage = "failed"
    else if (hasUncertain) stage = "uncertain"
    else if (projectedNodes.length === 1 && ["parked", "verifying", "resolved-without-change"].includes(projectedNodes[0].phase)) stage = projectedNodes[0].nodeStage
    else if (needsApproval) stage = "awaiting-approval"
    else if (allRawDone && hasHeld) stage = "held"
    else if (sentNewsAt.length > 0) {
      // The card goes quiet only when every running node has; each node still shows its own silence.
      stage = runningLabel(sentNewsAt.includes(null) ? null : Math.max(...sentNewsAt), asOf)
    }
    else if (projectedNodes.some((n) => n.state === "leased")) stage = "leased"
    else if (projectedNodes.some((n) => n.state === "reserved")) stage = WAITING_FOR_COOK
    else if (projectedNodes.some((n) => n.state === "cancelled")) stage = "cancelled"
    else stage = "waiting"
  }

  const stations = [...new Set(projectedNodes.map((n) => n.station))].sort(compareLex)
  const createdAt = isReliableTimestamp(order.createdAt) ? order.createdAt : null
  const updatedAt = isReliableTimestamp(order.updatedAt) ? order.updatedAt : null
  const cardHoldReason = dismissed || replacedBy
    ? null
    : (projectedNodes.find(n => n.holdReason && n.holdReason !== "held")?.holdReason ??
        ((hasHeld || blocked) ? sanitizeCode(order.holdReason, 64, "redacted_reason") : null) ??
        (projectedNodes.some(n => n.holdReason === "held") ? "held" : null))

  return {
    id: order.id,
    column,
    stage,
    stations,
    agent: resolveOrderAgent(projectedNodes, stationAgents),
    createdAt,
    updatedAt,
    needsApproval,
    blocked: blocked && !dismissed && !replacedBy,
    ...(replacedBy ? { replacedBy } : {}),
    ...(cardHoldReason !== null ? { holdReason: cardHoldReason } : {}),
    ...(evidence ? { startedAt: column === "cooking" && startTimes.length > 0 ? Math.min(...startTimes) : null } : {}),
    // "running" keeps the wire word "sent" for clients that already know it.
    nodes: projectedNodes.map(({ state, label, ...n }) => ({ ...n, state: label === "running" ? "sent" : label })),
  }
}

function projectPendingProposal(candidate, showAgent) {
  const { order, agent, createdAt } = candidate
  const stations = [...new Set(order.nodes.map((n) => n.station))].sort(compareLex)
  return {
    id: order.id,
    column: "orders",
    stage: "awaiting-approval",
    stations,
    agent: showAgent ? agent : null,
    createdAt,
    updatedAt: createdAt,
    needsApproval: true,
    blocked: false,
    nodes: order.nodes.map((n) => ({ id: n.id, station: n.station, state: n.state })),
  }
}

function compareOrdersColumn(a, b) {
  if (a.needsApproval !== b.needsApproval) return a.needsApproval ? -1 : 1
  if (a.blocked !== b.blocked) return a.blocked ? -1 : 1
  const tsDiff = cardTimestamp(b) - cardTimestamp(a)
  if (tsDiff !== 0) return tsDiff
  return compareLex(a.id, b.id)
}

function compareCookingColumn(a, b) {
  if (a.blocked !== b.blocked) return a.blocked ? -1 : 1
  if (a.needsApproval !== b.needsApproval) return a.needsApproval ? -1 : 1
  const tsDiff = cardTimestamp(b) - cardTimestamp(a)
  if (tsDiff !== 0) return tsDiff
  return compareLex(a.id, b.id)
}

function compareServedColumn(a, b) {
  const tsDiff = cardTimestamp(b) - cardTimestamp(a)
  if (tsDiff !== 0) return tsDiff
  return compareLex(a.id, b.id)
}

function compareHistoryCards(a, b) {
  const tsDiff = cardTimestamp(b) - cardTimestamp(a)
  if (tsDiff !== 0) return tsDiff
  const colDiff = COLUMN_RANK[a.column] - COLUMN_RANK[b.column]
  if (colDiff !== 0) return colDiff
  return compareLex(a.id, b.id)
}

function selectBalancedLiveOrder(buckets, pageSize) {
  const taken = [0, 0, 0]
  let remaining = pageSize

  while (remaining > 0) {
    const active = [0, 1, 2].filter((i) => taken[i] < buckets[i].length)
    if (active.length === 0) break
    const share = Math.floor(remaining / active.length)
    if (share === 0) {
      for (const i of active) {
        if (remaining === 0) break
        taken[i] += 1
        remaining -= 1
      }
      break
    }
    for (const i of active) {
      const add = Math.min(share, buckets[i].length - taken[i])
      taken[i] += add
      remaining -= add
    }
  }

  return [
    ...buckets[0].slice(0, taken[0]),
    ...buckets[1].slice(0, taken[1]),
    ...buckets[2].slice(0, taken[2]),
    ...buckets[0].slice(taken[0]),
    ...buckets[1].slice(taken[1]),
    ...buckets[2].slice(taken[2]),
  ]
}

export function matchesQuery(card, needle) {
  if (card.id.toLowerCase().includes(needle)) return true
  if (card.column.toLowerCase().includes(needle)) return true
  if (card.stage.toLowerCase().includes(needle)) return true
  if (card.agent !== null && card.agent.toLowerCase().includes(needle)) return true
  for (const station of card.stations) {
    if (station.toLowerCase().includes(needle)) return true
  }
  for (const node of card.nodes) {
    if (node.id.toLowerCase().includes(needle)) return true
    if (node.station.toLowerCase().includes(needle)) return true
    if (node.state.toLowerCase().includes(needle)) return true
    if (typeof node.phase === "string" && node.phase.toLowerCase().includes(needle)) return true
    if (typeof node.nodeStage === "string" && node.nodeStage.toLowerCase().includes(needle)) return true
    if (typeof node.progress?.title === "string" && node.progress.title.toLowerCase().includes(needle)) return true
    if (typeof node.progress?.pr?.number === "number") {
      const prNum = node.progress.pr.number
      if (`#${prNum}`.includes(needle) || `pr #${prNum}`.includes(needle)) return true
    }
  }
  return false
}

function validateRegisteredStations(input) {
  if (input === undefined || input === null) {
    return null
  }
  if (!Array.isArray(input)) {
    throw new TypeError("stations must be an array of station descriptors")
  }
  const byId = new Map()
  for (const item of input) {
    if (!isPlainObject(item) || !isSafeSlug(item.id)) {
      throw new TypeError("Invalid registered station descriptor")
    }
    let capacity = null
    if (item.capacity !== undefined && item.capacity !== null) {
      if (!Number.isInteger(item.capacity) || item.capacity < 1 || item.capacity > 64) {
        throw new RangeError("Station capacity must be an integer between 1 and 64 or null")
      }
      capacity = item.capacity
    }
    if (!byId.has(item.id)) {
      byId.set(item.id, { id: item.id, capacity })
    }
  }
  return byId
}

function toAssignmentStatus(nodeState) {
  if (nodeState === "sent") return "running"
  // Only a cancelled node that still holds its slot gets here.
  if (nodeState === "cancelled") return "held"
  if (
    nodeState === "leased" ||
    nodeState === "reserved" ||
    nodeState === "held" ||
    nodeState === "uncertain" ||
    nodeState === "failed"
  ) {
    return nodeState
  }
  return "reserved"
}

function compareAssignments(a, b) {
  const rankDiff = (ASSIGNMENT_STATUS_RANK[a.status] ?? 99) - (ASSIGNMENT_STATUS_RANK[b.status] ?? 99)
  if (rankDiff !== 0) return rankDiff
  const tsDiff = (b.updatedAt ?? -1) - (a.updatedAt ?? -1)
  if (tsDiff !== 0) return tsDiff
  const ordDiff = compareLex(a.orderId, b.orderId)
  if (ordDiff !== 0) return ordDiff
  return compareLex(a.nodeId, b.nodeId)
}

function compareStations(a, b) {
  const rankDiff = (STATION_STATUS_RANK[a.status] ?? 99) - (STATION_STATUS_RANK[b.status] ?? 99)
  if (rankDiff !== 0) return rankDiff
  return compareLex(a.id, b.id)
}

function projectStations({
  registeredStations,
  validOrders,
  pendingOrderProposals,
  submittedOrderIds,
  stationTasks,
  stationAgents,
  pendingApprovalOrderIds,
  supervisorsByStation,
  knowledgePendingByStation,
  news,
}) {
  const stationMap = new Map()

  const ensureStation = (stationId, capacity = null) => {
    let entry = stationMap.get(stationId)
    if (!entry) {
      entry = {
        id: stationId,
        capacity,
        agent: stationAgents.get(stationId) ?? null,
        active: [],
        adminCount: 0,
        queuedCount: 0,
        needsApproval: false,
      }
      stationMap.set(stationId, entry)
    }
    return entry
  }

  const isAllowedStation = (stationId) =>
    registeredStations === null || registeredStations.has(stationId)

  // Seed every registered station from validated policy/manifests (including idle)
  if (registeredStations !== null) {
    for (const reg of registeredStations.values()) {
      ensureStation(reg.id, reg.capacity)
    }
  } else {
    // When no explicit station inventory is provided, include bound stations with unknown capacity
    for (const stationId of stationAgents.keys()) {
      ensureStation(stationId, null)
    }
  }

  // Project live active/held/queued work from submitted orders
  for (const order of validOrders) {
    const replaced = isSafeSlug(order.replacedBy)
    const orderNeedsApproval = !replaced && pendingApprovalOrderIds.has(order.id)
    const orderUpdatedAt = isReliableTimestamp(order.updatedAt)
      ? order.updatedAt
      : isReliableTimestamp(order.createdAt)
        ? order.createdAt
        : null

    for (const node of order.nodes) {
      if (!isAllowedStation(node.station)) continue
      const task = stationTasks.get(taskIdOf(order, node)) ?? null
      const nodeState = projectNodeState(node, task)
      const occupiesSlot = node.state === "reserved" || node.held === true

      if (occupiesSlot) {
        const entry = ensureStation(node.station, null)
        // Shown, but not counted: capacity is worktrees.
        if (isAdminNode(node)) entry.adminCount += 1
        const id = taskIdOf(order, node)
        const status = replaced || news.parked.has(id) || news.deliveries.get(id)?.ticket?.status === "pending"
          ? "held" : toAssignmentStatus(nodeState)
        const blocked = status === "failed" || status === "uncertain"
        entry.active.push({
          orderId: order.id,
          nodeId: node.id,
          status,
          agent: status === "reserved" ? null : stationAgents.get(node.station) ?? null,
          // Views judge silence from this, so running work carries its latest news.
          updatedAt: status === "running" ? lastNewsAt(order, node, news) : orderUpdatedAt,
          needsApproval: orderNeedsApproval,
          blocked,
        })
        if (orderNeedsApproval) {
          entry.needsApproval = true
        }
      } else if (!replaced && nodeState === "waiting") {
        const entry = ensureStation(node.station, null)
        entry.queuedCount += 1
        if (orderNeedsApproval) {
          entry.needsApproval = true
        }
      }
    }
  }

  // Include valid unexpired unsubmitted proposals as queued & needing approval
  for (const [orderId, candidate] of pendingOrderProposals) {
    if (submittedOrderIds.has(orderId)) continue
    for (const node of candidate.order.nodes) {
      if (!isAllowedStation(node.station)) continue
      const entry = ensureStation(node.station, null)
      entry.queuedCount += 1
      entry.needsApproval = true
    }
  }

  const projected = []
  for (const entry of stationMap.values()) {
    entry.active.sort(compareAssignments)
    const active = entry.active.slice(0, MAX_RAIL_STATION_ACTIVE)
    const activeCount = entry.active.length - entry.adminCount
    const blocked = entry.active.some((item) => item.blocked)
    const hasCooking = entry.active.some((item) => item.status === "running" || item.status === "leased")

    let status
    if (blocked) status = "blocked"
    else if (hasCooking) status = "cooking"
    else if (entry.active.some((item) => item.status === "held")) status = "held"
    else if (entry.active.length > 0 || entry.queuedCount > 0) status = "queued"
    else status = "idle"

    const supervisor = projectSupervisor(
      supervisorsByStation.get(entry.id) ?? null,
      knowledgePendingByStation.get(entry.id) ?? 0,
    )
    projected.push({
      id: entry.id,
      status,
      agent: entry.agent,
      capacity: entry.capacity,
      activeCount,
      queuedCount: entry.queuedCount,
      needsApproval: entry.needsApproval,
      blocked,
      active,
      ...(supervisor !== null ? { supervisor } : {}),
    })
  }

  projected.sort(compareStations)
  return projected.slice(0, MAX_RAIL_STATIONS)
}

export async function projectRail({
  pass,
  now,
  settings,
  query = "",
  offset = 0,
  stations,
  evidence = null,
  profile = null,
} = {}) {
  if (!pass || typeof pass.read !== "function") {
    throw new TypeError("Invalid pass ledger")
  }

  const asOf = now === undefined ? Date.now() : now
  if (!isReliableTimestamp(asOf)) {
    throw new RangeError("now must be a non-negative safe integer epoch ms")
  }

  const validatedSettings = validateRailSettings(settings)
  const registeredStations = validateRegisteredStations(stations)

  const rawQuery = query === undefined || query === null ? "" : query
  if (typeof rawQuery !== "string") {
    throw new TypeError("query must be a string")
  }
  const trimmedQuery = rawQuery.trim()

  const pageOffset = offset === undefined || offset === null ? 0 : offset
  if (!Number.isSafeInteger(pageOffset) || pageOffset < 0) {
    throw new RangeError("offset must be a non-negative safe integer")
  }

  const snap = await pass.read()
  const orders = Array.isArray(snap?.orders) ? snap.orders : []
  const tasks = Array.isArray(snap?.tasks) ? snap.tasks : []
  const records = Array.isArray(snap?.records) ? snap.records : []

  const stationTasks = indexStationTasks(tasks)
  const stationAgents = validatedSettings.showAgent ? indexStationAgents(records) : new Map()
  const supervisorsByStation = indexSupervisors(records)
  const knowledgePendingByStation = indexKnowledgePending(tasks)
  // `evidence` holds what the host read outside The Pass, by task id. Without it there are no checklists.
  const news = {
    parked: parkedAttempts(records),
    notifications: indexRecords(records, "notify"),
    deliveries: indexRecords(records, "delivery"),
    reported: indexRecords(records, "progress"),
    dismissals: indexRecords(records, "dismissed"),
    evidence,
    asOf,
  }
  const { pendingOrderProposals, pendingApprovalOrderIds } = collectPendingDecisions(records, asOf)

  const allCards = []
  const validOrders = []
  const submittedOrderIds = new Set()

  for (const order of orders) {
    if (!isPlainObject(order) || !isSafeSlug(order.id) || submittedOrderIds.has(order.id)) continue
    const card = projectSubmittedOrder(
      order,
      stationTasks,
      stationAgents,
      pendingApprovalOrderIds,
      news,
    )
    if (!card) continue
    submittedOrderIds.add(card.id)
    validOrders.push(order)
    allCards.push(card)
  }

  for (const [orderId, candidate] of pendingOrderProposals) {
    if (submittedOrderIds.has(orderId)) continue
    allCards.push(projectPendingProposal(candidate, validatedSettings.showAgent))
  }

  const inScopeOrderIds = new Set([...submittedOrderIds, ...pendingOrderProposals.keys()])
  for (const card of allCards) if (card.replacedBy) inScopeOrderIds.delete(card.id)
  const decisions = collectHumanDecisions(records, asOf, registeredStations, { profile, inScopeOrderIds })

  const projectedStations = projectStations({
    registeredStations,
    validOrders,
    pendingOrderProposals,
    submittedOrderIds,
    stationTasks,
    stationAgents,
    pendingApprovalOrderIds,
    supervisorsByStation,
    knowledgePendingByStation,
    news,
  })

  const isHistory = trimmedQuery !== ""
  const retentionMs = validatedSettings.servedRetentionHours * MS_PER_HOUR

  let filtered
  if (!isHistory) {
    filtered = allCards.filter((card) => {
      if (card.replacedBy || card.stage === "dismissed") return false
      if (card.column !== "served") return true
      if (card.updatedAt === null) return true
      return asOf - card.updatedAt <= retentionMs
    })
  } else if (trimmedQuery === "*") {
    filtered = allCards
  } else {
    const needle = trimmedQuery.toLowerCase()
    filtered = allCards.filter((card) => matchesQuery(card, needle))
  }

  const ordersCards = []
  const cookingCards = []
  const servedCards = []
  for (const card of filtered) {
    if (card.column === "orders") ordersCards.push(card)
    else if (card.column === "cooking") cookingCards.push(card)
    else servedCards.push(card)
  }

  const counts = {
    orders: ordersCards.length,
    cooking: cookingCards.length,
    served: servedCards.length,
  }
  const total = filtered.length

  let ordered
  if (!isHistory) {
    ordersCards.sort(compareOrdersColumn)
    cookingCards.sort(compareCookingColumn)
    servedCards.sort(compareServedColumn)
    ordered = selectBalancedLiveOrder([ordersCards, cookingCards, servedCards], MAX_RAIL_PAGE_SIZE)
  } else {
    ordered = filtered.slice().sort(compareHistoryCards)
  }

  return {
    asOf,
    settings: validatedSettings,
    counts,
    total,
    cards: ordered.slice(pageOffset, pageOffset + MAX_RAIL_PAGE_SIZE),
    stations: projectedStations,
    ...(decisions.length > 0 ? { decisions } : {}),
  }
}
