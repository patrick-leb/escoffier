import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { validateCompactionOptions } from "./compaction.js"
import {
  hasExactKeys,
  hasOnlyAllowedKeys,
  isPlainObject,
  isSafeId,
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

export const VALID_MODEL_AGENTS = Object.freeze([
  "head-chef",
  "sous-chef",
  "chef-de-partie",
  "cook-coder",
  "cook-fixer",
  "cook-reviewer",
  "explore",
  "aboyeur-jira",
])

const VALID_MODEL_AGENT_SET = new Set(VALID_MODEL_AGENTS)
const SETTINGS_FILE_KEYS = new Set(["models", "rail", "compaction"])
const CHANGE_SCOPE_KEYS = new Set(["models", "policy", "rail", "compaction", "catalog", "jobs", "station"])
const POLICY_PATCH_KEYS = new Set(["mode", "memory"])
const STATION_CHANGE_KEYS = ["id", "patch"]
const STATION_PATCH_KEYS = new Set(["maxConcurrentWorktrees"])

const PROVIDER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/
const VARIANT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/

export function getPrivateSettingsPath(profile, kitchenHome) {
  return path.join(getPrivateProfileDir(profile, kitchenHome), SETTINGS_FILENAME)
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

export async function listAvailableModels(ctx) {
  if (typeof ctx?.model?.list !== "function") return null
  try {
    const raw = await ctx.model.list()
    const items = Array.isArray(raw) ? raw : Array.isArray(raw?.data) ? raw.data : null
    if (!items) return null
    const result = []
    for (const m of items) {
      if (!m || typeof m.providerID !== "string" || typeof m.id !== "string") continue
      result.push({
        ref: `${m.providerID}/${m.id}`,
        providerID: m.providerID,
        id: m.id,
        name: typeof m.name === "string" ? m.name : m.id,
        variants: isPlainObject(m.variants) ? Object.keys(m.variants) : [],
      })
    }
    return result
  } catch {
    return null
  }
}

export function writeJsonAtomic(filePath, data, { mode = 0o600 } = {}) {
  try {
    const stat = fs.lstatSync(filePath)
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symlink: ${filePath}`)
    }
  } catch (err) {
    if (!err || err.code !== "ENOENT") {
      throw err
    }
  }

  const dir = path.dirname(filePath)
  const base = path.basename(filePath)
  const tmpPath = path.join(dir, `.${base}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`)
  const serialized = JSON.stringify(data, null, 2) + "\n"

  try {
    fs.writeFileSync(tmpPath, serialized, { encoding: "utf8", mode })
    fs.chmodSync(tmpPath, mode)
    fs.renameSync(tmpPath, filePath)
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath)
    } catch {
      // Best-effort cleanup
    }
    throw err
  }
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
        settings: { models: {}, rail: null, compaction: null },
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

  return {
    ok: true,
    exists: true,
    path: settingsPath,
    settings: { models, rail, compaction },
  }
}

function readRawPolicyFile(policyPath) {
  const fileCheck = assertOwnerOnlyPath(policyPath, "file")
  if (!fileCheck.ok) return fileCheck
  try {
    const raw = JSON.parse(fs.readFileSync(policyPath, "utf8"))
    return { ok: true, raw }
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
  const realManifest = safeRealpath(joined)
  if (!realManifest || !isPathInside(stationReg.root, realManifest)) {
    return { ok: false, reason: "manifest_symlink_escape", stationId: stationReg.id }
  }
  let parsed
  try {
    parsed = JSON.parse(fs.readFileSync(realManifest, "utf8"))
  } catch {
    return { ok: false, reason: "invalid_manifest_json", stationId: stationReg.id }
  }
  if (!isPlainObject(parsed) || parsed.stationId !== stationReg.id || parsed.profile !== expectedProfile) {
    return { ok: false, reason: "invalid_manifest_identity", stationId: stationReg.id }
  }
  return { ok: true, manifestPath: realManifest, manifest: parsed }
}

export function validateSettingsChanges({
  changes,
  state,
  options = {},
  availableModels = null,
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
    for (const [agentId, ref] of Object.entries(changes.models)) {
      if (!VALID_MODEL_AGENT_SET.has(agentId)) {
        return { ok: false, reason: "invalid_model_agent", agentId }
      }
      if (ref === null) {
        normalizedModels[agentId] = null
        continue
      }
      const checked = validateModelRef(ref)
      if (!checked.ok) {
        return { ok: false, reason: checked.reason, agentId, model: ref }
      }
      if (Array.isArray(availableModels)) {
        const match = availableModels.find(
          (m) => m.providerID === checked.providerID && m.id === checked.modelID,
        )
        if (!match) {
          return { ok: false, reason: "model_not_available", agentId, model: checked.normalized }
        }
        if (checked.variant && Array.isArray(match.variants) && match.variants.length > 0 && !match.variants.includes(checked.variant)) {
          return { ok: false, reason: "model_variant_not_available", agentId, model: checked.normalized }
        }
      }
      normalizedModels[agentId] = checked.normalized
    }
    normalized.models = normalizedModels
    targets.push("models")
    summaryParts.push(`models(${Object.keys(normalizedModels).sort().join(",")})`)
  }

  // 2. policy / catalog / jobs (validated together against policy.json schema + project options intersection)
  const needsPolicyWrite =
    changes.policy !== undefined || changes.catalog !== undefined || changes.jobs !== undefined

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
      }
      if (changes.policy.memory !== undefined) {
        candidatePolicy.memory = changes.policy.memory
        normalizedPolicyPatch.memory = changes.policy.memory
      }
      normalized.policy = normalizedPolicyPatch
      targets.push("policy")
      summaryParts.push(`policy(${Object.keys(normalizedPolicyPatch).sort().join(",")})`)
    }

    if (changes.catalog !== undefined) {
      if (!Array.isArray(changes.catalog)) {
        return { ok: false, reason: "invalid_policy_catalog" }
      }
      candidatePolicy.catalog = structuredClone(changes.catalog)
      normalized.catalog = structuredClone(changes.catalog)
      targets.push("catalog")
      summaryParts.push(`catalog(${changes.catalog.length})`)
    }

    if (changes.jobs !== undefined) {
      if (!Array.isArray(changes.jobs)) {
        return { ok: false, reason: "invalid_policy_jobs" }
      }
      candidatePolicy.jobs = structuredClone(changes.jobs)
      normalized.jobs = structuredClone(changes.jobs)
      targets.push("jobs")
      summaryParts.push(`jobs(${changes.jobs.length})`)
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
    summaryParts.push(`rail(${Object.keys(changes.rail).sort().join(",")})`)
  }

  // 4. compaction
  if (changes.compaction !== undefined) {
    if (changes.compaction === null) {
      normalized.compaction = null
      targets.push("compaction")
      summaryParts.push("compaction(reset)")
    } else {
      const compCheck = validateCompactionOptions(changes.compaction)
      if (!compCheck.ok) return compCheck
      normalized.compaction = { autoCompactTokens: compCheck.settings.autoCompactTokens }
      targets.push("compaction")
      summaryParts.push(`compaction(${compCheck.settings.autoCompactTokens})`)
    }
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
    if (!isPlainObject(patch) || !hasOnlyAllowedKeys(patch, STATION_PATCH_KEYS) || Object.keys(patch).length === 0) {
      return { ok: false, reason: "invalid_station_patch" }
    }
    const limit = patch.maxConcurrentWorktrees
    if (!Number.isInteger(limit) || limit < 1 || limit > 64) {
      return { ok: false, reason: "invalid_station_concurrency" }
    }
    const manifestCheck = inspectStationManifestForWrite(stationReg, state.policy.profile)
    if (!manifestCheck.ok) return manifestCheck

    normalized.station = {
      id,
      patch: { maxConcurrentWorktrees: limit },
    }
    targets.push(`station:${id}`)
    summaryParts.push(`station:${id}(maxConcurrentWorktrees=${limit})`)
  }

  return {
    ok: true,
    normalized,
    targets: targets.sort(),
    summary: `Update Escoffier settings (${state.policy.profile}): ${summaryParts.join(", ")}`,
  }
}

export function getEffectiveSettings({ state, availableModels = null }) {
  const policy = state.policy
  const stations = [...policy.stationsById.values()].map((st) => ({
    id: st.id,
    root: st.root,
    manifest: st.manifest,
    maxConcurrentWorktrees: policy.manifestsById.get(st.id)?.maxConcurrentWorktrees ?? null,
  }))

  return {
    profile: policy.profile,
    policyRev: policy.policyRev,
    mode: policy.mode,
    memory: policy.memory,
    rail: { ...policy.rail },
    compaction: policy.compaction ? { ...policy.compaction } : null,
    models: { ...(state.settings?.models ?? {}) },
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

export async function applySettingsChanges({
  ctx,
  state,
  changes,
  kitchenHome,
  homeDir = os.homedir(),
  installedProfile = null,
  availableModels = null,
}) {
  const validated = validateSettingsChanges({
    changes,
    state,
    options: ctx?.options ?? {},
    availableModels,
  })
  if (!validated.ok) {
    return { ok: false, code: "invalid", ...validated }
  }

  const { normalized } = validated
  const profile = state.policy.profile

  // 1. Persist settings.json changes (models, rail, compaction)
  const needsSettingsWrite =
    normalized.models !== undefined ||
    normalized.rail !== undefined ||
    normalized.compaction !== undefined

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

    const toWrite = {}
    if (Object.keys(nextModels).length > 0) toWrite.models = nextModels
    if (nextRail !== null) toWrite.rail = nextRail
    if (nextCompaction !== null) toWrite.compaction = nextCompaction

    writeJsonAtomic(existingRes.path, toWrite, { mode: 0o600 })

    state.settings = {
      models: nextModels,
      rail: nextRail,
      compaction: nextCompactionEffective,
    }
    if (nextRail !== null) {
      state.policy.rail = nextRail
    }
    if (normalized.compaction !== undefined) {
      state.policy.compaction = nextCompactionEffective
    }
  }

  // 2. Persist policy.json changes (policy.mode/memory, catalog, jobs)
  const needsPolicyWrite =
    normalized.policy !== undefined ||
    normalized.catalog !== undefined ||
    normalized.jobs !== undefined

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

    const docCheck = validatePolicyDocument(nextPolicy, profile)
    if (!docCheck.ok) {
      return { ok: false, code: "invalid", reason: docCheck.reason }
    }
    writeJsonAtomic(state.policy.policyPath, nextPolicy, { mode: 0o600 })
  }

  // 3. Persist station manifest patch
  const needsStationWrite = normalized.station !== undefined
  if (needsStationWrite) {
    const stationReg = state.policy.stationsById.get(normalized.station.id)
    const manifestCheck = inspectStationManifestForWrite(stationReg, profile)
    if (!manifestCheck.ok) {
      return { ok: false, code: "denied", reason: manifestCheck.reason }
    }
    const nextManifest = {
      ...manifestCheck.manifest,
      maxConcurrentWorktrees: normalized.station.patch.maxConcurrentWorktrees,
    }
    writeJsonAtomic(manifestCheck.manifestPath, nextManifest, { mode: 0o600 })
  }

  // 4. Reload state.policy after any policy.json or station manifest write so policyRev stays coherent
  if (needsPolicyWrite || needsStationWrite) {
    const reloaded = loadAndIntersectPolicy({
      options: ctx?.options ?? {},
      locationDirectory: ctx?.location?.directory,
      installedProfile,
      kitchenHome,
      homeDir,
    })
    if (!reloaded.ok) {
      return { ok: false, code: "invalid", reason: reloaded.reason }
    }
    mergePersistedSettingsIntoPolicy(reloaded, state.settings)
    state.policy = reloaded
  }

  // 5. Refresh host transforms if supported
  if (normalized.models !== undefined && typeof ctx?.agent?.reload === "function") {
    await ctx.agent.reload().catch(() => {})
  }
  if (normalized.compaction !== undefined && typeof ctx?.model?.reload === "function") {
    await ctx.model.reload().catch(() => {})
  }

  return {
    ok: true,
    policyRev: state.policy.policyRev,
    settings: getEffectiveSettings({ state, availableModels }),
  }
}
