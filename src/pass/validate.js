const object = v => v !== null && typeof v === "object" && !Array.isArray(v)
const slug = v => typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(v)
const key = v => typeof v === "string" && v.length > 0 && v.length <= 512 &&
  !/[\s\p{Cc}\p{Cs}]/u.test(v)
const integer = Number.isSafeInteger
const nodeFields = ["id", "station", "source", "after", "brief"]
const exact = (v, fields) => object(v) && Object.keys(v).length === fields.length &&
  fields.every(k => Object.hasOwn(v, k))

// Copy and canonicalize before entering SQLite. Reject values JSON would silently
// drop or coerce, including sparse arrays and non-finite numbers.
function copy(value, depth = 0) {
  if (depth > 32) throw new TypeError()
  if (value === null || ["boolean", "string"].includes(typeof value) || Number.isFinite(value)) return value
  if (Array.isArray(value)) return Array.from(value, v => copy(v, depth + 1))
  if (!object(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw new TypeError()
  return Object.fromEntries(Object.keys(value).sort().map(k => [k, copy(value[k], depth + 1)]))
}

// A retried node gets a new task. Its earlier task, events and reports keep the old name.
export const attemptKey = (orderId, {id, attempt}) => `${orderId}:${id}${attempt > 1 ? `#${attempt}` : ""}`

// Admin orders have no worktree, so they never share slots with the work that does.
export const isAdmin = source => typeof source === "string" && source.startsWith("admin:")

// Each order gets its own station session, so no order carries the history of another one.
export const bindingKey = (station, orderId) => `${station}:${orderId}`

const fields = new Map([
  ["submit", ["order"]],
  ["reserve", ["orderId", "nodeId", "limit", "occupied"]],
  ["release", ["orderId", "nodeId"]],
  ["cancel", ["orderId", "nodeId", "rev", "rebind", "reason"]],
  ["retry", ["orderId", "nodeId", "rev", "rebind", "reason"]],
  ["resume", ["orderId", "nodeId", "rev", "sessionID", "reason"]],
  ["put", ["space", "key", "version", "data"]],
  ["enqueue", ["taskId", "kind", "target", "payload", "due"]],
  ["lease", ["kind", "target", "worker", "ttl"]],
  ["settle", ["taskId", "fence", "state", "due", "result"]],
  ["finish", ["taskId", "state", "result"]],
  ["resolve", ["taskId", "state", "result"]],
  ["batch", ["commands"]],
  ["recover", []],
])

export function envelope(input) {
  try {
    const c = copy(input)
    if (object(c) && fields.has(c.type) && key(c.id) && integer(c.now) &&
        Buffer.byteLength(JSON.stringify(c)) <= 1024 * 1024) return c
  } catch {
    // Not a JSON command.
  }
  return null
}

function dag(order) {
  if (!exact(order, ["id", "nodes"]) || !slug(order.id) ||
      !Array.isArray(order.nodes) || !order.nodes.length) return false
  const sources = new Set()
  const children = new Map()
  const remaining = new Map()
  const ready = []
  for (const n of order.nodes) {
    const granted = object(n) && Object.hasOwn(n, "allow")
    if (!exact(n, granted ? [...nodeFields, "allow"] : nodeFields) ||
        granted && !(isAdmin(n.source) && Array.isArray(n.allow) && n.allow.every(slug)) ||
        !slug(n.id) || !slug(n.station) || !key(n.source) ||
        children.has(n.id) || sources.has(n.source) ||
        typeof n.brief !== "string" || !n.brief.trim() || n.brief.length > 16384 ||
        !Array.isArray(n.after) || new Set(n.after).size !== n.after.length) return false
    sources.add(n.source)
    children.set(n.id, [])
    remaining.set(n.id, n.after.length)
    if (!n.after.length) ready.push(n.id)
  }
  for (const n of order.nodes) {
    for (const parent of n.after) {
      if (!children.has(parent)) return false
      children.get(parent).push(n.id)
    }
  }
  for (const id of ready) {
    for (const child of children.get(id)) {
      const count = remaining.get(child) - 1
      remaining.set(child, count)
      if (!count) ready.push(child)
    }
  }
  return ready.length === order.nodes.length
}

function recordKey(space, name) {
  const parts = name.split(":")
  const pair = parts.length === 2 && parts.every(slug)
  if (space === "ticket") return pair
  if (space === "binding") return slug(name) || pair
  return space !== "schedule" || slug(name)
}

export function valid(c) {
  if (!exact(c, ["type", "id", "now", ...fields.get(c.type)])) return false
  switch (c.type) {
    case "submit": return dag(c.order)
    case "reserve": return slug(c.orderId) && slug(c.nodeId) && integer(c.limit) && c.limit > 0 &&
      Array.isArray(c.occupied) && c.occupied.every(key)
    case "release": return slug(c.orderId) && slug(c.nodeId)
    case "cancel":
    case "retry": return slug(c.orderId) && slug(c.nodeId) && integer(c.rev) && typeof c.rebind === "boolean" &&
      typeof c.reason === "string" && c.reason.length > 0 && c.reason.length <= 1000
    case "resume": return slug(c.orderId) && slug(c.nodeId) && integer(c.rev) &&
      key(c.sessionID) && typeof c.reason === "string" && c.reason.length > 0 && c.reason.length <= 1000
    case "put": return slug(c.space) && key(c.key) && recordKey(c.space, c.key) &&
      integer(c.version) && c.version >= 0
    case "enqueue": return key(c.taskId) && !c.taskId.startsWith("dispatch:") &&
      slug(c.kind) && c.kind !== "station" && slug(c.target) && integer(c.due) && object(c.payload)
    case "lease": return slug(c.kind) && slug(c.target) && key(c.worker) &&
      integer(c.ttl) && c.ttl > 0 && integer(c.now + c.ttl)
    case "settle":
    case "finish":
    case "resolve":
      if (!key(c.taskId) || !(c.result === null || object(c.result) &&
          Buffer.byteLength(JSON.stringify(c.result)) <= 65536)) return false
      if (c.type === "finish") return ["done", "failed"].includes(c.state)
      if (c.type === "resolve") return ["pending", "sent", "done", "failed"].includes(c.state)
      return integer(c.fence) && c.fence >= 0 && (c.state === "pending"
        ? integer(c.due) && c.due >= c.now
        : ["sent", "done", "failed", "uncertain"].includes(c.state) && c.due === null)
    case "batch": return Array.isArray(c.commands) && c.commands.length >= 1 && c.commands.length <= 32 &&
      c.commands.every(sub => object(sub) && sub.type !== "batch" && valid(sub))
    case "recover": return true
  }
}
