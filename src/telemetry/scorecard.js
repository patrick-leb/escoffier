import { execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"

const DAY_MS = 86_400_000
const HOUR_MS = 3_600_000
const DEFAULT_PROFILE = "home"
const DEFAULT_WINDOW_DAYS = 7
const DEFAULT_BASELINE_DAYS = 28
const DEFAULT_STALE_PR_HOURS = 48
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const ACTIVE_STATES = new Set(["reserved", "running", "dispatched", "leased", "in_progress"])
const WAITING_STATES = new Set(["waiting", "pending"])
const CORE_METRICS = [
  "totalTokens",
  "cacheHitPct",
  "orchestratorTurns",
  "peakContext",
  "chefDirectReadGrep",
  "reviewRounds",
  "escalations",
  "retries",
  "durationMs",
]

const GH_FIELDS = "number,title,url,isDraft,createdAt,updatedAt,headRefName,reviewRequests,reviews,author,labels"

function safeJsonParse(value) {
  if (typeof value !== "string") return null
  try {
    return JSON.parse(value)
  } catch {
    return null
  }
}

function toFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

function round(value, digits = 1) {
  if (typeof value !== "number" || !Number.isFinite(value)) return null
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

function toTimestampMs(value) {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value
  if (typeof value === "string" && value.trim()) {
    const asNum = Number(value)
    if (Number.isFinite(asNum) && asNum >= 0) return asNum
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

function boundText(value, max = 120) {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max)
}

/**
 * Detect transient SQLite busy or lock errors matching src/pass/index.js.
 * @param {unknown} error
 * @returns {boolean}
 */
export function isSqliteBusyError(error) {
  return (
    [5, 6].includes(error?.errcode & 0xff) ||
    /SQLITE_BUSY|SQLITE_LOCKED|database is locked/i.test(String(error?.message ?? ""))
  )
}

/**
 * Compute default filesystem paths for Pass, OpenCode, and station state.
 * @param {string} [profile]
 * @returns {{ passDbPath: string, opencodeDbPath: string, stateDir: string }}
 */
export function defaultPaths(profile = process.env.OPENCODE_KITCHEN_PROFILE || DEFAULT_PROFILE) {
  const kitchenHome = process.env.OPENCODE_KITCHEN_HOME || path.join(os.homedir(), ".opencode-kitchen")
  const dataHome = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share")
  return {
    passDbPath: path.join(kitchenHome, "escoffier", profile, "pass.sqlite"),
    opencodeDbPath: path.join(dataHome, "opencode", "opencode.db"),
    stateDir: path.join(kitchenHome, "state"),
  }
}

/**
 * Compute median of numeric values, ignoring null/undefined/NaN.
 * @param {Array<number | null | undefined>} values
 * @returns {number | null}
 */
export function median(values) {
  const nums = values
    .filter((v) => typeof v === "number" && Number.isFinite(v))
    .sort((a, b) => a - b)
  if (nums.length === 0) return null
  const mid = Math.floor(nums.length / 2)
  if (nums.length % 2 === 1) return nums[mid]
  return round((nums[mid - 1] + nums[mid]) / 2, 2)
}

/**
 * Compute cache hit percentage or null on zero/invalid denominators.
 * @param {number | null | undefined} cacheRead
 * @param {number | null | undefined} promptTokens
 * @returns {number | null}
 */
export function computeCacheHitPct(cacheRead, promptTokens) {
  const read = toFiniteNumber(cacheRead)
  const prompt = toFiniteNumber(promptTokens)
  if (read === null || prompt === null || prompt <= 0) return null
  return round((read / prompt) * 100, 1)
}

function openReadOnlyDb(filePath, source, warnings) {
  if (!filePath || !existsSync(filePath)) {
    warnings.push({ source, code: "missing", message: `${source} database not found: ${filePath}` })
    return null
  }
  try {
    const db = new DatabaseSync(filePath, { readOnly: true })
    try {
      db.exec("PRAGMA busy_timeout = 2000")
    } catch {
      // Ignore pragma failures on strict read-only connections.
    }
    return db
  } catch (error) {
    warnings.push({
      source,
      code: isSqliteBusyError(error) ? "busy" : "open_error",
      message: `${source} open failed: ${boundText(error?.message)}`,
    })
    return null
  }
}

function listTables(db) {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
  return new Set(rows.map((r) => r.name))
}

function readPassDb(passDbPath, warnings) {
  const result = {
    available: false,
    orders: new Map(),
    tasksByOrder: new Map(),
    taskToOrder: new Map(),
    deliveriesByOrder: new Map(),
    decisionsByOrder: new Map(),
    followthroughByOrder: new Map(),
    retryEventsByOrder: new Map(),
    discoveredRepos: new Set(),
  }
  const db = openReadOnlyDb(passDbPath, "pass", warnings)
  if (!db) return result

  try {
    const tables = listTables(db)
    result.available = true

    const nodeSourceOwners = new Map()
    if (tables.has("orders")) {
      for (const row of db.prepare("SELECT id, body FROM orders").all()) {
        const order = safeJsonParse(row.body)
        if (!order || typeof order !== "object") continue
        const id = typeof order.id === "string" ? order.id : row.id
        if (!id) continue
        const nodes = Array.isArray(order.nodes) ? order.nodes : []
        result.orders.set(id, { ...order, id, nodes })
        for (const node of nodes) {
          if (node?.id && node?.source) {
            const key = `${node.id}\0${node.source}`
            const owners = nodeSourceOwners.get(key) ?? new Set()
            owners.add(id)
            nodeSourceOwners.set(key, owners)
          }
        }
      }
    }

    if (tables.has("tasks")) {
      for (const row of db.prepare("SELECT id, body FROM tasks").all()) {
        const task = safeJsonParse(row.body)
        if (!task || typeof task !== "object") continue
        const taskId = typeof task.id === "string" ? task.id : row.id
        const orderId = task.payload?.orderId
        if (orderId && typeof orderId === "string") {
          result.taskToOrder.set(taskId, orderId)
          const list = result.tasksByOrder.get(orderId) ?? []
          list.push(task)
          result.tasksByOrder.set(orderId, list)
        }
        const ref = task.result?.ref
        if (ref?.forge === "github" && typeof ref.repo === "string" && REPO_RE.test(ref.repo)) {
          result.discoveredRepos.add(ref.repo)
        }
      }
    }

    if (tables.has("records")) {
      const stmt = db.prepare("SELECT space, data FROM records WHERE space IN ('delivery', 'decision', 'followthrough')")
      for (const row of stmt.all()) {
        const data = safeJsonParse(row.data)
        if (!data || typeof data !== "object") continue
        const orderId =
          typeof data.orderId === "string"
            ? data.orderId
            : typeof data.taskId === "string"
              ? result.taskToOrder.get(data.taskId)
              : null
        if (row.space === "delivery") {
          const ref = data.ref
          if (ref?.forge === "github" && typeof ref.repo === "string" && REPO_RE.test(ref.repo)) {
            result.discoveredRepos.add(ref.repo)
          }
          if (orderId) {
            const list = result.deliveriesByOrder.get(orderId) ?? []
            list.push({
              taskId: data.taskId ?? null,
              stationId: data.stationId ?? null,
              outcome: data.outcome ?? null,
              reportedAt: toTimestampMs(data.reportedAt),
            })
            result.deliveriesByOrder.set(orderId, list)
          }
        } else if (row.space === "decision" && orderId) {
          const list = result.decisionsByOrder.get(orderId) ?? []
          list.push({
            kind: data.kind ?? null,
            status: data.status ?? null,
            createdAt: toTimestampMs(data.createdAt),
            settledAt: toTimestampMs(data.settledAt),
          })
          result.decisionsByOrder.set(orderId, list)
        } else if (row.space === "followthrough" && orderId) {
          const list = result.followthroughByOrder.get(orderId) ?? []
          list.push({
            nodeId: data.nodeId ?? null,
            escalated: data.escalated === true,
            nudges: toFiniteNumber(data.nudges) ?? 0,
            recovers: toFiniteNumber(data.recovers) ?? 0,
            updatedAt: toTimestampMs(data.updatedAt),
          })
          result.followthroughByOrder.set(orderId, list)
        }
      }
    }

    if (tables.has("events")) {
      const orderIds = Array.from(result.orders.keys()).sort((a, b) => b.length - a.length)
      for (const row of db.prepare("SELECT id, type, now, receipt FROM events WHERE type = 'retry'").all()) {
        const receipt = safeJsonParse(row.receipt)
        let orderId = null
        if (typeof receipt?.orderId === "string") {
          orderId = receipt.orderId
        } else if (typeof receipt?.taskId === "string") {
          orderId = result.taskToOrder.get(receipt.taskId) ?? null
        } else if (receipt?.id && receipt?.source) {
          const owners = nodeSourceOwners.get(`${receipt.id}\0${receipt.source}`)
          if (owners?.size === 1) orderId = [...owners][0]
        }
        if (!orderId && typeof row.id === "string") {
          orderId = orderIds.find((id) => row.id.includes(id)) ?? null
        }
        if (orderId) {
          result.retryEventsByOrder.set(orderId, (result.retryEventsByOrder.get(orderId) ?? 0) + 1)
        }
      }
    }
  } catch (error) {
    warnings.push({
      source: "pass",
      code: isSqliteBusyError(error) ? "busy" : "query_error",
      message: `pass query failed: ${boundText(error?.message)}`,
    })
  } finally {
    db.close()
  }

  return result
}

function readOpencodeDb(opencodeDbPath, warnings) {
  const result = {
    available: false,
    sessionsById: new Map(),
    childrenByParentId: new Map(),
    rootsByOrderId: new Map(),
    messagesBySession: new Map(),
    toolsBySession: new Map(),
  }
  const db = openReadOnlyDb(opencodeDbPath, "opencode", warnings)
  if (!db) return result

  try {
    const tables = listTables(db)
    result.available = true

    if (tables.has("session_v2")) {
      const stmt = db.prepare(`
        SELECT id, parent_id, agent, model,
          tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write,
          time_created, time_updated, time_busy, time_idle, idle_outcome, resume_attempts
        FROM session_v2
      `)
      for (const row of stmt.all()) {
        if (!row?.id) continue
        result.sessionsById.set(row.id, row)
        if (row.parent_id) {
          const list = result.childrenByParentId.get(row.parent_id) ?? []
          list.push(row.id)
          result.childrenByParentId.set(row.parent_id, list)
        }
      }
    }

    if (tables.has("session_message")) {
      const rootStmt = db.prepare(`
        SELECT session_id,
          json_extract(data, '$.metadata.orderId') AS order_id
        FROM session_message
        WHERE type = 'user' AND json_extract(data, '$.metadata.orderId') IS NOT NULL
      `)
      for (const row of rootStmt.all()) {
        if (typeof row.order_id !== "string" || typeof row.session_id !== "string") continue
        const set = result.rootsByOrderId.get(row.order_id) ?? new Set()
        set.add(row.session_id)
        result.rootsByOrderId.set(row.order_id, set)
      }

      // Extract only token counts, agent name, status, and timestamps; never text/content/summary.
      const msgStmt = db.prepare(`
        SELECT session_id, type,
          json_extract(data, '$.agent') AS agent,
          json_extract(data, '$.tokens.input') AS tokens_input,
          json_extract(data, '$.tokens.output') AS tokens_output,
          json_extract(data, '$.tokens.reasoning') AS tokens_reasoning,
          json_extract(data, '$.tokens.cache.read') AS tokens_cache_read,
          json_extract(data, '$.tokens.cache.write') AS tokens_cache_write,
          json_extract(data, '$.status') AS status,
          json_extract(data, '$.time.created') AS time_created,
          json_extract(data, '$.time.completed') AS time_completed
        FROM session_message
        WHERE type IN ('assistant', 'compaction')
      `)
      for (const row of msgStmt.all()) {
        if (typeof row.session_id !== "string") continue
        const list = result.messagesBySession.get(row.session_id) ?? []
        list.push(row)
        result.messagesBySession.set(row.session_id, list)
      }
    }

    if (tables.has("session_part")) {
      // Extract only tool name, status, numeric exit code, and error type; never input/content/message.
      const toolStmt = db.prepare(`
        SELECT session_id,
          json_extract(data, '$.name') AS name,
          json_extract(data, '$.state.status') AS status,
          json_extract(data, '$.state.metadata.exit') AS exit_code,
          json_extract(data, '$.state.error.type') AS error_type
        FROM session_part
        WHERE type = 'tool'
      `)
      for (const row of toolStmt.all()) {
        if (typeof row.session_id !== "string") continue
        const list = result.toolsBySession.get(row.session_id) ?? []
        list.push(row)
        result.toolsBySession.set(row.session_id, list)
      }
    }
  } catch (error) {
    warnings.push({
      source: "opencode",
      code: isSqliteBusyError(error) ? "busy" : "query_error",
      message: `opencode query failed: ${boundText(error?.message)}`,
    })
  } finally {
    db.close()
  }

  return result
}

function readBoardEntries(stateDir, stationIds) {
  const byStation = new Map()
  if (!stateDir) return byStation
  const resolvedBase = path.resolve(stateDir)
  for (const stationId of stationIds) {
    if (typeof stationId !== "string" || !stationId || stationId.includes("/") || stationId.includes("\\") || stationId.includes("..")) {
      continue
    }
    const boardPath = path.resolve(resolvedBase, stationId, "board.json")
    if (!boardPath.startsWith(resolvedBase + path.sep)) continue
    if (!existsSync(boardPath)) continue
    try {
      const board = JSON.parse(readFileSync(boardPath, "utf8"))
      const entries = [
        ...(Array.isArray(board?.active) ? board.active : []),
        ...(Array.isArray(board?.history) ? board.history : []),
      ].filter((e) => e && typeof e === "object")
      byStation.set(stationId, entries)
    } catch {
      // Optional enrichment: ignore unreadable or malformed board.json files.
    }
  }
  return byStation
}

function findBoardReviewRounds(order, boardsByStation) {
  const matched = new Map()
  const orderId = order.id
  const nodeIds = new Set(order.nodes.map((n) => n?.id).filter(Boolean))
  const exactTickets = new Set([orderId, ...Array.from(nodeIds, (nid) => `${orderId}-${nid}`)])
  const stations = new Set(order.nodes.map((n) => n?.station).filter(Boolean))

  for (const stationId of stations) {
    const entries = boardsByStation.get(stationId)
    if (!entries) continue
    for (const entry of entries) {
      const ticket = typeof entry.ticket === "string" ? entry.ticket : ""
      const branch = typeof entry.branch === "string" ? entry.branch : ""
      const matches =
        (ticket && (exactTickets.has(ticket) || ticket.startsWith(`${orderId}-`))) ||
        (branch && (branch.endsWith(`/${orderId}`) || branch.includes(`/${orderId}-`)))
      if (!matches) continue
      const rounds = toFiniteNumber(entry.counters?.internalReviewRounds)
      if (rounds === null || rounds < 0) continue
      const dedupeKey = `${stationId}:${ticket || branch}`
      if (!matched.has(dedupeKey)) matched.set(dedupeKey, rounds)
    }
  }

  if (matched.size === 0) return null
  let total = 0
  for (const value of matched.values()) total += value
  return total
}

function expandSessionTree(rootIds, childrenByParentId) {
  const visited = new Set()
  const queue = []
  for (const id of rootIds) {
    if (typeof id === "string" && !visited.has(id)) {
      visited.add(id)
      queue.push(id)
    }
  }
  while (queue.length > 0) {
    const current = queue.shift()
    const children = childrenByParentId.get(current)
    if (!children) continue
    for (const childId of children) {
      if (!visited.has(childId)) {
        visited.add(childId)
        queue.push(childId)
      }
    }
  }
  return visited
}

function deriveOutcome(order, deliveries) {
  const nodes = order.nodes ?? []
  if (nodes.length === 0) {
    if (deliveries.some((d) => d.outcome === "done" || d.outcome === "succeeded")) return "done"
    if (deliveries.some((d) => d.outcome === "failed")) return "failed"
    return "unknown"
  }
  const states = nodes.map((n) => n?.state)
  const doneCount = states.filter((s) => s === "done").length
  const failedCount = states.filter((s) => s === "failed").length
  const activeCount = states.filter((s) => ACTIVE_STATES.has(s)).length
  const waitingCount = states.filter((s) => WAITING_STATES.has(s)).length

  if (doneCount === nodes.length) return "done"
  if (failedCount === nodes.length) return "failed"
  if (activeCount > 0) return "in_progress"
  if (failedCount > 0) return "partial"
  if (doneCount > 0 && waitingCount > 0) return "in_progress"
  if (waitingCount === nodes.length) return "waiting"
  return "unknown"
}

function computeOrderMetrics(order, passData, opencodeData, boardsByStation) {
  const orderId = order.id
  const tasks = passData.tasksByOrder.get(orderId) ?? []
  const deliveries = passData.deliveriesByOrder.get(orderId) ?? []
  const decisions = passData.decisionsByOrder.get(orderId) ?? []
  const followthroughs = passData.followthroughByOrder.get(orderId) ?? []
  const stations = [...new Set(order.nodes.map((n) => n?.station).filter(Boolean))].sort()

  const rootIds = new Set(opencodeData.rootsByOrderId.get(orderId) ?? [])
  for (const task of tasks) {
    const sid = task.result?.sessionID
    if (typeof sid === "string" && opencodeData.sessionsById.has(sid)) rootIds.add(sid)
  }
  const treeIds = expandSessionTree(rootIds, opencodeData.childrenByParentId)

  let hasMessageRows = false
  let tokensInput = 0
  let tokensOutput = 0
  let tokensReasoning = 0
  let tokensCacheRead = 0
  let tokensCacheWrite = 0
  let orchestratorTurns = 0
  let peakContext = null
  let chefDirectReads = 0
  let chefDirectGreps = 0
  let toolErrors = 0
  let failedChildSessions = 0
  const errorTools = {}
  const reviewerSessions = new Set()

  let minSessionCreated = null
  let maxSessionEnded = null

  for (const sid of treeIds) {
    const session = opencodeData.sessionsById.get(sid)
    const sessionAgent = session?.agent ?? null

    if (session) {
      const created = toTimestampMs(session.time_created)
      if (created !== null && (minSessionCreated === null || created < minSessionCreated)) {
        minSessionCreated = created
      }
      const ended = toTimestampMs(session.time_idle) ?? toTimestampMs(session.time_updated)
      if (ended !== null && (maxSessionEnded === null || ended > maxSessionEnded)) {
        maxSessionEnded = ended
      }
      if (!rootIds.has(sid) && sessionAgent === "cook-reviewer") {
        reviewerSessions.add(sid)
      }
      if (!rootIds.has(sid) && session.idle_outcome === "failed") {
        failedChildSessions += 1
      }
    }

    const messages = opencodeData.messagesBySession.get(sid) ?? []
    if (messages.length > 0) {
      hasMessageRows = true
      for (const msg of messages) {
        const inp = toFiniteNumber(msg.tokens_input) ?? 0
        const out = toFiniteNumber(msg.tokens_output) ?? 0
        const reas = toFiniteNumber(msg.tokens_reasoning) ?? 0
        const cRead = toFiniteNumber(msg.tokens_cache_read) ?? 0
        const cWrite = toFiniteNumber(msg.tokens_cache_write) ?? 0
        tokensInput += inp
        tokensOutput += out
        tokensReasoning += reas
        tokensCacheRead += cRead
        tokensCacheWrite += cWrite

        if (msg.type === "assistant") {
          const agent = msg.agent ?? sessionAgent
          if (agent === "chef-de-partie") orchestratorTurns += 1
          const turnContext = inp + cRead + cWrite
          if (peakContext === null || turnContext > peakContext) peakContext = turnContext
        }
      }
    }

    const tools = opencodeData.toolsBySession.get(sid) ?? []
    for (const tool of tools) {
      const name = typeof tool.name === "string" && tool.name ? boundText(tool.name, 64) : "unknown"
      if (sessionAgent === "chef-de-partie") {
        if (name === "read") chefDirectReads += 1
        if (name === "grep") chefDirectGreps += 1
      }
      const isError =
        tool.status === "error" ||
        (typeof tool.exit_code === "number" && Number.isFinite(tool.exit_code) && tool.exit_code !== 0)
      if (isError) {
        toolErrors += 1
        errorTools[name] = (errorTools[name] ?? 0) + 1
      }
    }
  }

  // Fallback to session_v2 rollups when no session_message assistant/compaction rows exist.
  const hasSessionData = treeIds.size > 0
  if (!hasMessageRows && hasSessionData) {
    for (const sid of treeIds) {
      const session = opencodeData.sessionsById.get(sid)
      if (!session) continue
      tokensInput += toFiniteNumber(session.tokens_input) ?? 0
      tokensOutput += toFiniteNumber(session.tokens_output) ?? 0
      tokensReasoning += toFiniteNumber(session.tokens_reasoning) ?? 0
      tokensCacheRead += toFiniteNumber(session.tokens_cache_read) ?? 0
      tokensCacheWrite += toFiniteNumber(session.tokens_cache_write) ?? 0
    }
  }

  const promptTokens = hasSessionData ? tokensInput + tokensCacheRead + tokensCacheWrite : null
  const totalTokens = hasSessionData
    ? tokensInput + tokensOutput + tokensReasoning + tokensCacheRead + tokensCacheWrite
    : null
  const cacheHitPct = hasSessionData ? computeCacheHitPct(tokensCacheRead, promptTokens) : null

  const outcome = deriveOutcome(order, deliveries)
  const startedAt = toTimestampMs(order.createdAt) ?? minSessionCreated
  const deliveryTimes = deliveries.map((d) => d.reportedAt).filter((t) => t !== null)
  const maxDeliveryAt = deliveryTimes.length > 0 ? Math.max(...deliveryTimes) : null
  const orderUpdatedAt = toTimestampMs(order.updatedAt)
  const endedCandidates = [orderUpdatedAt, maxDeliveryAt]
  if (outcome === "done" || outcome === "failed" || outcome === "partial") {
    if (maxSessionEnded !== null) endedCandidates.push(maxSessionEnded)
  }
  const validEnded = endedCandidates.filter((t) => t !== null)
  const endedAt = validEnded.length > 0 ? Math.max(...validEnded) : maxSessionEnded
  const durationMs =
    startedAt !== null && endedAt !== null && endedAt >= startedAt ? endedAt - startedAt : null

  const boardRounds = findBoardReviewRounds(order, boardsByStation)
  let reviewRounds = null
  let reviewRoundsSource = "none"
  if (boardRounds !== null) {
    reviewRounds = boardRounds
    reviewRoundsSource = "board"
  } else if (hasSessionData) {
    reviewRounds = reviewerSessions.size
    reviewRoundsSource = "sessions"
  }

  let escalations = decisions.length
  if (escalations === 0 && followthroughs.some((f) => f.escalated)) {
    escalations = 1
  }

  const nodeAttemptRetries = order.nodes.reduce(
    (sum, node) => sum + Math.max(0, (toFiniteNumber(node?.attempt) ?? 1) - 1),
    0,
  )
  const retryEvents = passData.retryEventsByOrder.get(orderId) ?? 0
  const extraTaskAttempts = tasks.reduce(
    (sum, task) => sum + Math.max(0, (toFiniteNumber(task?.attempt) ?? 1) - 1),
    0,
  )
  const retries = Math.max(nodeAttemptRetries, retryEvents) + extraTaskAttempts

  return {
    orderId,
    stations,
    startedAt,
    endedAt,
    durationMs,
    outcome,
    tokensInput: hasSessionData ? tokensInput : null,
    tokensOutput: hasSessionData ? tokensOutput : null,
    tokensReasoning: hasSessionData ? tokensReasoning : null,
    tokensCacheRead: hasSessionData ? tokensCacheRead : null,
    tokensCacheWrite: hasSessionData ? tokensCacheWrite : null,
    promptTokens,
    totalTokens,
    cacheHitPct,
    orchestratorTurns: hasSessionData ? orchestratorTurns : null,
    peakContext,
    chefDirectReads: hasSessionData ? chefDirectReads : null,
    chefDirectGreps: hasSessionData ? chefDirectGreps : null,
    chefDirectReadGrep: hasSessionData ? chefDirectReads + chefDirectGreps : null,
    reviewRounds,
    reviewRoundsSource,
    escalations,
    retries,
    toolErrors,
    failedChildSessions,
    errorTools,
    sessionCount: treeIds.size,
  }
}

function buildBaselineSummary(recentOrders, baselineOrders) {
  const metrics = {}
  for (const key of CORE_METRICS) {
    const recentVals = recentOrders.map((o) => o[key]).filter((v) => typeof v === "number" && Number.isFinite(v))
    const baseVals = baselineOrders.map((o) => o[key]).filter((v) => typeof v === "number" && Number.isFinite(v))
    const recentMedian = median(recentVals)
    const baselineMedian = median(baseVals)
    const delta = recentMedian !== null && baselineMedian !== null ? round(recentMedian - baselineMedian, 2) : null
    const deltaPct =
      delta !== null && baselineMedian !== 0 ? round((delta / baselineMedian) * 100, 1) : null
    metrics[key] = {
      recentMedian,
      baselineMedian,
      delta,
      deltaPct,
      recentCount: recentVals.length,
      baselineCount: baseVals.length,
    }
  }
  return metrics
}

function evaluateFlags(recentOrders, metrics) {
  const efficiencyOutliers = []
  const reviewChurn = []
  const silentFailures = []

  const tokenBase = metrics.totalTokens?.baselineMedian ?? null
  const tokenLimit = tokenBase !== null ? Math.max(2 * tokenBase, 200_000) : 2_000_000
  const peakBase = metrics.peakContext?.baselineMedian ?? null
  const peakLimit = peakBase !== null ? Math.max(1.5 * peakBase, 80_000) : 200_000
  const durBase = metrics.durationMs?.baselineMedian ?? null
  const durLimit = durBase !== null ? Math.max(2 * durBase, 1_800_000) : 14_400_000

  for (const order of recentOrders) {
    const effReasons = []
    if (order.totalTokens !== null && order.totalTokens > tokenLimit) {
      effReasons.push(`totalTokens ${order.totalTokens} > ${Math.round(tokenLimit)}`)
    }
    if (order.peakContext !== null && order.peakContext > peakLimit) {
      effReasons.push(`peakContext ${order.peakContext} > ${Math.round(peakLimit)}`)
    }
    if (order.durationMs !== null && order.durationMs > durLimit) {
      effReasons.push(`durationMs ${order.durationMs} > ${Math.round(durLimit)}`)
    }
    if (order.chefDirectReadGrep !== null && order.chefDirectReadGrep >= 3) {
      effReasons.push(`chefDirectReadGrep ${order.chefDirectReadGrep} >= 3`)
    }
    if (order.cacheHitPct !== null && order.cacheHitPct < 40 && (order.promptTokens ?? 0) >= 10_000) {
      effReasons.push(`cacheHitPct ${order.cacheHitPct}% < 40% (${order.promptTokens} prompt tokens)`)
    }
    if (effReasons.length > 0) {
      efficiencyOutliers.push({ orderId: order.orderId, reasons: effReasons })
    }

    const churnReasons = []
    if ((order.reviewRounds ?? 0) >= 3) churnReasons.push(`reviewRounds ${order.reviewRounds} >= 3`)
    if ((order.escalations ?? 0) >= 2) churnReasons.push(`escalations ${order.escalations} >= 2`)
    if ((order.retries ?? 0) >= 2) churnReasons.push(`retries ${order.retries} >= 2`)
    if (churnReasons.length > 0) {
      reviewChurn.push({
        orderId: order.orderId,
        reviewRounds: order.reviewRounds,
        escalations: order.escalations,
        retries: order.retries,
        reasons: churnReasons,
      })
    }

    const hasFailureSignal = order.toolErrors > 0 || order.failedChildSessions > 0
    if (hasFailureSignal && (order.outcome === "done" || (order.escalations ?? 0) === 0)) {
      const reasons = []
      if (order.toolErrors > 0) reasons.push(`toolErrors ${order.toolErrors}`)
      if (order.failedChildSessions > 0) reasons.push(`failedChildSessions ${order.failedChildSessions}`)
      silentFailures.push({
        orderId: order.orderId,
        toolErrors: order.toolErrors,
        failedChildSessions: order.failedChildSessions,
        tools: order.errorTools,
        reasons,
      })
    }
  }

  return { efficiencyOutliers, reviewChurn, silentFailures }
}

function defaultGhRunner(args) {
  return execFileSync("gh", args, {
    encoding: "utf8",
    timeout: 15_000,
    stdio: ["ignore", "pipe", "pipe"],
  })
}

function collectStalePrs({ repos, noGh, stalePrHours, nowMs, ghRunner }) {
  if (noGh) return { available: false, reason: "disabled", items: [], warnings: [] }
  const warnings = []
  const validRepos = []
  for (const raw of repos) {
    const repo = String(raw ?? "").trim()
    if (!repo) continue
    if (!REPO_RE.test(repo)) {
      warnings.push(`invalid repo skipped: ${boundText(repo, 80)}`)
      continue
    }
    if (!validRepos.includes(repo)) validRepos.push(repo)
  }
  if (validRepos.length === 0) {
    return { available: false, reason: "no_repos", items: [], warnings }
  }

  const runGh = ghRunner ?? defaultGhRunner
  const items = []
  let succeededRepos = 0
  let firstErrorReason = null

  for (const repo of validRepos) {
    const args = [
      "pr",
      "list",
      "--repo",
      repo,
      "--state",
      "open",
      "--json",
      GH_FIELDS,
      "--limit",
      "50",
    ]
    let rawOutput
    try {
      rawOutput = runGh(args)
    } catch (error) {
      const reason = error?.code === "ENOENT" ? "gh_not_found" : error?.killed ? "timeout" : "gh_failed"
      if (!firstErrorReason) firstErrorReason = reason
      warnings.push(`${repo}: ${reason} (${boundText(error?.message, 120)})`)
      continue
    }

    let prs
    try {
      prs = typeof rawOutput === "string" ? JSON.parse(rawOutput) : rawOutput
      if (!Array.isArray(prs)) throw new Error("expected JSON array")
    } catch (error) {
      if (!firstErrorReason) firstErrorReason = "invalid_json"
      warnings.push(`${repo}: invalid_json (${boundText(error?.message, 120)})`)
      continue
    }

    succeededRepos += 1
    for (const pr of prs) {
      if (!pr || pr.isDraft) continue
      const updatedMs = toTimestampMs(pr.updatedAt) ?? toTimestampMs(pr.createdAt)
      if (updatedMs === null) continue
      const ageHours = (nowMs - updatedMs) / HOUR_MS
      if (ageHours < stalePrHours) continue

      const reviewRequests = Array.isArray(pr.reviewRequests) ? pr.reviewRequests : []
      const labels = Array.isArray(pr.labels) ? pr.labels : []
      const reviews = Array.isArray(pr.reviews) ? pr.reviews : []
      const hasPendingReview = reviewRequests.length > 0
      const hasNeedsHuman = labels.some((l) => String(l?.name ?? l).toLowerCase() === "needs-human")
      const hasApproved = reviews.some((r) => r?.state === "APPROVED")

      const reasons = []
      if (hasPendingReview) reasons.push("pending_review_request")
      if (hasNeedsHuman) reasons.push("needs-human")
      if (!hasApproved) reasons.push("unapproved")
      if (reasons.length === 0) continue

      items.push({
        repo,
        number: pr.number,
        title: boundText(pr.title, 120),
        url: typeof pr.url === "string" ? pr.url : null,
        headRefName: typeof pr.headRefName === "string" ? pr.headRefName : null,
        author: typeof pr.author?.login === "string" ? pr.author.login : null,
        ageHours: round(ageHours, 1),
        reasons,
      })
    }
  }

  if (succeededRepos === 0) {
    return {
      available: false,
      reason: firstErrorReason ?? "gh_failed",
      items: [],
      warnings,
    }
  }

  return { available: true, reason: null, items, warnings }
}

/**
 * Collect a strictly read-only telemetry scorecard across Pass, OpenCode, optional
 * board.json files, and optional read-only GitHub PR listing.
 * @param {object} [options]
 * @returns {object}
 */
export function collectScorecard(options = {}) {
  const profile = options.profile || process.env.OPENCODE_KITCHEN_PROFILE || DEFAULT_PROFILE
  const defaults = defaultPaths(profile)
  const passDbPath = options.passDbPath ?? defaults.passDbPath
  const opencodeDbPath = options.opencodeDbPath ?? defaults.opencodeDbPath
  const stateDir = options.stateDir ?? defaults.stateDir
  const windowDays = options.windowDays ?? DEFAULT_WINDOW_DAYS
  const baselineDays = options.baselineDays ?? DEFAULT_BASELINE_DAYS
  const stalePrHours = options.stalePrHours ?? DEFAULT_STALE_PR_HOURS
  const noGh = Boolean(options.noGh)
  const nowMs = options.now !== undefined ? toTimestampMs(options.now) : Date.now()
  if (nowMs === null) throw new Error(`Invalid now timestamp: ${options.now}`)

  const windowStart = nowMs - windowDays * DAY_MS
  const baselineStart = windowStart - baselineDays * DAY_MS
  const warnings = []

  const passData = readPassDb(passDbPath, warnings)
  const opencodeData = readOpencodeDb(opencodeDbPath, warnings)

  // Combine orders from pass.sqlite with any orphan orderIds seen only in opencode.db.
  const allOrders = new Map(passData.orders)
  for (const orderId of opencodeData.rootsByOrderId.keys()) {
    if (!allOrders.has(orderId)) {
      allOrders.set(orderId, { id: orderId, createdAt: null, updatedAt: null, nodes: [] })
    }
  }

  const stationIds = new Set()
  for (const order of allOrders.values()) {
    for (const node of order.nodes) {
      if (typeof node?.station === "string" && node.station) stationIds.add(node.station)
    }
  }
  const boardsByStation = readBoardEntries(stateDir, stationIds)

  const orders = []
  const recentOrders = []
  const baselineOrders = []

  for (const order of allOrders.values()) {
    const metric = computeOrderMetrics(order, passData, opencodeData, boardsByStation)
    orders.push(metric)
    const bucketTs = metric.endedAt ?? metric.startedAt
    if (bucketTs === null) continue
    if (bucketTs >= windowStart && bucketTs <= nowMs) {
      recentOrders.push(metric)
    } else if (bucketTs >= baselineStart && bucketTs < windowStart) {
      baselineOrders.push(metric)
    }
  }

  recentOrders.sort((a, b) => (b.endedAt ?? b.startedAt ?? 0) - (a.endedAt ?? a.startedAt ?? 0))
  baselineOrders.sort((a, b) => (b.endedAt ?? b.startedAt ?? 0) - (a.endedAt ?? a.startedAt ?? 0))
  orders.sort((a, b) => (b.endedAt ?? b.startedAt ?? 0) - (a.endedAt ?? a.startedAt ?? 0))

  const metrics = buildBaselineSummary(recentOrders, baselineOrders)
  const flags = evaluateFlags(recentOrders, metrics)
  const repos =
    Array.isArray(options.repos) && options.repos.length > 0
      ? options.repos
      : Array.from(passData.discoveredRepos).sort()
  const stalePrs = collectStalePrs({
    repos,
    noGh,
    stalePrHours,
    nowMs,
    ghRunner: options.ghRunner,
  })

  return {
    generatedAt: new Date(nowMs).toISOString(),
    nowMs,
    profile,
    sources: {
      passDbPath,
      passAvailable: passData.available,
      opencodeDbPath,
      opencodeAvailable: opencodeData.available,
      stateDir,
    },
    window: {
      windowDays,
      baselineDays,
      stalePrHours,
      windowStart: new Date(windowStart).toISOString(),
      windowEnd: new Date(nowMs).toISOString(),
      baselineStart: new Date(baselineStart).toISOString(),
      baselineEnd: new Date(windowStart).toISOString(),
      recentCount: recentOrders.length,
      baselineCount: baselineOrders.length,
      totalOrders: orders.length,
    },
    metrics,
    flags: {
      ...flags,
      stalePrs,
    },
    recentOrders,
    orders,
    warnings,
  }
}

function fmtNum(value) {
  if (value === null || value === undefined) return "n/a"
  return Number.isInteger(value) ? value.toLocaleString("en-US") : String(value)
}

function fmtDuration(ms) {
  if (ms === null || ms === undefined) return "n/a"
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`
  if (ms < 3_600_000) return `${round(ms / 60_000, 1)}m`
  return `${round(ms / 3_600_000, 2)}h`
}

function fmtMetricValue(key, value) {
  if (value === null || value === undefined) return "n/a"
  if (key === "cacheHitPct") return `${value}%`
  if (key === "durationMs") return fmtDuration(value)
  return fmtNum(value)
}

function fmtDelta(key, delta, deltaPct) {
  if (delta === null || delta === undefined) return "n/a"
  const sign = delta > 0 ? "+" : ""
  const base =
    key === "cacheHitPct"
      ? `${sign}${delta}pp`
      : key === "durationMs"
        ? `${delta < 0 ? "-" : "+"}${fmtDuration(Math.abs(delta))}`
        : `${sign}${fmtNum(delta)}`
  return deltaPct === null || deltaPct === undefined ? base : `${base} (${sign}${deltaPct}%)`
}

/**
 * Serialize a scorecard to pretty JSON.
 * @param {object} scorecard
 * @returns {string}
 */
export function formatJson(scorecard) {
  return JSON.stringify(scorecard, null, 2)
}

/**
 * Render a concise Markdown digest suitable for weekly-retro triage.
 * @param {object} scorecard
 * @returns {string}
 */
export function formatMarkdown(scorecard) {
  const { window: win, metrics, flags, recentOrders, warnings } = scorecard
  const lines = [
    "# Kitchen Scorecard Digest",
    "",
    `- Generated: ${scorecard.generatedAt}`,
    `- Profile: ${scorecard.profile}`,
    `- Recent window: ${win.windowDays}d (${win.windowStart} to ${win.windowEnd}) — ${win.recentCount} orders`,
    `- Baseline window: ${win.baselineDays}d (${win.baselineStart} to ${win.baselineEnd}) — ${win.baselineCount} orders`,
    `- Total orders scanned: ${win.totalOrders}`,
    "",
  ]

  if (warnings.length > 0) {
    lines.push("## Warnings", "")
    for (const w of warnings) {
      lines.push(`- [${w.source}:${w.code}] ${w.message}`)
    }
    lines.push("")
  }

  lines.push(
    "## Rolling Median vs Baseline",
    "",
    "| Metric | Recent | Baseline | Delta | n (recent/base) |",
    "| --- | ---: | ---: | ---: | ---: |",
  )
  for (const key of CORE_METRICS) {
    const m = metrics[key]
    lines.push(
      `| ${key} | ${fmtMetricValue(key, m.recentMedian)} | ${fmtMetricValue(key, m.baselineMedian)} | ${fmtDelta(key, m.delta, m.deltaPct)} | ${m.recentCount}/${m.baselineCount} |`,
    )
  }
  lines.push("")

  lines.push("## Flags", "")
  lines.push(`### Efficiency Outliers (${flags.efficiencyOutliers.length})`)
  if (flags.efficiencyOutliers.length === 0) {
    lines.push("- None")
  } else {
    for (const item of flags.efficiencyOutliers) {
      lines.push(`- \`${item.orderId}\`: ${item.reasons.join("; ")}`)
    }
  }
  lines.push("")

  lines.push(`### Review Churn (${flags.reviewChurn.length})`)
  if (flags.reviewChurn.length === 0) {
    lines.push("- None")
  } else {
    for (const item of flags.reviewChurn) {
      lines.push(`- \`${item.orderId}\`: ${item.reasons.join("; ")}`)
    }
  }
  lines.push("")

  lines.push(`### Silent Failures (${flags.silentFailures.length})`)
  if (flags.silentFailures.length === 0) {
    lines.push("- None")
  } else {
    for (const item of flags.silentFailures) {
      const toolsText = Object.entries(item.tools ?? {})
        .map(([k, v]) => `${k}:${v}`)
        .join(", ")
      lines.push(`- \`${item.orderId}\`: ${item.reasons.join("; ")}${toolsText ? ` [${toolsText}]` : ""}`)
    }
  }
  lines.push("")

  const stale = flags.stalePrs
  lines.push(`### Stale PRs (${stale.items.length})`)
  if (!stale.available) {
    lines.push(`- Unavailable (${stale.reason})`)
  } else if (stale.items.length === 0) {
    lines.push("- None")
  } else {
    for (const pr of stale.items) {
      lines.push(`- ${pr.repo}#${pr.number} (${pr.ageHours}h): ${pr.reasons.join(", ")}${pr.url ? ` — ${pr.url}` : ""}`)
    }
  }
  if (stale.warnings?.length > 0) {
    for (const w of stale.warnings) {
      lines.push(`- warning: ${w}`)
    }
  }
  lines.push("")

  lines.push(`## Recent Orders (${recentOrders.length})`, "")
  if (recentOrders.length === 0) {
    lines.push("- No orders in recent window.")
  } else {
    lines.push(
      "| Order | Stations | Outcome | Duration | Total Tokens | Cache Hit | Turns | Peak Ctx | Chef R/G | Reviews | Esc | Retries |",
      "| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    )
    for (const o of recentOrders) {
      lines.push(
        `| \`${o.orderId}\` | ${o.stations.join(",") || "n/a"} | ${o.outcome} | ${fmtDuration(o.durationMs)} | ${fmtNum(o.totalTokens)} | ${fmtMetricValue("cacheHitPct", o.cacheHitPct)} | ${fmtNum(o.orchestratorTurns)} | ${fmtNum(o.peakContext)} | ${fmtNum(o.chefDirectReadGrep)} | ${fmtNum(o.reviewRounds)} | ${fmtNum(o.escalations)} | ${fmtNum(o.retries)} |`,
      )
    }
  }
  lines.push("")

  return lines.join("\n")
}
