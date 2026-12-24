import {
  DEFAULT_LEASE_TTL_MS,
  KNOWLEDGE_SPACE,
  RETRY_DELAYS_MS,
  clampString,
  digestObject,
  hasOnlyAllowedKeys,
  isPlainObject,
  isSafeId,
  sha256Hex,
} from "./constants.js"

export const KNOWLEDGE_TASK_KIND = "knowledge"
export const MAX_KNOWLEDGE_ENTRIES = 64
export const MAX_KNOWLEDGE_TEXT_LEN = 500
export const MAX_KNOWLEDGE_BYTES = 48 * 1024
export const MAX_CAS_RETRIES = 5
export const MAX_KNOWLEDGE_ATTEMPTS = 5
export const CONSOLIDATE_GRACE_MS = 5 * 60_000

export const VALID_ENTRY_KINDS = new Set(["fact", "decision", "convention", "pitfall", "preference"])
export const VALID_DIFF_OPS = new Set(["add", "replace", "remove"])
export const KNOWLEDGE_PROMPT_TAG = "escoffier-knowledge-consolidation"

const DIFF_BLOCK_RE = /<knowledge_diffs>\s*([\s\S]*?)\s*<\/knowledge_diffs>/i
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/
const REDACTED = "[REDACTED]"
const DEFAULT_SCOPE = "station"
const MAX_PROVENANCE_SOURCE_LEN = 64
const MAX_UPDATED_BY_LEN = 64
const MAX_TOPIC_LEN = 64
const MAX_PROMPT_ENTRY_PREVIEW_LEN = 120
const MAX_RAW_TEXT_LEN = 4_096
const MAX_DIFFS_PER_BATCH = 64

const TRANSCRIPT_ROLE_RE = /^\s*(?:user|assistant|human|system|tool|function)\s*:/gim
const TOOL_DUMP_RE = /<tool_result>|\[tool_call\]|"tool_call"\s*:|"tool_result"\s*:|"function_call"\s*:/i
const STACK_FRAME_RE = /^\s+at\s+\S+\s+\(.*:\d+:\d+\)\s*$/gm

// Ordered [pattern, replacement] pairs applied in one pass by scrubSecrets.
const SECRET_RULES = Object.freeze([
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, REDACTED],
  [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, `$1${REDACTED}`],
  [/\b(Basic\s+)[A-Za-z0-9+/]{16,}={0,2}\b/g, `$1${REDACTED}`],
  [/([a-z][a-z0-9+.-]*:\/\/[^/\s:@]*:)([^@\s/]+)(@)/gi, `$1${REDACTED}$3`],
  [/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, REDACTED],
  [/\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{12,}/g, REDACTED],
  [/\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/g, REDACTED],
  [/\bgh[pousr]_[A-Za-z0-9_]{16,}/g, REDACTED],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, REDACTED],
  [/\bglpat-[A-Za-z0-9_-]{16,}/g, REDACTED],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, REDACTED],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}/g, REDACTED],
  [/\bAIza[0-9A-Za-z_-]{30,}/g, REDACTED],
  [
    /((?:"|')?(?:[A-Z0-9_]*_)?(?:password|passwd|secret|token|api[_-]?key|apikey|aws_secret_access_key|client_secret|access_token|refresh_token|authorization)(?:"|')?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi,
    `$1${REDACTED}`,
  ],
])

const ACTION_ALLOWED_KEYS = Object.freeze({
  list: new Set(["action", "stationId", "scope", "query", "limit"]),
  correct: new Set(["action", "stationId", "entryId", "text", "userDecision", "kind", "scope", "topic"]),
  forget: new Set(["action", "stationId", "entryId"]),
})

const jsonReply = (payload) => ({ content: JSON.stringify(payload) })
const findRecord = (snap, space, key) => snap?.records?.find((r) => r.space === space && r.key === key) ?? null
const safeTime = (now) => {
  const value = typeof now === "function" ? now() : Date.now()
  return Number.isSafeInteger(value) ? value : Date.now()
}
const sessionSlug = (sessionID) => (typeof sessionID === "string" && sessionID ? sha256Hex(sessionID).slice(0, 12) : "anon")
const validSessionID = (value) => (typeof value === "string" && SAFE_SESSION_ID_RE.test(value) ? value : null)
const isCleanSafeId = (value) => isSafeId(value) && scrubSecrets(value) === value

/** Scrubs common credentials, API tokens, JWTs, PEM keys, and URI passwords from text. */
export function scrubSecrets(input) {
  if (typeof input !== "string") return ""
  let out = input
  for (const [pattern, replacement] of SECRET_RULES) {
    out = out.replace(pattern, replacement)
  }
  return out
}

function isTranscriptDump(text) {
  if (text.length > MAX_RAW_TEXT_LEN) return true
  const nonEmptyLines = text.split(/\r?\n/).filter((line) => line.trim().length > 0)
  if (nonEmptyLines.length > 4) return true
  const roleMatches = text.match(TRANSCRIPT_ROLE_RE)
  if (roleMatches && roleMatches.length >= 2) return true
  if (TOOL_DUMP_RE.test(text)) return true
  const stackMatches = text.match(STACK_FRAME_RE)
  if (stackMatches && stackMatches.length >= 2) return true
  return false
}

/** Validates, rejects raw transcripts, scrubs secrets, and clamps knowledge entry text. */
export function sanitizeKnowledgeText(rawText) {
  if (typeof rawText !== "string") return { ok: false, reason: "invalid_text" }
  const trimmed = rawText.trim()
  if (!trimmed) return { ok: false, reason: "empty_text" }
  if (isTranscriptDump(trimmed)) return { ok: false, reason: "transcript_rejected" }

  const scrubbed = scrubSecrets(trimmed)
  const collapsed = clampString(scrubbed.replace(/\s+/g, " "), MAX_KNOWLEDGE_TEXT_LEN)
  if (!collapsed) return { ok: false, reason: "empty_text" }
  if (!collapsed.replaceAll(REDACTED, "").replace(/[\s:;,.-]/g, "")) {
    return { ok: false, reason: "secret_only_rejected" }
  }
  return { ok: true, text: collapsed, scrubbed: scrubbed !== trimmed }
}

function normalizeScope(raw) {
  if (raw === undefined || raw === null || raw === "") return DEFAULT_SCOPE
  return isCleanSafeId(raw) ? raw : null
}

function normalizeKind(raw) {
  if (raw === undefined || raw === null || raw === "") return "fact"
  return VALID_ENTRY_KINDS.has(raw) ? raw : null
}

function normalizeTopic(raw) {
  if (raw === undefined || raw === null || raw === "") return null
  if (typeof raw !== "string") return null
  const clean = clampString(scrubSecrets(raw), MAX_TOPIC_LEN)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
  return clean || null
}

function sanitizeProvenance(raw, at) {
  const src = isPlainObject(raw) ? raw : {}
  const source = clampString(scrubSecrets(typeof src.source === "string" ? src.source : "compaction"), MAX_PROVENANCE_SOURCE_LEN) || "compaction"
  return {
    source,
    sessionID: validSessionID(src.sessionID),
    orderId: isCleanSafeId(src.orderId) ? src.orderId : null,
    at: Number.isSafeInteger(src.at) ? src.at : at,
  }
}

function emptyStationRecord(stationId, at) {
  return {
    stationId,
    entries: [],
    updatedAt: at,
    lastConsolidatedAt: null,
    compactions: 0,
  }
}

function normalizeTextKey(text) {
  return String(text ?? "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[.!?;:,]+$/g, "")
    .trim()
}

function dedupKey(entry) {
  return `${entry.scope}\u0000${normalizeTextKey(entry.text)}`
}

function preferEntry(existing, candidate) {
  if (Boolean(candidate.userDecision) !== Boolean(existing.userDecision)) {
    return candidate.userDecision ? { winner: candidate, loser: existing } : { winner: existing, loser: candidate }
  }
  return (candidate.updatedAt ?? 0) > (existing.updatedAt ?? 0)
    ? { winner: candidate, loser: existing }
    : { winner: existing, loser: candidate }
}

function deduplicateEntries(entries) {
  const byKey = new Map()
  for (const entry of entries) {
    if (!entry || typeof entry !== "object" || !isSafeId(entry.id)) continue
    const key = dedupKey(entry)
    const existing = byKey.get(key)
    if (!existing) {
      byKey.set(key, entry)
      continue
    }
    const { winner, loser } = preferEntry(existing, entry)
    byKey.set(key, {
      ...winner,
      userDecision: Boolean(winner.userDecision || loser.userDecision),
      updatedAt: Math.max(winner.updatedAt ?? 0, loser.updatedAt ?? 0),
    })
  }
  return [...byKey.values()]
}

// Keep highest-priority entries: userDecision first, then newest updatedAt.
function evictionScore(entry) {
  return (entry.userDecision ? 1 : 0) * 1e15 + (entry.updatedAt ?? 0)
}

function enforceStationRecordCaps(record) {
  const entries = deduplicateEntries(record.entries)
    .sort((a, b) => evictionScore(b) - evictionScore(a))
    .slice(0, MAX_KNOWLEDGE_ENTRIES)
  const next = { ...record, entries }
  while (entries.length > 0 && Buffer.byteLength(JSON.stringify(next), "utf8") > MAX_KNOWLEDGE_BYTES) {
    entries.pop()
  }
  return next
}

function generateEntryId(entries, seed, at) {
  const used = new Set(entries.map((e) => e.id))
  for (let nonce = 0; nonce < 16; nonce++) {
    const candidate = `k-${sha256Hex(`${seed}:${at}:${nonce}`).slice(0, 10)}`
    if (!used.has(candidate)) return candidate
  }
  return `k-${sha256Hex(`${seed}:${at}:${entries.length}`).slice(0, 12)}`
}

/** Extracts structured add/replace/remove diffs from a compaction summary string. */
export function parseKnowledgeDiffs(text) {
  if (typeof text !== "string" || !text) return []
  const match = text.match(DIFF_BLOCK_RE)
  if (!match) return []
  try {
    const parsed = JSON.parse(match[1])
    if (!Array.isArray(parsed)) return []
    return parsed.slice(0, MAX_DIFFS_PER_BATCH).filter((item) => isPlainObject(item) && VALID_DIFF_OPS.has(item.op))
  } catch {
    return []
  }
}

/** Scrubs and validates diffs before persisting them into a durable retry task payload, preserving absent replace fields. */
function scrubDiffsForQueue(diffs) {
  if (!Array.isArray(diffs)) return []
  const clean = []
  for (const raw of diffs.slice(0, MAX_DIFFS_PER_BATCH)) {
    if (!isPlainObject(raw) || !VALID_DIFF_OPS.has(raw.op)) continue
    if (raw.op === "remove") {
      if (isCleanSafeId(raw.id)) clean.push({ op: "remove", id: raw.id })
      continue
    }
    const textRes = sanitizeKnowledgeText(raw.text)
    if (!textRes.ok) continue
    const item = { op: raw.op, text: textRes.text }
    if (isCleanSafeId(raw.id)) item.id = raw.id
    if (raw.op === "add") {
      const scope = normalizeScope(raw.scope)
      const kind = normalizeKind(raw.kind)
      if (!scope || !kind) continue
      item.scope = scope
      item.kind = kind
    } else {
      // On replace, omit absent fields so applySingleDiff preserves existing kind/scope/topic.
      if (raw.scope !== undefined) {
        const scope = normalizeScope(raw.scope)
        if (!scope) continue
        item.scope = scope
      }
      if (raw.kind !== undefined) {
        const kind = normalizeKind(raw.kind)
        if (!kind) continue
        item.kind = kind
      }
    }
    if (raw.topic === null) {
      item.topic = null
    } else if (raw.topic !== undefined) {
      const topic = normalizeTopic(raw.topic)
      if (topic) item.topic = topic
    }
    if (isCleanSafeId(raw.supersedes)) item.supersedes = raw.supersedes
    clean.push(item)
  }
  return clean
}

/** Builds a concise pre-compaction instruction asking for minimal ID-based diffs. */
export function buildConsolidationPrompt({ stationId, entries = [] }) {
  const safeEntries = Array.isArray(entries) ? entries.slice(0, MAX_KNOWLEDGE_ENTRIES) : []
  const listing = safeEntries.length
    ? safeEntries
        .map((e) => {
          const tag = e.userDecision ? ",userDecision,locked" : ""
          const preview = clampString(scrubSecrets(e.text), MAX_PROMPT_ENTRY_PREVIEW_LEN)
          return `- ${e.id} [${e.kind}/${e.scope}${tag}]: ${preview}`
        })
        .join("\n")
    : "(none)"

  return [
    `[Escoffier Knowledge Consolidation for station "${stationId}"]`,
    "In addition to the compaction summary, emit durable repo knowledge updates as minimal JSON diffs inside <knowledge_diffs>[...]</knowledge_diffs>.",
    'Allowed ops: {"op":"add","kind":"fact|decision|convention|pitfall|preference","scope":"station","text":"..."}, {"op":"replace","id":"<existing-id>","text":"..."}, {"op":"remove","id":"<existing-id>"}.',
    "Rules: concise single-line facts only; NO secrets/tokens/keys; NO raw transcripts or tool logs; never modify entries marked userDecision,locked; prefer replace/remove over duplicates; emit [] if nothing changed.",
    "Existing entries:",
    listing,
  ].join("\n")
}

async function settleTask({ pass, task, state, due, result, now, suffix }) {
  const settleAt = Math.max(safeTime(now), task.due ?? 0)
  return pass.apply({
    type: "settle",
    id: `settle-knowledge:${task.id}:${task.fence}:${suffix}`,
    now: settleAt,
    taskId: task.id,
    fence: task.fence,
    state,
    due: state === "pending" ? Math.max(settleAt, due ?? settleAt) : null,
    result,
  })
}

/** Idempotently enqueues a durable kind="knowledge" task in Pass. */
export async function enqueueKnowledgeTask({
  pass,
  stationId,
  sessionID,
  phase = "consolidate",
  diffs = null,
  compactionId = null,
  due = null,
  now,
  snap = null,
}) {
  if (!pass || !isCleanSafeId(stationId)) return { ok: false, code: "invalid", reason: "invalid_station_id" }
  const at = safeTime(now)
  const safeSid = validSessionID(sessionID)
  const currentSnap = snap ?? (await pass.read())

  if (phase === "consolidate" && !compactionId) {
    const existing = currentSnap.tasks.find(
      (t) =>
        t.kind === KNOWLEDGE_TASK_KIND &&
        t.target === stationId &&
        (t.state === "pending" || t.state === "leased") &&
        t.payload?.phase === "consolidate" &&
        t.payload?.sessionID === safeSid,
    )
    if (existing) return { ok: true, task: existing, duplicate: true }
  }

  const scrubbedDiffs = diffs ? scrubDiffsForQueue(diffs) : null
  const compactionCount = findRecord(currentSnap, KNOWLEDGE_SPACE, stationId)?.data?.compactions ?? 0
  const cycleKey = compactionId
    ? sha256Hex(String(compactionId)).slice(0, 12)
    : phase === "sync-memory"
      ? sha256Hex(JSON.stringify({ stationId, safeSid, at, phase })).slice(0, 12)
      : phase === "apply-diffs"
        ? sha256Hex(JSON.stringify({ stationId, safeSid, scrubbedDiffs, at })).slice(0, 12)
        : sha256Hex(`${stationId}:${safeSid ?? "anon"}:consolidate:${compactionCount}`).slice(0, 12)

  const taskId = `knowledge:${stationId}:${sessionSlug(safeSid)}:${cycleKey}`
  const payload = {
    sessionID: safeSid,
    stationId,
    phase,
    createdAt: at,
    ...(scrubbedDiffs && scrubbedDiffs.length > 0 ? { diffs: scrubbedDiffs } : {}),
    ...(compactionId ? { compactionId: clampString(String(compactionId), 64) } : {}),
  }

  const targetDue = Number.isSafeInteger(due)
    ? due
    : phase === "consolidate"
      ? at + CONSOLIDATE_GRACE_MS
      : at

  const res = await pass.apply({
    type: "enqueue",
    id: `enqueue:${taskId}`,
    now: at,
    taskId,
    kind: KNOWLEDGE_TASK_KIND,
    target: stationId,
    payload,
    due: targetDue,
  })
  if (res.ok) return { ok: true, task: res.value, duplicate: false }
  if (res.code === "conflict") {
    const existing = currentSnap.tasks.find((t) => t.id === taskId) ?? { id: taskId, target: stationId, payload }
    return { ok: true, task: existing, duplicate: true }
  }
  return res
}

function applySingleDiff(entries, rawDiff, ctx) {
  if (!isPlainObject(rawDiff) || !VALID_DIFF_OPS.has(rawDiff.op)) {
    return { entries, applied: null, skipped: { op: rawDiff?.op ?? null, reason: "invalid_diff" } }
  }

  if (rawDiff.op === "remove") {
    if (!isCleanSafeId(rawDiff.id)) {
      return { entries, applied: null, skipped: { op: "remove", id: rawDiff.id ?? null, reason: "invalid_entry_id" } }
    }
    const idx = entries.findIndex((e) => e.id === rawDiff.id)
    if (idx < 0) {
      return { entries, applied: null, skipped: { op: "remove", id: rawDiff.id, reason: "entry_not_found" } }
    }
    if (!ctx.allowUserDecision && entries[idx].userDecision) {
      return { entries, applied: null, skipped: { op: "remove", id: rawDiff.id, reason: "user_decision_protected" } }
    }
    const next = entries.slice(0, idx).concat(entries.slice(idx + 1))
    return { entries: next, applied: { op: "remove", id: rawDiff.id }, skipped: null }
  }

  if (rawDiff.op === "replace") {
    if (!isCleanSafeId(rawDiff.id)) {
      return { entries, applied: null, skipped: { op: "replace", id: rawDiff.id ?? null, reason: "invalid_entry_id" } }
    }
    const idx = entries.findIndex((e) => e.id === rawDiff.id)
    if (idx < 0) {
      return { entries, applied: null, skipped: { op: "replace", id: rawDiff.id, reason: "entry_not_found" } }
    }
    const current = entries[idx]
    if (!ctx.allowUserDecision && current.userDecision) {
      return { entries, applied: null, skipped: { op: "replace", id: rawDiff.id, reason: "user_decision_protected" } }
    }
    const textRes = sanitizeKnowledgeText(rawDiff.text)
    if (!textRes.ok) {
      return { entries, applied: null, skipped: { op: "replace", id: rawDiff.id, reason: textRes.reason } }
    }
    const kind = rawDiff.kind === undefined ? current.kind : normalizeKind(rawDiff.kind)
    const scope = rawDiff.scope === undefined ? current.scope : normalizeScope(rawDiff.scope)
    if (!kind || !scope) {
      return { entries, applied: null, skipped: { op: "replace", id: rawDiff.id, reason: "invalid_kind_or_scope" } }
    }
    const topic = rawDiff.topic === undefined ? current.topic : normalizeTopic(rawDiff.topic)
    const supersedes = rawDiff.supersedes === undefined
      ? current.supersedes
      : isCleanSafeId(rawDiff.supersedes)
        ? rawDiff.supersedes
        : current.supersedes
    const updated = {
      ...current,
      kind,
      scope,
      text: textRes.text,
      userDecision: ctx.allowUserDecision && typeof rawDiff.userDecision === "boolean"
        ? rawDiff.userDecision
        : Boolean(current.userDecision),
      ...(topic ? { topic } : {}),
      ...(supersedes ? { supersedes } : {}),
      updatedAt: ctx.at,
      updatedBy: ctx.updatedBy,
    }
    if (rawDiff.topic === null) delete updated.topic
    const next = [...entries]
    next[idx] = updated
    return { entries: next, applied: { op: "replace", id: updated.id, scrubbed: textRes.scrubbed }, skipped: null }
  }

  // add
  const textRes = sanitizeKnowledgeText(rawDiff.text)
  if (!textRes.ok) {
    return { entries, applied: null, skipped: { op: "add", id: rawDiff.id ?? null, reason: textRes.reason } }
  }
  const kind = normalizeKind(rawDiff.kind)
  const scope = normalizeScope(rawDiff.scope)
  if (!kind || !scope) {
    return { entries, applied: null, skipped: { op: "add", id: rawDiff.id ?? null, reason: "invalid_kind_or_scope" } }
  }
  const usedIds = new Set(entries.map((e) => e.id))
  const id = isCleanSafeId(rawDiff.id) && !usedIds.has(rawDiff.id)
    ? rawDiff.id
    : generateEntryId(entries, `${ctx.stationId}:${textRes.text}`, ctx.at)
  const topic = normalizeTopic(rawDiff.topic)
  const supersedes = isCleanSafeId(rawDiff.supersedes) ? rawDiff.supersedes : null
  const entry = {
    id,
    kind,
    text: textRes.text,
    scope,
    provenance: ctx.provenance,
    userDecision: ctx.allowUserDecision ? Boolean(rawDiff.userDecision) : false,
    ...(topic ? { topic } : {}),
    ...(supersedes ? { supersedes } : {}),
    updatedAt: ctx.at,
    updatedBy: ctx.updatedBy,
  }
  return { entries: [...entries, entry], applied: { op: "add", id, scrubbed: textRes.scrubbed }, skipped: null }
}

/** Applies structured add/replace/remove diffs to a station's knowledge record using CAS retries. */
export async function applyKnowledgeDiffs({
  pass,
  stationId,
  diffs = [],
  now,
  provenance = null,
  updatedBy = "compaction",
  allowUserDecision = false,
  incrementCompactions = false,
  maxRetries = MAX_CAS_RETRIES,
}) {
  if (!pass || !isCleanSafeId(stationId)) {
    return { ok: false, code: "invalid", reason: "invalid_station_id" }
  }
  if (!Array.isArray(diffs)) {
    return { ok: false, code: "invalid", reason: "invalid_diffs" }
  }
  const safeUpdatedBy = clampString(scrubSecrets(String(updatedBy || "compaction")), MAX_UPDATED_BY_LEN) || "compaction"
  const attempts = Math.max(1, Math.min(maxRetries, 16))

  for (let attempt = 0; attempt < attempts; attempt++) {
    const at = safeTime(now)
    const snap = await pass.read()
    const existingRec = findRecord(snap, KNOWLEDGE_SPACE, stationId)
    const version = existingRec?.version ?? 0
    const base = isPlainObject(existingRec?.data)
      ? existingRec.data
      : emptyStationRecord(stationId, at)

    let entries = Array.isArray(base.entries) ? [...base.entries] : []
    const applied = []
    const skipped = []
    const prov = sanitizeProvenance(provenance, at)

    for (const diff of diffs.slice(0, MAX_DIFFS_PER_BATCH)) {
      const step = applySingleDiff(entries, diff, {
        stationId,
        at,
        provenance: prov,
        updatedBy: safeUpdatedBy,
        allowUserDecision: Boolean(allowUserDecision),
      })
      entries = step.entries
      if (step.applied) applied.push(step.applied)
      if (step.skipped) skipped.push(step.skipped)
    }

    if (applied.length === 0 && !incrementCompactions) {
      return { ok: true, unchanged: true, version, record: base, applied, skipped }
    }

    const nextRecord = enforceStationRecordCaps({
      stationId,
      entries,
      updatedAt: at,
      lastConsolidatedAt: incrementCompactions ? at : (base.lastConsolidatedAt ?? null),
      compactions: (Number.isSafeInteger(base.compactions) ? base.compactions : 0) + (incrementCompactions ? 1 : 0),
    })

    const saved = await pass.apply({
      type: "put",
      id: `knowledge:${stationId}:${version}:${digestObject({ nextRecord, attempt })}`,
      now: at,
      space: KNOWLEDGE_SPACE,
      key: stationId,
      version,
      data: nextRecord,
    })

    if (saved.ok) {
      return { ok: true, unchanged: false, version: saved.value.version, record: saved.value.data, applied, skipped }
    }
    if (saved.code !== "stale") {
      return { ok: false, code: saved.code, reason: "knowledge_put_failed", applied, skipped }
    }
  }

  return { ok: false, code: "stale", reason: "knowledge_cas_exhausted" }
}

async function settleConsolidateTasks({ pass, stationId, sessionID, state, result, now, workerId }) {
  const snap = await pass.read()
  const safeSid = validSessionID(sessionID)
  const matching = snap.tasks.filter(
    (t) =>
      t.kind === KNOWLEDGE_TASK_KIND &&
      t.target === stationId &&
      t.payload?.phase === "consolidate" &&
      (safeSid === null || t.payload?.sessionID === safeSid) &&
      t.state === "pending",
  )
  for (const task of matching) {
    const hasEarlierOther = snap.tasks.some(
      (other) =>
        other.id !== task.id &&
        other.kind === KNOWLEDGE_TASK_KIND &&
        other.target === stationId &&
        other.state === "pending" &&
        (other.due < task.due || (other.due === task.due && other.id < task.id)),
    )
    if (hasEarlierOther) continue

    const leaseNow = Math.max(safeTime(now), task.due)
    const leased = await pass.apply({
      type: "lease",
      id: `lease-consolidate:${task.id}:${task.attempt + 1}`,
      now: leaseNow,
      kind: KNOWLEDGE_TASK_KIND,
      target: stationId,
      worker: workerId,
      ttl: DEFAULT_LEASE_TTL_MS,
    })
    if (!leased.ok || !leased.value) continue
    if (leased.value.id !== task.id) {
      await settleTask({
        pass,
        task: leased.value,
        state: "pending",
        due: leased.value.due,
        result: leased.value.result ?? null,
        now: () => leaseNow,
        suffix: "requeue",
      })
      continue
    }
    await settleTask({
      pass,
      task: leased.value,
      state,
      due: null,
      result,
      now: () => leaseNow,
      suffix: state,
    })
  }
}

/** Handles OpenCode `session.compaction.ended` and `session.compaction.failed` events. */
export async function handleCompactionEvent({
  pass,
  ev,
  sessionID,
  stationId,
  now,
  memoryWriter = null,
  workerId = "compaction-event",
}) {
  if (!pass || !isCleanSafeId(stationId)) {
    return { ok: false, code: "invalid", reason: "invalid_station_id" }
  }
  const sid = sessionID ?? ev?.data?.sessionID ?? null
  const type = ev?.type

  if (type === "session.compaction.failed") {
    const reason = clampString(scrubSecrets(ev?.data?.error?.message ?? "compaction_failed"), 160) || "compaction_failed"
    await settleConsolidateTasks({
      pass,
      stationId,
      sessionID: sid,
      state: "failed",
      result: { reason },
      now,
      workerId,
    })
    return { ok: true, handled: "failed", stationId, reason }
  }

  if (type !== "session.compaction.ended") {
    return { ok: true, ignored: true, type: type ?? null }
  }

  const rawDiffs = Array.isArray(ev?.data?.diffs)
    ? ev.data.diffs
    : parseKnowledgeDiffs(ev?.data?.text ?? ev?.data?.summary ?? "")
  const at = safeTime(now)

  const appliedRes = await applyKnowledgeDiffs({
    pass,
    stationId,
    diffs: rawDiffs,
    now,
    provenance: { source: "compaction", sessionID: sid, orderId: null, at },
    updatedBy: "compaction",
    allowUserDecision: false,
    incrementCompactions: true,
  })
  if (!appliedRes.ok) {
    // Persist scrubbed diffs into a durable retry task so nothing is lost on transient failure.
    const retryTask = await enqueueKnowledgeTask({
      pass,
      stationId,
      sessionID: sid,
      phase: "apply-diffs",
      diffs: rawDiffs,
      due: safeTime(now) + RETRY_DELAYS_MS[0],
      now,
    })
    return { ...appliedRes, retryTaskId: retryTask.ok ? retryTask.task?.id ?? null : null }
  }

  await settleConsolidateTasks({
    pass,
    stationId,
    sessionID: sid,
    state: "done",
    result: { applied: appliedRes.applied.length, skipped: appliedRes.skipped.length },
    now,
    workerId,
  })

  let memorySynced = true
  let syncTaskId = null
  if (typeof memoryWriter === "function" && appliedRes.applied.length > 0) {
    try {
      const writeRes = await memoryWriter({
        stationId,
        sessionID: validSessionID(sid),
        record: appliedRes.record,
        at,
      })
      if (writeRes && writeRes.ok === false) memorySynced = false
    } catch {
      memorySynced = false
    }
    if (!memorySynced) {
      // Queue only phase metadata; retries read and sync the latest canonical station record.
      const enqueued = await enqueueKnowledgeTask({
        pass,
        stationId,
        sessionID: sid,
        phase: "sync-memory",
        due: safeTime(now) + RETRY_DELAYS_MS[0],
        now,
      })
      syncTaskId = enqueued.ok ? enqueued.task?.id ?? null : null
    }
  }

  return {
    ok: true,
    handled: "ended",
    stationId,
    applied: appliedRes.applied,
    skipped: appliedRes.skipped,
    memorySynced,
    syncTaskId,
  }
}

/** Retries due durable kind="knowledge" tasks without ever blocking compaction. */
export async function pumpKnowledgeTasks({
  pass,
  now,
  workerId = "knowledge-worker",
  memoryWriter = null,
  leaseTtlMs = DEFAULT_LEASE_TTL_MS,
  targets = null,
}) {
  if (!pass) return { processed: 0, completed: 0, retried: 0, failed: 0 }
  const at = safeTime(now)
  const snap = await pass.read()
  const targetSet = targets
    ? new Set(targets.filter(isCleanSafeId))
    : new Set(
        snap.tasks
          .filter((t) => t.kind === KNOWLEDGE_TASK_KIND && t.state === "pending" && Number.isFinite(t.due) && t.due <= at)
          .map((t) => t.target)
          .filter(isCleanSafeId),
      )

  let processed = 0
  let completed = 0
  let retried = 0
  let failed = 0

  for (const target of targetSet) {
    while (true) {
      const leasedRes = await pass.apply({
        type: "lease",
        id: `lease-knowledge:${target}:${workerId}:${safeTime(now)}:${processed}`,
        now: safeTime(now),
        kind: KNOWLEDGE_TASK_KIND,
        target,
        worker: workerId,
        ttl: leaseTtlMs,
      })
      if (!leasedRes.ok || !leasedRes.value) break
      const task = leasedRes.value
      processed++

      const payload = task.payload ?? {}
      const retryOrFail = async (reason) => {
        const safeReason = clampString(scrubSecrets(reason), 160) || "knowledge_task_failed"
        if (task.attempt >= MAX_KNOWLEDGE_ATTEMPTS) {
          const res = await settleTask({ pass, task, state: "failed", due: null, result: { reason: safeReason }, now, suffix: "fail" })
          if (res.ok) failed++
          return res
        }
        const delay = RETRY_DELAYS_MS[Math.min(Math.max(0, task.attempt - 1), RETRY_DELAYS_MS.length - 1)]
        const res = await settleTask({
          pass,
          task,
          state: "pending",
          due: safeTime(now) + delay,
          result: { reason: safeReason },
          now,
          suffix: "retry",
        })
        if (res.ok) retried++
        return res
      }

      if (payload.phase === "sync-memory") {
        if (typeof memoryWriter !== "function") {
          await retryOrFail("memory_writer_unavailable")
          continue
        }
        let syncErr = null
        try {
          const writeRes = await memoryWriter({
            stationId: target,
            sessionID: validSessionID(payload.sessionID),
            record: findRecord(await pass.read(), KNOWLEDGE_SPACE, target)?.data ?? null,
            at: safeTime(now),
          })
          if (writeRes && writeRes.ok === false) {
            syncErr = writeRes.reason ?? "memory_sync_failed"
          }
        } catch (err) {
          syncErr = err?.message ?? "memory_sync_error"
        }
        if (syncErr) {
          await retryOrFail(syncErr)
          continue
        }
        const doneRes = await settleTask({
          pass,
          task,
          state: "done",
          due: null,
          result: { synced: true, at: safeTime(now) },
          now,
          suffix: "done",
        })
        if (doneRes.ok) completed++
        continue
      }

      // Stale/recovered consolidate or apply-diffs task: apply carried diffs if present, else close cleanly.
      const diffs = Array.isArray(payload.diffs) ? payload.diffs : []
      if (diffs.length > 0) {
        const appliedRes = await applyKnowledgeDiffs({
          pass,
          stationId: target,
          diffs,
          now,
          provenance: { source: "compaction-retry", sessionID: payload.sessionID ?? null, orderId: null, at: safeTime(now) },
          updatedBy: "knowledge-worker",
          allowUserDecision: false,
        })
        if (!appliedRes.ok) {
          await retryOrFail(appliedRes.reason ?? "apply_diffs_failed")
          continue
        }
      }
      const doneRes = await settleTask({
        pass,
        task,
        state: "done",
        due: null,
        result: { consolidated: true, reason: diffs.length > 0 ? "applied" : "no_diffs" },
        now,
        suffix: "done",
      })
      if (doneRes.ok) completed++
    }
  }

  return { processed, completed, retried, failed }
}

function isConflictingPair(a, b) {
  return Boolean(a.topic && b.topic && a.topic === b.topic && normalizeTextKey(a.text) !== normalizeTextKey(b.text))
}

function queryScore(item, terms) {
  if (terms.length === 0) return 0
  const haystack = `${item.text} ${item.topic ?? ""} ${item.kind ?? ""} ${item.scope ?? ""}`.toLowerCase()
  let score = 0
  for (const term of terms) {
    if (haystack.includes(term)) score++
  }
  return score
}

/**
 * Retrieves station-isolated knowledge with contradiction flagging and priority ranking:
 * verified repo state > userDecision: true > unverified entries > contradicted/superseded.
 * When `scope` is omitted/null, returns all scopes within `stationId`.
 */
export function retrieveKnowledge({
  snap,
  stationId,
  scope = null,
  query = "",
  verifiedFacts = [],
  limit = 20,
}) {
  if (!isCleanSafeId(stationId)) {
    return { ok: false, code: "invalid", reason: "invalid_station_id", items: [], contradictions: [] }
  }
  const hasExplicitScope = scope !== undefined && scope !== null && scope !== ""
  const effectiveScope = hasExplicitScope ? normalizeScope(scope) : null
  if (hasExplicitScope && !effectiveScope) {
    return { ok: false, code: "invalid", reason: "invalid_scope", items: [], contradictions: [] }
  }
  const maxItems = Number.isInteger(limit) ? Math.max(1, Math.min(limit, MAX_KNOWLEDGE_ENTRIES)) : 20

  // Strict station isolation: read only this station's record.
  const rec = findRecord(snap, KNOWLEDGE_SPACE, stationId)
  const storedEntries = Array.isArray(rec?.data?.entries)
    ? rec.data.entries.filter((e) => e && (!hasExplicitScope || e.scope === DEFAULT_SCOPE || e.scope === effectiveScope))
    : []

  const verifiedItems = (Array.isArray(verifiedFacts) ? verifiedFacts : [])
    .filter((f) => isPlainObject(f) && typeof f.text === "string" && f.text.trim())
    .filter((f) => !hasExplicitScope || !f.scope || f.scope === DEFAULT_SCOPE || f.scope === effectiveScope)
    .map((f, idx) => ({
      id: isCleanSafeId(f.id) ? f.id : `verified-${idx + 1}`,
      kind: "fact",
      scope: normalizeScope(f.scope) ?? DEFAULT_SCOPE,
      topic: normalizeTopic(f.topic),
      text: clampString(scrubSecrets(f.text), MAX_KNOWLEDGE_TEXT_LEN),
      verified: true,
      userDecision: false,
      provenance: { source: "verified-repo", sessionID: null, orderId: null, at: 0 },
      updatedAt: Number.MAX_SAFE_INTEGER,
      updatedBy: "repo",
      contradictions: [],
      supersededBy: null,
    }))

  const entryItems = storedEntries.map((e) => ({
    ...e,
    verified: false,
    userDecision: Boolean(e.userDecision),
    contradictions: [],
    supersededBy: null,
  }))

  const contradictions = []
  const byId = new Map(entryItems.map((e) => [e.id, e]))

  for (const item of entryItems) {
    if (item.supersedes && byId.has(item.supersedes)) {
      const target = byId.get(item.supersedes)
      target.supersededBy = item.id
      target.contradictions.push({ withId: item.id, source: "entry", reason: "superseded" })
      contradictions.push({ a: target.id, b: item.id, kind: "superseded" })
    }
  }

  for (const verified of verifiedItems) {
    for (const entry of entryItems) {
      if (isConflictingPair(verified, entry)) {
        entry.contradictions.push({ withId: verified.id, source: "verified", reason: "conflicts_with_verified_repo_state" })
        verified.contradictions.push({ withId: entry.id, source: "entry", reason: "stale_note_conflicts" })
        contradictions.push({ a: verified.id, b: entry.id, kind: "verified_conflict" })
      }
    }
  }

  for (let i = 0; i < entryItems.length; i++) {
    for (let j = i + 1; j < entryItems.length; j++) {
      const a = entryItems[i]
      const b = entryItems[j]
      if (a.supersededBy === b.id || b.supersededBy === a.id) continue
      if (isConflictingPair(a, b)) {
        a.contradictions.push({ withId: b.id, source: "entry", reason: "conflicts_with_entry" })
        b.contradictions.push({ withId: a.id, source: "entry", reason: "conflicts_with_entry" })
        contradictions.push({ a: a.id, b: b.id, kind: "entry_conflict" })
      }
    }
  }

  const terms = String(query ?? "")
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length >= 2)

  const rankTier = (item) => {
    if (item.verified) return 3
    const conflictedByVerified = item.contradictions.some((c) => c.source === "verified")
    if (item.supersededBy || conflictedByVerified) return 0
    if (item.userDecision) return 2
    return 1
  }

  const all = [...verifiedItems, ...entryItems]
    .map((item) => ({ item, score: queryScore(item, terms), tier: rankTier(item) }))
    .sort((a, b) => {
      if (b.tier !== a.tier) return b.tier - a.tier
      if (b.score !== a.score) return b.score - a.score
      return (b.item.updatedAt ?? 0) - (a.item.updatedAt ?? 0)
    })
    .slice(0, maxItems)
    .map(({ item }) => item)

  return {
    ok: true,
    stationId,
    scope: effectiveScope,
    items: all,
    contradictions,
  }
}

/** Creates the `pass_knowledge` maintenance tool (`list`, `correct`, `forget`). */
export function createKnowledgeTool({ pass, state, now, assertHeadCaller }) {
  return {
    name: "pass_knowledge",
    description:
      "Inspect, correct, or forget station-scoped Escoffier knowledge entries. Secrets are scrubbed automatically and corrections preserve provenance.",
    input: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "correct", "forget"] },
        stationId: { type: "string" },
        scope: { type: "string" },
        query: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: MAX_KNOWLEDGE_ENTRIES },
        entryId: { type: "string" },
        text: { type: "string", maxLength: MAX_RAW_TEXT_LEN },
        userDecision: { type: "boolean" },
        kind: { type: "string", enum: [...VALID_ENTRY_KINDS] },
        topic: { type: ["string", "null"] },
      },
      required: ["action", "stationId"],
      additionalProperties: false,
    },
    options: { permission: "pass_knowledge", codemode: false },
    execute: async (input, context) => {
      const auth = typeof assertHeadCaller === "function"
        ? assertHeadCaller(context, state)
        : { ok: false, code: "denied", reason: "auth_unavailable" }
      if (!auth?.ok) return jsonReply(auth)

      if (!pass) return jsonReply({ ok: false, code: "denied", reason: "pass_unavailable" })
      if (!isPlainObject(input)) {
        return jsonReply({ ok: false, code: "invalid", reason: "invalid_input" })
      }

      const { action, stationId } = input
      const allowedForAction = ACTION_ALLOWED_KEYS[action]
      if (!allowedForAction) {
        return jsonReply({ ok: false, code: "invalid", reason: "invalid_action" })
      }
      if (!hasOnlyAllowedKeys(input, allowedForAction)) {
        return jsonReply({ ok: false, code: "invalid", reason: "unexpected_fields_for_action" })
      }
      if (!isCleanSafeId(stationId)) {
        return jsonReply({ ok: false, code: "invalid", reason: "invalid_station_id" })
      }

      if (action === "list") {
        const snap = await pass.read()
        return jsonReply(
          retrieveKnowledge({
            snap,
            stationId,
            scope: input.scope,
            query: input.query,
            limit: input.limit,
          }),
        )
      }

      if (!isCleanSafeId(input.entryId)) {
        return jsonReply({ ok: false, code: "invalid", reason: "invalid_entry_id" })
      }

      if (action === "forget") {
        const res = await applyKnowledgeDiffs({
          pass,
          stationId,
          diffs: [{ op: "remove", id: input.entryId }],
          now,
          updatedBy: context?.agent ?? "head-chef",
          allowUserDecision: true,
        })
        if (!res.ok) return jsonReply(res)
        if (res.applied.length === 0) {
          return jsonReply({ ok: false, code: "missing", reason: "entry_not_found", entryId: input.entryId })
        }
        return jsonReply({ ok: true, action: "forget", stationId, entryId: input.entryId, version: res.version })
      }

      // action === "correct"
      if (typeof input.text !== "string" || !input.text.trim()) {
        return jsonReply({ ok: false, code: "invalid", reason: "invalid_text" })
      }
      const res = await applyKnowledgeDiffs({
        pass,
        stationId,
        diffs: [
          {
            op: "replace",
            id: input.entryId,
            text: input.text,
            ...(input.userDecision !== undefined ? { userDecision: input.userDecision } : {}),
            ...(input.kind !== undefined ? { kind: input.kind } : {}),
            ...(input.scope !== undefined ? { scope: input.scope } : {}),
            ...(input.topic !== undefined ? { topic: input.topic } : {}),
          },
        ],
        now,
        updatedBy: context?.agent ?? "head-chef",
        allowUserDecision: true,
      })
      if (!res.ok) return jsonReply(res)
      if (res.applied.length === 0) {
        const skippedReason = res.skipped[0]?.reason ?? "entry_not_found"
        const code = skippedReason === "entry_not_found" ? "missing" : "invalid"
        return jsonReply({ ok: false, code, reason: skippedReason, entryId: input.entryId })
      }
      const updated = res.record.entries.find((e) => e.id === input.entryId) ?? null
      return jsonReply({ ok: true, action: "correct", stationId, entry: updated, version: res.version })
    },
  }
}
