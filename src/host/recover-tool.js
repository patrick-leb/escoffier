import { attemptKey, bindingKey } from "../pass/validate.js"
import { failedTaskIds } from "../rail/progress.js"
import { freezeProposal, requestAndVerifyConsent } from "./consent.js"
import { STATION_AGENT_ID, TERMINAL_OUTCOMES, clampString, hasExactKeys, isSafeId } from "./constants.js"
import { revalidateBoundRoot } from "./sessions.js"

const IDLE_WAIT_MS = 1_500
// Pass refuses longer cancel and retry reasons.
const MAX_REASON_LEN = 1_000
const ACTIONS = { cancel: ["waiting", "reserved"], retry: ["reserved", "failed"], dismiss: ["failed"] }
const IN_FLIGHT = new Set(["leased", "sent", "uncertain"])

const refuse = (reason, nextAction, extra = {}) => ({ ok: false, code: "blocked", reason, ...extra, nextAction })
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

const boundTo = (snap, station, orderId) => findRecord(snap, "binding", bindingKey(station, orderId))?.data

// Uncertain and leased tasks may not have recorded a session. They could only have used the bound one.
const sessionOf = (snap, task) =>
  task.result?.sessionID ?? boundTo(snap, task.target, task.payload.orderId)?.sessionID ?? null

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
  return { ok: true, rebind: boundTo(snap, task.target, task.payload.orderId)?.sessionID === sessionID }
}

/** A missing or switched bound session blocks every later dispatch of its order. Let the order bind a new one. */
async function bindingNeedsReset(ctx, snap, stationReg, orderId) {
  const binding = boundTo(snap, stationReg.id, orderId)
  if (binding?.status !== "ready") return { ok: true, rebind: false }
  const session = await getSession(ctx, binding.sessionID)
  if (!session) return { ok: true, rebind: true }
  const check = await revalidateBoundRoot({ ctx, binding, expectedRoot: stationReg.root, expectedAgent: STATION_AGENT_ID })
  if (check.ok) return { ok: true, rebind: false }
  if (!(await areIdle(ctx, await sessionTree(ctx, binding.sessionID)))) {
    return refuse("station_session_in_use", "The station session was changed and is still running. Stop it in OpenCode, then ask again.", {
      sessionID: binding.sessionID,
    })
  }
  return { ok: true, rebind: true }
}

export function createRecoverTool({ ctx, pass, state, worker, now, deps, assertHeadCaller }) {
  let proposalSeq = 0

  /** Checks that change nothing. They run before consent and again after it. */
  async function inspect(snap, { orderId, nodeId, action }) {
    const order = snap.orders.find((o) => o.id === orderId)
    const node = order?.nodes.find((n) => n.id === nodeId)
    if (!node) return { ok: false, code: "missing", reason: "node_not_found" }
    const taskId = `dispatch:${attemptKey(orderId, node)}`
    const task = snap.tasks.find((t) => t.id === taskId) ?? null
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
    if (IN_FLIGHT.has(task?.state) && TERMINAL_OUTCOMES.has(findRecord(snap, "delivery", taskId)?.data?.outcome)) {
      return refuse("report_already_received", "The station has already reported. Its next tick records the result; check pass_status.")
    }
    if (action === "retry") {
      if (!state.policy.stationsById.has(node.station)) return { ok: false, code: "missing", reason: "unregistered_station" }
      const safe = node.held ? await worker.releaseNode({ orderId, nodeId, checkOnly: true }) : { ok: true }
      if (!safe.ok) {
        return refuse(safe.reason, "Earlier work may still exist, so nothing was changed. Have it saved and its worktree cleaned up, then retry.")
      }
    }
    return { ok: true, order, node, task, taskId }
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
      version: findRecord(snap, "dismissed", orderId)?.version ?? 0,
      data: { orderId, taskIds: failedTaskIds(order), reason, dismissedAt: at },
    })
    return res.ok ? { ok: true, orderId, action: "dismiss" } : { ...res, reason: "kitchen_changed", nextAction: "Check pass_status, then ask again." }
  }

  async function recover(args, proposalId, approvedTaskId) {
    const { orderId, nodeId, action } = args
    let snap = await pass.read()
    const seen = await inspect(snap, args)
    if (!seen.ok) return seen
    if (seen.taskId !== approvedTaskId) return { ok: false, code: "stale", reason: "node_already_retried" }

    if (action === "dismiss") return dismiss(args, proposalId, snap, seen.order)

    if (seen.node.state !== "failed") {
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
    const binding = await bindingNeedsReset(ctx, snap, state.policy.stationsById.get(seen.node.station), orderId)
    if (!binding.ok) return binding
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

  return {
    name: "pass_recover",
    description:
      "End (cancel) or run again (retry) one stuck order node, or clear a failed order off the board (dismiss). Cancel works on waiting or in-flight nodes; retry on in-flight or failed nodes. Dismiss takes any failed node and hides its whole order from the live board and briefings; nothing is deleted, and a retry brings it back. Cancel and retry stop the old cook first, never delete a worktree, and refuse with a reason when they cannot prove that the old work is stopped and clean.",
    input: {
      type: "object",
      properties: {
        orderId: { type: "string" },
        nodeId: { type: "string" },
        action: { type: "string", enum: Object.keys(ACTIONS) },
        reason: { type: "string" },
      },
      required: ["orderId", "nodeId", "action", "reason"],
      additionalProperties: false,
    },
    options: { permission: "pass_recover", codemode: false },
    execute: async (input, context) => {
      const content = (payload) => ({ content: JSON.stringify(payload) })
      const auth = assertHeadCaller(context, state)
      if (!auth.ok) return content(auth)

      const reason = clampString(input?.reason, MAX_REASON_LEN)
      if (!hasExactKeys(input, ["orderId", "nodeId", "action", "reason"]) || !isSafeId(input.orderId) ||
          !isSafeId(input.nodeId) || !Object.hasOwn(ACTIONS, input.action) || !reason) {
        return content({ ok: false, code: "invalid", reason: "invalid_recover_args" })
      }
      const args = { orderId: input.orderId, nodeId: input.nodeId, action: input.action, reason }
      const seen = await inspect(await pass.read(), args)
      if (!seen.ok) return content(seen)

      const frozen = await freezeProposal({
        pass,
        now,
        proposalId: `prop-recover-${now()}-${++proposalSeq}`,
        profile: state.policy.profile,
        actor: context.agent,
        sessionID: context.sessionID,
        action: `${args.action}_node`,
        targets: [seen.node.station],
        payload: { ...args, taskId: seen.taskId },
        policyRev: state.policy.policyRev,
        summary: `${args.action[0].toUpperCase()}${args.action.slice(1)} node ${args.nodeId} of order ${args.orderId} on station ${seen.node.station}: ${reason}`,
        ttlMs: deps.consentTtlMs,
      })
      if (!frozen.ok) return content(frozen)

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
      if (!consent.ok) return content({ ok: false, code: consent.code, reason: consent.reason })

      const { taskId, ...approved } = consent.proposal.payload
      try {
        return content(await recover(approved, frozen.proposalId, taskId))
      } catch (err) {
        return content(refuse("station_evidence_unreadable", "OpenCode could not show whether the old cook stopped. Check pass_status, then ask again.", {
          error: clampString(String(err?.message ?? err), 200),
        }))
      }
    },
  }
}
