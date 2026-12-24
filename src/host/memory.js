import { isPlainObject, isSafeId } from "./constants.js"
import { clampInt, redactString } from "./redact.js"

export const VALID_MEMORY_STATES = new Set([
  "disabled",
  "enabled",
  "degraded",
  "unavailable",
  "unknown",
])

const UNREACHABLE_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "ECONNRESET",
  "EAI_AGAIN",
  "ENETUNREACH",
])

const DEFAULT_MEMORY_URL = "http://127.0.0.1:8765/mcp"
const MAX_SEARCH_ADAPTER_ITEMS = 500

/**
 * Maps the 5-state memory diagnostic status to the legacy 3-state string kept on
 * state.memoryHealth for backward compatibility with existing callers/tests.
 */
export function toLegacyMemoryHealth(status) {
  if (status === "disabled") return "disabled"
  if (status === "enabled") return "enabled"
  return "degraded"
}

/**
 * Validates an HTTP(S) memory URL and returns a credential-free origin+pathname display string.
 */
export function sanitizeMemoryEndpoint(rawUrl) {
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) return null
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null
    return `${parsed.origin}${parsed.pathname}`
  } catch {
    return null
  }
}

function getErrorCode(err) {
  if (!err || typeof err !== "object") return null
  if (typeof err.code === "string") return err.code
  if (err.cause && typeof err.cause === "object" && typeof err.cause.code === "string") {
    return err.cause.code
  }
  return null
}

async function raceTimeout(promise, timeoutMs) {
  const sentinel = Symbol("timeout")
  let timer = null
  try {
    const result = await Promise.race([
      Promise.resolve().then(() => promise),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(sentinel), timeoutMs)
        if (typeof timer.unref === "function") timer.unref()
      }),
    ])
    return result === sentinel ? { timedOut: true, value: undefined } : { timedOut: false, value: result }
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * Bounded, read-only probe for optional Kitchen Memory status.
 * Distinguishes disabled | enabled | degraded | unavailable | unknown.
 * Never halts dispatch on failure and never exposes credentials or query params.
 */
export async function probeMemoryStatus({
  policy,
  env = process.env,
  deps = {},
  now = () => Date.now(),
  timeoutMs,
  homeDir = null,
} = {}) {
  const checkedAt = now()

  if (!policy?.ok) {
    return {
      state: "unknown",
      legacyHealth: "disabled",
      configured: null,
      backend: "unknown",
      endpoint: null,
      timeoutMs: 0,
      latencyMs: 0,
      httpStatus: null,
      checkedAt,
      reason: "policy_unavailable",
    }
  }

  if (policy.memory !== true) {
    return {
      state: "disabled",
      legacyHealth: "disabled",
      configured: false,
      backend: "none",
      endpoint: null,
      timeoutMs: 0,
      latencyMs: 0,
      httpStatus: null,
      checkedAt,
      reason: "policy_memory_disabled",
    }
  }

  const effectiveTimeoutMs = clampInt(timeoutMs ?? deps.memoryTimeoutMs, 500, 50, 5000)
  const startMs = Date.now()

  if (typeof deps.probeMemory === "function") {
    try {
      const raced = await raceTimeout(
        Promise.resolve().then(() => deps.probeMemory()),
        effectiveTimeoutMs,
      )
      const latencyMs = Math.max(0, Date.now() - startMs)
      if (raced.timedOut) {
        return {
          state: "unavailable",
          legacyHealth: toLegacyMemoryHealth("unavailable"),
          configured: true,
          backend: "custom",
          endpoint: null,
          timeoutMs: effectiveTimeoutMs,
          latencyMs,
          httpStatus: null,
          checkedAt,
          reason: "probe_timeout",
        }
      }

      const value = raced.value
      if (isPlainObject(value)) {
        const nextState = VALID_MEMORY_STATES.has(value.state)
          ? value.state
          : value.ok === true
            ? "enabled"
            : value.ok === false
              ? "unavailable"
              : "unknown"
        const reason = typeof value.reason === "string" && value.reason.trim().length > 0
          ? redactString(value.reason, { maxLen: 120, homeDir, redactPaths: true })
          : nextState === "enabled"
            ? "ok"
            : "probe_reported_status"
        return {
          state: nextState,
          legacyHealth: toLegacyMemoryHealth(nextState),
          configured: true,
          backend: typeof value.backend === "string"
            ? redactString(value.backend, { maxLen: 64 })
            : "custom",
          endpoint: typeof value.endpoint === "string" ? sanitizeMemoryEndpoint(value.endpoint) : null,
          timeoutMs: effectiveTimeoutMs,
          latencyMs,
          httpStatus: Number.isInteger(value.httpStatus) ? value.httpStatus : null,
          checkedAt,
          reason,
        }
      }

      const nextState = value ? "enabled" : "unavailable"
      return {
        state: nextState,
        legacyHealth: toLegacyMemoryHealth(nextState),
        configured: true,
        backend: "custom",
        endpoint: null,
        timeoutMs: effectiveTimeoutMs,
        latencyMs,
        httpStatus: null,
        checkedAt,
        reason: value ? "ok" : "probe_returned_false",
      }
    } catch (err) {
      const latencyMs = Math.max(0, Date.now() - startMs)
      return {
        state: "degraded",
        legacyHealth: toLegacyMemoryHealth("degraded"),
        configured: true,
        backend: "custom",
        endpoint: null,
        timeoutMs: effectiveTimeoutMs,
        latencyMs,
        httpStatus: null,
        checkedAt,
        reason: "probe_error",
        error: redactString(err?.message ?? err, { maxLen: 160, homeDir, redactPaths: true }),
      }
    }
  }

  const rawUrl = deps.memoryUrl ?? env?.KITCHEN_MEMORY_URL ?? DEFAULT_MEMORY_URL
  const endpoint = sanitizeMemoryEndpoint(rawUrl)
  if (!endpoint) {
    return {
      state: "degraded",
      legacyHealth: toLegacyMemoryHealth("degraded"),
      configured: true,
      backend: "http",
      endpoint: null,
      timeoutMs: effectiveTimeoutMs,
      latencyMs: 0,
      httpStatus: null,
      checkedAt,
      reason: "invalid_memory_url",
    }
  }

  let parsedUrl
  try {
    parsedUrl = new URL(rawUrl)
  } catch {
    return {
      state: "degraded",
      legacyHealth: toLegacyMemoryHealth("degraded"),
      configured: true,
      backend: "http",
      endpoint,
      timeoutMs: effectiveTimeoutMs,
      latencyMs: 0,
      httpStatus: null,
      checkedAt,
      reason: "invalid_memory_url",
    }
  }
  if (parsedUrl.username || parsedUrl.password) {
    return {
      state: "degraded",
      legacyHealth: toLegacyMemoryHealth("degraded"),
      configured: true,
      backend: "http",
      endpoint,
      timeoutMs: effectiveTimeoutMs,
      latencyMs: 0,
      httpStatus: null,
      checkedAt,
      reason: "url_credentials_unsupported",
    }
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), effectiveTimeoutMs)
  if (typeof timer.unref === "function") timer.unref()
  try {
    const res = await fetch(rawUrl, { method: "GET", redirect: "manual", signal: controller.signal })
    await res.body?.cancel?.().catch(() => {})
    const latencyMs = Math.max(0, Date.now() - startMs)
    const httpStatus = Number.isInteger(res.status) ? res.status : null
    if (httpStatus !== null && httpStatus >= 300 && httpStatus < 400) {
      return {
        state: "degraded",
        legacyHealth: toLegacyMemoryHealth("degraded"),
        configured: true,
        backend: "http",
        endpoint,
        timeoutMs: effectiveTimeoutMs,
        latencyMs,
        httpStatus,
        checkedAt,
        reason: "http_redirect",
      }
    }
    if (httpStatus !== null && httpStatus >= 500) {
      return {
        state: "degraded",
        legacyHealth: toLegacyMemoryHealth("degraded"),
        configured: true,
        backend: "http",
        endpoint,
        timeoutMs: effectiveTimeoutMs,
        latencyMs,
        httpStatus,
        checkedAt,
        reason: "http_server_error",
      }
    }
    if (httpStatus === 401 || httpStatus === 403) {
      return {
        state: "degraded",
        legacyHealth: toLegacyMemoryHealth("degraded"),
        configured: true,
        backend: "http",
        endpoint,
        timeoutMs: effectiveTimeoutMs,
        latencyMs,
        httpStatus,
        checkedAt,
        reason: "auth_required",
      }
    }
    return {
      state: "enabled",
      legacyHealth: toLegacyMemoryHealth("enabled"),
      configured: true,
      backend: "http",
      endpoint,
      timeoutMs: effectiveTimeoutMs,
      latencyMs,
      httpStatus,
      checkedAt,
      reason: "ok",
    }
  } catch (err) {
    const latencyMs = Math.max(0, Date.now() - startMs)
    const code = getErrorCode(err)
    if (err?.name === "AbortError" || controller.signal.aborted) {
      return {
        state: "unavailable",
        legacyHealth: toLegacyMemoryHealth("unavailable"),
        configured: true,
        backend: "http",
        endpoint,
        timeoutMs: effectiveTimeoutMs,
        latencyMs,
        httpStatus: null,
        checkedAt,
        reason: "probe_timeout",
      }
    }
    if (code && UNREACHABLE_CODES.has(code)) {
      return {
        state: "unavailable",
        legacyHealth: toLegacyMemoryHealth("unavailable"),
        configured: true,
        backend: "http",
        endpoint,
        timeoutMs: effectiveTimeoutMs,
        latencyMs,
        httpStatus: null,
        checkedAt,
        reason: "endpoint_unreachable",
      }
    }
    return {
      state: "unknown",
      legacyHealth: toLegacyMemoryHealth("unknown"),
      configured: true,
      backend: "http",
      endpoint,
      timeoutMs: effectiveTimeoutMs,
      latencyMs,
      httpStatus: null,
      checkedAt,
      reason: "probe_failed",
    }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Bounded, read-only, policy-scoped Kitchen Memory search adapter.
 * Pins profile from host policy, validates optional stationId/product against policy,
 * never executes raw Cypher or mutations, filters out foreign-scope items, and redacts output.
 */
export async function searchMemoryReadOnly({
  policy,
  state,
  deps = {},
  query,
  product = null,
  stationId = null,
  limit = 10,
  timeoutMs,
  homeDir = null,
} = {}) {
  if (!policy?.ok) {
    return { ok: false, state: "unknown", code: "denied", reason: "policy_unavailable", results: [] }
  }
  if (policy.memory !== true) {
    return { ok: false, state: "disabled", code: "disabled", reason: "policy_memory_disabled", results: [] }
  }

  if (typeof query !== "string" || query.length > 200 || /[\u0000-\u001F\u007F]/.test(query)) {
    return { ok: false, state: state?.memoryStatus?.state ?? "unknown", code: "invalid", reason: "invalid_query", results: [] }
  }
  const cleanQuery = query.trim()
  if (cleanQuery.length === 0) {
    return { ok: false, state: state?.memoryStatus?.state ?? "unknown", code: "invalid", reason: "empty_query", results: [] }
  }

  const allowedProducts = new Set((policy.catalog ?? []).map((entry) => entry.product))
  let cleanStationId = null
  if (stationId !== null && stationId !== undefined) {
    if (!isSafeId(stationId) || !policy.stationsById?.has(stationId)) {
      return { ok: false, state: state?.memoryStatus?.state ?? "unknown", code: "denied", reason: "unregistered_station", results: [] }
    }
    cleanStationId = stationId
  }

  let cleanProduct = null
  if (product !== null && product !== undefined) {
    if (
      typeof product !== "string" ||
      product.trim().length === 0 ||
      product.length > 64 ||
      /[\u0000-\u001F\u007F]/.test(product) ||
      !allowedProducts.has(product.trim())
    ) {
      return {
        ok: false,
        state: state?.memoryStatus?.state ?? "unknown",
        code: "denied",
        reason: "product_not_in_policy_catalog",
        results: [],
      }
    }
    cleanProduct = product.trim()
  }

  if (typeof deps.searchMemory !== "function") {
    return {
      ok: false,
      state: state?.memoryStatus?.state ?? "unavailable",
      code: "unavailable",
      reason: "memory_search_adapter_unavailable",
      memoryStatus: state?.memoryStatus ?? null,
      results: [],
      nextAction:
        "Wire a read-only deps.searchMemory adapter in the trusted host wrapper; pass_memory_search never runs raw Cypher or mutating MCP tools.",
    }
  }

  const safeLimit = clampInt(limit, 10, 1, 20)
  const effectiveTimeoutMs = clampInt(timeoutMs ?? deps.memorySearchTimeoutMs, 1500, 50, 5000)
  const request = Object.freeze({
    profile: policy.profile,
    query: cleanQuery,
    product: cleanProduct,
    stationId: cleanStationId,
    limit: safeLimit,
    readOnly: true,
  })

  try {
    const raced = await raceTimeout(
      Promise.resolve().then(() => deps.searchMemory(request)),
      effectiveTimeoutMs,
    )
    if (raced.timedOut) {
      return {
        ok: false,
        state: "unavailable",
        code: "unavailable",
        reason: "memory_search_timeout",
        timeoutMs: effectiveTimeoutMs,
        results: [],
      }
    }

    const raw = raced.value
    const rawItems = Array.isArray(raw) ? raw : Array.isArray(raw?.results) ? raw.results : null
    if (!rawItems) {
      return {
        ok: false,
        state: "degraded",
        code: "error",
        reason: "invalid_memory_search_response",
        results: [],
      }
    }

    const scanLimit = Math.min(rawItems.length, MAX_SEARCH_ADAPTER_ITEMS)
    const scanTruncated = rawItems.length > MAX_SEARCH_ADAPTER_ITEMS
    let filteredOutCount = 0
    const kept = []
    for (let i = 0; i < scanLimit; i++) {
      const item = rawItems[i]
      if (!isPlainObject(item)) {
        filteredOutCount++
        continue
      }
      // Fail closed: require exact policy profile match (drop missing/null/foreign tags).
      if (item.profile !== policy.profile) {
        filteredOutCount++
        continue
      }
      if (cleanStationId !== null) {
        if (item.stationId !== cleanStationId) {
          filteredOutCount++
          continue
        }
      } else if (item.stationId !== undefined && item.stationId !== null) {
        if (!policy.stationsById?.has(item.stationId)) {
          filteredOutCount++
          continue
        }
      }
      if (cleanProduct !== null) {
        if (item.product !== cleanProduct) {
          filteredOutCount++
          continue
        }
      } else if (item.product !== undefined && item.product !== null) {
        if (!allowedProducts.has(item.product)) {
          filteredOutCount++
          continue
        }
      }
      kept.push({
        id: item.id !== undefined && item.id !== null ? redactString(String(item.id), { maxLen: 120 }) : null,
        title: item.title !== undefined && item.title !== null
          ? redactString(String(item.title), { maxLen: 160, homeDir, redactPaths: true })
          : null,
        summary: item.summary !== undefined && item.summary !== null
          ? redactString(String(item.summary), { maxLen: 300, homeDir, redactPaths: true })
          : null,
        snippet: item.snippet !== undefined && item.snippet !== null
          ? redactString(String(item.snippet), { maxLen: 400, homeDir, redactPaths: true })
          : null,
        source: item.source !== undefined && item.source !== null
          ? redactString(String(item.source), { maxLen: 160, homeDir, redactPaths: true })
          : null,
        profile: policy.profile,
        stationId: typeof item.stationId === "string" ? item.stationId : null,
        product: typeof item.product === "string" ? item.product : null,
        updatedAt: typeof item.updatedAt === "number" && Number.isFinite(item.updatedAt)
          ? item.updatedAt
          : typeof item.updatedAt === "string"
            ? redactString(item.updatedAt, { maxLen: 64 })
            : null,
        score: typeof item.score === "number" && Number.isFinite(item.score) ? item.score : null,
      })
    }

    const truncated = scanTruncated || kept.length > safeLimit
    const results = kept.length > safeLimit ? kept.slice(0, safeLimit) : kept
    return {
      ok: true,
      state: "enabled",
      profile: policy.profile,
      query: redactString(cleanQuery, { maxLen: 200 }),
      product: cleanProduct,
      stationId: cleanStationId,
      limit: safeLimit,
      count: results.length,
      totalMatched: kept.length,
      filteredOutCount,
      truncated,
      results,
    }
  } catch (err) {
    return {
      ok: false,
      state: "degraded",
      code: "error",
      reason: "memory_search_failed",
      error: redactString(err?.message ?? err, { maxLen: 160, homeDir, redactPaths: true }),
      results: [],
    }
  }
}
