import { attemptKey, backlogJob } from "../pass/validate.js"
import { terminalResult, ticketIssue } from "../pass/failures.js"
import { githubIssue } from "../rail/progress.js"
import { collectProfileOccupancy, resolveBoardTicketSource, ticketSources } from "./board.js"
import { buildExcludedLabels, verifyBacklogClosure } from "./backlog.js"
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

async function observe(run, issue, excluded, claimLabel, outcome, summary, observedIssue) {
  const path = `repos/${issue.repo}/issues/${issue.number}`
  const get = async endpoint => JSON.parse(await run(["api", "--hostname", "github.com", endpoint]))
  try {
    const raw = observedIssue ?? await get(path)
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

async function checkClosure({ task, node, order, prior, outcome, policy, snap, kitchenHome, deps }) {
  const source = node.source
  const stationId = node.station
  const stationReg = policy.stationsById.get(stationId)
  const d = prior?.data
  const checkpoint = d?.ref === null && d.source === source && d.taskId === task.id && d.stationId === stationId
  // A pending/refused receipt replaces the claim checkpoint. Only carry forward
  // a claim we verified here, never infer one from a matching outcome alone.
  const claimed = checkpoint && (prior.version === 1 && d.outcome === "claimed" ||
    prior.version === 2 && d.outcome === "worktree-ready" && d.evidence?.initialClaim === true ||
    d.ticket?.outcome === outcome && d.ticket.initialClaim === true)
  const triage = outcome === "triaged"
  if (!claimed || (triage && task.id !== `dispatch:${order.id}:${node.id}`) ||
      snap.records.some(r => r.data?.taskId === task.id && (r.data.ref != null || r.data.hadPr))) {
    return { ok: false, code: "denied", reason: "backlog_closure_unverified" }
  }
  const occupancy = collectProfileOccupancy({
    stationsById: policy.stationsById, profile: policy.profile, kitchenHome,
    records: snap.records, readBoard: deps.readBoard,
  })
  const station = occupancy.ok && occupancy.byStation.get(stationId)
  const owner = occupancy.ok && occupancy.sourceOwners.get(source)
  if (!station || (owner && owner !== stationId) || (triage && (owner || station.passWorktreeRecords.has(source)))) {
    return { ok: false, code: "blocked", reason: "backlog_worktree_not_excluded" }
  }
  const tickets = ticketSources(snap.records)
  const priorPr = station.board.history?.some(entry =>
    (entry?.source === source || (typeof entry?.ticket === "string" &&
      resolveBoardTicketSource(entry.ticket, stationReg, tickets, policy.profile).source === source)) &&
    (entry.pr != null || entry.prUrl != null || ["PR_OPEN", "CI_RUNNING", "ADDRESSING_CI", "WAITING_REVIEW",
      "ADDRESSING_REVIEW", "MERGE_CHECK", "MERGED"].includes(entry.state)))
  if (priorPr) return { ok: false, code: "denied", reason: "backlog_prior_pr" }
  const closure = await verifyBacklogClosure({ snap, order, node, stationReg, gh: deps.backlogGh })
  if (!closure || (triage && closure.pending))
    return { ok: false, code: "denied", reason: "backlog_closure_unverified" }
  return { ok: true, ...closure }
}

// A pending report owns the delivery slot but is never a terminal receipt. Retry
// from that same version after a restart, fencing the verification and finish.
export async function reportTicket({ pass, policy, settings, order, task, node, prior, outcome, summary, work, snap, kitchenHome, deps, releaseNode, now, retry = false }) {
  const { orderId, nodeId, source } = task.payload
  const stationId = task.target
  const manifest = policy.manifestsById.get(stationId)
  const stationReg = policy.stationsById.get(stationId)
  const current = linkedIssue(node, stationReg, manifest)
  const triage = outcome === "triaged"
  // Both worker retries and fresh station corrections must match the first receipt.
  const original = ticketIssue(prior?.data)
  const issue = original ?? current
  if (policy.profile !== "home" || !issue || source !== node.source || node.station !== stationId ||
      task.id !== `dispatch:${attemptKey(orderId, node)}` || (!triage && !TICKET_OUTCOMES.includes(outcome)) ||
      (retry || prior?.data?.ticket) && !original ||
      original && (prior.data.taskId !== task.id || prior.data.stationId !== stationId || prior.data.source !== source))
    return { ok: false, code: "invalid", reason: "linked_github_issue_required" }
  if (triage ? !summary.trim() : !["none", "preserved"].includes(work) || summary.trim().length < 10)
    return { ok: false, code: "invalid", reason: "declare_work_and_explain_issue_in_summary" }

  const job = backlogJob(order)
  const scheduledClosure = triage || (job && outcome === "resolved-without-change")
  const changed = !current || current.url !== issue.url || current.repo !== issue.repo || current.number !== issue.number
  const closure = changed ? { ok: false, code: "blocked", reason: "linked_github_issue_changed" }
    : scheduledClosure && await checkClosure({ task, node, order, prior, outcome, policy, snap, kitchenHome, deps })
  const blocked = closure && !closure.ok
  if (blocked && !retry) return closure
  const excluded = buildExcludedLabels(manifest, job && settings?.backlog?.[job]?.skipLabels)
  const check = blocked ? closure : await releaseNode({ orderId, nodeId, checkOnly: true, ticketWork: triage ? "none" : work })
  if (triage && (!check.ok || check.mode !== "verified_absent"))
    return { ok: false, code: "blocked", reason: "backlog_worktree_not_excluded" }
  let observation = {}
  if (!check.ok) observation = { reason: check.reason ?? "work_not_verified" }
  else if (closure?.pending) observation = { pending: true }
  else if (!triage) observation = await observe(deps.adminForge, current, excluded, manifest.intake?.claimLabel, outcome, summary, closure?.issue)
  const { pending, reason } = observation
  const refused = { ok: false, code: "blocked", reason,
    nextAction: "Not accepted. Check the linked issue, exact explanation comment, state and parking label. Save and push any work first; declare it preserved. Correct the report or report a real failure." }
  if (reason && !retry) return refused
  const at = now()
  const status = pending ? "pending" : reason ? "refused" : "verified"
  const state = outcome === "parked" ? "parked" : "done"
  const verified = status === "verified"
  const version = prior?.version ?? 0
  const ticket = { outcome, work, issue, status,
    ...(scheduledClosure && !verified && (closure.ok || prior?.data.ticket?.initialClaim) ? { initialClaim: true } : {}),
    ...(pending ? { retryAt: at + 60_000 } : observation) }
  const data = {
    taskId: task.id, stationId, source, summary, ref: null, reportedAt: at,
    // Opt in at verification, not on upgrade: never replay historical tickets.
    ...(verified && !triage ? { notifyHead: true } : {}),
    earlyTerminal: verified && task.state === "leased",
    ...(triage ? { outcome, evidence: { source, observedState: "closed" } }
      : { ticket, outcome: verified ? state : `verification-${status}` }),
  }
  const put = { type: "put", id: `ticket:${task.id}:${version}:${status}`, now: at, space: "delivery", key: task.id, version, data, ...(scheduledClosure ? { rev: snap.rev } : {}) }
  const finish = verified && !data.earlyTerminal
  const result = await pass.apply(finish ? {
    type: "batch", id: `verify:${task.id}:${version}:${state}`, now: at, commands: [put, {
      type: task.state === "uncertain" ? "resolve" : "finish", id: `finish:${task.id}:${state}`, now: at,
      taskId: task.id, state, result: terminalResult(data),
    }],
  } : put)
  if (!result.ok) return { ok: false, code: result.code, reason: "ticket_report_conflict" }
  if (reason) return refused
  return { ok: true, taskId: task.id, outcome: data.outcome, ticket: data.ticket, finished: finish, earlyTerminal: data.earlyTerminal, held: true,
    nextAction: pending ? "Unverified. Stop here; the host will retry GitHub quietly." : "Verified. Leave preserved work intact; the host checks retirement." }
}
