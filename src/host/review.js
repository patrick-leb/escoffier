import { attemptKey, nodeBindingKey } from "../pass/validate.js"
import { STATION_AGENT_ID } from "./constants.js"

export const REVIEW_FORMAT = [
  "Check git rev-parse HEAD in the worktree. Start the final review with these two plain lines, substituting the actual full SHA. Use CHANGES_REQUESTED instead of PASS for a rejection. Example:",
  "VERDICT: PASS",
  "REVIEWED_HEAD: 0123456789abcdef0123456789abcdef01234567",
].join("\n")

const rejected = reason => ({ ok: false, reason })
const affirmative = /^(?:pass(?:ed)?|approv(?:e|ed)|accept(?:ed)?|merge|ship|ready to merge|lgtm)\b/

// Treat each Markdown field or sentence as a potential decision, regardless of
// its label. A decision word buried in test prose isn't a decision.
function contradictsPass(line) {
  const plain = line.normalize("NFKC").toLowerCase().replace(/[*`~\p{Cf}]/gu, "")
    .replace(/[’']/g, "").replace(/\s-+\s/g, ":").replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim()
    // Canonicalize passive decisions before checking each request and its negation.
    .replace(/\bchanges? (?:is|are|was|were|(?:has|have|had) been|(?:will|would|may|might|must|should|could) be) (not )?(?:still |being )?(requested|required|needed)\b/g,
      (_, not, action) => `${not ? "no " : ""}changes ${action}`)
  // Negate only the matching phrase: "no changes needed" must not hide a
  // later change request or refusal on the same line.
  if (/\b(?:do not|dont|must not|should not|shouldnt|cannot|cant|never|not safe to|not ready to) (?:approve|merge|land|ship|release|accept)\b/.test(plain) ||
      /(?<!\bno )\bchanges (?:requested|required|needed)\b/.test(plain) ||
      /\b(?:(?:request|requesting|require|requires) changes|not (?:approved|accepted|passed|ready for merge)|(?:criteria|requirements) (?:are )?not (?:met|satisfied))\b/.test(plain))
    return true

  const fields = plain.split(/([:=|;.!?–—])/).map(field => field.trim())
  return fields.some((field, i) => {
    if (i % 2) return false // Keep separators to distinguish labels from separate sentences.
    const value = field.replace(/^(?:\d+\)|\[[ x]\])?\s*[^\p{L}\p{N}]*/u, "").trim()
      .replace(/^(?:the |my )?(?:final |overall |review )?(?:decision|outcome|result|review|pr|criteria|requirements|recommendation) (?:is |are |was )?/, "")
    // Explicit decision fields must positively affirm the PASS.
    if (/\b(?:decision|recommendation|overall (?:result|outcome)|review (?:result|outcome))$/.test(fields[i - 2] ?? ""))
      return !affirmative.test(value) && !/^no changes (?:requested|required|needed)$/.test(value)
    const next = fields[i + 2] ?? ""
    if (/^failed tests?$/.test(value) && /^0\b/.test(next)) return false
    // In "Failure handling: PASS" the first field names the check. A standalone
    // negative decision ("FAIL: ...") still counts, even if another field passes.
    if (/[:=|–—]/.test(fields[i + 1] ?? "") && affirmative.test(next) &&
        /^(?:failure|failed|rejected|blocked|denied) /.test(value)) return false
    return /^(?:fail(?:ed|ure)?|reject(?:ed)?|block(?:ed)?|declin(?:e|ed)|den(?:y|ied)|no go|veto|unacceptable|unsafe|not ready|not passing)\b/.test(value) &&
      !/^fail (?:closed|safe|safely)\b/.test(value)
  })
}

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
    let cursor
    do {
      const page = await ctx.session.list(cursor ? { cursor } : { parentID })
      for (const child of page.data) {
        if (child.parentID !== parentID || child.agent !== "cook-reviewer") continue
        if (!Number.isSafeInteger(child.time?.created)) return rejected("review-time-unknown")
        if (child.time.created >= Math.max(since, binding.boundAt ?? 0)) reviews.push(child)
      }
      cursor = page.cursor.next
    } while (cursor)
    if (!reviews.length) return rejected("missing-review-evidence")
    reviews.sort((a, b) => b.time.created - a.time.created)
    const [child, ...older] = reviews
    const { created, busy, idle } = child.time
    if (!child.id || child.id === parentID || child.fork || child.revert ||
        child.outcome !== "succeeded" || !Number.isSafeInteger(idle) || idle > now || busy > idle)
      return rejected("review-not-completed")
    if (older.some(r => !Number.isSafeInteger(r.time.idle) || r.time.busy > r.time.idle || r.time.idle >= created))
      return rejected("conflicting-review-sessions")

    const messages = await ctx.session.context({ sessionID: child.id })
    const last = messages.at(-1)
    if (last?.type === "idle" && (last.outcome !== "succeeded" || last.error)) return rejected("review-not-completed")
    const final = last?.type === "idle" ? messages.at(-2) : last
    if (!final || final.type === "compaction" || !messages.some(m => m.type === "assistant"))
      return rejected("review-context-unavailable")
    if (final?.type !== "assistant" || final.agent !== "cook-reviewer" || final.finish !== "stop" ||
        final.error || !final.id || !Number.isSafeInteger(final.time?.created) || !Number.isSafeInteger(final.time?.completed) ||
        !(created <= final.time.created && final.time.created <= final.time.completed && final.time.completed <= idle))
      return rejected("review-not-completed")
    const text = final.content.filter(p => p.type === "text").map(p => p.text).join("").trim()
    if (!/^VERDICT: PASS\r?\n/.test(text) || (text.match(/\bverdict\b/gi) ?? []).length !== 1 ||
        text.split(/\r?\n/).some(contradictsPass))
      return rejected("review-not-unambiguous-pass")
    const sha = /^VERDICT: PASS\r?\nREVIEWED_HEAD: ([a-f0-9]{40}|[a-f0-9]{64})(?:\r?\n|$)/.exec(text)?.[1]
    if (!sha || (text.match(/\breviewed_head\b/gi) ?? []).length !== 1) return rejected("review-full-head-required")
    if (sha !== head) return rejected("stale-review-head")
    return { ok: true, taskId: task.id, parentID, sessionID: child.id, messageID: final.id, head, since, completed: final.time.completed }
  } catch {
    return rejected("review-session-unavailable")
  }
}

export const RECONCILE = "landed-reconciliation"

export async function holdLanded({ pass, now, task, delivery, ref, evidence }) {
  const at = now()
  const version = delivery?.version ?? 0
  const landedRef = { ...ref, head: evidence.observedHead }
  const summary = `Already merged #${ref.number}. Do not redo or land again. Reconcile ${landedRef.head}: ${evidence.reconcile.reasons.join(", ")}. Restore evidence and report done for this merge only.`
  return pass.apply({
    type: "put", id: `landed:${task.id}:${version}`, now: at, space: "delivery", key: task.id, version,
    data: { taskId: task.id, stationId: task.target, source: task.payload.source, outcome: RECONCILE,
      summary, ref: landedRef, evidence, reportedAt: at },
  })
}
