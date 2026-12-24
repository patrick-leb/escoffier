import { clampInt, redactString, redactValue } from "./redact.js"

const VALID_LEVELS = new Set(["debug", "info", "warn", "error"])

function safeSlug(value, fallback = null, maxLen = 64) {
  if (typeof value !== "string") return fallback
  const cleaned = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_.:/-]+/g, "_")
    .replace(/^_+|_+$/g, "")
  if (!cleaned) return fallback
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned
}

/**
 * Bounded, in-memory structured ring-buffer diagnostic logger.
 * Zero disk I/O; never writes to or mutates pass.sqlite.
 */
export function createDiagLog({ maxEntries = 500, now = () => Date.now(), homeDir = null } = {}) {
  const capacity = clampInt(maxEntries, 500, 10, 5000)
  const buffer = new Array(capacity)
  let start = 0
  let count = 0
  let dropped = 0
  let seq = 0

  function snapshotEntries() {
    const out = new Array(count)
    for (let i = 0; i < count; i++) {
      out[i] = buffer[(start + i) % capacity]
    }
    return out
  }

  function record({ level = "info", component, event, code = null, message = null, meta = null } = {}) {
    const normalizedLevel = VALID_LEVELS.has(level) ? level : "info"
    const entry = {
      seq: ++seq,
      ts: now(),
      level: normalizedLevel,
      component: safeSlug(component, "host"),
      event: safeSlug(event, "event"),
      code: code !== null && code !== undefined ? safeSlug(String(code), null, 64) : null,
      message: message !== null && message !== undefined
        ? redactString(String(message), { maxLen: 300, homeDir, redactPaths: true })
        : null,
      meta: meta !== null && meta !== undefined
        ? redactValue(meta, {
            maxDepth: 3,
            maxArray: 20,
            maxKeys: 20,
            maxStringLen: 200,
            homeDir,
            redactPaths: true,
          })
        : null,
    }

    if (count < capacity) {
      buffer[(start + count) % capacity] = entry
      count++
    } else {
      buffer[start] = entry
      start = (start + 1) % capacity
      dropped++
    }

    return entry
  }

  function query({ level = null, component = null, sinceSeq = 0, sinceTs = null, search = null, limit = 50 } = {}) {
    const safeLimit = clampInt(limit, 50, 1, 100)
    const levelFilter = typeof level === "string" && VALID_LEVELS.has(level) ? level : null
    const componentFilter = typeof component === "string" && component.trim().length > 0
      ? safeSlug(component, null)
      : null
    const minSeq = clampInt(sinceSeq, 0, 0, Number.MAX_SAFE_INTEGER)
    const minTs = typeof sinceTs === "number" && Number.isFinite(sinceTs) ? sinceTs : null
    const needle = typeof search === "string" && search.trim().length > 0
      ? redactString(search, { maxLen: 200 }).toLowerCase()
      : null

    const matched = []
    for (let i = 0; i < count; i++) {
      const entry = buffer[(start + i) % capacity]
      if (minSeq > 0 && entry.seq <= minSeq) continue
      if (minTs !== null && entry.ts < minTs) continue
      if (levelFilter && entry.level !== levelFilter) continue
      if (componentFilter && entry.component !== componentFilter) continue
      if (needle) {
        const haystack = JSON.stringify({
          component: entry.component,
          event: entry.event,
          code: entry.code,
          message: entry.message,
          meta: entry.meta,
        }).toLowerCase()
        if (!haystack.includes(needle)) continue
      }
      matched.push(entry)
    }

    const truncated = matched.length > safeLimit
    const entries = truncated
      ? (minSeq > 0 ? matched.slice(0, safeLimit) : matched.slice(-safeLimit))
      : matched
    const nextSeq = entries.length > 0
      ? (minSeq > 0 ? entries[entries.length - 1].seq : seq)
      : Math.max(minSeq, seq)

    return {
      entries,
      totalBuffered: count,
      nextSeq,
      droppedCount: dropped,
      truncated,
    }
  }

  return {
    record,
    query,
    size: () => count,
    droppedCount: () => dropped,
    entries: snapshotEntries,
  }
}
