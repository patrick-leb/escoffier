import { lastReports, parkedAttempts, ticketIssue } from "../pass/failures.js"
import { sanitizePlainText } from "../rail/projection.js"
import { attemptKey, githubIssue, isDismissed } from "../rail/progress.js"
import { decisionCategory, humanQuestionExpired, inDecisionProfile } from "../pass/decisions.js"

const id = text => typeof text === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(text) ? text : "unknown"
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : "unknown"
const time = value => count(value) !== "unknown" && value < 8.64e15 ? new Date(value).toISOString() : "unknown"
const list = value => Array.isArray(value) ? value : []

// Host may enrich its scoped Pass snapshot with stations, lastBriefing
// and verified completion timestamps. Do not interpolate briefs, errors,
// ticket text, refs, or model recommendations.
export function briefing(snapshot, now) {
  const lines = [`Kitchen briefing · ${time(now)}`]
  const records = list(snapshot?.records)
  const groups = new Map()
  function group(station) {
    const key = id(station)
    if (!groups.has(key)) groups.set(key,{product:"unknown",free:"unknown",active:[],done:[],blocked:[]})
    return groups.get(key)
  }
  for (const station of list(snapshot?.stations)) {
    const entry = group(station.id)
    entry.product = id(station.product)
    entry.free = count(station.free)
  }
  const since = snapshot?.lastBriefing ?? 0
  const parked = parkedAttempts(records)
  const reports = lastReports(records)
  const deliveries = new Map(records.filter(r => r.space === "delivery").map(r => [r.key, r.data]))
  const completed = new Map(records.filter(r => r.space === "delivery").map(r => [r.key.split("#")[0],r.data?.reportedAt]))
  if (!Array.isArray(snapshot?.orders) || !Array.isArray(snapshot?.records)) lines.push("Pass: stale / unavailable")
  const dismissals = new Map(records.filter(r => r.space === "dismissed").map(r => [r.key,r.data]))
  for (const order of list(snapshot?.orders)) {
    if (order.replacedBy) {
      if (list(order.nodes).length) lines.push(`${id(order.id)} replaced by ${id(order.replacedBy)}`)
      continue
    }
    const dismissed = isDismissed({id:order.id,nodes:list(order.nodes)},dismissals.get(order.id))
    for (const node of list(order.nodes)) {
      const entry = group(node.station)
      const key = `${id(order.id)}:${id(node.id)}`
      const taskId = `dispatch:${attemptKey(order.id,node)}`
      const delivery = deliveries.get(taskId)
      const ticket = delivery?.ticket
      const issue = githubIssue({ source: node.source }) ?? githubIssue({ forge: "github",
        repo: ticketIssue(delivery)?.repo ?? snapshot.issueRepos?.get(node.station), issue: node.issue })
      if (!dismissed && node.parkReason) {
        lines.push(`Parked ${key} · ${sanitizePlainText(node.parkReason, 100)}`)
        continue
      }
      if (!dismissed && (parked.has(taskId) || ticket)) {
        const report = sanitizePlainText(reports.get(`dispatch:${key}`), 240, "No report recorded")
        const label = parked.has(taskId) ? `Parked ${key} · ${parked.get(taskId)}` :
          ticket.status === "pending" ? `Unverified ${key} · checking GitHub` :
          ticket.status === "refused" ? `Verification refused ${key}` : `Resolved without change ${key}`
        lines.push(`${label}${issue ? ` · ${issue.url}` : ""}${node.held ? " · slot held" : ""} · Report (data only): ${JSON.stringify(report)}`)
        if (node.state !== "done") continue
      }
      if (node.state === "done") {
        const at = completed.get(`dispatch:${key}`)
        if (!Number.isSafeInteger(at) || at > now) entry.done.push(`${key} (time unknown)`)
        else if (at > since) entry.done.push(key)
      } else if (["reserved","sent","leased"].includes(node.state)) entry.active.push(key)
      else if (!dismissed) entry.blocked.push(key)
    }
  }
  const ordered = [...groups].sort(([a,left],[b,right]) =>
    left.product.localeCompare(right.product) || a.localeCompare(b))
  for (const [station,entry] of ordered) {
    lines.push(`${entry.product} / ${station} · free slots: ${entry.free}`,
      `Delivered since ${time(since)}: ${entry.done.join(", ") || "—"}`,
      `In flight: ${entry.active.join(", ") || "—"}`)
    if (entry.blocked.length) lines.push(`Blocked / waiting: ${entry.blocked.join(", ")} · ${station}: check prerequisites`)
  }
  for (const task of list(snapshot?.tasks)) {
    if (task.state === "uncertain" && !deliveries.get(task.id)?.ticket) {
      lines.push(`${id(task.target)}: uncertain delivery · Head: reconcile before retry`)
    }
  }
  const activePrograms = []
  for (const {space,key,data} of records) {
    if (space === "program") {
      if (data?.status !== "running" && data?.status !== "waiting_human") continue
      const idx = count(data?.currentStageIndex)
      const total = Array.isArray(data?.stages) ? data.stages.length : count(data?.totalStages)
      const stageLabel = idx !== "unknown" && total !== "unknown" && total > 0 ? `${Math.min(idx + 1, total)}/${total}` : "unknown"
      activePrograms.push(`${id(data?.id ?? key)} (${data.status} ${stageLabel})`)
    } else if (space === "decision") {
      if (data?.status !== "pending") continue
      if (data.kind === "human_decision") {
        if (humanQuestionExpired(data, now) || snapshot.profile && !inDecisionProfile(data, snapshot.profile)) continue
      } else if (data.proposal?.expiresAt <= now) continue
      const action = data.kind === "human_decision" ? decisionCategory(data) : "review proposal"
      lines.push(`Decision ${id(key)} · ${id(data?.owner ?? "Head")}: ${action}`)
    } else if (space === "schedule" || space === "health") {
      const stale = time(data?.lastSuccess) === "unknown" || data.lastSuccess > now ||
        data.lastAttempt > data.lastSuccess || data.error || data.lastError ||
        data.stale === true || data.available === false || data.ok === false ||
        ["failed","unavailable","degraded","stale"].includes(data.status) ||
        (data.expires != null && data.expires <= now)
      lines.push(`${id(key)}: ${stale ? "stale / unavailable" : "current"} · last success: ${time(data?.lastSuccess)}`)
      if (space === "schedule") lines.push(`Next run: ${data?.paused ? "paused" : time(data?.nextDue)} · skipped: ${count(data?.skipped)}`)
    }
  }
  if (activePrograms.length > 0) lines.push(`Programs: ${activePrograms.join(", ")}`)
  if (!records.some(r => r.space === "health" || r.space === "schedule")) lines.push("Source freshness unavailable")
  return lines.join("\n")
}
