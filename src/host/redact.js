const TRUNCATION_MARKER = "...[truncated]"

const SENSITIVE_KEY_RE =
  /(?:^|[_-])(?:password|passwd|secret|token|apikey|api[_-]?key|authorization|cookie|private[_-]?key|signing[_-]?key|credential|signature|pem|passphrase)(?:$|[_-])|(?:password|passwd|secret|token|apikey|api[_-]?key|private[_-]?key|signing[_-]?key|cookie|credential|signature|passphrase)$/i

const PEM_BLOCK_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi
const AUTH_HEADER_RE =
  /(authorization\s*[:=]\s*)(?:bearer|basic|token)\s+[^\s,;]+/gi
const BEARER_RE = /\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi
const URL_USERINFO_RE = /([a-z][a-z0-9+.-]*:\/\/)([^@\s/?#]+)@/gi
const QUERY_SECRET_RE =
  /([?&](?:token|access_token|api_?key|key|sig|signature|secret|password|auth|credential)=)[^&\s#]+/gi
const TOKEN_PREFIX_RE =
  /\b(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|glpat-[A-Za-z0-9_-]{8,}|xox[baprs]-[A-Za-z0-9-]{8,}|sk-[A-Za-z0-9_-]{8,}|(?:AKIA|ASIA)[0-9A-Z]{12,})\b/g
const SECRET_ASSIGN_RE =
  /\b([A-Za-z0-9_-]*(?:password|passwd|secret|token|api[_-]?key|private[_-]?key|signing[_-]?key|passphrase|cookie|credential|signature))\b(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;&#]+)/gi
const STACK_PAREN_RE = /\bat (?:[^\s(]{1,120} )?\((?:file:\/\/)?[^\n)]{1,260}:\d+:\d+\)/g
const STACK_BARE_RE = /\bat (?:file:\/\/)?(?:\/|[A-Za-z]:\\)[^\s:]{1,260}:\d+:\d+/g

const MAX_PRECLAMP_LEN = 16_384

/**
 * Clamps a numeric input to an integer inside [min, max], returning fallback otherwise.
 */
export function clampInt(value, fallback, min, max) {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback
  const n = Math.trunc(value)
  if (n < min) return min
  if (n > max) return max
  return n
}

/**
 * Pure, zero-I/O string sanitizer that strips control characters, redacts common
 * credentials/tokens/URL userinfo/PEM blocks/stack paths, optionally masks homeDir,
 * and clamps length with a truncation marker.
 */
export function redactString(
  value,
  { maxLen = 500, homeDir = null, redactPaths = false, keepWhitespace = false } = {},
) {
  if (value === null || value === undefined) return ""
  let text = typeof value === "string" ? value : String(value)

  if (keepWhitespace) {
    text = text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
  } else {
    text = text.replace(/[\r\n\t]+/g, " ").replace(/[\u0000-\u001F\u007F]/g, "")
  }

  const safeMax = clampInt(maxLen, 500, 0, 100_000)
  if (safeMax === 0) return ""
  const preClampLimit = Math.min(100_000, Math.max(safeMax * 4, MAX_PRECLAMP_LEN))
  const preTruncated = text.length > preClampLimit
  if (preTruncated) {
    text = text.slice(0, preClampLimit)
  }

  text = text
    .replace(PEM_BLOCK_RE, "[REDACTED_PEM]")
    .replace(AUTH_HEADER_RE, "$1[REDACTED]")
    .replace(BEARER_RE, "$1 [REDACTED]")
    .replace(URL_USERINFO_RE, "$1[REDACTED]@")
    .replace(QUERY_SECRET_RE, "$1[REDACTED]")
    .replace(TOKEN_PREFIX_RE, "[REDACTED_TOKEN]")
    .replace(SECRET_ASSIGN_RE, "$1$2[REDACTED]")
    .replace(STACK_PAREN_RE, "at [redacted-frame]")
    .replace(STACK_BARE_RE, "at [redacted-frame]")

  if (redactPaths && typeof homeDir === "string" && homeDir.length >= 2) {
    const trimmedHome = homeDir.endsWith("/") ? homeDir.slice(0, -1) : homeDir
    if (trimmedHome.length >= 2) {
      text = text.split(trimmedHome).join("~")
    }
  }

  text = text.trim()
  if (preTruncated || text.length > safeMax) {
    if (safeMax <= TRUNCATION_MARKER.length) {
      return text.slice(0, safeMax)
    }
    return text.slice(0, safeMax - TRUNCATION_MARKER.length) + TRUNCATION_MARKER
  }
  return text
}

/**
 * Checks whether an object property name looks sensitive and its value should be redacted.
 */
export function isSensitiveKey(key) {
  if (typeof key !== "string" || key.length === 0) return false
  return SENSITIVE_KEY_RE.test(key)
}

/**
 * Recursively redacts values with cycle detection and strict depth, array, key, and string bounds.
 */
export function redactValue(
  value,
  {
    maxDepth = 4,
    maxArray = 50,
    maxKeys = 50,
    maxStringLen = 500,
    homeDir = null,
    redactPaths = false,
  } = {},
) {
  const seen = new WeakSet()

  function walk(node, depth) {
    if (node === null || node === undefined) return node ?? null
    const type = typeof node
    if (type === "string") {
      return redactString(node, { maxLen: maxStringLen, homeDir, redactPaths })
    }
    if (type === "number") {
      return Number.isFinite(node) ? node : null
    }
    if (type === "boolean") {
      return node
    }
    if (type === "bigint") {
      return redactString(node.toString(), { maxLen: maxStringLen, homeDir, redactPaths })
    }
    if (type === "function" || type === "symbol") {
      return "[omitted]"
    }

    if (node instanceof Error) {
      return {
        name: redactString(node.name || "Error", { maxLen: 64, homeDir, redactPaths }),
        code: node.code !== undefined && node.code !== null
          ? redactString(String(node.code), { maxLen: 64, homeDir, redactPaths })
          : null,
        message: redactString(node.message || "", { maxLen: maxStringLen, homeDir, redactPaths }),
      }
    }

    if (seen.has(node)) {
      return "[circular]"
    }
    if (depth >= maxDepth) {
      return "[max-depth]"
    }

    seen.add(node)
    try {
      if (Array.isArray(node)) {
        const limit = clampInt(maxArray, 50, 0, 500)
        const out = []
        const len = Math.min(node.length, limit)
        for (let i = 0; i < len; i++) {
          out.push(walk(node[i], depth + 1))
        }
        if (node.length > limit) {
          out.push(`[...${node.length - limit} more]`)
        }
        return out
      }

      const out = {}
      const keys = Object.keys(node)
      const limit = clampInt(maxKeys, 50, 0, 500)
      let written = 0
      for (const key of keys) {
        if (written >= limit) break
        const val = node[key]
        if (val === undefined) continue
        const safeKey = redactString(key, { maxLen: 64 })
        if (isSensitiveKey(key)) {
          out[safeKey] = "[REDACTED]"
        } else {
          out[safeKey] = walk(val, depth + 1)
        }
        written++
      }
      if (keys.length > limit) {
        out._truncatedKeys = keys.length - limit
      }
      return out
    } finally {
      seen.delete(node)
    }
  }

  return walk(value, 0)
}
