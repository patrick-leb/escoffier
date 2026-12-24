import fs from "node:fs"
import path from "node:path"
import { clampString, hasOnlyAllowedKeys, isPlainObject, isSafeId } from "./constants.js"
import { loadStationManifest, safeRealpath } from "./policy.js"
import { loadRegistrations } from "./registrations.js"
import { isValidBranch } from "../product/validation.js"

const RULE_KEYS = new Set(["maxConcurrentWorktrees", "requireCi", "baseBranch", "landing", "notes"])
const LANDINGS = ["pull-request", "merge"]
const MAX_NOTES_LEN = 4_000

function defaultBranch(root) {
  try {
    const head = fs.readFileSync(path.join(root, ".git", "refs", "remotes", "origin", "HEAD"), "utf8")
    return /^ref: refs\/remotes\/origin\/(\S+)\s*$/.exec(head)?.[1] ?? null
  } catch {
    return null
  }
}

function checksPullRequests(root) {
  const dir = path.join(root, ".github", "workflows")
  try {
    return fs.readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).some((f) =>
      // Comments out first: a workflow may explain why it does not run on pull requests.
      /\bpull_request\b/.test(fs.readFileSync(path.join(dir, f), "utf8").replace(/(^|\s)#.*$/gm, "")))
  } catch {
    return false
  }
}

const newManifest = (station) => ({
  stationId: station,
  profile: "home",
  projectPath: ".",
  sharedPaths: [],
  maxConcurrentWorktrees: 2,
  intake: {
    provider: "github-issues",
    query: "is:issue is:open label:chef-ready -label:in-progress -label:needs-human",
    claimLabel: "in-progress",
    blockedLabel: "needs-human",
  },
  forge: { type: "github", mergeMethod: "squash", deleteBranchOnMerge: true },
  approvalGate: {
    requireInternalReviewer: true,
    requireExternalApproval: false,
    minExternalApprovals: 0,
    requireAllThreadsResolved: false,
  },
  sensitivePaths: [".github/workflows/**", "**/.env*", "**/migrations/**", "**/auth/**", "**/security/**"],
  circuitBreakers: { maxInternalReviewRounds: 3, maxCiFixRounds: 5, maxExternalReviewCycles: 3, repeatFailureThreshold: 2 },
})

/** The rules a station can set for itself, as its file has them now. */
export const stationRules = (manifest) => ({
  maxConcurrentWorktrees: manifest?.maxConcurrentWorktrees ?? null,
  requireCi: manifest?.profile === "work" || manifest?.approvalGate?.requireCiGreen !== false,
  baseBranch: manifest?.forge?.baseBranch ?? null,
  landing: manifest?.profile !== "work" && manifest?.landing === "merge" ? "merge" : "pull-request",
  notes: clampString(manifest?.notes, MAX_NOTES_LEN) || null,
})

/** Checks changed rules. `notes: null` removes them. */
export function checkStationRules(patch, profile) {
  if (!isPlainObject(patch) || !hasOnlyAllowedKeys(patch, RULE_KEYS)) return { ok: false, reason: "invalid_station_patch" }
  const rules = { ...patch }
  const limit = rules.maxConcurrentWorktrees
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 64)) {
    return { ok: false, reason: "invalid_station_concurrency" }
  }
  if (rules.requireCi !== undefined && typeof rules.requireCi !== "boolean") return { ok: false, reason: "invalid_station_require_ci" }
  if (rules.requireCi === false && profile === "work") return { ok: false, reason: "ci_always_required_on_work" }
  if (rules.baseBranch !== undefined && !isValidBranch(rules.baseBranch)) return { ok: false, reason: "invalid_station_base_branch" }
  if (rules.landing !== undefined && !LANDINGS.includes(rules.landing)) return { ok: false, reason: "invalid_station_landing" }
  if (rules.landing === "merge" && profile === "work") return { ok: false, reason: "landing_is_home_only" }
  if (rules.notes !== undefined && rules.notes !== null) {
    rules.notes = clampString(rules.notes, Infinity)
    if (!rules.notes) return { ok: false, reason: "invalid_station_notes" }
    if (rules.notes.length > MAX_NOTES_LEN) {
      return { ok: false, reason: "station_notes_too_long", limit: MAX_NOTES_LEN, length: rules.notes.length }
    }
  }
  return { ok: true, rules }
}

export function withStationRules(manifest, { maxConcurrentWorktrees, requireCi, baseBranch, landing, notes }) {
  const next = { ...manifest }
  if (maxConcurrentWorktrees !== undefined) next.maxConcurrentWorktrees = maxConcurrentWorktrees
  if (requireCi !== undefined) next.approvalGate = { ...next.approvalGate, requireCiGreen: requireCi }
  if (baseBranch !== undefined) next.forge = { ...next.forge, baseBranch }
  if (landing !== undefined) next.landing = landing
  if (notes) next.notes = notes
  else if (notes === null) delete next.notes
  return next
}

export const describeRules = (rules) =>
  Object.entries(rules).map(([key, value]) =>
    key === "notes" && value ? `notes=${value.length} characters starting ${JSON.stringify(value.slice(0, 120).toWellFormed())}` : `${key}=${value}`)

/** Checks every requested station and works out its files. Reads only. */
export function planActivations({ activate, policy, kitchenHome }) {
  if (policy.profile !== "home" || !policy.isHeadLocation) return { ok: false, reason: "activation_is_home_head_only" }
  if (!Array.isArray(activate) || activate.length === 0) return { ok: false, reason: "invalid_activate_change" }
  let registered
  try {
    registered = loadRegistrations({ kitchenHome, policy })
  } catch {
    return { ok: false, reason: "registrations_unreadable" }
  }
  const plans = []
  for (const item of activate) {
    if (!isPlainObject(item) || !isSafeId(item.station) || plans.some((p) => p.station === item.station)) {
      return { ok: false, reason: "invalid_activate_change" }
    }
    const { station, ...asked } = item
    const checked = checkStationRules(asked, "home")
    if (!checked.ok) return { ...checked, stationId: station }
    if (policy.stationsById.has(station)) return { ok: false, reason: "station_already_active", stationId: station }
    const entry = registered.find((r) => r.station === station)
    if (!entry) {
      return { ok: false, reason: "station_not_registered", stationId: station, nextAction: "Register its project with pass_register_project first." }
    }
    if (!entry.forgeRepo) return { ok: false, reason: "station_without_github_repo", stationId: station }

    const root = safeRealpath(entry.root)
    if (!root) return { ok: false, reason: "missing_station_root", stationId: station }
    const reg = { id: station, root, manifest: `.opencode/stations/${station}.json`, forgeRepo: entry.forgeRepo, jiraSite: null, legacy: {} }
    const existing = loadStationManifest(reg, "home")
    if (!existing.ok && existing.reason !== "missing_manifest") return { ok: false, reason: existing.reason, stationId: station }

    if (existing.ok) {
      if (Object.keys(asked).length > 0) {
        return { ok: false, reason: "station_file_exists", stationId: station, nextAction: "This project already has its own station file. Turn the station on without extra rules, then change them with the station setting." }
      }
      if (!isValidBranch(existing.manifest.forge?.baseBranch)) {
        return { ok: false, reason: "base_branch_unknown", stationId: station, nextAction: `Ask the user to set forge.baseBranch in ${reg.manifest} of that project.` }
      }
      plans.push({ station, reg, product: entry.product, area: entry.area, asked: {}, manifest: null, rules: stationRules(existing.manifest) })
      continue
    }
    const baseBranch = asked.baseBranch ?? defaultBranch(root)
    if (!isValidBranch(baseBranch)) {
      return { ok: false, reason: "base_branch_unknown", stationId: station, nextAction: "Ask the user which branch pull requests go to, and pass it as baseBranch." }
    }
    // What was detected is written down here, so the user approves exactly what is applied.
    const rules = { requireCi: checksPullRequests(root), ...checked.rules, baseBranch }
    const manifest = withStationRules(newManifest(station), rules)
    plans.push({ station, reg, product: entry.product, area: entry.area, asked: rules, manifest, rules: stationRules(manifest) })
  }
  return { ok: true, plans }
}

/** Adds the stations to a private policy. A station whose file was lost is already there. */
export function addToPolicy(rawPolicy, plans) {
  for (const { station, reg, product, area } of plans) {
    if (!rawPolicy.locations.some((l) => l.stations.some((s) => s.id === station))) {
      const { root, ...entry } = reg
      const location = rawPolicy.locations.find((l) => safeRealpath(l.root) === root)
      if (location) location.stations.push(entry)
      else rawPolicy.locations.push({ root, stations: [entry] })
    }
    if (!rawPolicy.catalog.some((c) => c.product === product && c.area === area)) {
      rawPolicy.catalog.push({ product, area, station, requires: [] })
    }
  }
}
