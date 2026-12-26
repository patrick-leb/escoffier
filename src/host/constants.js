import crypto from "node:crypto"

export const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
export const SAFE_PROPOSAL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
export const COMPOSITE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9:._/#-]{0,199}$/
export const JIRA_SITE_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/
export const JIRA_KEY_RE = /^[A-Z][A-Z0-9_]{0,31}-[1-9][0-9]{0,9}$/
export const FORGE_REPO_RE = /^[a-z0-9][a-z0-9._-]{0,99}(?:\/[a-z0-9][a-z0-9._-]{0,99})+$/i
export const JIRA_SOURCE_RE = /^jira:([a-z0-9.-]+):([A-Z][A-Z0-9_]*-[1-9][0-9]*)$/
export const GITHUB_SOURCE_RE = /^github:([a-z0-9._-]+\/[a-z0-9._-]+)#([1-9][0-9]*)$/
export const DIRECT_SOURCE_RE = /^direct:([A-Za-z0-9][A-Za-z0-9_-]{0,63}):([A-Za-z0-9][A-Za-z0-9_-]{0,63})$/
export const BUILD_SOURCE_RE = /^build:([A-Za-z0-9][A-Za-z0-9_-]{0,63}):([A-Za-z0-9][A-Za-z0-9_-]{0,63})$/
export const ADMIN_SOURCE_RE = /^admin:([A-Za-z0-9][A-Za-z0-9_-]{0,63}):([A-Za-z0-9][A-Za-z0-9_-]{0,63})$/
export const SLACK_TEAM_RE = /^T[A-Z0-9]+$/
export const SLACK_CHANNEL_RE = /^C[A-Z0-9]+$/
export const VETTED_JIRA_TOOL_RE = /^[a-z0-9][a-z0-9_-]*_[a-z0-9][a-z0-9_-]*$/
export const FORBIDDEN_JIRA_TOOL_VERB_RE =
  /(?:^|[_-])(create|update|delete|remove|edit|write|patch|put|post|transition|assign|comment|link|unlink|move|close|reopen|exec|execute|shell|bash|run|eval|mutate|set)(?:$|[_-])/i

export const VALID_PROFILES = new Set(["home", "work"])
export const MODE_RANK = Object.freeze({ observe: 0, triage: 1, auto: 2 })
export const VALID_JOB_KINDS = new Set(["agent", "deterministic"])
export const VALID_REPORT_OUTCOMES = new Set([
  "claimed",
  "claim-conflict",
  "worktree-ready",
  "pr-open",
  "triaged",
  "done",
  "failed",
])
export const TERMINAL_OUTCOMES = new Set(["done", "failed", "parked", "triaged"])
// Pass tracks successful completion separately from what the station accomplished.
export const taskStateForOutcome = outcome => outcome === "triaged" ? "done" : outcome

export const MAX_CATCHUP_MS = 86_400_000
export const MAX_INTAKE_ITEMS = 100
// The most Pass stores per node.
export const MAX_BRIEF_LEN = 16_384
// Worst case is 3 UTF-8 bytes per character, which with the ref stays under Pass's 64 KiB task result.
export const MAX_SUMMARY_LEN = 20_000
export const SUMMARY_PREVIEW_LEN = 160
export const MAX_REVISION_LEN = 128
export const DEFAULT_LEASE_TTL_MS = 60_000
// Past its lease, a worker can no longer send the prompt it was binding a session for.
export const BINDING_STALE_MS = 2 * DEFAULT_LEASE_TTL_MS
export const DEFAULT_CONSENT_TTL_MS = 300_000
export const RETRY_DELAYS_MS = Object.freeze([30_000, 120_000, 480_000])

export const HEAD_AGENT_ID = "head-chef"
export const ABOYEUR_AGENT_ID = "aboyeur-jira"
export const STATION_AGENT_ID = "chef-de-partie"

export const HEAD_TOOLS = Object.freeze([
  "pass_status",
  "pass_plan",
  "pass_dispatch",
  "pass_schedule",
  "pass_briefing",
  "pass_settings",
  "pass_recover",
  "pass_knowledge",
  "pass_program",
])

export const STATION_TOOLS = Object.freeze(["pass_report", "pass_progress", "pass_admin", "pass_escalate"])

export const WORKTREE_SPACE = "worktree"
export const KNOWLEDGE_SPACE = "knowledge"
export const PROGRAM_SPACE = "program"
export const supervisorBindingKey = (stationId) => `supervisor:${stationId}`

export const REGISTER_PROJECT_TOOL = "pass_register_project"
export const HOME_HEAD_TOOLS = Object.freeze([...HEAD_TOOLS, REGISTER_PROJECT_TOOL])
export const HEAD_BUILTIN_TOOLS = Object.freeze(["question"])

export const KITCHEN_MEMORY_TOOLS = Object.freeze([
  "kitchen-memory_memory_get_context",
  "kitchen-memory_memory_search",
  "kitchen-memory_memory_store_message",
  "kitchen-memory_memory_add_preference",
  "kitchen-memory_memory_add_entity",
  "kitchen-memory_memory_add_fact",
  "kitchen-memory_memory_get_entity",
  "kitchen-memory_memory_create_relationship",
  "kitchen-memory_memory_get_conversation",
  "kitchen-memory_memory_list_sessions",
  "kitchen-memory_memory_export_graph",
  "kitchen-memory_memory_start_trace",
  "kitchen-memory_memory_record_step",
  "kitchen-memory_memory_complete_trace",
  "kitchen-memory_graph_query",
])

export function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

export function hasExactKeys(obj, requiredKeys) {
  if (!isPlainObject(obj)) return false
  const keys = Object.keys(obj)
  if (keys.length !== requiredKeys.length) return false
  for (const key of requiredKeys) {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) return false
  }
  return true
}

export function hasOnlyAllowedKeys(obj, allowedSet) {
  if (!isPlainObject(obj)) return false
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) return false
  }
  return true
}

export function isSafeId(value) {
  return typeof value === "string" && SAFE_ID_RE.test(value)
}

export function isSafeProposalId(value) {
  return typeof value === "string" && SAFE_PROPOSAL_ID_RE.test(value)
}

export function isValidSource(source) {
  if (typeof source !== "string" || source.length === 0 || source.length > 200) return false
  return DIRECT_SOURCE_RE.test(source) || BUILD_SOURCE_RE.test(source) || ADMIN_SOURCE_RE.test(source) || GITHUB_SOURCE_RE.test(source) || JIRA_SOURCE_RE.test(source)
}

export function isDirectSource(source) {
  return typeof source === "string" && DIRECT_SOURCE_RE.test(source)
}

export function isBuildSource(source) {
  return typeof source === "string" && BUILD_SOURCE_RE.test(source)
}

export function isAdminSource(source) {
  return typeof source === "string" && ADMIN_SOURCE_RE.test(source)
}

// Board ticket for a chat build. Lowercase, so it equals its worktree directory name.
export function buildTicket(orderId, nodeId) {
  return sanitizeSlug(`${orderId}-${nodeId}`)
}

export function canonicalJson(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`
  }
  const keys = Object.keys(value).sort()
  const entries = []
  for (const key of keys) {
    if (value[key] === undefined) continue
    entries.push(`${JSON.stringify(key)}:${canonicalJson(value[key])}`)
  }
  return `{${entries.join(",")}}`
}

export function sha256Hex(input) {
  return crypto.createHash("sha256").update(String(input), "utf8").digest("hex")
}

export function digestObject(value) {
  return sha256Hex(canonicalJson(value))
}

/** One value for the whole server: OpenCode loads a separate copy of these modules for every project. */
export function serverWide(name, make) {
  return (globalThis[Symbol.for(`escoffier.${name}`)] ??= make())
}

export function clampString(value, maxLen) {
  if (typeof value !== "string") return ""
  const cleaned = value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").trim()
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned
}

export function sanitizeSlug(value) {
  return String(value)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
}

export function isValidIanaZone(zone) {
  if (typeof zone !== "string" || zone.length === 0 || zone.length > 100) return false
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone })
    return true
  } catch {
    return false
  }
}

export function isValidCronFiveField(cron) {
  if (typeof cron !== "string") return false
  const parts = cron.trim().split(/\s+/)
  if (parts.length !== 5) return false
  return parts.every((field) => /^[0-9*,/-]+$/.test(field))
}
