import { createHash } from "node:crypto"
import { watch } from "node:fs"
import { basename, dirname } from "node:path"
import { connect, transaction, verify } from "./storage.js"
import { attemptKey, bindingKey, envelope, isAdmin, nodeBindingKey, valid } from "./validate.js"

const ok = value => ({ok: true, value})
const fail = code => ({ok: false, code})
const terminal = state => state === "done" || state === "failed"
const decode = row => JSON.parse(row.body)
const orders = db => db.prepare("SELECT body FROM orders ORDER BY rowid").all().map(decode)

function snapshot(db) {
  // The event list is never trimmed, so read only its last revision.
  const {rev} = db.prepare("SELECT max(rev) AS rev FROM events").get()
  const records = db.prepare("SELECT * FROM records ORDER BY rowid").all()
    .map(row => ({...row, data: JSON.parse(row.data)}))
  const tasks = db.prepare("SELECT body FROM tasks ORDER BY rowid").all().map(decode)
  return {rev: rev ?? 0, orders: orders(db), tasks, records}
}

// A pending proposal may bind a form and reach a final decision. Only the
// host verifies consent. Neither the frozen proposal nor a decision can change.
function advancesDecision(previous, next) {
  if (previous?.status !== "pending" || !next?.status) return false
  if (previous.formId != null && previous.formId !== next.formId) return false
  const isHumanAnswer = previous.kind === "human_decision" && next.status !== "pending"
  const frozen = ({status, formId, consumedAt, settledAt, answer, ...rest}) =>
    JSON.stringify(isHumanAnswer ? rest : {...rest, answer})
  return frozen(previous) === frozen(next)
}

function put(db, {space, key, version, data}) {
  const old = db.prepare("SELECT version,data FROM records WHERE space=? AND key=?").get(space, key)
  if ((old?.version ?? 0) !== version) return fail("stale")
  if (old && (space === "ticket" || space === "decision" &&
      !advancesDecision(JSON.parse(old.data), data))) return fail("conflict")
  db.prepare(`INSERT INTO records VALUES (?,?,?,?)
    ON CONFLICT(space,key) DO UPDATE SET version=excluded.version,data=excluded.data`)
    .run(space, key, version + 1, JSON.stringify(data))
  return ok({space, key, version: version + 1, data})
}

function enqueue(db, id, kind, target, payload, due) {
  const task = {id, kind, target, payload, due, state: "pending",
    worker: null, until: null, fence: 0, attempt: 0, result: null}
  const {changes} = db.prepare("INSERT INTO tasks VALUES (?,?) ON CONFLICT(id) DO NOTHING")
    .run(id, JSON.stringify(task))
  return changes ? ok(task) : fail("conflict")
}

function saveOrder(db, order) {
  db.prepare("UPDATE orders SET body=? WHERE id=?").run(JSON.stringify(order), order.id)
}

function touchOrder(order, now) {
  order.updatedAt = Number.isSafeInteger(order.updatedAt) ? Math.max(order.updatedAt, now) : now
  return order
}

function touchOrderById(db, orderId, now) {
  if (typeof orderId !== "string") return
  const row = db.prepare("SELECT body FROM orders WHERE id=?").get(orderId)
  if (row) saveOrder(db, touchOrder(decode(row), now))
}

function admission(db, {type, orderId, nodeId, occupied, limit, now}) {
  // One serialized view of all profile reservations, including terminal holds.
  const all = orders(db)
  const order = all.find(o => o.id === orderId)
  const node = order?.nodes.find(n => n.id === nodeId)
  if (!node) return fail("missing")
  if (type === "release") {
    if (!terminal(node.state) || !node.held) return fail("conflict")
    node.held = false
    saveOrder(db, touchOrder(order, now))
    return ok(node)
  }
  if (node.state !== "waiting") return fail("conflict")
  const {station, source, brief, allow} = node
  const slots = new Set(occupied)
  for (const {nodes} of all) {
    for (const other of nodes) {
      if (other.source === source && (other.held || other.state === "done")) return fail("conflict")
      if (other.station === station && other.held && isAdmin(other.source) === isAdmin(source)) slots.add(other.source)
    }
  }
  if (slots.has(source)) return fail("conflict")
  const done = new Set(order.nodes.filter(n => n.state === "done").map(n => n.id))
  if (!node.after.every(id => done.has(id))) return fail("blocked")
  if (slots.size >= limit) return fail("full")
  const result = enqueue(db, `dispatch:${attemptKey(orderId, node)}`, "station", station,
    {orderId, nodeId, source, brief, ...(allow ? {allow} : {})}, now)
  if (result.ok) {
    node.state = "reserved"
    node.held = true
    saveOrder(db, touchOrder(order, now))
  }
  return result
}

function saveTask(db, task) {
  db.prepare("UPDATE tasks SET body=? WHERE id=?").run(JSON.stringify(task), task.id)
  return ok(task)
}

function lease(db, {kind, target, worker, ttl, now}) {
  const row = db.prepare(`SELECT body FROM tasks WHERE json_extract(body,'$.kind')=?
    AND json_extract(body,'$.target')=? AND json_extract(body,'$.state')='pending'
    AND json_extract(body,'$.due')<=? ORDER BY json_extract(body,'$.due'),id LIMIT 1`)
    .get(kind, target, now)
  if (!row) return ok(null)
  const task = decode(row)
  const leased = {...task, state: "leased", worker, until: now + ttl,
    fence: task.fence + 1, attempt: task.attempt + 1}
  if (leased.kind === "station") touchOrderById(db, leased.payload?.orderId, now)
  return saveTask(db, leased)
}

function transition(db, c) {
  const row = db.prepare("SELECT body FROM tasks WHERE id=?").get(c.taskId)
  if (!row) return fail("missing")
  const task = decode(row)
  if (c.type === "settle") {
    if (task.state !== "leased" || task.fence !== c.fence || task.until <= c.now) return fail("stale")
    if (c.state === "pending") task.due = c.due
  } else if (c.type === "finish") {
    if (task.kind !== "station" || task.state !== "sent") return fail("conflict")
  } else if (task.state !== "uncertain") return fail("conflict")

  if (task.kind === "station" && terminal(c.state)) {
    const {orderId, nodeId} = task.payload
    const order = decode(db.prepare("SELECT body FROM orders WHERE id=?").get(orderId))
    const node = order.nodes.find(n => n.id === nodeId)
    if (!node?.held || node.state !== "reserved") throw new Error("Broken dispatch reservation")
    node.state = c.state
    saveOrder(db, touchOrder(order, c.now))
  } else if (task.kind === "station") {
    touchOrderById(db, task.payload?.orderId, c.now)
  }
  return saveTask(db, {...task, state: c.state, result: c.result, worker: null, until: null})
}

// The operator ends or restarts one node. `rev` is the ledger revision the host
// based its evidence on, so nothing can be leased, sent or reported in between.
function revise(db, {type, orderId, nodeId, rev, rebind, reason, now}) {
  if (rev !== (db.prepare("SELECT max(rev) AS rev FROM events").get().rev ?? 0)) return fail("stale")
  const all = orders(db)
  const order = all.find(o => o.id === orderId)
  const node = order?.nodes.find(n => n.id === nodeId)
  if (!node) return fail("missing")
  const row = db.prepare("SELECT body FROM tasks WHERE id=?").get(`dispatch:${attemptKey(orderId, node)}`)
  const task = row && decode(row)
  const bKey = nodeBindingKey(order, node) ?? bindingKey(node.station, orderId)
  const old = db.prepare("SELECT version,data FROM records WHERE space='binding' AND key=?").get(bKey)
  if (rebind && !old) return fail("missing")
  if (type === "cancel") {
    if (terminal(node.state) || task?.state === "leased" && task.until > now) return fail("conflict")
    node.state = "failed" // a held slot still waits for the verified release
    if (task) saveTask(db, {...task, state: "failed", worker: null, until: null,
      result: {...task.result, reason: "cancelled", note: reason}})
  } else {
    if (node.state !== "failed" || node.held || all.some(o => o.nodes.some(other =>
      other !== node && other.source === node.source && (other.held || other.state === "done")))) return fail("conflict")
    if (task) saveTask(db, {...task, state: "superseded"})
    node.state = "waiting"
    node.attempt = (node.attempt ?? 1) + 1
  }
  if (rebind) put(db, {space: "binding", key: bKey, version: old.version,
    data: {...JSON.parse(old.data), status: "unbound", sessionID: null}})
  saveOrder(db, touchOrder(order, now))
  return ok(node)
}

function resumeNode(db, {orderId, nodeId, rev, sessionID, reason, now}) {
  if (rev !== (db.prepare("SELECT max(rev) AS rev FROM events").get().rev ?? 0)) return fail("stale")
  const all = orders(db)
  const order = all.find(o => o.id === orderId)
  const node = order?.nodes.find(n => n.id === nodeId)
  if (!node) return fail("missing")
  if (node.state !== "failed" || !node.held || all.some(o => o.nodes.some(other =>
    other !== node && other.source === node.source && (other.held || other.state === "done")))) return fail("conflict")
  const oldTaskId = `dispatch:${attemptKey(orderId, node)}`
  const oldRow = db.prepare("SELECT body FROM tasks WHERE id=?").get(oldTaskId)
  const oldTask = oldRow && decode(oldRow)
  if (oldTask) saveTask(db, {...oldTask, state: "superseded", worker: null, until: null})
  node.attempt = (node.attempt ?? 1) + 1
  node.state = "reserved"
  const newTaskId = `dispatch:${attemptKey(orderId, node)}`
  const {station, source, brief, allow} = node
  const enq = enqueue(db, newTaskId, "station", station,
    {orderId, nodeId, source, brief, ...(allow ? {allow} : {})}, now)
  if (!enq.ok) return enq
  const activeTask = {...enq.value, state: "sent", fence: 1, attempt: 1,
    result: {sessionID, sentAt: now, resumedFrom: oldTaskId, reason}}
  saveTask(db, activeTask)
  saveOrder(db, touchOrder(order, now))
  return ok({node, task: activeTask})
}

function execute(db, c) {
  switch (c.type) {
    case "submit": {
      const order = {
        id: c.order.id,
        createdAt: c.now,
        updatedAt: c.now,
        nodes: c.order.nodes.map(n => ({...n, state: "waiting", held: false})),
      }
      const {changes} = db.prepare("INSERT INTO orders VALUES (?,?) ON CONFLICT(id) DO NOTHING")
        .run(order.id, JSON.stringify(order))
      return changes ? ok(order) : fail("conflict")
    }
    case "reserve":
    case "release": return admission(db, c)
    case "cancel":
    case "retry": return revise(db, c)
    case "resume": return resumeNode(db, c)
    case "put": return put(db, c)
    case "enqueue": return enqueue(db, c.taskId, c.kind, c.target, c.payload, c.due)
    case "lease": return lease(db, c)
    case "settle":
    case "finish":
    case "resolve": return transition(db, c)
    case "batch": {
      const results = []
      db.exec("SAVEPOINT escoffier_batch")
      for (const sub of c.commands) {
        const res = execute(db, {...sub, now: c.now})
        if (!res.ok) {
          db.exec("ROLLBACK TO escoffier_batch")
          db.exec("RELEASE escoffier_batch")
          return res
        }
        results.push(res.value)
      }
      db.exec("RELEASE escoffier_batch")
      return ok(results)
    }
    case "recover": {
      const expired = db.prepare(`SELECT body FROM tasks WHERE json_extract(body,'$.state')='leased'
        AND json_extract(body,'$.until')<=?`).all(c.now)
      for (const row of expired) {
        const task = decode(row)
        saveTask(db, {...task, state: "uncertain", worker: null, until: null})
        if (task.kind === "station") touchOrderById(db, task.payload?.orderId, c.now)
      }
      return ok(expired.length)
    }
  }
}

function digestBody(c) {
  const {now: _now, ...operation} = c
  if (operation.type === "batch" && Array.isArray(operation.commands)) {
    operation.commands = operation.commands.map(({now: _subNow, ...sub}) => sub)
  }
  return createHash("sha256").update(JSON.stringify(operation)).digest("hex")
}

function apply(db, c) {
  const digest = digestBody(c)
  const old = db.prepare("SELECT digest,receipt FROM events WHERE id=?").get(c.id)
  if (old) return old.digest === digest ? {result: ok(JSON.parse(old.receipt)), rev: null} : {result: fail("conflict"), rev: null}
  if (!valid(c)) return {result: fail("invalid"), rev: null}
  const result = execute(db, c)
  let rev = null
  if (result.ok && result.value !== null && result.value !== 0) {
    const info = db.prepare("INSERT INTO events(id,type,now,digest,receipt) VALUES (?,?,?,?,?)")
      .run(c.id, c.type, c.now, digest, JSON.stringify(result.value))
    rev = Number(info.lastInsertRowid)
  }
  return {result, rev}
}

const isTransientBusy = error =>
  [5, 6].includes(error?.errcode & 0xff) ||
  /SQLITE_BUSY|SQLITE_LOCKED|database is locked/i.test(String(error?.message ?? ""))

export async function openPass({file, profile, onWrite = null}) {
  const db = connect(file, profile)
  let closed = false
  let lastRev = (() => {
    try { return db.prepare("SELECT max(rev) AS rev FROM events").get()?.rev ?? 0 } catch { return 0 }
  })()
  let watcher = null
  let watchTimer = null
  const emitWrite = (command, info) => {
    if (typeof onWrite !== "function") return
    try {
      onWrite(command, info)
    } catch {
      // Observer errors must never fail committed writes.
    }
  }
  if (typeof onWrite === "function") {
    const dir = dirname(file)
    const base = basename(file)
    const watched = new Set([base, `${base}-wal`, `${base}-journal`])
    try {
      watcher = watch(dir, (_event, filename) => {
        if (closed || (filename && !watched.has(filename))) return
        if (watchTimer) return
        watchTimer = setTimeout(() => {
          watchTimer = null
          if (closed) return
          try {
            const rev = db.prepare("SELECT max(rev) AS rev FROM events").get()?.rev ?? 0
            if (rev > lastRev) {
              lastRev = rev
              emitWrite(null, {rev, external: true})
            }
          } catch {
            // Ignore transient busy/read errors from external notifications.
          }
        }, 50)
        if (typeof watchTimer.unref === "function") watchTimer.unref()
      })
      watcher.on?.("error", () => {})
      if (typeof watcher.unref === "function") watcher.unref()
    } catch {
      watcher = null
    }
  }
  function close() {
    if (!closed) {
      closed = true
      if (watchTimer) { clearTimeout(watchTimer); watchTimer = null }
      if (watcher) { try { watcher.close() } catch {} watcher = null }
      db.close()
    }
  }
  function run(write, fn) {
    if (closed) throw new Error("Pass closed")
    try {
      return transaction(db, write, () => {
        verify(db, profile)
        return fn()
      })
    } catch (error) {
      if (!isTransientBusy(error)) close()
      throw error
    }
  }
  return {
    async read() { return run(false, () => snapshot(db)) },
    async apply(input) {
      const command = envelope(input)
      if (!command) return fail("invalid")
      const outcome = run(true, () => apply(db, command))
      if (outcome.rev !== null) {
        if (outcome.rev > lastRev) lastRev = outcome.rev
        emitWrite(command, {rev: outcome.rev, value: outcome.result.value})
      }
      return outcome.result
    },
    async close() { close() },
  }
}
