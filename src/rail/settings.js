export const RAIL_RPC_ID = "escoffier.rail"
export const RAIL_PAGE_SIZE = 60
export const RAIL_MAX_QUERY_LENGTH = 256
export const RAIL_MAX_STATIONS = 256
export const RAIL_MAX_STATION_ACTIVE = 256

// Silence after which running work is shown as having no news.
export const RAIL_QUIET_MS = 2 * 60 * 60 * 1000

export const RAIL_STATION_STATUSES = Object.freeze([
  "idle",
  "queued",
  "cooking",
  "held",
  "blocked",
])

export const RAIL_ASSIGNMENT_STATUSES = Object.freeze([
  "running",
  "leased",
  "reserved",
  "held",
  "uncertain",
  "failed",
])

export const RAIL_PUBLIC_ROLES = Object.freeze([
  "head-chef",
  "sous-chef",
  "chef-de-partie",
  "aboyeur-jira",
])

export const RAIL_SETTINGS_BOUNDS = Object.freeze({
  servedRetentionHours: Object.freeze({ min: 1, max: 8760 }),
  autoRefreshSeconds: Object.freeze({ min: 5, max: 300 }),
})

export const DEFAULT_RAIL_SETTINGS = Object.freeze({
  servedRetentionHours: 24,
  autoRefreshSeconds: 10,
  showAgent: true,
  showElapsedTime: true,
  highlightApprovals: true,
})
