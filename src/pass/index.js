import { createHash, randomUUID } from "node:crypto"
import { watch } from "node:fs"
import { basename, dirname } from "node:path"
import { connect, transaction, verify } from "./storage.js"
import { isSaveAssignment, parkedAttempts, skipInvestigation, ticketReported } from "./failures.js"
import { decisionNode, humanQuestionExpired, inDecisionProfile, obsoleteReason } from "./decisions.js"
import { attemptKey, backlogJob, bindingKey, envelope, isAdmin, nodeBindingKey, replacementError, runningHandoffs, valid } from "./validate.js"

const ok = value => ({ok: true, value})
const fail = code => ({ok: false, code})
const terminal = state => state === "done" || state === "failed" || state === "parked"
const decode = row => JSON.parse(row.body)
const orders = db => db.prepare("SELECT body FROM orders ORDER BY rowid").all().map(decode)

function snapshot(db) {
  // The event list is never trimmed, so read only its last revision.
  const {rev} = db.prepare("SELECT max(rev) AS rev FROM events").get()
  const records = db.prepare("SELECT * FROM records ORDER BY rowid").all()
    .map(row => ({...row, data: JSON.parse(row.data)}))
  const tasks = db.prepare("SELECT body FROM tasks ORDER BY rowid").all().map(decode)
  const all = orders(db)
  // Derive from this attempt, not a permanent state transition: a manual
  // retry can reopen failed prerequisites. Admission still requires done.
  const parked = parkedAttempts(records)
  for (const order of all) {
    if (order.replacedBy) continue
    const queue = order.nodes.filter(n => n.state === "parked" ||
      n.state === "failed" && parked.has(`dispatch:${attemptKey(order.id, n)}`))
    if (!queue.length) continue
    const children = new Map()
    for (const node of order.nodes) {
      if (node.state !== "waiting") continue
      for (const id of node.after) {
        if (!children.has(id)) children.set(id, [])
        children.get(id).push(node)
      }
    }
    for (const parent of queue) {
      for (const node of children.get(parent.id) ?? []) {
        if (node.state !== "waiting") continue
        node.state = "parked"
        node.parkReason = `prerequisite ${parent.id} parked`
        queue.push(node)
      }
    }
  }
  return {rev: rev ?? 0, orders: all, tasks, records}
}

// A pending proposal may bind a form and reach a final decision. Only the
// host verifies consent. Neither the frozen proposal nor a decision can change.
function advancesDecision(previous, next) {
  if (previous?.status !== "pending" || !next?.status) return false
  if (previous.formId != null && previous.formId !== next.formId) return false
  if (previous.kind === "human_decision" && next.status === "superseded") return false // lifecycle only
  const isHumanAnswer = previous.kind === "human_decision" && next.status === "consumed"
  const frozen = ({status, formId, consumedAt, settledAt, answer, ...rest}) =>
    JSON.stringify(isHumanAnswer ? rest : {...rest, answer})
  return frozen(previous) === frozen(next)
}

function humanDecisions(db, profile, orderId = null, nodeId = null) {
  const scope = orderId === null ? "" : `AND json_extract(data,'$.status')='pending'
    AND json_extract(data,'$.orderId')=? AND json_extract(data,'$.nodeId')=?`
  return db.prepare(`SELECT key,data FROM records WHERE space='decision'
    AND json_extract(data,'$.kind')='human_decision' ${scope} ORDER BY rowid DESC`)
    .all(...(orderId === null ? [] : [orderId, nodeId]))
    .map(row => ({key: row.key, data: JSON.parse(row.data)}))
    .filter(({data}) => inDecisionProfile(data, profile))
}

function supersede(db, {key, data}, reason, now) {
  db.prepare("UPDATE records SET version=version+1,data=? WHERE space='decision' AND key=?")
    .run(JSON.stringify({...data, status: "superseded", settledAt: now, supersededReason: reason}), key)
}

function closeQuestions(db, orderId, node, reason, now) {
  const {profile} = db.prepare("SELECT profile FROM metadata").get()
  for (const record of humanDecisions(db, profile, orderId, node.id)) {
    if (record.data.stationId == null || record.data.stationId === node.station)
      supersede(db, record, reason, now)
  }
}

function staleQuestionReason(db, data, node) {
  const id = `dispatch:${attemptKey(data.orderId, node)}`
  const row = db.prepare("SELECT body FROM tasks WHERE id=?").get(id)
  const dismissal = db.prepare("SELECT data FROM records WHERE space='dismissed' AND key=?").get(data.orderId)
  const marker = dismissal && JSON.parse(dismissal.data)
  return obsoleteReason(data, node, row && decode(row), marker)
}

// Compare ledger revisions, not clocks. Batches store the ordered results
// of their commands (including report/finish and answer/resume).
function predatesTransition(db, {key, data}, node) {
  const done = node.state === "done" && node.held
  const tasklessRetry = data.taskId == null && node.attempt > 1
  if (!done && !tasklessRetry) return false
  const creation = db.prepare(`SELECT rev FROM events WHERE id=? AND type='put'
    AND json_extract(receipt,'$.space')='decision' AND json_extract(receipt,'$.key')=?`)
    .get(`decision:escalate:${key}`, key)
  if (!creation) return false
  const current = `dispatch:${attemptKey(data.orderId, node)}`
  const prior = `dispatch:${attemptKey(data.orderId, {id: node.id, attempt: node.attempt - 1})}`
  const events = db.prepare(`SELECT type,receipt FROM events WHERE rev>? AND
    type IN ('settle','finish','resolve','retry','reserve','resume','batch') ORDER BY rev`)
  let retried = false
  for (const event of events.iterate(creation.rev)) {
    const receipt = JSON.parse(event.receipt)
    for (const result of event.type === "batch" ? receipt : [receipt]) {
      // Retry receipts lack orderId. Require the matching dispatch too;
      // reservation alone could follow a question asked while waiting.
      if (tasklessRetry && result?.state === "waiting" && result.id === node.id &&
          result.station === node.station && result.source === node.source && result.attempt === node.attempt)
        retried = true
      const task = result?.task ?? result
      if (task?.kind !== "station" || task.target !== node.station ||
          task.payload?.orderId !== data.orderId || task.payload?.nodeId !== node.id) continue
      if (done && task.id === current && task.state === "done") return true
      if (!tasklessRetry) continue
      if (task.id === prior && task.state === "failed") return true
      if (task.id === current && (
        retried && task.state === "pending" && task.fence === 0 ||
        result.task && task.state === "sent" && task.result?.resumedFrom === prior
      )) return true
    }
  }
  return false
}

// Only the old supervisor generated this question. A station can use the same
// reason code, so require the frozen actor, exact attempt and matching payload.
function retireRecoveryLimit(db, {key, data}, node, now) {
  const {orderId, nodeId, taskId, stationId, proposal, reason} = data
  if (reason !== "max_auto_recovers_exceeded" || data.category != null ||
      proposal?.actor !== "supervisor" || proposal.proposalId !== key || proposal.action !== "human_decision" ||
      stationId !== node.station || taskId !== `dispatch:${attemptKey(orderId, node)}` ||
      !Object.entries({orderId, nodeId, taskId, stationId, reason}).every(([k,v]) => proposal.payload?.[k] === v)) return false
  const followKey = `${orderId}:${nodeId}`
  const old = db.prepare("SELECT version,data FROM records WHERE space='followthrough' AND key=?").get(followKey)
  const follow = old ? JSON.parse(old.data) : {}
  if (follow.lastTaskId && follow.lastTaskId !== taskId || follow.decisionId && follow.decisionId !== key) return false
  const row = db.prepare("SELECT body FROM tasks WHERE id=?").get(taskId)
  const task = row && decode(row)
  if (!["sent", "uncertain", "failed"].includes(task?.state) || task.target !== stationId) return false
  // Never stop a live cook on database open. Leave that proof to the local worker.
  const parked = task.state === "failed" ? {parkReason: reason, parkedAt: now} : {parkPending: true}
  return put(db, {space: "followthrough", key: followKey, version: old?.version ?? 0,
    data: {...follow, orderId, nodeId, stationId, lastTaskId: taskId, escalated: false,
      decisionId: null, nextActionAt: null, ...parked}}).ok
}

// Records are inserted once, then updated in place. A later question (even
// one already answered) supersedes an earlier one, independent of clock skew.
function reconcileQuestions(db, profile) {
  const records = humanDecisions(db, profile)
  if (!records.some(r => r.data.status === "pending")) return null
  const all = orders(db)
  const seen = new Set()
  const closed = []
  const now = Date.now()
  for (const record of records) {
    const {data, key} = record
    const node = decisionNode(all, data)
    if (!node || data.stationId != null && data.stationId !== node.station) continue
    const current = data.taskId == null || data.taskId === `dispatch:${attemptKey(data.orderId, node)}`
    if (data.status === "pending") {
      const reason = staleQuestionReason(db, data, node) ??
        (current && retireRecoveryLimit(db, record, node, now) ? "recovery_parked" : null)
      if (reason || current && (seen.has(node) || predatesTransition(db, record, node))) {
        supersede(db, record, reason ?? (seen.has(node) ? "replaced" : "later_transition"), now)
        closed.push(key)
        continue
      }
    }
    if (current && ["pending", "consumed"].includes(data.status)) seen.add(node)
  }
  if (!closed.length) return null
  const receipt = JSON.stringify(closed)
  return db.prepare("INSERT INTO events(id,type,now,digest,receipt) VALUES (?,?,?,?,?)")
    .run(`reconcile:${randomUUID()}`, "reconcile", now, createHash("sha256").update(receipt).digest("hex"), receipt).lastInsertRowid
}

function decisionOrders(db, data) {
  if (data?.kind === "human_decision") return [data.orderId]
  const {action, payload} = data?.proposal ?? {}
  if (action === "dispatch_order" && Array.isArray(payload?.order?.replaces)) return payload.order.replaces
  if (action === "answer_decision" && typeof payload?.decisionId === "string")
    return [db.prepare("SELECT json_extract(data,'$.orderId') AS id FROM records WHERE space='decision' AND key=?")
      .get(payload.decisionId)?.id]
  if (["cancel_node", "retry_node", "dismiss_node"].includes(action)) return [payload?.orderId]
  return []
}

function replaced(db, id) {
  return typeof id === "string" && db.prepare("SELECT json_extract(body,'$.replacedBy') AS successor FROM orders WHERE id=?").get(id)?.successor
}

function put(db, {space, key, version, data, now, rev}) {
  if (rev != null && rev !== (db.prepare("SELECT max(rev) AS rev FROM events").get().rev ?? 0)) return fail("stale")
  const old = db.prepare("SELECT version,data FROM records WHERE space=? AND key=?").get(space, key)
  if ((old?.version ?? 0) !== version) return fail("stale")
  if (space === "delivery" && data?.ticket?.status) {
    const row = db.prepare("SELECT body FROM tasks WHERE id=?").get(key)
    const task = row && decode(row)
    if (task?.kind !== "station" || !["sent", "leased", "uncertain"].includes(task.state) ||
        task.target !== data.stationId || task.payload.source !== data.source || key !== data.taskId) return fail("stale")
  }
  // A slow session lookup must not revive an old nudge or correction after
  // verification. Saving a checkout remains independent of ticket status.
  if (space === "notify" && data?.status === "sending" && data.taskId && !isSaveAssignment(data)) {
    if (data.headVersion != null) {
      const head = db.prepare("SELECT version FROM records WHERE space='head' AND key='current'").get()
      if ((head?.version ?? 0) !== data.headVersion) return fail("stale")
    }
    const row = db.prepare("SELECT data FROM records WHERE space='delivery' AND key=?").get(data.taskId)
    const receipt = row && JSON.parse(row.data)
    if (ticketReported(receipt)) {
      // Only the terminal Head notice for this verified receipt may pass.
      if (receipt.ticket.status !== "verified" || receipt.notifyHead !== true ||
          data.source !== "projected" || data.recipient || data.kind !== "task_terminal" ||
          data.outcome !== receipt.outcome || data.stationId !== receipt.stationId ||
          key !== `order:${data.orderId}:node:${data.nodeId}:task:${data.taskId}:outcome:${data.outcome}`) return fail("stale")
      const taskRow = db.prepare("SELECT body FROM tasks WHERE id=?").get(data.taskId)
      const task = taskRow && decode(taskRow)
      if (task?.kind !== "station" || task.state !== data.outcome ||
          task.payload.orderId !== data.orderId || task.payload.nodeId !== data.nodeId) return fail("stale")
    }
  }
  if (old && (space === "ticket" || space === "decision" &&
      !advancesDecision(JSON.parse(old.data), data))) return fail("conflict")
  if (space === "decision" && decisionOrders(db, data).some(id => replaced(db, id)) ||
      space === "dismissed" && replaced(db, key) ||
      space === "notify" && data?.status === "sending" && !isSaveAssignment(data) && replaced(db, data.orderId))
    return fail("stale")
  if (space === "decision" && data?.kind === "human_decision") {
    const {profile} = db.prepare("SELECT profile FROM metadata").get()
    if (!inDecisionProfile(data, profile)) return fail("conflict")
    if (old && data.status === "consumed" && humanQuestionExpired(data, now)) return fail("stale")
    const node = decisionNode(orders(db), data)
    if (node) {
      if (data.stationId != null && data.stationId !== node.station ||
          data.taskId != null && data.taskId !== `dispatch:${attemptKey(data.orderId, node)}` ||
          staleQuestionReason(db, data, node)) return fail("stale")
      if (!old && data.status === "pending") closeQuestions(db, data.orderId, node, "replaced", now)
    }
  }
  if (space === "dismissed" && Array.isArray(data?.taskIds)) {
    if (data.orderId != null && data.orderId !== key) return fail("conflict")
    const order = orders(db).find(o => o.id === key)
    for (const node of order?.nodes ?? []) {
      if (node.state === "failed" && data.taskIds.includes(`dispatch:${attemptKey(key, node)}`))
        closeQuestions(db, key, node, "dismissed", now)
    }
  }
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
    if (node.state === "done") closeQuestions(db, orderId, node, "released", now)
    node.held = false
    saveOrder(db, touchOrder(order, now))
    return ok(node)
  }
  if (order.replacedBy || node.state !== "waiting") return fail("conflict")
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

  if (c.state === "parked" || c.result?.ticket?.status === "verified") {
    const row = db.prepare("SELECT data FROM records WHERE space='delivery' AND key=?").get(task.id)
    const receipt = row && JSON.parse(row.data)
    if (task.kind !== "station" || receipt?.ticket?.status !== "verified" ||
        receipt.outcome !== c.state || receipt.ticket.outcome !== c.result?.ticket?.outcome) return fail("conflict")
  }
  if (task.kind === "station" && terminal(c.state)) {
    const {orderId, nodeId} = task.payload
    const order = decode(db.prepare("SELECT body FROM orders WHERE id=?").get(orderId))
    const node = order.nodes.find(n => n.id === nodeId)
    if (!node?.held || node.state !== "reserved") throw new Error("Broken dispatch reservation")
    node.state = c.state
    if (c.state === "done" || c.state === "parked") closeQuestions(db, orderId, node, "completed", c.now)
    saveOrder(db, touchOrder(order, c.now))
  } else if (task.kind === "station") {
    touchOrderById(db, task.payload?.orderId, c.now)
  }
  return saveTask(db, {...task, state: c.state, result: c.result, worker: null, until: null})
}

function backlogState(db, order) {
  const job = backlogJob(order)
  if (!job) return null
  const row = db.prepare("SELECT data FROM records WHERE space='backlog' AND key=?").get(job)
  return row && JSON.parse(row.data)
}

// Submission and both reopening paths must make the same decision inside SQLite.
function conflictingHandoff(db, order, all, latest = backlogState(db, order)) {
  const job = backlogJob(order)
  if (!job) return false
  const activeOrders = Array.isArray(latest?.activeOrders) ? latest.activeOrders : []
  const otherPending = activeOrders.some(e => e?.state === "pending_submit" && e.orderId !== order.id) ||
    (latest?.state === "pending_submit" && latest.orderId !== order.id)
  if (otherPending) return true
  const maxConcurrent = Number.isSafeInteger(latest?.effectiveMax) && latest.effectiveMax >= 1 ? latest.effectiveMax : 1
  const latestIds = [
    ...(latest?.orderId ? [latest.orderId] : []),
    ...activeOrders.map(e => e?.orderId).filter(Boolean),
  ]
  return runningHandoffs(all ?? orders(db), job, latestIds, order.id).length >= maxConcurrent
}

// The operator ends or restarts one node. `rev` is the ledger revision the host
// based its evidence on, so nothing can be leased, sent or reported in between.
function revise(db, {type, orderId, nodeId, rev, rebind, reason, now}) {
  if (rev !== (db.prepare("SELECT max(rev) AS rev FROM events").get().rev ?? 0)) return fail("stale")
  const all = orders(db)
  const order = all.find(o => o.id === orderId)
  const node = order?.nodes.find(n => n.id === nodeId)
  if (!node) return fail("missing")
  if (order.replacedBy) return fail("conflict")
  const row = db.prepare("SELECT body FROM tasks WHERE id=?").get(`dispatch:${attemptKey(orderId, node)}`)
  const task = row && decode(row)
  const bKey = nodeBindingKey(order, node) ?? bindingKey(node.station, orderId)
  const old = db.prepare("SELECT version,data FROM records WHERE space='binding' AND key=?").get(bKey)
  if (rebind && !old) return fail("missing")
  if (type === "cancel") {
    const delivery = task && db.prepare("SELECT data FROM records WHERE space='delivery' AND key=?").get(task.id)
    if (delivery && ticketReported(JSON.parse(delivery.data))) return fail("conflict")
    if (terminal(node.state) || task?.state === "leased" && task.until > now) return fail("conflict")
    node.state = "failed" // a held slot still waits for the verified release
    if (task) saveTask(db, {...task, state: "failed", worker: null, until: null,
      result: {...task.result, reason: "cancelled", note: reason}})
  } else {
    if (node.state !== "failed" || node.held || conflictingHandoff(db, order, all) || all.some(o => o.nodes.some(other =>
      other !== node && other.source === node.source && (other.held || other.state === "done")))) return fail("conflict")
    if (task) saveTask(db, {...task, state: "superseded"})
    node.state = "waiting"
    node.attempt = (node.attempt ?? 1) + 1
  }
  closeQuestions(db, orderId, node, type, now)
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
  if (order.replacedBy) return fail("conflict")
  // Do not supersede the attempt whose manager mutex may still need recovery.
  const retirement = db.prepare("SELECT data FROM records WHERE space='board-retire' AND key=?").get(attemptKey(orderId, node))
  if (retirement && JSON.parse(retirement.data).state === "preparing") return fail("conflict")
  if (node.state !== "failed" || !node.held || conflictingHandoff(db, order, all) || all.some(o => o.nodes.some(other =>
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
  closeQuestions(db, orderId, node, "resume", now)
  const activeTask = {...enq.value, state: "sent", fence: 1, attempt: 1,
    result: {sessionID, sentAt: now, resumedFrom: oldTaskId, reason}}
  saveTask(db, activeTask)
  saveOrder(db, touchOrder(order, now))
  return ok({node, task: activeTask})
}

function execute(db, c) {
  switch (c.type) {
    case "submit": {
      const backlog = backlogState(db, c.order)
      if (conflictingHandoff(db, c.order, undefined, backlog)) return fail("conflict")
      // A Sous Chef lookup can outlive the attempt that prompted it. Check
      // that attempt under the same write lock as the new order.
      if (c.ifTask) {
        const row = db.prepare("SELECT body FROM tasks WHERE id=?").get(c.ifTask.id)
        const task = row && decode(row)
        // An early report can arrive before the uncertain dispatch is settled.
        const delivery = db.prepare("SELECT data FROM records WHERE space='delivery' AND key=?").get(c.ifTask.id)
        const follow = db.prepare("SELECT data FROM records WHERE space='followthrough' AND key=?")
          .get(`${task?.payload?.orderId}:${task?.payload?.nodeId}`)
        if (task?.kind !== "station" || task.state !== c.ifTask.state ||
            skipInvestigation(task, delivery && JSON.parse(delivery.data), follow && JSON.parse(follow.data)) ||
            replaced(db, task.payload.orderId) ||
            db.prepare("SELECT 1 FROM records WHERE space='dismissed' AND key=?").get(task.payload.orderId))
          return fail("stale")
      }
      const replaces = c.order.replaces ?? []
      const all = replaces.length ? orders(db) : []
      const error = replacementError(all, replaces)
      if (error) return {ok: false, ...error}
      // Keep provenance after the scheduler releases the slot and rotates history.
      const [node] = c.order.nodes
      const scheduled = backlog?.stationId === node.station && Array.isArray(backlog.activeOrders) &&
        backlog.activeOrders.some(e => e?.state === "pending_submit" && e.submitId === c.id &&
          e.orderId === c.order.id && e.nodeId === node.id && e.source === node.source && e.handedOffAt === c.now)
      const order = {
        id: c.order.id,
        ...(scheduled ? {backlogJobId: backlog.jobId} : {}),
        ...(replaces.length ? {replaces} : {}),
        createdAt: c.now,
        updatedAt: c.now,
        nodes: c.order.nodes.map(n => ({...n, state: "waiting", held: false})),
      }
      const {changes} = db.prepare("INSERT INTO orders VALUES (?,?) ON CONFLICT(id) DO NOTHING")
        .run(order.id, JSON.stringify(order))
      if (!changes) return fail("conflict")
      if (replaces.length) {
        // Keep attempts, reports and holds intact. Only release may still
        // change the old nodes; a successor's outcome never reopens them.
        const ids = new Set(replaces)
        for (const old of all) {
          if (ids.has(old.id)) saveOrder(db, touchOrder({...old, replacedBy: order.id}, c.now))
        }
        const pending = db.prepare("SELECT key,data FROM records WHERE space='decision' AND json_extract(data,'$.status')='pending'").all()
        const {profile} = db.prepare("SELECT profile FROM metadata").get()
        for (const row of pending) {
          const data = JSON.parse(row.data)
          if (inDecisionProfile(data, profile) && decisionOrders(db, data).some(id => ids.has(id)))
            supersede(db, {key: row.key, data}, "order_replaced", c.now)
        }
      }
      return ok(order)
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
  let reconciled
  try {
    reconciled = transaction(db, true, () => {
      verify(db, profile)
      return reconcileQuestions(db, profile)
    })
  } catch (error) {
    db.close()
    throw error
  }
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
  if (reconciled !== null) emitWrite(null, {rev: Number(reconciled), external: true})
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
