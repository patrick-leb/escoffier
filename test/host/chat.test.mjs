import assert from "node:assert/strict"
import test from "node:test"
import { registerAndVerifyAgents } from "../../src/host/agents.js"
import { createFakeCtx } from "./helpers.mjs"

async function registerHead() {
  const ctx = createFakeCtx()
  const policy = { ok: true, profile: "home", isHeadLocation: true }
  const { enabledAgents } = await registerAndVerifyAgents(ctx, { policy })
  assert.equal(enabledAgents["head-chef"], true)
  return { ctx, head: await ctx.agent.get({ agentID: "head-chef" }) }
}

test("Head Chef treats unrelated questions as conversation, not work orders", async () => {
  const { head } = await registerHead()
  assert.equal(head.mode, "primary")
  assert.match(head.system, /Answer general questions directly as ordinary conversation, even when unrelated/)
  assert.match(head.system, /Unless the user clearly requests the action, do not create an order, call pass_\* tools, write to memory, escalate to sous-chef, or dispatch a station/)
  assert.match(head.system, /unavailable tools to verify current facts, say what you cannot verify/)
  assert.match(head.system, /All dispatch, schedule, and settings changes require explicit verified human consent/)
})

test("Head Chef chat retains deny-by-default permissions and command isolation", async () => {
  const { ctx, head } = await registerHead()
  const baseline = head.permissions.findLastIndex(rule => rule.effect === "deny")
  assert.deepEqual(head.permissions.slice(baseline), [
    { action: "*", resource: "*", effect: "deny" },
    ...["pass_status", "pass_plan", "pass_dispatch", "pass_schedule", "pass_briefing", "pass_settings"]
      .map(action => ({ action, resource: "*", effect: "allow" })),
    { action: "subagent", resource: "sous-chef", effect: "allow" },
    { action: "escoffier_consent", resource: "*", effect: "ask" },
  ])
  for (const tool of ["shell", "execute", "edit", "memory_store_message", "websearch"]) {
    await assert.rejects(ctx.__test.invokeTool(tool, {}, { agent: head.id }), /Denied: head-chef/)
  }
  await assert.rejects(
    ctx.__test.invokeTool("subagent", { agent: "chef-de-partie" }, { agent: head.id }),
    /may only delegate to sous-chef/,
  )
})
