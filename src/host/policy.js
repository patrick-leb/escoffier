import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  FORBIDDEN_JIRA_TOOL_VERB_RE,
  FORGE_REPO_RE,
  JIRA_SITE_RE,
  MAX_CATCHUP_MS,
  MODE_RANK,
  SLACK_CHANNEL_RE,
  SLACK_TEAM_RE,
  VALID_JOB_KINDS,
  VALID_PROFILES,
  VETTED_JIRA_TOOL_RE,
  canonicalJson,
  digestObject,
  hasExactKeys,
  hasOnlyAllowedKeys,
  isPlainObject,
  isSafeId,
  isValidCronFiveField,
  isValidIanaZone,
  isValidSource,
  sha256Hex,
} from "./constants.js"
import { DEFAULT_RAIL_SETTINGS, RAIL_SETTINGS_BOUNDS } from "../rail/settings.js"
import { validateCompactionOptions } from "./compaction.js"

const POLICY_KEYS = [
  "version",
  "profile",
  "headRoot",
  "mode",
  "memory",
  "locations",
  "jobs",
  "catalog",
  "jiraReadTools",
  "slack",
]

const LOCATION_KEYS = ["root", "stations"]
const STATION_REG_KEYS = ["id", "manifest", "forgeRepo", "jiraSite", "legacy"]
const JOB_REG_KEYS = ["root", "stations", "job"]
const JOB_SPEC_KEYS = ["id", "kind", "cron", "zone", "paused", "catchupMs"]
const CATALOG_KEYS = ["product", "area", "station", "requires"]
const SLACK_KEYS = ["enabled", "team", "channels"]
const ALLOWED_RAIL_OPTION_KEYS = new Set([
  "servedRetentionHours",
  "autoRefreshSeconds",
  "showAgent",
  "showElapsedTime",
  "highlightApprovals",
])
const ALLOWED_OPTION_KEYS = new Set([
  "profile",
  "stations",
  "mode",
  "jobs",
  "catalog",
  "memory",
  "slack",
  "rail",
  "compaction",
])

export function validateRailOptions(rawRail) {
  if (rawRail === undefined) {
    return { ok: true, settings: { ...DEFAULT_RAIL_SETTINGS } }
  }
  if (!isPlainObject(rawRail)) {
    return { ok: false, reason: "invalid_options_rail" }
  }
  if (!hasOnlyAllowedKeys(rawRail, ALLOWED_RAIL_OPTION_KEYS)) {
    return { ok: false, reason: "unknown_options_rail_fields" }
  }

  let servedRetentionHours = DEFAULT_RAIL_SETTINGS.servedRetentionHours
  if (rawRail.servedRetentionHours !== undefined) {
    const v = rawRail.servedRetentionHours
    const { min, max } = RAIL_SETTINGS_BOUNDS.servedRetentionHours
    if (!Number.isInteger(v) || v < min || v > max) {
      return { ok: false, reason: "invalid_options_rail_served_retention_hours" }
    }
    servedRetentionHours = v
  }

  let autoRefreshSeconds = DEFAULT_RAIL_SETTINGS.autoRefreshSeconds
  if (rawRail.autoRefreshSeconds !== undefined) {
    const v = rawRail.autoRefreshSeconds
    const { min, max } = RAIL_SETTINGS_BOUNDS.autoRefreshSeconds
    if (!Number.isInteger(v) || v < min || v > max) {
      return { ok: false, reason: "invalid_options_rail_auto_refresh_seconds" }
    }
    autoRefreshSeconds = v
  }

  let showAgent = DEFAULT_RAIL_SETTINGS.showAgent
  if (rawRail.showAgent !== undefined) {
    if (typeof rawRail.showAgent !== "boolean") {
      return { ok: false, reason: "invalid_options_rail_flag" }
    }
    showAgent = rawRail.showAgent
  }

  let showElapsedTime = DEFAULT_RAIL_SETTINGS.showElapsedTime
  if (rawRail.showElapsedTime !== undefined) {
    if (typeof rawRail.showElapsedTime !== "boolean") {
      return { ok: false, reason: "invalid_options_rail_flag" }
    }
    showElapsedTime = rawRail.showElapsedTime
  }

  let highlightApprovals = DEFAULT_RAIL_SETTINGS.highlightApprovals
  if (rawRail.highlightApprovals !== undefined) {
    if (typeof rawRail.highlightApprovals !== "boolean") {
      return { ok: false, reason: "invalid_options_rail_flag" }
    }
    highlightApprovals = rawRail.highlightApprovals
  }

  return {
    ok: true,
    settings: {
      servedRetentionHours,
      autoRefreshSeconds,
      showAgent,
      showElapsedTime,
      highlightApprovals,
    },
  }
}

export function expandHome(inputPath, homeDir = os.homedir()) {
  if (typeof inputPath !== "string") return inputPath
  if (inputPath === "~") return homeDir
  if (inputPath.startsWith("~/")) return path.join(homeDir, inputPath.slice(2))
  return inputPath
}

export function resolveKitchenHome(env = process.env, homeDir = os.homedir()) {
  const configured = env.OPENCODE_KITCHEN_HOME
  if (configured && configured.trim().length > 0) {
    return path.resolve(expandHome(configured.trim(), homeDir))
  }
  return path.join(homeDir, ".opencode-kitchen")
}

export function getPrivateProfileDir(profile, kitchenHome) {
  return path.join(kitchenHome, "escoffier", profile)
}

export function getPrivatePolicyPath(profile, kitchenHome) {
  return path.join(getPrivateProfileDir(profile, kitchenHome), "policy.json")
}

export function getPassDbPath(profile, kitchenHome) {
  return path.join(getPrivateProfileDir(profile, kitchenHome), "pass.sqlite")
}

export function safeRealpath(targetPath) {
  try {
    return fs.realpathSync(targetPath)
  } catch {
    return null
  }
}

export function isPathInside(rootDir, candidatePath) {
  const rel = path.relative(rootDir, candidatePath)
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))
}

function assertOwnerOnly(targetPath, kind) {
  let stat
  try {
    stat = fs.lstatSync(targetPath)
  } catch {
    return { ok: false, reason: `missing_${kind}`, path: targetPath }
  }
  if (stat.isSymbolicLink()) {
    return { ok: false, reason: `symlink_${kind}`, path: targetPath }
  }
  if (kind === "dir" && !stat.isDirectory()) {
    return { ok: false, reason: "policy_dir_not_directory", path: targetPath }
  }
  if (kind === "file" && !stat.isFile()) {
    return { ok: false, reason: "policy_file_not_regular", path: targetPath }
  }
  if (process.platform !== "win32") {
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
      return { ok: false, reason: `unowned_${kind}`, path: targetPath }
    }
    const mode = stat.mode & 0o777
    const forbiddenMask = kind === "dir" ? 0o077 : 0o177
    if ((mode & forbiddenMask) !== 0) {
      return { ok: false, reason: `insecure_${kind}_permissions`, mode: mode.toString(8), path: targetPath }
    }
  }
  return { ok: true, stat }
}

function validateRelativeManifestPath(relPath) {
  if (typeof relPath !== "string" || relPath.length === 0 || relPath.length > 260) return false
  if (path.isAbsolute(relPath)) return false
  if (relPath.includes("\0")) return false
  const normalized = path.posix.normalize(relPath.replace(/\\/g, "/"))
  if (normalized === "." || normalized === ".." || normalized.startsWith("../") || normalized.startsWith("/")) {
    return false
  }
  return true
}

function validateJobSpec(job) {
  if (!hasExactKeys(job, JOB_SPEC_KEYS)) return "invalid_job_shape"
  if (!isSafeId(job.id)) return "invalid_job_id"
  if (!VALID_JOB_KINDS.has(job.kind)) return "invalid_job_kind"
  if (!isValidCronFiveField(job.cron)) return "invalid_job_cron"
  if (!isValidIanaZone(job.zone)) return "invalid_job_zone"
  if (typeof job.paused !== "boolean") return "invalid_job_paused"
  if (!Number.isInteger(job.catchupMs) || job.catchupMs < 0 || job.catchupMs > MAX_CATCHUP_MS) {
    return "invalid_job_catchup"
  }
  return null
}

function validateJiraReadTool(action) {
  if (typeof action !== "string" || action.length === 0 || action.length > 128) return false
  if (action.includes("*") || action.includes("?")) return false
  if (!VETTED_JIRA_TOOL_RE.test(action)) return false
  if (FORBIDDEN_JIRA_TOOL_VERB_RE.test(action)) return false
  return true
}

export function validatePolicyDocument(rawPolicy, expectedProfile) {
  if (!hasExactKeys(rawPolicy, POLICY_KEYS)) {
    return { ok: false, reason: "invalid_policy_schema" }
  }
  if (rawPolicy.version !== 1) {
    return { ok: false, reason: "unsupported_policy_version" }
  }
  if (!VALID_PROFILES.has(rawPolicy.profile)) {
    return { ok: false, reason: "invalid_policy_profile" }
  }
  if (expectedProfile && rawPolicy.profile !== expectedProfile) {
    return { ok: false, reason: "policy_profile_mismatch" }
  }
  if (typeof rawPolicy.headRoot !== "string" || !path.isAbsolute(rawPolicy.headRoot)) {
    return { ok: false, reason: "invalid_head_root" }
  }
  if (!(rawPolicy.mode in MODE_RANK)) {
    return { ok: false, reason: "invalid_policy_mode" }
  }
  if (typeof rawPolicy.memory !== "boolean") {
    return { ok: false, reason: "invalid_policy_memory" }
  }
  if (!Array.isArray(rawPolicy.locations) || rawPolicy.locations.length === 0) {
    return { ok: false, reason: "empty_policy_locations" }
  }

  const locationMap = new Map()
  const stationMap = new Map()
  const normalizedLocations = []

  for (const loc of rawPolicy.locations) {
    if (!hasExactKeys(loc, LOCATION_KEYS)) {
      return { ok: false, reason: "invalid_location_shape" }
    }
    if (typeof loc.root !== "string" || !path.isAbsolute(loc.root)) {
      return { ok: false, reason: "invalid_location_root" }
    }
    const canonicalRoot = safeRealpath(loc.root)
    if (!canonicalRoot) {
      return { ok: false, reason: "missing_location_root", root: loc.root }
    }
    if (locationMap.has(canonicalRoot)) {
      return { ok: false, reason: "duplicate_location_root", root: canonicalRoot }
    }
    if (!Array.isArray(loc.stations)) {
      return { ok: false, reason: "invalid_location_stations" }
    }

    const stationIdsAtRoot = new Set()
    const normalizedStations = []
    for (const st of loc.stations) {
      if (!hasExactKeys(st, STATION_REG_KEYS)) {
        return { ok: false, reason: "invalid_station_registration_shape" }
      }
      if (!isSafeId(st.id)) {
        return { ok: false, reason: "invalid_station_id", stationId: st.id }
      }
      if (stationMap.has(st.id)) {
        return { ok: false, reason: "duplicate_station_id", stationId: st.id }
      }
      if (!validateRelativeManifestPath(st.manifest)) {
        return { ok: false, reason: "invalid_station_manifest_path", stationId: st.id }
      }
      if (typeof st.forgeRepo !== "string" || !FORGE_REPO_RE.test(st.forgeRepo)) {
        return { ok: false, reason: "invalid_station_forge_repo", stationId: st.id }
      }
      if (rawPolicy.profile === "home") {
        if (st.jiraSite !== null) {
          return { ok: false, reason: "home_station_jira_site_forbidden", stationId: st.id }
        }
      } else {
        if (typeof st.jiraSite !== "string" || !JIRA_SITE_RE.test(st.jiraSite.toLowerCase())) {
          return { ok: false, reason: "work_station_invalid_jira_site", stationId: st.id }
        }
      }
      if (!isPlainObject(st.legacy)) {
        return { ok: false, reason: "invalid_station_legacy", stationId: st.id }
      }
      const normalizedLegacy = {}
      const legacyTargets = new Set()
      for (const [ticket, source] of Object.entries(st.legacy)) {
        if (typeof ticket !== "string" || ticket.length === 0 || ticket.length > 128) {
          return { ok: false, reason: "invalid_legacy_ticket_key", stationId: st.id }
        }
        if (!isValidSource(source)) {
          return { ok: false, reason: "invalid_legacy_source", stationId: st.id, ticket }
        }
        if (legacyTargets.has(source)) {
          return { ok: false, reason: "legacy_source_collision", stationId: st.id, source }
        }
        legacyTargets.add(source)
        normalizedLegacy[ticket] = source
      }

      const reg = {
        id: st.id,
        root: canonicalRoot,
        manifest: st.manifest,
        forgeRepo: st.forgeRepo.toLowerCase(),
        jiraSite: st.jiraSite === null ? null : st.jiraSite.toLowerCase(),
        legacy: normalizedLegacy,
      }
      stationMap.set(st.id, reg)
      stationIdsAtRoot.add(st.id)
      normalizedStations.push(reg)
    }

    locationMap.set(canonicalRoot, stationIdsAtRoot)
    normalizedLocations.push({ root: canonicalRoot, stations: normalizedStations })
  }

  const canonicalHeadRoot = safeRealpath(rawPolicy.headRoot)
  if (!canonicalHeadRoot || !locationMap.has(canonicalHeadRoot)) {
    return { ok: false, reason: "unregistered_head_root" }
  }

  // Validate jobs
  if (!Array.isArray(rawPolicy.jobs)) {
    return { ok: false, reason: "invalid_policy_jobs" }
  }
  const jobIds = new Set()
  const normalizedJobs = []
  for (const entry of rawPolicy.jobs) {
    if (!hasExactKeys(entry, JOB_REG_KEYS)) {
      return { ok: false, reason: "invalid_job_registration_shape" }
    }
    const jobRoot = safeRealpath(entry.root)
    if (!jobRoot || !locationMap.has(jobRoot)) {
      return { ok: false, reason: "unregistered_job_root" }
    }
    if (!Array.isArray(entry.stations) || entry.stations.length === 0) {
      return { ok: false, reason: "empty_job_stations" }
    }
    const rootStations = locationMap.get(jobRoot)
    const seenJobStations = new Set()
    for (const sid of entry.stations) {
      if (!rootStations.has(sid) || seenJobStations.has(sid)) {
        return { ok: false, reason: "invalid_job_station", stationId: sid }
      }
      seenJobStations.add(sid)
    }
    const jobErr = validateJobSpec(entry.job)
    if (jobErr) return { ok: false, reason: jobErr }
    if (jobIds.has(entry.job.id)) {
      return { ok: false, reason: "duplicate_job_id", jobId: entry.job.id }
    }
    jobIds.add(entry.job.id)
    normalizedJobs.push({
      root: jobRoot,
      stations: [...entry.stations],
      job: { ...entry.job },
    })
  }

  // Validate catalog
  if (!Array.isArray(rawPolicy.catalog)) {
    return { ok: false, reason: "invalid_policy_catalog" }
  }
  const areaKeys = new Set()
  const normalizedCatalog = []
  for (const item of rawPolicy.catalog) {
    if (!hasExactKeys(item, CATALOG_KEYS)) {
      return { ok: false, reason: "invalid_catalog_entry" }
    }
    if (typeof item.product !== "string" || item.product.length === 0 || item.product.length > 64) {
      return { ok: false, reason: "invalid_catalog_product" }
    }
    if (typeof item.area !== "string" || item.area.length === 0 || item.area.length > 64) {
      return { ok: false, reason: "invalid_catalog_area" }
    }
    if (!stationMap.has(item.station)) {
      return { ok: false, reason: "unregistered_catalog_station", station: item.station }
    }
    if (!Array.isArray(item.requires) || !item.requires.every((r) => typeof r === "string" && r.length > 0)) {
      return { ok: false, reason: "invalid_catalog_requires" }
    }
    const key = `${item.product}::${item.area}`
    if (areaKeys.has(key)) {
      return { ok: false, reason: "duplicate_catalog_area", key }
    }
    areaKeys.add(key)
    normalizedCatalog.push({
      product: item.product,
      area: item.area,
      station: item.station,
      requires: [...item.requires],
    })
  }

  // Validate jiraReadTools
  if (!Array.isArray(rawPolicy.jiraReadTools)) {
    return { ok: false, reason: "invalid_jira_read_tools" }
  }
  if (rawPolicy.profile === "home" && rawPolicy.jiraReadTools.length > 0) {
    return { ok: false, reason: "home_jira_tools_forbidden" }
  }
  const seenJiraTools = new Set()
  const normalizedJiraTools = []
  for (const toolAction of rawPolicy.jiraReadTools) {
    if (!validateJiraReadTool(toolAction) || seenJiraTools.has(toolAction)) {
      return { ok: false, reason: "unvetted_jira_tool", action: toolAction }
    }
    seenJiraTools.add(toolAction)
    normalizedJiraTools.push(toolAction)
  }

  // Validate slack
  if (!hasExactKeys(rawPolicy.slack, SLACK_KEYS)) {
    return { ok: false, reason: "invalid_slack_policy" }
  }
  if (typeof rawPolicy.slack.enabled !== "boolean") {
    return { ok: false, reason: "invalid_slack_enabled" }
  }
  if (!Array.isArray(rawPolicy.slack.channels)) {
    return { ok: false, reason: "invalid_slack_channels" }
  }
  const seenChannels = new Set()
  for (const ch of rawPolicy.slack.channels) {
    if (typeof ch !== "string" || !SLACK_CHANNEL_RE.test(ch) || seenChannels.has(ch)) {
      return { ok: false, reason: "invalid_slack_channel_id", channel: ch }
    }
    seenChannels.add(ch)
  }
  if (rawPolicy.profile === "home") {
    if (rawPolicy.slack.enabled !== false || rawPolicy.slack.team !== null || rawPolicy.slack.channels.length !== 0) {
      return { ok: false, reason: "home_slack_must_be_disabled" }
    }
  } else if (rawPolicy.slack.enabled) {
    if (typeof rawPolicy.slack.team !== "string" || !SLACK_TEAM_RE.test(rawPolicy.slack.team)) {
      return { ok: false, reason: "work_slack_invalid_team" }
    }
    if (rawPolicy.slack.channels.length === 0) {
      return { ok: false, reason: "work_slack_empty_channels" }
    }
  } else if (rawPolicy.slack.team !== null && (typeof rawPolicy.slack.team !== "string" || !SLACK_TEAM_RE.test(rawPolicy.slack.team))) {
    return { ok: false, reason: "invalid_slack_team" }
  }

  return {
    ok: true,
    policy: {
      version: 1,
      profile: rawPolicy.profile,
      headRoot: canonicalHeadRoot,
      mode: rawPolicy.mode,
      memory: rawPolicy.memory,
      locations: normalizedLocations,
      stationsById: stationMap,
      jobs: normalizedJobs,
      catalog: normalizedCatalog,
      jiraReadTools: normalizedJiraTools,
      slack: {
        enabled: rawPolicy.slack.enabled,
        team: rawPolicy.slack.team,
        channels: [...rawPolicy.slack.channels],
      },
    },
  }
}

export function loadStationManifest(stationReg, expectedProfile, homeDir = os.homedir()) {
  const joined = path.resolve(stationReg.root, stationReg.manifest)
  if (!isPathInside(stationReg.root, joined)) {
    return { ok: false, reason: "manifest_path_traversal", stationId: stationReg.id }
  }
  let stat
  try {
    stat = fs.lstatSync(joined)
  } catch {
    return { ok: false, reason: "missing_manifest", stationId: stationReg.id, path: joined }
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return { ok: false, reason: "unsafe_manifest_file", stationId: stationReg.id }
  }
  const realManifest = safeRealpath(joined)
  if (!realManifest || !isPathInside(stationReg.root, realManifest)) {
    return { ok: false, reason: "manifest_symlink_escape", stationId: stationReg.id }
  }

  let rawText
  let parsed
  try {
    rawText = fs.readFileSync(realManifest, "utf8")
    parsed = JSON.parse(rawText)
  } catch {
    return { ok: false, reason: "invalid_manifest_json", stationId: stationReg.id }
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, reason: "invalid_manifest_object", stationId: stationReg.id }
  }
  if (parsed.stationId !== stationReg.id) {
    return { ok: false, reason: "manifest_station_id_mismatch", stationId: stationReg.id }
  }
  if (parsed.profile !== expectedProfile) {
    return { ok: false, reason: "manifest_profile_mismatch", stationId: stationReg.id }
  }
  if (parsed.repoRoot !== undefined) {
    const manifestRoot = safeRealpath(path.resolve(expandHome(parsed.repoRoot, homeDir)))
    if (!manifestRoot || manifestRoot !== stationReg.root) {
      return { ok: false, reason: "manifest_repo_root_mismatch", stationId: stationReg.id }
    }
  }
  const limit = parsed.maxConcurrentWorktrees
  if (!Number.isInteger(limit) || limit < 1 || limit > 64) {
    return { ok: false, reason: "invalid_manifest_concurrency", stationId: stationReg.id }
  }
  const forgeType = parsed.forge?.type
  if (forgeType !== undefined && forgeType !== "github" && forgeType !== "gitlab") {
    return { ok: false, reason: "invalid_manifest_forge", stationId: stationReg.id }
  }
  if (expectedProfile === "home" && forgeType && forgeType !== "github") {
    return { ok: false, reason: "home_manifest_forge_mismatch", stationId: stationReg.id }
  }
  if (expectedProfile === "work" && parsed.intake?.provider && parsed.intake.provider !== "jira-mcp") {
    return { ok: false, reason: "work_manifest_intake_must_be_jira_mcp", stationId: stationReg.id }
  }

  return {
    ok: true,
    manifest: {
      ...parsed,
      repoRoot: stationReg.root,
      maxConcurrentWorktrees: limit,
    },
    manifestPath: realManifest,
    manifestDigest: sha256Hex(rawText),
  }
}

export function intersectProjectOptions(policy, options, canonicalDir) {
  if (!isPlainObject(options)) {
    return { ok: false, reason: "invalid_options_object" }
  }
  if (!hasOnlyAllowedKeys(options, ALLOWED_OPTION_KEYS)) {
    return { ok: false, reason: "unknown_option_fields" }
  }
  if (options.profile !== policy.profile) {
    return { ok: false, reason: "options_profile_mismatch" }
  }

  // Mode: can only narrow (observe < triage < auto)
  let effectiveMode = policy.mode
  if (options.mode !== undefined) {
    if (!(options.mode in MODE_RANK)) {
      return { ok: false, reason: "invalid_options_mode" }
    }
    if (MODE_RANK[options.mode] > MODE_RANK[policy.mode]) {
      return { ok: false, reason: "options_widens_mode" }
    }
    effectiveMode = options.mode
  }

  // Memory: can only disable
  let effectiveMemory = policy.memory
  if (options.memory !== undefined) {
    if (typeof options.memory !== "boolean") {
      return { ok: false, reason: "invalid_options_memory" }
    }
    if (options.memory === true && policy.memory === false) {
      return { ok: false, reason: "options_widens_memory" }
    }
    effectiveMemory = options.memory
  }

  // Stations: project selects subset of registered manifest paths under approved root.
  // On non-Head locations, options.stations must belong to canonicalDir; on Head, may select
  // manifest paths matching registered stations at canonicalDir (or all registered stations if
  // cross-repo coordination is used at Head; local dispatchable stations are intersected with canonicalDir).
  const isHeadLocation = canonicalDir === policy.headRoot
  const localRegistered = []
  for (const loc of policy.locations) {
    if (loc.root === canonicalDir) {
      localRegistered.push(...loc.stations)
    }
  }
  if (!isHeadLocation && localRegistered.length === 0) {
    return { ok: false, reason: "unregistered_location" }
  }

  // Omitted: every station registered at this root. An explicit [] activates none.
  const activeLocalStationIds = new Set(options.stations === undefined ? localRegistered.map((st) => st.id) : [])
  if (options.stations !== undefined) {
    if (!Array.isArray(options.stations)) {
      return { ok: false, reason: "invalid_options_stations" }
    }
    const seenPaths = new Set()
    for (const rel of options.stations) {
      if (!validateRelativeManifestPath(rel)) {
        return { ok: false, reason: "invalid_options_station_path", manifest: rel }
      }
      const norm = path.posix.normalize(rel.replace(/\\/g, "/"))
      if (seenPaths.has(norm)) {
        return { ok: false, reason: "duplicate_options_station", manifest: rel }
      }
      seenPaths.add(norm)

      const candidateAbs = path.resolve(canonicalDir, rel)
      if (!isPathInside(canonicalDir, candidateAbs)) {
        return { ok: false, reason: "options_station_path_traversal", manifest: rel }
      }
      const candidateReal = safeRealpath(candidateAbs)
      if (!candidateReal || !isPathInside(canonicalDir, candidateReal)) {
        return { ok: false, reason: "options_station_symlink_escape", manifest: rel }
      }

      const matched = localRegistered.find((st) => {
        const regReal = safeRealpath(path.resolve(st.root, st.manifest))
        return regReal && regReal === candidateReal
      })
      if (!matched) {
        return { ok: false, reason: "options_unregistered_station", manifest: rel }
      }
      activeLocalStationIds.add(matched.id)
    }
  }

  // Jobs: optional exact-value subset of policy.jobs
  let effectiveJobs = policy.jobs
  if (options.jobs !== undefined) {
    if (!Array.isArray(options.jobs)) {
      return { ok: false, reason: "invalid_options_jobs" }
    }
    const approvedByCanonical = new Map(policy.jobs.map((entry) => [canonicalJson(entry.job), entry]))
    const selected = []
    const seenIds = new Set()
    for (const optJob of options.jobs) {
      const err = validateJobSpec(optJob)
      if (err) return { ok: false, reason: `options_${err}` }
      if (seenIds.has(optJob.id)) return { ok: false, reason: "options_duplicate_job" }
      const match = approvedByCanonical.get(canonicalJson(optJob))
      if (!match) {
        return { ok: false, reason: "options_widens_jobs", jobId: optJob.id }
      }
      seenIds.add(optJob.id)
      selected.push(match)
    }
    effectiveJobs = selected
  }

  // Catalog: optional exact-value subset of policy.catalog
  let effectiveCatalog = policy.catalog
  if (options.catalog !== undefined) {
    if (!Array.isArray(options.catalog)) {
      return { ok: false, reason: "invalid_options_catalog" }
    }
    const approvedSet = new Set(policy.catalog.map((c) => canonicalJson(c)))
    const selected = []
    const seen = new Set()
    for (const item of options.catalog) {
      if (!hasExactKeys(item, CATALOG_KEYS)) {
        return { ok: false, reason: "invalid_options_catalog_entry" }
      }
      const canon = canonicalJson(item)
      if (!approvedSet.has(canon) || seen.has(canon)) {
        return { ok: false, reason: "options_widens_catalog" }
      }
      seen.add(canon)
      selected.push({ ...item, requires: [...item.requires] })
    }
    effectiveCatalog = selected
  }

  // Slack: can only disable or narrow channel subset
  let effectiveSlack = { ...policy.slack, channels: [...policy.slack.channels] }
  if (options.slack !== undefined) {
    if (!hasExactKeys(options.slack, SLACK_KEYS)) {
      return { ok: false, reason: "invalid_options_slack" }
    }
    if (typeof options.slack.enabled !== "boolean" || !Array.isArray(options.slack.channels)) {
      return { ok: false, reason: "invalid_options_slack" }
    }
    if (options.slack.enabled && !policy.slack.enabled) {
      return { ok: false, reason: "options_widens_slack_enabled" }
    }
    if (options.slack.enabled) {
      if (options.slack.team !== policy.slack.team) {
        return { ok: false, reason: "options_widens_slack_team" }
      }
      const allowedCh = new Set(policy.slack.channels)
      const narrowed = []
      const seenCh = new Set()
      for (const ch of options.slack.channels) {
        if (!allowedCh.has(ch) || seenCh.has(ch)) {
          return { ok: false, reason: "options_widens_slack_channels", channel: ch }
        }
        seenCh.add(ch)
        narrowed.push(ch)
      }
      if (narrowed.length === 0) {
        return { ok: false, reason: "options_empty_slack_channels" }
      }
      effectiveSlack = { enabled: true, team: policy.slack.team, channels: narrowed }
    } else {
      effectiveSlack = { enabled: false, team: null, channels: [] }
    }
  }

  // Rail: optional validated display preferences (no authority widening)
  const railCheck = validateRailOptions(options.rail)
  if (!railCheck.ok) return railCheck

  // Compaction: optional HQ opt-in window cap (only caps downward; never widens authority)
  const compactionCheck = validateCompactionOptions(options.compaction)
  if (!compactionCheck.ok) return compactionCheck

  // Filter effective jobs to only those whose root is registered
  const localJobs = effectiveJobs.filter((j) => j.root === canonicalDir)

  return {
    ok: true,
    effective: {
      profile: policy.profile,
      headRoot: policy.headRoot,
      canonicalDir,
      isHeadLocation,
      mode: effectiveMode,
      memory: effectiveMemory,
      locationRoots: policy.locations.map((loc) => loc.root),
      stationsById: policy.stationsById,
      localRegisteredStationIds: new Set(localRegistered.map((s) => s.id)),
      activeLocalStationIds,
      jobs: effectiveJobs,
      localJobs,
      catalog: effectiveCatalog,
      jiraReadTools: [...policy.jiraReadTools],
      slack: effectiveSlack,
      rail: railCheck.settings,
      compaction: compactionCheck.settings,
    },
  }
}

export function loadAndIntersectPolicy({
  options,
  locationDirectory,
  installedProfile,
  kitchenHome,
  homeDir = os.homedir(),
}) {
  if (!isPlainObject(options)) {
    return { ok: false, reason: "invalid_options" }
  }
  const profile = installedProfile ?? options.profile
  if (!VALID_PROFILES.has(profile)) {
    return { ok: false, reason: "invalid_profile" }
  }
  if (installedProfile && options.profile !== installedProfile) {
    return { ok: false, reason: "installed_profile_mismatch" }
  }

  const canonicalDir = safeRealpath(locationDirectory)
  if (!canonicalDir) {
    return { ok: false, reason: "invalid_location_directory" }
  }

  const profileDir = getPrivateProfileDir(profile, kitchenHome)
  const dirCheck = assertOwnerOnly(profileDir, "dir")
  if (!dirCheck.ok) return dirCheck

  const policyPath = getPrivatePolicyPath(profile, kitchenHome)
  const fileCheck = assertOwnerOnly(policyPath, "file")
  if (!fileCheck.ok) return fileCheck

  let rawPolicy
  try {
    rawPolicy = JSON.parse(fs.readFileSync(policyPath, "utf8"))
  } catch {
    return { ok: false, reason: "invalid_policy_json", path: policyPath }
  }

  const validated = validatePolicyDocument(rawPolicy, profile)
  if (!validated.ok) return validated

  // Load and verify every registered station manifest
  const manifestsById = new Map()
  const manifestDigests = {}
  const brokenStations = []
  for (const [stationId, stationReg] of [...validated.policy.stationsById]) {
    const loaded = loadStationManifest(stationReg, profile, homeDir)
    if (!loaded.ok && stationReg.root === canonicalDir) return loaded
    if (!loaded.ok) {
      // A lost file in another project must not stop every other station.
      brokenStations.push({ id: stationId, reason: loaded.reason })
      validated.policy.stationsById.delete(stationId)
      validated.policy.catalog = validated.policy.catalog.filter((c) => c.station !== stationId)
      validated.policy.jobs = validated.policy.jobs.filter((j) => !j.stations.includes(stationId))
      continue
    }
    manifestsById.set(stationId, loaded.manifest)
    manifestDigests[stationId] = loaded.manifestDigest
  }

  const intersected = intersectProjectOptions(validated.policy, options, canonicalDir)
  if (!intersected.ok) return intersected

  const policyRev = digestObject({
    policy: rawPolicy,
    effective: {
      profile: intersected.effective.profile,
      mode: intersected.effective.mode,
      memory: intersected.effective.memory,
      activeLocalStationIds: [...intersected.effective.activeLocalStationIds].sort(),
      jobs: intersected.effective.jobs,
      catalog: intersected.effective.catalog,
      slack: intersected.effective.slack,
    },
    manifestDigests,
  })

  return {
    ok: true,
    policyPath,
    dbPath: getPassDbPath(profile, kitchenHome),
    policyRev,
    manifestsById,
    manifestDigests,
    brokenStations,
    ...intersected.effective,
  }
}
