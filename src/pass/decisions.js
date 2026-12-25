import { attemptKey } from "./validate.js"

export const inDecisionProfile = (data, profile) =>
  [data.profile, data.proposal?.profile, data.origin?.profile].every(p => p == null || p === profile)

export const humanQuestionExpired = (data, now) =>
  Number.isSafeInteger(data.expiresAt) && data.expiresAt >= 0 && data.expiresAt <= now

export function decisionNode(orders, data) {
  return orders.find(o => o.id === data.orderId)?.nodes.find(n => n.id === data.nodeId)
}

export function dispatchTarget(taskId) {
  const match = typeof taskId === "string" && /^dispatch:([\w-]+):([\w-]+)(?:#([1-9]\d*))?$/.exec(taskId)
  if (!match || match[3] === "1") return null
  return {orderId: match[1], nodeId: match[2], attempt: Number(match[3] ?? 1)}
}

// A taskless manual question can still belong to a node. Questions without
// a known node remain standalone; never infer ownership from a station alone.
export function obsoleteReason(data, node, task, dismissal) {
  if (!node) return null
  const current = `dispatch:${attemptKey(data.orderId, node)}`
  if (data.taskId != null && data.taskId !== current) {
    const previous = dispatchTarget(data.taskId)
    if (previous?.orderId === data.orderId && previous.nodeId === node.id && previous.attempt < node.attempt)
      return "later_attempt"
    return null // An unknown/mismatched task is not proof of obsolescence.
  }
  if (node.state === "done" && !node.held) return "completed"
  if (node.state === "failed") {
    // Cancelling a waiting node is the only failure without a dispatch.
    if (task?.result?.reason === "cancelled" || !task) return "cancelled"
    if (Array.isArray(dismissal?.taskIds) && dismissal.taskIds.includes(current) &&
        (dismissal.orderId == null || dismissal.orderId === data.orderId)) return "dismissed"
  }
  return null
}

export const decisionCategory = data => ["security", "product-purpose"].includes(data.category)
  ? data.category : "uncategorized"
