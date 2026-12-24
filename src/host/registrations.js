import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  SAFE_ID_RE,
  digestObject,
  hasExactKeys,
  isPlainObject,
} from "./constants.js"
import {
  expandHome,
  getPrivateProfileDir,
  isPathInside,
  safeRealpath,
} from "./policy.js"

const REGISTRY_VERSION = 1
const REGISTRY_FILENAME = "registrations.json"
const REGISTRY_LOCK_FILENAME = "registrations.lock"
const DEFAULT_AREA = "main"
const MAX_PRODUCT_LEN = 64
const MAX_STATION_LEN = 64
const MAX_GIT_CONFIG_BYTES = 1_048_576
const MAX_REGISTRY_BYTES = 1_048_576
const LOCK_TIMEOUT_MS = 2_000
const LOCK_RETRY_MS = 10
const STALE_LOCK_MS = 30_000

const REGISTRY_DOC_KEYS = ["version", "profile", "headRoot", "entries"]
const ENTRY_KEYS = ["product", "area", "station", "root", "forgeRepo"]
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/
const APOSTROPHE_RE = /['\u2018\u2019\u02BC]/g
const COMBINING_MARKS_RE = /[\u0300-\u036f]/g
const DIGEST_HEX_RE = /^[0-9a-f]{64}$/
const GITHUB_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/

const ERROR_MESSAGES = Object.freeze({
  invalid_arguments: "Invalid registration arguments.",
  invalid_kitchen_home: "Invalid kitchen home directory.",
  invalid_policy: "Invalid Escoffier policy.",
  work_profile_denied: "Work profile does not support conversational registrations.",
  home_profile_required: "Conversational registrations require the Home profile.",
  hq_location_required: "Conversational registrations are only allowed at the Home HQ location.",
  invalid_product: "Invalid product name.",
  invalid_station: "Invalid station slug.",
  invalid_area: "Invalid area slug.",
  invalid_repo_path: "Repository path must be an existing absolute directory.",
  repo_symlink_denied: "Repository path must not traverse or point to a symlink.",
  not_a_git_repository: "Target directory is not a local git repository root.",
  bare_git_repository: "Bare git repositories cannot be registered.",
  missing_git_config: "Repository .git/config is missing or unreadable.",
  git_config_too_large: "Repository .git/config exceeds the maximum allowed size.",
  invalid_git_config: "Repository .git/config could not be parsed safely.",
  remote_url_contains_credentials: "Git remote URL must not contain embedded credentials.",
  missing_github_remote: "Repository must have an unambiguous GitHub remote.",
  non_github_remote: "Repository remote must point to github.com.",
  invalid_github_remote: "Repository GitHub remote must use owner/repo format.",
  repo_overlaps_head_root: "Repository path must not equal or overlap the HQ checkout.",
  repo_overlaps_kitchen_home: "Repository path must not equal or overlap the kitchen home.",
  repo_overlaps_policy_location: "Repository path must not equal or overlap a policy-managed location.",
  repo_overlaps_registration: "Repository path must not overlap an existing registered repository.",
  station_conflicts_with_policy: "Station ID conflicts with a policy-managed station.",
  product_area_conflicts_with_policy: "Product area conflicts with a policy-managed catalog entry.",
  forge_repo_conflicts_with_policy: "GitHub repository conflicts with a policy-managed station.",
  duplicate_station: "Station ID is already registered.",
  duplicate_product_area: "Product area is already registered.",
  duplicate_registration_root: "Repository root is already registered with different metadata.",
  duplicate_forge_repo: "GitHub repository is already registered.",
  invalid_registration_digest: "Invalid registration confirmation digest.",
  registration_digest_mismatch: "Registration confirmation digest does not match the prepared entry.",
  unsafe_registry_path: "Registration registry path is unsafe or symlinked.",
  insecure_registry_permissions: "Registration registry directory or file has insecure permissions.",
  corrupt_registry: "Registration registry is corrupt or violates schema.",
  registry_binding_mismatch: "Registration registry does not match the current Home HQ binding.",
  registration_lock_busy: "Registration registry is currently locked by another operation.",
  registry_io_error: "Failed to read or persist the registration registry.",
})

function registrationError(code) {
  const message = ERROR_MESSAGES[code] ?? "Registration operation failed."
  const err = new Error(message)
  err.code = code
  return err
}

function lstatOrNull(targetPath) {
  try {
    return fs.lstatSync(targetPath)
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return null
    throw err
  }
}

function isAllowedSystemAlias(currentPath, stat) {
  return (
    process.platform === "darwin" &&
    stat.isSymbolicLink() &&
    stat.uid === 0 &&
    (currentPath === "/var" || currentPath === "/tmp")
  )
}

function assertNoSymlinkComponents(absPath, errorCode) {
  const normalized = path.resolve(absPath)
  const parsed = path.parse(normalized)
  const relative = normalized.slice(parsed.root.length)
  const parts = relative.split(path.sep).filter(Boolean)
  let current = parsed.root
  for (const part of parts) {
    current = path.join(current, part)
    let stat
    try {
      stat = lstatOrNull(current)
    } catch {
      throw registrationError(errorCode)
    }
    if (!stat) break
    if (stat.isSymbolicLink() && !isAllowedSystemAlias(current, stat)) {
      throw registrationError(errorCode)
    }
  }
}

function assertOwnerOnlyStat(stat, kind) {
  if (stat.isSymbolicLink()) {
    throw registrationError("unsafe_registry_path")
  }
  if (kind === "dir" && !stat.isDirectory()) {
    throw registrationError("unsafe_registry_path")
  }
  if (kind === "file") {
    if (!stat.isFile() || stat.nlink !== 1) {
      throw registrationError("unsafe_registry_path")
    }
  }
  if (process.platform !== "win32") {
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
      throw registrationError("insecure_registry_permissions")
    }
    const mode = stat.mode & 0o777
    const forbiddenMask = kind === "dir" ? 0o077 : 0o177
    if ((mode & forbiddenMask) !== 0) {
      throw registrationError("insecure_registry_permissions")
    }
  }
}

function validateKitchenHome(kitchenHome) {
  if (
    typeof kitchenHome !== "string" ||
    kitchenHome.length === 0 ||
    kitchenHome.includes("\0") ||
    !path.isAbsolute(kitchenHome)
  ) {
    throw registrationError("invalid_kitchen_home")
  }
  const resolved = path.resolve(kitchenHome)
  assertNoSymlinkComponents(resolved, "unsafe_registry_path")
  return resolved
}

export function getRegistrationsPath(kitchenHome) {
  const safeHome = validateKitchenHome(kitchenHome)
  return path.join(getPrivateProfileDir("home", safeHome), REGISTRY_FILENAME)
}

function resolveHomeHqPolicy(policy, { allowNonHomeHqEmpty = false } = {}) {
  if (!isPlainObject(policy)) {
    if (allowNonHomeHqEmpty) return null
    throw registrationError("invalid_policy")
  }
  if (policy.ok === false) {
    if (allowNonHomeHqEmpty) return null
    throw registrationError("invalid_policy")
  }
  if (policy.profile === "work") {
    if (allowNonHomeHqEmpty) return null
    throw registrationError("work_profile_denied")
  }
  if (policy.profile !== "home") {
    if (allowNonHomeHqEmpty) return null
    throw registrationError("home_profile_required")
  }
  if (
    typeof policy.headRoot !== "string" ||
    policy.headRoot.length === 0 ||
    policy.headRoot.includes("\0") ||
    !path.isAbsolute(policy.headRoot)
  ) {
    throw registrationError("invalid_policy")
  }
  const canonicalHeadRoot = safeRealpath(policy.headRoot)
  if (!canonicalHeadRoot) {
    throw registrationError("invalid_policy")
  }

  let canonicalDir = null
  if (policy.canonicalDir !== undefined) {
    if (
      typeof policy.canonicalDir !== "string" ||
      policy.canonicalDir.length === 0 ||
      policy.canonicalDir.includes("\0") ||
      !path.isAbsolute(policy.canonicalDir)
    ) {
      throw registrationError("invalid_policy")
    }
    canonicalDir = safeRealpath(policy.canonicalDir)
    if (!canonicalDir) {
      throw registrationError("invalid_policy")
    }
  }

  const isHq =
    policy.isHeadLocation === true
      ? canonicalDir === null || canonicalDir === canonicalHeadRoot
      : policy.isHeadLocation === undefined && canonicalDir === canonicalHeadRoot

  if (!isHq) {
    if (allowNonHomeHqEmpty) return null
    throw registrationError("hq_location_required")
  }

  const stationIds = new Set()
  const forgeRepos = new Set()
  const locationRoots = new Set([canonicalHeadRoot])
  const catalogKeys = new Set()

  const addLocationRoot = (rawRoot) => {
    if (
      typeof rawRoot !== "string" ||
      rawRoot.length === 0 ||
      rawRoot.includes("\0") ||
      !path.isAbsolute(rawRoot)
    ) {
      return
    }
    const real = safeRealpath(rawRoot)
    locationRoots.add(real ?? path.resolve(rawRoot))
  }

  const addStationReg = (st) => {
    if (!isPlainObject(st)) return
    if (typeof st.id === "string" && st.id.length > 0) {
      stationIds.add(st.id.toLowerCase())
    }
    if (typeof st.forgeRepo === "string" && st.forgeRepo.length > 0) {
      forgeRepos.add(st.forgeRepo.toLowerCase())
    }
    addLocationRoot(st.root)
  }

  if (policy.stationsById instanceof Map) {
    for (const [id, st] of policy.stationsById.entries()) {
      if (typeof id === "string" && id.length > 0) stationIds.add(id.toLowerCase())
      addStationReg(st)
    }
  } else if (isPlainObject(policy.stationsById)) {
    for (const [id, st] of Object.entries(policy.stationsById)) {
      if (typeof id === "string" && id.length > 0) stationIds.add(id.toLowerCase())
      addStationReg(st)
    }
  }

  for (const { id } of policy.brokenStations ?? []) stationIds.add(id.toLowerCase())

  if (policy.locationRoots instanceof Set || Array.isArray(policy.locationRoots)) {
    for (const locRoot of policy.locationRoots) {
      addLocationRoot(locRoot)
    }
  }

  if (Array.isArray(policy.locations)) {
    for (const loc of policy.locations) {
      if (!isPlainObject(loc)) continue
      addLocationRoot(loc.root)
      if (Array.isArray(loc.stations)) {
        for (const st of loc.stations) addStationReg(st)
      }
    }
  }

  if (Array.isArray(policy.catalog)) {
    for (const item of policy.catalog) {
      if (!isPlainObject(item)) continue
      if (typeof item.product === "string" && typeof item.area === "string") {
        catalogKeys.add(`${item.product}\0${item.area.toLowerCase()}`)
      }
      if (typeof item.station === "string" && item.station.length > 0) {
        stationIds.add(item.station.toLowerCase())
      }
    }
  }

  return {
    profile: "home",
    headRoot: canonicalHeadRoot,
    stationIds,
    forgeRepos,
    locationRoots,
    catalogKeys,
  }
}

function pathsOverlap(a, b) {
  return a === b || isPathInside(a, b) || isPathInside(b, a)
}

function normalizeProduct(product) {
  if (typeof product !== "string") {
    throw registrationError("invalid_product")
  }
  if (CONTROL_CHAR_RE.test(product)) {
    throw registrationError("invalid_product")
  }
  const trimmed = product.trim()
  if (trimmed.length === 0 || trimmed.length > MAX_PRODUCT_LEN) {
    throw registrationError("invalid_product")
  }
  return trimmed
}

function normalizeStation(station) {
  if (typeof station !== "string") {
    throw registrationError("invalid_station")
  }
  const trimmed = station.trim()
  if (!SAFE_ID_RE.test(trimmed)) {
    throw registrationError("invalid_station")
  }
  return trimmed.toLowerCase()
}

function deriveStationFromProduct(product) {
  const slug = product
    .replace(APOSTROPHE_RE, "")
    .normalize("NFKD")
    .replace(COMBINING_MARKS_RE, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_STATION_LEN)
    .replace(/-+$/g, "")
  if (!SAFE_ID_RE.test(slug)) {
    throw registrationError("invalid_station")
  }
  return slug
}

function normalizeArea(area) {
  if (area === undefined) return DEFAULT_AREA
  if (typeof area !== "string") {
    throw registrationError("invalid_area")
  }
  const trimmed = area.trim()
  if (!SAFE_ID_RE.test(trimmed)) {
    throw registrationError("invalid_area")
  }
  return trimmed.toLowerCase()
}

function parseGitConfigValue(rawValue) {
  let out = ""
  let inQuotes = false
  let escaped = false
  for (let i = 0; i < rawValue.length; i += 1) {
    const ch = rawValue[i]
    if (escaped) {
      if (ch === "n") out += "\n"
      else if (ch === "t") out += "\t"
      else if (ch === "b") out += "\b"
      else out += ch
      escaped = false
      continue
    }
    if (ch === "\\") {
      escaped = true
      continue
    }
    if (ch === '"') {
      inQuotes = !inQuotes
      continue
    }
    if (!inQuotes && (ch === "#" || ch === ";")) {
      break
    }
    out += ch
  }
  if (inQuotes || escaped) {
    throw registrationError("invalid_git_config")
  }
  return out.trim()
}

function parseGitSectionHeader(line) {
  // Expected: [section] or [section "subsection"] or [section.subsection]
  const closeIdx = line.lastIndexOf("]")
  if (closeIdx <= 1) {
    throw registrationError("invalid_git_config")
  }
  const trailing = line.slice(closeIdx + 1).trim()
  if (trailing.length > 0 && !trailing.startsWith("#") && !trailing.startsWith(";")) {
    throw registrationError("invalid_git_config")
  }
  const inner = line.slice(1, closeIdx).trim()
  if (inner.length === 0) {
    throw registrationError("invalid_git_config")
  }

  const quoteIdx = inner.indexOf('"')
  if (quoteIdx !== -1) {
    const section = inner.slice(0, quoteIdx).trim().toLowerCase()
    if (!/^[a-z0-9-]+$/.test(section)) {
      throw registrationError("invalid_git_config")
    }
    if (!inner.endsWith('"')) {
      throw registrationError("invalid_git_config")
    }
    const rawSub = inner.slice(quoteIdx + 1, -1)
    let sub = ""
    let escaped = false
    for (let i = 0; i < rawSub.length; i += 1) {
      const ch = rawSub[i]
      if (escaped) {
        sub += ch
        escaped = false
      } else if (ch === "\\") {
        escaped = true
      } else if (ch === '"') {
        throw registrationError("invalid_git_config")
      } else {
        sub += ch
      }
    }
    if (escaped) {
      throw registrationError("invalid_git_config")
    }
    return { section, subsection: sub }
  }

  const dotIdx = inner.indexOf(".")
  if (dotIdx !== -1) {
    const section = inner.slice(0, dotIdx).toLowerCase()
    const subsection = inner.slice(dotIdx + 1)
    if (!/^[a-z0-9-]+$/.test(section) || subsection.length === 0) {
      throw registrationError("invalid_git_config")
    }
    return { section, subsection }
  }

  const section = inner.toLowerCase()
  if (!/^[a-z0-9-]+$/.test(section)) {
    throw registrationError("invalid_git_config")
  }
  return { section, subsection: null }
}

function parseGitConfig(text) {
  if (typeof text !== "string" || text.includes("\0")) {
    throw registrationError("invalid_git_config")
  }
  const lines = text.split(/\r?\n/)
  let currentSection = null
  let currentSubsection = null
  let bare = false
  const remotes = new Map()

  for (let i = 0; i < lines.length; i += 1) {
    let line = lines[i].trim()
    if (line.length === 0 || line.startsWith("#") || line.startsWith(";")) {
      continue
    }
    while (line.endsWith("\\") && !line.endsWith("\\\\") && i + 1 < lines.length) {
      i += 1
      line = line.slice(0, -1) + lines[i].trim()
    }
    if (line.startsWith("[")) {
      const header = parseGitSectionHeader(line)
      currentSection = header.section
      currentSubsection = header.subsection
      continue
    }
    if (!currentSection) {
      throw registrationError("invalid_git_config")
    }
    // Never follow [include] or [includeIf] directives
    if (currentSection === "include" || currentSection === "includeif") {
      continue
    }
    const eqIdx = line.indexOf("=")
    const key = (eqIdx === -1 ? line : line.slice(0, eqIdx)).trim().toLowerCase()
    if (!/^[a-z][a-z0-9-]*$/.test(key)) {
      throw registrationError("invalid_git_config")
    }

    if (currentSection === "core" && currentSubsection === null && key === "bare") {
      const value = eqIdx === -1 ? "true" : parseGitConfigValue(line.slice(eqIdx + 1))
      bare = value.toLowerCase() === "true"
    } else if (currentSection === "remote" && typeof currentSubsection === "string" && currentSubsection.length > 0 && key === "url") {
      const value = eqIdx === -1 ? "" : parseGitConfigValue(line.slice(eqIdx + 1))
      let urls = remotes.get(currentSubsection)
      if (!urls) {
        urls = []
        remotes.set(currentSubsection, urls)
      }
      urls.push(value)
    }
  }

  return { bare, remotes }
}

function parseGitHubForgeRepo(remoteUrl) {
  if (typeof remoteUrl !== "string" || remoteUrl.length === 0 || CONTROL_CHAR_RE.test(remoteUrl)) {
    throw registrationError("invalid_github_remote")
  }
  const trimmed = remoteUrl.trim()

  // SCP-style SSH URL: git@github.com:owner/repo(.git)
  const scpMatch = /^([^/@:\s]+)(?::([^/@\s]*))?@([^:/\s]+):(.+)$/.exec(trimmed)
  if (scpMatch && !trimmed.includes("://")) {
    const [, user, pass, host, rawPath] = scpMatch
    if (pass !== undefined || user !== "git") {
      throw registrationError("remote_url_contains_credentials")
    }
    if (host.toLowerCase() !== "github.com") {
      throw registrationError("non_github_remote")
    }
    return validateGitHubOwnerRepoPath(rawPath)
  }

  // Standard URL: https://github.com/owner/repo(.git) or ssh://git@github.com(:22)/owner/repo(.git)
  let parsed
  try {
    parsed = new URL(trimmed)
  } catch {
    throw registrationError("non_github_remote")
  }

  const protocol = parsed.protocol.toLowerCase()
  if (protocol === "https:" || protocol === "http:") {
    if (parsed.username !== "" || parsed.password !== "") {
      throw registrationError("remote_url_contains_credentials")
    }
    if (protocol !== "https:") {
      throw registrationError("non_github_remote")
    }
    if (parsed.hostname.toLowerCase() !== "github.com") {
      throw registrationError("non_github_remote")
    }
    if (parsed.port !== "" && parsed.port !== "443") {
      throw registrationError("non_github_remote")
    }
  } else if (protocol === "ssh:") {
    if (parsed.password !== "" || (parsed.username !== "" && parsed.username !== "git")) {
      throw registrationError("remote_url_contains_credentials")
    }
    if (parsed.hostname.toLowerCase() !== "github.com") {
      throw registrationError("non_github_remote")
    }
    if (parsed.port !== "" && parsed.port !== "22") {
      throw registrationError("non_github_remote")
    }
  } else {
    throw registrationError("non_github_remote")
  }

  if (parsed.search !== "" || parsed.hash !== "") {
    throw registrationError("invalid_github_remote")
  }

  const strippedPath = parsed.pathname.replace(/^\/+/, "")
  return validateGitHubOwnerRepoPath(strippedPath)
}

function validateGitHubOwnerRepoPath(rawPath) {
  if (typeof rawPath !== "string" || rawPath.length === 0) {
    throw registrationError("invalid_github_remote")
  }
  if (rawPath.includes("?") || rawPath.includes("#") || rawPath.includes("\\")) {
    throw registrationError("invalid_github_remote")
  }
  let cleaned = rawPath.replace(/\/+$/, "")
  if (cleaned.toLowerCase().endsWith(".git")) {
    cleaned = cleaned.slice(0, -4)
  }
  const parts = cleaned.split("/")
  if (parts.length !== 2) {
    throw registrationError("invalid_github_remote")
  }
  const [owner, repo] = parts
  if (
    owner === "." ||
    owner === ".." ||
    repo === "." ||
    repo === ".." ||
    !GITHUB_SEGMENT_RE.test(owner) ||
    !GITHUB_SEGMENT_RE.test(repo)
  ) {
    throw registrationError("invalid_github_remote")
  }
  return `${owner.toLowerCase()}/${repo.toLowerCase()}`
}

function inspectGitHubRepo(rawRepoPath, { headRoot, kitchenHome, policyLocationRoots }) {
  if (typeof rawRepoPath !== "string" || rawRepoPath.trim().length === 0 || rawRepoPath.includes("\0")) {
    throw registrationError("invalid_repo_path")
  }
  const expanded = expandHome(rawRepoPath.trim(), os.homedir())
  if (!path.isAbsolute(expanded)) {
    throw registrationError("invalid_repo_path")
  }
  const resolved = path.resolve(expanded)
  if (resolved === path.parse(resolved).root) {
    throw registrationError("invalid_repo_path")
  }

  assertNoSymlinkComponents(resolved, "repo_symlink_denied")

  let rootStat
  try {
    rootStat = lstatOrNull(resolved)
  } catch {
    throw registrationError("invalid_repo_path")
  }
  if (!rootStat) {
    throw registrationError("invalid_repo_path")
  }
  if (rootStat.isSymbolicLink()) {
    throw registrationError("repo_symlink_denied")
  }
  if (!rootStat.isDirectory()) {
    throw registrationError("invalid_repo_path")
  }

  const canonicalRoot = safeRealpath(resolved)
  if (!canonicalRoot || canonicalRoot === path.parse(canonicalRoot).root) {
    throw registrationError("invalid_repo_path")
  }

  // Reject overlaps with HQ checkout, kitchenHome, and policy-managed locations
  if (pathsOverlap(canonicalRoot, headRoot)) {
    throw registrationError("repo_overlaps_head_root")
  }
  const canonicalKitchenHome = safeRealpath(kitchenHome) ?? kitchenHome
  if (pathsOverlap(canonicalRoot, canonicalKitchenHome)) {
    throw registrationError("repo_overlaps_kitchen_home")
  }
  for (const locRoot of policyLocationRoots) {
    if (pathsOverlap(canonicalRoot, locRoot)) {
      throw registrationError("repo_overlaps_policy_location")
    }
  }

  // Validate .git directory without following symlinks or executing git
  const gitDir = path.join(canonicalRoot, ".git")
  let gitStat
  try {
    gitStat = lstatOrNull(gitDir)
  } catch {
    throw registrationError("not_a_git_repository")
  }
  if (!gitStat) {
    throw registrationError("not_a_git_repository")
  }
  if (gitStat.isSymbolicLink()) {
    throw registrationError("repo_symlink_denied")
  }
  if (!gitStat.isDirectory()) {
    throw registrationError("not_a_git_repository")
  }
  const realGitDir = safeRealpath(gitDir)
  if (!realGitDir || !isPathInside(canonicalRoot, realGitDir)) {
    throw registrationError("repo_symlink_denied")
  }

  const headFile = path.join(realGitDir, "HEAD")
  let headStat
  try {
    headStat = lstatOrNull(headFile)
  } catch {
    throw registrationError("not_a_git_repository")
  }
  if (!headStat || headStat.isSymbolicLink() || !headStat.isFile()) {
    throw registrationError("not_a_git_repository")
  }

  const configPath = path.join(realGitDir, "config")
  let configStat
  try {
    configStat = lstatOrNull(configPath)
  } catch {
    throw registrationError("missing_git_config")
  }
  if (!configStat) {
    throw registrationError("missing_git_config")
  }
  if (configStat.isSymbolicLink()) {
    throw registrationError("repo_symlink_denied")
  }
  if (!configStat.isFile()) {
    throw registrationError("missing_git_config")
  }
  const realConfigPath = safeRealpath(configPath)
  if (!realConfigPath || !isPathInside(realGitDir, realConfigPath)) {
    throw registrationError("repo_symlink_denied")
  }
  if (configStat.size > MAX_GIT_CONFIG_BYTES) {
    throw registrationError("git_config_too_large")
  }

  let configText
  try {
    configText = fs.readFileSync(realConfigPath, "utf8")
  } catch {
    throw registrationError("missing_git_config")
  }

  const parsed = parseGitConfig(configText)
  if (parsed.bare) {
    throw registrationError("bare_git_repository")
  }

  let candidateUrls = parsed.remotes.get("origin")
  if (!candidateUrls || candidateUrls.length === 0) {
    if (parsed.remotes.size === 1) {
      candidateUrls = [...parsed.remotes.values()][0]
    } else {
      throw registrationError("missing_github_remote")
    }
  }
  if (!candidateUrls || candidateUrls.length === 0) {
    throw registrationError("missing_github_remote")
  }

  const parsedForgeRepos = new Set()
  for (const url of candidateUrls) {
    parsedForgeRepos.add(parseGitHubForgeRepo(url))
  }
  if (parsedForgeRepos.size !== 1) {
    throw registrationError("missing_github_remote")
  }

  return {
    root: canonicalRoot,
    forgeRepo: [...parsedForgeRepos][0],
  }
}

function validatePersistedEntry(rawEntry, boundPolicy, kitchenHome, seen) {
  if (!hasExactKeys(rawEntry, ENTRY_KEYS)) {
    throw registrationError("corrupt_registry")
  }
  const product = normalizeProduct(rawEntry.product)
  if (product !== rawEntry.product) {
    throw registrationError("corrupt_registry")
  }
  const station = normalizeStation(rawEntry.station)
  if (station !== rawEntry.station) {
    throw registrationError("corrupt_registry")
  }
  const area = normalizeArea(rawEntry.area)
  if (area !== rawEntry.area) {
    throw registrationError("corrupt_registry")
  }
  if (
    typeof rawEntry.root !== "string" ||
    rawEntry.root.length === 0 ||
    rawEntry.root.includes("\0") ||
    !path.isAbsolute(rawEntry.root) ||
    path.resolve(rawEntry.root) !== rawEntry.root
  ) {
    throw registrationError("corrupt_registry")
  }
  if (typeof rawEntry.forgeRepo !== "string") {
    throw registrationError("corrupt_registry")
  }
  const normalizedForgeRepo = validateGitHubOwnerRepoPath(rawEntry.forgeRepo)
  if (normalizedForgeRepo !== rawEntry.forgeRepo) {
    throw registrationError("corrupt_registry")
  }

  // Revalidate safe path (reject symlinks / symlink escapes if present)
  assertNoSymlinkComponents(rawEntry.root, "unsafe_registry_path")
  const existingStat = lstatOrNull(rawEntry.root)
  if (existingStat) {
    if (existingStat.isSymbolicLink() || !existingStat.isDirectory()) {
      throw registrationError("unsafe_registry_path")
    }
    const realRoot = safeRealpath(rawEntry.root)
    if (!realRoot || realRoot !== rawEntry.root) {
      throw registrationError("unsafe_registry_path")
    }
  }

  // Revalidate against policy and kitchenHome
  if (pathsOverlap(rawEntry.root, boundPolicy.headRoot)) {
    throw registrationError("corrupt_registry")
  }
  const canonicalKitchenHome = safeRealpath(kitchenHome) ?? kitchenHome
  if (pathsOverlap(rawEntry.root, canonicalKitchenHome)) {
    throw registrationError("corrupt_registry")
  }
  // A station that was turned on stays registered, so it can be turned on again if its file is lost.
  if (!(boundPolicy.locationRoots.has(rawEntry.root) && boundPolicy.stationIds.has(station))) {
    for (const locRoot of boundPolicy.locationRoots) {
      if (pathsOverlap(rawEntry.root, locRoot)) {
        throw registrationError("corrupt_registry")
      }
    }
    if (boundPolicy.stationIds.has(station)) {
      throw registrationError("corrupt_registry")
    }
    if (boundPolicy.catalogKeys.has(`${product}\0${area}`)) {
      throw registrationError("corrupt_registry")
    }
    if (boundPolicy.forgeRepos.has(normalizedForgeRepo)) {
      throw registrationError("corrupt_registry")
    }
  }

  // Revalidate uniqueness and non-overlap within registry
  if (seen.stations.has(station)) {
    throw registrationError("corrupt_registry")
  }
  const productAreaKey = `${product}\0${area}`
  if (seen.productAreas.has(productAreaKey)) {
    throw registrationError("corrupt_registry")
  }
  if (seen.forgeRepos.has(normalizedForgeRepo)) {
    throw registrationError("corrupt_registry")
  }
  for (const prevRoot of seen.roots) {
    if (pathsOverlap(rawEntry.root, prevRoot)) {
      throw registrationError("corrupt_registry")
    }
  }

  seen.stations.add(station)
  seen.productAreas.add(productAreaKey)
  seen.forgeRepos.add(normalizedForgeRepo)
  seen.roots.push(rawEntry.root)

  return {
    product,
    area,
    station,
    root: rawEntry.root,
    forgeRepo: normalizedForgeRepo,
  }
}

function readRegistryEntries(kitchenHome, boundPolicy) {
  const escoffierDir = path.join(kitchenHome, "escoffier")
  const profileDir = getPrivateProfileDir("home", kitchenHome)
  const registryPath = path.join(profileDir, REGISTRY_FILENAME)

  assertNoSymlinkComponents(registryPath, "unsafe_registry_path")

  const escoffierStat = lstatOrNull(escoffierDir)
  if (!escoffierStat) return []
  if (escoffierStat.isSymbolicLink() || !escoffierStat.isDirectory()) {
    throw registrationError("unsafe_registry_path")
  }

  const profileStat = lstatOrNull(profileDir)
  if (!profileStat) return []
  assertOwnerOnlyStat(profileStat, "dir")

  const fileStat = lstatOrNull(registryPath)
  if (!fileStat) return []
  assertOwnerOnlyStat(fileStat, "file")
  if (fileStat.size > MAX_REGISTRY_BYTES) {
    throw registrationError("corrupt_registry")
  }

  const realProfileDir = safeRealpath(profileDir)
  const realRegistryPath = safeRealpath(registryPath)
  if (!realProfileDir || !realRegistryPath || path.dirname(realRegistryPath) !== realProfileDir) {
    throw registrationError("unsafe_registry_path")
  }

  let parsed
  try {
    parsed = JSON.parse(fs.readFileSync(realRegistryPath, "utf8"))
  } catch {
    throw registrationError("corrupt_registry")
  }

  if (!hasExactKeys(parsed, REGISTRY_DOC_KEYS)) {
    throw registrationError("corrupt_registry")
  }
  if (parsed.version !== REGISTRY_VERSION) {
    throw registrationError("corrupt_registry")
  }
  if (parsed.profile !== "home") {
    throw registrationError("registry_binding_mismatch")
  }
  if (typeof parsed.headRoot !== "string" || parsed.headRoot !== boundPolicy.headRoot) {
    throw registrationError("registry_binding_mismatch")
  }
  if (!Array.isArray(parsed.entries)) {
    throw registrationError("corrupt_registry")
  }

  const seen = {
    stations: new Set(),
    productAreas: new Set(),
    forgeRepos: new Set(),
    roots: [],
  }
  const entries = []
  for (const item of parsed.entries) {
    entries.push(validatePersistedEntry(item, boundPolicy, kitchenHome, seen))
  }
  return entries
}

function ensureProfileDirForWrite(kitchenHome) {
  const escoffierDir = path.join(kitchenHome, "escoffier")
  const profileDir = getPrivateProfileDir("home", kitchenHome)

  assertNoSymlinkComponents(profileDir, "unsafe_registry_path")

  const kitchenStat = lstatOrNull(kitchenHome)
  if (!kitchenStat) {
    try {
      fs.mkdirSync(kitchenHome, { recursive: true, mode: 0o700 })
    } catch {
      throw registrationError("registry_io_error")
    }
  } else if (kitchenStat.isSymbolicLink() || !kitchenStat.isDirectory()) {
    throw registrationError("unsafe_registry_path")
  }

  const escoffierStat = lstatOrNull(escoffierDir)
  if (!escoffierStat) {
    try {
      fs.mkdirSync(escoffierDir, { mode: 0o700 })
    } catch (err) {
      if (err?.code !== "EEXIST") throw registrationError("registry_io_error")
    }
  }
  const verifiedEscoffier = lstatOrNull(escoffierDir)
  if (!verifiedEscoffier || verifiedEscoffier.isSymbolicLink() || !verifiedEscoffier.isDirectory()) {
    throw registrationError("unsafe_registry_path")
  }

  const profileStat = lstatOrNull(profileDir)
  if (!profileStat) {
    try {
      fs.mkdirSync(profileDir, { mode: 0o700 })
    } catch (err) {
      if (err?.code !== "EEXIST") throw registrationError("registry_io_error")
    }
  }
  const verifiedProfile = lstatOrNull(profileDir)
  if (!verifiedProfile) {
    throw registrationError("registry_io_error")
  }
  assertOwnerOnlyStat(verifiedProfile, "dir")

  return profileDir
}

function sleepSync(ms) {
  const arr = new Int32Array(new SharedArrayBuffer(4))
  Atomics.wait(arr, 0, 0, ms)
}

function withRegistryLock(profileDir, fn) {
  const lockPath = path.join(profileDir, REGISTRY_LOCK_FILENAME)
  const deadline = Date.now() + LOCK_TIMEOUT_MS
  let acquired = false

  while (!acquired) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600)
      try {
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, createdAt: Date.now() }) + "\n")
        fs.fsyncSync(fd)
      } finally {
        fs.closeSync(fd)
      }
      acquired = true
    } catch (err) {
      if (err?.code !== "EEXIST") {
        throw registrationError("registry_io_error")
      }
      const lockStat = lstatOrNull(lockPath)
      if (lockStat?.isSymbolicLink()) {
        throw registrationError("unsafe_registry_path")
      }
      if (lockStat && Date.now() - lockStat.mtimeMs > STALE_LOCK_MS) {
        try {
          fs.unlinkSync(lockPath)
          continue
        } catch {
          // Retry normally
        }
      }
      if (Date.now() >= deadline) {
        throw registrationError("registration_lock_busy")
      }
      sleepSync(LOCK_RETRY_MS)
    }
  }

  try {
    return fn()
  } finally {
    try {
      fs.unlinkSync(lockPath)
    } catch {
      // Best-effort unlock cleanup
    }
  }
}

function writeRegistryAtomic(profileDir, doc) {
  const registryPath = path.join(profileDir, REGISTRY_FILENAME)
  const existingStat = lstatOrNull(registryPath)
  if (existingStat) {
    assertOwnerOnlyStat(existingStat, "file")
  }

  const nonce = crypto.randomBytes(8).toString("hex")
  const tmpPath = path.join(profileDir, `${REGISTRY_FILENAME}.${process.pid}.${nonce}.tmp`)
  const serialized = JSON.stringify(doc, null, 2) + "\n"

  let fd = null
  try {
    fd = fs.openSync(tmpPath, "wx", 0o600)
    fs.writeSync(fd, serialized, 0, "utf8")
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = null
    fs.renameSync(tmpPath, registryPath)
  } catch {
    if (fd !== null) {
      try {
        fs.closeSync(fd)
      } catch {
        // Ignore close failure during rollback
      }
    }
    try {
      fs.unlinkSync(tmpPath)
    } catch {
      // Ignore cleanup failure
    }
    throw registrationError("registry_io_error")
  }

  // Best-effort directory fsync for crash durability
  let dirFd = null
  try {
    dirFd = fs.openSync(profileDir, "r")
    fs.fsyncSync(dirFd)
  } catch {
    // Ignore on filesystems that do not support directory fsync
  } finally {
    if (dirFd !== null) {
      try {
        fs.closeSync(dirFd)
      } catch {
        // Ignore
      }
    }
  }
}

function computeRegistrationDigest(headRoot, entry) {
  return digestObject({
    version: REGISTRY_VERSION,
    profile: "home",
    headRoot,
    entry,
  })
}

function entriesEqual(a, b) {
  return (
    a.product === b.product &&
    a.area === b.area &&
    a.station === b.station &&
    a.root === b.root &&
    a.forgeRepo === b.forgeRepo
  )
}

function prepareInternal({ kitchenHome, policy, path: repoPath, product, station, area }) {
  const safeKitchenHome = validateKitchenHome(kitchenHome)
  const boundPolicy = resolveHomeHqPolicy(policy, { allowNonHomeHqEmpty: false })
  const normalizedProduct = normalizeProduct(product)
  const normalizedStation =
    station === undefined ? deriveStationFromProduct(normalizedProduct) : normalizeStation(station)
  const normalizedArea = normalizeArea(area)

  const repo = inspectGitHubRepo(repoPath, {
    headRoot: boundPolicy.headRoot,
    kitchenHome: safeKitchenHome,
    policyLocationRoots: boundPolicy.locationRoots,
  })

  const entry = {
    product: normalizedProduct,
    area: normalizedArea,
    station: normalizedStation,
    root: repo.root,
    forgeRepo: repo.forgeRepo,
  }

  // Reject conflicts against policy-managed stations/catalog
  if (boundPolicy.stationIds.has(entry.station)) {
    throw registrationError("station_conflicts_with_policy")
  }
  if (boundPolicy.catalogKeys.has(`${entry.product}\0${entry.area}`)) {
    throw registrationError("product_area_conflicts_with_policy")
  }
  if (boundPolicy.forgeRepos.has(entry.forgeRepo)) {
    throw registrationError("forge_repo_conflicts_with_policy")
  }

  const existingEntries = readRegistryEntries(safeKitchenHome, boundPolicy)
  const digest = computeRegistrationDigest(boundPolicy.headRoot, entry)

  for (const existing of existingEntries) {
    if (entriesEqual(existing, entry)) {
      return {
        entry: { ...existing },
        digest,
        alreadyRegistered: true,
        existingEntries,
        boundPolicy,
        safeKitchenHome,
      }
    }
    if (existing.station === entry.station) {
      throw registrationError("duplicate_station")
    }
    if (existing.product === entry.product && existing.area === entry.area) {
      throw registrationError("duplicate_product_area")
    }
    if (existing.root === entry.root) {
      throw registrationError("duplicate_registration_root")
    }
    if (pathsOverlap(existing.root, entry.root)) {
      throw registrationError("repo_overlaps_registration")
    }
    if (existing.forgeRepo === entry.forgeRepo) {
      throw registrationError("duplicate_forge_repo")
    }
  }

  return {
    entry,
    digest,
    alreadyRegistered: false,
    existingEntries,
    boundPolicy,
    safeKitchenHome,
  }
}

export function loadRegistrations(args) {
  if (!isPlainObject(args)) {
    throw registrationError("invalid_arguments")
  }
  const safeKitchenHome = validateKitchenHome(args.kitchenHome)
  const boundPolicy = resolveHomeHqPolicy(args.policy, { allowNonHomeHqEmpty: true })
  if (!boundPolicy) {
    return []
  }
  return readRegistryEntries(safeKitchenHome, boundPolicy)
}

export function prepareRegistration(args) {
  if (!isPlainObject(args)) {
    throw registrationError("invalid_arguments")
  }
  const prepared = prepareInternal(args)
  return {
    entry: { ...prepared.entry },
    digest: prepared.digest,
    alreadyRegistered: prepared.alreadyRegistered,
  }
}

export function commitRegistration(args) {
  if (!isPlainObject(args)) {
    throw registrationError("invalid_arguments")
  }
  const { digest } = args
  if (typeof digest !== "string" || !DIGEST_HEX_RE.test(digest)) {
    throw registrationError("invalid_registration_digest")
  }

  // Read-only pre-validation before creating any directory or lockfile
  const preCheck = prepareInternal(args)
  const suppliedBuf = Buffer.from(digest, "utf8")
  const preExpectedBuf = Buffer.from(preCheck.digest, "utf8")
  if (suppliedBuf.length !== preExpectedBuf.length || !crypto.timingSafeEqual(suppliedBuf, preExpectedBuf)) {
    throw registrationError("registration_digest_mismatch")
  }
  if (preCheck.alreadyRegistered) {
    return {
      entry: { ...preCheck.entry },
      digest: preCheck.digest,
      alreadyRegistered: true,
    }
  }

  const profileDir = ensureProfileDirForWrite(preCheck.safeKitchenHome)

  return withRegistryLock(profileDir, () => {
    const prepared = prepareInternal(args)
    const expectedBuf = Buffer.from(prepared.digest, "utf8")
    if (suppliedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(suppliedBuf, expectedBuf)) {
      throw registrationError("registration_digest_mismatch")
    }

    if (prepared.alreadyRegistered) {
      return {
        entry: { ...prepared.entry },
        digest: prepared.digest,
        alreadyRegistered: true,
      }
    }

    const nextDoc = {
      version: REGISTRY_VERSION,
      profile: "home",
      headRoot: prepared.boundPolicy.headRoot,
      entries: [...prepared.existingEntries, prepared.entry],
    }
    writeRegistryAtomic(profileDir, nextDoc)

    return {
      entry: { ...prepared.entry },
      digest: prepared.digest,
      alreadyRegistered: false,
    }
  })
}
