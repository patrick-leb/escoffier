import { MAX_STEPS, MAX_STEP_TEXT, STEP_STATUSES, parseCookSteps } from "../rail/progress.js"
import { canonicalJson, digestObject } from "./constants.js"
import { verifyStationCaller } from "./sessions.js"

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
      const caller = await verifyStationCaller({ ctx, pass, state, taskId: input?.taskId, context })
      if (!caller.ok) return reply(caller)
      const { taskId, stationId, snap } = caller
      const steps = parseCookSteps(input.steps)
      if (!steps) return refuse("invalid", "invalid_steps")

      const find = (space, key) => snap.records.find((r) => r.space === space && r.key === key)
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
