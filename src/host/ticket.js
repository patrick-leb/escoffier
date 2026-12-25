import { attemptKey, backlogJob } from "../pass/validate.js"
import { terminalResult, ticketIssue } from "../pass/failures.js"
import { githubIssue } from "../rail/progress.js"
import { buildExcludedLabels } from "./backlog.js"
import { isBuildSource } from "./constants.js"

export const TICKET_OUTCOMES = ["resolved-without-change", "parked"]

// Derive the endpoint from the admitted node, never from report prose or a PR ref.
export function linkedIssue(node, reg, manifest) {
  if (manifest?.forge?.type !== "github" || !node) return null
  const repo = reg?.forgeRepo?.toLowerCase()
  const issue = isBuildSource(node.source)
    ? githubIssue({ forge: "github", repo, issue: node.issue })
    : githubIssue({ source: node.source })
  if (!issue || !issue.url.startsWith(`https://github.com/${repo}/issues/`)) return null
  const number = Number(issue.url.split("/").at(-1))
  if (node.issue != null && node.issue !== number) return null
  return { repo, number, ...issue }
}

async function observe(run, issue, excluded, claimLabel, outcome, summary) {
  const path = `repos/${issue.repo}/issues/${issue.number}`
  const get = async endpoint => JSON.parse(await run(["api", "--hostname", "github.com", endpoint]))
  try {
    const raw = await get(path)
    if (raw.pull_request || raw.number !== issue.number || raw.html_url?.toLowerCase() !== issue.url)
      return { reason: "not_the_linked_github_issue" }
    const parked = outcome === "parked"
    if (raw.state !== (parked ? "open" : "closed"))
      return { reason: parked ? "issue_not_open" : "issue_not_closed" }
    if (!parked && !["completed", "not_planned"].includes(raw.state_reason))
      return { reason: "invalid_closure_reason" }
    let label = null
    if (parked) {
      // A claim or a review in progress is not a parking marker.
      const transient = ["in-progress", "in-review", "review", "needs-review", claimLabel?.toLowerCase()]
      label = raw.labels?.map(l => (l.name ?? l).toLowerCase()).find(l => excluded.has(l) && !transient.includes(l))
      if (!label) return { reason: "missing_no_pickup_label" }
    }
    // A matching explanation from another commenter is not our evidence.
    const author = (await get("user"))?.login
    if (typeof author !== "string" || !author.trim()) return { reason: "missing_github_login" }
    for (let page = 1; page <= 10; page++) {
      const comments = await get(`${path}/comments?per_page=100&page=${page}`)
      const comment = comments.find(c => c.user?.login?.toLowerCase() === author.toLowerCase() &&
        c.body?.replace(/\r\n/g, "\n").trim() === summary.trim() &&
        Number.isSafeInteger(c.id) && c.id > 0 && c.html_url?.toLowerCase() === `${issue.url}#issuecomment-${c.id}`)
      if (comment) return { commentId: comment.id, author, label, ...(!parked && { stateReason: raw.state_reason }) }
      if (comments.length < 100) break
    }
    return { reason: parked ? "missing_information_comment_not_found" : "closure_explanation_not_found" }
  } catch (error) {
    if (/\(HTTP (404|410)\)/.test(error?.stderr ?? "")) return { reason: "linked_issue_not_found" }
    return { pending: true }
  }
}

// A pending report owns the delivery slot but is never a terminal receipt. Retry
// from that same version after a restart, fencing the verification and finish.
export async function reportTicket({ pass, policy, settings, order, task, node, prior, outcome, summary, work, run, releaseNode, now, retry = false }) {
  const { orderId, nodeId, source } = task.payload
  const stationId = task.target
  const manifest = policy.manifestsById.get(stationId)
  const current = linkedIssue(node, policy.stationsById.get(stationId), manifest)
  // Both worker retries and fresh station corrections must match the first receipt.
  const original = ticketIssue(prior?.data)
  const issue = original ?? current
  if (policy.profile !== "home" || !issue || source !== node.source || node.station !== stationId ||
      task.id !== `dispatch:${attemptKey(orderId, node)}` || !TICKET_OUTCOMES.includes(outcome) ||
      (retry || prior?.data?.ticket) && !original ||
      original && (prior.data.taskId !== task.id || prior.data.stationId !== stationId || prior.data.source !== source))
    return { ok: false, code: "invalid", reason: "linked_github_issue_required" }
  if (!["none", "preserved"].includes(work) || summary.trim().length < 10)
    return { ok: false, code: "invalid", reason: "declare_work_and_explain_issue_in_summary" }

  const job = backlogJob(order)
  const excluded = buildExcludedLabels(manifest, job && settings?.backlog?.[job]?.skipLabels)
  const check = !current || current.url !== issue.url || current.repo !== issue.repo || current.number !== issue.number
    ? { ok: false, reason: "linked_github_issue_changed" }
    : await releaseNode({ orderId, nodeId, checkOnly: true, ticketWork: work })
  const observation = check.ok ? await observe(run, current, excluded, manifest.intake?.claimLabel, outcome, summary)
    : { reason: check.reason ?? "work_not_verified" }
  const { pending, reason } = observation
  const refused = { ok: false, code: "blocked", reason,
    nextAction: "Not accepted. Check the linked issue, exact explanation comment, state and parking label. Save and push any work first; declare it preserved. Correct the report or report a real failure." }
  if (reason && !retry) return refused
  const at = now()
  const status = pending ? "pending" : reason ? "refused" : "verified"
  const state = outcome === "parked" ? "parked" : "done"
  const verified = status === "verified"
  const version = prior?.version ?? 0
  const ticket = { outcome, work, issue, status, ...(pending ? { retryAt: at + 60_000 } : observation) }
  const data = { taskId: task.id, stationId, source, summary, ref: null, ticket, reportedAt: at,
    outcome: verified ? state : `verification-${status}`, earlyTerminal: verified && task.state === "leased" }
  const put = { type: "put", id: `ticket:${task.id}:${version}:${status}`, now: at, space: "delivery", key: task.id, version, data }
  const finish = verified && !data.earlyTerminal
  const result = await pass.apply(finish ? {
    type: "batch", id: `verify:${task.id}:${version}:${state}`, now: at, commands: [put, {
      type: task.state === "uncertain" ? "resolve" : "finish", id: `finish:${task.id}:${state}`, now: at,
      taskId: task.id, state, result: terminalResult(data),
    }],
  } : put)
  if (!result.ok) return { ok: false, code: result.code, reason: "ticket_report_conflict" }
  if (reason) return refused
  return { ok: true, taskId: task.id, outcome: data.outcome, ticket, finished: finish, earlyTerminal: data.earlyTerminal, held: true,
    nextAction: pending ? "Unverified. Stop here; the host will retry GitHub quietly." : "Verified. Leave preserved work intact; the host checks retirement." }
}
