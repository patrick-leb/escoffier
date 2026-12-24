import { MAX_STEPS, MAX_STEP_TEXT, STEP_STATUSES, attemptKey, parseCookSteps } from "../rail/progress.js"
import { STATION_AGENT_ID, canonicalJson, digestObject } from "./constants.js"
import { bindingKey } from "../pass/validate.js"
import { revalidateBoundRoot } from "./sessions.js"

const reply = (payload) => ({ content: JSON.stringify(payload) })
const refuse = (code, reason) => reply({ ok: false, code, reason })

/**
 * The cook's own checklist for its current task. It feeds The Rail only: it lives in its own
 * record space, so it can never change an order, a task or a delivery.
 */
export function createProgressTool({ ctx, pass, state, now }) {
  return {
    name: "pass_progress",
    description: `Show your plan for the current dispatch as a checklist on The Rail. Send the whole list each time: 1-${MAX_STEPS} short plain-English steps, at most one in_progress. This is display only; report outcomes with pass_report.`,
    input: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        steps: {
          type: "array",
          minItems: 1,
          maxItems: MAX_STEPS,
          items: {
            type: "object",
            properties: {
              text: { type: "string", maxLength: MAX_STEP_TEXT },
              status: { type: "string", enum: [...STEP_STATUSES] },
            },
            required: ["text", "status"],
            additionalProperties: false,
          },
        },
      },
      required: ["taskId", "steps"],
      additionalProperties: false,
    },
    options: { permission: "pass_progress", codemode: false },
    execute: async (input, context) => {
      if (!state.policy?.ok) return refuse("denied", "policy_disabled")
      if (context?.agent !== STATION_AGENT_ID) return refuse("denied", "caller_not_station_chef")

      const { taskId } = input ?? {}
      if (typeof taskId !== "string" || !taskId.startsWith("dispatch:")) return refuse("invalid", "invalid_task_id")
      const steps = parseCookSteps(input.steps)
      if (!steps) return refuse("invalid", "invalid_steps")

      const snap = await pass.read()
      const find = (space, key) => snap.records.find((r) => r.space === space && r.key === key)
      const task = snap.tasks.find((t) => t.id === taskId && t.kind === "station")
      if (!task) return refuse("missing", "dispatch_task_not_found")

      // The same caller checks as pass_report.
      const stationId = task.target
      const reg = state.policy.stationsById.get(stationId)
      if (!reg) return refuse("denied", "unregistered_station")
      if (!state.policy.activeLocalStationIds.has(stationId) || reg.root !== state.policy.canonicalDir) {
        return refuse("denied", "station_not_local_to_location")
      }
      const binding = find("binding", bindingKey(stationId, task.payload?.orderId))?.data
      if (
        binding?.status !== "ready" ||
        binding.profile !== state.policy.profile ||
        binding.root !== reg.root ||
        binding.agent !== STATION_AGENT_ID ||
        !binding.sessionID ||
        binding.sessionID !== context.sessionID
      ) {
        return refuse("denied", "unbound_or_foreign_station_session")
      }
      const live = await revalidateBoundRoot({ ctx, binding, expectedRoot: reg.root, expectedAgent: STATION_AGENT_ID })
      if (!live.ok) return refuse("denied", `live_root_invalid:${live.reason}`)

      if (task.state === "pending") return refuse("conflict", "dispatch_not_admitted")
      if (!["leased", "sent", "uncertain"].includes(task.state)) return refuse("conflict", "dispatch_already_terminal")
      const order = snap.orders.find((o) => o.id === task.payload?.orderId)
      const node = order?.nodes.find((n) => n.id === task.payload?.nodeId)
      if (
        node?.station !== stationId || node.state !== "reserved" || !node.held ||
        taskId !== `dispatch:${attemptKey(order.id, node)}`
      ) {
        return refuse("conflict", "node_not_in_flight")
      }

      const previous = find("progress", taskId)
      if (canonicalJson(previous?.data.steps) === canonicalJson(steps)) return reply({ ok: true, taskId, unchanged: true })
      const version = previous?.version ?? 0
      const saved = await pass.apply({
        type: "put",
        id: `progress:${taskId}:${version}:${digestObject(steps)}`,
        now: now(),
        space: "progress",
        key: taskId,
        version,
        data: { taskId, stationId, steps, reportedAt: now() },
      })
      return saved.ok ? reply({ ok: true, taskId, steps: steps.length }) : refuse(saved.code, "progress_not_saved")
    },
  }
}
