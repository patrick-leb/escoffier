import { attemptKey, nodeBindingKey } from "../pass/validate.js"
import { RECONCILE, ticketIssue } from "../pass/failures.js"
import { STATION_AGENT_ID } from "./constants.js"

export const REVIEW_FORMAT = [
  "Check git rev-parse HEAD in the worktree and independently review the final diff against the PR base.",
  "Include one plain line REVIEWED_HEAD: <full SHA> with the actual reviewed commit. Put all findings before the verdict.",
  "End with exactly one unqualified plain verdict line: VERDICT: PASS only when nothing must change before merge, otherwise VERDICT: CHANGES_REQUESTED. Do not quote or repeat verdict lines.",
].join("\n")

const rejected = reason => ({ ok: false, reason })

// Read durable V2 sessions, not the parent's transcript, board or a cached PASS.
// Re-read on every check: a later review can revoke preflight approval.
export async function reviewerEvidence({ ctx, records, order, node, task, profile, root, head, now }) {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head)) return rejected("full-pr-head-required")
  if (!node || task?.id !== `dispatch:${attemptKey(order.id, node)}`) return rejected("review-attempt-mismatch")
  const binding = records.find(r => r.space === "binding" && r.key === nodeBindingKey(order, node))?.data
  const parentID = binding?.sessionID
  // finish replaces the task result. Keep the original time fence when auditing a held PR.
  const prior = task.state === "done" && records.find(r => r.space === "delivery" && r.key === task.id)?.data?.evidence?.review
  const since = task.result?.dispatchAt ?? task.result?.sentAt ?? prior?.since ?? task.due
  if (!parentID || binding.status !== "ready" || binding.agent !== STATION_AGENT_ID ||
      binding.root !== root || binding.profile !== profile || !Number.isSafeInteger(since) ||
      (prior?.parentID && prior.parentID !== parentID) ||
      (task.result?.sessionID && task.result.sessionID !== parentID)) return rejected("review-binding-mismatch")

  try {
    const reviews = []
    const cursors = new Set()
    let cursor
    do {
      const page = await ctx.session.list(cursor ? { cursor } : { parentID })
      for (const child of page.data) {
        if (child.parentID !== parentID || child.agent !== "cook-reviewer") continue
        if (!Number.isSafeInteger(child.time?.created)) return rejected("review-time-unknown")
        if (child.time.created >= Math.max(since, binding.boundAt ?? 0)) reviews.push(child)
      }
      cursor = page.cursor.next
      if (cursors.has(cursor)) return rejected("review-session-unavailable")
      cursors.add(cursor)
    } while (cursor)
    if (!reviews.length) return rejected("missing-review-evidence")
    reviews.sort((a, b) => b.time.created - a.time.created)
    const [child, ...older] = reviews
    const { created, busy, idle } = child.time
    if (!child.id || child.id === parentID || child.fork || child.revert ||
        child.outcome !== "succeeded" || !Number.isSafeInteger(busy) || !Number.isSafeInteger(idle) ||
        !(created <= busy && busy <= idle && idle <= now))
      return rejected("review-not-completed")
    if (older.some(r => !Number.isSafeInteger(r.time.idle) || r.time.busy > r.time.idle || r.time.idle >= created))
      return rejected("conflicting-review-sessions")

    const messages = await ctx.session.context({ sessionID: child.id })
    // V2 context can replace earlier steps with a summary, hiding who wrote them.
    if (messages.some(m => m.type === "compaction") || !messages.some(m => m.type === "assistant"))
      return rejected("review-context-unavailable")
    if (messages.some(m => m.type === "assistant" && m.agent !== "cook-reviewer"))
      return rejected("review-not-independent")
    // An idle marker ends a turn. A restart can begin another execution
    // within that turn, so the last step must also follow the latest busy.
    const last = messages.at(-1)
    const final = messages.at(-2)
    const previousIdle = messages.findLast((m, i) => i < messages.length - 1 && m.type === "idle")
    if (last?.type !== "idle" || last.outcome !== "succeeded" || last.error || last.time?.created !== idle ||
        (previousIdle && !(previousIdle.time?.created <= busy)) ||
        final?.type !== "assistant" || final.agent !== "cook-reviewer" || final.finish !== "stop" ||
        final.error || !final.id || !Number.isSafeInteger(final.time?.created) || !Number.isSafeInteger(final.time?.completed) ||
        !(busy <= final.time.created && final.time.created <= final.time.completed && final.time.completed <= idle))
      return rejected("review-not-completed")
    // Reserve the two field labels; never infer a decision from review prose.
    const lines = final.content.filter(p => p.type === "text").map(p => p.text).join("").trimEnd().split(/\r?\n/)
    const verdict = lines.at(-1)
    if (lines.filter(line => /^\W*verdict[\s*`]*:/i.test(line)).length !== 1 ||
        (verdict !== "VERDICT: PASS" && verdict !== "VERDICT: CHANGES_REQUESTED"))
      return rejected("invalid-review-verdict")
    const heads = lines.filter(line => /^\W*reviewed_head\s*:/i.test(line))
    const sha = heads.length === 1 && /^REVIEWED_HEAD: ([a-f0-9]{40}|[a-f0-9]{64})$/.exec(heads[0])?.[1]
    if (!sha) return rejected("review-full-head-required")
    if (sha !== head) return rejected("stale-review-head")
    if (verdict === "VERDICT: CHANGES_REQUESTED") return rejected("internal-review-changes-requested")
    return { ok: true, taskId: task.id, parentID, sessionID: child.id, messageID: final.id, head, since, completed: final.time.completed }
  } catch {
    return rejected("review-session-unavailable")
  }
}

export { RECONCILE }

export async function holdLanded({ pass, now, task, delivery, ref, evidence }) {
  const at = now()
  const version = delivery?.version ?? 0
  const issue = ticketIssue(delivery?.data)
  const landedRef = { ...ref, head: evidence.observedHead }
  const summary = `Already merged #${ref.number}. Do not redo or land again. Reconcile ${landedRef.head}: ${evidence.reconcile.reasons.join(", ")}. Restore evidence and report done for this merge only.`
  return pass.apply({
    type: "put", id: `landed:${task.id}:${version}`, now: at, space: "delivery", key: task.id, version,
    data: { taskId: task.id, stationId: task.target, source: task.payload.source, outcome: RECONCILE,
      ...(issue ? { ticketIssue: issue } : {}), summary, ref: landedRef, evidence, reportedAt: at },
  })
}
