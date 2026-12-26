import { attemptKey, githubIssue, isDismissed } from "../rail/progress.js"
import { readBoardReadOnly } from "./board.js"
import { findBoardEntry, indexBoard } from "./rail.js"

// Match only explicit, repository-qualified issue evidence. In particular a
// delivery ref.number is normally a PR, not an issue, and briefs are opaque.
export function issueWarnings({ order, snap, policy, kitchenHome, readBoard = readBoardReadOnly }) {
  const issuesOf = (node, fields = node) => {
    const forge = fields.forge ?? policy.manifestsById?.get(node.station)?.forge?.type
    const repo = fields.repo ?? policy.stationsById.get(node.station)?.forgeRepo
    return [
      githubIssue({ source: fields.source }),
      githubIssue({ forge, repo, issue: fields.issue }),
      githubIssue({ forge, repo, issue: fields.issueNumber }),
      fields.type === "issue" && githubIssue({ forge, repo, issue: fields.number }),
      githubIssue({ forge, repo, issueUrl: fields.issueUrl }),
      githubIssue({ forge, repo, ticket: fields.ticket }),
    ].filter(Boolean)
  }
  const wanted = new Set()
  for (const node of order.nodes) {
    for (const issue of issuesOf(node)) wanted.add(`${node.station}:${issue.url}`)
  }
  if (!wanted.size) return []
  const records = new Map(snap.records.map(r => [`${r.space}:${r.key}`, r.data]))
  const tasks = new Map(snap.tasks.map(t => [t.id, t]))
  const tickets = new Map(snap.records.filter(r => r.space === "ticket").map(r => [r.key, r.data?.source]))
  const boards = new Map()
  const warnings = []
  for (const old of snap.orders) {
    if (old.replacedBy || old.id === order.id) continue
    for (const node of old.nodes) {
      if (node.state !== "failed" || !order.nodes.some(n => n.station === node.station)) continue
      const station = node.station
      const id = `dispatch:${attemptKey(old.id, node)}`
      const delivery = records.get(`delivery:${id}`)
      const task = tasks.get(id)
      const issues = [node, delivery, delivery?.ref, task?.result?.ref].filter(Boolean).flatMap(fields => issuesOf(node, fields))
      const admin = records.get(`admin:${old.id}:${node.id}`) ?? delivery?.evidence
      for (const item of Object.values(admin?.items ?? {})) {
        if (item?.type === "issue") issues.push(githubIssue({ forge: "github", repo: admin.repo, issue: item.number }))
      }
      try {
        if (!boards.has(station)) {
          const loaded = readBoard(station, kitchenHome)
          boards.set(station, loaded.ok ? indexBoard(loaded.board, policy.stationsById.get(station), tickets, policy.profile) : new Map())
        }
        const board = findBoardEntry(boards.get(station), old, node, task?.result?.sentAt ?? task?.due ?? old.createdAt)
        if (board) issues.push(...issuesOf(node, board))
      } catch {
        boards.set(station, new Map()) // Missing local evidence never blocks planning.
      }
      const matches = new Set(issues.filter(issue => issue && wanted.has(`${station}:${issue.url}`)).map(issue => issue.url))
      if (!matches.size) continue
      const marker = records.get(`dismissed:${old.id}`)
      const dismissed = isDismissed(old, marker)
      for (const issueUrl of matches) warnings.push({
        reason: "previous_issue_failure", orderId: old.id, nodeId: node.id, station, issueUrl,
        dismissed, ...(dismissed ? { dismissalReason: marker.reason ?? null } : {}),
      })
    }
  }
  return warnings
}
