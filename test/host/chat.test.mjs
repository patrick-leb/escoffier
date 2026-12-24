import assert from "node:assert/strict"
import test from "node:test"
import { registerAndVerifyAgents } from "../../src/host/agents.js"
import { createFakeCtx } from "./helpers.mjs"

async function registerHead(profile = "home") {
  const ctx = createFakeCtx()
  const policy = { ok: true, profile, isHeadLocation: true }
  const { enabledAgents } = await registerAndVerifyAgents(ctx, { policy })
  assert.equal(enabledAgents["head-chef"], true)
  return { ctx, head: await ctx.agent.get({ agentID: "head-chef" }) }
}

test("Head Chef treats unrelated questions as conversation, not work orders", async () => {
  const { head } = await registerHead("home")
  assert.equal(head.mode, "primary")
  assert.match(head.system, /Answer general questions directly as ordinary conversation, even when unrelated/)
  assert.match(head.system, /Unless the user clearly requests the action, do not create an order, call pass_\* tools, write to memory, escalate to sous-chef, or dispatch a station/)
  assert.match(head.system, /unavailable tools to verify current facts, say what you cannot verify/)
  assert.match(head.system, /By default across all profiles \(Home and Work\) when no custom verifyConsent wrapper is installed/)
  assert.match(head.system, /dispatch, schedule, and settings proposals proceed directly once validated and atomically consumed/)
  assert.match(head.system, /when an operator installs a custom verifyConsent wrapper, all dispatch, schedule, and settings changes require explicit verified human consent/)
  assert.match(head.system, /pass_register_project/)
  assert.match(head.system, /Never guess what 'this repo' means at HQ/)
  assert.match(head.system, /observe-mode metadata only/)
})

test("Head Chef chat retains deny-by-default permissions and command isolation", async () => {
  const { ctx, head } = await registerHead("home")
  const baseline = head.permissions.findLastIndex(rule => rule.effect === "deny")
  assert.deepEqual(head.permissions.slice(baseline), [
    { action: "*", resource: "*", effect: "deny" },
    ...["pass_status", "pass_plan", "pass_dispatch", "pass_schedule", "pass_briefing", "pass_settings", "pass_register_project"]
      .map(action => ({ action, resource: "*", effect: "allow" })),
    { action: "subagent", resource: "sous-chef", effect: "allow" },
    { action: "escoffier_consent", resource: "*", effect: "ask" },
    { action: "escoffier_register_project", resource: "*", effect: "ask" },
  ])
  for (const tool of ["shell", "execute", "edit", "memory_store_message", "websearch"]) {
    await assert.rejects(ctx.__test.invokeTool(tool, {}, { agent: head.id }), /Denied: head-chef/)
  }
  await assert.rejects(
    ctx.__test.invokeTool("subagent", { agent: "chef-de-partie" }, { agent: head.id }),
    /may only delegate to sous-chef/,
  )
})

test("Head Chef on Work HQ does not grant pass_register_project or Home registration prompt", async () => {
  const { ctx, head } = await registerHead("work")
  const baseline = head.permissions.findLastIndex(rule => rule.effect === "deny")
  assert.deepEqual(head.permissions.slice(baseline), [
    { action: "*", resource: "*", effect: "deny" },
    ...["pass_status", "pass_plan", "pass_dispatch", "pass_schedule", "pass_briefing", "pass_settings"]
      .map(action => ({ action, resource: "*", effect: "allow" })),
    { action: "subagent", resource: "sous-chef", effect: "allow" },
    { action: "escoffier_consent", resource: "*", effect: "ask" },
  ])
  assert.doesNotMatch(head.system, /pass_register_project/)
  await assert.rejects(
    ctx.__test.invokeTool("pass_register_project", {}, { agent: head.id }),
    /Denied: head-chef cannot execute tool pass_register_project/,
  )
})
