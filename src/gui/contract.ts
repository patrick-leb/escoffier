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

export interface RailProgress {
  /** The cook wrote the steps, so their ticks are its word. */
  claimed: boolean
  steps: RailStep[]
  facts: string[]
  title: string | null
  pr: { number: number; url: string | null } | null
  activity: RailActivity | null
}

export interface RailNode {
  id: string
  station: string
  state: string
  progress: RailProgress | null
}

export interface RailCard {
  id: string
  column: RailColumn
  stage: string
  stations: string[]
  agent: string | null
  createdAt: number | null
  updatedAt: number | null
  startedAt: number | null
  needsApproval: boolean
  blocked: boolean
  nodes: RailNode[]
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

export interface RailSnapshot {
  asOf: number
  settings: RailSettings
  counts: RailCounts
  total: number
  cards: RailCard[]
  stations: RailStation[] | null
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

/** Null when the server sent none (an older one) or sent something else than a checklist. */
function normalizeProgress(raw: unknown): RailProgress | null {
  if (!isRecord(raw) || !Array.isArray(raw.steps)) return null
  const steps = raw.steps.filter(isRecord).map((s) => ({
    text: asString(s.text),
    status: RAIL_STEP_STATUSES.find((known) => known === s.status) ?? "pending",
    note: asString(s.note) || null,
  }))
  if (steps.length === 0) return null
  const pr = isRecord(raw.pr) ? raw.pr : null
  const url = asString(pr?.url)
  const activity = isRecord(raw.activity) ? raw.activity : null
  const count = asNonNegativeInt(activity?.count, 0)
  return {
    claimed: asBoolean(raw.claimed, false),
    steps,
    facts: Array.isArray(raw.facts) ? raw.facts.filter((f): f is string => typeof f === "string") : [],
    title: asString(raw.title) || null,
    pr: pr && typeof pr.number === "number" ? { number: pr.number, url: PR_URL_RE.test(url) ? url : null } : null,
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

function normalizeNode(raw: unknown): RailNode | null {
  if (!isRecord(raw)) return null
  const id = asString(raw.id).trim()
  if (!id) return null
  return {
    id,
    station: asString(raw.station, "unknown"),
    state: asString(raw.state, "unknown"),
    progress: normalizeProgress(raw.progress),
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

  const nodes = Array.isArray(raw.nodes)
    ? raw.nodes.map(normalizeNode).filter((n): n is RailNode => n !== null)
    : []

  const agent = typeof raw.agent === "string" && raw.agent.length > 0 ? raw.agent : null

  return {
    id,
    column: column as RailColumn,
    stage: asString(raw.stage, column),
    stations,
    agent,
    createdAt: asNullableNumber(raw.createdAt),
    updatedAt: asNullableNumber(raw.updatedAt),
    startedAt: asNullableNumber(raw.startedAt),
    needsApproval: asBoolean(raw.needsApproval, false),
    blocked: asBoolean(raw.blocked, false),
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
    },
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
