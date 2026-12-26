import { attemptKey, githubIssue, plainText, pullRequest } from "../rail/progress.js"
import { bindingKey, nodeBindingKey } from "../pass/validate.js"
import { readBoardReadOnly, resolveBoardTicketSource } from "./board.js"
import { onRailChanged } from "./worker.js"
import {
  FORGE_REPO_RE,
  GITHUB_SOURCE_RE,
  HEAD_AGENT_ID,
  PROGRAM_SPACE,
  STATION_AGENT_ID,
  buildTicket,
  hasExactKeys,
  isAdminSource,
  isBuildSource,
  isPlainObject,
  isSafeId,
  sanitizeSlug,
} from "./constants.js"
import { loadAndIntersectPolicy, safeRealpath, validateRailOptions } from "./policy.js"
import {
  RAIL_ASSIGNMENT_STATUSES,
  RAIL_MAX_QUERY_LENGTH,
  RAIL_MAX_STATIONS,
  RAIL_MAX_STATION_ACTIVE,
  RAIL_PAGE_SIZE,
  RAIL_PUBLIC_ROLES,
  RAIL_STATION_STATUSES,
  RailRpc,
} from "../rail/rpc.js"

const INPUT_KEYS = ["query", "offset"]
const OUTPUT_KEYS = ["asOf", "settings", "counts", "total", "cards", "stations"]
const SETTINGS_KEYS = [
  "servedRetentionHours",
  "autoRefreshSeconds",
  "showAgent",
  "showElapsedTime",
  "highlightApprovals",
]
const COUNTS_KEYS = ["orders", "cooking", "served"]
const CARD_KEYS = [
  "id",
  "column",
  "stage",
  "stations",
  "agent",
  "createdAt",
  "updatedAt",
  "needsApproval",
  "blocked",
  "nodes",
]
const NODE_KEYS = ["id", "station", "state"]
const PROGRESS_KEYS = ["claimed", "steps", "facts", "title", "pr", "activity"]
const PR_STATE_KEYS = ["state", "checkedAt", "source", "stale"]
const VALID_PR_STATES = new Set(["open", "merged", "closed", "unknown"])
const VALID_PR_SOURCES = new Set(["forge", "cache", "unavailable"])
const STEP_STATES = new Set(["pending", "in_progress", "completed", "stopped"])
const ACTIVITY_STATES = new Set(["active", "idle", "unknown"])
const MAX_LISTED_AGENTS = 8
const STATION_KEYS = [
  "id",
  "status",
  "agent",
  "capacity",
  "activeCount",
  "queuedCount",
  "needsApproval",
  "blocked",
  "active",
]
const ASSIGNMENT_KEYS = [
  "orderId",
  "nodeId",
  "status",
  "agent",
  "updatedAt",
  "needsApproval",
  "blocked",
]
const VALID_COLUMNS = new Set(["orders", "cooking", "served"])
const VALID_STATION_STATUSES = new Set(RAIL_STATION_STATUSES)
const VALID_ASSIGNMENT_STATUSES = new Set(RAIL_ASSIGNMENT_STATUSES)
const VALID_PUBLIC_ROLES = new Set(RAIL_PUBLIC_ROLES)
const AUTOMATION_KEYS = [
  "jobId",
  "kind",
  "paused",
  "nextDue",
  "lastAttempt",
  "lastSuccess",
  "skipped",
  "lastError",
  "lockActive",
  "lockState",
  "activeOrderId",
  "activeSource",
  "history",
]
const AUTOMATION_HISTORY_KEYS = [
  "runId",
  "at",
  "status",
  "reason",
  "orderId",
  "source",
  "issueNumber",
  "skips",
]
const SKIP_KEYS = [
  "pull_request",
  "assigned",
  "label",
  "too_new",
  "already_tracked",
  "suppressed",
  "linked_pr",
  "blocked_by",
  "milestone",
]
const VALID_JOB_KINDS = new Set(["agent", "deterministic"])
const VALID_CONTROL_MODES = new Set(["head_session", "unavailable"])
const AUTOMATION_COUNT_KEYS = ["runs", "agents", "skips"]
const AUTOMATION_CONTROL_KEYS = ["available", "mode", "reason"]
const SAFE_REASON_CODE_RE = /^[A-Za-z0-9][A-Za-z0-9_:-]{0,63}$/
const SAFE_RUN_ID_RE = /^[A-Za-z0-9:._-]{1,160}$/
const SAFE_DECISION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/
const SECRET_TOKEN_RE = /\b(gh[pousr]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,}|glpat-[A-Za-z0-9_-]{10,}|sk-[A-Za-z0-9_-]{10,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16}|Bearer\s+\S+)\b/gi
const SECRET_ASSIGN_RE = /\b(secret|token|password|passwd|api[_-]?key|authorization|credential|private[_-]?key)\s*[:=]\s*\S+/gi
const ABS_PATH_RE = /(^|[\s"'(\[])(\/(?:Users|home|private|var|tmp|srv|opt|etc)\/[^\s"')\]]+)/g
const SUPERVISOR_KEYS = [
  "status",
  "lastSeenAt",
  "lastEventAt",
  "estimatedTokens",
  "compactions",
  "lastError",
  "knowledgePending",
]
const DECISION_KEYS = ["id", "stationId", "orderId", "question", "options", "createdAt", "reason"]
const DECISION_OPTION_KEYS = new Set(["id", "label", "description", "recommended"])
const MAX_DECISIONS = 50
const MAX_DECISION_OPTIONS = 8
const MAX_DECISION_QUESTION_LEN = 400
const MAX_DECISION_OPTION_DESC_LEN = 160
const PROGRAM_KEYS = [
  "programId",
  "name",
  "blueprint",
  "status",
  "currentStageIndex",
  "totalStages",
  "currentStageId",
  "pendingDecisions",
  "updatedAt",
]
const MAX_PROGRAMS = 50
const MAX_PROGRAM_NAME_LEN = 160
const SAFE_GITHUB_ISSUE_URL_RE = /^https:\/\/github\.com\/([a-z0-9][a-z0-9._-]{0,99}\/[a-z0-9][a-z0-9._-]{0,99})\/issues\/([1-9][0-9]*)$/i

function isSecretLike(value) {
  SECRET_TOKEN_RE.lastIndex = 0
  SECRET_ASSIGN_RE.lastIndex = 0
  return SECRET_TOKEN_RE.test(value) || SECRET_ASSIGN_RE.test(value)
}

function redactCode(value) {
  if (value === null || value === undefined) return null
  if (typeof value !== "string" || value.length === 0) return null
  return SAFE_REASON_CODE_RE.test(value) && !isSecretLike(value) ? value : "redacted_error"
}

function sanitizeHoldReason(raw) {
  if (raw === null) return null
  if (typeof raw !== "string") return undefined
  if (raw.length === 0) return null
  return SAFE_REASON_CODE_RE.test(raw) && !isSecretLike(raw) ? raw : "redacted_reason"
}

function sanitizeSupervisor(raw) {
  if (!hasExactKeys(raw, SUPERVISOR_KEYS)) return null
  if (typeof raw.status !== "string" || raw.status.length === 0 || raw.status.length > 32) return null
  if (!isNullableFiniteNumber(raw.lastSeenAt) || !isNullableFiniteNumber(raw.lastEventAt)) return null
  if (!isNullableNonNegativeInt(raw.estimatedTokens)) return null
  if (!isNonNegativeInt(raw.compactions) || !isNonNegativeInt(raw.knowledgePending)) return null
  if (raw.lastError !== null && typeof raw.lastError !== "string") return null
  const status = SAFE_REASON_CODE_RE.test(raw.status) && !isSecretLike(raw.status) ? raw.status : "unknown"
  return {
    status,
    lastSeenAt: raw.lastSeenAt,
    lastEventAt: raw.lastEventAt,
    estimatedTokens: raw.estimatedTokens,
    compactions: raw.compactions,
    lastError: redactCode(raw.lastError),
    knowledgePending: raw.knowledgePending,
  }
}

function sanitizeDecisionText(value, maxLen) {
  const cleaned = value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim()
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

function sanitizeDecisions(raw) {
  if (!Array.isArray(raw) || raw.length > MAX_DECISIONS) return null
  const out = []
  for (const item of raw) {
    if (!isPlainObject(item)) return null
    const { category, source, ...rest } = item
    if (!hasExactKeys(rest, DECISION_KEYS)) return null
    if (category !== undefined && !["security", "product-purpose", "uncategorized"].includes(category)) return null
    if (source !== undefined && !["program", "question", "generated"].includes(source)) return null
    if (typeof item.id !== "string" || !SAFE_DECISION_ID_RE.test(item.id)) return null
    if (item.stationId !== null && (typeof item.stationId !== "string" || !isSafeId(item.stationId))) return null
    if (item.orderId !== null && (typeof item.orderId !== "string" || !isSafeId(item.orderId))) return null
    if (typeof item.question !== "string" || item.question.length > MAX_DECISION_QUESTION_LEN) return null
    if (!Array.isArray(item.options) || item.options.length > MAX_DECISION_OPTIONS) return null
    if (!isNullableFiniteNumber(item.createdAt)) return null
    if (item.reason !== null && typeof item.reason !== "string") return null

    const options = []
    for (const opt of item.options) {
      if (!isPlainObject(opt)) return null
      for (const k of Object.keys(opt)) {
        if (!DECISION_OPTION_KEYS.has(k)) return null
      }
      if (typeof opt.id !== "string" || !isSafeId(opt.id)) return null
      if (typeof opt.label !== "string" || opt.label.length > 80) return null
      if (opt.description !== undefined && (typeof opt.description !== "string" || opt.description.length > MAX_DECISION_OPTION_DESC_LEN)) return null
      if (opt.recommended !== undefined && typeof opt.recommended !== "boolean") return null
      const description = typeof opt.description === "string" ? sanitizeDecisionText(opt.description, MAX_DECISION_OPTION_DESC_LEN) : ""
      options.push({
        id: opt.id,
        label: sanitizeDecisionText(opt.label, 80),
        ...(description ? { description } : {}),
        ...(opt.recommended === true ? { recommended: true } : {}),
      })
    }

    out.push({
      id: item.id,
      stationId: item.stationId,
      orderId: item.orderId,
      ...(category !== undefined ? { category } : {}),
      ...(source !== undefined ? { source } : {}),
      question: sanitizeDecisionText(item.question, MAX_DECISION_QUESTION_LEN),
      options,
      createdAt: item.createdAt,
      reason: item.reason === null ? null : redactCode(item.reason),
    })
  }
  return out
}

function redactProgramId(value) {
  if (typeof value !== "string" || value.length === 0) return "unknown"
  return isSafeId(value) && !isSecretLike(value) ? value : "redacted_id"
}

function redactNullableProgramId(value) {
  if (value === null || value === undefined) return null
  if (typeof value !== "string" || value.length === 0) return null
  return isSafeId(value) && !isSecretLike(value) ? value : "redacted_id"
}

function redactProgramStatus(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 32) return "unknown"
  return SAFE_REASON_CODE_RE.test(value) && !isSecretLike(value) ? value : "unknown"
}

function sanitizePrograms(raw) {
  if (!Array.isArray(raw) || raw.length > MAX_PROGRAMS) return null
  const out = []
  for (const item of raw) {
    if (!hasExactKeys(item, PROGRAM_KEYS)) return null
    if (typeof item.programId !== "string" || typeof item.name !== "string" || typeof item.status !== "string") {
      return null
    }
    if (item.blueprint !== null && typeof item.blueprint !== "string") return null
    if (item.currentStageId !== null && typeof item.currentStageId !== "string") return null
    if (!isNonNegativeInt(item.currentStageIndex) || !isNonNegativeInt(item.totalStages)) return null
    if (!isNonNegativeInt(item.pendingDecisions) || !isNullableFiniteNumber(item.updatedAt)) return null

    const cleanName = sanitizeDecisionText(item.name, MAX_PROGRAM_NAME_LEN)
    out.push({
      programId: redactProgramId(item.programId),
      name: cleanName || "program",
      blueprint: redactNullableProgramId(item.blueprint),
      status: redactProgramStatus(item.status),
      currentStageIndex: item.currentStageIndex,
      totalStages: item.totalStages,
      currentStageId: redactNullableProgramId(item.currentStageId),
      pendingDecisions: item.pendingDecisions,
      updatedAt: item.updatedAt,
    })
  }
  return out
}

export function collectRailPrograms({ snap }) {
  const records = Array.isArray(snap?.records) ? snap.records : []
  const pendingByProgram = new Map()
  for (const rec of records) {
    if (rec?.space !== "decision" || typeof rec?.key !== "string") continue
    if (rec.data?.kind !== "human_decision" || rec.data?.status !== "pending") continue
    if (!rec.key.startsWith("prg:")) continue
    const rest = rec.key.slice(4)
    const sep = rest.indexOf(":")
    if (sep <= 0) continue
    const prgId = rest.slice(0, sep)
    pendingByProgram.set(prgId, (pendingByProgram.get(prgId) ?? 0) + 1)
  }

  const out = []
  for (const rec of records) {
    if (rec?.space !== PROGRAM_SPACE || !isPlainObject(rec?.data)) continue
    const data = rec.data
    const rawId = typeof data.id === "string" && data.id.length > 0 ? data.id : rec.key
    const stages = Array.isArray(data.stages) ? data.stages : []
    const totalStages = stages.length > 0 ? stages.length : isNonNegativeInt(data.totalStages) ? data.totalStages : 0
    const currentStageIndex = isNonNegativeInt(data.currentStageIndex) ? data.currentStageIndex : 0
    const rawStageId = stages[currentStageIndex]?.id ?? data.currentStageId ?? null
    const rawName = typeof data.name === "string" ? data.name : typeof data.title === "string" ? data.title : String(rawId ?? "program")
    const cleanName = sanitizeDecisionText(rawName, MAX_PROGRAM_NAME_LEN)
    const lookupKey = typeof rawId === "string" ? rawId : String(rec.key ?? "")

    out.push({
      programId: redactProgramId(rawId),
      name: cleanName || "program",
      blueprint: redactNullableProgramId(data.blueprint ?? data.blueprintId ?? null),
      status: redactProgramStatus(data.status),
      currentStageIndex,
      totalStages,
      currentStageId: redactNullableProgramId(rawStageId),
      pendingDecisions: pendingByProgram.get(lookupKey) ?? 0,
      updatedAt: isNullableFiniteNumber(data.updatedAt) ? data.updatedAt : null,
    })
  }

  out.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || (a.programId < b.programId ? -1 : a.programId > b.programId ? 1 : 0))
  return out.slice(0, MAX_PROGRAMS)
}

function sanitizeOrderId(value) {
  return typeof value === "string" && isSafeId(value) ? value : null
}

function sanitizeGithubSource(value) {
  return typeof value === "string" && value.length <= 200 && GITHUB_SOURCE_RE.test(value) ? value : null
}

function deriveGitHubIssueUrl(source) {
  const safe = sanitizeGithubSource(source)
  if (!safe) return null
  const match = GITHUB_SOURCE_RE.exec(safe)
  if (!match) return null
  const repo = match[1].toLowerCase()
  const num = match[2]
  if (!FORGE_REPO_RE.test(repo)) return null
  const url = `https://github.com/${repo}/issues/${num}`
  return url.length <= 300 ? url : null
}

function sanitizeGitHubIssueUrl(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 300) return null
  const match = SAFE_GITHUB_ISSUE_URL_RE.exec(value)
  if (!match || !FORGE_REPO_RE.test(match[1])) return null
  return `https://github.com/${match[1].toLowerCase()}/issues/${match[2]}`
}

function sanitizeRepo(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 200) return null
  return FORGE_REPO_RE.test(value) ? value.toLowerCase() : null
}

function resolveJobRepo(stationIds, policy) {
  if (!Array.isArray(stationIds) || stationIds.length === 0 || !policy?.stationsById) return null
  let shared = null
  for (const sid of stationIds) {
    const repo = sanitizeRepo(policy.stationsById.get(sid)?.forgeRepo)
    if (!repo) return null
    if (shared === null) shared = repo
    else if (shared !== repo) return null
  }
  return shared
}

function sanitizeRunId(value) {
  return typeof value === "string" && SAFE_RUN_ID_RE.test(value) ? value : ""
}

function sanitizeSkips(raw) {
  if (!isPlainObject(raw)) return null
  const out = {}
  for (const key of SKIP_KEYS) {
    const val = raw[key] ?? 0
    if (!isNonNegativeInt(val)) return null
    out[key] = val
  }
  return Object.keys(raw).every((k) => SKIP_KEYS.includes(k)) ? out : null
}

function isNullableNonNegativeInt(value) {
  return value === null || isNonNegativeInt(value)
}

function sanitizeAutomationCounts(raw) {
  if (!hasExactKeys(raw, AUTOMATION_COUNT_KEYS)) return null
  if (
    !isNullableNonNegativeInt(raw.runs) ||
    !isNullableNonNegativeInt(raw.agents) ||
    !isNullableNonNegativeInt(raw.skips)
  ) return null
  return { runs: raw.runs, agents: raw.agents, skips: raw.skips }
}

function sanitizeAutomationControls(raw) {
  if (!hasExactKeys(raw, AUTOMATION_CONTROL_KEYS)) return null
  if (typeof raw.available !== "boolean") return null
  if (!VALID_CONTROL_MODES.has(raw.mode)) return null
  if (raw.available ? raw.mode !== "head_session" : raw.mode !== "unavailable") return null
  if (raw.reason !== null && typeof raw.reason !== "string") return null
  return {
    available: raw.available,
    mode: raw.mode,
    reason: redactCode(raw.reason),
  }
}

function sanitizeAutomations(raw) {
  if (!Array.isArray(raw)) return null
  const out = []
  for (const item of raw) {
    if (!isPlainObject(item)) return null
    const {
      stations: rawStations,
      cron: rawCron,
      zone: rawZone,
      catchupMs: rawCatchupMs,
      repo: rawRepo,
      activeIssueUrl: rawActiveIssueUrl,
      counts: rawCounts,
      controls: rawControls,
      ...itemRest
    } = item
    if (!hasExactKeys(itemRest, AUTOMATION_KEYS)) return null
    if (typeof item.jobId !== "string" || !isSafeId(item.jobId)) return null
    if (!VALID_JOB_KINDS.has(item.kind)) return null
    if (typeof item.paused !== "boolean") return null
    if (
      !isNullableFiniteNumber(item.nextDue) ||
      !isNullableFiniteNumber(item.lastAttempt) ||
      !isNullableFiniteNumber(item.lastSuccess)
    ) return null
    if (!isNonNegativeInt(item.skipped)) return null
    if (item.lastError !== null && typeof item.lastError !== "string") return null
    if (typeof item.lockActive !== "boolean") return null
    if (
      !isNullableString(item.lockState) ||
      !isNullableString(item.activeOrderId) ||
      !isNullableString(item.activeSource)
    ) return null
    if (!Array.isArray(item.history) || item.history.length > 20) return null

    const optional = {}
    if (rawStations !== undefined) {
      if (!Array.isArray(rawStations) || rawStations.length > 64 || !rawStations.every((s) => isSafeId(s))) return null
      optional.stations = [...rawStations]
    }
    if (rawCron !== undefined) {
      if (rawCron !== null && (typeof rawCron !== "string" || rawCron.length === 0 || rawCron.length > 256)) return null
      optional.cron = rawCron
    }
    if (rawZone !== undefined) {
      if (rawZone !== null && (typeof rawZone !== "string" || rawZone.length === 0 || rawZone.length > 100)) return null
      optional.zone = rawZone
    }
    if (rawCatchupMs !== undefined) {
      if (!isNullableNonNegativeInt(rawCatchupMs)) return null
      optional.catchupMs = rawCatchupMs
    }
    if (rawRepo !== undefined) {
      if (rawRepo !== null && typeof rawRepo !== "string") return null
      optional.repo = rawRepo === null ? null : sanitizeRepo(rawRepo)
    }
    if (rawActiveIssueUrl !== undefined) {
      if (rawActiveIssueUrl !== null && typeof rawActiveIssueUrl !== "string") return null
      optional.activeIssueUrl = rawActiveIssueUrl === null ? null : sanitizeGitHubIssueUrl(rawActiveIssueUrl)
    }
    if (rawCounts !== undefined) {
      const counts = sanitizeAutomationCounts(rawCounts)
      if (!counts) return null
      optional.counts = counts
    }
    if (rawControls !== undefined) {
      const controls = sanitizeAutomationControls(rawControls)
      if (!controls) return null
      optional.controls = controls
    }

    const history = []
    for (const h of item.history) {
      if (!isPlainObject(h)) return null
      const { issueUrl: rawIssueUrl, ...hRest } = h
      if (!hasExactKeys(hRest, AUTOMATION_HISTORY_KEYS)) return null
      if (typeof h.runId !== "string" || typeof h.at !== "number" || !Number.isFinite(h.at)) return null
      if (typeof h.status !== "string" || (h.reason !== null && typeof h.reason !== "string")) return null
      if (!isNullableString(h.orderId) || !isNullableString(h.source)) return null
      if (h.issueNumber !== null && (!Number.isInteger(h.issueNumber) || h.issueNumber < 1)) return null
      if (rawIssueUrl !== undefined && rawIssueUrl !== null && typeof rawIssueUrl !== "string") return null
      const skips = sanitizeSkips(h.skips)
      if (!skips) return null
      history.push({
        runId: sanitizeRunId(h.runId),
        at: h.at,
        status: SAFE_REASON_CODE_RE.test(h.status) ? h.status : "unknown",
        reason: redactCode(h.reason),
        orderId: sanitizeOrderId(h.orderId),
        source: sanitizeGithubSource(h.source),
        issueNumber: h.issueNumber,
        ...(rawIssueUrl === undefined ? {} : { issueUrl: rawIssueUrl === null ? null : sanitizeGitHubIssueUrl(rawIssueUrl) }),
        skips,
      })
    }
    out.push({
      jobId: item.jobId,
      kind: item.kind,
      paused: item.paused,
      nextDue: item.nextDue,
      lastAttempt: item.lastAttempt,
      lastSuccess: item.lastSuccess,
      skipped: item.skipped,
      lastError: redactCode(item.lastError),
      lockActive: item.lockActive,
      lockState: item.lockState === null ? null : redactCode(item.lockState),
      activeOrderId: sanitizeOrderId(item.activeOrderId),
      activeSource: sanitizeGithubSource(item.activeSource),
      history,
      ...optional,
    })
  }
  return out
}

export function collectRailAutomations({ snap, policy, state }) {
  const rawJobs = policy?.jobs
  if (!Array.isArray(rawJobs)) return undefined
  const homeHead = policy.profile === "home" && policy.isHeadLocation === true
  const scopedDir = typeof policy?.canonicalDir === "string" && policy.canonicalDir.length > 0 ? policy.canonicalDir : null
  const jobs = rawJobs.filter((entry) => {
    if (!scopedDir) return true
    if (homeHead) return typeof entry?.root === "string" && entry.root.length > 0
    return entry?.root === scopedDir
  })
  if (jobs.length === 0) return []
  const records = new Map((snap?.records ?? []).map((r) => [`${r.space} ${r.key}`, r.data]))
  const get = (space, key) => records.get(`${space} ${key}`)
  const hasTasks = Array.isArray(snap?.tasks)
  const controlsAvailable = Boolean(
    policy?.isHeadLocation === true && state?.enabledAgents?.[HEAD_AGENT_ID] === true,
  )
  const controls = {
    available: controlsAvailable,
    mode: controlsAvailable ? "head_session" : "unavailable",
    reason: controlsAvailable
      ? null
      : policy?.isHeadLocation !== true
        ? "not_head_location"
        : "head_agent_unavailable",
  }
  const out = []
  for (const entry of [...jobs].sort((a, b) => (a.job.id < b.job.id ? -1 : a.job.id > b.job.id ? 1 : 0))) {
    const job = entry.job
    if (!job || !isSafeId(job.id) || !VALID_JOB_KINDS.has(job.kind)) continue
    const stations = Array.isArray(entry.stations)
      ? entry.stations.filter((s) => isSafeId(s)).slice(0, 64)
      : []
    const sched = get("schedule", job.id)
    const lock = get("jobrun", job.id)
    const backlog = get("backlog", job.id)
    const histRec = get("backlog_history", job.id)
    const rawEntries = Array.isArray(histRec?.entries) ? histRec.entries.slice(-20) : []
    const history = rawEntries.map((e) => {
      const skips = {}
      for (const key of SKIP_KEYS) {
        const val = e?.skips?.[key]
        skips[key] = isNonNegativeInt(val) ? val : 0
      }
      const source = sanitizeGithubSource(e?.source)
      return {
        runId: sanitizeRunId(e?.runId),
        at: typeof e?.at === "number" && Number.isFinite(e.at) ? e.at : 0,
        status: typeof e?.status === "string" && SAFE_REASON_CODE_RE.test(e.status) ? e.status : "unknown",
        reason: redactCode(e?.reason ?? null),
        orderId: sanitizeOrderId(e?.orderId),
        source,
        issueNumber: Number.isInteger(e?.issueNumber) && e.issueNumber >= 1 ? e.issueNumber : null,
        issueUrl: deriveGitHubIssueUrl(source),
        skips,
      }
    })
    const activeOrderId =
      lock?.active === true
        ? sanitizeOrderId(lock.handedOffOrderId)
        : backlog?.state === "active"
          ? sanitizeOrderId(backlog.orderId)
          : null
    const activeSource =
      lock?.active === true
        ? sanitizeGithubSource(lock.handedOffSource)
        : backlog?.state === "active"
          ? sanitizeGithubSource(backlog.source)
          : null
    const runsCount = hasTasks
      ? snap.tasks.filter((t) => t?.kind === "job" && t?.target === job.id).length
      : null
    // Count active station tasks for this automation's active order to avoid double-counting unrelated station work.
    const agentsCount = hasTasks
      ? activeOrderId
        ? snap.tasks.filter(
            (t) =>
              t?.kind === "station" &&
              (t?.state === "leased" || t?.state === "sent") &&
              t?.payload?.orderId === activeOrderId,
          ).length
        : 0
      : null
    const skipsCount = isNonNegativeInt(sched?.skipped) ? sched.skipped : null
    out.push({
      jobId: job.id,
      kind: job.kind,
      paused: typeof sched?.paused === "boolean" ? sched.paused : job.paused,
      nextDue: isNullableFiniteNumber(sched?.nextDue) ? sched.nextDue : null,
      lastAttempt: isNullableFiniteNumber(sched?.lastAttempt) ? sched.lastAttempt : null,
      lastSuccess: isNullableFiniteNumber(sched?.lastSuccess) ? sched.lastSuccess : null,
      skipped: isNonNegativeInt(sched?.skipped) ? sched.skipped : 0,
      lastError: redactCode(sched?.lastError ?? null),
      lockActive: lock?.active === true,
      lockState: lock?.active === true
        ? redactCode(lock.state ?? "active")
        : typeof lock?.status === "string"
          ? redactCode(lock.status)
          : null,
      activeOrderId,
      activeSource,
      history,
      stations,
      cron: typeof job.cron === "string" && job.cron.length > 0 && job.cron.length <= 256 ? job.cron : null,
      zone: typeof job.zone === "string" && job.zone.length > 0 && job.zone.length <= 100 ? job.zone : null,
      catchupMs: job.catchupMs === undefined ? 0 : isNonNegativeInt(job.catchupMs) ? job.catchupMs : null,
      repo: resolveJobRepo(stations, policy),
      activeIssueUrl: deriveGitHubIssueUrl(activeSource),
      counts: {
        runs: runsCount,
        agents: agentsCount,
        skips: skipsCount,
      },
      controls,
    })
  }
  return out
}

function isNonNegativeInt(value) {
  return Number.isInteger(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER
}

function isNullableFiniteNumber(value) {
  return value === null || (typeof value === "number" && Number.isFinite(value))
}

const isNullableString = (value) => value === null || typeof value === "string"

function sanitizePrState(raw) {
  if (!hasExactKeys(raw, PR_STATE_KEYS)) return null
  if (!VALID_PR_STATES.has(raw.state) || !VALID_PR_SOURCES.has(raw.source)) return null
  if (!isNullableFiniteNumber(raw.checkedAt) || typeof raw.stale !== "boolean") return null
  return { state: raw.state, checkedAt: raw.checkedAt, source: raw.source, stale: raw.stale }
}

/** A copy with only the known fields, or null when the shape is wrong. */
function sanitizeProgress(raw, showAgent) {
  const { prState: rawPrState, links, ...rest } = isPlainObject(raw) ? raw : {}
  if (!hasExactKeys(rest, PROGRESS_KEYS) || typeof raw.claimed !== "boolean" || !isNullableString(raw.title)) return null
  if (!Array.isArray(raw.steps) || !raw.steps.every((s) => hasExactKeys(s, ["text", "status", "note"]) &&
      typeof s.text === "string" && STEP_STATES.has(s.status) && isNullableString(s.note))) return null
  if (!Array.isArray(raw.facts) || !raw.facts.every((f) => typeof f === "string")) return null
  if (links !== undefined && !(Array.isArray(links) && links.every((l) => hasExactKeys(l, ["label", "url"]) &&
      typeof l.label === "string" && typeof l.url === "string"))) return null
  const { pr, activity } = raw
  if (pr !== null && !(hasExactKeys(pr, ["number", "url"]) && isNonNegativeInt(pr.number) && isNullableString(pr.url))) return null
  let prState
  if (rawPrState !== undefined) {
    prState = sanitizePrState(rawPrState)
    if (prState === null) return null
  }
  if (activity !== null && !(hasExactKeys(activity, ["state", "count", "lastAt", "agents"]) &&
      ACTIVITY_STATES.has(activity.state) && isNonNegativeInt(activity.count) && isNullableFiniteNumber(activity.lastAt) &&
      Array.isArray(activity.agents) && activity.agents.every((a) => hasExactKeys(a, ["role", "title"]) &&
        typeof a.role === "string" && typeof a.title === "string"))) return null
  return {
    claimed: raw.claimed,
    steps: raw.steps.map((s) => ({ ...s })),
    facts: [...raw.facts],
    title: raw.title,
    pr: pr && { ...pr },
    ...(links === undefined ? {} : { links: links.map((l) => ({ ...l })) }),
    ...(prState === undefined ? {} : { prState }),
    activity: activity && { ...activity, agents: showAgent ? activity.agents.map((a) => ({ ...a })) : [] },
  }
}

export function validateSnapshotInput(input) {
  if (!hasExactKeys(input, INPUT_KEYS)) {
    return { ok: false, reason: "invalid_input_shape" }
  }
  if (typeof input.query !== "string") {
    return { ok: false, reason: "invalid_query_type" }
  }
  if (input.query.length > RAIL_MAX_QUERY_LENGTH) {
    return { ok: false, reason: "query_too_long" }
  }
  if (input.query.includes("\0")) {
    return { ok: false, reason: "invalid_query_chars" }
  }
  if (!isNonNegativeInt(input.offset)) {
    return { ok: false, reason: "invalid_offset" }
  }
  return { ok: true, query: input.query, offset: input.offset }
}

export function sanitizeSnapshotOutput(raw) {
  const { automations: rawAutomations, decisions: rawDecisions, programs: rawPrograms, ...rawRest } = isPlainObject(raw) ? raw : {}
  if (!hasExactKeys(rawRest, OUTPUT_KEYS)) {
    return { ok: false, reason: "invalid_output_shape" }
  }
  let automations
  if (rawAutomations !== undefined) {
    automations = sanitizeAutomations(rawAutomations)
    if (automations === null) {
      return { ok: false, reason: "invalid_output_automations" }
    }
  }
  let decisions
  if (rawDecisions !== undefined) {
    decisions = sanitizeDecisions(rawDecisions)
    if (decisions === null) {
      return { ok: false, reason: "invalid_output_decisions" }
    }
  }
  let programs
  if (rawPrograms !== undefined) {
    programs = sanitizePrograms(rawPrograms)
    if (programs === null) {
      return { ok: false, reason: "invalid_output_programs" }
    }
  }
  if (typeof raw.asOf !== "number" || !Number.isFinite(raw.asOf)) {
    return { ok: false, reason: "invalid_output_as_of" }
  }
  if (!hasExactKeys(raw.settings, SETTINGS_KEYS)) {
    return { ok: false, reason: "invalid_output_settings_shape" }
  }
  const settingsCheck = validateRailOptions(raw.settings)
  if (!settingsCheck.ok) {
    return { ok: false, reason: "invalid_output_settings" }
  }
  if (!hasExactKeys(raw.counts, COUNTS_KEYS)) {
    return { ok: false, reason: "invalid_output_counts_shape" }
  }
  if (
    !isNonNegativeInt(raw.counts.orders) ||
    !isNonNegativeInt(raw.counts.cooking) ||
    !isNonNegativeInt(raw.counts.served)
  ) {
    return { ok: false, reason: "invalid_output_counts" }
  }
  if (!isNonNegativeInt(raw.total)) {
    return { ok: false, reason: "invalid_output_total" }
  }
  if (!Array.isArray(raw.cards) || raw.cards.length > RAIL_PAGE_SIZE) {
    return { ok: false, reason: "invalid_output_cards" }
  }

  const showAgent = settingsCheck.settings.showAgent

  const cards = []
  for (const card of raw.cards) {
    const { startedAt, replacedBy, holdReason: rawCardHoldReason, ...cardRest } = isPlainObject(card) ? card : {}
    if (replacedBy !== undefined && !isSafeId(replacedBy)) return { ok: false, reason: "invalid_output_replaced_by" }
    if (!hasExactKeys(cardRest, CARD_KEYS)) {
      return { ok: false, reason: "invalid_output_card_shape" }
    }
    const cardHoldReason = rawCardHoldReason === undefined ? undefined : sanitizeHoldReason(rawCardHoldReason)
    if (rawCardHoldReason !== undefined && cardHoldReason === undefined) {
      return { ok: false, reason: "invalid_output_card_hold_reason" }
    }
    if (typeof card.id !== "string") return { ok: false, reason: "invalid_output_card_id" }
    if (!VALID_COLUMNS.has(card.column)) return { ok: false, reason: "invalid_output_card_column" }
    if (typeof card.stage !== "string") return { ok: false, reason: "invalid_output_card_stage" }
    if (!Array.isArray(card.stations) || !card.stations.every((s) => typeof s === "string")) {
      return { ok: false, reason: "invalid_output_card_stations" }
    }
    if (card.agent !== null && !VALID_PUBLIC_ROLES.has(card.agent)) {
      return { ok: false, reason: "invalid_output_card_agent" }
    }
    if (!isNullableFiniteNumber(card.createdAt) || !isNullableFiniteNumber(card.updatedAt)) {
      return { ok: false, reason: "invalid_output_card_timestamps" }
    }
    if (startedAt !== undefined && !isNullableFiniteNumber(startedAt)) {
      return { ok: false, reason: "invalid_output_card_timestamps" }
    }
    if (typeof card.needsApproval !== "boolean" || typeof card.blocked !== "boolean") {
      return { ok: false, reason: "invalid_output_card_flags" }
    }
    if (!Array.isArray(card.nodes)) {
      return { ok: false, reason: "invalid_output_card_nodes" }
    }
    const nodes = []
    for (const node of card.nodes) {
      const { progress, lane, phase, nodeStage, dependsOn, waitingOn, dismissed, holdReason: rawNodeHoldReason, ...nodeRest } = isPlainObject(node) ? node : {}
      if (!hasExactKeys(nodeRest, NODE_KEYS)) {
        return { ok: false, reason: "invalid_output_node_shape" }
      }
      const nodeHoldReason = rawNodeHoldReason === undefined ? undefined : sanitizeHoldReason(rawNodeHoldReason)
      if (rawNodeHoldReason !== undefined && nodeHoldReason === undefined) {
        return { ok: false, reason: "invalid_output_node_hold_reason" }
      }
      if (
        typeof node.id !== "string" ||
        typeof node.station !== "string" ||
        typeof node.state !== "string"
      ) {
        return { ok: false, reason: "invalid_output_node_fields" }
      }
      if (lane !== undefined && !VALID_COLUMNS.has(lane)) {
        return { ok: false, reason: "invalid_output_node_lane" }
      }
      if (phase !== undefined && typeof phase !== "string") {
        return { ok: false, reason: "invalid_output_node_phase" }
      }
      if (nodeStage !== undefined && typeof nodeStage !== "string") {
        return { ok: false, reason: "invalid_output_node_stage" }
      }
      if (dependsOn !== undefined && (!Array.isArray(dependsOn) || !dependsOn.every((d) => typeof d === "string"))) {
        return { ok: false, reason: "invalid_output_node_deps" }
      }
      if (waitingOn !== undefined && (!Array.isArray(waitingOn) || !waitingOn.every((d) => typeof d === "string"))) {
        return { ok: false, reason: "invalid_output_node_deps" }
      }
      if (dismissed !== undefined && typeof dismissed !== "boolean") {
        return { ok: false, reason: "invalid_output_node_dismissed" }
      }
      const safeProgress = progress === undefined ? undefined : sanitizeProgress(progress, showAgent)
      if (safeProgress === null) return { ok: false, reason: "invalid_output_node_progress" }
      nodes.push({
        id: node.id,
        station: node.station,
        state: node.state,
        ...(nodeHoldReason === undefined ? {} : { holdReason: nodeHoldReason }),
        ...(safeProgress ? { progress: safeProgress } : {}),
        ...(lane === undefined ? {} : { lane }),
        ...(phase === undefined ? {} : { phase }),
        ...(nodeStage === undefined ? {} : { nodeStage }),
        ...(dependsOn === undefined ? {} : { dependsOn: [...dependsOn] }),
        ...(waitingOn === undefined ? {} : { waitingOn: [...waitingOn] }),
        ...(dismissed === undefined ? {} : { dismissed }),
      })
    }
    cards.push({
      id: card.id,
      column: card.column,
      stage: card.stage,
      ...(replacedBy ? { replacedBy } : {}),
      stations: [...card.stations],
      agent: showAgent ? card.agent : null,
      createdAt: card.createdAt,
      updatedAt: card.updatedAt,
      ...(cardHoldReason === undefined ? {} : { holdReason: cardHoldReason }),
      ...(startedAt === undefined ? {} : { startedAt }),
      needsApproval: card.needsApproval,
      blocked: card.blocked,
      nodes,
    })
  }

  if (!Array.isArray(raw.stations) || raw.stations.length > RAIL_MAX_STATIONS) {
    return { ok: false, reason: "invalid_output_stations" }
  }

  const stations = []
  for (const station of raw.stations) {
    const { supervisor: rawSupervisor, ...stationRest } = isPlainObject(station) ? station : {}
    if (!hasExactKeys(stationRest, STATION_KEYS)) {
      return { ok: false, reason: "invalid_output_station_shape" }
    }
    let supervisor
    if (rawSupervisor !== undefined) {
      supervisor = sanitizeSupervisor(rawSupervisor)
      if (supervisor === null) {
        return { ok: false, reason: "invalid_output_station_supervisor" }
      }
    }
    if (typeof station.id !== "string" || station.id.length === 0) {
      return { ok: false, reason: "invalid_output_station_id" }
    }
    if (!VALID_STATION_STATUSES.has(station.status)) {
      return { ok: false, reason: "invalid_output_station_status" }
    }
    if (station.agent !== null && !VALID_PUBLIC_ROLES.has(station.agent)) {
      return { ok: false, reason: "invalid_output_station_agent" }
    }
    if (
      station.capacity !== null &&
      (!Number.isInteger(station.capacity) || station.capacity < 1 || station.capacity > 64)
    ) {
      return { ok: false, reason: "invalid_output_station_capacity" }
    }
    if (!isNonNegativeInt(station.activeCount) || !isNonNegativeInt(station.queuedCount)) {
      return { ok: false, reason: "invalid_output_station_counts" }
    }
    if (typeof station.needsApproval !== "boolean" || typeof station.blocked !== "boolean") {
      return { ok: false, reason: "invalid_output_station_flags" }
    }
    if (!Array.isArray(station.active) || station.active.length > RAIL_MAX_STATION_ACTIVE) {
      return { ok: false, reason: "invalid_output_station_active" }
    }

    const active = []
    for (const item of station.active) {
      if (!hasExactKeys(item, ASSIGNMENT_KEYS)) {
        return { ok: false, reason: "invalid_output_assignment_shape" }
      }
      if (
        typeof item.orderId !== "string" ||
        item.orderId.length === 0 ||
        typeof item.nodeId !== "string" ||
        item.nodeId.length === 0
      ) {
        return { ok: false, reason: "invalid_output_assignment_ids" }
      }
      if (!VALID_ASSIGNMENT_STATUSES.has(item.status)) {
        return { ok: false, reason: "invalid_output_assignment_status" }
      }
      if (item.agent !== null && !VALID_PUBLIC_ROLES.has(item.agent)) {
        return { ok: false, reason: "invalid_output_assignment_agent" }
      }
      if (!isNullableFiniteNumber(item.updatedAt)) {
        return { ok: false, reason: "invalid_output_assignment_timestamp" }
      }
      if (typeof item.needsApproval !== "boolean" || typeof item.blocked !== "boolean") {
        return { ok: false, reason: "invalid_output_assignment_flags" }
      }
      active.push({
        orderId: item.orderId,
        nodeId: item.nodeId,
        status: item.status,
        agent: showAgent ? item.agent : null,
        updatedAt: item.updatedAt,
        needsApproval: item.needsApproval,
        blocked: item.blocked,
      })
    }

    stations.push({
      id: station.id,
      status: station.status,
      agent: showAgent ? station.agent : null,
      capacity: station.capacity,
      activeCount: station.activeCount,
      queuedCount: station.queuedCount,
      needsApproval: station.needsApproval,
      blocked: station.blocked,
      active,
      ...(supervisor === undefined ? {} : { supervisor }),
    })
  }

  return {
    ok: true,
    value: {
      asOf: raw.asOf,
      settings: { ...settingsCheck.settings },
      counts: {
        orders: raw.counts.orders,
        cooking: raw.counts.cooking,
        served: raw.counts.served,
      },
      total: raw.total,
      cards,
      stations,
      ...(automations === undefined ? {} : { automations }),
      ...(decisions === undefined ? {} : { decisions }),
      ...(programs === undefined ? {} : { programs }),
    },
  }
}

/** All entries of one station board, found by ticket or by the source they work on. */
export function indexBoard(board, reg, ticketSources, profile) {
  const byKey = new Map()
  const add = (ticket, entry, active) => {
    if (!isPlainObject(entry) || typeof ticket !== "string") return
    const source = resolveBoardTicketSource(ticket, reg, ticketSources, profile).source
    for (const key of [`ticket:${sanitizeSlug(ticket)}`, source]) {
      if (key) byKey.set(key, [...(byKey.get(key) ?? []), { entry, active }])
    }
  }
  for (const [ticket, entry] of Object.entries(board.active)) add(ticket, entry, true)
  for (const entry of board.history ?? []) add(entry?.ticket, entry, false)
  return byKey
}

/** The entry for this attempt: a closed one must be newer than the attempt and no newer than the order. */
export function findBoardEntry(index, order, node, since) {
  const found = index.get(isBuildSource(node.source) ? `ticket:${buildTicket(order.id, node.id)}` : node.source) ?? []
  if (node.held) {
    const live = found.find((f) => f.active)
    if (live) return live.entry
  }
  const at = ({ entry }) => Date.parse(entry.closedAt ?? entry.updatedAt)
  return found
    .filter((f) => !f.active && at(f) >= since && (node.held || Date.parse(f.entry.createdAt) <= order.updatedAt))
    .sort((a, b) => at(b) - at(a))[0]?.entry ?? null
}

/** Who works in a station session right now, or null when OpenCode does not say in time. */
export async function readSessionActivity({ ctx, sessionID, since, processStartedAt, timeoutMs }) {
  let timer
  try {
    const [root, children] = await Promise.race([
      Promise.all([
        ctx.session.get({ sessionID }),
        ctx.session.list({ parentID: sessionID, limit: 50, order: "desc" }),
      ]),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), timeoutMs) }),
    ])
    if (!Number.isFinite(root?.time?.busy) || !Array.isArray(children?.data)) return null
    // `idle` keeps the end of the previous run while a new one is busy. After a crash `busy`
    // stays behind for ever, so a run from before this server started does not count.
    const isActive = ({ time }) => time?.busy > (time?.idle ?? -1) && time.busy >= processStartedAt
    // shortcut: direct helpers only, walk the tree if helpers start to have their own helpers.
    const sessions = [root, ...children.data.filter((s) => s?.parentID === sessionID && s.time?.created >= since)]
    const active = sessions.filter(isActive)
    return {
      state: active.length > 0 ? "active" : "idle",
      count: active.length,
      lastAt: Math.max(...sessions.flatMap(({ time }) => [time.updated, time.busy, time.idle]).filter(Number.isSafeInteger)),
      agents: active.slice(0, MAX_LISTED_AGENTS).map((s) => ({
        role: s === root ? STATION_AGENT_ID : /^[\w-]{1,64}$/.test(s.agent) ? s.agent : "agent",
        title: s === root ? "" : plainText(s.title, 100),
      })),
    }
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/** What is known outside The Pass about each started task. Anything unreadable is simply left out. */
export async function collectRailEvidence({
  ctx, snap, policy, kitchenHome, readBoard = readBoardReadOnly, readPrStatus = null, readPrBatch = null, maxPrRefreshes = 12, processStartedAt, timeoutMs = 500,
}) {
  const evidence = new Map()
  const tasks = new Map(snap.tasks.map((t) => [t.id, t]))
  const records = new Map(snap.records.map((r) => [`${r.space} ${r.key}`, r.data]))
  const record = (space, key) => records.get(`${space} ${key}`)
  const ticketSources = new Map(snap.records.filter((r) => r.space === "ticket").map((r) => [r.key, r.data?.source]))
  const boards = new Map()
  const running = new Map()
  const prTargets = []

  for (const order of snap.orders) {
    for (const node of order.nodes) {
      const id = `dispatch:${attemptKey(order.id, node)}`
      const task = tasks.get(id)
      if (!task) continue
      const reg = policy.stationsById.get(node.station)
      const manifest = policy.manifestsById?.get(node.station)
      let board = null
      if (reg) {
        try {
          if (!boards.has(reg.id)) {
            const loaded = readBoard(reg.id, kitchenHome)
            boards.set(reg.id, loaded.ok ? indexBoard(loaded.board, reg, ticketSources, policy.profile) : new Map())
          }
          board = findBoardEntry(boards.get(reg.id), order, node, task.result?.sentAt ?? task.due)
        } catch {
          boards.set(reg.id, new Map())
        }
      }
      const ref = record("delivery", id)?.ref
      const forge = manifest?.forge?.type
      const repo = reg?.forgeRepo
      const pr = pullRequest({
        forge,
        repo,
        pr: ref?.number ?? board?.pr,
        prUrl: board?.prUrl,
      })
      const issue = githubIssue({
        forge,
        repo,
        issue: node.issue ?? board?.issue,
        issueUrl: board?.issueUrl,
        ticket: board?.ticket,
        source: node.source,
      })
      const entry = {
        board,
        pr,
        issue,
        activity: null,
        ...(isAdminSource(node.source) ? { admin: Object.values(record("admin", `${order.id}:${node.id}`)?.items ?? {}) } : {}),
        ...(manifest?.landing !== undefined ? { landing: manifest.landing ?? null } : {}),
      }
      evidence.set(id, entry)
      if (pr && (typeof readPrBatch === "function" || typeof readPrStatus === "function") && forge && repo) {
        const priority =
          node.state === "reserved" || node.held === true ? 0
            : node.state === "done" ? 1
              : 2
        prTargets.push({
          key: `${forge}:${repo}#${pr.number}`,
          ref: { forge, repo, number: pr.number },
          priority,
          updatedAt: Number.isFinite(order.updatedAt) ? order.updatedAt : 0,
          entry,
        })
      }
      if (node.state === "reserved" && task.state === "sent") {
        const sessionID = task.result?.sessionID ?? record("binding", nodeBindingKey(order, node) ?? bindingKey(node.station, order.id))?.sessionID
        if (sessionID) running.set(sessionID, [...(running.get(sessionID) ?? []), { entry, since: task.result?.sentAt }])
      }
    }
  }

  const prPromise = (async () => {
    if (prTargets.length === 0) return
    prTargets.sort((a, b) => a.priority - b.priority || b.updatedAt - a.updatedAt)
    const byKey = new Map()
    const orderedRefs = []
    for (const target of prTargets) {
      const list = byKey.get(target.key)
      if (list) list.push(target.entry)
      else {
        byKey.set(target.key, [target.entry])
        orderedRefs.push(target.ref)
      }
    }
    if (typeof readPrBatch === "function") {
      let batch
      try {
        batch = await readPrBatch(orderedRefs)
      } catch {
        batch = null
      }
      for (const [key, entries] of byKey) {
        const status =
          sanitizePrState(batch?.get(key)) ?? { state: "unknown", checkedAt: null, source: "unavailable", stale: false }
        for (const entry of entries) entry.prState = status
      }
      return
    }
    const uniqueRefs = [...byKey.entries()].slice(0, Math.max(0, maxPrRefreshes))
    await Promise.all(uniqueRefs.map(async ([key, entries]) => {
      const sample = prTargets.find((t) => t.key === key)
      let status
      try {
        const res = await readPrStatus(sample.ref)
        status = sanitizePrState(res) ?? { state: "unknown", checkedAt: null, source: "unavailable", stale: false }
      } catch {
        status = { state: "unknown", checkedAt: null, source: "unavailable", stale: false }
      }
      for (const entry of entries) entry.prState = status
    }))
    for (const [key, entries] of byKey) {
      if (entries[0]?.prState !== undefined) continue
      for (const entry of entries) {
        entry.prState = { state: "unknown", checkedAt: null, source: "unavailable", stale: false }
      }
    }
  })()

  await Promise.all([
    prPromise,
    ...[...running].map(async ([sessionID, work]) => {
      const since = Math.min(...work.map((w) => w.since ?? NaN))
      if (Number.isNaN(since)) return
      const activity = await readSessionActivity({ ctx, sessionID, since, processStartedAt, timeoutMs })
      if (work.length === 1) work[0].entry.activity = activity
      // Several steps of the order share this session: nobody working is true for all, but who works on which is not known.
      else if (activity?.state === "idle") for (const { entry } of work) entry.activity = { ...activity, lastAt: null }
    }),
  ])
  return evidence
}

function rpcError(context, type, message, reason) {
  if (typeof context?.error === "function") {
    return context.error(type, message, { reason })
  }
  return { type, message, data: { reason } }
}

/**
 * Registers the read-only `escoffier.rail` server RPC for a validated location/profile.
 * Grants zero agent tools and fails closed on policy, location, or server mismatch.
 * Skips cleanly when running on older OpenCode hosts without `ctx.rpc.register`.
 */
export async function registerRailRpc({
  ctx,
  pass,
  state,
  now,
  installedProfile,
  kitchenHome,
  homeDir,
  deps = {},
}) {
  if (!state?.policy?.ok || !pass || typeof pass.read !== "function") {
    return []
  }
  if (deps.providers?.profile !== undefined && deps.providers.profile !== state.policy.profile) {
    return []
  }
  if (typeof ctx?.rpc?.register !== "function") {
    return []
  }

  const expectedDir = state.policy.canonicalDir
  const expectedProfile = state.policy.profile
  const expectedServerId = ctx?.app?.serverID ?? ctx?.location?.serverID ?? null
  const expectedProjectCanonical = ctx?.location?.project?.canonical ?? null
  const expectedProjectId = ctx?.location?.project?.id ?? null

  if (safeRealpath(ctx?.location?.directory) !== expectedDir) {
    return []
  }

  const readOnlyPass = Object.freeze({
    read: () => pass.read(),
  })

  let disposed = false
  let cachedProjectRail = typeof deps.projectRail === "function" ? deps.projectRail : null
  let cachedLoadRegistrations =
    typeof deps.loadRegistrations === "function" ? deps.loadRegistrations : null
  let registrationsModuleResolved = cachedLoadRegistrations !== null

  async function resolveProjectRail() {
    if (cachedProjectRail) return cachedProjectRail
    try {
      const mod = await import("../rail/projection.js")
      if (typeof mod?.projectRail === "function") {
        cachedProjectRail = mod.projectRail
        return cachedProjectRail
      }
    } catch {
      // Projection module not yet present or failed to load; fail closed
    }
    return null
  }

  async function resolveLoadRegistrations() {
    if (registrationsModuleResolved) return cachedLoadRegistrations
    registrationsModuleResolved = true
    try {
      const mod = await import("./registrations.js")
      if (typeof mod?.loadRegistrations === "function") {
        cachedLoadRegistrations = mod.loadRegistrations
      }
    } catch {
      // Optional sibling registrations module not yet present or failed to load
    }
    return cachedLoadRegistrations
  }

  const reg = await ctx.rpc.register(RailRpc, {
    snapshot: async (input, context) => {
      if (disposed) {
        return rpcError(context, "unavailable", "Rail RPC is unavailable", "disposed")
      }
      if (context?.signal?.aborted) {
        return rpcError(context, "unavailable", "Rail snapshot aborted", "aborted")
      }
      if (!state?.policy?.ok) {
        return rpcError(context, "policy_denied", "Rail snapshot denied by policy", "policy_disabled")
      }
      if (safeRealpath(ctx?.location?.directory) !== expectedDir) {
        return rpcError(context, "policy_denied", "Rail snapshot denied by policy", "location_mismatch")
      }
      if (
        expectedServerId !== null &&
        (ctx?.app?.serverID ?? ctx?.location?.serverID ?? null) !== expectedServerId
      ) {
        return rpcError(context, "policy_denied", "Rail snapshot denied by policy", "server_mismatch")
      }
      if (
        expectedProjectCanonical !== null &&
        (ctx?.location?.project?.canonical ?? null) !== expectedProjectCanonical
      ) {
        return rpcError(context, "policy_denied", "Rail snapshot denied by policy", "server_mismatch")
      }
      if (
        expectedProjectId !== null &&
        (ctx?.location?.project?.id ?? null) !== expectedProjectId
      ) {
        return rpcError(context, "policy_denied", "Rail snapshot denied by policy", "server_mismatch")
      }

      const recheck = loadAndIntersectPolicy({
        options: ctx?.options ?? {},
        locationDirectory: ctx?.location?.directory,
        installedProfile,
        kitchenHome,
        homeDir,
      })
      if (
        !recheck.ok ||
        recheck.profile !== expectedProfile ||
        recheck.canonicalDir !== expectedDir ||
        recheck.policyRev !== state.policy.policyRev
      ) {
        return rpcError(context, "policy_denied", "Rail snapshot denied by policy", "policy_mismatch")
      }

      const inputCheck = validateSnapshotInput(input)
      if (!inputCheck.ok) {
        return rpcError(context, "invalid_input", "Invalid rail snapshot input", inputCheck.reason)
      }

      const projectRail = await resolveProjectRail()
      if (!projectRail) {
        return rpcError(context, "unavailable", "Rail projection unavailable", "projection_unavailable")
      }

      const ts = now()
      if (typeof ts !== "number" || !Number.isFinite(ts)) {
        return rpcError(context, "unavailable", "Invalid host clock", "invalid_clock")
      }

      const stationDescriptors = new Map()
      for (const id of recheck.stationsById.keys()) {
        const limit = recheck.manifestsById?.get(id)?.maxConcurrentWorktrees
        stationDescriptors.set(id, {
          id,
          capacity: Number.isInteger(limit) && limit >= 1 && limit <= 64 ? limit : null,
        })
      }

      if (recheck.profile === "home" && recheck.isHeadLocation === true) {
        const loadRegistrations = await resolveLoadRegistrations()
        if (typeof loadRegistrations === "function") {
          let extraRegistrations = null
          try {
            extraRegistrations = loadRegistrations({ kitchenHome, policy: recheck })
          } catch {
            extraRegistrations = null
          }
          if (Array.isArray(extraRegistrations)) {
            for (const entry of extraRegistrations) {
              const stationId = entry?.station
              if (!isSafeId(stationId) || stationDescriptors.has(stationId)) continue
              stationDescriptors.set(stationId, { id: stationId, capacity: null })
            }
          }
        }
      }

      const registeredStations = [...stationDescriptors.values()]
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .map((entry) => Object.freeze({ id: entry.id, capacity: entry.capacity }))

      let raw
      try {
        const snap = await readOnlyPass.read()
        let evidence
        try {
          evidence = await collectRailEvidence({
            ctx,
            snap,
            policy: recheck,
            kitchenHome,
            readBoard: deps.readBoard,
            readPrStatus: deps.readPrStatus,
            readPrBatch: deps.readPrBatch,
            processStartedAt: deps.processStartedAt ?? Date.now() - process.uptime() * 1000,
          })
        } catch {
          evidence = new Map()
        }
        raw = await projectRail({
          pass: Object.freeze({ read: async () => snap }),
          evidence,
          now: ts,
          settings: Object.freeze({ ...(state.policy.rail ?? recheck.rail) }),
          query: inputCheck.query,
          offset: inputCheck.offset,
          stations: Object.freeze(registeredStations),
          profile: expectedProfile,
        })
        const automations = collectRailAutomations({ snap, policy: recheck, state })
        const programs = collectRailPrograms({ snap })
        if (isPlainObject(raw)) {
          raw = { ...raw, automations, programs }
        }
      } catch {
        return rpcError(context, "unavailable", "Rail snapshot failed", "projection_failed")
      }

      if (disposed || context?.signal?.aborted) {
        return rpcError(context, "unavailable", "Rail snapshot aborted", "aborted")
      }

      const sanitized = sanitizeSnapshotOutput(raw)
      if (!sanitized.ok) {
        return rpcError(
          context,
          "unavailable",
          "Invalid rail projection output",
          "invalid_projection_output",
        )
      }

      return sanitized.value
    },
  })

  const unsubscribeRailChanged = onRailChanged((info) => {
    if (disposed) return
    if (info?.profile !== undefined && info.profile !== null && info.profile !== expectedProfile) return
    const payload = {
      profile: expectedProfile,
      rev: isNonNegativeInt(info?.rev) ? info.rev : null,
    }
    try {
      const maybePromise = reg?.events?.emit?.("changed", payload)
      if (maybePromise && typeof maybePromise.catch === "function") {
        maybePromise.catch(() => {})
      }
    } catch {
      // Older hosts may not support RPC events; polling fallback still works.
    }
  })

  return [
    {
      async dispose() {
        disposed = true
        try {
          unsubscribeRailChanged()
        } catch {
          // Ignore listener cleanup errors during teardown.
        }
        if (reg && typeof reg.dispose === "function") {
          await reg.dispose()
        }
      },
    },
  ]
}
