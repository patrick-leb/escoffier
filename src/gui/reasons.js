// Shared with the server projection. Keep this inside the standalone Desktop bundle.
// Only fixed copy may become a reason, including when reading older snapshots.
export const reasons = new Map([
  ["failed", "The work stopped before it finished. Head Chef will review what went wrong."],
  ["station_gone", "The station became unavailable. Head Chef will check where to resume."],
  ["cancelled", "The work was cancelled. No further work is planned."],
  ["uncertain", "The handoff could not be confirmed. Head Chef will check before retrying."],
  ["escalated", "The cook paused for guidance. Head Chef will review the question."],
  ["landed-reconciliation", "The change was merged. Head Chef will check the delivery record."],
  ["external", "An outside dependency stopped the work. Head Chef can retry when it clears."],
  ["already-explained", "The cook reported a known problem. Head Chef can review it before retrying."],
  ["max_auto_recovers_exceeded", "Automatic retries ran out. Head Chef will review the next step."],
  ["strict_consent", "Automatic retries are not allowed. Head Chef will review the next step."],
  ["missing_information", "The issue needs more information. Work can resume when it arrives."],
  ["parked", "Work paused. Head Chef can review it before restarting."],
  ["verifying", "The cook reported an issue update. The kitchen is checking it on GitHub."],
  ["resolved-without-change", "The issue was resolved without a change. No further work is needed."],
  ["triaged", "The issue was closed without a build. No further work is needed."],
  ["report", "The cook delivered a report. Ask Head Chef for the details."],
  ["admin", "Some GitHub updates did not go through. Head Chef will check the affected items."],
  ["held", "The workspace is still reserved. Head Chef will check when it can be released."],
  ["worktree_dirty", "The workspace has unsaved changes. Head Chef will check how to keep them safe."],
  ["sensitive_path", "A protected file needs review. Head Chef will check how to proceed safely."],
  ["failed_dirty_work_saved", "The unfinished changes were saved. Head Chef can review them before retrying."],
  ["head_not_pushed", "Some changes are still local. Head Chef will check how to preserve them."],
  ["external_pr_open", "A pull request is still open. Head Chef will check its progress."],
])

const known = new Set(reasons.values())
export function progressNote(note, status, state, phase) {
  if (known.has(note)) return note
  if (["parked", "verifying", "resolved-without-change"].includes(phase)) return reasons.get(phase)
  if (status === "stopped") return reasons.get(state) ?? reasons.get("failed")
  // Legacy reports and stopped-step notes contained arbitrary technical prose.
  return facts.has(note) ? note : null
}

const facts = new Set([
  "Admin order: no code changes", "Work preserved", "Station reports internal review passed",
  "Internal review asked for changes", "Queued at the station", "Internal review", "Checks running",
  "Fixing failed checks", "Waiting for review", "Addressing review comments", "Final merge check",
  "The station says it is merged; not confirmed yet", "No pull request is recorded yet",
  "Finished, but no pull request is recorded", "Not confirmed yet", "Waiting for a cook",
  "Not started yet", "Being handed to a cook", "Finishing: the station still holds its slot",
])

export function safeFact(value) {
  if (typeof value !== "string") return false
  if (facts.has(value) || known.has(value)) return true
  // Admin counts only, never the legacy failed-item title or error detail.
  return value.split(", ").every(part => {
    const [count, status] = part.split(" ")
    return Number.isSafeInteger(Number(count)) && Number(count) > 0 && String(Number(count)) === count &&
      ["created", "updated", "failed", "skipped", "pending", "withdrawn"].includes(status) && part === `${count} ${status}`
  })
}
