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
  ["prerequisite", "An earlier task paused. This task cannot start until that work finishes."],
  ["verifying", "The cook reported an issue update. The kitchen is checking it on GitHub."],
  ["resolved-without-change", "The issue was resolved without a change. No further work is needed."],
  ["triaged", "The issue was closed without a build. No further work is needed."],
  ["report", "The cook delivered a report. Ask Head Chef for the details."],
  ["admin", "Some GitHub updates did not go through. Head Chef will check the affected items."],
])

const holds = new Map([
  ["held", "The workspace is still reserved. Head Chef will check when it can be released."],
  ["worktree_dirty", "The workspace has unsaved changes. Head Chef will check how to keep them safe."],
  ["sensitive_path", "A protected file needs review. Head Chef will check how to proceed safely."],
  ["failed_dirty_work_saved", "The unfinished changes were saved. Head Chef can review them before retrying."],
  ["head_not_pushed", "Some changes are still local. Head Chef will check how to preserve them."],
  ["external_pr_open", "A pull request is still open. Head Chef will check its progress."],
  ["pr_present", "There is a pull request to check. Head Chef will review it before releasing the workspace."],
  ["declare_unmerged_work_preserved", "Some changes have not been merged. Head Chef will check that they are safe."],
])

const aliases = new Map([
  ["dirty", "worktree_dirty"], ["pr_open", "external_pr_open"],
  ["dirty_sensitive_file", "sensitive_path"], ["sensitive_ignored_file", "sensitive_path"],
  ["unpushed_commits", "head_not_pushed"],
  ["dirty_or_ignored_worktree", "worktree_dirty"],
])

export function holdPrompt(reason) {
  return reason ? holds.get(aliases.get(reason) ?? reason) ?? holds.get("held") : ""
}

export function supervisorStatus(status) {
  return ["ready", "unbound", "idle", "running", "active", "error", "blocked", "degraded", "stopped"].includes(status)
    ? status : "unknown"
}

// Older Rail snapshots flattened supervisor summaries into the question and
// omitted provenance. Punctuation cannot establish who wrote the prompt.
export function decisionPrompt(question, reason, source, category) {
  if (source === "program" || source === "question") return question
  if (reason === "external_merge_unverified") {
    return "The change was merged outside the kitchen. Can you confirm that the right change was merged?"
  }
  if (category === "security") return "The cook paused for a security decision. Please review it with Head Chef."
  if (category === "product-purpose") return "The cook needs your guidance on the product goal. Please review it with Head Chef."
  return reasons.get("escalated")
}

export function readNodeStage(node) {
  if (typeof node.nodeStage === "string" && node.nodeStage) return node.nodeStage
  // Capture the old board marker before replacing notes. Never infer from report prose.
  const steps = node.progress?.steps
  if (!node.lane && !node.phase && Array.isArray(steps) &&
      steps.some(step => step?.status === "stopped" && step.note === "Escalated: needs a person")) return "escalated"
}

export function displayStage(stage, phase) {
  if (phase === "parked" || stage.startsWith("Parked (")) return stage.endsWith(" · slot held") ? "Parked · slot held" : "Parked"
  if (stage === "failed, needs you") return "failed"
  if (stage === "escalated, needs you") return "escalated"
  return stage
}

export function decisionNotice(raw, question, reason) {
  const prefix = ["security", "product-purpose", "uncategorized"].find(category => question.startsWith(`[${category}] `))
  const category = raw.category ?? prefix
  const prompt = prefix ? question.slice(prefix.length + 3) : question
  return {
    question: decisionPrompt(prompt, reason, raw.source, category),
    personal: raw.source === "program" || category === "security" || category === "product-purpose",
  }
}

const known = new Set(reasons.values())
// A replacement changes the current phase, not the historical checklist.
// Match the old projection's labels exactly; never parse a cook's report.
const dispositions = new Map([
  ["Parked", "parked"],
  ["unverified · checking GitHub", "verifying"],
  ["resolved without change", "resolved-without-change"],
])
for (const code of ["missing_information", "max_auto_recovers_exceeded", "strict_consent", "external", "already-explained"]) {
  dispositions.set(`Parked (${code})`, code)
}
for (const [label, code] of [...dispositions]) dispositions.set(`${label} · slot held`, code)

export function progressNote({ note, status, text }, { state, phase, stage, outcome }, final) {
  if (known.has(note)) return note
  if (typeof text === "string" && text.startsWith("Parked (prerequisite ")) return reasons.get("prerequisite")
  const disposition = dispositions.get(text)
  if (disposition) return reasons.get(disposition)
  if (["parked", "verifying", "resolved-without-change"].includes(phase)) return reasons.get(phase)
  if (status === "stopped") {
    if (outcome === "landed-reconciliation" || stage === "merged, reconcile evidence") return reasons.get("landed-reconciliation")
    if (state === "cancelled" || state === "uncertain") return reasons.get(state)
    if (stage === "escalated" || outcome === "escalated") return reasons.get("escalated")
    return reasons.get(state) ?? reasons.get("failed")
  }
  if (final && status === "completed") {
    if (outcome === "triaged" || text === "Issue closed without a build") return reasons.get("triaged")
    if (phase === "report-delivered" || stage === "report delivered" || text === "Report delivered") return reasons.get("report")
  }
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
  if (/^[1-9]\d* more links in Head Chef's report$/.test(value)) return true
  // Admin counts only, never the legacy failed-item title or error detail.
  return value.split(", ").every(part => {
    const [count, status] = part.split(" ")
    return Number.isSafeInteger(Number(count)) && Number(count) > 0 && String(Number(count)) === count &&
      ["created", "updated", "failed", "skipped", "pending", "withdrawn"].includes(status) && part === `${count} ${status}`
  })
}
