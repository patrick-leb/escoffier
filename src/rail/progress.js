// Turns the evidence for one node into a checklist. Pure: no I/O, safe to import anywhere.

export const MAX_STEPS = 12
export const MAX_STEP_TEXT = 80
const MAX_EXCERPT = 300
export const STEP_STATUSES = Object.freeze(["pending", "in_progress", "completed"])

const BUILD_STEPS = ["Workspace ready", "Writing the code", "Pull request opened", "Checks and review"]
const REPORT_STEPS = ["Picked up by a cook", "Investigating", "Report delivered"]
const ADMIN_STEPS = ["Picked up by a cook", "Updating GitHub", "Checked on GitHub"]
const CODE_STEP = 1
const PR_STEP = 2
const CHECK_STEP = 3

// Every state the worktree manager can write: the step it reached, and what to say about it.
// Escalated and cancelled work stopped wherever its evidence ends.
const BOARD_STATES = new Map([
  ["QUEUED", { step: 0, note: "Queued at the station" }],
  ["WORKTREE_READY", { step: CODE_STEP }],
  ["CODING", { step: CODE_STEP }],
  ["INTERNAL_REVIEW", { step: CODE_STEP, note: "Internal review" }],
  ["PR_OPEN", { step: CHECK_STEP }],
  ["CI_RUNNING", { step: CHECK_STEP, note: "Checks running" }],
  ["ADDRESSING_CI", { step: CHECK_STEP, note: "Fixing failed checks" }],
  ["WAITING_REVIEW", { step: CHECK_STEP, note: "Waiting for review" }],
  ["ADDRESSING_REVIEW", { step: CHECK_STEP, note: "Addressing review comments" }],
  ["MERGE_CHECK", { step: CHECK_STEP, note: "Final merge check" }],
  ["ESCALATED", { stopped: true, note: "Escalated: needs a person" }],
  ["CANCELLED", { stopped: true, note: "Cancelled" }],
  // Only The Pass confirms the last step.
  ["MERGED", { step: CHECK_STEP + 1, note: "The station says it is merged; not confirmed yet" }],
])

const REPORTED_STEPS = { "worktree-ready": CODE_STEP, "pr-open": CHECK_STEP }

// A retried node gets a new task named "#2", "#3" and so on.
export const attemptKey = (orderId, { id, attempt }) => `${orderId}:${id}${attempt > 1 ? `#${attempt}` : ""}`

export const failedTaskIds = (order) =>
  order.nodes.filter((n) => n.state === "failed").map((n) => `dispatch:${attemptKey(order.id, n)}`)

/** A dismissal covers the failures it names. A retry gets a new task, so a new failure shows again. */
export const isDismissed = (order, dismissal) => {
  const failed = failedTaskIds(order)
  return failed.length > 0 && Array.isArray(dismissal?.taskIds) && failed.every((id) => dismissal.taskIds.includes(id))
}

/** Agent-written text as one plain line: no control, formatting or line-break characters. */
export function plainText(value, max = Infinity) {
  if (typeof value !== "string") return ""
  const line = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, " ").trim()
  return line.length > max ? line.slice(0, max).replace(/[\uD800-\uDBFF]$/, "").trimEnd() : line
}

/** The start of a report or a reason. Reports can be very long, so only this much ever leaves the server. */
function excerpt(label, value) {
  const raw = typeof value === "string" ? value : ""
  const text = plainText(raw.slice(0, 2000))
  if (!text) return null
  const cut = raw.length > 2000 || text.length > MAX_EXCERPT
  return `${label}: ${plainText(text, MAX_EXCERPT)}${cut ? "… Head Chef has the full report." : ""}`
}

/** The cook's own list, cleaned, or null when it is not a valid list. */
export function parseCookSteps(input) {
  if (!Array.isArray(input) || input.length < 1 || input.length > MAX_STEPS) return null
  const steps = []
  for (const item of input) {
    if (item === null || typeof item !== "object" || !STEP_STATUSES.includes(item.status)) return null
    const text = plainText(item.text)
    if (!text || text.length > MAX_STEP_TEXT) return null
    steps.push({ text, status: item.status })
  }
  return steps.filter((s) => s.status === "in_progress").length > 1 ? null : steps
}

// The link is always built here from the station's own repository. Links written by an agent are only matched.
export function pullRequest({ forge, repo, pr, prUrl }) {
  const base = !repo ? null
    : forge === "github" ? `https://github.com/${repo}/pull/`
      : forge === "gitlab" ? `https://gitlab.com/${repo}/-/merge_requests/` : null
  const claimed = [prUrl, pr].find((v) => base && typeof v === "string" && v.toLowerCase().startsWith(base.toLowerCase()))
  const digits = /^#?([1-9]\d{0,8})$/.exec(String(pr ?? ""))?.[1] ??
    (claimed && /^([1-9]\d{0,8})\/?$/.exec(claimed.slice(base.length))?.[1])
  if (!digits) return null
  // shortcut: a self-managed GitLab shows only the number, add its host to the manifest to link it.
  return { number: Number(digits), url: base && (forge === "github" || claimed) ? base + digits : null }
}

const SAFE_REPO_SEGMENT_RE = /^[A-Za-z0-9._-]+$/
const GITHUB_ISSUE_SOURCE_RE = /^github:([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)#([1-9]\d{0,8})$/

function isSafeGitHubRepo(repo) {
  if (typeof repo !== "string") return false
  const parts = repo.split("/")
  if (parts.length !== 2) return false
  return parts.every((part) => part !== "." && part !== ".." && SAFE_REPO_SEGMENT_RE.test(part))
}

// The link is always built here from a validated GitHub repository. Links written by an agent are only matched.
export function githubIssue({ forge, repo, issue, issueUrl, ticket, source } = {}) {
  const sourceMatch = typeof source === "string" ? GITHUB_ISSUE_SOURCE_RE.exec(source) : null
  if (forge !== "github" && !(sourceMatch && !repo)) return null

  const candidateRepo = repo || sourceMatch?.[1]
  if (!isSafeGitHubRepo(candidateRepo)) return null
  const lowerRepo = candidateRepo.toLowerCase()
  const base = `https://github.com/${lowerRepo}/issues/`

  const claimedUrl =
    typeof issueUrl === "string" && issueUrl.toLowerCase().startsWith(base)
      ? /^([1-9]\d{0,8})\/?$/.exec(issueUrl.slice(base.length))?.[1]
      : null
  const issueDigits =
    typeof issue === "string" || typeof issue === "number"
      ? /^#?([1-9]\d{0,8})$/.exec(String(issue))?.[1]
      : null
  const sourceDigits =
    sourceMatch && sourceMatch[1].toLowerCase() === lowerRepo
      ? sourceMatch[2]
      : null
  const ticketDigits =
    forge === "github" && repo && (typeof ticket === "string" || typeof ticket === "number")
      ? /^(?:gh-)?([1-9]\d{0,8})$/i.exec(String(ticket))?.[1]
      : null

  const digits = issueDigits ?? claimedUrl ?? sourceDigits ?? ticketDigits
  if (!digits) return null
  return { label: `Issue #${digits}`, url: `${base}${digits}` }
}

function reached({ report, admin, started, state, board, outcome, pr }) {
  if (outcome === "landed-reconciliation") return { step: CHECK_STEP, stopped: true, note: "Merged — reconciliation required" }
  const finished = state === "done" || state === "held"
  if (report || admin) return { step: finished ? REPORT_STEPS.length : started ? 1 : 0 }
  if (finished) return pr ? { step: BUILD_STEPS.length + 1 } : { step: PR_STEP, note: "Finished, but no pull request is recorded" }
  let at = { step: REPORTED_STEPS[outcome] ?? 0 }
  if (board) {
    at = BOARD_STATES.get(board.state) ?? { note: `The station says: ${plainText(board.state, 40) || "unknown"}` }
    at = { ...at, step: at.step ?? (pr ? CHECK_STEP : CODE_STEP) }
  }
  if (at.step > PR_STEP && !pr) {
    return { step: PR_STEP, note: at.note ? `${at.note}. No pull request is recorded` : "No pull request is recorded yet" }
  }
  return at
}

const MAX_LINKS = 30

/** What an admin order did on GitHub: how much, what failed and why, and where to look. */
function adminResults(items) {
  const count = (status) => items.filter((i) => i.status === status).length
  const counts = ["created", "updated", "skipped", "failed", "pending", "withdrawn"].map((s) => [count(s), s]).filter(([n]) => n > 0)
  const failed = items.filter((i) => i.status === "failed")
  const linked = items.filter((i) => i.number && i.url)
  const label = ({ type, number, title }) => `${type === "milestone" ? "Milestone" : "Issue"} #${number}${title ? ` ${plainText(title, 80)}` : ""}`
  return {
    facts: [
      counts.map(([n, status]) => `${n} ${status}`).join(", "),
      ...failed.slice(0, 5).map((i) => `Failed: ${plainText(i.title, 80) || label(i)} (${plainText(i.reason, 80)})`),
      failed.length > 5 ? `and ${failed.length - 5} more failed` : null,
      linked.length > MAX_LINKS ? `${linked.length - MAX_LINKS} more links in Head Chef's report` : null,
    ].filter(Boolean),
    links: linked.slice(0, MAX_LINKS).map((i) => ({ label: label(i), url: i.url })),
  }
}

/**
 * @param admin the receipts of an admin order, or null for any other order
 * @param state the node's projected state; `started` once a cook had it; `quiet` its silence, such as "no news for 3h"
 * @param summary the cook's report, or the recorded reason why the work stopped
 * @param board the station board entry, `outcome` the last delivery report, `cook` the cook's own steps
 */
export function projectProgress({ report, admin = null, build, started, state, quiet, summary, board, outcome, pr, issue = null, cook, activity, prState, landing }) {
  if (outcome === "triaged") {
    report = true
    cook = null
  }
  const at = reached({ report, admin, started, state, board, outcome, pr })
  const delivered = at.step >= (report || admin ? REPORT_STEPS.length : BUILD_STEPS.length + 1)
  const finalLabel = report
    ? outcome === "triaged" ? "Issue closed without a build" : REPORT_STEPS.at(-1)
    : prState?.state === "merged"
      ? "Merged"
      : prState?.state === "closed"
        ? "PR closed"
        : delivered && build
          ? "Delivered"
          : state === "done" && build
            ? "Delivered"
            : landing === "merge"
              ? "Ready to land"
              : build
                ? "Ready for you to merge"
                : "Delivered"
  const github = admin && adminResults(admin)
  const issueLinks = !admin && issue?.url && issue?.label ? [issue] : null
  const labels = admin ? ADMIN_STEPS : report ? [...REPORT_STEPS.slice(0, -1), finalLabel] : [...BUILD_STEPS, finalLabel]
  const running = state === "sent" || state === "leased"
  const stopped = state === "failed" || state === "cancelled" || state === "uncertain" || (running && at.stopped === true)

  const stateNote = {
    reserved: "Waiting for a cook",
    waiting: "Not started yet",
    leased: "Being handed to a cook",
    failed: "Failed",
    cancelled: "Cancelled",
    uncertain: "The handover is uncertain: check it before retrying",
    held: "Finishing: the station still holds its slot",
  }[state]
  const claimed = cook !== null

  // Ticks in the cook's list are claims, so the last step is always ours and needs evidence.
  const steps = claimed
    ? [...cook, { text: labels.at(-1), status: delivered ? "completed" : "pending" }]
    : labels.map((text, i) => ({ text, status: i < at.step ? "completed" : "pending" }))
  let current = delivered ? steps.length - 1 : at.step
  if (claimed && !delivered) {
    current = steps.findIndex((s) => s.status === "in_progress")
    if (current < 0) current = steps.findIndex((s) => s.status === "pending")
  }
  const unproven = claimed && running && !stopped && !delivered && current === steps.length - 1
  const isEscalatedStop =
    board?.state === "ESCALATED" &&
    state !== "failed" &&
    state !== "cancelled" &&
    state !== "uncertain" &&
    outcome !== "failed" &&
    outcome !== "done"
  const skipEscalatedNote =
    claimed &&
    board?.state === "ESCALATED" &&
    current >= 0 &&
    /^escalat/i.test(steps[current]?.text ?? "")
  const notes = [stateNote, unproven ? "Not confirmed yet" : null, (at.stopped || !claimed) && !skipEscalatedNote ? at.note : null, quiet].filter(Boolean)
  const why = isEscalatedStop
    ? null
    : stopped
      ? excerpt("Reason", summary) ?? (state === "failed" ? "No reason was recorded." : null)
      : (report || admin) && delivered ? excerpt("Report", summary) : null
  const note = [notes.join(" · "), why].filter(Boolean).join(". ") || null

  return {
    claimed,
    steps: steps.map(({ text, status }, i) => {
      let shown = status
      if (i === current && !delivered) shown = stopped ? "stopped" : running ? "in_progress" : "pending"
      else if (status === "in_progress") shown = "pending"
      return { text, status: shown, note: i === current ? note : null }
    }),
    facts: [
      ...(github ? ["Admin order: no code changes", ...github.facts] : []),
      claimed && !at.stopped && !delivered ? at.note : null,
      board?.internalReviewVerdict === "PASS" ? "Station reports internal review passed" : null,
      board?.internalReviewVerdict === "CHANGES_REQUESTED" ? "Internal review asked for changes" : null,
    ].filter(Boolean),
    title: plainText(board?.title, 120) || null,
    pr,
    ...(github ? { links: github.links } : issueLinks ? { links: issueLinks } : {}),
    ...(prState !== undefined ? { prState } : {}),
    activity: state === "sent" ? activity ?? { state: "unknown", count: 0, lastAt: null, agents: [] } : null,
  }
}
