// Read-only, bounded, cached PR status reconciliation for The Rail.
// Strict allowlist: ONLY `gh api --method GET repos/<owner>/<repo>/pulls/<number>`.

const REPO_SEGMENT_RE = /^[A-Za-z0-9._-]+$/

function isValidRepo(repo) {
  if (typeof repo !== "string") return false
  const parts = repo.split("/")
  return (
    parts.length === 2 &&
    parts[0] !== "." &&
    parts[0] !== ".." &&
    parts[1] !== "." &&
    parts[1] !== ".." &&
    REPO_SEGMENT_RE.test(parts[0]) &&
    REPO_SEGMENT_RE.test(parts[1])
  )
}

const UNKNOWN_STATUS = Object.freeze({
  state: "unknown",
  checkedAt: null,
  source: "unavailable",
  stale: false,
})

function normalizePrState(raw) {
  if (!raw || typeof raw !== "object") return "unknown"
  if (raw.merged === true || (typeof raw.merged_at === "string" && raw.merged_at.length > 0)) return "merged"
  if (raw.state === "closed") return "closed"
  if (raw.state === "open") return "open"
  return "unknown"
}

export function createRailPrReader({
  run,
  now = () => Date.now(),
  openTtlMs = 60_000,
  terminalTtlMs = 600_000,
  errorTtlMs = 60_000,
  timeoutMs = 2_500,
  maxConcurrent = 3,
  maxPerRefresh = 12,
  maxCacheEntries = 200,
} = {}) {
  const cache = new Map()
  const inFlight = new Map()
  let active = 0
  const queue = []

  function touchCache(key, entry) {
    cache.delete(key)
    cache.set(key, entry)
    while (cache.size > maxCacheEntries) {
      const oldest = cache.keys().next().value
      if (oldest === undefined) break
      cache.delete(oldest)
    }
  }

  function runWithLimit(fn) {
    return new Promise((resolve, reject) => {
      const exec = () => {
        active += 1
        Promise.resolve()
          .then(fn)
          .then(resolve, reject)
          .finally(() => {
            active -= 1
            const next = queue.shift()
            if (next) next()
          })
      }
      if (active < maxConcurrent) exec()
      else queue.push(exec)
    })
  }

  async function fetchOne(key, repo, number) {
    let timer
    try {
      const stdout = await Promise.race([
        run("gh", ["api", "--method", "GET", `repos/${repo}/pulls/${number}`]),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("timeout")), timeoutMs)
          if (typeof timer.unref === "function") timer.unref()
        }),
      ])
      const parsed = JSON.parse(String(stdout ?? ""))
      const state = normalizePrState(parsed)
      const ts = now()
      if (state === "unknown") {
        const cached = cache.get(key)
        if (cached && cached.state !== "unknown") {
          touchCache(key, { ...cached, errorAt: ts })
          return { state: cached.state, checkedAt: cached.checkedAt, source: "cache", stale: true }
        }
        touchCache(key, { state: "unknown", checkedAt: null, errorAt: ts })
        return { ...UNKNOWN_STATUS }
      }
      touchCache(key, { state, checkedAt: ts, errorAt: null })
      return { state, checkedAt: ts, source: "forge", stale: false }
    } catch {
      const ts = now()
      const cached = cache.get(key)
      if (cached && cached.state !== "unknown") {
        touchCache(key, { ...cached, errorAt: ts })
        return { state: cached.state, checkedAt: cached.checkedAt, source: "cache", stale: true }
      }
      touchCache(key, { state: "unknown", checkedAt: null, errorAt: ts })
      return { ...UNKNOWN_STATUS }
    } finally {
      clearTimeout(timer)
    }
  }

  function isFresh(entry, ts) {
    if (!entry) return false
    if (entry.state === "unknown") {
      return entry.errorAt !== null && ts - entry.errorAt < errorTtlMs
    }
    if (entry.errorAt !== null && ts - entry.errorAt < errorTtlMs) {
      return false
    }
    const ttl = entry.state === "merged" || entry.state === "closed" ? terminalTtlMs : openTtlMs
    return entry.checkedAt !== null && ts - entry.checkedAt < ttl
  }

  async function read(ref) {
    if (!ref || typeof ref !== "object") return { ...UNKNOWN_STATUS }
    const { forge, repo, number } = ref
    if (
      typeof run !== "function" ||
      forge !== "github" ||
      !isValidRepo(repo) ||
      !Number.isSafeInteger(number) ||
      number < 1
    ) {
      return { ...UNKNOWN_STATUS }
    }

    const key = `github:${repo}#${number}`
    const ts = now()
    const cached = cache.get(key)

    if (cached && cached.state !== "unknown" && isFresh(cached, ts)) {
      touchCache(key, cached)
      return { state: cached.state, checkedAt: cached.checkedAt, source: "cache", stale: false }
    }
    if (cached && cached.errorAt !== null && ts - cached.errorAt < errorTtlMs) {
      touchCache(key, cached)
      return cached.state !== "unknown"
        ? { state: cached.state, checkedAt: cached.checkedAt, source: "cache", stale: true }
        : { ...UNKNOWN_STATUS }
    }

    if (inFlight.has(key)) return inFlight.get(key)

    const promise = runWithLimit(() => fetchOne(key, repo, number)).finally(() => {
      inFlight.delete(key)
    })
    inFlight.set(key, promise)
    return promise
  }

  /**
   * Reconciles a batch of unique PR references while honoring `maxPerRefresh`.
   * Unfetched PRs beyond the cap fall back to cached value (marked stale if expired) or unknown.
   */
  async function readBatch(refs) {
    const out = new Map()
    if (!Array.isArray(refs) || refs.length === 0) return out
    const ts = now()
    let refreshes = 0
    const pending = []

    for (const ref of refs) {
      if (
        !ref ||
        ref.forge !== "github" ||
        !isValidRepo(ref.repo) ||
        !Number.isSafeInteger(ref.number) ||
        ref.number < 1
      ) {
        continue
      }
      const key = `github:${ref.repo}#${ref.number}`
      if (out.has(key)) continue
      const cached = cache.get(key)
      if (cached && cached.state !== "unknown" && isFresh(cached, ts)) {
        touchCache(key, cached)
        out.set(key, { state: cached.state, checkedAt: cached.checkedAt, source: "cache", stale: false })
        continue
      }
      if (cached && cached.errorAt !== null && ts - cached.errorAt < errorTtlMs) {
        touchCache(key, cached)
        out.set(
          key,
          cached.state !== "unknown"
            ? { state: cached.state, checkedAt: cached.checkedAt, source: "cache", stale: true }
            : { ...UNKNOWN_STATUS },
        )
        continue
      }
      if (refreshes >= maxPerRefresh) {
        out.set(
          key,
          cached && cached.state !== "unknown"
            ? { state: cached.state, checkedAt: cached.checkedAt, source: "cache", stale: true }
            : { ...UNKNOWN_STATUS },
        )
        continue
      }
      refreshes += 1
      pending.push(
        read(ref).then((status) => {
          out.set(key, status)
        }),
      )
    }

    await Promise.all(pending)
    return out
  }

  return Object.freeze({
    read,
    readBatch,
    cacheSize: () => cache.size,
  })
}
