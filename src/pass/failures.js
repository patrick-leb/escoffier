// Never infer a disposition from report text.
export const NO_RETRY_REASONS = Object.freeze(["external", "already-explained"])
export const MAX_AUTO_RECOVERS = 3
export const RECONCILE = "landed-reconciliation"
export const ticketReported = data => ["pending", "verified"].includes(data?.ticket?.status)
// A checkpoint can supersede a refusal, but cannot rebind this dispatch to another issue.
export const ticketIssue = data => data?.ticket?.issue ?? data?.ticketIssue

// Sous runs before follow-through on each tick. At the retry limit the parking
// marker may not have been written yet, including on restart.
export function skipInvestigation(task, delivery, follow) {
  if (delivery?.outcome === RECONCILE) return true
  if (noRetryReason(task, delivery)) return true
  if (follow?.lastTaskId === task.id && (follow.parkReason || follow.parkPending)) return true
  return !follow?.parkReason && follow?.recovers >= MAX_AUTO_RECOVERS
}

// A successor ends order activity, not the obligation to preserve a held checkout.
export const isSaveAssignment = event =>
  event?.kind === "save_failed_worktree" && event.recipient === "supervisor"

export function noRetryReason(task, delivery) {
  if (ticketReported(delivery)) return "ticket_disposition"
  const reported = delivery?.outcome === "failed" ? delivery.noRetryReason : null
  const reason = reported ?? (task?.state === "failed" ? task.result?.noRetryReason : null)
  return NO_RETRY_REASONS.includes(reason) ? reason : null
}

export function terminalResult(data) {
  const { outcome, summary = "", ref = null, noRetryReason } = data
  return { outcome, summary, ref, ...(data.ticket ? { ticket: data.ticket } : {}), ...(noRetryReason ? { noRetryReason } : {}) }
}

// Key by dispatch, not node: a manual retry starts with a clean slate.
export function parkedAttempts(records) {
  const parked = new Map()
  for (const record of records) {
    const { space, key, data } = record ?? {}
    if (space === "followthrough" && data?.lastTaskId &&
        ["max_auto_recovers_exceeded", "strict_consent", ...NO_RETRY_REASONS].includes(data.parkReason)) {
      parked.set(data.lastTaskId, data.parkReason)
    }
    if (space === "delivery" && data?.outcome === "parked") parked.set(key, "missing_information")
    if (space === "delivery" && data?.outcome === "failed" && noRetryReason(null, data)) parked.set(key, data.noRetryReason)
  }
  return parked
}

// The last cook may have stalled before reporting. Show the last actual
// report for this node, without copying it or applying its flags to a retry.
export function lastReports(records) {
  const reports = new Map()
  for (const record of records) {
    const { space, key, data } = record ?? {}
    if (space !== "delivery" || typeof key !== "string" || typeof data?.summary !== "string" || !data.summary) continue
    reports.set(key.split("#")[0], data.summary)
  }
  return reports
}
