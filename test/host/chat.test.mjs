import assert from "node:assert/strict"
import test from "node:test"
import { getAllowedToolsForAgent, registerAndVerifyAgents } from "../../src/host/agents.js"
import { KITCHEN_MEMORY_TOOLS } from "../../src/host/constants.js"
import { createFakeCtx } from "./helpers.mjs"

async function registerHead(profile = "home", { memory = false } = {}) {
  const ctx = createFakeCtx()
  const policy = { ok: true, profile, isHeadLocation: true, memory }
  const { enabledAgents } = await registerAndVerifyAgents(ctx, { policy })
  assert.equal(enabledAgents["head-chef"], true)
  return { ctx, policy, head: await ctx.agent.get({ agentID: "head-chef" }) }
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
    ...[
      "pass_status",
      "pass_plan",
      "pass_dispatch",
      "pass_schedule",
      "pass_briefing",
      "pass_settings",
      "pass_doctor",
      "pass_logs",
      "pass_memory_status",
      "pass_memory_search",
      "pass_explain",
      "pass_docs",
      "pass_version",
      "pass_trace",
      "pass_register_project",
    ]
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
    ...[
      "pass_status",
      "pass_plan",
      "pass_dispatch",
      "pass_schedule",
      "pass_briefing",
      "pass_settings",
      "pass_doctor",
      "pass_logs",
      "pass_memory_status",
      "pass_memory_search",
      "pass_explain",
      "pass_docs",
      "pass_version",
      "pass_trace",
    ]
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

test("Head Chef grants explicit kitchen-memory_* tools when policy.memory === true and omits them when false", async () => {
  // memory: true -> explicit non-wildcard kitchen-memory_* tools granted
  const enabled = await registerHead("home", { memory: true })
  const enabledBaseline = enabled.head.permissions.findLastIndex((rule) => rule.effect === "deny")
  const enabledTail = enabled.head.permissions.slice(enabledBaseline + 1)
  const enabledAllowActions = new Set(enabledTail.filter((r) => r.effect === "allow").map((r) => r.action))
  for (const tool of KITCHEN_MEMORY_TOOLS) {
    assert.equal(enabledAllowActions.has(tool), true, `expected permission for ${tool}`)
    assert.equal(getAllowedToolsForAgent("head-chef", enabled.policy).has(tool), true)
    assert.equal(tool.includes("*"), false)
  }

  const keptTools = enabled.ctx.__test.runContextHooks("head-chef", {
    pass_status: {},
    "kitchen-memory_memory_get_context": {},
    "kitchen-memory_graph_query": {},
    "kitchen-memory_unknown_tool": {},
    shell: {},
    edit: {},
  })
  assert.deepEqual(
    Object.keys(keptTools).sort(),
    ["kitchen-memory_graph_query", "kitchen-memory_memory_get_context", "pass_status"],
  )

  enabled.ctx.__test.tools.set("kitchen-memory_memory_get_context", {
    id: "kitchen-memory_memory_get_context",
    execute: async () => ({ content: JSON.stringify({ ok: true }) }),
  })
  const memRes = await enabled.ctx.__test.invokeTool(
    "kitchen-memory_memory_get_context",
    {},
    { agent: "head-chef" },
  )
  assert.deepEqual(memRes, { ok: true })
  await assert.rejects(
    enabled.ctx.__test.invokeTool("kitchen-memory_unknown_tool", {}, { agent: "head-chef" }),
    /Denied: head-chef cannot execute tool kitchen-memory_unknown_tool/,
  )

  // memory: false -> kitchen-memory_* tools omitted and denied
  const disabled = await registerHead("home", { memory: false })
  const disabledBaseline = disabled.head.permissions.findLastIndex((rule) => rule.effect === "deny")
  const disabledAllowActions = new Set(
    disabled.head.permissions
      .slice(disabledBaseline + 1)
      .filter((r) => r.effect === "allow")
      .map((r) => r.action),
  )
  for (const tool of KITCHEN_MEMORY_TOOLS) {
    assert.equal(disabledAllowActions.has(tool), false, `unexpected permission for ${tool}`)
    assert.equal(getAllowedToolsForAgent("head-chef", disabled.policy).has(tool), false)
  }

  const strippedTools = disabled.ctx.__test.runContextHooks("head-chef", {
    pass_status: {},
    "kitchen-memory_memory_get_context": {},
    "kitchen-memory_graph_query": {},
  })
  assert.deepEqual(Object.keys(strippedTools), ["pass_status"])
  await assert.rejects(
    disabled.ctx.__test.invokeTool("kitchen-memory_memory_get_context", {}, { agent: "head-chef" }),
    /Denied: head-chef cannot execute tool kitchen-memory_memory_get_context/,
  )
})
