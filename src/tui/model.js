import { assignOrderBadges, classifyNodeLane, flattenCardsToTaskItems } from "../rail/grouping.js"

export { assignOrderBadges, classifyNodeLane, flattenCardsToTaskItems }

export const RAIL_PAGE_SIZE = 60
export const RAIL_MAX_QUERY_LENGTH = 256
export const RAIL_MAX_STATIONS = 256
export const RAIL_QUIET_MS = 2 * 60 * 60 * 1000
export const RAIL_STATIONS_CAP_NOTICE = "Showing first 256 stations; more may exist"

export const RAIL_COLUMNS = Object.freeze(["orders", "cooking", "served"])
export const RAIL_VIEWS = Object.freeze(["board", "stations", "automations"])
export const RAIL_STATION_FILTERS = Object.freeze(["all", "active", "idle"])
export const RAIL_STATION_STATUSES = Object.freeze(["idle", "queued", "cooking", "held", "blocked"])
export const RAIL_ASSIGNMENT_STATUSES = Object.freeze([
  "running",
  "leased",
  "reserved",
  "held",
  "uncertain",
  "failed",
])

export const COLUMN_LABELS = Object.freeze({
  orders: "Orders",
  cooking: "Cooking",
  served: "Served",
})

export const STATION_STATUS_LABELS = Object.freeze({
  idle: "Pass idle",
  queued: "Queued",
  cooking: "Cooking",
  held: "Held",
  blocked: "Blocked",
})

export const ASSIGNMENT_STATUS_LABELS = Object.freeze({
  running: "Cooking",
  leased: "Leased",
  reserved: "Waiting for a cook",
  held: "Held",
  uncertain: "Uncertain",
  failed: "Failed",
})

export const DEFAULT_RAIL_SETTINGS = Object.freeze({
  servedRetentionHours: 24,
  autoRefreshSeconds: 10,
  showAgent: true,
  showElapsedTime: true,
  highlightApprovals: true,
})

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function asNonNegativeInt(value, fallback = 0) {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback
  return Math.max(0, Math.trunc(value))
}

function asFiniteNumberOrNull(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

function asString(value, fallback = "") {
  return typeof value === "string" ? value : fallback
}

export function resolveLocationRef(context) {
  if (context?.location !== undefined && context?.location !== null) {
    return context.location
  }
  try {
    return context?.data?.location?.default?.()
  } catch {
    return undefined
  }
}

export function locationScopeKey(location) {
  if (!location) return "default"
  if (typeof location === "string") return location || "default"
  if (typeof location.directory === "string" && location.directory.length > 0) {
    return location.directory
  }
  if (typeof location.project?.canonical === "string" && location.project.canonical.length > 0) {
    return location.project.canonical
  }
  if (typeof location.project?.directory === "string" && location.project.directory.length > 0) {
    return location.project.directory
  }
  if (typeof location.project?.id === "string" && location.project.id.length > 0) {
    return location.project.id
  }
  return "default"
}

export function normalizeSettings(raw) {
  const src = isPlainObject(raw) ? raw : {}
  const autoRefreshSeconds =
    typeof src.autoRefreshSeconds === "number" && Number.isFinite(src.autoRefreshSeconds)
      ? Math.max(0, src.autoRefreshSeconds)
      : DEFAULT_RAIL_SETTINGS.autoRefreshSeconds
  const servedRetentionHours =
    typeof src.servedRetentionHours === "number" && Number.isFinite(src.servedRetentionHours)
      ? Math.max(0, src.servedRetentionHours)
      : DEFAULT_RAIL_SETTINGS.servedRetentionHours
  return {
    servedRetentionHours,
    autoRefreshSeconds,
    showAgent: typeof src.showAgent === "boolean" ? src.showAgent : DEFAULT_RAIL_SETTINGS.showAgent,
    showElapsedTime:
      typeof src.showElapsedTime === "boolean"
        ? src.showElapsedTime
        : DEFAULT_RAIL_SETTINGS.showElapsedTime,
    highlightApprovals:
      typeof src.highlightApprovals === "boolean"
        ? src.highlightApprovals
        : DEFAULT_RAIL_SETTINGS.highlightApprovals,
  }
}

const STEP_MARKERS = Object.freeze({ completed: "✓", in_progress: "●", pending: "○", stopped: "✗" })
const VALID_PR_STATES = new Set(["open", "merged", "closed", "unknown"])
const VALID_PR_SOURCES = new Set(["forge", "cache", "unavailable"])
const WAIT_PHASES = new Set(["ci-wait", "review-wait", "merge-wait"])

export function formatPrStatusLabel(pr, prState) {
  if (!pr) return ""
  const prefix = `PR #${pr.number}`
  if (!prState) return prefix
  if (prState.stale && prState.state !== "unknown") {
    return `${prefix} · Last known: ${prState.state} (stale)`
  }
  if (prState.state === "merged") return `${prefix} · Merged`
  if (prState.state === "closed") return `${prefix} · Closed`
  if (prState.state === "open") return `${prefix} · Open`
  return `${prefix} · Status unavailable`
}

function normalizePrState(raw) {
  if (!isPlainObject(raw)) return undefined
  const state = asString(raw.state)
  const source = asString(raw.source)
  if (!VALID_PR_STATES.has(state) || !VALID_PR_SOURCES.has(source)) return undefined
  return {
    state,
    checkedAt: asFiniteNumberOrNull(raw.checkedAt),
    source,
    stale: raw.stale === true,
  }
}

// Only an admin order has links, and only to issues and milestones on GitHub.
const normalizeLinks = (raw) =>
  (Array.isArray(raw) ? raw : [])
    .filter((l) => isPlainObject(l) && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(issues|milestone)\/\d+$/.test(asString(l.url)))
    .map((l) => ({ label: asString(l.label), url: l.url }))

// Null when the server sent no checklist (an older one).
function normalizeProgress(raw) {
  if (!isPlainObject(raw) || !Array.isArray(raw.steps)) return null
  const steps = raw.steps.filter(isPlainObject).map((s) => ({
    text: asString(s.text),
    status: Object.hasOwn(STEP_MARKERS, asString(s.status)) ? s.status : "pending",
    note: asString(s.note) || null,
  }))
  if (steps.length === 0) return null
  const activity = isPlainObject(raw.activity) ? raw.activity : null
  const count = asNonNegativeInt(activity?.count, 0)
  const prState = normalizePrState(raw.prState)
  return {
    claimed: raw.claimed === true,
    steps,
    facts: Array.isArray(raw.facts) ? raw.facts.filter((f) => typeof f === "string") : [],
    title: asString(raw.title) || null,
    pr: typeof raw.pr?.number === "number" ? { number: raw.pr.number, url: asString(raw.pr.url) || null } : null,
    ...(prState ? { prState } : {}),
    links: normalizeLinks(raw.links),
    activity: activity && {
      state: activity.state === "active" && count > 0 ? "active" : activity.state === "idle" ? "idle" : "unknown",
      count,
      lastAt: asFiniteNumberOrNull(activity.lastAt),
      agents: Array.isArray(activity.agents)
        ? activity.agents.filter(isPlainObject).map((a) => ({ role: asString(a.role, "agent"), title: asString(a.title) }))
        : [],
    },
  }
}

const agentCount = (n) => `${n} ${n === 1 ? "agent" : "agents"}`

/** One checklist as text lines. Old data proves nothing about who works now, so `stale` hides it. */
export function progressLines(progress, { asOf, stale = false, completed = false } = {}) {
  const activity = progress.activity
  const active = !stale && !completed && activity?.state === "active" && activity.count > 0
  const lines = []
  if (completed && progress.claimed) {
    lines.push({ text: "Recorded cook checklist (not updated after completion)", tone: "pending" })
  }
  for (const step of progress.steps) {
    const working = step.status === "in_progress" && active
    lines.push({ text: `${working ? "▶" : STEP_MARKERS[step.status]} ${step.text}${working ? " (working)" : ""}`, tone: step.status })
    if (step.note) lines.push({ text: `    ${step.note}`, tone: step.status })
    if (!activity || completed || (step.status !== "in_progress" && step.status !== "stopped")) continue
    if (active) {
      lines.push({ text: `    ${agentCount(activity.count)} working`, tone: "in_progress" })
      for (const a of activity.agents) {
        lines.push({ text: `    ${a.title ? `${a.role}: ${a.title}` : a.role}`, tone: "in_progress" })
      }
    } else {
      const last = activity.lastAt === null ? "" : ` (last activity ${formatElapsed(activity.lastAt, asOf)} ago)`
      lines.push({
        text: `    ${!stale && activity.state === "idle" ? `No agent working right now${last}` : "Activity unknown"}`,
        tone: "pending",
      })
    }
  }
  if (progress.pr) {
    const statusLabel = formatPrStatusLabel(progress.pr, progress.prState)
    lines.push({ text: `${statusLabel}${progress.pr.url ? ` ${progress.pr.url}` : ""}`, tone: "completed" })
  }
  for (const { label, url } of progress.links ?? []) lines.push({ text: `${label} ${url}`, tone: "completed" })
  if (progress.facts.length > 0) lines.push({ text: progress.facts.join(" · "), tone: "completed" })
  if (progress.claimed && !completed) {
    lines.push({ text: "Steps written by the cook; the last one is checked.", tone: "pending" })
  }
  return lines
}

/** The one line a board card has room for: the step an order is at, and how many steps are done. */
export function currentStepLine(card, { stale = false } = {}) {
  const progressList = Array.isArray(card?.nodes)
    ? card.nodes.map((n) => n?.progress)
    : [card?.progress]
  for (const progress of progressList) {
    const step = progress?.steps.find((s) => s.status === "in_progress" || s.status === "stopped")
    if (!step) continue
    const done = progress.steps.filter((s) => s.status === "completed").length
    const working = !stale && step.status === "in_progress" && progress.activity?.state === "active" && progress.activity.count > 0
    return `${working ? "▶" : STEP_MARKERS[step.status]} ${done}/${progress.steps.length} ${step.text}`
  }
  return null
}

export function countWorkingAgents(cardsOrItems) {
  const list = cardsOrItems ?? []
  let sum = 0
  for (const entry of list) {
    if (Array.isArray(entry?.nodes)) {
      for (const n of entry.nodes) {
        if (n.progress?.activity?.state === "active" && n.progress.activity.count > 0) {
          sum += n.progress.activity.count
        }
      }
    } else if (entry?.progress?.activity?.state === "active" && entry.progress.activity.count > 0) {
      sum += entry.progress.activity.count
    }
  }
  return sum
}

export function countWaitingChecks(items) {
  return (items ?? []).filter((item) => item?.lane === "cooking" && WAIT_PHASES.has(item.phase)).length
}

export function showsBlockedFlag(card) {
  return Boolean(card.blocked) && !/fail|uncertain|block|escalat/i.test(card.stage)
}

export function normalizeNode(raw) {
  if (!isPlainObject(raw)) return null
  const lane = RAIL_COLUMNS.includes(raw.lane) ? raw.lane : undefined
  const phase = typeof raw.phase === "string" && raw.phase.length > 0 ? raw.phase : undefined
  const nodeStage = typeof raw.nodeStage === "string" && raw.nodeStage.length > 0 ? raw.nodeStage : undefined
  const dependsOn = Array.isArray(raw.dependsOn) ? raw.dependsOn.filter((d) => typeof d === "string") : undefined
  const waitingOn = Array.isArray(raw.waitingOn) ? raw.waitingOn.filter((d) => typeof d === "string") : undefined
  const dismissed = typeof raw.dismissed === "boolean" ? raw.dismissed : undefined
  const holdReason = normalizeHoldReason(raw.holdReason)
  return {
    id: asString(raw.id, "unknown"),
    station: asString(raw.station, "unknown"),
    state: asString(raw.state, "unknown"),
    progress: normalizeProgress(raw.progress),
    ...(holdReason !== undefined ? { holdReason } : {}),
    ...(lane !== undefined ? { lane } : {}),
    ...(phase !== undefined ? { phase } : {}),
    ...(nodeStage !== undefined ? { nodeStage } : {}),
    ...(dependsOn !== undefined ? { dependsOn } : {}),
    ...(waitingOn !== undefined ? { waitingOn } : {}),
    ...(dismissed !== undefined ? { dismissed } : {}),
  }
}

export function normalizeCard(raw) {
  if (!isPlainObject(raw)) return null
  const id = asString(raw.id).trim()
  if (!id) return null
  const column = RAIL_COLUMNS.includes(raw.column) ? raw.column : "orders"
  const stations = Array.isArray(raw.stations)
    ? raw.stations.filter((s) => typeof s === "string" && s.length > 0)
    : []
  const nodes = Array.isArray(raw.nodes)
    ? raw.nodes.map(normalizeNode).filter((n) => n !== null)
    : []
  const holdReason = normalizeHoldReason(raw.holdReason)
  return {
    id,
    column,
    stage: asString(raw.stage, "queued"),
    ...(typeof raw.replacedBy === "string" ? { replacedBy: raw.replacedBy } : {}),
    stations,
    agent: typeof raw.agent === "string" && raw.agent.length > 0 ? raw.agent : null,
    createdAt: asFiniteNumberOrNull(raw.createdAt),
    startedAt: asFiniteNumberOrNull(raw.startedAt),
    updatedAt: asFiniteNumberOrNull(raw.updatedAt),
    needsApproval: Boolean(raw.needsApproval),
    blocked: Boolean(raw.blocked),
    ...(holdReason !== undefined ? { holdReason } : {}),
    nodes,
  }
}

export function normalizeStationAssignment(raw) {
  if (!isPlainObject(raw)) return null
  const orderId = asString(raw.orderId).trim()
  const nodeId = asString(raw.nodeId).trim()
  const status = asString(raw.status)
  if (!orderId || !nodeId || !RAIL_ASSIGNMENT_STATUSES.includes(status)) return null
  const agent = typeof raw.agent === "string" && raw.agent.length > 0 ? raw.agent : null
  return {
    orderId,
    nodeId,
    status,
    agent,
    updatedAt: asFiniteNumberOrNull(raw.updatedAt),
    needsApproval: Boolean(raw.needsApproval),
    blocked:
      typeof raw.blocked === "boolean"
        ? raw.blocked
        : status === "failed" || status === "uncertain",
  }
}

export function normalizeStation(raw) {
  if (!isPlainObject(raw)) return null
  const id = asString(raw.id).trim()
  const status = asString(raw.status)
  if (!id || !RAIL_STATION_STATUSES.includes(status)) return null
  const active = Array.isArray(raw.active)
    ? raw.active.map(normalizeStationAssignment).filter((a) => a !== null)
    : []
  const capacity =
    typeof raw.capacity === "number" && Number.isInteger(raw.capacity) && raw.capacity >= 1
      ? raw.capacity
      : null
  const agent = typeof raw.agent === "string" && raw.agent.length > 0 ? raw.agent : null
  const supervisor = normalizeSupervisor(raw.supervisor)
  return {
    id,
    status,
    agent,
    capacity,
    activeCount: asNonNegativeInt(raw.activeCount, active.length),
    queuedCount: asNonNegativeInt(raw.queuedCount, 0),
    needsApproval: Boolean(raw.needsApproval),
    blocked: typeof raw.blocked === "boolean" ? raw.blocked : status === "blocked",
    active,
    ...(supervisor !== undefined ? { supervisor } : {}),
  }
}

const GITHUB_ISSUE_URL_RE = /^https:\/\/github\.com\/[a-z0-9][a-z0-9._-]{0,99}\/[a-z0-9][a-z0-9._-]{0,99}\/issues\/[1-9][0-9]*$/i
const GITHUB_SOURCE_RE = /^github:([a-z0-9][a-z0-9._-]{0,99}\/[a-z0-9][a-z0-9._-]{0,99})#([1-9][0-9]*)$/i
const SAFE_CODE_RE = /^[A-Za-z0-9][A-Za-z0-9_:-]{0,63}$/
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
const SAFE_DECISION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/
const SECRET_TOKEN_RE = /\b(gh[pousr]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,}|glpat-[A-Za-z0-9_-]{10,}|sk-[A-Za-z0-9_-]{10,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16}|Bearer\s+\S+)\b/gi
const SECRET_ASSIGN_RE = /\b(secret|token|password|passwd|api[_-]?key|authorization|credential|private[_-]?key)\s*[:=]\s*\S+/gi
const ABS_PATH_RE = /(^|[\s"'(\[])(\/(?:Users|home|private|var|tmp|srv|opt|etc)\/[^\s"')\]]+)/g
const HOLD_REASON_LABELS = Object.freeze({
  worktree_dirty: "Worktree dirty",
  dirty: "Worktree dirty",
  sensitive_path: "Sensitive path",
  external_pr_open: "External PR open",
  pr_open: "External PR open",
  waiting_recovery: "Waiting recovery",
  unverified_release: "Release unverified",
  slot_held: "Slot held",
  escalated: "Escalated",
  uncertain: "Waiting recovery",
  head_not_pushed: "Commits not pushed",
  redacted_reason: "Hold reason redacted",
})

function isSecretLike(value) {
  SECRET_TOKEN_RE.lastIndex = 0
  SECRET_ASSIGN_RE.lastIndex = 0
  return SECRET_TOKEN_RE.test(value) || SECRET_ASSIGN_RE.test(value)
}

function sanitizeDecisionText(value, maxLen, fallback = "") {
  if (typeof value !== "string") return fallback
  const cleaned = value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim()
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

export function normalizeHoldReason(raw) {
  if (typeof raw !== "string" || raw.length === 0) return undefined
  return SAFE_CODE_RE.test(raw) && !isSecretLike(raw) ? raw : "redacted_reason"
}

export function formatHoldReason(reason) {
  if (!reason) return ""
  return HOLD_REASON_LABELS[reason] ?? String(reason).replaceAll("_", " ")
}

export function normalizeSupervisor(raw) {
  if (!isPlainObject(raw)) return undefined
  const rawStatus = asString(raw.status)
  const status = rawStatus && rawStatus.length <= 32 && SAFE_CODE_RE.test(rawStatus) && !isSecretLike(rawStatus)
    ? rawStatus
    : "unknown"
  return {
    status,
    lastSeenAt: asFiniteNumberOrNull(raw.lastSeenAt),
    lastEventAt: asFiniteNumberOrNull(raw.lastEventAt),
    estimatedTokens: asNullableNonNegativeInt(raw.estimatedTokens),
    compactions: asNonNegativeInt(raw.compactions, 0),
    lastError: asSafeCode(raw.lastError),
    knowledgePending: asNonNegativeInt(raw.knowledgePending, 0),
  }
}

export function isSupervisorAttentionNeeded(sup) {
  if (!sup) return false
  if (sup.lastError !== null) return true
  const s = String(sup.status).toLowerCase()
  return s === "error" || s === "degraded" || s === "blocked" || s === "stopped"
}

export function normalizeDecision(raw) {
  if (!isPlainObject(raw)) return null
  const id = asString(raw.id).trim()
  if (!id || !SAFE_DECISION_ID_RE.test(id)) return null
  const stationId = typeof raw.stationId === "string" && SAFE_ID_RE.test(raw.stationId) ? raw.stationId : null
  const orderId = typeof raw.orderId === "string" && SAFE_ID_RE.test(raw.orderId) ? raw.orderId : null
  const options = []
  if (Array.isArray(raw.options)) {
    for (const opt of raw.options) {
      if (options.length >= 8) break
      if (!isPlainObject(opt) || typeof opt.id !== "string" || !SAFE_ID_RE.test(opt.id)) continue
      const description =
        typeof opt.description === "string" ? sanitizeDecisionText(opt.description, 160, "") : ""
      options.push({
        id: opt.id,
        label: sanitizeDecisionText(opt.label, 80, opt.id),
        ...(description ? { description } : {}),
        ...(opt.recommended === true ? { recommended: true } : {}),
      })
    }
  }
  return {
    id,
    stationId,
    orderId,
    question: sanitizeDecisionText(raw.question, 400, "Decision needed"),
    options,
    createdAt: asFiniteNumberOrNull(raw.createdAt),
    reason: asSafeCode(raw.reason),
  }
}

export function normalizeProgram(raw) {
  if (!isPlainObject(raw)) return null
  const rawId = asString(raw.programId).trim()
  if (!rawId) return null
  const programId = SAFE_ID_RE.test(rawId) && !isSecretLike(rawId) ? rawId : "redacted_id"
  const blueprint =
    typeof raw.blueprint === "string" && raw.blueprint.trim().length > 0
      ? SAFE_ID_RE.test(raw.blueprint.trim()) && !isSecretLike(raw.blueprint.trim())
        ? raw.blueprint.trim()
        : "redacted_id"
      : null
  const currentStageId =
    typeof raw.currentStageId === "string" && raw.currentStageId.trim().length > 0
      ? SAFE_ID_RE.test(raw.currentStageId.trim()) && !isSecretLike(raw.currentStageId.trim())
        ? raw.currentStageId.trim()
        : "redacted_id"
      : null
  return {
    programId,
    name: sanitizeDecisionText(raw.name, 160, programId),
    blueprint,
    status: asSafeCode(raw.status) ?? "unknown",
    currentStageIndex: asNonNegativeInt(raw.currentStageIndex, 0),
    totalStages: asNonNegativeInt(raw.totalStages, 0),
    currentStageId,
    pendingDecisions: asNonNegativeInt(raw.pendingDecisions, 0),
    updatedAt: asFiniteNumberOrNull(raw.updatedAt),
  }
}

export function isSafeGitHubIssueUrl(url) {
  return typeof url === "string" && url.length <= 300 && GITHUB_ISSUE_URL_RE.test(url)
}

function asNullableNonNegativeInt(value) {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null
}

function asSafeCode(value) {
  if (typeof value !== "string" || value.length === 0) return null
  return SAFE_CODE_RE.test(value) && !isSecretLike(value) ? value : "redacted_error"
}

function deriveIssueUrlFromSource(source) {
  if (!source) return null
  const match = GITHUB_SOURCE_RE.exec(source)
  if (!match) return null
  const url = `https://github.com/${match[1].toLowerCase()}/issues/${match[2]}`
  return isSafeGitHubIssueUrl(url) ? url : null
}

function normalizeAutomationSkips(raw) {
  const src = isPlainObject(raw) ? raw : {}
  return {
    pull_request: asNonNegativeInt(src.pull_request, 0),
    assigned: asNonNegativeInt(src.assigned, 0),
    label: asNonNegativeInt(src.label, 0),
    too_new: asNonNegativeInt(src.too_new, 0),
    already_tracked: asNonNegativeInt(src.already_tracked, 0),
    suppressed: asNonNegativeInt(src.suppressed, 0),
    linked_pr: asNonNegativeInt(src.linked_pr, 0),
    blocked_by: asNonNegativeInt(src.blocked_by, 0),
    milestone: asNonNegativeInt(src.milestone, 0),
  }
}

export function normalizeAutomation(raw) {
  if (!isPlainObject(raw)) return null
  const jobId = asString(raw.jobId).trim()
  if (!jobId || !SAFE_ID_RE.test(jobId)) return null
  if (raw.kind !== "agent" && raw.kind !== "deterministic") return null
  if (typeof raw.paused !== "boolean") return null
  const activeSource = typeof raw.activeSource === "string" && GITHUB_SOURCE_RE.test(raw.activeSource) ? raw.activeSource : null
  const activeIssueUrl = isSafeGitHubIssueUrl(raw.activeIssueUrl) ? raw.activeIssueUrl : deriveIssueUrlFromSource(activeSource)
  const activeOrderId = typeof raw.activeOrderId === "string" && SAFE_ID_RE.test(raw.activeOrderId) ? raw.activeOrderId : null
  const stations = Array.isArray(raw.stations)
    ? raw.stations.filter((s) => typeof s === "string" && SAFE_ID_RE.test(s)).slice(0, 64)
    : null
  const rawCounts = isPlainObject(raw.counts) ? raw.counts : null
  const counts = {
    runs: rawCounts ? asNullableNonNegativeInt(rawCounts.runs) : null,
    agents: rawCounts ? asNullableNonNegativeInt(rawCounts.agents) : null,
    skips: rawCounts ? asNullableNonNegativeInt(rawCounts.skips) : null,
  }
  const rawControls = isPlainObject(raw.controls) ? raw.controls : null
  const controls =
    rawControls &&
    typeof rawControls.available === "boolean" &&
    (rawControls.mode === "head_session" || rawControls.mode === "unavailable")
      ? {
          available: rawControls.available,
          mode: rawControls.available && rawControls.mode === "head_session" ? "head_session" : "unavailable",
          reason: asSafeCode(rawControls.reason),
        }
      : null
  const history = Array.isArray(raw.history)
    ? raw.history
        .filter(isPlainObject)
        .map((h) => {
          const at = asFiniteNumberOrNull(h.at)
          if (at === null) return null
          const source = typeof h.source === "string" && GITHUB_SOURCE_RE.test(h.source) ? h.source : null
          return {
            runId: asString(h.runId),
            at,
            status: asSafeCode(h.status) ?? "unknown",
            reason: asSafeCode(h.reason),
            orderId: typeof h.orderId === "string" && SAFE_ID_RE.test(h.orderId) ? h.orderId : null,
            source,
            issueNumber: Number.isInteger(h.issueNumber) && h.issueNumber >= 1 ? h.issueNumber : null,
            issueUrl: isSafeGitHubIssueUrl(h.issueUrl) ? h.issueUrl : deriveIssueUrlFromSource(source),
            skips: normalizeAutomationSkips(h.skips),
          }
        })
        .filter((e) => e !== null)
        .slice(0, 20)
    : []
  return {
    jobId,
    kind: raw.kind,
    paused: raw.paused,
    nextDue: asFiniteNumberOrNull(raw.nextDue),
    lastAttempt: asFiniteNumberOrNull(raw.lastAttempt),
    lastSuccess: asFiniteNumberOrNull(raw.lastSuccess),
    skipped: asNonNegativeInt(raw.skipped, 0),
    lastError: asSafeCode(raw.lastError),
    lockActive: raw.lockActive === true,
    lockState: asSafeCode(raw.lockState),
    activeOrderId,
    activeSource,
    activeIssueUrl,
    history,
    stations,
    cron: typeof raw.cron === "string" && raw.cron.length > 0 && raw.cron.length <= 256 ? raw.cron : null,
    zone: typeof raw.zone === "string" && raw.zone.length > 0 && raw.zone.length <= 100 ? raw.zone : null,
    catchupMs: asNullableNonNegativeInt(raw.catchupMs),
    repo: typeof raw.repo === "string" && raw.repo.length > 0 && raw.repo.length <= 200 ? raw.repo : null,
    counts,
    controls,
  }
}

export function deriveAutomationStatus(auto) {
  if (!auto) return "unknown"
  if (auto.paused) return "paused"
  if (auto.lockActive) return "locked"
  if (auto.lastError) return "error"
  return "active"
}

export function summarizeAutomations(automations) {
  const summary = { total: 0, active: 0, paused: 0, locked: 0, errors: 0, unknown: 0 }
  if (!Array.isArray(automations)) return summary
  summary.total = automations.length
  for (const auto of automations) {
    const status = deriveAutomationStatus(auto)
    if (status === "paused") summary.paused += 1
    else if (status === "locked") summary.locked += 1
    else if (status === "error") summary.errors += 1
    else if (status === "active") summary.active += 1
    else summary.unknown += 1
  }
  return summary
}

export function formatAutomationsTabLabel(automations) {
  if (!Array.isArray(automations)) return "Automations"
  return `Automations (${automations.length})`
}

export function formatAutomationCadence(auto) {
  if (!auto || (!auto.cron && !auto.zone && auto.catchupMs === null)) return "Unknown cadence"
  const parts = [auto.cron ?? "cron unknown", auto.zone ?? "zone unknown"]
  if (auto.catchupMs === null) parts.push("catchup unknown")
  else if (auto.catchupMs === 0) parts.push("no catchup")
  else if (auto.catchupMs % 60_000 === 0) parts.push(`catchup ${auto.catchupMs / 60_000}m`)
  else parts.push(`catchup ${Math.ceil(auto.catchupMs / 1000)}s`)
  return parts.join(" · ")
}

export function formatSkipBreakdown(skips) {
  if (!skips) return ""
  const pairs = [
    ["PR", skips.pull_request],
    ["assigned", skips.assigned],
    ["label", skips.label],
    ["too new", skips.too_new],
    ["tracked", skips.already_tracked],
    ["suppressed", skips.suppressed],
    ["linked PR", skips.linked_pr],
    ["blocked", skips.blocked_by ?? 0],
    ["milestone", skips.milestone ?? 0],
  ]
  const nonZero = pairs.filter(([, n]) => n > 0).map(([label, n]) => `${n} ${label}`)
  return nonZero.length > 0 ? nonZero.join(" · ") : "0 skips"
}

export function buildScheduleGuidance(jobId, action, controls) {
  if (!controls) {
    return {
      allowed: false,
      command: null,
      message: "Schedule controls unknown on this server snapshot — no change was made.",
    }
  }
  if (!controls.available || controls.mode !== "head_session") {
    const why =
      controls.reason === "not_head_location"
        ? "this workspace is not the Head Chef location"
        : controls.reason === "head_agent_unavailable"
          ? "head-chef agent is unavailable here"
          : "host controls are unavailable"
    return {
      allowed: false,
      command: null,
      message: `Schedule controls unavailable (${why}) — no change was made. Use a Head Chef session for "${jobId}".`,
    }
  }
  const command = `pass_schedule({ jobId: ${JSON.stringify(jobId)}, action: ${JSON.stringify(action)} })`
  return {
    allowed: true,
    command,
    message: `Requires verified Head Chef consent — no change was made. Run ${command} in Head Chef.`,
  }
}

export function clampAutomationIndex(automations, index) {
  const list = Array.isArray(automations) ? automations : []
  if (list.length === 0) return 0
  return Math.max(0, Math.min(list.length - 1, asNonNegativeInt(index, 0)))
}

export function moveAutomationIndex(automations, index, action) {
  const list = Array.isArray(automations) ? automations : []
  if (list.length === 0) return 0
  const current = clampAutomationIndex(list, index)
  if (action === "down") return Math.min(list.length - 1, current + 1)
  if (action === "up") return Math.max(0, current - 1)
  if (action === "first") return 0
  if (action === "last") return list.length - 1
  return current
}

export function normalizeSnapshot(raw) {
  if (!isPlainObject(raw)) {
    throw new Error("Invalid rail snapshot payload")
  }
  if (!Array.isArray(raw.cards)) {
    throw new Error("Invalid rail snapshot: missing cards array")
  }
  if (raw.stations !== undefined && !Array.isArray(raw.stations)) {
    throw new Error("Invalid rail snapshot: invalid stations field")
  }
  if (raw.automations !== undefined && !Array.isArray(raw.automations)) {
    throw new Error("Invalid rail snapshot: invalid automations field")
  }
  if (raw.decisions !== undefined && !Array.isArray(raw.decisions)) {
    throw new Error("Invalid rail snapshot: invalid decisions field")
  }
  if (raw.programs !== undefined && !Array.isArray(raw.programs)) {
    throw new Error("Invalid rail snapshot: invalid programs field")
  }
  const cards = raw.cards.map(normalizeCard).filter((c) => c !== null)
  const stations =
    raw.stations === undefined
      ? null
      : raw.stations.map(normalizeStation).filter((s) => s !== null)
  const automations =
    raw.automations === undefined
      ? null
      : raw.automations.map(normalizeAutomation).filter((a) => a !== null)
  const decisions =
    raw.decisions === undefined
      ? null
      : raw.decisions.map(normalizeDecision).filter((d) => d !== null).slice(0, 50)
  const programs =
    raw.programs === undefined
      ? []
      : raw.programs.map(normalizeProgram).filter((p) => p !== null).slice(0, 50)
  const rawCounts = isPlainObject(raw.counts) ? raw.counts : {}
  const fallbackCounts = { orders: 0, cooking: 0, served: 0 }
  for (const card of cards) {
    fallbackCounts[card.column] += 1
  }
  return {
    asOf: asFiniteNumberOrNull(raw.asOf) ?? Date.now(),
    settings: normalizeSettings(raw.settings),
    counts: {
      orders: asNonNegativeInt(rawCounts.orders, fallbackCounts.orders),
      cooking: asNonNegativeInt(rawCounts.cooking, fallbackCounts.cooking),
      served: asNonNegativeInt(rawCounts.served, fallbackCounts.served),
    },
    total: asNonNegativeInt(raw.total, cards.length),
    cards,
    stations,
    automations,
    decisions,
    programs,
  }
}

export function parseRailCommandInput(input) {
  const trimmed = typeof input === "string" ? input.trim().slice(0, RAIL_MAX_QUERY_LENGTH) : ""
  if (!trimmed) {
    return { query: "", offset: 0 }
  }
  if (trimmed === "*" || trimmed.toLowerCase() === "history") {
    return { query: "*", offset: 0 }
  }
  return { query: trimmed, offset: 0 }
}

export function parseRailNavigationInput(input) {
  const trimmed = typeof input === "string" ? input.trim().slice(0, RAIL_MAX_QUERY_LENGTH) : ""
  const lower = trimmed.toLowerCase()
  if (lower === "stations") {
    return { view: "stations", query: "", offset: 0 }
  }
  if (lower === "automations") {
    return { view: "automations", query: "", offset: 0 }
  }
  return { view: "board", ...parseRailCommandInput(input) }
}

export function isStationsCapped(stations) {
  return Array.isArray(stations) && stations.length >= RAIL_MAX_STATIONS
}

export function summarizeStations(stations) {
  const summary = {
    total: 0,
    cooking: 0,
    active: 0,
    idle: 0,
    queued: 0,
    held: 0,
    blocked: 0,
    needsApproval: 0,
    capped: false,
  }
  if (!Array.isArray(stations)) return summary
  summary.total = stations.length
  summary.capped = stations.length >= RAIL_MAX_STATIONS
  for (const st of stations) {
    if (!st) continue
    if (st.status === "idle") {
      summary.idle += 1
    } else {
      summary.active += 1
      if (st.status === "cooking") summary.cooking += 1
      else if (st.status === "queued") summary.queued += 1
      else if (st.status === "held") summary.held += 1
      else if (st.status === "blocked") summary.blocked += 1
    }
    if (st.needsApproval) summary.needsApproval += 1
  }
  return summary
}

export function formatStationCount(count, capped = false) {
  return `${asNonNegativeInt(count, 0)}${capped ? "+" : ""}`
}

export function formatStationsTabLabel(stations) {
  if (!Array.isArray(stations)) return "Stations"
  const s = summarizeStations(stations)
  return `Stations (${formatStationCount(s.total, s.capped)})`
}

export function formatSidebarStationLine(summary) {
  const s = summary ?? summarizeStations(null)
  if (s.total === 0) return "Pass stations: none registered"
  const suffix = s.capped ? "+" : ""
  if (s.active === 0) return `Pass stations: ${s.total}${suffix} Pass idle`
  const activePart = s.cooking > 0 ? `${s.cooking}${suffix} cooking` : `${s.active}${suffix} in Pass`
  const blockedPart = s.blocked > 0 ? ` · ${s.blocked}${suffix} blocked` : ""
  return `Pass stations: ${activePart} · ${s.idle}${suffix} Pass idle${blockedPart}`
}

export function computeScrollTopForItem({
  itemTop,
  itemHeight,
  viewportHeight,
  scrollTop = 0,
  scrollHeight = 0,
  isFirst = false,
  isLast = false,
} = {}) {
  const safeViewport = typeof viewportHeight === "number" && Number.isFinite(viewportHeight) ? viewportHeight : 0
  if (safeViewport <= 0) return 0
  const safeTop = typeof itemTop === "number" && Number.isFinite(itemTop) ? itemTop : 0
  const safeHeight = typeof itemHeight === "number" && Number.isFinite(itemHeight) && itemHeight > 0 ? itemHeight : 1
  const safeScrollTop = typeof scrollTop === "number" && Number.isFinite(scrollTop) && scrollTop > 0 ? scrollTop : 0
  const safeScrollHeight =
    typeof scrollHeight === "number" && Number.isFinite(scrollHeight) && scrollHeight > 0
      ? scrollHeight
      : Math.max(safeViewport, safeTop + safeHeight)
  const maxScroll = Math.max(0, safeScrollHeight - safeViewport)
  const clamp = (v) => Math.max(0, Math.min(maxScroll, v))
  const itemBottom = safeTop + safeHeight

  if (isFirst && safeTop <= safeScrollTop) {
    return 0
  }

  if (safeHeight >= safeViewport) {
    if (safeTop < safeScrollTop || safeTop >= safeScrollTop + safeViewport || (itemBottom > safeScrollTop + safeViewport && safeTop > safeScrollTop)) {
      return clamp(safeTop)
    }
    return clamp(safeScrollTop)
  }

  if (isLast && itemBottom > safeScrollTop + safeViewport) {
    return maxScroll
  }
  if (safeTop < safeScrollTop) {
    return clamp(safeTop)
  }
  if (itemBottom > safeScrollTop + safeViewport) {
    return clamp(itemBottom - safeViewport)
  }
  return clamp(safeScrollTop)
}

export function scrollContainerToItem(scrollbox, itemEl, { isFirst = false, isLast = false } = {}) {
  if (!scrollbox || !itemEl) return null
  const viewportHeight =
    typeof scrollbox.viewport?.height === "number" && scrollbox.viewport.height > 0
      ? scrollbox.viewport.height
      : typeof scrollbox.height === "number" && scrollbox.height > 0
        ? scrollbox.height
        : 0
  if (viewportHeight <= 0) return null

  const currentScrollTop =
    typeof scrollbox.scrollTop === "number" && Number.isFinite(scrollbox.scrollTop) && scrollbox.scrollTop > 0
      ? scrollbox.scrollTop
      : 0

  if (typeof itemEl.y !== "number" || !Number.isFinite(itemEl.y)) return null
  let itemTop
  if (typeof scrollbox.content?.y === "number" && Number.isFinite(scrollbox.content.y)) {
    itemTop = itemEl.y - scrollbox.content.y
  } else {
    const viewportY =
      typeof scrollbox.viewport?.y === "number" && Number.isFinite(scrollbox.viewport.y)
        ? scrollbox.viewport.y
        : typeof scrollbox.y === "number" && Number.isFinite(scrollbox.y)
          ? scrollbox.y
          : 0
    itemTop = currentScrollTop + (itemEl.y - viewportY)
  }

  const itemHeight =
    typeof itemEl.height === "number" && Number.isFinite(itemEl.height) && itemEl.height > 0
      ? itemEl.height
      : 1

  const scrollHeight =
    typeof scrollbox.scrollHeight === "number" && Number.isFinite(scrollbox.scrollHeight) && scrollbox.scrollHeight > 0
      ? scrollbox.scrollHeight
      : typeof scrollbox.content?.height === "number" && Number.isFinite(scrollbox.content.height) && scrollbox.content.height > 0
        ? scrollbox.content.height
        : Math.max(viewportHeight, itemTop + itemHeight)

  const nextScrollTop = computeScrollTopForItem({
    itemTop,
    itemHeight,
    viewportHeight,
    scrollTop: currentScrollTop,
    scrollHeight,
    isFirst,
    isLast,
  })

  if (nextScrollTop !== currentScrollTop) {
    if (typeof scrollbox.scrollTo === "function") {
      scrollbox.scrollTo(nextScrollTop)
    } else {
      scrollbox.scrollTop = nextScrollTop
    }
    return { scrolled: true, scrollTop: nextScrollTop }
  }
  return { scrolled: false, scrollTop: currentScrollTop }
}

export function filterStations(stations, filter = "all") {
  if (!Array.isArray(stations)) return []
  if (filter === "active") return stations.filter((s) => s && s.status !== "idle")
  if (filter === "idle") return stations.filter((s) => s && s.status === "idle")
  return stations
}

export function clampStationIndex(stations, filter, index) {
  const visible = filterStations(stations, filter)
  if (visible.length === 0) return 0
  return Math.max(0, Math.min(visible.length - 1, asNonNegativeInt(index, 0)))
}

export function moveStationIndex(stations, filter, index, action) {
  const visible = filterStations(stations, filter)
  if (visible.length === 0) return 0
  const current = clampStationIndex(stations, filter, index)
  if (action === "down") return Math.min(visible.length - 1, current + 1)
  if (action === "up") return Math.max(0, current - 1)
  if (action === "first") return 0
  if (action === "last") return visible.length - 1
  return current
}

export function formatCapacity(station) {
  if (!station) return "Pass cap unknown"
  if (station.capacity === null || station.capacity === undefined) {
    return station.activeCount > 0
      ? `${station.activeCount} Pass slot${station.activeCount === 1 ? "" : "s"} · cap unknown`
      : "Pass cap unknown"
  }
  const full = station.activeCount >= station.capacity ? " FULL" : ""
  return `Pass slots ${station.activeCount}/${station.capacity}${full}`
}

export function formatCapacityPips(station) {
  if (!station || station.capacity === null || station.capacity === undefined) return ""
  if (station.capacity < 1 || station.capacity > 8) return ""
  const filled = Math.max(0, Math.min(station.activeCount, station.capacity))
  return "●".repeat(filled) + "○".repeat(station.capacity - filled)
}

export function formatFreshness(asOfMs, nowMs = Date.now()) {
  if (typeof asOfMs !== "number" || !Number.isFinite(asOfMs)) return "Updated unknown"
  const deltaSec = Math.max(0, Math.floor((nowMs - asOfMs) / 1000))
  if (deltaSec < 5) return "Updated just now"
  if (deltaSec < 60) return `Updated ${deltaSec}s ago`
  const mins = Math.floor(deltaSec / 60)
  if (mins < 60) return `Updated ${mins}m ago`
  const hours = Math.floor(mins / 60)
  return `Updated ${hours}h ago`
}

export function getQueryMode(query) {
  if (!query) return "live"
  if (query === "*") return "history"
  return "search"
}

export function getPaginationInfo(offset, total, cardCount, pageSize = RAIL_PAGE_SIZE) {
  const safePageSize = Math.max(1, asNonNegativeInt(pageSize, RAIL_PAGE_SIZE))
  const safeTotal = asNonNegativeInt(total, 0)
  const safeOffset = asNonNegativeInt(offset, 0)
  const safeCardCount = asNonNegativeInt(cardCount, 0)
  const page = Math.floor(safeOffset / safePageSize) + 1
  const totalPages = Math.max(1, Math.ceil(safeTotal / safePageSize))
  const start = safeTotal === 0 || safeCardCount === 0 ? 0 : safeOffset + 1
  const end =
    safeTotal === 0 || safeCardCount === 0
      ? 0
      : Math.min(safeTotal, safeOffset + safeCardCount)
  const hasPrev = safeOffset > 0
  const hasNext = safeOffset + safePageSize < safeTotal
  return {
    page,
    totalPages,
    start,
    end,
    hasPrev,
    hasNext,
    prevOffset: Math.max(0, safeOffset - safePageSize),
    nextOffset: hasNext ? safeOffset + safePageSize : safeOffset,
  }
}

export function groupCardsByColumn(cards) {
  const grouped = { orders: [], cooking: [], served: [] }
  if (!Array.isArray(cards)) return grouped
  for (const card of cards) {
    const col = card?.lane ?? card?.column
    if (card && grouped[col]) {
      grouped[col].push(card)
    }
  }
  return grouped
}

export function groupItemsByLane(items) {
  const grouped = { orders: [], cooking: [], served: [] }
  if (!Array.isArray(items)) return grouped
  for (const item of items) {
    if (item && grouped[item.lane]) {
      grouped[item.lane].push(item)
    }
  }
  return grouped
}

export function countApprovalsAndBlocked(cards) {
  let approvals = 0
  let blocked = 0
  if (!Array.isArray(cards)) return { approvals, blocked }
  for (const card of cards) {
    if (card?.needsApproval) approvals += 1
    if (card?.blocked) blocked += 1
  }
  return { approvals, blocked }
}

export function isPaginatedSnapshot(snapshot, offset = 0) {
  if (!snapshot || !Array.isArray(snapshot.cards)) return false
  const safeOffset = asNonNegativeInt(offset, 0)
  return safeOffset > 0 || snapshot.total > snapshot.cards.length
}

export function getStaleThresholdMs(settings) {
  const sec = settings?.autoRefreshSeconds
  if (typeof sec !== "number" || !Number.isFinite(sec) || sec <= 0) {
    return null
  }
  return Math.max(sec * 2, sec + 15) * 1000
}

export function getStaleState({ snapshot, lastSuccessAt = null, error = null, nowMs = Date.now() } = {}) {
  if (!snapshot) {
    return { stale: false, reason: null, lastSuccessAt: asFiniteNumberOrNull(lastSuccessAt) }
  }
  const refTime = asFiniteNumberOrNull(lastSuccessAt) ?? asFiniteNumberOrNull(snapshot.asOf)
  if (error) {
    return { stale: true, reason: "error", lastSuccessAt: refTime }
  }
  const thresholdMs = getStaleThresholdMs(snapshot.settings)
  if (thresholdMs !== null && refTime !== null && nowMs - refTime > thresholdMs) {
    return { stale: true, reason: "delayed", lastSuccessAt: refTime }
  }
  return { stale: false, reason: null, lastSuccessAt: refTime }
}

export function getResponsiveLayout(width) {
  const safeWidth = typeof width === "number" && Number.isFinite(width) && width > 0 ? Math.floor(width) : 80
  if (safeWidth >= 100) {
    return {
      mode: "wide",
      columnCount: 3,
      columnWidth: Math.max(28, Math.floor((safeWidth - 8) / 3)),
      showCompactMeta: false,
    }
  }
  if (safeWidth >= 68) {
    return {
      mode: "medium",
      columnCount: 3,
      columnWidth: Math.max(20, Math.floor((safeWidth - 6) / 3)),
      showCompactMeta: true,
    }
  }
  return {
    mode: "narrow",
    columnCount: 1,
    columnWidth: Math.max(20, safeWidth - 4),
    showCompactMeta: safeWidth < 46,
  }
}

export function createInitialSelection() {
  return {
    column: "orders",
    index: 0,
    detailCardId: null,
  }
}

export function findCardById(cards, cardId) {
  if (!cardId || !Array.isArray(cards)) return null
  return cards.find((c) => c?.id === cardId || c?.key === cardId) ?? null
}

export function findTaskItemByKey(items, itemKey) {
  if (!itemKey || !Array.isArray(items)) return null
  return items.find((item) => item?.key === itemKey || item?.orderId === itemKey) ?? null
}

export function getSelectedCard(columnsMap, selection) {
  const col = RAIL_COLUMNS.includes(selection?.column) ? selection.column : "orders"
  const list = columnsMap?.[col] ?? []
  if (list.length === 0) return null
  const idx = Math.max(0, Math.min(list.length - 1, asNonNegativeInt(selection?.index, 0)))
  return list[idx] ?? null
}

const entryId = (c) => c?.key ?? c?.id

const matchesEntry = (c, id) => entryId(c) === id || c?.id === id || c?.orderId === id

export function clampSelection(columnsMap, selection) {
  const col = RAIL_COLUMNS.includes(selection?.column) ? selection.column : "orders"
  const list = columnsMap?.[col] ?? []
  const maxIndex = Math.max(0, list.length - 1)
  const index = list.length === 0 ? 0 : Math.max(0, Math.min(maxIndex, asNonNegativeInt(selection?.index, 0)))
  let detailCardId = selection?.detailCardId ?? null
  if (detailCardId) {
    const allCards = [
      ...(columnsMap?.orders ?? []),
      ...(columnsMap?.cooking ?? []),
      ...(columnsMap?.served ?? []),
    ]
    if (!allCards.some((c) => matchesEntry(c, detailCardId))) {
      detailCardId = null
    }
  }
  return { column: col, index, detailCardId }
}

export function selectCardById(columnsMap, selection, cardId, { openDetail = false } = {}) {
  if (!cardId || typeof cardId !== "string") {
    return clampSelection(columnsMap, selection)
  }
  for (const col of RAIL_COLUMNS) {
    const list = columnsMap?.[col] ?? []
    const idx = list.findIndex((c) => matchesEntry(c, cardId))
    if (idx >= 0) {
      return {
        column: col,
        index: idx,
        detailCardId: openDetail ? cardId : null,
      }
    }
  }
  return clampSelection(columnsMap, selection)
}

export function moveSelection(columnsMap, selection, action) {
  const current = clampSelection(columnsMap, selection)
  const colIdx = RAIL_COLUMNS.indexOf(current.column)

  if (action === "closeDetail") {
    return { ...current, detailCardId: null }
  }
  if (action === "openDetail") {
    const card = getSelectedCard(columnsMap, current)
    if (!card) return current
    return { ...current, detailCardId: entryId(card) }
  }

  // While detail view is open, ignore board navigation actions
  if (current.detailCardId) {
    return current
  }

  if (action === "left") {
    const nextCol = RAIL_COLUMNS[(colIdx + RAIL_COLUMNS.length - 1) % RAIL_COLUMNS.length]
    return clampSelection(columnsMap, { ...current, column: nextCol })
  }
  if (action === "right") {
    const nextCol = RAIL_COLUMNS[(colIdx + 1) % RAIL_COLUMNS.length]
    return clampSelection(columnsMap, { ...current, column: nextCol })
  }
  if (action === "column:orders" || action === "column:cooking" || action === "column:served") {
    const targetCol = action.slice("column:".length)
    return clampSelection(columnsMap, { ...current, column: targetCol })
  }

  const list = columnsMap?.[current.column] ?? []
  if (list.length === 0) {
    return { ...current, index: 0 }
  }

  if (action === "down") {
    return { ...current, index: Math.min(list.length - 1, current.index + 1) }
  }
  if (action === "up") {
    return { ...current, index: Math.max(0, current.index - 1) }
  }
  if (action === "first") {
    return { ...current, index: 0 }
  }
  if (action === "last") {
    return { ...current, index: list.length - 1 }
  }
  return current
}

export function formatElapsed(timestampMs, nowMs = Date.now()) {
  if (typeof timestampMs !== "number" || !Number.isFinite(timestampMs)) return "—"
  const diffSec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000))
  if (diffSec < 60) return "<1m"
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return `${diffMin}m`
  const hours = Math.floor(diffMin / 60)
  const mins = diffMin % 60
  if (hours < 24) {
    return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`
  }
  const days = Math.floor(hours / 24)
  const remHours = hours % 24
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`
}

export function isQuietAssignment(assignment, asOfMs) {
  return (
    assignment?.status === "running" &&
    assignment.updatedAt !== null &&
    asOfMs - assignment.updatedAt >= RAIL_QUIET_MS
  )
}

export function formatAssignmentStatus(assignment, asOfMs) {
  if (isQuietAssignment(assignment, asOfMs)) {
    return `Running, no news for ${formatElapsed(assignment.updatedAt, asOfMs)}`
  }
  return ASSIGNMENT_STATUS_LABELS[assignment.status] ?? assignment.status
}

export function formatTimestamp(timestampMs) {
  if (typeof timestampMs !== "number" || !Number.isFinite(timestampMs)) return "—"
  try {
    return new Date(timestampMs).toISOString().replace("T", " ").slice(0, 19) + "Z"
  } catch {
    return "—"
  }
}

export function truncateText(text, maxLen) {
  const str = String(text ?? "")
  const limit = Math.max(1, asNonNegativeInt(maxLen, 20))
  if (str.length <= limit) return str
  if (limit === 1) return "…"
  return str.slice(0, limit - 1) + "…"
}

export function formatRpcError(error) {
  if (!error) return "Unable to load Rail snapshot"
  if (typeof error === "string") return truncateText(error.split("\n")[0], 120)
  const type = typeof error.type === "string" ? error.type : ""
  if (type === "policy_denied") {
    return "Escoffier Rail is disabled by policy for this location"
  }
  if (type === "unavailable" || type === "rpc.unavailable" || type === "rpc.method_not_found") {
    return "Escoffier Rail service is unavailable for this location"
  }
  if (type === "invalid_input" || type === "rpc.invalid_input") {
    return "Invalid Rail query or page offset"
  }
  if (type === "rpc.invalid_output") {
    return "Escoffier Rail returned an incompatible response"
  }
  const msg = typeof error.message === "string" ? error.message.trim() : ""
  if (msg) {
    return truncateText(msg.split("\n")[0], 120)
  }
  return "Unable to load Rail snapshot"
}

export function resolveRailTheme(theme) {
  const t = theme ?? {}
  return {
    textBase: t.text?.base,
    textMuted: t.text?.muted ?? t.text?.base,
    textFaint: t.text?.faint ?? t.text?.muted ?? t.text?.base,
    textSelection: t.text?.selection ?? t.text?.action?.primary?.focused ?? t.text?.base,
    accent: t.text?.action?.primary?.base ?? t.hue?.accent?.[400] ?? t.text?.base,
    warning: t.text?.feedback?.warning?.base ?? t.hue?.orange?.[400] ?? t.text?.base,
    warningBg: t.background?.feedback?.warning?.base ?? t.background?.raised?.high,
    error: t.text?.feedback?.error?.base ?? t.hue?.red?.[400] ?? t.text?.base,
    errorBg: t.background?.feedback?.error?.base ?? t.background?.raised?.high,
    success: t.text?.feedback?.success?.base ?? t.hue?.green?.[400] ?? t.text?.base,
    info: t.text?.feedback?.info?.base ?? t.hue?.blue?.[400] ?? t.text?.base,
    bgBase: t.background?.base,
    bgRaised: t.background?.raised?.base ?? t.background?.base,
    bgRaisedHigh: t.background?.raised?.high ?? t.background?.raised?.base ?? t.background?.base,
    bgSelection: t.background?.selection ?? t.background?.raised?.high,
    border: t.border?.base ?? t.text?.faint,
  }
}
