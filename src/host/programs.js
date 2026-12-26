import fs from "node:fs"
import path from "node:path"
import {
  MAX_BRIEF_LEN,
  PROGRAM_SPACE,
  clampString,
  digestObject,
  isPlainObject,
  isSafeId,
} from "./constants.js"
import { applyKnowledgeDiffs, sanitizeKnowledgeText } from "./knowledge.js"
import { isPathInside, safeRealpath } from "./policy.js"

export const MAX_PROGRAM_STAGES = 16
export const MAX_FANOUT_ITEMS = 32
export const MAX_GATE_DECISIONS = 25
export const MAX_MANIFEST_BYTES = 512 * 1024
export const MAX_MANIFEST_PATH_LEN = 260
export const MAX_PROGRAM_TITLE_LEN = 120

export const VALID_STAGE_KINDS = new Set(["order", "fanout", "human_gate", "backlog_handoff"])
export const VALID_STAGE_SOURCE_MODES = new Set(["direct", "build", "admin"])
export const TERMINAL_PROGRAM_STATUSES = new Set(["completed", "failed", "cancelled"])

const safeTime = (now) => {
  const v = typeof now === "function" ? now() : Date.now()
  return Number.isSafeInteger(v) ? v : Date.now()
}

const findRecord = (snap, space, key) => snap?.records?.find((r) => r.space === space && r.key === key) ?? null

function isSafeRepoRelativePath(relPath) {
  if (typeof relPath !== "string" || relPath.length === 0 || relPath.length > MAX_MANIFEST_PATH_LEN) return false
  if (relPath.includes("\0") || path.isAbsolute(relPath) || /^[A-Za-z]:/.test(relPath)) return false
  const posixPath = relPath.replace(/\\/g, "/")
  if (posixPath.startsWith("/")) return false
  const segments = posixPath.split("/")
  if (segments.some((seg) => seg === "..")) return false
  const normalized = path.posix.normalize(posixPath)
  if (normalized === "." || normalized === ".." || normalized.startsWith("../") || normalized.startsWith("/")) {
    return false
  }
  return true
}

const BLUEPRINTS = Object.freeze({
  "brownfield-migration": Object.freeze({
    id: "brownfield-migration",
    name: "Brownfield Migration",
    description: "6-stage migration: census, domain analysis, coverage verification, business decisions, decomposition, and fanout execution.",
    stages: (stationId, programId) => [
      {
        id: "census",
        kind: "order",
        station: stationId,
        sourceMode: "direct",
        brief: "Inventory codebase modules, entrypoints, dependencies, and runtime boundaries.",
      },
      {
        id: "domain-analysis",
        kind: "order",
        station: stationId,
        sourceMode: "direct",
        brief: "Map domain boundaries, data ownership, and legacy coupling points.",
      },
      {
        id: "coverage-verify",
        kind: "order",
        station: stationId,
        sourceMode: "direct",
        brief: "Assess existing test coverage and identify critical behavioral invariants.",
      },
      {
        id: "business-decisions",
        kind: "human_gate",
        station: stationId,
        manifestPath: `.escoffier/programs/${programId}/business-decisions.json`,
      },
      {
        id: "decompose",
        kind: "order",
        station: stationId,
        sourceMode: "direct",
        brief: `Decompose migration work into bounded fanout items at .escoffier/programs/${programId}/execute-fanout.json.`,
      },
      {
        id: "execute",
        kind: "fanout",
        station: stationId,
        sourceMode: "direct",
        manifestPath: `.escoffier/programs/${programId}/execute-fanout.json`,
      },
    ],
  }),
  "multi-repo-epic": Object.freeze({
    id: "multi-repo-epic",
    name: "Multi-Repo Epic",
    description: "4-stage cross-repository epic: design, human gate decisions, coordinated fanout implementation, and backlog handoff.",
    stages: (stationId, programId, stations) => [
      {
        id: "design",
        kind: "order",
        station: stationId,
        sourceMode: "direct",
        brief: `Draft cross-repo interface contract and decompose tasks into .escoffier/programs/${programId}/fanout.json.`,
      },
      {
        id: "decisions",
        kind: "human_gate",
        station: stationId,
        manifestPath: `.escoffier/programs/${programId}/decisions.json`,
      },
      {
        id: "implement",
        kind: "fanout",
        station: stationId,
        sourceMode: "direct",
        manifestPath: `.escoffier/programs/${programId}/fanout.json`,
      },
      {
        id: "handoff",
        kind: "backlog_handoff",
        stations: stations.length > 0 ? stations : [stationId],
      },
    ],
  }),
})

/** Lists metadata for built-in declarative program blueprints. */
export function listProgramBlueprints() {
  return Object.values(BLUEPRINTS).map((bp) => {
    const sample = bp.stages("station", "program", ["station"])
    return {
      id: bp.id,
      name: bp.name,
      description: bp.description,
      stageCount: sample.length,
      stageIds: sample.map((s) => s.id),
    }
  })
}

/** Expands a built-in blueprint into a concrete Program spec. */
export function expandProgramBlueprint(arg1, arg2 = {}) {
  const opts = isPlainObject(arg1) ? arg1 : { blueprintId: arg1, ...arg2 }
  const blueprintId = opts.blueprintId
  const bp = typeof blueprintId === "string" ? BLUEPRINTS[blueprintId] : null
  if (!bp) return { ok: false, reason: "unknown_blueprint" }

  const programId = opts.programId ?? opts.id
  if (!isSafeId(programId)) return { ok: false, reason: "invalid_program_id" }

  const stationId = opts.stationId ?? (Array.isArray(opts.stations) ? opts.stations[0] : null)
  if (!isSafeId(stationId)) return { ok: false, reason: "invalid_station_id" }

  const stations = Array.isArray(opts.stations) && opts.stations.every(isSafeId)
    ? [...new Set(opts.stations)]
    : [stationId]

  const title = clampString(opts.title ?? bp.name, MAX_PROGRAM_TITLE_LEN) || bp.name
  return {
    ok: true,
    spec: {
      id: programId,
      title,
      blueprintId: bp.id,
      stages: bp.stages(stationId, programId, stations),
    },
  }
}

function validateStage(stage, policy, programId, seenIds) {
  if (!isPlainObject(stage)) return { ok: false, reason: "invalid_stage_shape" }
  if (!isSafeId(stage.id)) return { ok: false, reason: "invalid_stage_id" }
  if (seenIds.has(stage.id)) return { ok: false, reason: "duplicate_stage_id", stageId: stage.id }
  seenIds.add(stage.id)

  if (!VALID_STAGE_KINDS.has(stage.kind)) {
    return { ok: false, reason: "invalid_stage_kind", stageId: stage.id }
  }

  const isHome = policy.profile === "home"

  if (stage.kind === "backlog_handoff") {
    if (!isHome) return { ok: false, reason: "home_profile_required", stageId: stage.id }
    if (!Array.isArray(stage.stations) || stage.stations.length === 0) {
      return { ok: false, reason: "invalid_handoff_stations", stageId: stage.id }
    }
    for (const st of stage.stations) {
      if (!isSafeId(st) || !policy.stationsById.has(st)) {
        return { ok: false, reason: "unregistered_station", stageId: stage.id, stationId: st }
      }
    }
    return { ok: true }
  }

  if (!isSafeId(stage.station) || !policy.stationsById.has(stage.station)) {
    return { ok: false, reason: "unregistered_station", stageId: stage.id, stationId: stage.station }
  }

  if (stage.kind === "human_gate") {
    if (!isSafeRepoRelativePath(stage.manifestPath)) {
      return { ok: false, reason: "invalid_manifest_path", stageId: stage.id }
    }
    return { ok: true }
  }

  // order or fanout
  const sourceMode = stage.sourceMode ?? "direct"
  if (!VALID_STAGE_SOURCE_MODES.has(sourceMode)) {
    return { ok: false, reason: "invalid_source_mode", stageId: stage.id }
  }
  if ((sourceMode === "build" || sourceMode === "admin") && !isHome) {
    return { ok: false, reason: "home_profile_required", stageId: stage.id }
  }
  if (!isSafeId(`prg-${programId}-${stage.id}`)) {
    return { ok: false, reason: "order_id_too_long", stageId: stage.id }
  }

  if (stage.kind === "order") {
    if (typeof stage.brief !== "string" || !stage.brief.trim() || stage.brief.length > MAX_BRIEF_LEN) {
      return { ok: false, reason: "invalid_stage_brief", stageId: stage.id }
    }
  } else if (!isSafeRepoRelativePath(stage.manifestPath)) {
    return { ok: false, reason: "invalid_manifest_path", stageId: stage.id }
  }

  return { ok: true }
}

/** Validates a declarative Program spec against policy and structural bounds. */
export function validateProgramSpec({ spec, policy }) {
  if (!isPlainObject(spec)) return { ok: false, reason: "invalid_spec" }
  if (!isPlainObject(policy) || !(policy.stationsById instanceof Map)) {
    return { ok: false, reason: "invalid_policy" }
  }
  if (!isSafeId(spec.id)) return { ok: false, reason: "invalid_program_id" }
  if (!Array.isArray(spec.stages) || spec.stages.length === 0 || spec.stages.length > MAX_PROGRAM_STAGES) {
    return { ok: false, reason: "invalid_stage_count" }
  }

  const seenIds = new Set()
  for (const stage of spec.stages) {
    const check = validateStage(stage, policy, spec.id, seenIds)
    if (!check.ok) return check
  }
  return { ok: true }
}

/** Produces a concise, control-character-free summary of a Program plan. */
export function summarizeProgramPlan(spec) {
  if (!isPlainObject(spec)) return ""
  const id = clampString(String(spec.id ?? "program"), 64)
  const title = clampString(String(spec.title ?? ""), MAX_PROGRAM_TITLE_LEN).replace(/\s+/g, " ")
  const stages = Array.isArray(spec.stages) ? spec.stages : []
  const stageList = stages
    .slice(0, MAX_PROGRAM_STAGES)
    .map((s, idx) => {
      const sid = clampString(String(s?.id ?? `stage-${idx + 1}`), 64)
      const kind = clampString(String(s?.kind ?? "unknown"), 32)
      return `${idx + 1}. ${sid} (${kind})`
    })
    .join("; ")
  const header = title ? `Program ${id} (${title})` : `Program ${id}`
  return clampString(`${header} — ${stages.length} stage(s): ${stageList}`, 1_000)
}

function validateFanoutManifest(parsed) {
  if (!isPlainObject(parsed) || !Array.isArray(parsed.items)) {
    return { ok: false, reason: "invalid_fanout_manifest" }
  }
  if (parsed.items.length < 1 || parsed.items.length > MAX_FANOUT_ITEMS) {
    return { ok: false, reason: "invalid_fanout_item_count" }
  }
  const seen = new Set()
  const items = []
  for (const raw of parsed.items) {
    if (!isPlainObject(raw) || !isSafeId(raw.id) || seen.has(raw.id)) {
      return { ok: false, reason: "invalid_fanout_item_id" }
    }
    if (!isSafeId(raw.station)) return { ok: false, reason: "invalid_fanout_station" }
    if (typeof raw.brief !== "string" || !raw.brief.trim() || raw.brief.length > MAX_BRIEF_LEN) {
      return { ok: false, reason: "invalid_fanout_brief" }
    }
    const after = raw.after === undefined ? [] : raw.after
    if (!Array.isArray(after) || after.some((a) => !isSafeId(a)) || new Set(after).size !== after.length) {
      return { ok: false, reason: "invalid_fanout_after" }
    }
    seen.add(raw.id)
    items.push({ id: raw.id, station: raw.station, brief: raw.brief.trim(), after: [...after] })
  }
  // Verify DAG references and acyclicity
  const remaining = new Map(items.map((it) => [it.id, it.after.length]))
  const children = new Map(items.map((it) => [it.id, []]))
  const ready = []
  for (const it of items) {
    for (const parent of it.after) {
      if (!children.has(parent)) return { ok: false, reason: "invalid_fanout_after_ref" }
      children.get(parent).push(it.id)
    }
    if (it.after.length === 0) ready.push(it.id)
  }
  let visited = 0
  while (ready.length > 0) {
    const cur = ready.pop()
    visited++
    for (const child of children.get(cur)) {
      const next = remaining.get(child) - 1
      remaining.set(child, next)
      if (next === 0) ready.push(child)
    }
  }
  if (visited !== items.length) return { ok: false, reason: "fanout_cycle_detected" }
  return { ok: true, manifest: { items } }
}

function validateDecisionsManifest(parsed) {
  if (!isPlainObject(parsed) || !Array.isArray(parsed.decisions)) {
    return { ok: false, reason: "invalid_decisions_manifest" }
  }
  if (parsed.decisions.length > MAX_GATE_DECISIONS) {
    return { ok: false, reason: "too_many_gate_decisions" }
  }
  const seen = new Set()
  const decisions = []
  for (const raw of parsed.decisions) {
    if (!isPlainObject(raw) || !isSafeId(raw.id) || seen.has(raw.id)) {
      return { ok: false, reason: "invalid_decision_id" }
    }
    const question = clampString(raw.question, 500)
    if (!question) return { ok: false, reason: "invalid_decision_question" }
    if (raw.station !== undefined && !isSafeId(raw.station)) {
      return { ok: false, reason: "invalid_decision_station" }
    }
    if (raw.options !== undefined && !Array.isArray(raw.options)) {
      return { ok: false, reason: "invalid_decision_options" }
    }
    seen.add(raw.id)
    decisions.push({
      id: raw.id,
      question,
      ...(Array.isArray(raw.options) ? { options: raw.options.slice(0, 10) } : {}),
      ...(raw.station ? { station: raw.station } : {}),
    })
  }
  return { ok: true, manifest: { decisions } }
}

/** Reads and validates a stage manifest confined within `stationRoot`. */
export function readConfinedStageManifest({ stationRoot, relPath, kind }) {
  if (typeof stationRoot !== "string" || !stationRoot) return { ok: false, reason: "invalid_station_root" }
  const realRoot = safeRealpath(stationRoot)
  if (!realRoot) return { ok: false, reason: "station_root_not_found" }
  if (!isSafeRepoRelativePath(relPath)) return { ok: false, reason: "unsafe_manifest_path" }

  const candidate = path.resolve(realRoot, relPath)
  if (!isPathInside(realRoot, candidate)) return { ok: false, reason: "manifest_outside_root" }

  const realCandidate = safeRealpath(candidate)
  if (!realCandidate) return { ok: false, reason: "manifest_not_found" }
  if (!isPathInside(realRoot, realCandidate)) return { ok: false, reason: "manifest_symlink_escape" }

  let stat
  try {
    stat = fs.statSync(realCandidate)
  } catch {
    return { ok: false, reason: "manifest_not_found" }
  }
  if (!stat.isFile()) return { ok: false, reason: "manifest_not_file" }
  if (stat.size > MAX_MANIFEST_BYTES) return { ok: false, reason: "manifest_too_large" }

  let raw
  try {
    raw = fs.readFileSync(realCandidate, "utf8")
  } catch {
    return { ok: false, reason: "manifest_read_failed" }
  }
  if (Buffer.byteLength(raw, "utf8") > MAX_MANIFEST_BYTES) return { ok: false, reason: "manifest_too_large" }

  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ok: false, reason: "invalid_manifest_json" }
  }

  if (kind === "fanout") return validateFanoutManifest(parsed)
  if (kind === "decisions" || kind === "human_gate") return validateDecisionsManifest(parsed)
  return { ok: false, reason: "unsupported_manifest_kind" }
}

function buildHumanDecisionData({ key, profile, programId, stageId, decisionId, stationId, question, options, ts, policyRev }) {
  return {
    kind: "human_decision",
    notifyOrigin: true,
    status: "pending",
    profile,
    proposal: {
      proposalId: key,
      profile,
      actor: "program",
      action: "human_decision",
      targets: stationId ? [stationId] : [],
      payload: {
        programId,
        stageId,
        decisionId,
        stationId: stationId ?? null,
      },
      policyRev: policyRev ?? null,
      createdAt: ts,
    },
    programId,
    stageId,
    decisionId,
    stationId: stationId ?? null,
    question,
    ...(Array.isArray(options) && options.length > 0 ? { options } : {}),
    createdAt: ts,
    consumedAt: null,
    settledAt: null,
    answer: null,
  }
}

async function ensureHumanDecision({ pass, snap, key, data, ts }) {
  const existing = findRecord(snap, "decision", key)
  if (existing) return { ok: true, record: existing, created: false }
  const res = await pass.apply({
    type: "put",
    id: `prg-dec:${digestObject({ key, ts })}`,
    now: ts,
    space: "decision",
    key,
    version: 0,
    data,
  })
  if (res.ok) return { ok: true, record: res.value, created: true }
  if (res.code === "stale" || res.code === "conflict") {
    const reread = findRecord(await pass.read(), "decision", key)
    if (reread) return { ok: true, record: reread, created: false }
  }
  return res
}

async function saveProgramState({ pass, programId, version, nextData, ts, order }) {
  const put = {
    type: "put",
    id: `prg-state:${programId}:v${version}:${digestObject({ status: nextData.status, idx: nextData.currentStageIndex, stageState: nextData.stageState })}`,
    now: ts,
    space: PROGRAM_SPACE,
    key: programId,
    version,
    data: nextData,
  }
  // A submitted order must never be visible without its stage provenance.
  const res = await pass.apply(order ? {
    type: "batch", id: put.id, now: ts,
    commands: [{ type: "submit", id: `submit:${order.id}`, now: ts, order }, put],
  } : put)
  if (res.ok) return { ok: true, record: order ? res.value[1] : res.value }
  return res
}

function formatDecisionKnowledgeText(dec) {
  const answerStr = typeof dec.answer === "string" ? dec.answer : JSON.stringify(dec.answer)
  const raw = `Program ${dec.programId} (${dec.stageId}/${dec.decisionId}): ${dec.question} -> ${answerStr}`
  const check = sanitizeKnowledgeText(raw)
  if (check.ok) return check.text
  return clampString(`Program ${dec.programId} decision ${dec.decisionId}: ${answerStr}`, 500)
}

async function advanceOrderLikeStage({ pass, snap, program, version, stage, nodes, ts, policy }) {
  const orderId = `prg-${program.id}-${stage.id}`
  const existingOrder = snap.orders.find((o) => o.id === orderId)

  if (!existingOrder) {
    const saved = await saveProgramState({
      pass, programId: program.id, version, ts, order: { id: orderId, nodes },
      nextData: {
        ...program,
        status: "running",
        stageState: {
          ...program.stageState,
          [stage.id]: { ...(program.stageState?.[stage.id] ?? {}), status: "running", orderId, startedAt: ts },
        },
        updatedAt: ts,
      },
    })
    if (saved.ok || saved.code === "stale") return { saved, continueLoop: false }
    const nextData = {
      ...program,
      status: "failed",
      error: `submit_${stage.id}_failed`,
      stageState: {
        ...program.stageState,
        [stage.id]: { ...(program.stageState?.[stage.id] ?? {}), status: "failed", orderId, error: saved.reason ?? saved.code },
      },
      updatedAt: ts,
    }
    return { saved: await saveProgramState({ pass, programId: program.id, version, nextData, ts }), continueLoop: false }
  }

  if (existingOrder.nodes.some((n) => n.state === "failed")) {
    const nextData = {
      ...program,
      status: "failed",
      error: `stage_${stage.id}_failed`,
      stageState: {
        ...program.stageState,
        [stage.id]: { ...(program.stageState?.[stage.id] ?? {}), status: "failed", orderId, completedAt: ts },
      },
      updatedAt: ts,
    }
    return { saved: await saveProgramState({ pass, programId: program.id, version, nextData, ts }), continueLoop: false }
  }

  if (!existingOrder.nodes.every((n) => n.state === "done")) {
    return { saved: null, continueLoop: false }
  }

  // Order is done. Check pauseAfter gate if configured.
  if (stage.pauseAfter) {
    const pauseKey = `prg:${program.id}:${stage.id}:pause`
    const pauseData = buildHumanDecisionData({
      key: pauseKey,
      profile: policy.profile,
      programId: program.id,
      stageId: stage.id,
      decisionId: "pause",
      stationId: stage.station,
      question: `Stage "${stage.id}" of program "${program.id}" completed. Approve advancing to next stage?`,
      options: ["Proceed", "Abort"],
      ts,
      policyRev: policy.policyRev,
    })
    const decRes = await ensureHumanDecision({ pass, snap, key: pauseKey, data: pauseData, ts })
    if (!decRes.ok) return { saved: null, continueLoop: false }

    const recData = decRes.record.data
    if (recData.status !== "consumed" || recData.answer === null || recData.answer === undefined) {
      if (program.status !== "waiting_human" || program.stageState?.[stage.id]?.status !== "waiting_human") {
        const nextData = {
          ...program,
          status: "waiting_human",
          stageState: {
            ...program.stageState,
            [stage.id]: {
              ...(program.stageState?.[stage.id] ?? {}),
              status: "waiting_human",
              orderId,
              approvalDecisionId: pauseKey,
            },
          },
          updatedAt: ts,
        }
        return { saved: await saveProgramState({ pass, programId: program.id, version, nextData, ts }), continueLoop: false }
      }
      return { saved: null, continueLoop: false }
    }
  }

  const nextIndex = program.currentStageIndex + 1
  const completed = nextIndex >= program.stages.length
  const nextData = {
    ...program,
    status: completed ? "completed" : "running",
    currentStageIndex: nextIndex,
    stageState: {
      ...program.stageState,
      [stage.id]: { ...(program.stageState?.[stage.id] ?? {}), status: "completed", orderId, completedAt: ts },
    },
    updatedAt: ts,
    ...(completed ? { completedAt: ts } : {}),
  }
  return { saved: await saveProgramState({ pass, programId: program.id, version, nextData, ts }), continueLoop: !completed }
}

async function advanceHumanGateStage({ pass, snap, program, version, stage, policy, ts, readManifest }) {
  const stState = program.stageState?.[stage.id]
  if (!Array.isArray(stState?.decisionIds)) {
    const stationReg = policy.stationsById.get(stage.station)
    if (!stationReg) {
      const nextData = { ...program, status: "failed", error: "unregistered_station", updatedAt: ts }
      return { saved: await saveProgramState({ pass, programId: program.id, version, nextData, ts }), continueLoop: false }
    }
    const mRes = await readManifest({ stationRoot: stationReg.root, relPath: stage.manifestPath, kind: "decisions" })
    if (!mRes.ok) {
      const nextData = { ...program, status: "failed", error: mRes.reason ?? "manifest_read_failed", updatedAt: ts }
      return { saved: await saveProgramState({ pass, programId: program.id, version, nextData, ts }), continueLoop: false }
    }
    const decisions = mRes.manifest.decisions
    if (decisions.length === 0) {
      const nextIndex = program.currentStageIndex + 1
      const completed = nextIndex >= program.stages.length
      const nextData = {
        ...program,
        status: completed ? "completed" : "running",
        currentStageIndex: nextIndex,
        stageState: {
          ...program.stageState,
          [stage.id]: { status: "completed", decisionIds: [], completedAt: ts },
        },
        updatedAt: ts,
        ...(completed ? { completedAt: ts } : {}),
      }
      return { saved: await saveProgramState({ pass, programId: program.id, version, nextData, ts }), continueLoop: !completed }
    }

    const decisionIds = []
    for (const d of decisions) {
      const key = `prg:${program.id}:${stage.id}:${d.id}`
      decisionIds.push(key)
      const data = buildHumanDecisionData({
        key,
        profile: policy.profile,
        programId: program.id,
        stageId: stage.id,
        decisionId: d.id,
        stationId: d.station ?? stage.station,
        question: d.question,
        options: d.options,
        ts,
        policyRev: policy.policyRev,
      })
      const decRes = await ensureHumanDecision({ pass, snap, key, data, ts })
      if (!decRes.ok) return { saved: null, continueLoop: false }
    }

    const nextData = {
      ...program,
      status: "waiting_human",
      stageState: {
        ...program.stageState,
        [stage.id]: { status: "waiting_human", decisionIds, startedAt: ts },
      },
      updatedAt: ts,
    }
    return { saved: await saveProgramState({ pass, programId: program.id, version, nextData, ts }), continueLoop: false }
  }

  // Already opened decisions: check if all are consumed with non-null answers
  const decisionRecords = stState.decisionIds.map((key) => findRecord(snap, "decision", key))
  if (
    decisionRecords.some(
      (rec) =>
        !rec ||
        rec.data?.status !== "consumed" ||
        rec.data?.answer === null ||
        rec.data?.answer === undefined,
    )
  ) {
    return { saved: null, continueLoop: false }
  }

  if (!stState.knowledgeRecorded) {
    const byStation = new Map()
    for (const rec of decisionRecords) {
      const targetStation = rec.data.stationId ?? stage.station
      if (!byStation.has(targetStation)) byStation.set(targetStation, [])
      byStation.get(targetStation).push({
        op: "add",
        kind: "decision",
        scope: "station",
        topic: "program-decision",
        userDecision: true,
        text: formatDecisionKnowledgeText(rec.data),
      })
    }
    for (const [stationId, diffs] of byStation.entries()) {
      const kRes = await applyKnowledgeDiffs({
        pass,
        stationId,
        diffs,
        now: () => ts,
        provenance: { source: `program:${program.id}`, at: ts },
        updatedBy: `program:${program.id}`,
        allowUserDecision: true,
      })
      if (!kRes.ok) return { saved: null, continueLoop: false }
    }
  }

  const nextIndex = program.currentStageIndex + 1
  const completed = nextIndex >= program.stages.length
  const nextData = {
    ...program,
    status: completed ? "completed" : "running",
    currentStageIndex: nextIndex,
    stageState: {
      ...program.stageState,
      [stage.id]: { ...stState, status: "completed", knowledgeRecorded: true, completedAt: ts },
    },
    updatedAt: ts,
    ...(completed ? { completedAt: ts } : {}),
  }
  return { saved: await saveProgramState({ pass, programId: program.id, version, nextData, ts }), continueLoop: !completed }
}

async function advanceSingleProgram({ pass, rec, policy, now, readManifest }) {
  let currentRec = rec
  const maxSteps = (currentRec.data?.stages?.length ?? 0) + 1

  for (let step = 0; step < maxSteps; step++) {
    const program = currentRec.data
    if (!program || TERMINAL_PROGRAM_STATUSES.has(program.status)) break
    const ts = safeTime(now)
    const snap = await pass.read()

    if (program.currentStageIndex >= program.stages.length) {
      const nextData = { ...program, status: "completed", completedAt: ts, updatedAt: ts }
      await saveProgramState({ pass, programId: program.id, version: currentRec.version, nextData, ts })
      break
    }

    const stage = program.stages[program.currentStageIndex]
    let outcome = { saved: null, continueLoop: false }

    if (stage.kind === "order") {
      const orderId = `prg-${program.id}-${stage.id}`
      const source = `${stage.sourceMode ?? "direct"}:${orderId}:${stage.id}`
      const node = {
        id: stage.id,
        station: stage.station,
        source,
        after: [],
        brief: stage.brief,
        ...(stage.sourceMode === "admin" && Array.isArray(stage.allow) ? { allow: stage.allow } : {}),
      }
      outcome = await advanceOrderLikeStage({ pass, snap, program, version: currentRec.version, stage, nodes: [node], ts, policy })
    } else if (stage.kind === "fanout") {
      const orderId = `prg-${program.id}-${stage.id}`
      const existingOrder = snap.orders.find((o) => o.id === orderId)
      if (!existingOrder) {
        const stationReg = policy.stationsById.get(stage.station)
        if (!stationReg) {
          const nextData = { ...program, status: "failed", error: "unregistered_station", updatedAt: ts }
          await saveProgramState({ pass, programId: program.id, version: currentRec.version, nextData, ts })
          break
        }
        const mRes = await readManifest({ stationRoot: stationReg.root, relPath: stage.manifestPath, kind: "fanout" })
        if (!mRes.ok) {
          const nextData = { ...program, status: "failed", error: mRes.reason ?? "manifest_read_failed", updatedAt: ts }
          await saveProgramState({ pass, programId: program.id, version: currentRec.version, nextData, ts })
          break
        }
        const invalidTarget = mRes.manifest.items.find((it) => !policy.stationsById.has(it.station))
        if (invalidTarget) {
          const nextData = { ...program, status: "failed", error: "unregistered_fanout_station", updatedAt: ts }
          await saveProgramState({ pass, programId: program.id, version: currentRec.version, nextData, ts })
          break
        }
        const sourceMode = stage.sourceMode ?? "direct"
        const nodes = mRes.manifest.items.map((it) => ({
          id: it.id,
          station: it.station,
          source: `${sourceMode}:${orderId}:${it.id}`,
          after: it.after ?? [],
          brief: it.brief,
        }))
        outcome = await advanceOrderLikeStage({ pass, snap, program, version: currentRec.version, stage, nodes, ts, policy })
      } else {
        outcome = await advanceOrderLikeStage({ pass, snap, program, version: currentRec.version, stage, nodes: [], ts, policy })
      }
    } else if (stage.kind === "human_gate") {
      outcome = await advanceHumanGateStage({ pass, snap, program, version: currentRec.version, stage, policy, ts, readManifest })
    } else if (stage.kind === "backlog_handoff") {
      const nextIndex = program.currentStageIndex + 1
      const completed = nextIndex >= program.stages.length
      const nextData = {
        ...program,
        status: completed ? "completed" : "running",
        currentStageIndex: nextIndex,
        stageState: {
          ...program.stageState,
          [stage.id]: {
            status: "completed",
            handedOffAt: ts,
            targetStations: [...stage.stations],
            completedAt: ts,
          },
        },
        updatedAt: ts,
        ...(completed ? { completedAt: ts } : {}),
      }
      const saved = await saveProgramState({ pass, programId: program.id, version: currentRec.version, nextData, ts })
      outcome = { saved, continueLoop: !completed }
    }

    if (!outcome.continueLoop || !outcome.saved?.ok) break
    currentRec = outcome.saved.record
  }
}

/** Advances all active Pass-backed Programs one or more stages until each blocks or finishes. */
export async function advancePrograms({ pass, policy, now, readManifest = readConfinedStageManifest }) {
  if (!pass || !isPlainObject(policy) || !(policy.stationsById instanceof Map)) {
    return { ok: false, reason: "invalid_arguments" }
  }
  const snap = await pass.read()
  const activeRecords = snap.records.filter(
    (r) =>
      r.space === PROGRAM_SPACE &&
      isPlainObject(r.data) &&
      !TERMINAL_PROGRAM_STATUSES.has(r.data.status) &&
      (r.data.profile == null || r.data.profile === policy.profile),
  )

  for (const rec of activeRecords) {
    await advanceSingleProgram({ pass, rec, policy, now, readManifest })
  }
  return { ok: true, checked: activeRecords.length }
}
