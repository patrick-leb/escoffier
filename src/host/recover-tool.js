import { attemptKey, bindingKey, nodeBindingKey } from "../pass/validate.js"
import { decisionNode, humanQuestionExpired, inDecisionProfile, obsoleteReason, pendingQuestion } from "../pass/decisions.js"
import { noRetryReason } from "../pass/failures.js"
import { failedTaskIds } from "../rail/progress.js"
import { freezeProposal, requestAndVerifyConsent } from "./consent.js"
import { STATION_AGENT_ID, TERMINAL_OUTCOMES, clampString, hasExactKeys, isPlainObject, isSafeId } from "./constants.js"
import { ORDER_RECIPIENT, SUPERVISOR_RECIPIENT, enqueueNotifyEvent } from "./notifications.js"
import { revalidateBoundRoot } from "./sessions.js"
import { RECONCILE } from "./review.js"

const IDLE_WAIT_MS = 1_500
// Pass refuses longer cancel and retry reasons.
const MAX_REASON_LEN = 1_000
const ACTIONS = { cancel: ["waiting", "reserved"], retry: ["reserved", "failed"], dismiss: ["failed"] }
const ALL_ACTIONS = [...Object.keys(ACTIONS), "answer"]
const IN_FLIGHT = new Set(["leased", "sent", "uncertain"])

const refuse = (reason, nextAction, extra = {}) => ({ ok: false, code: "blocked", reason, ...extra, nextAction })
const retryAfter = instruction => `${instruction} Then retry the node with pass_recover.`
const findRecord = (snap, space, key) => snap.records.find((r) => r.space === space && r.key === key) ?? null

/** Only OpenCode's own "not found" counts as missing. Any other read error must stop the recovery. */
async function getSession(ctx, sessionID) {
  try {
    return await ctx.session.get({ sessionID })
  } catch (err) {
    if (err?._tag === "SessionNotFoundError") return null
    throw err
  }
}

/** A cook and every subagent under it. */
async function sessionTree(ctx, rootID) {
  const ids = [rootID]
  for (const parentID of ids) {
    let cursor
    do {
      const page = await ctx.session.list(cursor ? { cursor } : { parentID })
      ids.push(...page.data.map((s) => s.id))
      cursor = page.cursor?.next
    } while (cursor)
  }
  return ids
}

/** `session.wait` answers at once for an idle session, so no answer means that something still runs. */
async function areIdle(ctx, ids) {
  let timer
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(false), IDLE_WAIT_MS)
  })
  try {
    return await Promise.race([Promise.all(ids.map((sessionID) => ctx.session.wait({ sessionID }))).then(() => true), timeout])
  } finally {
    clearTimeout(timer)
  }
}

function resolveBindingKey(snap, station, orderId, nodeId = null) {
  if (nodeId) {
    const order = snap.orders?.find((o) => o.id === orderId)
    const node = order?.nodes?.find((n) => n.id === nodeId)
    if (order && node) return nodeBindingKey(order, node)
  }
  return bindingKey(station, orderId)
}

const boundTo = (snap, station, orderId, nodeId = null) =>
  findRecord(snap, "binding", resolveBindingKey(snap, station, orderId, nodeId))?.data

// Uncertain and leased tasks may not have recorded a session. They could only have used the bound one.
const sessionOf = (snap, task) =>
  task.result?.sessionID ?? boundTo(snap, task.target, task.payload.orderId, task.payload.nodeId)?.sessionID ?? null

/** A terminal report can arrive before the cook or its helpers have stopped. */
export async function failedCookIdle(ctx, snap, task) {
  try {
    const id = task && sessionOf(snap, task)
    if (!id || !(await getSession(ctx, id))) return true
    return await areIdle(ctx, await sessionTree(ctx, id))
  } catch {
    return false
  }
}

const sessionIsShared = (snap, task, sessionID) =>
  snap.tasks.some((t) => t.kind === "station" && t.id !== task.id && IN_FLIGHT.has(t.state) && sessionOf(snap, t) === sessionID)

/**
 * Proves that no cook works, or will start to work, on this task.
 * An interrupted session keeps its queued prompts and runs them on the next wake. So unless the
 * old prompt was already read, the order must move to a new session (`rebind`).
 */
async function stopCook(ctx, snap, task) {
  const sessionID = task && IN_FLIGHT.has(task.state) ? sessionOf(snap, task) : null
  const session = sessionID && (await getSession(ctx, sessionID))
  if (!session) return { ok: true, rebind: false }

  const ids = await sessionTree(ctx, sessionID)
  const idle = await areIdle(ctx, ids)
  if (idle) {
    const messages = await ctx.session.context({ sessionID })
    if (messages.some((m) => m?.metadata?.escoffierDispatchId === task.id)) return { ok: true, rebind: false }
  }
  if (sessionIsShared(snap, task, sessionID)) {
    return refuse(
      "station_session_shared",
      "Other steps of this order use the same station session, so it cannot be interrupted. Wait until it is idle, or stop or delete that session in OpenCode, then ask again.",
      { sessionID },
    )
  }
  if (!idle) {
    if (session.agent !== STATION_AGENT_ID) {
      return refuse("station_session_in_use", "The station session now runs another agent. Stop it in OpenCode, then ask again.", { sessionID })
    }
    await Promise.all(ids.map((id) => ctx.session.interrupt({ sessionID: id })))
    // List again: a subagent may have started just before the interrupt.
    if (!(await areIdle(ctx, await sessionTree(ctx, sessionID)))) {
      return refuse("cook_still_running", "The cook did not stop. Stop its session in OpenCode, then ask again.", { sessionID })
    }
  }
  return { ok: true, rebind: boundTo(snap, task.target, task.payload.orderId, task.payload.nodeId)?.sessionID === sessionID }
}

// Parking an in-flight attempt needs the same stop proof and revision fence as
// cancel, but must not mark a user cancellation or settle any open question.
export async function parkAttempt({ ctx, pass, worker, task, marker, profile }) {
  const { orderId, nodeId } = task.payload
  const snap = await pass.read()
  if (snap.orders.some(order => order.id === orderId && order.replacedBy)) return false
  const current = snap.tasks.find(t => t.id === task.id)
  if (current?.state !== task.state) return false
  const { id, now } = marker
  if (pendingQuestion(snap, task.payload, task.id, profile, now)) return false
  const delivery = findRecord(snap, "delivery", task.id)?.data
  if (delivery?.outcome === RECONCILE) return false
  const reason = noRetryReason(current, delivery)
  if (reason && reason !== marker.data.parkReason) return false
  const commands = [{ ...marker, rev: snap.rev }]
  if (task.state !== "failed") {
    if (TERMINAL_OUTCOMES.has(findRecord(snap, "delivery", task.id)?.data?.outcome)) return false
    const stopped = await stopCook(ctx, snap, current)
    if (!stopped.ok) return false
    if (stopped.rebind) {
      const key = resolveBindingKey(snap, task.target, orderId, nodeId)
      const binding = findRecord(snap, "binding", key)
      commands.push({ type: "put", id: `unbind:${id}`, now, space: "binding", key, version: binding.version,
        data: { ...binding.data, status: "unbound", sessionID: null } })
    }
    commands.push({ type: task.state === "sent" ? "finish" : "resolve", id: `stop:${id}`, now,
      taskId: task.id, state: "failed", result: { ...current.result, reason: marker.data.parkReason } })
  }
  const saved = await pass.apply({ type: "batch", id: `park:${id}`, now, commands })
  if (!saved.ok) return false
  await worker.releaseNode({ orderId, nodeId })
  return true
}

/** A missing or switched bound session blocks every later dispatch of its order. Let the order bind a new one. */
async function bindingNeedsReset(ctx, snap, stationReg, orderId, nodeId = null) {
  const binding = boundTo(snap, stationReg.id, orderId, nodeId)
  if (binding?.status !== "ready") return { ok: true, rebind: false }
  if (typeof binding.sessionID !== "string" || !binding.sessionID) return { ok: true, rebind: true, reason: "order_session_not_ready" }
  const session = await getSession(ctx, binding.sessionID)
  if (!session) return { ok: true, rebind: true, reason: "bound_session_missing" }
  const check = await revalidateBoundRoot({ ctx, binding, expectedRoot: stationReg.root, expectedAgent: STATION_AGENT_ID })
  if (check.ok) return { ok: true, rebind: false, sessionID: binding.sessionID }
  if (!(await areIdle(ctx, await sessionTree(ctx, binding.sessionID)))) {
    return refuse("station_session_in_use", retryAfter("The station session changed. Wait for it to finish or stop it in OpenCode."), {
      sessionID: binding.sessionID,
    })
  }
  return { ok: true, rebind: true, reason: check.reason }
}

function createRecoverRunner({ ctx, pass, state, worker, now }) {
  async function checkRetry(orderId, nodeId) {
    const safe = await worker.releaseNode({ orderId, nodeId, checkOnly: true })
    if (safe.ok) return safe
    return refuse(safe.reason, retryAfter("Station Chef de Partie must verify and reconcile the previous checkout and branch."), {
      worktreePath: safe.worktreePath, branch: safe.branch,
    })
  }

  /** Checks that change nothing. They run before consent and again after it. */
  async function inspect(snap, { orderId, nodeId, action }) {
    const order = snap.orders.find((o) => o.id === orderId)
    if (order?.replacedBy) return refuse("order_replaced", `Check pass_status for ${order.replacedBy} instead.`)
    const node = order?.nodes.find((n) => n.id === nodeId)
    if (!node) return { ok: false, code: "missing", reason: "node_not_found" }
    const taskId = `dispatch:${attemptKey(orderId, node)}`
    const task = snap.tasks.find((t) => t.id === taskId) ?? null
    const report = findRecord(snap, "delivery", taskId)?.data
    if (report?.outcome === RECONCILE) return refuse(RECONCILE, report.summary)
    if (!ACTIONS[action].includes(node.state)) {
      return { ok: false, code: "conflict", reason: `cannot_${action}_${node.state}_node` }
    }
    // Hiding an order must never hide running work or a slot that is still taken.
    if (action === "dismiss" && order.nodes.some((n) => n.held || n.state === "reserved")) {
      return refuse("order_still_active", "Other work in this order still runs, or a slot waits for its worktree to be cleaned up. Dismiss it after that.")
    }
    if (task?.state === "leased" && task.until > now()) {
      return refuse("dispatch_in_progress", "The prompt is being sent right now. Ask again after retryAt.", { retryAt: task.until })
    }
    if (IN_FLIGHT.has(task?.state) && (report?.ticket?.status === "pending" || TERMINAL_OUTCOMES.has(report?.outcome))) {
      return refuse("report_already_received", "The station has already reported. Its next tick records the result; check pass_status.")
    }
    if (action === "retry") {
      if (!state.policy.stationsById.has(node.station)) return { ok: false, code: "missing", reason: "unregistered_station" }
      const safe = await checkRetry(orderId, nodeId)
      if (!safe.ok) return safe
    }
    return { ok: true, order, node, task, taskId }
  }

  function inspectDecision(snap, decisionId, at = now()) {
    const rec = findRecord(snap, "decision", decisionId)
    if (!rec || !isPlainObject(rec.data)) return { ok: false, code: "missing", reason: "decision_not_found" }
    const data = rec.data
    if (data.kind !== "human_decision") return { ok: false, code: "conflict", reason: "decision_not_human_decision" }
    if (!inDecisionProfile(data, state.policy.profile)) return { ok: false, code: "denied", reason: "profile_mismatch" }
    const stale = { ok: false, code: "conflict", reason: "decision_superseded", nextAction: "Check pass_status for the current question." }
    if (data.status === "superseded") return stale
    if (data.status !== "pending") return { ok: false, code: "conflict", reason: "decision_already_settled", status: data.status }
    if (humanQuestionExpired(data, at)) return { ok: false, code: "conflict", reason: "decision_expired" }
    const node = decisionNode(snap.orders, data)
    if (node) {
      const taskId = `dispatch:${attemptKey(data.orderId, node)}`
      const task = snap.tasks.find(t => t.id === taskId)
      if ((data.taskId != null && data.taskId !== taskId) || (data.stationId != null && data.stationId !== node.station) ||
          obsoleteReason(data, node, task, findRecord(snap, "dismissed", data.orderId)?.data)) return stale
    }
    return { ok: true, record: rec }
  }

  async function revise(type, { orderId, nodeId, reason }, proposalId, snap, rebind) {
    const res = await pass.apply({
      type, id: `${type}:${proposalId}`, now: now(), orderId, nodeId, rev: snap.rev, rebind, reason,
    })
    return res.ok ? res : { ...res, reason: "kitchen_changed", nextAction: "Something changed during the checks. Check pass_status, then ask again." }
  }

  /** Display only: the order, its task and its reports stay as they are. */
  async function dismiss({ orderId, reason }, proposalId, snap, order) {
    const at = now()
    const res = await pass.apply({
      type: "put", id: `dismiss:${proposalId}`, now: at, space: "dismissed", key: orderId,
      rev: snap.rev,
      version: findRecord(snap, "dismissed", orderId)?.version ?? 0,
      data: { orderId, taskIds: failedTaskIds(order), reason, dismissedAt: at },
    })
    return res.ok ? { ok: true, orderId, action: "dismiss" } : { ...res, reason: "kitchen_changed", nextAction: "Check pass_status, then ask again." }
  }

  async function applyRestart(batch) {
    try {
      return await pass.apply(batch)
    } catch {
      // A lost response can follow a commit. Read the exact receipt without replaying the batch.
      return await pass.receipt(batch) ?? { ok: false, code: "unconfirmed" }
    }
  }

  async function answerDecision({ decisionId, answer }, proposalId) {
    const snap = await pass.read()
    const seen = inspectDecision(snap, decisionId)
    if (!seen.ok) return seen
    const { orderId = null, nodeId = null, taskId = null, stationId = null } = seen.record.data
    const node = decisionNode(snap.orders, seen.record.data)
    let blocked = null
    let retry = null
    let resumeSessionID = null
    if (orderId && nodeId && stationId && node?.state === "failed") {
      try {
        const stationReg = state.policy.stationsById?.get(stationId)
        const binding = stationReg ? await bindingNeedsReset(ctx, snap, stationReg, orderId, nodeId) : { ok: false, reason: "unregistered_station" }
        if (!binding.ok) blocked = binding
        else if (node.held === true) {
          // A held resume sends the answer to the existing session; only a retry can rebind.
          if (binding.sessionID) resumeSessionID = binding.sessionID
          else blocked = refuse(binding.reason ?? "order_session_not_ready", retryAfter("Check the station session and reconcile the held checkout."))
        } else if (node.held === false) {
          const safe = await checkRetry(orderId, nodeId)
          if (safe.ok) retry = binding
          else blocked = safe
        }
      } catch {
        blocked = refuse("station_evidence_unreadable", retryAfter("Restore access to the station session and checkout."))
      }
    }

    let ts = now()
    if (humanQuestionExpired(seen.record.data, ts)) return { ok: false, code: "conflict", reason: "decision_expired" }
    const consumeDecisionCmd = () => ({
      type: "put",
      id: `decision:answer:${proposalId}`,
      now: ts,
      space: "decision",
      key: decisionId,
      version: seen.record.version,
      data: {
        ...seen.record.data,
        answer,
        status: "consumed",
        consumedAt: ts,
        settledAt: ts,
      },
    })

    let res = null
    let activeTaskId = taskId
    let resumed = false
    let reopened = false
    let attempt = null

    if (resumeSessionID) {
      res = await applyRestart({
        type: "batch",
        id: `decision:answer-resume:${proposalId}`,
        now: ts,
        commands: [
          consumeDecisionCmd(),
          {
            type: "resume",
            id: `resume:${proposalId}`,
            now: ts,
            orderId,
            nodeId,
            rev: snap.rev,
            sessionID: resumeSessionID,
            reason: clampString(`Resumed after Executive Chef answered ${decisionId}`, MAX_REASON_LEN),
          },
        ],
      })
      if (res.ok && res.value?.[1]?.task) {
        resumed = true
        attempt = res.value[1].node?.attempt ?? null
        activeTaskId = res.value[1].task.id
      }
    } else if (retry) {
      res = await applyRestart({
        type: "batch",
        id: `decision:answer-retry:${proposalId}`,
        now: ts,
        commands: [
          consumeDecisionCmd(),
          {
            type: "retry",
            id: `retry:${proposalId}`,
            now: ts,
            orderId,
            nodeId,
            rev: snap.rev,
            rebind: retry.rebind,
            reason: clampString(`Reopened after Executive Chef answered ${decisionId}`, MAX_REASON_LEN),
          },
        ],
      })
      if (res.ok && res.value?.[1]) {
        reopened = true
        attempt = res.value[1].attempt ?? null
        activeTaskId = `dispatch:${attemptKey(orderId, res.value[1])}`
      }
    }

    // Only an unchanged, still-pending question can fall back to an answer-only write.
    if (res?.ok === false) {
      const fresh = await pass.read()
      ts = now()
      const current = inspectDecision(fresh, decisionId, ts)
      const target = decisionNode(fresh.orders, seen.record.data)
      if (!current.ok && current.reason === "decision_expired") return current
      if (current.ok && current.record.version === seen.record.version && target && target.attempt === node.attempt &&
          target.station === stationId && !fresh.orders.find(o => o.id === orderId)?.replacedBy) {
        blocked = refuse("kitchen_changed", retryAfter("Check pass_status for changes to the failed attempt."))
        res = null
      }
    }
    if (res === null) res = await pass.apply(consumeDecisionCmd())
    if (!res.ok) {
      return { ...res, reason: "decision_answer_conflict", nextAction: "The decision changed concurrently. Check pass_status for the current question." }
    }
    if (reopened) {
      try {
        const admission = await worker.admitWaitingNodes()
        blocked = admission.blocked.find(b => !b.orderId || (b.orderId === orderId && b.nodeId === nodeId))
      } catch {
        blocked = {
          reason: "admission_unconfirmed",
          nextAction: "The new attempt was created, but admission is unconfirmed. Check pass_status; do not retry it.",
        }
      }
      if (blocked) activeTaskId = null
    }
    if (stationId) {
      await enqueueNotifyEvent({
        pass,
        now,
        eventKey: `supervisor:decision:${decisionId}:answered`,
        orderId,
        nodeId,
        taskId: activeTaskId,
        stationId,
        kind: "human_decision_answered",
        reason: "answered",
        recipient: SUPERVISOR_RECIPIENT,
      }).catch(() => {})
      if (orderId && !reopened && !blocked) {
        const answerText = typeof answer === "string" ? answer : JSON.stringify(answer)
        await enqueueNotifyEvent({
          pass,
          now,
          eventKey: `order:decision:${decisionId}:answered`,
          orderId,
          nodeId,
          taskId: activeTaskId,
          stationId,
          kind: "human_decision_answered",
          reason: "answered",
          recipient: ORDER_RECIPIENT,
          answer: answerText,
        }).catch(() => {})
      }
      void worker?.wakeStations?.().catch?.(() => {})
    } else if (reopened) {
      void worker?.wakeStations?.().catch?.(() => {})
    }
    return {
      ok: true,
      action: "answer",
      decisionId,
      answerSaved: true,
      status: "consumed",
      answer,
      consumedAt: ts,
      settledAt: ts,
      ...(resumed ? { resumed: true, attempt, taskId: activeTaskId } : {}),
      ...(reopened ? { reopened: true, attempt, taskId: activeTaskId ?? undefined } : {}),
      ...(blocked ? {
        resumed: false,
        resumeReason: blocked.reason,
        nextAction: blocked.nextAction ?? (reopened
          ? "The new attempt is waiting for admission. Check pass_status; do not retry it."
          : retryAfter("Resolve the blocker.")),
      } : {}),
    }
  }

  // Check the very snapshot whose revision fences the cancel or retry. Releasing
  // the slot can itself race a report, question or another operator's retry.
  function automaticBlocker(snap, args, taskId) {
    const node = decisionNode(snap.orders, args)
    if (!node || taskId !== `dispatch:${attemptKey(args.orderId, node)}`)
      return { ok: false, code: "stale", reason: "node_already_retried" }
    if (pendingQuestion(snap, args, taskId, state.policy.profile, now()))
      return { ok: false, code: "blocked", reason: "decision_pending" }
    const task = snap.tasks.find(t => t.id === taskId)
    if (noRetryReason(task, findRecord(snap, "delivery", taskId)?.data))
      return { ok: false, code: "blocked", reason: "retry_not_helpful" }
    return null
  }

  async function recover(args, proposalId, approvedTaskId, automatic = false) {
    if (typeof approvedTaskId !== "string" || !approvedTaskId) {
      return { ok: false, code: "invalid", reason: "missing_approved_task_id" }
    }
    const { orderId, nodeId, action } = args
    let snap = await pass.read()
    const blocked = automatic && automaticBlocker(snap, args, approvedTaskId)
    if (blocked) return blocked
    const seen = await inspect(snap, args)
    if (!seen.ok) return seen
    if (seen.taskId !== approvedTaskId) return { ok: false, code: "stale", reason: "node_already_retried" }

    if (action === "dismiss") return dismiss(args, proposalId, snap, seen.order)

    if (seen.node.state !== "failed") {
      // The worktree inspection can take time. Don't interrupt a cook if the
      // evidence changed during that check, even though revise would refuse.
      if (automatic && (await pass.read()).rev !== snap.rev)
        return { ok: false, code: "stale", reason: "kitchen_changed" }
      const stopped = await stopCook(ctx, snap, seen.task)
      if (!stopped.ok) return stopped
      // The revision read before the proof makes this fail if anything was sent or bound since.
      const cancelled = await revise("cancel", args, proposalId, snap, stopped.rebind)
      if (!cancelled.ok) return cancelled
    }

    const released = await worker.releaseNode({ orderId, nodeId })
    if (action === "cancel") {
      return {
        ok: true, orderId, nodeId, action, state: "failed", held: !released.ok,
        ...(released.ok ? {} : { holdReason: released.reason, nextAction: "The slot stays held until the worktree is cleaned up and verified." }),
      }
    }
    if (!released.ok) {
      return refuse(released.reason, "The old attempt is stopped, but its work may still exist. Have it saved and its worktree cleaned up, then retry.", { held: true })
    }

    snap = await pass.read()
    const afterRelease = automatic && automaticBlocker(snap, args, approvedTaskId)
    if (afterRelease) return afterRelease
    const binding = await bindingNeedsReset(ctx, snap, state.policy.stationsById.get(seen.node.station), orderId, nodeId)
    if (!binding.ok) return binding
    const safe = await checkRetry(orderId, nodeId)
    if (!safe.ok) return safe
    const retried = await revise("retry", args, proposalId, snap, binding.rebind)
    if (!retried.ok) return retried
    const admission = await worker.admitWaitingNodes()
    void worker.wakeStations().catch(() => {})
    return {
      ok: true, orderId, nodeId, action, attempt: retried.value.attempt,
      taskId: `dispatch:${attemptKey(orderId, retried.value)}`,
      admitted: admission.admitted, blocked: admission.blocked,
      nextAction: "The new attempt runs asynchronously on its station; check pass_status.",
    }
  }

  return { inspect, inspectDecision, answerDecision, recover }
}

/** Supervisor entry point. Explicitly approved pass_recover calls use the runner directly. */
export async function executeRecoverAction({ ctx, pass, state, worker, now, orderId, nodeId, action, reason, proposalId, approvedTaskId }) {
  const runner = createRecoverRunner({ ctx, pass, state, worker, now })
  return runner.recover({ orderId, nodeId, action, reason: clampString(reason, MAX_REASON_LEN) }, proposalId, approvedTaskId, true)
}

export function createRecoverTool({ ctx, pass, state, worker, now, deps, assertHeadCaller }) {
  let proposalSeq = 0
  const runner = createRecoverRunner({ ctx, pass, state, worker, now })

  async function freezeAndVerifyConsent(context, { action, targets, payload, summary }) {
    const frozen = await freezeProposal({
      pass,
      now,
      proposalId: `prop-recover-${now()}-${++proposalSeq}`,
      profile: state.policy.profile,
      actor: context.agent,
      sessionID: context.sessionID,
      action,
      targets,
      payload,
      policyRev: state.policy.policyRev,
      summary,
      ttlMs: deps.consentTtlMs,
    })
    if (!frozen.ok) return frozen
    const consent = await requestAndVerifyConsent({
      ctx,
      pass,
      state,
      now,
      proposalId: frozen.proposalId,
      sessionID: context.sessionID,
      actor: context.agent,
      currentPolicyRev: state.policy.policyRev,
      source: context.messageID && context.id
        ? { type: "tool", messageID: String(context.messageID), id: String(context.id) }
        : null,
      verifyConsent: deps.verifyConsent ?? null,
      signal: context.signal,
    })
    if (!consent.ok) return { ok: false, code: consent.code, reason: consent.reason }
    return { ok: true, proposalId: frozen.proposalId, proposal: consent.proposal }
  }

  return {
    name: "pass_recover",
    description:
      "End (cancel) or run again (retry) one stuck order node, clear a failed order off the board (dismiss), or record the Executive Chef's answer on a pending human_decision (answer). For cancel/retry/dismiss pass exact keys { orderId, nodeId, action, reason }. For answer pass exact keys { action: \"answer\", decisionId, answer }. Cancel works on waiting or in-flight nodes; retry on in-flight or failed nodes. Dismiss hides its whole order from the live board and briefings without deleting anything. Cancel and retry stop the old cook first, never delete a worktree, and refuse with a reason when they cannot prove that the old work is stopped and clean.",
    input: {
      type: "object",
      properties: {
        orderId: { type: "string" },
        nodeId: { type: "string" },
        decisionId: { type: "string" },
        answer: { type: "string" },
        action: { type: "string", enum: ALL_ACTIONS },
        reason: { type: "string" },
      },
      required: ["action"],
      additionalProperties: false,
    },
    options: { permission: "pass_recover", codemode: false },
    execute: async (input, context) => {
      const content = (payload) => ({ content: JSON.stringify(payload) })
      const auth = assertHeadCaller(context, state)
      if (!auth.ok) return content(auth)

      if (input?.action === "answer") {
        const answer = clampString(input?.answer, MAX_REASON_LEN)
        if (!hasExactKeys(input, ["action", "decisionId", "answer"]) || !isSafeId(input.decisionId) || !answer) {
          return content({ ok: false, code: "invalid", reason: "invalid_recover_args" })
        }
        const seen = runner.inspectDecision(await pass.read(), input.decisionId)
        if (!seen.ok) return content(seen)

        const targetStation = seen.record.data.stationId
        const questionSummary = clampString(seen.record.data.summary ?? seen.record.data.reason ?? "", 200)
        const consent = await freezeAndVerifyConsent(context, {
          action: "answer_decision",
          targets: typeof targetStation === "string" && targetStation ? [targetStation] : [state.policy.profile],
          payload: { action: "answer", decisionId: input.decisionId, answer },
          summary: `Answer human_decision ${input.decisionId}${questionSummary ? ` (${questionSummary})` : ""}: ${answer}`,
        })
        if (!consent.ok) return content(consent)

        return content(await runner.answerDecision(consent.proposal.payload, consent.proposalId))
      }

      const reason = clampString(input?.reason, MAX_REASON_LEN)
      if (!hasExactKeys(input, ["orderId", "nodeId", "action", "reason"]) || !isSafeId(input.orderId) ||
          !isSafeId(input.nodeId) || !Object.hasOwn(ACTIONS, input.action) || !reason) {
        return content({ ok: false, code: "invalid", reason: "invalid_recover_args" })
      }
      const args = { orderId: input.orderId, nodeId: input.nodeId, action: input.action, reason }
      const seen = await runner.inspect(await pass.read(), args)
      if (!seen.ok) return content(seen)

      const consent = await freezeAndVerifyConsent(context, {
        action: `${args.action}_node`,
        targets: [seen.node.station],
        payload: { ...args, taskId: seen.taskId },
        summary: `${args.action[0].toUpperCase()}${args.action.slice(1)} node ${args.nodeId} of order ${args.orderId} on station ${seen.node.station}: ${reason}`,
      })
      if (!consent.ok) return content(consent)

      const { taskId, ...approved } = consent.proposal.payload
      try {
        return content(await runner.recover(approved, consent.proposalId, taskId))
      } catch (err) {
        return content(refuse("station_evidence_unreadable", "OpenCode could not show whether the old cook stopped. Check pass_status, then ask again.", {
          error: clampString(String(err?.message ?? err), 200),
        }))
      }
    },
  }
}
