// Only an explicit failed report can rule out both retry and investigation.
export const NO_RETRY_REASONS = Object.freeze(["external", "already-explained"])

// A successor ends order activity, not the obligation to preserve a held checkout.
export const isSaveAssignment = event =>
  event?.kind === "save_failed_worktree" && event.recipient === "supervisor"

export function noRetryReason(task, delivery) {
  const reported = delivery?.outcome === "failed" ? delivery.noRetryReason : null
  const reason = reported ?? (task?.state === "failed" ? task.result?.noRetryReason : null)
  return NO_RETRY_REASONS.includes(reason) ? reason : null
}

export function terminalResult(data) {
  const { outcome, summary = "", ref = null, noRetryReason } = data
  return { outcome, summary, ref, ...(noRetryReason ? { noRetryReason } : {}) }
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
    if (space === "delivery" && noRetryReason(null, data)) parked.set(key, data.noRetryReason)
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
