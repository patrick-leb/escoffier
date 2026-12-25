import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { addToPolicy, checkStationRules, describeRules, planActivations, stationRules, withStationRules } from "./activation.js"
import { checkBacklogSetting } from "./backlog.js"
import { validateCompactionOptions } from "./compaction.js"
import {
  clampString,
  hasExactKeys,
  hasOnlyAllowedKeys,
  isPlainObject,
  isSafeId,
  serverWide,
} from "./constants.js"
import {
  getPrivateProfileDir,
  intersectProjectOptions,
  isPathInside,
  loadAndIntersectPolicy,
  safeRealpath,
  validatePolicyDocument,
  validateRailOptions,
} from "./policy.js"

export const SETTINGS_FILENAME = "settings.json"
export const MAX_CONSENT_SUMMARY_LEN = 2000

export const SOUS_CHEF_MODEL_AGENT = "sous-chef"

export const VALID_MODEL_AGENTS = Object.freeze([
  "head-chef",
  "chef-de-partie",
  "cook-coder",
  "cook-fixer",
  "cook-reviewer",
  "explore",
  "aboyeur-jira",
  SOUS_CHEF_MODEL_AGENT,
])

// "cooks" reaches every line cook. Head is left out, so Head can never rewrite its own rules.
export const COOK_AGENTS = Object.freeze(["cook-coder", "cook-fixer", "cook-reviewer"])
export const INSTRUCTION_TARGETS = Object.freeze(["cooks", ...COOK_AGENTS, "chef-de-partie", "explore"])
export const MAX_INSTRUCTIONS_LEN = 8_000

const VALID_MODEL_AGENT_SET = new Set(VALID_MODEL_AGENTS)
const SETTINGS_FILE_KEYS = new Set(["models", "instructions", "rail", "compaction", "sousChef", "backlog"])
const CHANGE_SCOPE_KEYS = new Set(["models", "instructions", "policy", "rail", "compaction", "sousChef", "backlog", "catalog", "jobs", "station", "activate"])
const POLICY_PATCH_KEYS = new Set(["mode", "memory"])
const STATION_CHANGE_KEYS = ["id", "patch"]

const PROVIDER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/[\]-]{0,127}$/
const VARIANT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/

export function getPrivateSettingsPath(profile, kitchenHome) {
  return path.join(getPrivateProfileDir(profile, kitchenHome), SETTINGS_FILENAME)
}

// Each loaded project runs its own copy of the plugin, and cooks work in their station's project.
const settingsReaders = serverWide("settingsReaders", () => new Set())

/** Loaded projects that no policy covered yet: canonical folder -> start again with the policy as it is now. */
export const sleepingProjects = serverWide("sleepingProjects", () => new Map())

/** Keeps this project's agents in step with settings applied from another one. Returns an unsubscribe. */
export function followSettings({ ctx, state, profile, kitchenHome }) {
  const reader = {
    state,
    path: getPrivateSettingsPath(profile, kitchenHome),
    async refresh() {
      const res = readSettingsFile({ profile, kitchenHome })
      if (!res.ok) throw new Error(res.reason)
      const { models, instructions, backlog } = res.settings
      for (const [agentId, ref] of Object.entries(models)) {
        if (ref !== state.settings.models[agentId]) state.invalidPersistedModels?.delete(agentId)
      }
      state.settings = { ...state.settings, models, instructions, backlog }
      await ctx.agent?.reload?.()
    },
  }
  settingsReaders.add(reader)
  return () => settingsReaders.delete(reader)
}

function checkInstructions(text) {
  const clean = clampString(text, Infinity)
  if (!clean) return { ok: false, reason: "invalid_instructions" }
  if (clean.length > MAX_INSTRUCTIONS_LEN) {
    return { ok: false, reason: "instructions_too_long", limit: MAX_INSTRUCTIONS_LEN, length: clean.length }
  }
  return { ok: true, text: clean }
}

function assertOwnerOnlyPath(targetPath, kind) {
  let stat
  try {
    stat = fs.lstatSync(targetPath)
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return { ok: false, missing: true, reason: `missing_${kind}`, path: targetPath }
    }
    return { ok: false, reason: `stat_failed_${kind}`, path: targetPath }
  }
  if (stat.isSymbolicLink()) {
    return { ok: false, reason: `symlink_${kind}`, path: targetPath }
  }
  if (kind === "dir" && !stat.isDirectory()) {
    return { ok: false, reason: "settings_dir_not_directory", path: targetPath }
  }
  if (kind === "file" && !stat.isFile()) {
    return { ok: false, reason: "settings_file_not_regular", path: targetPath }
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

export function validateModelRef(ref) {
  if (typeof ref !== "string" || ref.length < 3 || ref.length > 256) {
    return { ok: false, reason: "invalid_model_ref" }
  }
  if (/[\s\u0000-\u001F\u007F]/.test(ref)) {
    return { ok: false, reason: "invalid_model_ref" }
  }
  const hashParts = ref.split("#")
  if (hashParts.length > 2) {
    return { ok: false, reason: "invalid_model_ref" }
  }
  const base = hashParts[0]
  const variant = hashParts.length === 2 ? hashParts[1] : null
  if (variant !== null && !VARIANT_ID_RE.test(variant)) {
    return { ok: false, reason: "invalid_model_variant" }
  }
  const slashIdx = base.indexOf("/")
  if (slashIdx <= 0 || slashIdx === base.length - 1) {
    return { ok: false, reason: "invalid_model_ref" }
  }
  const providerID = base.slice(0, slashIdx)
  const modelID = base.slice(slashIdx + 1)
  if (!PROVIDER_ID_RE.test(providerID) || !MODEL_ID_RE.test(modelID)) {
    return { ok: false, reason: "invalid_model_ref" }
  }
  return {
    ok: true,
    providerID,
    modelID,
    variant,
    normalized: variant ? `${providerID}/${modelID}#${variant}` : `${providerID}/${modelID}`,
  }
}

export function toModelRef(rawRef) {
  if (typeof rawRef !== "string") return null
  const parsed = validateModelRef(rawRef)
  if (!parsed.ok) return null
  return {
    providerID: parsed.providerID,
    id: parsed.modelID,
    ...(parsed.variant ? { variant: parsed.variant } : {}),
  }
}

/**
 * Lists models exposed by the host via `ctx.model.list()` using the native
 * `@opencode/schema` `Model.Info` contract (`variants` is an array of `{ id }`).
 * Returns `{ ok: true, models }` or `{ ok: false, reason: "model_availability_unavailable" }`.
 */
export async function listAvailableModels(ctx) {
  if (typeof ctx?.model?.list !== "function") {
    return { ok: false, reason: "model_availability_unavailable" }
  }
  try {
    const raw = await ctx.model.list()
    const items = Array.isArray(raw) ? raw : Array.isArray(raw?.data) ? raw.data : null
    if (!items) {
      return { ok: false, reason: "model_availability_unavailable" }
    }
    const result = []
    for (const m of items) {
      if (!isPlainObject(m) || typeof m.providerID !== "string" || m.providerID.length === 0 || typeof m.id !== "string" || m.id.length === 0) {
        return { ok: false, reason: "model_availability_unavailable" }
      }
      if (!Array.isArray(m.variants)) {
        return { ok: false, reason: "model_availability_unavailable" }
      }
      const variants = []
      for (const v of m.variants) {
        if (!isPlainObject(v) || typeof v.id !== "string" || v.id.length === 0) {
          return { ok: false, reason: "model_availability_unavailable" }
        }
        variants.push(v.id)
      }
      result.push({
        ref: `${m.providerID}/${m.id}`,
        providerID: m.providerID,
        id: m.id,
        name: typeof m.name === "string" ? m.name : m.id,
        variants,
      })
    }
    return { ok: true, models: result }
  } catch {
    return { ok: false, reason: "model_availability_unavailable" }
  }
}

function writeRawAtomic(filePath, content, { mode = 0o600, confineRoot = null } = {}) {
  const resolvedTarget = path.resolve(filePath)
  const dir = path.dirname(resolvedTarget)
  const base = path.basename(resolvedTarget)

  const checkTargetNotSymlink = () => {
    try {
      const stat = fs.lstatSync(resolvedTarget)
      if (stat.isSymbolicLink()) {
        throw new Error(`Refusing to overwrite symlink: ${resolvedTarget}`)
      }
    } catch (err) {
      if (!err || err.code !== "ENOENT") {
        throw err
      }
    }
  }

  const checkConfinement = () => {
    if (!confineRoot) return
    const realRoot = safeRealpath(confineRoot)
    const realDir = safeRealpath(dir)
    if (!realRoot || !realDir || !isPathInside(realRoot, realDir) || !isPathInside(realRoot, path.join(realDir, base))) {
      throw new Error(`Refusing atomic write outside confined root: ${resolvedTarget}`)
    }
  }

  checkTargetNotSymlink()
  checkConfinement()

  const tmpPath = path.join(dir, `.${base}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`)
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0)

  let fd = null
  try {
    fd = fs.openSync(tmpPath, flags, mode)
    fs.fchmodSync(fd, mode)
    fs.writeFileSync(fd, content, "utf8")
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = null

    checkTargetNotSymlink()
    checkConfinement()
    fs.renameSync(tmpPath, resolvedTarget)
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd)
      } catch {
        // Best-effort close
      }
    }
    try {
      fs.unlinkSync(tmpPath)
    } catch {
      // Best-effort cleanup
    }
    throw err
  }
}

export function writeJsonAtomic(filePath, data, { mode = 0o600, confineRoot = null } = {}) {
  const serialized = JSON.stringify(data, null, 2) + "\n"
  writeRawAtomic(filePath, serialized, { mode, confineRoot })
}

export function readSettingsFile({ profile, kitchenHome }) {
  const profileDir = getPrivateProfileDir(profile, kitchenHome)
  const dirCheck = assertOwnerOnlyPath(profileDir, "dir")
  if (!dirCheck.ok) return dirCheck

  const settingsPath = getPrivateSettingsPath(profile, kitchenHome)
  const fileCheck = assertOwnerOnlyPath(settingsPath, "file")
  if (!fileCheck.ok) {
    if (fileCheck.missing) {
      return {
        ok: true,
        exists: false,
        path: settingsPath,
        settings: { models: {}, instructions: {}, rail: null, compaction: null, sousChef: null, backlog: {} },
      }
    }
    return fileCheck
  }

  let parsed
  try {
    parsed = JSON.parse(fs.readFileSync(settingsPath, "utf8"))
  } catch {
    return { ok: false, reason: "invalid_settings_json", path: settingsPath }
  }

  if (!isPlainObject(parsed) || !hasOnlyAllowedKeys(parsed, SETTINGS_FILE_KEYS)) {
    return { ok: false, reason: "invalid_settings_schema", path: settingsPath }
  }

  const models = {}
  if (parsed.models !== undefined) {
    if (!isPlainObject(parsed.models)) {
      return { ok: false, reason: "invalid_settings_models", path: settingsPath }
    }
    for (const [agentId, ref] of Object.entries(parsed.models)) {
      if (!VALID_MODEL_AGENT_SET.has(agentId)) {
        return { ok: false, reason: "invalid_settings_model_agent", agentId, path: settingsPath }
      }
      const checked = validateModelRef(ref)
      if (!checked.ok) {
        return { ok: false, reason: checked.reason, agentId, path: settingsPath }
      }
      models[agentId] = checked.normalized
    }
  }

  const instructions = {}
  if (parsed.instructions !== undefined) {
    if (!isPlainObject(parsed.instructions)) {
      return { ok: false, reason: "invalid_settings_instructions", path: settingsPath }
    }
    for (const [target, text] of Object.entries(parsed.instructions)) {
      const checked = INSTRUCTION_TARGETS.includes(target) ? checkInstructions(text) : { reason: "invalid_instructions_target" }
      if (!checked.ok) return { ok: false, reason: checked.reason, target, path: settingsPath }
      instructions[target] = checked.text
    }
  }

  let rail = null
  if (parsed.rail !== undefined && parsed.rail !== null) {
    const railCheck = validateRailOptions(parsed.rail)
    if (!railCheck.ok) return { ok: false, reason: railCheck.reason, path: settingsPath }
    rail = railCheck.settings
  }

  let compaction = null
  if (parsed.compaction !== undefined && parsed.compaction !== null) {
    const compCheck = validateCompactionOptions(parsed.compaction)
    if (!compCheck.ok) return { ok: false, reason: compCheck.reason, path: settingsPath }
    compaction = compCheck.settings
  }

  const sousChef = parsed.sousChef ?? null
  if (sousChef !== null && !isSafeId(sousChef)) {
    return { ok: false, reason: "invalid_settings_sous_chef", path: settingsPath }
  }

  const backlog = parsed.backlog ?? {}
  if (!isPlainObject(backlog)) return { ok: false, reason: "invalid_settings_backlog", path: settingsPath }
  for (const [jobId, value] of Object.entries(backlog)) {
    const reason = isSafeId(jobId) ? checkBacklogSetting(value) : "invalid_backlog_job"
    if (reason) return { ok: false, reason, jobId, path: settingsPath }
  }

  return {
    ok: true,
    exists: true,
    path: settingsPath,
    settings: { models, instructions, rail, compaction, sousChef, backlog },
  }
}

function readRawPolicyFile(policyPath) {
  const fileCheck = assertOwnerOnlyPath(policyPath, "file")
  if (!fileCheck.ok) return fileCheck
  try {
    const text = fs.readFileSync(policyPath, "utf8")
    const raw = JSON.parse(text)
    return { ok: true, raw, text }
  } catch {
    return { ok: false, reason: "invalid_policy_json", path: policyPath }
  }
}

function inspectStationManifestForWrite(stationReg, expectedProfile) {
  const joined = path.resolve(stationReg.root, stationReg.manifest)
  if (!isPathInside(stationReg.root, joined)) {
    return { ok: false, reason: "manifest_path_traversal", stationId: stationReg.id }
  }
  let stat
  try {
    stat = fs.lstatSync(joined)
  } catch {
    return { ok: false, reason: "missing_manifest", stationId: stationReg.id }
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return { ok: false, reason: "unsafe_manifest_file", stationId: stationReg.id }
  }
  if (process.platform !== "win32") {
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
      return { ok: false, reason: "unowned_manifest", stationId: stationReg.id }
    }
    const mode = stat.mode & 0o777
    if ((mode & 0o022) !== 0) {
      return { ok: false, reason: "insecure_manifest_permissions", stationId: stationReg.id }
    }
  }

  const realManifest = safeRealpath(joined)
  if (!realManifest || !isPathInside(stationReg.root, realManifest)) {
    return { ok: false, reason: "manifest_symlink_escape", stationId: stationReg.id }
  }

  const parentDir = path.dirname(realManifest)
  let dirStat
  try {
    dirStat = fs.lstatSync(parentDir)
  } catch {
    return { ok: false, reason: "missing_manifest_dir", stationId: stationReg.id }
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return { ok: false, reason: "unsafe_manifest_dir", stationId: stationReg.id }
  }
  if (process.platform !== "win32") {
    if (typeof process.getuid === "function" && dirStat.uid !== process.getuid()) {
      return { ok: false, reason: "unowned_manifest_dir", stationId: stationReg.id }
    }
    const dirMode = dirStat.mode & 0o777
    if ((dirMode & 0o022) !== 0) {
      return { ok: false, reason: "insecure_manifest_dir_permissions", stationId: stationReg.id }
    }
  }

  let text
  let parsed
  try {
    text = fs.readFileSync(realManifest, "utf8")
    parsed = JSON.parse(text)
  } catch {
    return { ok: false, reason: "invalid_manifest_json", stationId: stationReg.id }
  }
  if (!isPlainObject(parsed) || parsed.stationId !== stationReg.id || parsed.profile !== expectedProfile) {
    return { ok: false, reason: "invalid_manifest_identity", stationId: stationReg.id }
  }
  return {
    ok: true,
    manifestPath: realManifest,
    manifest: parsed,
    text,
    mode: stat.mode & 0o777,
  }
}

export function validateSettingsChanges({
  changes,
  state,
  options = {},
  availableModels = null,
  kitchenHome = null,
}) {
  if (!state?.policy?.ok) {
    return { ok: false, reason: "policy_disabled" }
  }
  if (!isPlainObject(changes) || !hasOnlyAllowedKeys(changes, CHANGE_SCOPE_KEYS)) {
    return { ok: false, reason: "invalid_settings_changes" }
  }
  const scopeKeys = Object.keys(changes)
  if (scopeKeys.length === 0) {
    return { ok: false, reason: "empty_settings_changes" }
  }

  const normalized = {}
  const targets = []
  const summaryParts = []

  // 1. models
  if (changes.models !== undefined) {
    if (!isPlainObject(changes.models) || Object.keys(changes.models).length === 0) {
      return { ok: false, reason: "invalid_models_change" }
    }
    const normalizedModels = {}
    const entries = Object.entries(changes.models).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    const hasNonNullOverride = entries.some(([, ref]) => ref !== null)
    if (hasNonNullOverride && !Array.isArray(availableModels)) {
      return { ok: false, reason: "model_availability_unavailable" }
    }
    for (const [agentId, ref] of entries) {
      if (!VALID_MODEL_AGENT_SET.has(agentId)) {
        return { ok: false, reason: "invalid_model_agent", agentId }
      }
      if (ref === null) {
        normalizedModels[agentId] = null
        summaryParts.push(`models.${agentId}=unset`)
        continue
      }
      const checked = validateModelRef(ref)
      if (!checked.ok) {
        return { ok: false, reason: checked.reason, agentId, model: ref }
      }
      const match = availableModels.find(
        (m) => m.providerID === checked.providerID && m.id === checked.modelID,
      )
      if (!match) {
        return { ok: false, reason: "model_not_available", agentId, model: checked.normalized }
      }
      if (checked.variant !== null) {
        const matchVariants = Array.isArray(match.variants) ? match.variants : []
        if (!matchVariants.includes(checked.variant)) {
          return { ok: false, reason: "model_variant_not_available", agentId, model: checked.normalized }
        }
      }
      normalizedModels[agentId] = checked.normalized
      summaryParts.push(`models.${agentId}=${checked.normalized}`)
    }
    normalized.models = normalizedModels
    targets.push("models")
  }

  if (changes.instructions !== undefined) {
    if (!isPlainObject(changes.instructions) || Object.keys(changes.instructions).length === 0) {
      return { ok: false, reason: "invalid_instructions_change" }
    }
    normalized.instructions = {}
    for (const target of Object.keys(changes.instructions).sort()) {
      if (!INSTRUCTION_TARGETS.includes(target)) {
        return { ok: false, reason: "invalid_instructions_target", target, allowed: INSTRUCTION_TARGETS }
      }
      if (changes.instructions[target] === null) {
        normalized.instructions[target] = null
        summaryParts.push(`instructions.${target}=removed`)
        continue
      }
      const checked = checkInstructions(changes.instructions[target])
      if (!checked.ok) return { ...checked, target }
      normalized.instructions[target] = checked.text
      const start = checked.text.slice(0, 120).toWellFormed()
      summaryParts.push(`instructions.${target}=${checked.text.length} characters starting ${JSON.stringify(start)}`)
    }
    targets.push("instructions")
  }

  // 2. policy / catalog / jobs (validated together against policy.json schema + project options intersection)
  const needsPolicyWrite =
    changes.policy !== undefined || changes.catalog !== undefined || changes.jobs !== undefined ||
    changes.activate !== undefined
  let activation = null

  if (needsPolicyWrite) {
    const rawRes = readRawPolicyFile(state.policy.policyPath)
    if (!rawRes.ok) return rawRes
    const candidatePolicy = structuredClone(rawRes.raw)

    if (changes.policy !== undefined) {
      if (
        !isPlainObject(changes.policy) ||
        !hasOnlyAllowedKeys(changes.policy, POLICY_PATCH_KEYS) ||
        Object.keys(changes.policy).length === 0
      ) {
        return { ok: false, reason: "invalid_policy_patch" }
      }
      const normalizedPolicyPatch = {}
      if (changes.policy.mode !== undefined) {
        candidatePolicy.mode = changes.policy.mode
        normalizedPolicyPatch.mode = changes.policy.mode
        summaryParts.push(`mode=${changes.policy.mode}`)
      }
      if (changes.policy.memory !== undefined) {
        candidatePolicy.memory = changes.policy.memory
        normalizedPolicyPatch.memory = changes.policy.memory
        summaryParts.push(`memory=${changes.policy.memory}`)
      }
      normalized.policy = normalizedPolicyPatch
      targets.push("policy")
    }

    if (changes.catalog !== undefined) {
      if (!Array.isArray(changes.catalog)) {
        return { ok: false, reason: "invalid_policy_catalog" }
      }
      candidatePolicy.catalog = structuredClone(changes.catalog)
      normalized.catalog = structuredClone(changes.catalog)
      targets.push("catalog")
      const catalogDesc = changes.catalog
        .map((c) => {
          const reqs = Array.isArray(c?.requires) && c.requires.length > 0 ? c.requires.join("+") : "none"
          return `${c?.product ?? "?"}/${c?.area ?? "?"}->${c?.station ?? "?"}[requires=${reqs}]`
        })
        .join("; ")
      summaryParts.push(
        changes.catalog.length > 0 ? `catalog(${changes.catalog.length}: ${catalogDesc})` : "catalog(0)",
      )
    }

    if (changes.jobs !== undefined) {
      if (!Array.isArray(changes.jobs)) {
        return { ok: false, reason: "invalid_policy_jobs" }
      }
      candidatePolicy.jobs = structuredClone(changes.jobs)
      normalized.jobs = structuredClone(changes.jobs)
      targets.push("jobs")
      const jobsDesc = changes.jobs
        .map((j) => {
          const st = Array.isArray(j?.stations) ? j.stations.join("+") : "?"
          const spec = j?.job ?? {}
          return `${spec.id ?? "?"}(kind=${spec.kind ?? "?"},root=${j?.root ?? "?"},stations=${st},cron=${spec.cron ?? "?"},zone=${spec.zone ?? "?"},paused=${spec.paused},catchupMs=${spec.catchupMs})`
        })
        .join("; ")
      summaryParts.push(
        changes.jobs.length > 0 ? `jobs(${changes.jobs.length}: ${jobsDesc})` : "jobs(0)",
      )
    }

    if (changes.activate !== undefined) {
      activation = planActivations({ activate: changes.activate, policy: state.policy, kitchenHome })
      if (!activation.ok) return activation
      addToPolicy(candidatePolicy, activation.plans)
      normalized.activate = activation.plans.map(({ station, asked }) => ({ station, ...asked }))
      targets.push(...activation.plans.map((p) => `station:${p.station}`))
      for (const { station, reg, rules } of activation.plans) {
        summaryParts.push(`station.${station}=lets cooks work in ${reg.root} (${[reg.forgeRepo, ...describeRules(rules)].join(", ")})`)
      }
    }

    const validatedDoc = validatePolicyDocument(candidatePolicy, state.policy.profile)
    if (!validatedDoc.ok) {
      return { ok: false, reason: validatedDoc.reason }
    }

    const intersected = intersectProjectOptions(validatedDoc.policy, options, state.policy.canonicalDir)
    if (!intersected.ok) {
      return { ok: false, reason: intersected.reason }
    }
  }

  // 3. rail
  if (changes.rail !== undefined) {
    if (!isPlainObject(changes.rail) || Object.keys(changes.rail).length === 0) {
      return { ok: false, reason: "invalid_options_rail" }
    }
    const patchCheck = validateRailOptions(changes.rail)
    if (!patchCheck.ok) return patchCheck
    const mergedRail = {
      ...(state.policy.rail ?? {}),
      ...changes.rail,
    }
    const mergedCheck = validateRailOptions(mergedRail)
    if (!mergedCheck.ok) return mergedCheck
    normalized.rail = { ...changes.rail }
    targets.push("rail")
    for (const key of Object.keys(changes.rail).sort()) {
      summaryParts.push(`rail.${key}=${changes.rail[key]}`)
    }
  }

  // 4. compaction
  if (changes.compaction !== undefined) {
    if (changes.compaction === null) {
      normalized.compaction = null
      targets.push("compaction")
      summaryParts.push("compaction=reset")
    } else {
      const compCheck = validateCompactionOptions(changes.compaction)
      if (!compCheck.ok) return compCheck
      normalized.compaction = { autoCompactTokens: compCheck.settings.autoCompactTokens }
      targets.push("compaction")
      summaryParts.push(`compaction.autoCompactTokens=${compCheck.settings.autoCompactTokens}`)
    }
  }

  if (changes.sousChef !== undefined) {
    if (changes.sousChef !== null) {
      if (state.policy.profile !== "home") return { ok: false, reason: "sous_chef_is_home_only" }
      if (!state.policy.stationsById.has(changes.sousChef)) {
        return { ok: false, reason: "unregistered_station", stationId: changes.sousChef }
      }
      if (stationRules(state.policy.manifestsById.get(changes.sousChef)).landing !== "merge") {
        return { ok: false, reason: "sous_chef_station_must_land_its_changes", stationId: changes.sousChef }
      }
    }
    normalized.sousChef = changes.sousChef
    targets.push("sousChef")
    summaryParts.push(changes.sousChef ? `sousChef=orders fixes for kitchen problems at station ${changes.sousChef} by itself` : "sousChef=off")
  }

  if (changes.backlog !== undefined) {
    if (!isPlainObject(changes.backlog) || Object.keys(changes.backlog).length === 0) return { ok: false, reason: "invalid_backlog_setting" }
    if (state.policy.profile !== "home") return { ok: false, reason: "backlog_is_home_only" }
    const jobs = normalized.jobs ?? state.policy.jobs
    for (const [jobId, value] of Object.entries(changes.backlog)) {
      if (value !== null) {
        if (!jobs.some((j) => j.job.id === jobId && j.job.kind === "deterministic")) return { ok: false, reason: "unregistered_job", jobId }
        const reason = checkBacklogSetting(value)
        if (reason) return { ok: false, reason, jobId }
      }
      const skips = [
        ...(value?.skipLabels ?? []).map((l) => `label ${l}`),
        ...(value?.holdFolder ? [`tickets with a file in ${value.holdFolder}`] : []),
        ...(value?.minAgeMs !== undefined ? [`minAgeMs ${value.minAgeMs}`] : []),
        ...(value?.order ? [`order ${value.order}`] : []),
        ...(value?.priorityLabels?.length ? [`priority ${value.priorityLabels.join(">")}`] : []),
        ...(value?.milestone ? [`milestone ${value.milestone}`] : []),
        ...(value?.maxConcurrent !== undefined ? [`maxConcurrent ${value.maxConcurrent}`] : []),
      ]
      summaryParts.push(value
        ? `backlog.${jobId}=${value.dryRun ? "only shows the ticket it would pick" : "takes tickets, closes obsolete ones and builds the others by itself"}${skips.length > 0 ? ` (skips ${skips.join(", ")})` : ""}`
        : `backlog.${jobId}=off`)
    }
    normalized.backlog = structuredClone(changes.backlog)
    targets.push("backlog")
  }

  // 5. station
  if (changes.station !== undefined) {
    if (!hasExactKeys(changes.station, STATION_CHANGE_KEYS)) {
      return { ok: false, reason: "invalid_station_change" }
    }
    const { id, patch } = changes.station
    if (!isSafeId(id)) {
      return { ok: false, reason: "invalid_station_id" }
    }
    const stationReg = state.policy.stationsById.get(id)
    if (!stationReg) {
      return { ok: false, reason: "unregistered_station", stationId: id }
    }
    const checked = checkStationRules(patch, state.policy.profile)
    if (!checked.ok) return checked
    if (Object.keys(checked.rules).length === 0) return { ok: false, reason: "invalid_station_patch" }
    const manifestCheck = inspectStationManifestForWrite(stationReg, state.policy.profile)
    if (!manifestCheck.ok) return manifestCheck

    normalized.station = { id, patch: checked.rules }
    targets.push(`station:${id}`)
    summaryParts.push(...describeRules(checked.rules).map((rule) => `station.${id}.${rule}`))
  }

  const rawSummary = `Update Escoffier settings (${state.policy.profile}): ${summaryParts.join(", ")}`
  const summary = rawSummary.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").trim()
  if (summary.length > MAX_CONSENT_SUMMARY_LEN) {
    return {
      ok: false,
      reason: "summary_too_large",
      length: summary.length,
      maxLength: MAX_CONSENT_SUMMARY_LEN,
    }
  }

  return {
    ok: true,
    normalized,
    targets: targets.sort(),
    summary,
    activations: activation?.plans ?? [],
  }
}

export function getEffectiveSettings({ state, availableModels = null }) {
  const policy = state.policy
  const stations = [...policy.stationsById.values()].map((st) => ({
    id: st.id,
    root: st.root,
    manifest: st.manifest,
    ...stationRules(policy.manifestsById.get(st.id)),
  }))

  return {
    profile: policy.profile,
    policyRev: policy.policyRev,
    mode: policy.mode,
    memory: policy.memory,
    rail: { ...policy.rail },
    compaction: policy.compaction ? { ...policy.compaction } : null,
    sousChef: state.settings?.sousChef ?? null,
    backlog: structuredClone(state.settings?.backlog ?? {}),
    models: { ...(state.settings?.models ?? {}) },
    instructions: { ...(state.settings?.instructions ?? {}) },
    catalog: policy.catalog.map((c) => ({ ...c, requires: [...c.requires] })),
    jobs: policy.jobs.map((j) => ({
      root: j.root,
      stations: [...j.stations],
      job: { ...j.job },
    })),
    stations,
    ...(Array.isArray(availableModels) ? { availableModels } : {}),
  }
}

export function mergePersistedSettingsIntoPolicy(policy, persistedSettings) {
  if (!policy?.ok || !persistedSettings) return
  if (persistedSettings.rail) {
    const railCheck = validateRailOptions(persistedSettings.rail)
    if (railCheck.ok) {
      policy.rail = railCheck.settings
    }
  }
  if (persistedSettings.compaction) {
    policy.compaction = { ...persistedSettings.compaction }
  }
}

function rollbackFiles(writtenSnapshots, { writeRaw = writeRawAtomic, unlink = fs.unlinkSync } = {}) {
  const failures = []
  for (let i = writtenSnapshots.length - 1; i >= 0; i--) {
    const snap = writtenSnapshots[i]
    try {
      if (snap.existed) {
        writeRaw(snap.filePath, snap.content, {
          mode: snap.mode,
          confineRoot: snap.confineRoot,
        })
      } else {
        unlink(snap.filePath)
      }
    } catch (err) {
      if (!snap.existed && err?.code === "ENOENT") continue
      failures.push({
        filePath: snap.filePath,
        reason: clampString(err?.message || "rollback_failed", 200),
      })
    }
  }
  return { ok: failures.length === 0, failures }
}

export async function applySettingsChanges({
  ctx,
  state,
  changes,
  kitchenHome,
  homeDir = os.homedir(),
  installedProfile = null,
  expectedPolicyRev = null,
  writeFile = writeJsonAtomic,
  restoreFile = writeRawAtomic,
  unlinkFile = fs.unlinkSync,
}) {
  if (!state?.policy?.ok) {
    return { ok: false, code: "denied", reason: "policy_disabled" }
  }

  const profile = state.policy.profile
  const profileDir = getPrivateProfileDir(profile, kitchenHome)

  // 1. Perform the async model availability check BEFORE the synchronous revision check & commit
  const modelsRes = await listAvailableModels(ctx)
  const availableModels = modelsRes.ok ? modelsRes.models : null

  // 2. Synchronously re-verify disk policyRev against live state.policy.policyRev and expectedPolicyRev
  //    (zero awaits between this check, staging, and committing to disk)
  const diskPolicy = loadAndIntersectPolicy({
    options: ctx?.options ?? {},
    locationDirectory: ctx?.location?.directory,
    installedProfile,
    kitchenHome,
    homeDir,
  })
  if (!diskPolicy.ok) {
    return { ok: false, code: "denied", reason: `policy_invalid_before_apply:${diskPolicy.reason}` }
  }
  if (
    diskPolicy.policyRev !== state.policy.policyRev ||
    (expectedPolicyRev !== null && diskPolicy.policyRev !== expectedPolicyRev) ||
    (expectedPolicyRev !== null && state.policy.policyRev !== expectedPolicyRev)
  ) {
    return { ok: false, code: "stale", reason: "policy_changed_during_consent" }
  }

  // 3. Re-validate all requested changes against live state & models
  const validated = validateSettingsChanges({
    changes,
    state,
    options: ctx?.options ?? {},
    availableModels,
    kitchenHome,
  })
  if (!validated.ok) {
    return { ok: false, code: "invalid", ...validated }
  }

  const { normalized, activations } = validated

  // 4. Stage ALL file writes & snapshots in memory BEFORE writing any file
  const stagedWrites = []
  let nextSettingsState = null

  const needsSettingsWrite =
    normalized.models !== undefined ||
    normalized.instructions !== undefined ||
    normalized.rail !== undefined ||
    normalized.compaction !== undefined ||
    normalized.sousChef !== undefined ||
    normalized.backlog !== undefined

  if (needsSettingsWrite) {
    const existingRes = readSettingsFile({ profile, kitchenHome })
    if (!existingRes.ok) {
      return { ok: false, code: "denied", reason: existingRes.reason }
    }

    const nextModels = { ...existingRes.settings.models }
    if (normalized.models !== undefined) {
      for (const [agentId, val] of Object.entries(normalized.models)) {
        if (val === null) {
          delete nextModels[agentId]
        } else {
          nextModels[agentId] = val
        }
      }
    }

    const nextInstructions = { ...existingRes.settings.instructions, ...normalized.instructions }
    for (const target of Object.keys(nextInstructions)) {
      if (nextInstructions[target] === null) delete nextInstructions[target]
    }

    let nextRail = existingRes.settings.rail
    if (normalized.rail !== undefined) {
      const mergedRail = validateRailOptions({
        ...(existingRes.settings.rail ?? state.policy.rail),
        ...normalized.rail,
      })
      if (!mergedRail.ok) {
        return { ok: false, code: "invalid", reason: mergedRail.reason }
      }
      nextRail = mergedRail.settings
    }

    let nextCompaction = existingRes.settings.compaction
      ? { autoCompactTokens: existingRes.settings.compaction.autoCompactTokens }
      : null
    let nextCompactionEffective = existingRes.settings.compaction
    if (normalized.compaction !== undefined) {
      if (normalized.compaction === null) {
        nextCompaction = null
        nextCompactionEffective = null
      } else {
        const compCheck = validateCompactionOptions(normalized.compaction)
        if (!compCheck.ok) {
          return { ok: false, code: "invalid", reason: compCheck.reason }
        }
        nextCompaction = { autoCompactTokens: compCheck.settings.autoCompactTokens }
        nextCompactionEffective = compCheck.settings
      }
    }

    const nextSousChef = normalized.sousChef !== undefined ? normalized.sousChef : existingRes.settings.sousChef
    const nextBacklog = Object.fromEntries(
      Object.entries({ ...existingRes.settings.backlog, ...normalized.backlog }).filter(([, value]) => value !== null),
    )

    const toWrite = {}
    if (Object.keys(nextModels).length > 0) toWrite.models = nextModels
    if (Object.keys(nextInstructions).length > 0) toWrite.instructions = nextInstructions
    if (nextRail !== null) toWrite.rail = nextRail
    if (nextCompaction !== null) toWrite.compaction = nextCompaction
    if (nextSousChef !== null) toWrite.sousChef = nextSousChef
    if (Object.keys(nextBacklog).length > 0) toWrite.backlog = nextBacklog

    let originalSettingsContent = null
    if (existingRes.exists) {
      try {
        originalSettingsContent = fs.readFileSync(existingRes.path, "utf8")
      } catch {
        return { ok: false, code: "error", reason: "settings_snapshot_failed" }
      }
    }

    stagedWrites.push({
      scope: "settings",
      filePath: existingRes.path,
      data: toWrite,
      mode: 0o600,
      confineRoot: profileDir,
      snapshot: {
        filePath: existingRes.path,
        existed: existingRes.exists,
        content: originalSettingsContent,
        mode: 0o600,
        confineRoot: profileDir,
      },
    })
    nextSettingsState = {
      models: nextModels,
      instructions: nextInstructions,
      rail: nextRail,
      compaction: nextCompactionEffective,
      sousChef: nextSousChef,
      backlog: nextBacklog,
      compactionTouched: normalized.compaction !== undefined,
    }
  }

  const needsPolicyWrite =
    normalized.policy !== undefined ||
    normalized.catalog !== undefined ||
    normalized.jobs !== undefined ||
    activations.length > 0

  // Station files go first, so the policy never names a file that is not there yet.
  for (const { reg, manifest } of activations) {
    if (!manifest) continue
    const filePath = path.join(reg.root, reg.manifest)
    const target = { filePath, mode: 0o644, confineRoot: reg.root }
    stagedWrites.push({ ...target, scope: "station", data: manifest, newDir: true, snapshot: { ...target, existed: false } })
  }

  if (needsPolicyWrite) {
    const rawRes = readRawPolicyFile(state.policy.policyPath)
    if (!rawRes.ok) {
      return { ok: false, code: "denied", reason: rawRes.reason }
    }
    const nextPolicy = structuredClone(rawRes.raw)
    if (normalized.policy?.mode !== undefined) nextPolicy.mode = normalized.policy.mode
    if (normalized.policy?.memory !== undefined) nextPolicy.memory = normalized.policy.memory
    if (normalized.catalog !== undefined) nextPolicy.catalog = structuredClone(normalized.catalog)
    if (normalized.jobs !== undefined) nextPolicy.jobs = structuredClone(normalized.jobs)
    addToPolicy(nextPolicy, activations)

    const docCheck = validatePolicyDocument(nextPolicy, profile)
    if (!docCheck.ok) {
      return { ok: false, code: "invalid", reason: docCheck.reason }
    }

    stagedWrites.push({
      scope: "policy",
      filePath: state.policy.policyPath,
      data: nextPolicy,
      mode: 0o600,
      confineRoot: profileDir,
      snapshot: {
        filePath: state.policy.policyPath,
        existed: true,
        content: rawRes.text,
        mode: 0o600,
        confineRoot: profileDir,
      },
    })
  }

  const needsStationWrite = normalized.station !== undefined
  if (needsStationWrite) {
    const stationReg = state.policy.stationsById.get(normalized.station.id)
    const manifestCheck = inspectStationManifestForWrite(stationReg, profile)
    if (!manifestCheck.ok) {
      return { ok: false, code: "denied", reason: manifestCheck.reason }
    }
    const nextManifest = withStationRules(manifestCheck.manifest, normalized.station.patch)

    stagedWrites.push({
      scope: "station",
      filePath: manifestCheck.manifestPath,
      data: nextManifest,
      mode: 0o600,
      confineRoot: stationReg.root,
      snapshot: {
        filePath: manifestCheck.manifestPath,
        existed: true,
        content: manifestCheck.text,
        mode: manifestCheck.mode || 0o600,
        confineRoot: stationReg.root,
      },
    })
  }

  // 5. Commit all staged writes with atomic rollback on any write or reload failure
  const writtenSnapshots = []
  let reloadedPolicy = null
  try {
    for (const item of stagedWrites) {
      if (item.newDir) fs.mkdirSync(path.dirname(item.filePath), { recursive: true, mode: 0o755 })
      writeFile(item.filePath, item.data, {
        mode: item.mode,
        confineRoot: item.confineRoot,
      })
      writtenSnapshots.push(item.snapshot)
    }

    if (needsPolicyWrite || needsStationWrite) {
      const reloaded = loadAndIntersectPolicy({
        options: ctx?.options ?? {},
        locationDirectory: ctx?.location?.directory,
        installedProfile,
        kitchenHome,
        homeDir,
      })
      if (!reloaded.ok) {
        const rollback = rollbackFiles(writtenSnapshots, { writeRaw: restoreFile, unlink: unlinkFile })
        return {
          ok: false,
          code: "invalid",
          reason: reloaded.reason,
          rolledBack: rollback.ok,
          ...(rollback.failures.length > 0 ? { rollbackFailures: rollback.failures } : {}),
        }
      }
      // Verify reloaded state matches staged station/policy mutations (no concurrent disk drift)
      const stationConsistent =
        activations.every((a) => reloaded.stationsById.has(a.station)) &&
        (!needsStationWrite ||
          Object.entries(normalized.station.patch).every(([key, value]) =>
            stationRules(reloaded.manifestsById.get(normalized.station.id))[key] === value))
      if (!stationConsistent) {
        const rollback = rollbackFiles(writtenSnapshots, { writeRaw: restoreFile, unlink: unlinkFile })
        return {
          ok: false,
          code: "stale",
          reason: "policy_changed_during_apply",
          rolledBack: rollback.ok,
          ...(rollback.failures.length > 0 ? { rollbackFailures: rollback.failures } : {}),
        }
      }
      reloadedPolicy = reloaded
    }
  } catch (err) {
    const rollback = rollbackFiles(writtenSnapshots, { writeRaw: restoreFile, unlink: unlinkFile })
    return {
      ok: false,
      code: "error",
      reason: "settings_write_failed",
      detail: clampString(err?.message || "write_error", 200),
      rolledBack: rollback.ok,
      ...(rollback.failures.length > 0 ? { rollbackFailures: rollback.failures } : {}),
    }
  }

  // 6. Commit in-memory state only after all disk writes & policy reload succeeded
  if (nextSettingsState) {
    state.settings = {
      models: nextSettingsState.models,
      instructions: nextSettingsState.instructions,
      rail: nextSettingsState.rail,
      compaction: nextSettingsState.compaction,
      sousChef: nextSettingsState.sousChef,
      backlog: nextSettingsState.backlog,
    }
    if (normalized.models !== undefined && state.invalidPersistedModels instanceof Set) {
      for (const agentId of Object.keys(normalized.models)) {
        state.invalidPersistedModels.delete(agentId)
      }
    }
  }

  if (reloadedPolicy) {
    if (typeof state.filterLocalJobs === "function") {
      state.filterLocalJobs(reloadedPolicy)
    }
    mergePersistedSettingsIntoPolicy(reloadedPolicy, state.settings)
    state.policy = reloadedPolicy
    if (needsStationWrite) {
      // The station's own copy of the plugin writes its cooks' prompts and checks their pull requests.
      const { id } = normalized.station
      for (const { state: other } of settingsReaders) {
        if (other.policy?.policyPath === reloadedPolicy.policyPath && other.policy.manifestsById?.has(id)) {
          other.policy.manifestsById.set(id, reloadedPolicy.manifestsById.get(id))
        }
      }
    }
  } else if (nextSettingsState) {
    if (nextSettingsState.rail !== null) {
      state.policy.rail = nextSettingsState.rail
    }
    if (nextSettingsState.compactionTouched) {
      if (nextSettingsState.compaction !== null) {
        state.policy.compaction = { ...nextSettingsState.compaction }
      } else {
        const baseCompaction = validateCompactionOptions(ctx?.options?.compaction)
        state.policy.compaction = baseCompaction.ok ? baseCompaction.settings : null
      }
    }
  }

  // 7. Refresh host transforms and report any reload failures clearly
  const reloadErrors = []
  for (const { station, reg } of activations) {
    try {
      await sleepingProjects.get(reg.root)?.()
    } catch (err) {
      reloadErrors.push({ target: `station:${station}`, reason: clampString(err?.message || "station_start_failed", 200) })
    }
  }
  if (normalized.models !== undefined || normalized.instructions !== undefined || normalized.backlog !== undefined) {
    const settingsPath = getPrivateSettingsPath(profile, kitchenHome)
    const others = [...settingsReaders].filter((r) => r.state !== state && r.path === settingsPath)
    for (const reload of [() => ctx?.agent?.reload?.(), ...others.map((r) => r.refresh)]) {
      try {
        await reload()
      } catch (err) {
        reloadErrors.push({
          target: "agent",
          reason: clampString(err?.message || "agent_reload_failed", 200),
        })
      }
    }
  }
  if (normalized.compaction !== undefined) {
    if (state.policy.compaction?.windowCapTokens && typeof state.ensureCompactionTransform === "function") {
      try {
        await state.ensureCompactionTransform()
      } catch (err) {
        reloadErrors.push({
          target: "compaction_transform",
          reason: clampString(err?.message || "compaction_transform_failed", 200),
        })
      }
    }
    if (typeof ctx?.model?.reload === "function") {
      try {
        await ctx.model.reload()
      } catch (err) {
        reloadErrors.push({
          target: "model",
          reason: clampString(err?.message || "model_reload_failed", 200),
        })
      }
    }
  }

  return {
    ok: true,
    policyRev: state.policy.policyRev,
    settings: getEffectiveSettings({ state, availableModels }),
    ...(activations.length > 0
      ? {
          activated: activations.map(({ station, reg, manifest, rules }) => ({
            station,
            ...rules,
            ...(manifest ? { newFile: path.join(reg.root, reg.manifest) } : {}),
          })),
        }
      : {}),
    ...(reloadErrors.length > 0 ? { reloadErrors } : {}),
  }
}
