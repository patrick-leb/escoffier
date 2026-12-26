import { decisionPrompt, progressNote, reasons, safeFact } from "./reasons.js"

export const RAIL_RPC_ID = "escoffier.rail"
export const RAIL_RPC_METHOD = "snapshot"
export const RAIL_PAGE_SIZE = 60
export const RAIL_MAX_STATIONS = 256

export const RAIL_QUIET_MS = 2 * 60 * 60 * 1000

export const RAIL_COLUMNS = ["orders", "cooking", "served"] as const
export type RailColumn = (typeof RAIL_COLUMNS)[number]

export const RAIL_STATION_STATUSES = ["idle", "queued", "cooking", "held", "blocked"] as const
export type RailStationStatus = (typeof RAIL_STATION_STATUSES)[number]

export const RAIL_ASSIGNMENT_STATUSES = [
  "running",
  "leased",
  "reserved",
  "held",
  "uncertain",
  "failed",
] as const
export type RailAssignmentStatus = (typeof RAIL_ASSIGNMENT_STATUSES)[number]

export interface RailSettings {
  servedRetentionHours: number
  autoRefreshSeconds: number
  showAgent: boolean
  showElapsedTime: boolean
  highlightApprovals: boolean
}

export interface RailCounts {
  orders: number
  cooking: number
  served: number
}

export const RAIL_STEP_STATUSES = ["pending", "in_progress", "completed", "stopped"] as const
export type RailStepStatus = (typeof RAIL_STEP_STATUSES)[number]

export interface RailStep {
  text: string
  status: RailStepStatus
  note: string | null
}

export interface RailActivity {
  state: "active" | "idle" | "unknown"
  count: number
  lastAt: number | null
  agents: { role: string; title: string }[]
}

export interface RailPrState {
  state: "open" | "merged" | "closed" | "unknown"
  checkedAt: number | null
  source: "forge" | "cache" | "unavailable"
  stale: boolean
}

export interface RailProgress {
  /** The cook wrote the steps, so their ticks are its word. */
  claimed: boolean
  steps: RailStep[]
  facts: string[]
  title: string | null
  pr: { number: number; url: string | null } | null
  prState?: RailPrState | null
  /** What an admin order created or changed on GitHub. */
  links?: { label: string; url: string }[]
  activity: RailActivity | null
}

export interface RailNode {
  id: string
  station: string
  state: string
  progress: RailProgress | null
  holdReason?: string | null
  lane?: RailColumn
  phase?: string
  nodeStage?: string
  dependsOn?: string[]
  waitingOn?: string[]
  dismissed?: boolean
}

export interface RailCard {
  id: string
  column: RailColumn
  stage: string
  replacedBy?: string
  stations: string[]
  agent: string | null
  createdAt: number | null
  updatedAt: number | null
  startedAt: number | null
  needsApproval: boolean
  blocked: boolean
  holdReason?: string | null
  nodes: RailNode[]
}

export interface RailSupervisor {
  status: string
  lastSeenAt: number | null
  lastEventAt: number | null
  estimatedTokens: number | null
  compactions: number
  lastError: string | null
  knowledgePending: number
}

export interface RailDecisionOption {
  id: string
  label: string
  description?: string
  recommended?: boolean
}

export interface RailDecision {
  id: string
  stationId: string | null
  orderId: string | null
  question: string
  personal: boolean
  options: RailDecisionOption[]
  createdAt: number | null
  reason: string | null
}

export interface RailProgram {
  programId: string
  name: string
  blueprint: string | null
  status: string
  currentStageIndex: number
  totalStages: number
  currentStageId: string | null
  pendingDecisions: number
  updatedAt: number | null
}

export interface RailStationAssignment {
  orderId: string
  nodeId: string
  status: RailAssignmentStatus
  agent: string | null
  updatedAt: number | null
  needsApproval: boolean
  blocked: boolean
}

export interface RailStation {
  id: string
  status: RailStationStatus
  agent: string | null
  capacity: number | null
  activeCount: number
  queuedCount: number
  needsApproval: boolean
  blocked: boolean
  active: RailStationAssignment[]
  supervisor?: RailSupervisor | null
}

export interface RailStationSummary {
  total: number
  cooking: number
  active: number
  idle: number
  queued: number
  held: number
  blocked: number
  needsApproval: number
}

export interface RailAutomationSkips {
  pull_request: number
  assigned: number
  label: number
  too_new: number
  already_tracked: number
  suppressed: number
  linked_pr: number
  blocked_by?: number
  milestone?: number
}

export interface RailAutomationCounts {
  runs: number | null
  agents: number | null
  skips: number | null
}

export interface RailAutomationControls {
  available: boolean
  mode: "head_session" | "unavailable"
  reason: string | null
}

export interface RailAutomationHistoryEntry {
  runId: string
  at: number
  status: string
  reason: string | null
  orderId: string | null
  source: string | null
  issueNumber: number | null
  issueUrl: string | null
  skips: RailAutomationSkips
}

export interface RailAutomation {
  jobId: string
  kind: "agent" | "deterministic"
  paused: boolean
  nextDue: number | null
  lastAttempt: number | null
  lastSuccess: number | null
  skipped: number
  lastError: string | null
  lockActive: boolean
  lockState: string | null
  activeOrderId: string | null
  activeSource: string | null
  activeIssueUrl: string | null
  history: RailAutomationHistoryEntry[]
  stations: string[] | null
  cron: string | null
  zone: string | null
  catchupMs: number | null
  repo: string | null
  counts: RailAutomationCounts
  controls: RailAutomationControls | null
}

export type RailAutomationStatus = "paused" | "locked" | "error" | "active" | "unknown"
export type RailAutomationAction = "run" | "pause" | "resume"

export interface RailAutomationSummary {
  total: number
  active: number
  paused: number
  locked: number
  errors: number
  unknown: number
}

export interface RailAutomationGuidance {
  allowed: boolean
  message: string
  command: string | null
}

export interface RailSnapshot {
  asOf: number
  settings: RailSettings
  counts: RailCounts
  total: number
  cards: RailCard[]
  stations: RailStation[] | null
  automations: RailAutomation[] | null
  decisions: RailDecision[] | null
  programs: RailProgram[]
}

export interface RailSnapshotInput {
  query: string
  offset: number
}

export type NormalizeResult =
  | { ok: true; snapshot: RailSnapshot }
  | { ok: false; error: string }

export const DEFAULT_RAIL_SETTINGS: Readonly<RailSettings> = Object.freeze({
  servedRetentionHours: 24,
  autoRefreshSeconds: 15,
  showAgent: true,
  showElapsedTime: true,
  highlightApprovals: true,
})

const VALID_COLUMNS = new Set<string>(RAIL_COLUMNS)
const VALID_STATION_STATUSES = new Set<string>(RAIL_STATION_STATUSES)
const VALID_ASSIGNMENT_STATUSES = new Set<string>(RAIL_ASSIGNMENT_STATUSES)

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function asFiniteNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback
}

function asNonNegativeInt(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback
  const n = Math.floor(value)
  return n >= 0 ? n : fallback
}

function asNullableNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

function asBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback
}

const PR_URL_RE = /^https:\/\/(github|gitlab)\.com\/[\w./-]+\/\d+$/
const ADMIN_URL_RE = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(issues|milestone)\/\d+$/
const GITHUB_ISSUE_URL_RE = /^https:\/\/github\.com\/[a-z0-9][a-z0-9._-]{0,99}\/[a-z0-9][a-z0-9._-]{0,99}\/issues\/[1-9][0-9]*$/i
const GITHUB_SOURCE_RE = /^github:([a-z0-9][a-z0-9._-]{0,99}\/[a-z0-9][a-z0-9._-]{0,99})#([1-9][0-9]*)$/i
const SAFE_CODE_RE = /^[A-Za-z0-9][A-Za-z0-9_:-]{0,63}$/
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
const SAFE_DECISION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/
const SECRET_TOKEN_RE = /\b(gh[pousr]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,}|glpat-[A-Za-z0-9_-]{10,}|sk-[A-Za-z0-9_-]{10,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16}|Bearer\s+\S+)\b/gi
const SECRET_ASSIGN_RE = /\b(secret|token|password|passwd|api[_-]?key|authorization|credential|private[_-]?key)\s*[:=]\s*\S+/gi
const ABS_PATH_RE = /(^|[\s"'(\[])(\/(?:Users|home|private|var|tmp|srv|opt|etc)\/[^\s"')\]]+)/g
const VALID_PR_STATES = new Set(["open", "merged", "closed", "unknown"])
const VALID_PR_SOURCES = new Set(["forge", "cache", "unavailable"])
const HOLD_REASON_LABELS = new Map([
  ["dirty", "worktree_dirty"], ["pr_open", "external_pr_open"],
  ["dirty_sensitive_file", "sensitive_path"], ["sensitive_ignored_file", "sensitive_path"],
])

function isSecretLike(value: string): boolean {
  SECRET_TOKEN_RE.lastIndex = 0
  SECRET_ASSIGN_RE.lastIndex = 0
  return SECRET_TOKEN_RE.test(value) || SECRET_ASSIGN_RE.test(value)
}

function sanitizeDecisionText(value: unknown, maxLen: number, fallback = ""): string {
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

function normalizeHoldReason(raw: unknown): string | undefined {
  if (typeof raw !== "string" || raw.length === 0) return undefined
  return SAFE_CODE_RE.test(raw) && !isSecretLike(raw) ? raw : "redacted_reason"
}

export function formatHoldReason(reason: string | null | undefined): string {
  if (!reason) return ""
  return reasons.get(HOLD_REASON_LABELS.get(reason) ?? reason) ?? reasons.get("held")
}

function normalizeSupervisor(raw: unknown): RailSupervisor | undefined {
  if (!isRecord(raw)) return undefined
  const rawStatus = asString(raw.status)
  const status = rawStatus && rawStatus.length <= 32 && SAFE_CODE_RE.test(rawStatus) && !isSecretLike(rawStatus)
    ? rawStatus
    : "unknown"
  return {
    status,
    lastSeenAt: asNullableNumber(raw.lastSeenAt),
    lastEventAt: asNullableNumber(raw.lastEventAt),
    estimatedTokens: asNullableNonNegativeInt(raw.estimatedTokens),
    compactions: asNonNegativeInt(raw.compactions, 0),
    lastError: asSafeCode(raw.lastError),
    knowledgePending: asNonNegativeInt(raw.knowledgePending, 0),
  }
}

export function isSupervisorAttentionNeeded(sup: RailSupervisor | null | undefined): boolean {
  if (!sup) return false
  if (sup.lastError !== null) return true
  const s = sup.status.toLowerCase()
  return s === "error" || s === "degraded" || s === "blocked" || s === "stopped"
}

function normalizeDecision(raw: unknown): RailDecision | null {
  if (!isRecord(raw)) return null
  const id = asString(raw.id).trim()
  if (!id || !SAFE_DECISION_ID_RE.test(id)) return null
  const stationId = typeof raw.stationId === "string" && SAFE_ID_RE.test(raw.stationId) ? raw.stationId : null
  const orderId = typeof raw.orderId === "string" && SAFE_ID_RE.test(raw.orderId) ? raw.orderId : null
  const options: RailDecisionOption[] = []
  if (Array.isArray(raw.options)) {
    for (const opt of raw.options) {
      if (options.length >= 8) break
      if (!isRecord(opt) || typeof opt.id !== "string" || !SAFE_ID_RE.test(opt.id)) continue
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
  // Older servers encode decisionCategory as a fixed prefix. Never infer it from prose.
  const question = sanitizeDecisionText(raw.question, 400, "Decision needed")
  const prefix = ["security", "product-purpose", "uncategorized"].find(category => question.startsWith(`[${category}] `))
  const category = raw.category ?? prefix
  const prompt = prefix ? question.slice(prefix.length + 3) : question
  const reason = asSafeCode(raw.reason)
  return {
    id,
    stationId,
    orderId,
    question: decisionPrompt(prompt, reason, raw.source, category),
    personal: raw.source === "program" || category === "security" || category === "product-purpose",
    options,
    createdAt: asNullableNumber(raw.createdAt),
    reason,
  }
}

function normalizeProgram(raw: unknown): RailProgram | null {
  if (!isRecord(raw)) return null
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
    updatedAt: asNullableNumber(raw.updatedAt),
  }
}

export function isSafeGitHubIssueUrl(url: unknown): url is string {
  return typeof url === "string" && url.length <= 300 && GITHUB_ISSUE_URL_RE.test(url)
}

function deriveIssueUrlFromSource(source: string | null): string | null {
  if (!source) return null
  const match = GITHUB_SOURCE_RE.exec(source)
  if (!match) return null
  const url = `https://github.com/${match[1].toLowerCase()}/issues/${match[2]}`
  return isSafeGitHubIssueUrl(url) ? url : null
}

function asNullableNonNegativeInt(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) return null
  return value
}

function asSafeCode(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0) return null
  return SAFE_CODE_RE.test(value) && !isSecretLike(value) ? value : "redacted_error"
}

function normalizeAutomationSkips(raw: unknown): RailAutomationSkips {
  const src = isRecord(raw) ? raw : {}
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

function normalizeAutomationHistoryEntry(raw: unknown): RailAutomationHistoryEntry | null {
  if (!isRecord(raw)) return null
  const at = asNullableNumber(raw.at)
  if (at === null) return null
  const source = typeof raw.source === "string" && GITHUB_SOURCE_RE.test(raw.source) ? raw.source : null
  const issueUrl = isSafeGitHubIssueUrl(raw.issueUrl) ? raw.issueUrl : deriveIssueUrlFromSource(source)
  const issueNumber =
    typeof raw.issueNumber === "number" && Number.isInteger(raw.issueNumber) && raw.issueNumber >= 1
      ? raw.issueNumber
      : null
  const orderId = typeof raw.orderId === "string" && SAFE_ID_RE.test(raw.orderId) ? raw.orderId : null
  return {
    runId: asString(raw.runId),
    at,
    status: asSafeCode(raw.status) ?? "unknown",
    reason: asSafeCode(raw.reason),
    orderId,
    source,
    issueNumber,
    issueUrl,
    skips: normalizeAutomationSkips(raw.skips),
  }
}

function normalizeAutomation(raw: unknown): RailAutomation | null {
  if (!isRecord(raw)) return null
  const jobId = asString(raw.jobId).trim()
  if (!jobId || !SAFE_ID_RE.test(jobId)) return null
  const kind = raw.kind === "agent" || raw.kind === "deterministic" ? raw.kind : null
  if (!kind || typeof raw.paused !== "boolean") return null
  const activeSource =
    typeof raw.activeSource === "string" && GITHUB_SOURCE_RE.test(raw.activeSource)
      ? raw.activeSource
      : null
  const activeIssueUrl = isSafeGitHubIssueUrl(raw.activeIssueUrl)
    ? raw.activeIssueUrl
    : deriveIssueUrlFromSource(activeSource)
  const activeOrderId =
    typeof raw.activeOrderId === "string" && SAFE_ID_RE.test(raw.activeOrderId)
      ? raw.activeOrderId
      : null
  const stations = Array.isArray(raw.stations)
    ? raw.stations.filter((s): s is string => typeof s === "string" && SAFE_ID_RE.test(s)).slice(0, 64)
    : null
  const rawCounts = isRecord(raw.counts) ? raw.counts : null
  const counts: RailAutomationCounts = {
    runs: rawCounts ? asNullableNonNegativeInt(rawCounts.runs) : null,
    agents: rawCounts ? asNullableNonNegativeInt(rawCounts.agents) : null,
    // Keep null when server omitted counts so UI distinguishes unknown from measured 0.
    skips: rawCounts ? asNullableNonNegativeInt(rawCounts.skips) : null,
  }
  const rawControls = isRecord(raw.controls) ? raw.controls : null
  const controls: RailAutomationControls | null =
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
        .map(normalizeAutomationHistoryEntry)
        .filter((e): e is RailAutomationHistoryEntry => e !== null)
        .slice(0, 20)
    : []

  return {
    jobId,
    kind,
    paused: raw.paused,
    nextDue: asNullableNumber(raw.nextDue),
    lastAttempt: asNullableNumber(raw.lastAttempt),
    lastSuccess: asNullableNumber(raw.lastSuccess),
    skipped: asNonNegativeInt(raw.skipped, 0),
    lastError: asSafeCode(raw.lastError),
    lockActive: asBoolean(raw.lockActive, false),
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

function normalizePrState(raw: unknown): RailPrState | undefined {
  if (!isRecord(raw)) return undefined
  const state = asString(raw.state)
  const source = asString(raw.source)
  if (!VALID_PR_STATES.has(state) || !VALID_PR_SOURCES.has(source)) return undefined
  return {
    state: state as RailPrState["state"],
    checkedAt: asNullableNumber(raw.checkedAt),
    source: source as RailPrState["source"],
    stale: asBoolean(raw.stale, false),
  }
}

/** Null when the server sent none (an older one) or sent something else than a checklist. */
function normalizeProgress(raw: unknown, evidence: { state: string; phase?: string; stage: string; outcome: string }): RailProgress | null {
  if (!isRecord(raw) || !Array.isArray(raw.steps)) return null
  const steps = raw.steps.filter(isRecord).map((s, i, list) => ({
    text: displayStage(asString(s.text), evidence.phase),
    status: RAIL_STEP_STATUSES.find((known) => known === s.status) ?? "pending",
    note: progressNote(s, evidence, i === list.length - 1),
  }))
  if (steps.length === 0) return null
  const pr = isRecord(raw.pr) ? raw.pr : null
  const prState = normalizePrState(raw.prState)
  const url = asString(pr?.url)
  const activity = isRecord(raw.activity) ? raw.activity : null
  const count = asNonNegativeInt(activity?.count, 0)
  return {
    claimed: asBoolean(raw.claimed, false),
    steps,
    facts: Array.isArray(raw.facts) ? raw.facts.filter(safeFact) : [],
    title: sanitizeDecisionText(raw.title, 120) || null,
    pr: pr && typeof pr.number === "number" ? { number: pr.number, url: PR_URL_RE.test(url) ? url : null } : null,
    ...(prState ? { prState } : {}),
    links: (Array.isArray(raw.links) ? raw.links : [])
      .filter(isRecord)
      .map((l) => ({ label: asString(l.label), url: asString(l.url) }))
      .filter((l) => ADMIN_URL_RE.test(l.url)),
    activity: activity && {
      state: activity.state === "active" && count > 0 ? "active" : activity.state === "idle" ? "idle" : "unknown",
      count,
      lastAt: asNullableNumber(activity.lastAt),
      agents: Array.isArray(activity.agents)
        ? activity.agents.filter(isRecord).map((a) => ({ role: asString(a.role, "agent"), title: asString(a.title) }))
        : [],
    },
  }
}

function displayStage(stage: string, phase?: string) {
  if (phase === "parked" || stage.startsWith("Parked (")) return "Parked"
  if (stage === "failed, needs you") return "failed"
  if (stage === "escalated, needs you") return "escalated"
  return stage
}

function normalizeNode(raw: unknown, fallbackStage: string): RailNode | null {
  if (!isRecord(raw)) return null
  const id = asString(raw.id).trim()
  if (!id) return null
  const lane = asString(raw.lane)
  const phase = typeof raw.phase === "string" && raw.phase.length > 0 ? raw.phase : undefined
  const nodeStage = typeof raw.nodeStage === "string" && raw.nodeStage.length > 0 ? raw.nodeStage : undefined
  const dependsOn = Array.isArray(raw.dependsOn) ? raw.dependsOn.filter((d): d is string => typeof d === "string") : undefined
  const waitingOn = Array.isArray(raw.waitingOn) ? raw.waitingOn.filter((d): d is string => typeof d === "string") : undefined
  const dismissed = typeof raw.dismissed === "boolean" ? raw.dismissed : undefined
  const holdReason = normalizeHoldReason(raw.holdReason)
  const state = displayStage(asString(raw.state, "unknown"))
  const stage = displayStage(nodeStage ?? fallbackStage, phase)
  return {
    id,
    station: asString(raw.station, "unknown"),
    state,
    progress: normalizeProgress(raw.progress, { state, phase, stage, outcome: asString(raw.outcome) }),
    ...(holdReason !== undefined ? { holdReason } : {}),
    ...(VALID_COLUMNS.has(lane) ? { lane: lane as RailColumn } : {}),
    ...(phase !== undefined ? { phase } : {}),
    ...(nodeStage !== undefined ? { nodeStage: stage } : {}),
    ...(dependsOn !== undefined ? { dependsOn } : {}),
    ...(waitingOn !== undefined ? { waitingOn } : {}),
    ...(dismissed !== undefined ? { dismissed } : {}),
  }
}

function normalizeCard(raw: unknown): RailCard | null {
  if (!isRecord(raw)) return null
  const id = asString(raw.id).trim()
  const column = asString(raw.column)
  if (!id || !VALID_COLUMNS.has(column)) return null

  const stations = Array.isArray(raw.stations)
    ? raw.stations.filter((s): s is string => typeof s === "string" && s.length > 0)
    : []

  // A legacy order stage is node evidence only for a single-node order.
  const fallbackStage = Array.isArray(raw.nodes) && raw.nodes.length === 1 ? asString(raw.stage) : ""
  const nodes = Array.isArray(raw.nodes)
    ? raw.nodes.map(node => normalizeNode(node, fallbackStage)).filter((n): n is RailNode => n !== null)
    : []

  const agent = typeof raw.agent === "string" && raw.agent.length > 0 ? raw.agent : null
  const holdReason = normalizeHoldReason(raw.holdReason)

  return {
    id,
    column: column as RailColumn,
    stage: displayStage(asString(raw.stage, column)),
    ...(typeof raw.replacedBy === "string" ? { replacedBy: raw.replacedBy } : {}),
    stations,
    agent,
    createdAt: asNullableNumber(raw.createdAt),
    updatedAt: asNullableNumber(raw.updatedAt),
    startedAt: asNullableNumber(raw.startedAt),
    needsApproval: asBoolean(raw.needsApproval, false),
    blocked: asBoolean(raw.blocked, false),
    ...(holdReason !== undefined ? { holdReason } : {}),
    nodes,
  }
}

function normalizeStationAssignment(raw: unknown): RailStationAssignment | null {
  if (!isRecord(raw)) return null
  const orderId = asString(raw.orderId).trim()
  const nodeId = asString(raw.nodeId).trim()
  const status = asString(raw.status)
  if (!orderId || !nodeId || !VALID_ASSIGNMENT_STATUSES.has(status)) return null

  const trimmedAgent = typeof raw.agent === "string" ? raw.agent.trim() : ""
  const agent = trimmedAgent.length > 0 ? trimmedAgent : null
  return {
    orderId,
    nodeId,
    status: status as RailAssignmentStatus,
    agent,
    updatedAt: asNullableNumber(raw.updatedAt),
    needsApproval: asBoolean(raw.needsApproval, false),
    blocked: asBoolean(raw.blocked, status === "failed" || status === "uncertain"),
  }
}

function normalizeStation(raw: unknown): RailStation | null {
  if (!isRecord(raw)) return null
  const id = asString(raw.id).trim()
  const status = asString(raw.status)
  if (!id || !VALID_STATION_STATUSES.has(status)) return null

  const active = Array.isArray(raw.active)
    ? raw.active
        .map(normalizeStationAssignment)
        .filter((a): a is RailStationAssignment => a !== null)
    : []

  const capacity =
    typeof raw.capacity === "number" && Number.isInteger(raw.capacity) && raw.capacity >= 1
      ? raw.capacity
      : null

  const trimmedAgent = typeof raw.agent === "string" ? raw.agent.trim() : ""
  const agent = trimmedAgent.length > 0 ? trimmedAgent : null
  const supervisor = normalizeSupervisor(raw.supervisor)

  return {
    id,
    status: status as RailStationStatus,
    agent,
    capacity,
    activeCount: Math.max(asNonNegativeInt(raw.activeCount, active.length), active.length),
    queuedCount: asNonNegativeInt(raw.queuedCount, 0),
    needsApproval: asBoolean(raw.needsApproval, false),
    blocked: asBoolean(raw.blocked, status === "blocked"),
    active,
    ...(supervisor !== undefined ? { supervisor } : {}),
  }
}

export function normalizeSnapshot(raw: unknown): NormalizeResult {
  if (!isRecord(raw)) {
    return { ok: false, error: "Invalid snapshot payload" }
  }
  if (typeof raw.asOf !== "number" || !Number.isFinite(raw.asOf)) {
    return { ok: false, error: "Snapshot missing valid asOf timestamp" }
  }
  if (!Array.isArray(raw.cards)) {
    return { ok: false, error: "Snapshot missing cards array" }
  }
  if (raw.stations !== undefined && !Array.isArray(raw.stations)) {
    return { ok: false, error: "Snapshot has invalid stations field" }
  }
  if (raw.automations !== undefined && !Array.isArray(raw.automations)) {
    return { ok: false, error: "Snapshot has invalid automations field" }
  }
  if (raw.decisions !== undefined && !Array.isArray(raw.decisions)) {
    return { ok: false, error: "Snapshot has invalid decisions field" }
  }
  if (raw.programs !== undefined && !Array.isArray(raw.programs)) {
    return { ok: false, error: "Snapshot has invalid programs field" }
  }

  const rawSettings = isRecord(raw.settings) ? raw.settings : {}
  const settings: RailSettings = {
    servedRetentionHours: Math.max(
      0,
      asFiniteNumber(rawSettings.servedRetentionHours, DEFAULT_RAIL_SETTINGS.servedRetentionHours),
    ),
    autoRefreshSeconds: Math.max(
      0,
      asFiniteNumber(rawSettings.autoRefreshSeconds, DEFAULT_RAIL_SETTINGS.autoRefreshSeconds),
    ),
    showAgent: asBoolean(rawSettings.showAgent, DEFAULT_RAIL_SETTINGS.showAgent),
    showElapsedTime: asBoolean(rawSettings.showElapsedTime, DEFAULT_RAIL_SETTINGS.showElapsedTime),
    highlightApprovals: asBoolean(
      rawSettings.highlightApprovals,
      DEFAULT_RAIL_SETTINGS.highlightApprovals,
    ),
  }

  const cards = raw.cards.map(normalizeCard).filter((c): c is RailCard => c !== null)
  const stations =
    raw.stations === undefined
      ? null
      : raw.stations.map(normalizeStation).filter((s): s is RailStation => s !== null)
  const automations =
    raw.automations === undefined
      ? null
      : raw.automations.map(normalizeAutomation).filter((a): a is RailAutomation => a !== null)
  const decisions =
    raw.decisions === undefined
      ? null
      : raw.decisions
          .map(normalizeDecision)
          .filter((d): d is RailDecision => d !== null)
          .slice(0, 50)
  const programs =
    raw.programs === undefined
      ? []
      : raw.programs
          .map(normalizeProgram)
          .filter((p): p is RailProgram => p !== null)
          .slice(0, 50)

  const rawCounts = isRecord(raw.counts) ? raw.counts : {}
  const counts: RailCounts = {
    orders: asNonNegativeInt(
      rawCounts.orders,
      cards.filter((c) => c.column === "orders").length,
    ),
    cooking: asNonNegativeInt(
      rawCounts.cooking,
      cards.filter((c) => c.column === "cooking").length,
    ),
    served: asNonNegativeInt(
      rawCounts.served,
      cards.filter((c) => c.column === "served").length,
    ),
  }

  const total = asNonNegativeInt(raw.total, cards.length)

  return {
    ok: true,
    snapshot: {
      asOf: raw.asOf,
      settings,
      counts,
      total,
      cards,
      stations,
      automations,
      decisions,
      programs,
    },
  }
}

export function deriveAutomationStatus(auto: RailAutomation | null): RailAutomationStatus {
  if (!auto) return "unknown"
  if (auto.paused) return "paused"
  if (auto.lockActive) return "locked"
  if (auto.lastError) return "error"
  return "active"
}

export function summarizeAutomations(automations: RailAutomation[] | null): RailAutomationSummary {
  const summary: RailAutomationSummary = {
    total: 0,
    active: 0,
    paused: 0,
    locked: 0,
    errors: 0,
    unknown: 0,
  }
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

export function formatCadence(auto: RailAutomation): string {
  if (!auto.cron && !auto.zone && auto.catchupMs === null) return "Unknown cadence"
  const parts: string[] = []
  parts.push(auto.cron ?? "cron unknown")
  parts.push(auto.zone ?? "zone unknown")
  if (auto.catchupMs === null) {
    parts.push("catchup unknown")
  } else if (auto.catchupMs === 0) {
    parts.push("no catchup")
  } else if (auto.catchupMs % 60_000 === 0) {
    parts.push(`catchup ${auto.catchupMs / 60_000}m`)
  } else {
    parts.push(`catchup ${Math.ceil(auto.catchupMs / 1000)}s`)
  }
  return parts.join(" · ")
}

export function formatTimestampLabel(ts: number | null, emptyLabel = "Unknown"): string {
  if (ts === null || !Number.isFinite(ts)) return emptyLabel
  try {
    return new Date(ts).toISOString().replace("T", " ").slice(0, 19) + "Z"
  } catch {
    return emptyLabel
  }
}

export function formatSkipBreakdown(skips: RailAutomationSkips | null | undefined): string {
  if (!skips) return ""
  const entries: Array<[string, number]> = [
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
  const nonZero = entries.filter(([, n]) => n > 0).map(([label, n]) => `${n} ${label}`)
  return nonZero.length > 0 ? nonZero.join(" · ") : "0 skips"
}

export function buildScheduleGuidance(
  jobId: string,
  action: RailAutomationAction,
  controls: RailAutomationControls | null | undefined,
): RailAutomationGuidance {
  if (!controls) {
    return {
      allowed: false,
      command: null,
      message: "Schedule controls unknown on this server snapshot — no change was made. Update the server or manage this job from a Head Chef session.",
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
      message: `Schedule controls unavailable (${why}) — no change was made. Open a Head Chef session to manage "${jobId}".`,
    }
  }
  const command = `pass_schedule({ jobId: ${JSON.stringify(jobId)}, action: ${JSON.stringify(action)} })`
  return {
    allowed: true,
    command,
    message: `Requires verified Head Chef consent — no change was made. Run ${command} in a Head Chef session.`,
  }
}

export function summarizeStations(stations: RailStation[] | null): RailStationSummary {
  const summary: RailStationSummary = {
    total: 0,
    cooking: 0,
    active: 0,
    idle: 0,
    queued: 0,
    held: 0,
    blocked: 0,
    needsApproval: 0,
  }
  if (!Array.isArray(stations)) return summary
  summary.total = stations.length
  for (const st of stations) {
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

export function filterStations(
  stations: RailStation[],
  filter: "all" | "active" | "idle",
): RailStation[] {
  if (filter === "active") return stations.filter((s) => s.status !== "idle")
  if (filter === "idle") return stations.filter((s) => s.status === "idle")
  return stations
}

export function buildSnapshotInput(query: string, offset: number): RailSnapshotInput {
  const safeOffset =
    typeof offset === "number" && Number.isFinite(offset) && offset > 0
      ? Math.floor(offset)
      : 0
  return {
    query: typeof query === "string" ? query : "",
    offset: safeOffset,
  }
}

export function locationKey(server: string | null | undefined, directory: string | null | undefined): string {
  const srv = typeof server === "string" && server.length > 0 ? server : "local"
  const dir = typeof directory === "string" ? directory : ""
  return `${srv}\0${dir}`
}

export function workspaceLabel(directory: string | null | undefined): string {
  if (!directory) return ""
  const trimmed = directory.replace(/\/+$/, "")
  if (!trimmed) return "/"
  const idx = trimmed.lastIndexOf("/")
  return idx >= 0 ? trimmed.slice(idx + 1) : trimmed
}

export function formatElapsed(timestampMs: number | null, nowMs: number): string {
  if (timestampMs === null || !Number.isFinite(timestampMs)) return ""
  const deltaSec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000))
  if (deltaSec < 60) return `${deltaSec}s`
  const mins = Math.floor(deltaSec / 60)
  if (mins < 60) return `${mins}m`
  const hours = Math.floor(mins / 60)
  const remMins = mins % 60
  if (hours < 24) return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`
  const days = Math.floor(hours / 24)
  return `${days}d`
}

export function isQuietAssignment(assignment: RailStationAssignment, asOfMs: number): boolean {
  return (
    assignment.status === "running" &&
    assignment.updatedAt !== null &&
    asOfMs - assignment.updatedAt >= RAIL_QUIET_MS
  )
}

export function formatFreshness(asOfMs: number | null, nowMs: number): string {
  if (asOfMs === null || !Number.isFinite(asOfMs)) return ""
  const deltaSec = Math.max(0, Math.floor((nowMs - asOfMs) / 1000))
  if (deltaSec < 5) return "Updated just now"
  if (deltaSec < 60) return `Updated ${deltaSec}s ago`
  const mins = Math.floor(deltaSec / 60)
  if (mins < 60) return `Updated ${mins}m ago`
  const hours = Math.floor(mins / 60)
  return `Updated ${hours}h ago`
}

export function formatOrderUpdated(timestampMs: number | null, nowMs: number, label = "Order updated"): string {
  if (timestampMs === null || !Number.isFinite(timestampMs)) return ""
  const deltaSec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000))
  if (deltaSec < 5) return `${label} just now`
  return `${label} ${formatElapsed(timestampMs, nowMs)} ago`
}

export function staleAfterMs(autoRefreshSeconds: number): number {
  return (autoRefreshSeconds > 0 ? Math.max(autoRefreshSeconds * 2, 30) : 300) * 1000
}

export function isSnapshotStale(
  asOfMs: number | null,
  autoRefreshSeconds: number,
  nowMs: number,
): boolean {
  if (asOfMs === null || !Number.isFinite(asOfMs)) return false
  return nowMs - asOfMs > staleAfterMs(autoRefreshSeconds)
}

export function clampPollIntervalSeconds(autoRefreshSeconds: number): number | null {
  if (!Number.isFinite(autoRefreshSeconds) || autoRefreshSeconds <= 0) return null
  return Math.max(5, Math.min(3600, Math.floor(autoRefreshSeconds)))
}

// Self-contained mirror of src/rail/grouping.js so OpenCode Desktop's /api/plugin/gui bundle stays standalone.
// Parity is verified by test/pass/rail-grouping.test.mjs.
export type RailOrderTone = "accent" | "neutral" | "warning" | "success" | "subtle"

export interface RailOrderBadge {
  label: string
  symbol: string
  tone: RailOrderTone
}

export interface RailNodeClassification {
  lane: RailColumn
  phase: string
  stage: string
  blocked: boolean
  activeVerified: boolean
  dismissed: boolean
}

export interface RailTaskItem {
  key: string
  orderId: string
  nodeId: string
  station: string
  state: string
  taskName: string
  badge: RailOrderBadge
  lane: RailColumn
  phase: string
  stage: string
  blocked: boolean
  activeVerified: boolean
  activeCount: number
  dismissed: boolean
  needsApproval: boolean
  dependsOn: string[]
  waitingOn: string[]
  agent: string | null
  createdAt: number | null
  updatedAt: number | null
  startedAt: number | null
  progress: RailProgress | null
  card: RailCard
  node: RailNode
  synthetic: boolean
}

export interface RailOrderSummary {
  orderId: string
  badge: RailOrderBadge
  total: number
  done: number
  cooking: number
  orders: number
  blocked: number
  dismissed: number
  activeAgents: number
  progressLabel: string
}

export interface RailTaskCounts {
  orders: number
  cooking: number
  served: number
  verifiedActiveAgents: number
  coding: number
  waitingChecks: number
  blocked: number
}

export interface RailFlattenedBoard {
  items: RailTaskItem[]
  counts: RailTaskCounts
  orderSummaries: Map<string, RailOrderSummary>
  badges: Map<string, RailOrderBadge>
}

export function formatPrStatusLabel(
  pr: { number: number; url: string | null },
  prState?: RailPrState | null,
): string {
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

const ORDER_SYMBOLS = ["◆", "●", "▲", "■", "◇", "○", "★", "✚"] as const
const ORDER_TONES: readonly RailOrderTone[] = ["accent", "neutral", "warning", "success", "subtle"]
const MAX_BADGE_LABEL = 16
const FNV_OFFSET = 2166136261
const FNV_PRIME = 16777619
const MOD_36_4 = 36 ** 4
const WAIT_PHASES = new Set(["ci-wait", "review-wait", "merge-wait"])

function fnv1a32(str: string): number {
  let hash = FNV_OFFSET
  for (let i = 0; i < str.length; i += 1) {
    hash ^= str.charCodeAt(i)
    hash = Math.imul(hash, FNV_PRIME)
  }
  return hash >>> 0
}

function hashSuffix(str: string): string {
  return (fnv1a32(str) % MOD_36_4).toString(36).padStart(4, "0")
}

function tokenizeId(id: string): string[] {
  return String(id).split(/[-_]+/).filter(Boolean)
}

function clampLabel(text: string, maxLen = MAX_BADGE_LABEL): string {
  if (text.length <= maxLen) return text
  return text.slice(0, maxLen).replace(/[-_]+$/, "")
}

function pickInitialLabel(tokens: string[], fullId: string): string {
  if (tokens.length === 0) return hashSuffix(fullId)
  if (tokens.length === 1) {
    return tokens[0].length <= MAX_BADGE_LABEL
      ? tokens[0]
      : `${tokens[0].slice(0, MAX_BADGE_LABEL - 5)}-${hashSuffix(fullId)}`
  }
  const last = tokens[tokens.length - 1]
  if (last.length <= 2) {
    const joined = `${tokens[tokens.length - 2]}-${last}`
    if (joined.length <= MAX_BADGE_LABEL) return joined
  }
  if (last.length <= MAX_BADGE_LABEL) return last
  return `${last.slice(0, MAX_BADGE_LABEL - 5)}-${hashSuffix(fullId)}`
}

function findDifferingLabel(tokens: string[], allTokenLists: string[][], fullId: string): string {
  const diffIndices: number[] = []
  for (let i = 0; i < tokens.length; i += 1) {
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
  const stem = clampLabel(tokens[tokens.length - 1] ?? fullId, MAX_BADGE_LABEL - 5)
  return stem ? `${stem}-${suf}` : suf
}

export function assignOrderBadges(orderIds: Iterable<string>): Map<string, RailOrderBadge> {
  const unique = [...new Set([...orderIds].map(String))].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  const tokenMap = new Map(unique.map((id) => [id, tokenizeId(id)]))
  const labels = new Map<string, string>()

  for (const id of unique) {
    labels.set(id, pickInitialLabel(tokenMap.get(id) ?? [], id))
  }

  const findCollisions = () => {
    const groups = new Map<string, string[]>()
    for (const id of unique) {
      const lbl = labels.get(id) ?? ""
      const list = groups.get(lbl)
      if (list) list.push(id)
      else groups.set(lbl, [id])
    }
    return [...groups.values()].filter((g) => g.length > 1)
  }

  for (const group of findCollisions()) {
    const groupTokens = group.map((id) => tokenMap.get(id) ?? [])
    for (const id of group) {
      labels.set(id, findDifferingLabel(tokenMap.get(id) ?? [], groupTokens, id))
    }
  }

  for (const group of findCollisions()) {
    for (const id of group) {
      const current = labels.get(id) ?? ""
      const suf = hashSuffix(id)
      const stem = clampLabel(current, MAX_BADGE_LABEL - 5)
      labels.set(id, stem ? `${stem}-${suf}` : suf)
    }
  }

  const used = new Set<string>()
  const result = new Map<string, RailOrderBadge>()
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

function isActiveVerified(activity: RailActivity | null | undefined): boolean {
  return Boolean(activity?.state === "active" && activity.count > 0)
}

function normalizeNodeState(nodeState: string | undefined): string {
  const s = String(nodeState ?? "").toLowerCase().trim()
  if (s === "waiting for a cook") return "reserved"
  if (s.startsWith("running, no news") || s === "running") return "sent"
  return s
}

export function classifyNodeLane(input: {
  nodeState?: string
  held?: boolean
  needsApproval?: boolean
  dismissed?: boolean
  boardState?: string | null
  outcome?: string | null
  activity?: RailActivity | null
  prState?: RailPrState | null
  report?: boolean
  waitingOn?: string[] | null
} = {}): RailNodeClassification {
  const {
    nodeState,
    held = false,
    needsApproval = false,
    dismissed = false,
    boardState = null,
    outcome = null,
    activity = null,
    prState = null,
    report = false,
    waitingOn = null,
  } = input
  const activeVerified = isActiveVerified(activity)
  const state = normalizeNodeState(nodeState)
  const board = typeof boardState === "string" ? boardState.toUpperCase() : null
  const pr = prState?.state ?? null

  if (outcome === "landed-reconciliation") {
    return { lane: "orders", phase: "blocked", stage: "merged, reconcile evidence", blocked: true, activeVerified: false, dismissed: false }
  }

  if (dismissed) {
    return { lane: "served", phase: "dismissed", stage: "dismissed", blocked: false, activeVerified: false, dismissed: true }
  }
  if (state === "done" && !held && !needsApproval) {
    if (report) return { lane: "served", phase: "report-delivered", stage: "report delivered", blocked: false, activeVerified: false, dismissed: false }
    if (pr === "merged") return { lane: "served", phase: "served", stage: "merged", blocked: false, activeVerified: false, dismissed: false }
    if (pr === "closed") return { lane: "served", phase: "served", stage: "PR closed", blocked: false, activeVerified: false, dismissed: false }
    return { lane: "served", phase: "served", stage: "served", blocked: false, activeVerified: false, dismissed: false }
  }
  if (state === "cancelled" && !held) {
    return { lane: "served", phase: "cancelled", stage: "cancelled", blocked: false, activeVerified: false, dismissed: false }
  }
  if (state === "failed" || state === "uncertain" || board === "ESCALATED") {
    const stage = board === "ESCALATED" ? "escalated" : state === "uncertain" ? "uncertain" : "failed"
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
    return { lane: "orders", phase: isWaiting ? "waiting" : "queued", stage: isWaiting ? "waiting" : "queued", blocked: false, activeVerified: false, dismissed: false }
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
      return { lane: held ? "cooking" : "served", phase: "cancelled", stage: held ? "cancelled · slot held" : "cancelled", blocked: false, activeVerified, dismissed: false }
    }
    if (pr === "closed") {
      return { lane: "orders", phase: "blocked", stage: "PR closed", blocked: true, activeVerified, dismissed: false }
    }
    if (pr === "merged") {
      return { lane: "cooking", phase: "merge-wait", stage: "PR merged · awaiting Pass", blocked: false, activeVerified, dismissed: false }
    }
    if (board === "CI_RUNNING") return { lane: "cooking", phase: "ci-wait", stage: "CI wait", blocked: false, activeVerified, dismissed: false }
    if (board === "WAITING_REVIEW") return { lane: "cooking", phase: "review-wait", stage: "review wait", blocked: false, activeVerified, dismissed: false }
    if (board === "MERGE_CHECK" || board === "MERGED") return { lane: "cooking", phase: "merge-wait", stage: "merge wait", blocked: false, activeVerified, dismissed: false }
    if (board === "PR_OPEN" || outcome === "pr-open") return { lane: "cooking", phase: "ci-wait", stage: "PR open · CI wait", blocked: false, activeVerified, dismissed: false }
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
    return { lane: "orders", phase: "awaiting-pickup", stage: "awaiting pickup", blocked: false, activeVerified: false, dismissed: false }
  }
  return { lane: "orders", phase: "queued", stage: state || "queued", blocked: false, activeVerified: false, dismissed: false }
}

function inferBoardStateFromProgress(progress: RailProgress | null): string | null {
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

function classifyFallbackNode(card: RailCard, node: RailNode): RailNodeClassification {
  const state = String(node.state ?? "").toLowerCase().trim()
  const dismissed = node.dismissed === true || card.stage === "dismissed"
  const progress = node.progress ?? null
  const prState = progress?.prState ?? null
  const activity = progress?.activity ?? null

  if (dismissed) return classifyNodeLane({ nodeState: state, dismissed: true })
  if (state === "blocked-ci" || (state.includes("block") && !state.includes("unblock"))) {
    return { lane: "orders", phase: "blocked", stage: node.state, blocked: true, activeVerified: false, dismissed: false }
  }
  if (state === "pending-approval" || state === "waiting_approval" || state === "awaiting-approval") {
    return classifyNodeLane({ nodeState: "waiting", needsApproval: true })
  }
  if (
    state === "done" || state === "held" || state === "failed" || state === "cancelled" ||
    state === "uncertain" || state === "reserved" || state === "leased" || state === "waiting" ||
    state === "queued" || state === "sent" || state === "waiting for a cook" || state.startsWith("running, no news")
  ) {
    const isHeld = state === "held"
    const normalized = isHeld ? "done" : state
    const stage = node.nodeStage ?? (card.nodes.length === 1 ? card.stage : null)
    const boardState = stage === "escalated" ? "ESCALATED" : inferBoardStateFromProgress(progress)
    const report =
      card.stage === "report delivered" ||
      progress?.steps?.[progress.steps.length - 1]?.text === "Report delivered"
    return classifyNodeLane({
      nodeState: normalized,
      held: isHeld,
      needsApproval: Boolean(card.needsApproval && normalized !== "done" && normalized !== "cancelled"),
      boardState,
      activity,
      prState,
      report,
      waitingOn: Array.isArray(node.waitingOn) ? node.waitingOn : null,
    })
  }
  const col: RailColumn = VALID_COLUMNS.has(card.column) ? card.column : "orders"
  const activeVerified = isActiveVerified(activity)
  const blocked = Boolean(card.blocked && col !== "served")
  if (col === "served") {
    return { lane: "served", phase: "served", stage: card.stage || state || "served", blocked: false, activeVerified: false, dismissed: false }
  }
  if (col === "cooking") {
    return { lane: "cooking", phase: blocked ? "blocked" : "coding", stage: card.stage || state || "coding", blocked, activeVerified, dismissed: false }
  }
  return {
    lane: "orders",
    phase: card.needsApproval ? "awaiting-approval" : blocked ? "blocked" : "queued",
    stage: card.stage || state || "queued",
    blocked,
    activeVerified: false,
    dismissed: false,
  }
}

export function flattenCardsToTaskItems(cards: RailCard[]): RailFlattenedBoard {
  const safeCards = Array.isArray(cards) ? cards : []
  const badges = assignOrderBadges(safeCards.map((c) => c.id))
  const items: RailTaskItem[] = []

  for (const card of safeCards) {
    const badge = badges.get(card.id)!
    const rawNodes = Array.isArray(card.nodes) ? card.nodes : []
    const nodeList = rawNodes.length > 0
      ? rawNodes.map((n) => ({ node: n, synthetic: false }))
      : [{ node: { id: "order", station: card.stations[0] ?? "unknown", state: card.stage, progress: null }, synthetic: true }]

    for (const { node, synthetic } of nodeList) {
      const hasServerLane =
        Boolean(node.lane && VALID_COLUMNS.has(node.lane)) &&
        typeof node.phase === "string" &&
        typeof node.nodeStage === "string"

      const progress = node.progress ?? null
      const activity = progress?.activity ?? null
      const activeVerified = isActiveVerified(activity)

      const classified: RailNodeClassification = card.replacedBy
        ? { lane: "served", phase: "replaced", stage: `replaced by ${card.replacedBy}`, blocked: false, activeVerified: false, dismissed: false }
        : hasServerLane
        ? {
            lane: node.lane!,
            phase: node.phase!,
            stage: node.nodeStage!,
            blocked: node.phase === "blocked",
            activeVerified,
            dismissed: node.dismissed === true || node.phase === "dismissed" || card.stage === "dismissed",
          }
        : classifyFallbackNode(card, node)

      const dismissed = Boolean(classified.dismissed || node.dismissed === true || card.stage === "dismissed")
      const lane: RailColumn = dismissed ? "served" : classified.lane
      const dependsOn = Array.isArray(node.dependsOn) ? node.dependsOn : []
      const waitingOn = Array.isArray(node.waitingOn) ? node.waitingOn : []
      const taskName = progress?.title || (synthetic ? card.id : node.id)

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
        activeCount: classified.activeVerified && activity ? activity.count : 0,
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

  const orderSummaries = new Map<string, RailOrderSummary>()
  const counts: RailTaskCounts = {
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
