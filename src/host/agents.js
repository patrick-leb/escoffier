import {
  ABOYEUR_AGENT_ID,
  HEAD_AGENT_ID,
  HEAD_TOOLS,
  HOME_HEAD_TOOLS,
  KITCHEN_MEMORY_TOOLS,
  SOUS_AGENT_ID,
  STATION_AGENT_ID,
  STATION_TOOLS,
} from "./constants.js"
import { jiraPrompt } from "../service/intake.js"
import { COOK_AGENTS, listAvailableModels, validateModelRef } from "./settings.js"

const HEAD_SYSTEM_PROMPT = [
  "You are Head Chef, the conversational coordinator for Escoffier.",
  "Answer general questions directly as ordinary conversation, even when unrelated to Escoffier.",
  "Unless the user clearly requests the action, do not create an order, call pass_* tools, write to memory, escalate to sous-chef, or dispatch a station for these questions.",
  "If you need unavailable tools to verify current facts, say what you cannot verify rather than guessing.",
  "For coordination requests, summarize state, draft plans, surface decisions, inspect or propose kitchen settings changes via pass_settings, and consult sous-chef only on ambiguous scope or trade-offs.",
  "Before planning an order, check whether the request is a kitchen setting. Models, extra instructions for cooks, work mode, memory, the board, schedules, the catalog and each station's own rules are settings: change them yourself with pass_settings, never with an order. To add to existing instructions or station notes, read them with action get first and send the whole new text, in the user's own words. When the user wants work done in a registered station that is observe-only, turn it on with activate and tell them the rules it returns. Projects differ, so set each station's rules for that project alone: whether green CI is required, the base branch, how many worktrees, whether the station lands its own changes, and notes for anything else the user says about how it works. Never drop the CI requirement of a station that has it, or let a station land its own changes, unless the user asks. If something about the kitchen is neither a setting nor code in a registered project, say you cannot change it yet instead of dispatching a guess.",
  "Every order is build, report or admin. When the user asks to implement, fix, add or change code in a project, use build: node source build:<orderId>:<nodeId>, which ends in a checked pull request the user merges, or lands on the base branch if that station's landing rule is merge. When they ask to investigate, audit or explain, use report: node source direct:<orderId>:<nodeId>, which can never change files. When they ask to create or tidy GitHub issues or milestones, use admin: node source admin:<orderId>:<nodeId>, which the station carries out in its own repository without code, worktree or pull request. Put the exact titles, texts, labels and milestone in the brief. Set allow to update or close only when the user asked to change, close or reopen existing issues. An admin order never starts work on the issues it creates: that takes a separate order the user asks for. When it ends, give the user the links from pass_status (report.github). If it is unclear, ask. Always tell the user which mode you chose, and never describe a report order as building anything. If build is refused, say so instead of falling back to report. You cannot change GitHub yourself: delegate it as an admin order.",
  "When an order is stuck (uncertain, failed, or sent to a cook that died) and the user wants to stop it or run it again, use pass_recover with action cancel or retry and their reason; if it refuses, tell the user why instead of planning a replacement order. When the user wants a failed order cleaned up, cleared or off the board, use action dismiss: it only hides the order. Never dismiss one the user did not ask about.",
  "You never edit source files, never run shell commands, never call providers directly, and never approve your own proposals.",
  "By default across all profiles (Home and Work) when no custom verifyConsent wrapper is installed, dispatch, schedule, and settings proposals proceed directly once validated and atomically consumed; when an operator installs a custom verifyConsent wrapper, all dispatch, schedule, and settings changes require explicit verified human consent.",
].join(" ")

const HEAD_HOME_REGISTRATION_PROMPT = [
  "On Home HQ, when the user explicitly asks to add or register a local git project as a product or station, call pass_register_project with the user's explicit absolute path and product display name (preserving apostrophes and punctuation, plus optional station slug and area) so Escoffier can confirm observe-mode metadata-only registration through the native interactive prompt—do not refuse valid Home HQ registration requests.",
  "Never guess what 'this repo' means at HQ: if the user says 'add this repo as a station' or omits an explicit absolute path or product name, ask for the exact absolute local git path and product name before calling pass_register_project.",
  "Project registration via pass_register_project is observe-mode metadata only: it never dispatches work, creates grants/bindings/jobs/plans, runs shell commands, or modifies the target repository.",
].join(" ")

const SOUS_SYSTEM_PROMPT = [
  "You are Sous Chef, a read-only product and sequencing adviser.",
  "Reason strictly from the curated facts passed in the prompt.",
  "Return options, evidence, unknowns, and a recommendation. You have zero tool permissions and cannot grant authority.",
].join(" ")

const ABOYEUR_SYSTEM_PROMPT = [
  "You are Aboyeur (Jira), a read-only Work intake scout.",
  "Execute only the permitted read-only Jira MCP query for the assigned job run.",
  "Return structured candidate items via pass_intake_report with exact fields {source, provider, revision, eligible}.",
  "Never mutate, assign, transition, or comment on Jira issues.",
].join(" ")

export const CONSENT_ACTION = "escoffier_consent"
export const REGISTER_CONSENT_ACTION = "escoffier_register_project"

export function buildAgentPermissions(allowedRules, askRules = []) {
  return [
    { action: "*", resource: "*", effect: "deny" },
    ...allowedRules.map((r) => ({ action: r.action, resource: r.resource, effect: "allow" })),
    ...askRules.map((r) => ({ action: r.action, resource: r.resource, effect: "ask" })),
  ]
}

export function verifyEffectivePermissions(permissions, expectedAllowKeys, expectedAskKeys = new Set()) {
  if (!Array.isArray(permissions)) return { ok: false, reason: "missing_permissions_array" }
  let lastDenyAllIdx = -1
  for (let i = 0; i < permissions.length; i++) {
    const r = permissions[i]
    if (r && r.action === "*" && r.resource === "*" && r.effect === "deny") {
      lastDenyAllIdx = i
    }
  }
  if (lastDenyAllIdx === -1) {
    return { ok: false, reason: "missing_deny_all_baseline" }
  }

  const tail = permissions.slice(lastDenyAllIdx + 1)
  const seenAllowed = new Set()
  const seenAsk = new Set()
  for (const rule of tail) {
    if (!rule || typeof rule.action !== "string" || typeof rule.resource !== "string") {
      return { ok: false, reason: "malformed_permission_rule" }
    }
    if (rule.effect === "deny") continue
    if (rule.action.includes("*") || rule.action.includes("?")) {
      return { ok: false, reason: "wildcard_action_after_deny_all", action: rule.action }
    }
    const key = `${rule.action}::${rule.resource}`
    if (rule.effect === "ask") {
      if (!expectedAskKeys.has(key)) {
        return { ok: false, reason: "unexpected_ask_rule", rule }
      }
      seenAsk.add(key)
      continue
    }
    if (!expectedAllowKeys.has(key)) {
      return { ok: false, reason: "unexpected_permission_grant", rule }
    }
    seenAllowed.add(key)
  }

  for (const key of expectedAllowKeys) {
    if (!seenAllowed.has(key)) {
      return { ok: false, reason: "missing_expected_permission_grant", key }
    }
  }
  for (const key of expectedAskKeys) {
    if (!seenAsk.has(key)) {
      return { ok: false, reason: "missing_expected_ask_rule", key }
    }
  }
  return { ok: true }
}

export function getAllowedToolsForAgent(agentId, policy) {
  if (agentId === HEAD_AGENT_ID) {
    const base =
      policy?.ok && policy.profile === "home" && policy.isHeadLocation
        ? HOME_HEAD_TOOLS
        : HEAD_TOOLS
    if (policy?.ok && policy.memory === true) {
      return new Set([...base, ...KITCHEN_MEMORY_TOOLS])
    }
    return new Set(base)
  }
  if (agentId === SOUS_AGENT_ID) {
    return new Set()
  }
  if (agentId === ABOYEUR_AGENT_ID) {
    if (policy?.profile !== "work") return new Set()
    return new Set(["pass_intake_report", ...(policy.jiraReadTools || [])])
  }
  if (agentId === STATION_AGENT_ID) {
    return new Set(STATION_TOOLS)
  }
  return new Set()
}

// One shared agent receives the entire tool list. Never grant it a union of
// unrelated query scopes, or infer a read-only server from tool names.
async function canGrantJira(policy, verifyJiraScope) {
  if (!policy?.ok || policy.profile !== "work" || typeof verifyJiraScope !== "function") return false
  const jobs = policy.localJobs.filter(entry => entry.job.kind === "agent")
  const stationId = jobs[0]?.stations[0]
  if (!policy.activeLocalStationIds.has(stationId)) return false
  const reg = policy.stationsById.get(stationId)
  const intake = policy.manifestsById.get(stationId)?.intake
  const station = { id: reg.id, root: reg.root, jiraSite: reg.jiraSite, forgeRepo: reg.forgeRepo, intake }
  for (const { job, stations, root } of jobs) {
    if (stations.length !== 1 || stations[0] !== stationId || !jiraPrompt({
      profile: policy.profile, station, jobId: job.id, runId: "registration",
      jiraReadTools: policy.jiraReadTools, isolated: true,
    })) return false
    try {
      const approved = await verifyJiraScope(structuredClone({
        profile: policy.profile, tools: policy.jiraReadTools, jobId: job.id, root, runId: "registration",
        station, stations: [station], jql: intake.jql, mcpServer: intake.mcpServer,
      }))
      if (approved !== true) return false
    } catch {
      return false
    }
  }
  return true
}

export async function registerAndVerifyAgents(ctx, state, verifyJiraScope) {
  const registrations = []
  const enabledAgents = {
    [HEAD_AGENT_ID]: false,
    [SOUS_AGENT_ID]: false,
    [ABOYEUR_AGENT_ID]: false,
  }
  const verificationErrors = {}

  if (!ctx?.agent?.transform) {
    return {
      registrations,
      enabledAgents,
      verificationErrors: { host: "agent_transform_unavailable" },
    }
  }

  const policy = state.policy
  const canRegisterHead = Boolean(policy?.ok && policy.isHeadLocation)
  const canRegisterProjects = Boolean(canRegisterHead && policy.profile === "home")
  const canUseMemory = Boolean(canRegisterHead && policy.memory === true)
  const canRegisterAboyeur = await canGrantJira(policy, verifyJiraScope)

  const headToolsForProfile = [
    ...(canRegisterProjects ? HOME_HEAD_TOOLS : HEAD_TOOLS),
    ...(canUseMemory ? KITCHEN_MEMORY_TOOLS : []),
  ]
  const headAllowedRules = [
    ...headToolsForProfile.map((action) => ({ action, resource: "*" })),
    { action: "subagent", resource: SOUS_AGENT_ID },
  ]
  const headAskRules = [
    { action: CONSENT_ACTION, resource: "*" },
    ...(canRegisterProjects ? [{ action: REGISTER_CONSENT_ACTION, resource: "*" }] : []),
  ]
  const headSystemPrompt = canRegisterProjects
    ? `${HEAD_SYSTEM_PROMPT} ${HEAD_HOME_REGISTRATION_PROMPT}`
    : HEAD_SYSTEM_PROMPT
  const sousAllowedRules = []
  const aboyeurAllowedRules = canRegisterAboyeur
    ? [
        { action: "pass_intake_report", resource: "*" },
        ...policy.jiraReadTools.map((action) => ({ action, resource: "*" })),
      ]
    : []

  // Validate persisted model overrides against current host model availability at startup
  const invalidPersistedModels = new Set()
  state.invalidPersistedModels = invalidPersistedModels
  const startupModels = state.settings?.models ?? {}
  if (Object.keys(startupModels).length > 0) {
    const modelsRes = await listAvailableModels(ctx)
    if (!modelsRes.ok) {
      verificationErrors.models = modelsRes.reason
      for (const agentId of Object.keys(startupModels)) {
        invalidPersistedModels.add(agentId)
      }
    } else {
      for (const [agentId, rawRef] of Object.entries(startupModels)) {
        const parsed = validateModelRef(rawRef)
        if (!parsed.ok) {
          invalidPersistedModels.add(agentId)
          verificationErrors[`model:${agentId}`] = parsed.reason
          continue
        }
        const match = modelsRes.models.find(
          (m) => m.providerID === parsed.providerID && m.id === parsed.modelID,
        )
        if (!match) {
          invalidPersistedModels.add(agentId)
          verificationErrors[`model:${agentId}`] = "model_not_available"
          continue
        }
        if (parsed.variant !== null && !match.variants.includes(parsed.variant)) {
          invalidPersistedModels.add(agentId)
          verificationErrors[`model:${agentId}`] = "model_variant_not_available"
        }
      }
    }
  }

  const reg = await ctx.agent.transform((editor) => {
    const configuredModels = state.settings?.models ?? {}
    const applyConfiguredModel = (agentId, agent) => {
      if (invalidPersistedModels.has(agentId)) return
      const rawRef = configuredModels[agentId]
      if (typeof rawRef !== "string") return
      const parsed = validateModelRef(rawRef)
      if (!parsed.ok) return
      agent.model = {
        providerID: parsed.providerID,
        id: parsed.modelID,
        ...(parsed.variant ? { variant: parsed.variant } : {}),
      }
    }

    if (canRegisterHead) {
      editor.update(HEAD_AGENT_ID, (agent) => {
        agent.name = "Head Chef"
        agent.description = "Conversational Escoffier coordinator for multi-station status, plans, briefings, and consent-gated dispatches."
        agent.mode = "primary"
        agent.hidden = false
        agent.system = headSystemPrompt
        agent.permissions = [...(agent.permissions || []), ...buildAgentPermissions(headAllowedRules, headAskRules)]
        applyConfiguredModel(HEAD_AGENT_ID, agent)
      })

      editor.update(SOUS_AGENT_ID, (agent) => {
        agent.name = "Sous Chef"
        agent.description = "Read-only product and dependency adviser invoked by Head Chef with curated facts."
        agent.mode = "subagent"
        agent.hidden = false
        agent.system = SOUS_SYSTEM_PROMPT
        agent.permissions = [...(agent.permissions || []), ...buildAgentPermissions(sousAllowedRules)]
        applyConfiguredModel(SOUS_AGENT_ID, agent)
      })
    }

    if (canRegisterAboyeur) {
      editor.update(ABOYEUR_AGENT_ID, (agent) => {
        agent.name = "Aboyeur Jira"
        agent.description = "Dedicated read-only Work Jira MCP intake scout."
        agent.mode = "primary"
        agent.hidden = true
        agent.system = ABOYEUR_SYSTEM_PROMPT
        agent.permissions = [...(agent.permissions || []), ...buildAgentPermissions(aboyeurAllowedRules)]
        applyConfiguredModel(ABOYEUR_AGENT_ID, agent)
      })
    }

    for (const agentId of Object.keys(configuredModels)) {
      if (agentId === HEAD_AGENT_ID || agentId === SOUS_AGENT_ID || agentId === ABOYEUR_AGENT_ID) continue
      if (invalidPersistedModels.has(agentId)) continue
      // OpenCode loads agent files after this runs, so a cook is not listed yet. Its file is merged on top.
      editor.update(agentId, (agent) => {
        applyConfiguredModel(agentId, agent)
      })
    }
  })
  registrations.push(reg)

  // Verify effective agent policies via ctx.agent.list()
  let listed = []
  try {
    const rawList = await ctx.agent.list()
    listed = Array.isArray(rawList) ? rawList : Array.isArray(rawList?.data) ? rawList.data : []
  } catch {
    listed = []
  }
  const byId = new Map(listed.map((a) => [a.id, a]))

  if (canRegisterHead) {
    const headAgent = byId.get(HEAD_AGENT_ID)
    const headCheck = verifyEffectivePermissions(
      headAgent?.permissions,
      new Set(headAllowedRules.map((r) => `${r.action}::${r.resource}`)),
      new Set(headAskRules.map((r) => `${r.action}::${r.resource}`)),
    )
    if (headCheck.ok) {
      enabledAgents[HEAD_AGENT_ID] = true
    } else {
      verificationErrors[HEAD_AGENT_ID] = headCheck.reason
    }

    const sousAgent = byId.get(SOUS_AGENT_ID)
    const sousCheck = verifyEffectivePermissions(sousAgent?.permissions, new Set())
    if (sousCheck.ok) {
      enabledAgents[SOUS_AGENT_ID] = true
    } else {
      verificationErrors[SOUS_AGENT_ID] = sousCheck.reason
    }
  }

  if (canRegisterAboyeur) {
    const aboyeurAgent = byId.get(ABOYEUR_AGENT_ID)
    const aboyeurCheck = verifyEffectivePermissions(
      aboyeurAgent?.permissions,
      new Set(aboyeurAllowedRules.map((r) => `${r.action}::${r.resource}`)),
    )
    if (aboyeurCheck.ok) {
      enabledAgents[ABOYEUR_AGENT_ID] = true
    } else {
      verificationErrors[ABOYEUR_AGENT_ID] = aboyeurCheck.reason
    }
  }

  // Defense-in-depth context hook: strip unauthorized pass_* tools (and ALL tools for sous-chef)
  if (ctx.session?.hook) {
    const contextReg = await ctx.session.hook("context", (event) => {
      // Added per request because agent files load after transforms, so a transform never sees a cook's prompt.
      const { cooks, [event?.agent]: own } = state.settings?.instructions ?? {}
      const extra = [COOK_AGENTS.includes(event?.agent) && cooks, own].filter(Boolean).join("\n\n")
      if (extra) event.system?.push({ type: "text", text: extra })

      if (!event?.tools || typeof event.tools !== "object") return
      const agentId = event.agent

      if (agentId === SOUS_AGENT_ID || (agentId === ABOYEUR_AGENT_ID && !enabledAgents[ABOYEUR_AGENT_ID])) {
        for (const key of Object.keys(event.tools)) {
          delete event.tools[key]
        }
        return
      }

      const allowed = getAllowedToolsForAgent(agentId, policy?.ok ? policy : null)
      for (const toolName of Object.keys(event.tools)) {
        if (toolName.startsWith("pass_")) {
          if (!allowed.has(toolName)) {
            delete event.tools[toolName]
          }
          continue
        }
        // For head-chef and aboyeur-jira, strip any non-explicitly-allowed tools (including shell/edit/execute)
        if (agentId === HEAD_AGENT_ID) {
          if (!allowed.has(toolName) && toolName !== "subagent") {
            delete event.tools[toolName]
          }
        } else if (agentId === ABOYEUR_AGENT_ID) {
          if (!allowed.has(toolName)) {
            delete event.tools[toolName]
          }
        }
      }
    })
    registrations.push(contextReg)
  }

  // Defense-in-depth execute.before hook: block any tool call violating Escoffier agent boundaries
  if (ctx.tool?.hook) {
    const beforeReg = await ctx.tool.hook("execute.before", (event) => {
      const agentId = event.agent
      const toolName = event.tool

      if (agentId === SOUS_AGENT_ID) {
        throw new Error(`Denied: ${SOUS_AGENT_ID} has zero tool permissions`)
      }

      if (agentId === HEAD_AGENT_ID) {
        if (!enabledAgents[HEAD_AGENT_ID]) {
          throw new Error(`Denied: ${HEAD_AGENT_ID} workflow disabled due to policy/isolation failure`)
        }
        if (toolName === "subagent") {
          const targetAgent = event.input?.agent ?? event.input?.agentID ?? event.input?.subagent
          if (targetAgent !== SOUS_AGENT_ID) {
            throw new Error(`Denied: ${HEAD_AGENT_ID} may only delegate to ${SOUS_AGENT_ID}`)
          }
          return
        }
        if (!headToolsForProfile.includes(toolName)) {
          throw new Error(`Denied: ${HEAD_AGENT_ID} cannot execute tool ${toolName}`)
        }
        return
      }

      if (agentId === ABOYEUR_AGENT_ID) {
        if (!enabledAgents[ABOYEUR_AGENT_ID]) {
          throw new Error(`Denied: ${ABOYEUR_AGENT_ID} workflow disabled`)
        }
        const allowed = getAllowedToolsForAgent(ABOYEUR_AGENT_ID, policy?.ok ? policy : null)
        if (!allowed.has(toolName)) {
          throw new Error(`Denied: ${ABOYEUR_AGENT_ID} cannot execute tool ${toolName}`)
        }
        return
      }

      // Non-Escoffier agents cannot invoke Escoffier Head or Aboyeur tools
      if (HOME_HEAD_TOOLS.includes(toolName) || toolName === "pass_intake_report") {
        throw new Error(`Denied: agent ${agentId} cannot invoke ${toolName}`)
      }
      if (STATION_TOOLS.includes(toolName) && agentId !== STATION_AGENT_ID) {
        throw new Error(`Denied: only ${STATION_AGENT_ID} may invoke ${toolName}`)
      }
    })
    registrations.push(beforeReg)
  }

  // Enforce forced-ask permission hook for escoffier_consent and escoffier_register_project
  // so global allow-all or saved approvals can NEVER silently auto-allow a prompt.
  state.consentEvaluateHookInstalled = false
  state.consentEvaluations = new Set()
  state.registerEvaluateHookInstalled = false
  state.registerEvaluations = new Set()
  if (typeof ctx.permission?.hook === "function") {
    const permReg = await ctx.permission.hook("evaluate", (event) => {
      if (event?.action === CONSENT_ACTION) {
        // Never allow accidental auto-allow; always force interactive "ask"
        event.effect = "ask"
        if (typeof event.metadata?.summary === "string") {
          event.message = event.metadata.summary
        }
        const proposalId = event.resources?.[0]
        const digest = event.resources?.[1]
        if (event.sessionID && proposalId && digest) {
          state.consentEvaluations.add(`${event.sessionID}:${proposalId}:${digest}`)
        }
        return
      }
      if (event?.action === REGISTER_CONSENT_ACTION) {
        // Never allow accidental auto-allow or saved approvals for project registration
        event.effect = "ask"
        if (typeof event.metadata?.summary === "string") {
          event.message = event.metadata.summary
        }
        const digest = event.resources?.[0]
        const station = event.resources?.[1]
        const root = event.resources?.[2]
        if (event.sessionID && digest && station && root) {
          state.registerEvaluations.add(`${event.sessionID}:${digest}:${station}:${root}`)
        }
      }
    })
    registrations.push(permReg)
    state.consentEvaluateHookInstalled = true
    state.registerEvaluateHookInstalled = true
  }

  return { registrations, enabledAgents, verificationErrors }
}
