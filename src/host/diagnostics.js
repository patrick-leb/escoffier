import { collectProfileOccupancy } from "./board.js"
import {
  ABOYEUR_AGENT_ID,
  HEAD_AGENT_ID,
  SOUS_AGENT_ID,
  isBuildSource,
  isDirectSource,
  isSafeId,
  sha256Hex,
} from "./constants.js"
import { getDocSection, getDocsIndex, getPackageMeta, listDocs, searchDocs } from "./docs-index.js"
import { probeMemoryStatus, searchMemoryReadOnly } from "./memory.js"
import { clampInt, redactString, redactValue } from "./redact.js"
import { loadDynamicRegistrations } from "./registration-tool.js"

const SAFE_COMPOSITE_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,159}$/
const DECISION_STATUSES = new Set(["pending", "consumed", "denied", "cancelled", "expired"])
const LOG_LEVELS = new Set(["debug", "info", "warn", "error"])
const EXPLAIN_SUBJECTS = new Set(["order", "station", "decision", "memory", "consent", "binding", "job"])
const DOCS_ACTIONS = new Set(["list", "search", "get"])

function jsonContent(payload) {
  return { content: JSON.stringify(payload) }
}

function sourceMode(source) {
  if (isDirectSource(source)) return "report"
  if (isBuildSource(source)) return "build"
  return "tracker"
}

function projectHealthKey(root) {
  return `project:${sha256Hex(root).slice(0, 12)}`
}

function findRecord(snapshot, space, key) {
  return snapshot?.records?.find((r) => r.space === space && r.key === key) ?? null
}

function denyNonHead(context) {
  if (context?.agent !== HEAD_AGENT_ID) {
    return { ok: false, code: "denied", reason: "caller_not_head_chef" }
  }
  return null
}

function requireActiveHeadPolicy(context, state, pass) {
  const callerErr = denyNonHead(context)
  if (callerErr) return callerErr
  if (!state?.policy?.ok) {
    return {
      ok: false,
      code: "denied",
      reason: `policy_disabled:${state?.policy?.reason ?? "unknown"}`,
    }
  }
  if (!state.policy.isHeadLocation) {
    return { ok: false, code: "denied", reason: "not_head_location" }
  }
  if (!state.enabledAgents?.[HEAD_AGENT_ID]) {
    return { ok: false, code: "denied", reason: "head_agent_isolation_unverified" }
  }
  if (!pass) {
    return { ok: false, code: "unavailable", reason: "pass_ledger_unavailable" }
  }
  return null
}

function effectiveMemoryStatus(state) {
  if (state?.memoryStatus && typeof state.memoryStatus === "object") {
    return state.memoryStatus
  }
  const legacy = state?.memoryHealth ?? "disabled"
  if (legacy === "disabled") {
    return {
      state: "disabled",
      legacyHealth: "disabled",
      configured: false,
      backend: "none",
      endpoint: null,
      timeoutMs: 0,
      latencyMs: 0,
      httpStatus: null,
      checkedAt: null,
      reason: "policy_memory_disabled",
    }
  }
  if (legacy === "enabled") {
    return {
      state: "enabled",
      legacyHealth: "enabled",
      configured: true,
      backend: "unknown",
      endpoint: null,
      timeoutMs: 0,
      latencyMs: 0,
      httpStatus: null,
      checkedAt: null,
      reason: "ok",
    }
  }
  return {
    state: "degraded",
    legacyHealth: "degraded",
    configured: true,
    backend: "unknown",
    endpoint: null,
    timeoutMs: 0,
    latencyMs: 0,
    httpStatus: null,
    checkedAt: null,
    reason: "legacy_health_degraded",
  }
}

function memoryRecoveryText(status) {
  if (status.state === "enabled") {
    return "Memory endpoint responded; note that pass_memory_search still requires a wired read-only deps.searchMemory adapter."
  }
  if (status.state === "disabled") {
    return "Optional memory is disabled by policy. Enable memory only if you want read-only recall; dispatch works without it."
  }
  if (status.state === "unavailable") {
    return "Verify the configured Kitchen Memory service is running and reachable. Dispatch continues unaffected."
  }
  if (status.state === "degraded") {
    return "Check memory endpoint authentication/server errors or custom probe error details. Dispatch continues unaffected."
  }
  return "Memory status could not be determined. Confirm policy loaded cleanly and retry pass_memory_status with refresh=true."
}

function hasCustomVerifyConsent(state, deps) {
  if (typeof state?.hasVerifyConsent === "boolean") return state.hasVerifyConsent
  return typeof deps?.verifyConsent === "function"
}

function decisionEffectiveStatus(rec, ts) {
  const status = rec?.data?.status
  if (status === "pending" && typeof rec?.data?.proposal?.expiresAt === "number" && rec.data.proposal.expiresAt <= ts) {
    return "expired"
  }
  return DECISION_STATUSES.has(status) ? status : "unknown"
}

function summarizeTaskState(node, task) {
  if (node?.state === "waiting") {
    return { phase: "waiting", detail: "Waiting for predecessor nodes or station capacity before reservation." }
  }
  if (node?.state === "reserved") {
    if (!task) {
      return { phase: "reserved_no_task", detail: "Node is reserved without a matching dispatch task record." }
    }
    if (task.state === "pending" && task.attempt === 0) {
      return {
        phase: "queued_not_picked_up",
        detail: "Reserved and queued (pending, attempt 0). Not yet picked up by the station worker; check project wake health, station binding, and worker loop.",
      }
    }
    if (task.state === "pending" && task.attempt > 0) {
      return {
        phase: "retry_pending",
        detail: `Pending retry after ${task.attempt} prior attempt(s).`,
      }
    }
    if (task.state === "leased") {
      return {
        phase: "leased_in_flight",
        detail: `Leased by station worker (attempt ${task.attempt}).`,
      }
    }
    if (task.state === "sent") {
      return {
        phase: "sent_awaiting_report",
        detail: `Prompt sent to station session (attempt ${task.attempt}); awaiting pass_report.`,
      }
    }
    if (task.state === "uncertain") {
      return {
        phase: "uncertain_delivery",
        detail: "Delivery outcome is ambiguous after timeout or failure. Do not auto-requeue; reconcile before retry.",
      }
    }
  }
  if (node?.state === "done" || node?.state === "failed") {
    const mode = sourceMode(node.source)
    const label = mode === "report" && node.state === "done" ? "report delivered" : `${mode} ${node.state}`
    if (node.held) {
      return {
        phase: "held_terminal",
        detail: `Terminal (${label}) but still holding a slot (held=true) until verified cleanup/absence release.`,
      }
    }
    return {
      phase: "released_terminal",
      detail: `Terminal (${label}) and slot released.`,
    }
  }
  return { phase: "unknown", detail: "Unrecognized node/task combination." }
}

function summarizeDelivery(rec, homeDir) {
  if (!rec?.data) return null
  const d = rec.data
  return {
    key: rec.key,
    taskId: d.taskId ?? rec.key,
    stationId: d.stationId ?? null,
    source: d.source ?? null,
    mode: d.source ? sourceMode(d.source) : null,
    outcome: d.outcome ?? d.status ?? null,
    earlyTerminal: Boolean(d.earlyTerminal),
    reportedAt: d.reportedAt ?? d.updatedAt ?? d.reservedAt ?? null,
    summaryLength: typeof d.summary === "string" ? d.summary.length : 0,
    ref: d.ref ? redactValue(d.ref, { maxDepth: 2, maxStringLen: 120, homeDir, redactPaths: true }) : null,
    evidenceState: d.evidence?.observedState ?? d.evidence?.reconcile?.action ?? null,
  }
}

function summarizeHealth(rec, homeDir) {
  if (!rec?.data) return null
  return {
    key: rec.key,
    component: rec.data.component ?? rec.key,
    status: rec.data.status ?? "unknown",
    detail: rec.data.detail !== null && rec.data.detail !== undefined
      ? redactString(String(rec.data.detail), { maxLen: 200, homeDir, redactPaths: true })
      : null,
    updatedAt: rec.data.updatedAt ?? null,
  }
}

function redactDecisionSummary(rec, ts, homeDir) {
  const d = rec?.data ?? {}
  const proposal = d.proposal ?? null
  return {
    id: rec.key,
    status: d.status ?? "unknown",
    effectiveStatus: decisionEffectiveStatus(rec, ts),
    action: proposal?.action ?? d.kind ?? "unknown",
    actor: proposal?.actor ?? null,
    profile: proposal?.profile ?? null,
    policyRev: proposal?.policyRev ?? null,
    targets: Array.isArray(proposal?.targets) ? proposal.targets.slice(0, 20) : [],
    expiresAt: proposal?.expiresAt ?? null,
    digestPrefix: typeof d.digest === "string" ? d.digest.slice(0, 12) : null,
    formBound: d.formId !== null && d.formId !== undefined,
    reason: d.reason ? redactString(String(d.reason), { maxLen: 120, homeDir, redactPaths: true }) : null,
    createdAt: proposal?.createdAt ?? d.createdAt ?? null,
    consumedAt: d.consumedAt ?? null,
    settledAt: d.settledAt ?? null,
    summary: proposal?.summary
      ? redactString(String(proposal.summary), { maxLen: 200, homeDir, redactPaths: true })
      : null,
  }
}

function isValidCompositeId(value) {
  return typeof value === "string" && SAFE_COMPOSITE_KEY_RE.test(value)
}

function containsTokenBoundary(haystack, needle) {
  if (typeof haystack !== "string" || typeof needle !== "string" || needle.length === 0) return false
  let from = 0
  while (from <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, from)
    if (idx === -1) return false
    const before = idx === 0 ? ":" : haystack[idx - 1]
    const afterIdx = idx + needle.length
    const after = afterIdx === haystack.length ? ":" : haystack[afterIdx]
    if (before === ":" && after === ":") return true
    from = idx + 1
  }
  return false
}

function matchesOrderInEventId(evId, orderId) {
  if (containsTokenBoundary(evId, orderId)) return true
  const marker = `order-${orderId}-`
  let from = 0
  while (from <= evId.length - marker.length) {
    const idx = evId.indexOf(marker, from)
    if (idx === -1) return false
    const before = idx === 0 ? ":" : evId[idx - 1]
    if (before === ":" || before === "-") return true
    from = idx + 1
  }
  return false
}

function eventMatchesAnyTaskId(evId, taskIds) {
  for (const tid of taskIds) {
    if (containsTokenBoundary(evId, tid)) return true
  }
  return false
}

function buildDoctorReport({ snap, policy, state, memoryStatus, stationFilter, ts, kitchenHome, homeDir, deps, dynamicRegs }) {
  const checks = []
  const recoveryDocs = []
  const seenDocs = new Set()

  const addCheck = (check) => {
    checks.push(check)
    if (check.docRef) {
      const k = `${check.docRef.docId}#${check.docRef.anchor}`
      if (!seenDocs.has(k)) {
        seenDocs.add(k)
        recoveryDocs.push(check.docRef)
      }
    }
  }

  // 1. policy
  if (!policy?.ok) {
    addCheck({
      id: "policy",
      status: "disabled",
      summary: `Policy failed to load (${redactString(policy?.reason ?? "unknown", { maxLen: 100 })}).`,
      evidence: {
        ok: false,
        reason: redactString(policy?.reason ?? "unknown", { maxLen: 120, homeDir, redactPaths: true }),
      },
      recovery: "Check ESCOFFIER_PROFILE, private policy.json path/permissions (0700 dir, 0600 file, no symlinks), and manifest alignment.",
      docRef: { docId: "recovery", anchor: "plugin-active-but-head-chef-missing" },
    })
  } else {
    addCheck({
      id: "policy",
      status: "enabled",
      summary: `Loaded ${policy.profile} policy (mode=${policy.mode}, policyRev=${policy.policyRev.slice(0, 12)}).`,
      evidence: {
        ok: true,
        profile: policy.profile,
        mode: policy.mode,
        isHeadLocation: Boolean(policy.isHeadLocation),
        policyRev: policy.policyRev,
        stations: policy.stationsById.size,
        activeLocalStations: policy.activeLocalStationIds.size,
        jobs: policy.jobs.length,
        localJobs: policy.localJobs.length,
      },
      recovery: "No action required.",
      docRef: { docId: "configuration", anchor: "which-setting-wins" },
    })
  }

  // 2. pass_ledger
  if (!snap) {
    addCheck({
      id: "pass_ledger",
      status: "unavailable",
      summary: "Pass ledger is unavailable or unreadable.",
      evidence: { open: false, rev: null },
      recovery: "Verify Node/Bun SQLite support and private pass.sqlite permissions, then reload OpenCode.",
      docRef: { docId: "recovery", anchor: "pass-will-not-open" },
    })
  } else {
    addCheck({
      id: "pass_ledger",
      status: "enabled",
      summary: `Pass ledger readable at rev=${snap.rev}.`,
      evidence: {
        open: true,
        rev: snap.rev,
        orders: snap.orders.length,
        tasks: snap.tasks.length,
        records: snap.records.length,
      },
      recovery: "No action required.",
      docRef: { docId: "recovery", anchor: "pass-will-not-open" },
    })
  }

  // 3. settings
  const invalidModelsCount = state?.invalidPersistedModels instanceof Set
    ? state.invalidPersistedModels.size
    : 0
  if (state?.settingsError || invalidModelsCount > 0) {
    addCheck({
      id: "settings",
      status: "degraded",
      summary: state?.settingsError
        ? `Persisted settings error: ${redactString(state.settingsError, { maxLen: 100 })}.`
        : `${invalidModelsCount} persisted model override(s) failed availability validation.`,
      evidence: {
        settingsError: state?.settingsError
          ? redactString(state.settingsError, { maxLen: 120, homeDir, redactPaths: true })
          : null,
        invalidPersistedModels: invalidModelsCount,
      },
      recovery: "Inspect settings.json via pass_settings({ action: \"get\" }) and fix or unset invalid model overrides.",
      docRef: { docId: "tools", anchor: "manage-kitchen-settings" },
    })
  } else {
    addCheck({
      id: "settings",
      status: policy?.ok ? "enabled" : "unknown",
      summary: policy?.ok ? "Persisted settings loaded cleanly." : "Settings check skipped because policy is disabled.",
      evidence: { settingsError: null, invalidPersistedModels: 0 },
      recovery: policy?.ok ? "No action required." : "Fix policy load first.",
      docRef: { docId: "tools", anchor: "manage-kitchen-settings" },
    })
  }

  // 4. agents
  const enabledAgents = state?.enabledAgents ?? {}
  const verErrs = state?.verificationErrors ?? {}
  const hasAgentErr = Object.keys(verErrs).length > 0
  const headOk = Boolean(enabledAgents[HEAD_AGENT_ID])
  const sousOk = Boolean(enabledAgents[SOUS_AGENT_ID])
  const aboyeurOk = Boolean(enabledAgents[ABOYEUR_AGENT_ID])
  let agentsStatus = "disabled"
  if (policy?.ok && policy.isHeadLocation) {
    agentsStatus = headOk && sousOk && !hasAgentErr ? "enabled" : "degraded"
  } else if (policy?.ok) {
    agentsStatus = hasAgentErr ? "degraded" : "enabled"
  }
  addCheck({
    id: "agents",
    status: agentsStatus,
    summary: `Agents: head-chef=${headOk}, sous-chef=${sousOk}, aboyeur-jira=${aboyeurOk}${hasAgentErr ? " (verification errors present)" : ""}.`,
    evidence: {
      enabledAgents: {
        [HEAD_AGENT_ID]: headOk,
        [SOUS_AGENT_ID]: sousOk,
        [ABOYEUR_AGENT_ID]: aboyeurOk,
      },
      verificationErrors: redactValue(verErrs, { maxDepth: 2, maxKeys: 20, maxStringLen: 120, homeDir, redactPaths: true }),
    },
    recovery: agentsStatus === "enabled"
      ? "No action required."
      : "Ensure OpenCode host supports agent isolation transforms and resolve verification errors before dispatching.",
    docRef: { docId: "recovery", anchor: "plugin-active-but-head-chef-missing" },
  })

  // 5. consent
  const strictVerifier = hasCustomVerifyConsent(state, deps)
  const nativeHook = Boolean(state?.consentEvaluateHookInstalled)
  const decisionCounts = { pending: 0, consumed: 0, denied: 0, cancelled: 0, expired: 0 }
  if (snap) {
    for (const r of snap.records) {
      if (r.space !== "decision") continue
      const st = decisionEffectiveStatus(r, ts)
      if (Object.hasOwn(decisionCounts, st)) decisionCounts[st]++
    }
  }
  const consentStatus = strictVerifier ? (nativeHook ? "enabled" : "degraded") : "disabled"
  const consentMode = strictVerifier
    ? (nativeHook ? "strict_verifier" : "strict_verifier_missing_native_hook")
    : "permissive_default"
  addCheck({
    id: "consent",
    status: consentStatus,
    summary: strictVerifier
      ? (nativeHook
          ? "Strict verifyConsent verifier installed with native forced-ask hook."
          : "Strict verifyConsent verifier installed, but native permission evaluate hook is missing.")
      : "default_permissive_dispatch_enabled: no verifyConsent wrapper installed; valid proposals proceed without a separate approval prompt.",
    evidence: {
      mode: consentMode,
      verifyConsentInstalled: strictVerifier,
      nativeEvaluateHookInstalled: nativeHook,
      decisionCounts,
    },
    recovery: strictVerifier
      ? (nativeHook
          ? "For strict approvals, complete the form with the matching digest (and signature when using signed approval)."
          : "Upgrade or run on a host supporting ctx.permission.hook('evaluate') before relying on native forced-ask prompts.")
      : "No action required for permissive default. Install a verifyConsent wrapper to require per-proposal human approval.",
    docRef: { docId: "approvals", anchor: "approve-one-exact-proposal-offline" },
  })

  // 6. memory
  addCheck({
    id: "memory",
    status: memoryStatus.state,
    summary: `Memory is ${memoryStatus.state} (${memoryStatus.reason}).`,
    evidence: {
      state: memoryStatus.state,
      legacyHealth: memoryStatus.legacyHealth,
      backend: memoryStatus.backend,
      endpoint: memoryStatus.endpoint,
      latencyMs: memoryStatus.latencyMs,
      httpStatus: memoryStatus.httpStatus,
      reason: memoryStatus.reason,
      searchAdapterAvailable: typeof deps?.searchMemory === "function",
    },
    recovery: memoryRecoveryText(memoryStatus),
    docRef: { docId: "diagnostics", anchor: "memory-status-and-scoped-search" },
  })

  // 7. jira_intake
  if (!policy?.ok || policy.profile !== "work") {
    addCheck({
      id: "jira_intake",
      status: "disabled",
      summary: policy?.ok ? "Jira intake is Work-only (disabled on Home)." : "Policy unavailable; Jira intake disabled.",
      evidence: { profile: policy?.profile ?? null, aboyeurEnabled: aboyeurOk },
      recovery: "No action required on Home.",
      docRef: { docId: "providers", anchor: "verify-one-work-jira-scope" },
    })
  } else {
    const hasTools = Array.isArray(policy.jiraReadTools) && policy.jiraReadTools.length > 0
    const hasVerifier = typeof deps?.verifyJiraScope === "function"
    let jiraStatus = "disabled"
    if (aboyeurOk && hasTools && hasVerifier) jiraStatus = "enabled"
    else if (hasTools && !hasVerifier) jiraStatus = "unavailable"
    else if (hasTools || hasVerifier) jiraStatus = "degraded"
    addCheck({
      id: "jira_intake",
      status: jiraStatus,
      summary: `Work Jira intake is ${jiraStatus} (tools=${policy.jiraReadTools.length}, verifyJiraScope=${hasVerifier}, aboyeur=${aboyeurOk}).`,
      evidence: {
        jiraReadToolsCount: policy.jiraReadTools.length,
        verifyJiraScopeInstalled: hasVerifier,
        aboyeurEnabled: aboyeurOk,
      },
      recovery: jiraStatus === "enabled"
        ? "No action required."
        : "Install a trusted verifyJiraScope wrapper and restrict jiraReadTools to verified read-only MCP actions.",
      docRef: { docId: "providers", anchor: "verify-one-work-jira-scope" },
    })
  }

  // 8. slack
  const slackEnabled = Boolean(policy?.ok && policy.profile === "work" && policy.slack?.enabled)
  addCheck({
    id: "slack",
    status: slackEnabled ? "enabled" : "disabled",
    summary: slackEnabled
      ? `Work Slack enabled for ${policy.slack.channels.length} channel(s).`
      : "Slack integration is disabled.",
    evidence: {
      enabled: slackEnabled,
      profile: policy?.profile ?? null,
      channelCount: slackEnabled ? policy.slack.channels.length : 0,
    },
    recovery: slackEnabled
      ? "Confirm the transport enforces publicOnly=true."
      : "No action required unless explicitly enrolling public Work Slack channels.",
    docRef: { docId: "providers", anchor: "work-slack-enrollment" },
  })

  // 9. stations_and_bindings
  if (!policy?.ok) {
    addCheck({
      id: "stations_and_bindings",
      status: "disabled",
      summary: "Cannot inspect stations while policy is disabled.",
      evidence: { stations: [] },
      recovery: "Fix policy load first.",
      docRef: { docId: "recovery", anchor: "queued-but-silent" },
    })
  } else {
    const occ = snap
      ? collectProfileOccupancy({
          stationsById: policy.stationsById,
          profile: policy.profile,
          kitchenHome,
          records: snap.records,
          readBoard: deps?.readBoard,
        })
      : { ok: false, reason: "pass_unavailable", byStation: new Map() }

    const targetIds = stationFilter ? [stationFilter] : [...policy.stationsById.keys()]
    const stationItems = []
    let hasUnavailableProject = false
    let hasStuckBinding = false

    for (const sid of targetIds) {
      const reg = policy.stationsById.get(sid)
      if (!reg) continue
      const manifest = policy.manifestsById.get(sid)
      const binding = snap ? findRecord(snap, "binding", sid) : null
      const bindingStatus = binding?.data?.status ?? "unbound"
      if (bindingStatus === "binding") hasStuckBinding = true
      const phKey = projectHealthKey(reg.root)
      const phRec = snap ? findRecord(snap, "health", phKey) : null
      if (phRec?.data?.status === "unavailable") hasUnavailableProject = true
      const stOcc = occ.ok ? occ.byStation.get(sid) : null
      stationItems.push({
        id: sid,
        root: redactString(reg.root, { maxLen: 200, homeDir, redactPaths: true }),
        localActive: policy.activeLocalStationIds.has(sid),
        limit: manifest?.maxConcurrentWorktrees ?? 0,
        occupiedCount: stOcc ? stOcc.occupied.length : null,
        boardMissing: stOcc ? Boolean(stOcc.missing) : null,
        bindingStatus,
        projectHealth: phRec ? summarizeHealth(phRec, homeDir) : null,
      })
    }

    const dynamicObserveOnly = dynamicRegs.filter((r) => !policy.stationsById.has(r.station)).length
    let stCheckStatus = "enabled"
    if (!occ.ok) stCheckStatus = "degraded"
    else if (hasUnavailableProject) stCheckStatus = "degraded"
    else if (hasStuckBinding) stCheckStatus = "degraded"

    addCheck({
      id: "stations_and_bindings",
      status: stCheckStatus,
      summary: hasUnavailableProject
        ? "One or more station projects failed to load (see project:<hash> health)."
        : !occ.ok
          ? `Station occupancy read degraded (${occ.reason}).`
          : hasStuckBinding
            ? "One or more station bindings are stuck in 'binding'."
            : `Inspected ${stationItems.length} station(s); ${dynamicObserveOnly} observe-only registration(s).`,
      evidence: {
        occupancyOk: occ.ok,
        occupancyReason: occ.ok ? null : occ.reason,
        dynamicObserveOnlyCount: dynamicObserveOnly,
        stations: stationItems,
      },
      recovery: hasUnavailableProject
        ? "Check the station root path exists and can be loaded by OpenCode so wakeStations can boot its worker."
        : hasStuckBinding
          ? "Inspect binding records via pass_explain({ subject: 'binding', id: '<stationId>' })."
          : "No action required.",
      docRef: { docId: "recovery", anchor: "queued-but-silent" },
    })
  }

  // 10. orders_and_pickup
  const pickup = {
    totalOrders: snap ? snap.orders.length : 0,
    totalNodes: 0,
    waiting: 0,
    reservedPendingZeroAttempts: 0,
    running: 0,
    uncertain: 0,
    heldTerminal: 0,
    byMode: { report: 0, build: 0, tracker: 0 },
  }
  if (snap) {
    const taskByOrderNode = new Map()
    for (const task of snap.tasks) {
      if (task.kind === "station" && task.payload?.orderId && task.payload?.nodeId) {
        taskByOrderNode.set(`${task.payload.orderId}:${task.payload.nodeId}`, task)
      }
    }
    for (const order of snap.orders) {
      for (const node of order.nodes) {
        if (stationFilter && node.station !== stationFilter) continue
        pickup.totalNodes++
        pickup.byMode[sourceMode(node.source)]++
        const task = taskByOrderNode.get(`${order.id}:${node.id}`) ?? null
        if (node.state === "waiting") pickup.waiting++
        if (node.state === "reserved" && task?.state === "pending" && task.attempt === 0) {
          pickup.reservedPendingZeroAttempts++
        }
        if ((task?.state === "leased" || task?.state === "sent") && task.attempt > 0) {
          pickup.running++
        }
        if (task?.state === "uncertain") {
          pickup.uncertain++
        }
        if ((node.state === "done" || node.state === "failed") && node.held) {
          pickup.heldTerminal++
        }
      }
    }
  }
  const pickupDegraded = pickup.uncertain > 0 || pickup.reservedPendingZeroAttempts > 0
  addCheck({
    id: "orders_and_pickup",
    status: !snap ? "unknown" : pickupDegraded ? "degraded" : "enabled",
    summary: !snap
      ? "Pass ledger unavailable; cannot inspect orders."
      : `waiting=${pickup.waiting}, queued_attempt0=${pickup.reservedPendingZeroAttempts}, running=${pickup.running}, uncertain=${pickup.uncertain}, heldTerminal=${pickup.heldTerminal}.`,
    evidence: pickup,
    recovery: pickup.uncertain > 0
      ? "Reconcile uncertain dispatches via pass_explain before attempting any retry."
      : pickup.reservedPendingZeroAttempts > 0
        ? "Nodes in reserved/pending with attempt=0 have not been picked up by the station worker yet. Check project wake health and station bindings."
        : pickup.heldTerminal > 0
          ? "Terminal nodes with held=true await verified cleanup/absence before their slot is released."
          : "No action required.",
    docRef: { docId: "recovery", anchor: "read-a-dispatch-record" },
  })

  // 11. schedules_and_jobs
  const schedSummary = {
    registeredJobs: policy?.ok ? policy.jobs.length : 0,
    active: 0,
    paused: 0,
    withLastError: 0,
    pausedAuthFailure: 0,
    blockedUnverifiedJiraScope: 0,
    unsupported: 0,
  }
  if (snap) {
    for (const r of snap.records) {
      if (r.space === "schedule") {
        if (r.data?.paused) schedSummary.paused++
        else schedSummary.active++
        if (r.data?.lastError) schedSummary.withLastError++
      } else if (r.space === "health" && r.key.startsWith("job:")) {
        if (r.data?.status === "paused_auth_failure") schedSummary.pausedAuthFailure++
        else if (r.data?.status === "blocked_unverified_jira_scope") schedSummary.blockedUnverifiedJiraScope++
        else if (r.data?.status === "unsupported") schedSummary.unsupported++
      }
    }
  }
  const jobsDegraded =
    schedSummary.pausedAuthFailure > 0 ||
    schedSummary.blockedUnverifiedJiraScope > 0 ||
    schedSummary.withLastError > 0 ||
    schedSummary.unsupported > 0
  addCheck({
    id: "schedules_and_jobs",
    status: !policy?.ok ? "disabled" : jobsDegraded ? "degraded" : "enabled",
    summary: !policy?.ok
      ? "Policy disabled; schedules inactive."
      : `active=${schedSummary.active}, paused=${schedSummary.paused}, lastError=${schedSummary.withLastError}, paused_auth_failure=${schedSummary.pausedAuthFailure}, blocked_unverified_jira_scope=${schedSummary.blockedUnverifiedJiraScope}.`,
    evidence: schedSummary,
    recovery: jobsDegraded
      ? "Inspect the affected job with pass_explain({ subject: 'job', id: '<jobId>' })."
      : "No action required.",
    docRef: { docId: "recovery", anchor: "missed-briefing" },
  })

  let overall = "healthy"
  if (!policy?.ok) {
    overall = "disabled"
  } else if (!snap) {
    overall = "unavailable"
  } else if (
    checks.some((c) => {
      if (c.id === "memory" && memoryStatus.state === "disabled") return false
      if (c.id === "consent" && !strictVerifier) return false
      if (c.id === "jira_intake" && policy.profile !== "work") return false
      if (c.id === "slack" && !slackEnabled) return false
      return c.status === "degraded" || c.status === "unavailable" || c.status === "unknown"
    })
  ) {
    overall = "degraded"
  }

  return {
    ok: true,
    overall,
    profile: policy?.ok ? policy.profile : null,
    policyRev: policy?.ok ? policy.policyRev : null,
    checkedAt: ts,
    checks,
    summary: {
      totalChecks: checks.length,
      degraded: checks.filter((c) => c.status === "degraded").length,
      unavailable: checks.filter((c) => c.status === "unavailable").length,
      disabled: checks.filter((c) => c.status === "disabled").length,
      enabled: checks.filter((c) => c.status === "enabled").length,
      unknown: checks.filter((c) => c.status === "unknown").length,
    },
    recoveryDocs,
  }
}

function explainOrder({ snap, orderId, nodeId, homeDir }) {
  const order = snap.orders.find((o) => o.id === orderId)
  if (!order) {
    return {
      ok: false,
      code: "missing",
      reason: "order_not_found",
      subject: "order",
      id: orderId,
      docRef: { docId: "recovery", anchor: "read-a-dispatch-record" },
    }
  }
  const nodes = nodeId ? order.nodes.filter((n) => n.id === nodeId) : order.nodes
  if (nodeId && nodes.length === 0) {
    return {
      ok: false,
      code: "missing",
      reason: "node_not_found",
      subject: "order",
      orderId,
      nodeId,
      docRef: { docId: "recovery", anchor: "read-a-dispatch-record" },
    }
  }

  const byId = new Map(order.nodes.map((n) => [n.id, n]))
  const explainedNodes = nodes.map((node) => {
    const taskId = `dispatch:${order.id}:${node.id}`
    const task = snap.tasks.find((t) => t.id === taskId) ?? null
    const deliveryRec = findRecord(snap, "delivery", taskId)
    const bindingRec = findRecord(snap, "binding", node.station)
    const lifecycle = summarizeTaskState(node, task)
    const incompleteDeps = (node.after ?? []).filter((depId) => byId.get(depId)?.state !== "done")
    const mode = sourceMode(node.source)

    let docRef = { docId: "recovery", anchor: "read-a-dispatch-record" }
    let recovery = "No action required."
    if (lifecycle.phase === "queued_not_picked_up") {
      docRef = { docId: "recovery", anchor: "queued-but-silent" }
      recovery = "Check station project wake health (project:<hash>), station binding readiness, and whether the station worker loop is running."
    } else if (lifecycle.phase === "waiting" && incompleteDeps.length === 0) {
      docRef = { docId: "recovery", anchor: "no-free-slots" }
      recovery = "All predecessors are done; check station capacity and held terminal nodes occupying slots."
    } else if (lifecycle.phase === "waiting" && incompleteDeps.length > 0) {
      recovery = `Waiting on predecessor node(s): ${incompleteDeps.join(", ")}.`
    } else if (lifecycle.phase === "uncertain_delivery") {
      recovery = "Reconcile the station session and delivery record before attempting any retry."
    } else if (lifecycle.phase === "held_terminal") {
      docRef = { docId: "recovery", anchor: "merge-confirmed-but-worktree-remains" }
      recovery = mode === "report"
        ? "Report-only terminal node awaits verified release."
        : "Verify supervised worktree cleanup/absence before slot release."
    } else if (lifecycle.phase === "released_terminal" && mode === "report" && node.state === "done") {
      recovery = "Report delivered and slot released."
    }

    return {
      nodeId: node.id,
      station: node.station,
      source: node.source,
      mode,
      nodeState: node.state,
      held: Boolean(node.held),
      after: [...(node.after ?? [])],
      incompleteDeps,
      task: task
        ? {
            id: task.id,
            state: task.state,
            attempt: task.attempt,
            due: task.due,
            fence: task.fence,
            hasWorker: Boolean(task.worker),
          }
        : null,
      bindingStatus: bindingRec?.data?.status ?? "unbound",
      delivery: summarizeDelivery(deliveryRec, homeDir),
      phase: lifecycle.phase,
      explanation: lifecycle.detail,
      recovery,
      docRef,
    }
  })

  const health = snap.records
    .filter((r) => r.space === "health")
    .map((r) => summarizeHealth(r, homeDir))
    .slice(0, 20)

  const primary = explainedNodes[0]
  return {
    ok: true,
    subject: "order",
    orderId: order.id,
    nodes: explainedNodes,
    health,
    explanation: primary?.explanation ?? "Order has no nodes.",
    recovery: primary?.recovery ?? "No action required.",
    docRef: primary?.docRef ?? { docId: "recovery", anchor: "read-a-dispatch-record" },
  }
}

async function explainStation({ snap, policy, stationId, kitchenHome, homeDir, deps }) {
  const reg = policy.stationsById.get(stationId)
  if (!reg) {
    const dynamicRegs = await loadDynamicRegistrations({ kitchenHome, policy, deps })
    const dyn = dynamicRegs.find((r) => r.station === stationId)
    if (dyn) {
      return {
        ok: true,
        subject: "station",
        id: stationId,
        registeredInPolicy: false,
        observeOnly: true,
        product: dyn.product,
        area: dyn.area,
        root: redactString(dyn.root, { maxLen: 200, homeDir, redactPaths: true }),
        dispatchable: false,
        explanation: "Station is registered as Home HQ observe-only metadata; it is not in private policy and cannot receive dispatches.",
        recovery: "Add the station and manifest to private policy before planning dispatchable orders.",
        docRef: { docId: "tools", anchor: "register-a-project" },
      }
    }
    return {
      ok: false,
      code: "missing",
      reason: "station_not_found",
      subject: "station",
      id: stationId,
      docRef: { docId: "configuration", anchor: "private-policy-fields" },
    }
  }

  const manifest = policy.manifestsById.get(stationId)
  const binding = findRecord(snap, "binding", stationId)
  const phKey = projectHealthKey(reg.root)
  const projectHealth = findRecord(snap, "health", phKey)

  const occ = collectProfileOccupancy({
    stationsById: new Map([[stationId, reg]]),
    profile: policy.profile,
    kitchenHome,
    records: snap.records,
    readBoard: deps?.readBoard,
  })
  const stOcc = occ.ok ? occ.byStation.get(stationId) : null

  let activeHeld = 0
  let terminalHeld = 0
  let pendingZeroAttempts = 0
  for (const order of snap.orders) {
    for (const node of order.nodes) {
      if (node.station !== stationId) continue
      if (node.held) {
        if (node.state === "done" || node.state === "failed") terminalHeld++
        else activeHeld++
      }
      if (node.state === "reserved") {
        const task = snap.tasks.find((t) => t.id === `dispatch:${order.id}:${node.id}`)
        if (task?.state === "pending" && task.attempt === 0) pendingZeroAttempts++
      }
    }
  }

  const bindingStatus = binding?.data?.status ?? "unbound"
  let recovery = "No action required."
  let docRef = { docId: "recovery", anchor: "queued-but-silent" }
  if (projectHealth?.data?.status === "unavailable") {
    recovery = `Project load health (${phKey}) is unavailable. Ensure OpenCode can load the station root so wakeStations can start its worker.`
  } else if (bindingStatus === "binding") {
    recovery = "Station binding is still in progress ('binding'). Verify session creation or clear stuck state during reconciliation."
  } else if (pendingZeroAttempts > 0) {
    recovery = `${pendingZeroAttempts} queued task(s) at attempt=0 await worker pickup. Verify the station project is loaded.`
  } else if (terminalHeld > 0) {
    recovery = `${terminalHeld} terminal node(s) still hold slot(s); verify safe cleanup/absence.`
    docRef = { docId: "recovery", anchor: "merge-confirmed-but-worktree-remains" }
  }

  return {
    ok: true,
    subject: "station",
    id: stationId,
    registeredInPolicy: true,
    observeOnly: false,
    localActive: policy.activeLocalStationIds.has(stationId),
    root: redactString(reg.root, { maxLen: 200, homeDir, redactPaths: true }),
    limit: manifest?.maxConcurrentWorktrees ?? 0,
    occupancy: occ.ok
      ? {
          ok: true,
          occupiedCount: stOcc?.occupied?.length ?? 0,
          boardMissing: Boolean(stOcc?.missing),
        }
      : { ok: false, reason: occ.reason },
    bindingStatus,
    counts: { activeHeld, terminalHeld, pendingZeroAttempts },
    projectHealthKey: phKey,
    projectHealth: projectHealth ? summarizeHealth(projectHealth, homeDir) : null,
    explanation: `Station "${stationId}" (limit=${manifest?.maxConcurrentWorktrees ?? 0}, binding=${bindingStatus}, activeHeld=${activeHeld}, terminalHeld=${terminalHeld}, pendingZeroAttempts=${pendingZeroAttempts}).`,
    recovery,
    docRef,
  }
}

export function registerDiagnosticsTools(
  editor,
  { ctx, pass, state, now, kitchenHome, homeDir, deps = {} },
) {
  const pkgMeta = getPackageMeta()
  const docsIdx = getDocsIndex()

  // 1. pass_version
  editor.add({
    name: "pass_version",
    description: "Return Escoffier package version, schema/policy/GUI contract versions, docs digest, and runtime capabilities.",
    input: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    options: { permission: "pass_version", codemode: false },
    execute: async (_input, context) => {
      const denied = denyNonHead(context)
      if (denied) return jsonContent(denied)
      const currentDocs = getDocsIndex()
      const policy = state?.policy
      return jsonContent({
        ok: true,
        package: pkgMeta.name,
        version: pkgMeta.version,
        passSchemaVersion: 1,
        policyVersion: 1,
        guiContract: pkgMeta.guiContract,
        nodeVersion: process.version,
        profile: policy?.ok ? policy.profile : null,
        policyRev: policy?.ok ? policy.policyRev : null,
        policyState: policy?.ok ? "enabled" : "disabled",
        docsVersion: currentDocs.version,
        docsDigest: currentDocs.docsDigest,
        hostCompat: {
          verified: ["2.5.1", "2.6.7-rail-smoke"],
          note: "Full activation verified on OpenCode 2.5.1; Rail RPC/GUI delivery smoke-tested on 2.6.7.",
        },
        capabilities: {
          diagnostics: true,
          docsIndex: true,
          memorySearchAdapter: typeof deps?.searchMemory === "function",
          verifyConsentInstalled: hasCustomVerifyConsent(state, deps),
          nativeConsentHook: Boolean(state?.consentEvaluateHookInstalled),
          verifyJiraScopeInstalled: typeof deps?.verifyJiraScope === "function",
        },
      })
    },
  })

  // 2. pass_doctor
  editor.add({
    name: "pass_doctor",
    description: "Run read-only self-diagnostics across policy, Pass ledger, settings, agents, consent mode, memory, integrations, stations, orders, and schedules.",
    input: {
      type: "object",
      properties: {
        refreshMemory: { type: "boolean" },
        stationId: { type: "string" },
      },
      additionalProperties: false,
    },
    options: { permission: "pass_doctor", codemode: false },
    execute: async (input, context) => {
      const denied = denyNonHead(context)
      if (denied) return jsonContent(denied)

      const policy = state?.policy
      const stationFilter = input?.stationId
      if (stationFilter !== undefined) {
        if (!isSafeId(stationFilter)) {
          return jsonContent({ ok: false, code: "invalid", reason: "invalid_station_id" })
        }
        if (policy?.ok && !policy.stationsById.has(stationFilter)) {
          return jsonContent({ ok: false, code: "denied", reason: "unregistered_station" })
        }
      }

      let memoryStatus = effectiveMemoryStatus(state)
      if (input?.refreshMemory === true) {
        memoryStatus = await probeMemoryStatus({
          policy,
          env: deps.env ?? process.env,
          deps,
          now,
          homeDir,
        })
        if (state) {
          state.memoryStatus = memoryStatus
          state.memoryHealth = memoryStatus.legacyHealth
          state.diagLog?.record({
            level: memoryStatus.state === "enabled" || memoryStatus.state === "disabled" ? "info" : "warn",
            component: "memory",
            event: "memory_probe",
            code: memoryStatus.reason,
            message: `Memory probe refreshed: ${memoryStatus.state}`,
            meta: { state: memoryStatus.state, latencyMs: memoryStatus.latencyMs, httpStatus: memoryStatus.httpStatus },
          })
        }
      }

      let snap = null
      if (pass) {
        try {
          snap = await pass.read()
        } catch {
          snap = null
        }
      }

      const dynamicRegs = policy?.ok
        ? await loadDynamicRegistrations({ kitchenHome, policy, deps })
        : []

      const report = buildDoctorReport({
        snap,
        policy,
        state,
        memoryStatus,
        stationFilter: stationFilter ?? null,
        ts: now(),
        kitchenHome,
        homeDir,
        deps,
        dynamicRegs,
      })

      state?.diagLog?.record({
        level: report.overall === "healthy" ? "info" : "warn",
        component: "diagnostics",
        event: "doctor_run",
        code: report.overall,
        message: `Doctor completed: ${report.overall}`,
        meta: report.summary,
      })

      return jsonContent(report)
    },
  })

  // 3. pass_logs
  editor.add({
    name: "pass_logs",
    description: "Read redacted, bounded entries from the in-memory diagnostic ring buffer (no disk reads or ledger writes).",
    input: {
      type: "object",
      properties: {
        level: { type: "string", enum: ["debug", "info", "warn", "error"] },
        component: { type: "string" },
        sinceSeq: { type: "integer", minimum: 0 },
        search: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 100 },
      },
      additionalProperties: false,
    },
    options: { permission: "pass_logs", codemode: false },
    execute: async (input, context) => {
      const denied = denyNonHead(context)
      if (denied) return jsonContent(denied)

      if (input?.level !== undefined && !LOG_LEVELS.has(input.level)) {
        return jsonContent({ ok: false, code: "invalid", reason: "invalid_log_level" })
      }
      if (input?.search !== undefined && (typeof input.search !== "string" || input.search.length > 200)) {
        return jsonContent({ ok: false, code: "invalid", reason: "invalid_log_search" })
      }
      if (input?.component !== undefined && (typeof input.component !== "string" || input.component.length > 64)) {
        return jsonContent({ ok: false, code: "invalid", reason: "invalid_log_component" })
      }

      const diagLog = state?.diagLog
      if (!diagLog) {
        return jsonContent({
          ok: true,
          profile: state?.policy?.ok ? state.policy.profile : null,
          totalBuffered: 0,
          droppedCount: 0,
          nextSeq: 0,
          truncated: false,
          entries: [],
        })
      }

      const result = diagLog.query({
        level: input?.level ?? null,
        component: input?.component ?? null,
        sinceSeq: input?.sinceSeq ?? 0,
        search: input?.search ?? null,
        limit: input?.limit ?? 50,
      })

      return jsonContent({
        ok: true,
        profile: state?.policy?.ok ? state.policy.profile : null,
        ...result,
      })
    },
  })

  // 4. pass_memory_status
  editor.add({
    name: "pass_memory_status",
    description: "Inspect (or optionally refresh) bounded, redacted Kitchen Memory status across disabled, enabled, degraded, unavailable, and unknown states.",
    input: {
      type: "object",
      properties: {
        refresh: { type: "boolean" },
      },
      additionalProperties: false,
    },
    options: { permission: "pass_memory_status", codemode: false },
    execute: async (input, context) => {
      const denied = denyNonHead(context)
      if (denied) return jsonContent(denied)

      let status = effectiveMemoryStatus(state)
      if (input?.refresh === true) {
        status = await probeMemoryStatus({
          policy: state?.policy,
          env: deps.env ?? process.env,
          deps,
          now,
          homeDir,
        })
        if (state) {
          state.memoryStatus = status
          state.memoryHealth = status.legacyHealth
          state.diagLog?.record({
            level: status.state === "enabled" || status.state === "disabled" ? "info" : "warn",
            component: "memory",
            event: "memory_probe",
            code: status.reason,
            message: `Memory probe refreshed: ${status.state}`,
            meta: { state: status.state, latencyMs: status.latencyMs, httpStatus: status.httpStatus },
          })
        }
      }

      return jsonContent({
        ok: true,
        ...status,
        searchAdapterAvailable: typeof deps?.searchMemory === "function",
        recovery: memoryRecoveryText(status),
        docRef: { docId: "diagnostics", anchor: "memory-status-and-scoped-search" },
      })
    },
  })

  // 5. pass_memory_search
  editor.add({
    name: "pass_memory_search",
    description: "Run a read-only, policy-scoped keyword search through the optional memory search adapter (no raw Cypher, no mutations).",
    input: {
      type: "object",
      properties: {
        query: { type: "string" },
        product: { type: "string" },
        stationId: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 20 },
      },
      required: ["query"],
      additionalProperties: false,
    },
    options: { permission: "pass_memory_search", codemode: false },
    execute: async (input, context) => {
      const authErr = requireActiveHeadPolicy(context, state, pass)
      if (authErr) return jsonContent(authErr)

      const res = await searchMemoryReadOnly({
        policy: state.policy,
        state,
        deps,
        query: input?.query,
        product: input?.product ?? null,
        stationId: input?.stationId ?? null,
        limit: input?.limit ?? 10,
        homeDir,
      })

      state.diagLog?.record({
        level: res.ok ? "info" : "warn",
        component: "memory",
        event: "memory_search",
        code: res.ok ? "ok" : res.reason,
        message: res.ok ? `Memory search returned ${res.count} result(s)` : `Memory search ${res.reason}`,
        meta: { ok: res.ok, state: res.state, count: res.count ?? 0, filteredOutCount: res.filteredOutCount ?? 0 },
      })

      return jsonContent(res)
    },
  })

  // 6. pass_explain
  editor.add({
    name: "pass_explain",
    description: "Explain the state, evidence, and recovery steps for an order, station, decision, memory backend, consent mode, binding, or job.",
    input: {
      type: "object",
      properties: {
        subject: {
          type: "string",
          enum: ["order", "station", "decision", "memory", "consent", "binding", "job"],
        },
        id: { type: "string" },
        orderId: { type: "string" },
        nodeId: { type: "string" },
      },
      required: ["subject"],
      additionalProperties: false,
    },
    options: { permission: "pass_explain", codemode: false },
    execute: async (input, context) => {
      const authErr = requireActiveHeadPolicy(context, state, pass)
      if (authErr) return jsonContent(authErr)

      const subject = input?.subject
      if (!EXPLAIN_SUBJECTS.has(subject)) {
        return jsonContent({ ok: false, code: "invalid", reason: "invalid_explain_subject" })
      }

      const policy = state.policy
      const ts = now()

      if (subject === "memory") {
        const status = effectiveMemoryStatus(state)
        return jsonContent({
          ok: true,
          subject: "memory",
          status,
          searchAdapterAvailable: typeof deps?.searchMemory === "function",
          explanation: `Memory is currently ${status.state} (reason=${status.reason}). Dispatch does not depend on memory availability.`,
          recovery: memoryRecoveryText(status),
          docRef: { docId: "diagnostics", anchor: "memory-status-and-scoped-search" },
        })
      }

      if (subject === "consent") {
        const strict = hasCustomVerifyConsent(state, deps)
        const hook = Boolean(state.consentEvaluateHookInstalled)
        const mode = strict
          ? (hook ? "strict_verifier" : "strict_verifier_missing_native_hook")
          : "permissive_default"
        return jsonContent({
          ok: true,
          subject: "consent",
          mode,
          verifyConsentInstalled: strict,
          nativeEvaluateHookInstalled: hook,
          commonFailureReasons: [
            "proposal_expired",
            "policy_revision_changed",
            "consent_rejected",
            "consent_auto_allowed_forbidden",
            "unverified_consent_provenance",
            "session_mismatch",
            "actor_mismatch",
          ],
          explanation: strict
            ? (hook
                ? "Strict consent is active: proposals require explicit human approval through the forced-ask hook, form digest match, and verifyConsent returning literal true."
                : "Strict verifyConsent is installed, but the native forced-ask hook is unavailable on this host.")
            : "No custom verifyConsent wrapper is installed (default permissive mode): valid proposals are consumed and dispatched without a separate approval prompt.",
          recovery: strict
            ? "If a proposal is expired or policy_revision_changed, re-plan via pass_plan. If rejected or unverified, review the proposal digest and verifier implementation."
            : "Install a verifyConsent wrapper if you want separate per-proposal human approvals.",
          docRef: { docId: "approvals", anchor: "approve-one-exact-proposal-offline" },
        })
      }

      const snap = await pass.read()

      if (subject === "order") {
        const orderId = input?.orderId ?? input?.id
        if (!isSafeId(orderId)) {
          return jsonContent({ ok: false, code: "invalid", reason: "invalid_order_id" })
        }
        if (input?.nodeId !== undefined && !isSafeId(input.nodeId)) {
          return jsonContent({ ok: false, code: "invalid", reason: "invalid_node_id" })
        }
        return jsonContent(explainOrder({ snap, orderId, nodeId: input?.nodeId ?? null, homeDir }))
      }

      if (subject === "station") {
        const stationId = input?.id
        if (!isSafeId(stationId)) {
          return jsonContent({ ok: false, code: "invalid", reason: "invalid_station_id" })
        }
        return jsonContent(await explainStation({ snap, policy, stationId, kitchenHome, homeDir, deps }))
      }

      if (subject === "decision") {
        const id = input?.id
        if (!isValidCompositeId(id)) {
          return jsonContent({ ok: false, code: "invalid", reason: "invalid_decision_id" })
        }
        const rec = findRecord(snap, "decision", id)
        if (!rec) {
          return jsonContent({
            ok: false,
            code: "missing",
            reason: "decision_not_found",
            subject: "decision",
            id,
            docRef: { docId: "approvals", anchor: "approve-one-exact-proposal-offline" },
          })
        }
        const detail = redactDecisionSummary(rec, ts, homeDir)
        const stalePolicy = detail.policyRev !== null && detail.policyRev !== policy.policyRev
        let recovery = "No action required."
        if (detail.effectiveStatus === "expired") {
          recovery = "Proposal has expired. Re-plan with pass_plan to create a fresh proposal."
        } else if (stalePolicy) {
          recovery = "Proposal targets a stale policyRev. Re-plan with pass_plan against the current policy."
        } else if (detail.effectiveStatus === "pending") {
          recovery = hasCustomVerifyConsent(state, deps)
            ? "Strict consent is active: complete the interactive approval form (and deposit signature if required) for this exact digest."
            : "Proposal is pending and ready to be consumed via pass_dispatch({ proposalId })."
        } else if (detail.effectiveStatus === "denied" || detail.effectiveStatus === "cancelled") {
          recovery = "Decision is terminal (denied/cancelled). Create a new proposal if the work is still wanted."
        }
        return jsonContent({
          ok: true,
          subject: "decision",
          decision: detail,
          stalePolicy,
          consentMode: hasCustomVerifyConsent(state, deps) ? "strict_verifier" : "permissive_default",
          explanation: `Decision "${id}" is ${detail.effectiveStatus}${stalePolicy ? " (stale policyRev)" : ""}.`,
          recovery,
          docRef: { docId: "approvals", anchor: "approve-one-exact-proposal-offline" },
        })
      }

      if (subject === "binding") {
        const id = input?.id
        if (!isValidCompositeId(id)) {
          return jsonContent({ ok: false, code: "invalid", reason: "invalid_binding_id" })
        }
        const rec = findRecord(snap, "binding", id)
        if (!rec) {
          return jsonContent({
            ok: true,
            subject: "binding",
            id,
            status: "unbound",
            explanation: `No binding record exists yet for "${id}" (unbound is normal before first handoff).`,
            recovery: "Dispatch or run the station/job to create a binding.",
            docRef: { docId: "recovery", anchor: "queued-but-silent" },
          })
        }
        const d = rec.data ?? {}
        const status = d.status ?? "unknown"
        return jsonContent({
          ok: true,
          subject: "binding",
          id,
          status,
          profile: d.profile ?? null,
          agent: d.agent ?? null,
          root: d.root ? redactString(d.root, { maxLen: 200, homeDir, redactPaths: true }) : null,
          sessionID: d.sessionID ?? null,
          updatedAt: d.updatedAt ?? null,
          explanation: status === "binding"
            ? `Binding "${id}" is stuck in "binding" state.`
            : status === "ready"
              ? `Binding "${id}" is ready for agent=${d.agent ?? "unknown"}.`
              : `Binding "${id}" has status "${status}".`,
          recovery: status === "ready"
            ? "No action required."
            : "If rebind_required or stuck in 'binding', verify the target root session exists with the expected agent/profile.",
          docRef: { docId: "recovery", anchor: "queued-but-silent" },
        })
      }

      if (subject === "job") {
        const jobId = input?.id
        if (!isSafeId(jobId)) {
          return jsonContent({ ok: false, code: "invalid", reason: "invalid_job_id" })
        }
        const jobEntry = policy.jobs.find((j) => j.job.id === jobId) ?? null
        const schedRec = findRecord(snap, "schedule", jobId)
        const jobRunRec = findRecord(snap, "jobrun", jobId)
        const healthRec = findRecord(snap, "health", `job:${jobId}`)
        if (!jobEntry && !schedRec && !healthRec) {
          return jsonContent({
            ok: false,
            code: "missing",
            reason: "job_not_found",
            subject: "job",
            id: jobId,
            docRef: { docId: "recovery", anchor: "missed-briefing" },
          })
        }
        const hStatus = healthRec?.data?.status ?? null
        let recovery = "No action required."
        if (hStatus === "paused_auth_failure") {
          recovery = "Job was auto-paused after an authentication failure. Fix credentials, then resume with pass_schedule({ jobId, action: 'resume' })."
        } else if (hStatus === "blocked_unverified_jira_scope") {
          recovery = "Work Jira job is blocked until a trusted verifyJiraScope wrapper confirms the exact read-only MCP scope."
        } else if (hStatus === "unsupported") {
          recovery = "No deterministic job handler is registered for this job ID."
        } else if (schedRec?.data?.paused) {
          recovery = "Job is paused. Resume via pass_schedule({ jobId, action: 'resume' }) when ready."
        }
        return jsonContent({
          ok: true,
          subject: "job",
          id: jobId,
          registered: Boolean(jobEntry),
          kind: jobEntry?.job?.kind ?? null,
          cron: jobEntry?.job?.cron ?? null,
          zone: jobEntry?.job?.zone ?? null,
          schedule: schedRec?.data
            ? {
                paused: Boolean(schedRec.data.paused),
                cursor: schedRec.data.cursor ?? null,
                nextDue: schedRec.data.nextDue ?? null,
                lastAttempt: schedRec.data.lastAttempt ?? null,
                lastSuccess: schedRec.data.lastSuccess ?? null,
                lag: schedRec.data.lag ?? 0,
                skipped: schedRec.data.skipped ?? 0,
                lastError: schedRec.data.lastError
                  ? redactString(String(schedRec.data.lastError), { maxLen: 200, homeDir, redactPaths: true })
                  : null,
              }
            : null,
          activeRun: jobRunRec?.data
            ? {
                active: Boolean(jobRunRec.data.active),
                status: jobRunRec.data.status ?? null,
                runId: jobRunRec.data.runId ?? null,
                startedAt: jobRunRec.data.startedAt ?? null,
                finishedAt: jobRunRec.data.finishedAt ?? null,
              }
            : null,
          health: healthRec ? summarizeHealth(healthRec, homeDir) : null,
          explanation: `Job "${jobId}" (${jobEntry?.job?.kind ?? "unregistered"}) paused=${Boolean(schedRec?.data?.paused ?? jobEntry?.job?.paused)}, health=${hStatus ?? "ok"}.`,
          recovery,
          docRef: { docId: "recovery", anchor: "missed-briefing" },
        })
      }

      return jsonContent({ ok: false, code: "invalid", reason: "unsupported_explain_subject" })
    },
  })

  // 7. pass_trace
  editor.add({
    name: "pass_trace",
    description: "Build a bounded, redacted read-only timeline of Pass events, tasks, deliveries, decisions, and health records.",
    input: {
      type: "object",
      properties: {
        orderId: { type: "string" },
        taskId: { type: "string" },
        stationId: { type: "string" },
        jobId: { type: "string" },
        sinceRev: { type: "integer", minimum: 0 },
        limit: { type: "integer", minimum: 1, maximum: 100 },
      },
      additionalProperties: false,
    },
    options: { permission: "pass_trace", codemode: false },
    execute: async (input, context) => {
      const authErr = requireActiveHeadPolicy(context, state, pass)
      if (authErr) return jsonContent(authErr)

      const orderId = input?.orderId ?? null
      const taskId = input?.taskId ?? null
      const stationId = input?.stationId ?? null
      const jobId = input?.jobId ?? null
      if (orderId !== null && !isSafeId(orderId)) {
        return jsonContent({ ok: false, code: "invalid", reason: "invalid_order_id" })
      }
      if (taskId !== null && !isValidCompositeId(taskId)) {
        return jsonContent({ ok: false, code: "invalid", reason: "invalid_task_id" })
      }
      if (stationId !== null && !isSafeId(stationId)) {
        return jsonContent({ ok: false, code: "invalid", reason: "invalid_station_id" })
      }
      if (stationId !== null && !state.policy.stationsById.has(stationId)) {
        return jsonContent({ ok: false, code: "denied", reason: "unregistered_station" })
      }
      if (jobId !== null && !isSafeId(jobId)) {
        return jsonContent({ ok: false, code: "invalid", reason: "invalid_job_id" })
      }

      const sinceRev = clampInt(input?.sinceRev, 0, 0, Number.MAX_SAFE_INTEGER)
      const safeLimit = clampInt(input?.limit, 50, 1, 100)
      const snap = await pass.read()
      const ts = now()

      const hasFilter = Boolean(orderId || taskId || stationId || jobId)

      const matchedTasks = snap.tasks.filter((t) => {
        if (orderId && t.payload?.orderId !== orderId) return false
        if (taskId && t.id !== taskId) return false
        if (stationId && t.target !== stationId) return false
        if (jobId && (t.kind !== "job" || t.target !== jobId)) return false
        return true
      })
      const matchedTaskIds = new Set(matchedTasks.map((t) => t.id))

      const filteredEvents = snap.events.filter((ev) => {
        if (ev.rev <= sinceRev) return false
        if (!hasFilter) return true
        if (typeof ev.id !== "string") return false
        // Events referencing a task that satisfies ALL active filters always match.
        if (eventMatchesAnyTaskId(ev.id, matchedTaskIds)) return true
        // Otherwise enforce strict AND semantics with exact token boundaries.
        if (orderId && !matchesOrderInEventId(ev.id, orderId)) return false
        if (taskId && !containsTokenBoundary(ev.id, taskId)) return false
        if (stationId && !containsTokenBoundary(ev.id, stationId)) return false
        if (jobId && !containsTokenBoundary(ev.id, jobId)) return false
        return true
      })
      const truncated = filteredEvents.length > safeLimit
      const events = (truncated ? (sinceRev > 0 ? filteredEvents.slice(0, safeLimit) : filteredEvents.slice(-safeLimit)) : filteredEvents)
        .map((ev) => ({
          rev: ev.rev,
          id: redactString(ev.id, { maxLen: 160, homeDir, redactPaths: true }),
          type: ev.type,
          now: ev.now,
        }))

      const nodeByOrderNode = new Map()
      for (const order of snap.orders) {
        for (const node of order.nodes) {
          nodeByOrderNode.set(`${order.id}:${node.id}`, node)
        }
      }

      const tasks = matchedTasks.slice(0, safeLimit).map((t) => {
        const node = t.kind === "station" && t.payload?.orderId && t.payload?.nodeId
          ? nodeByOrderNode.get(`${t.payload.orderId}:${t.payload.nodeId}`) ?? null
          : null
        const lifecycle = t.kind === "station" ? summarizeTaskState(node, t) : null
        return {
          id: t.id,
          kind: t.kind,
          target: t.target,
          state: t.state,
          attempt: t.attempt,
          due: t.due,
          mode: t.payload?.source ? sourceMode(t.payload.source) : null,
          phase: lifecycle?.phase ?? null,
          nodeState: node?.state ?? null,
          held: node ? Boolean(node.held) : null,
        }
      })

      const deliveries = snap.records
        .filter((r) => r.space === "delivery")
        .filter((r) => {
          if (!hasFilter) return true
          if (jobId) return false
          const d = r.data ?? {}
          if (taskId && r.key !== taskId && d.taskId !== taskId) return false
          if (stationId && d.stationId !== stationId) return false
          if (orderId) {
            const taskMatch = matchedTaskIds.has(r.key)
            const prefixMatch = typeof r.key === "string" && r.key.startsWith(`dispatch:${orderId}:`)
            if (!taskMatch && !prefixMatch) return false
          }
          return true
        })
        .slice(0, safeLimit)
        .map((r) => summarizeDelivery(r, homeDir))

      const decisions = snap.records
        .filter((r) => r.space === "decision")
        .filter((r) => {
          if (!hasFilter) return true
          if (taskId) return false
          const p = r.data?.proposal
          if (orderId && p?.payload?.order?.id !== orderId) return false
          if (jobId && p?.payload?.jobId !== jobId) return false
          if (stationId && !(Array.isArray(p?.targets) && p.targets.includes(stationId))) return false
          return true
        })
        .slice(0, safeLimit)
        .map((r) => redactDecisionSummary(r, ts, homeDir))

      const health = snap.records
        .filter((r) => r.space === "health")
        .filter((r) => {
          if (!hasFilter) return true
          if (orderId || taskId) return false
          if (stationId && jobId) return false
          if (jobId) return r.key === `job:${jobId}`
          if (stationId) {
            const reg = state.policy.stationsById.get(stationId)
            return Boolean(reg && (r.key === projectHealthKey(reg.root) || r.key === `station:${stationId}`))
          }
          return false
        })
        .slice(0, 20)
        .map((r) => summarizeHealth(r, homeDir))

      return jsonContent({
        ok: true,
        profile: state.policy.profile,
        rev: snap.rev,
        sinceRev,
        truncated,
        count: events.length,
        events,
        tasks,
        deliveries,
        decisions,
        health,
      })
    },
  })

  // 8. pass_docs
  editor.add({
    name: "pass_docs",
    description: `List, search, or read sections of the allowlisted bundled Escoffier operating manual (version ${docsIdx.version}).`,
    input: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "search", "get"] },
        query: { type: "string" },
        docId: { type: "string" },
        anchor: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 20 },
        maxChars: { type: "integer", minimum: 200, maximum: 8000 },
      },
      required: ["action"],
      additionalProperties: false,
    },
    options: { permission: "pass_docs", codemode: false },
    execute: async (input, context) => {
      const denied = denyNonHead(context)
      if (denied) return jsonContent(denied)

      const action = input?.action
      if (!DOCS_ACTIONS.has(action)) {
        return jsonContent({ ok: false, code: "invalid", reason: "invalid_docs_action" })
      }
      if (action === "list") {
        return jsonContent(listDocs())
      }
      if (action === "search") {
        return jsonContent(searchDocs({
          query: input?.query,
          docId: input?.docId ?? null,
          limit: input?.limit ?? 10,
        }))
      }
      return jsonContent(getDocSection({
        docId: input?.docId,
        anchor: input?.anchor ?? null,
        maxChars: input?.maxChars ?? 4000,
      }))
    },
  })
}
