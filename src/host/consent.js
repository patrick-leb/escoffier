import { randomUUID } from "node:crypto"
import { CONSENT_ACTION } from "./agents.js"
import { DEFAULT_CONSENT_TTL_MS, digestObject, isPlainObject } from "./constants.js"

export const SHORT_DIGEST_LEN = 12

const HOME_INTERACTIVE_ACTIONS = new Set([
  "update_settings",
  "update_schedule",
  "schedule_pause",
  "schedule_resume",
  "schedule_run",
])

function findRecord(snapshot, space, key) {
  return snapshot.records.find((r) => r.space === space && r.key === key) ?? null
}

/**
 * Matches either the exact 64-char SHA-256 hex digest or the exact 12-char hex prefix.
 */
export function matchesProposalDigest(supplied, expectedDigest) {
  if (typeof supplied !== "string" || typeof expectedDigest !== "string") return false
  const clean = supplied.trim().toLowerCase()
  const target = expectedDigest.toLowerCase()
  if (clean.length === target.length) return clean === target
  if (clean.length === SHORT_DIGEST_LEN) return clean === target.slice(0, SHORT_DIGEST_LEN)
  return false
}

/**
 * Freezes a proposal and stores a pending decision record in `pass` space `decision`.
 * Does not execute any side effect; returns { ok, proposalId, digest, proposal }.
 */
export async function freezeProposal({
  pass,
  now,
  proposalId,
  profile,
  actor,
  sessionID,
  action,
  targets,
  payload,
  policyRev,
  revisionRef = null,
  summary,
  ttlMs = DEFAULT_CONSENT_TTL_MS,
}) {
  const createdAt = now()
  const expiresAt = createdAt + ttlMs
  const proposal = {
    proposalId,
    profile,
    actor,
    action,
    targets,
    payload,
    policyRev,
    revisionRef,
    createdAt,
    expiresAt,
  }
  const digest = digestObject(proposal)

  const recordData = {
    proposal,
    digest,
    summary,
    sessionID,
    formId: null,
    status: "pending",
    consumedAt: null,
  }

  const res = await pass.apply({
    type: "put",
    id: `decision:create:${proposalId}`,
    now: createdAt,
    space: "decision",
    key: proposalId,
    version: 0,
    data: recordData,
  })

  if (!res.ok) {
    return { ok: false, code: res.code, reason: "proposal_store_failed" }
  }

  return { ok: true, proposalId, digest, shortDigest: digest.slice(0, SHORT_DIGEST_LEN), proposal, record: res.value }
}

/**
 * Enforces an interactive V2 permission check (`escoffier_consent`) with `save: []` and
 * observes `permission.asked` + `permission.replied` (`reply === "once"`), plus the
 * `permission.hook("evaluate")` forced-ask latch. Rejects accidental auto-allow (`--auto`,
 * global allow-all, or `"always"` saved rules).
 */
async function assertInteractivePermission({
  ctx,
  state,
  sessionID,
  actor,
  proposalId,
  expectedDigest,
  summary,
  source,
  signal,
}) {
  if (
    typeof ctx?.permission?.assert !== "function" ||
    typeof ctx?.event?.subscribe !== "function" ||
    state?.consentEvaluateHookInstalled !== true
  ) {
    return { ok: false, reason: "trusted_consent_unavailable" }
  }

  const latchKey = `${sessionID}:${proposalId}:${expectedDigest}`
  state.consentEvaluations?.delete(latchKey)

  const controller = new AbortController()
  const combinedSignal = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal
  const askedRequestIds = new Set()
  let observedReply = null

  const streamTask = (async () => {
    try {
      for await (const ev of ctx.event.subscribe({
        types: ["permission.asked", "permission.replied"],
        signal: combinedSignal,
      })) {
        if (ev?.type === "permission.asked") {
          const d = ev.data
          if (
            d?.sessionID === sessionID &&
            d?.action === CONSENT_ACTION &&
            Array.isArray(d?.resources) &&
            d.resources[0] === proposalId &&
            d.resources[1] === expectedDigest &&
            typeof d?.id === "string"
          ) {
            askedRequestIds.add(d.id)
          }
        } else if (ev?.type === "permission.replied") {
          const d = ev.data
          if (d?.sessionID === sessionID && askedRequestIds.has(d?.requestID)) {
            observedReply = d.reply
          }
        }
      }
    } catch {
      // Aborted after assert completes
    }
  })()

  try {
    await ctx.permission.assert({
      sessionID,
      agent: actor,
      action: CONSENT_ACTION,
      resources: [proposalId, expectedDigest],
      save: [],
      metadata: {
        proposalId,
        digest: expectedDigest,
        shortDigest: expectedDigest.slice(0, SHORT_DIGEST_LEN),
        summary,
      },
      ...(source ? { source } : {}),
    })
  } catch {
    controller.abort()
    await streamTask.catch(() => {})
    state.consentEvaluations?.delete(latchKey)
    return { ok: false, reason: "consent_permission_rejected" }
  }

  // Yield briefly so buffered permission events drain before aborting
  await Promise.resolve()
  controller.abort()
  await streamTask.catch(() => {})

  const evaluated = state.consentEvaluations?.has(latchKey) === true
  state.consentEvaluations?.delete(latchKey)

  if (!evaluated) {
    return { ok: false, reason: "consent_evaluate_hook_bypassed" }
  }
  if (askedRequestIds.size === 0 || observedReply !== "once") {
    return { ok: false, reason: "consent_auto_allowed_forbidden" }
  }
  return { ok: true }
}

async function waitForFormSettlement({ ctx, sessionID, formID, expiresAt, now, signal }) {
  // Check immediately in case form was already settled before subscribing
  const initial = await ctx.session.form.get({ sessionID, formID })
  if (initial?.state?.status === "answered" || initial?.state?.status === "cancelled") {
    return { detail: initial, event: null }
  }

  if (typeof ctx?.event?.subscribe !== "function") {
    return { detail: initial, event: null, untrusted: true }
  }

  const remainingMs = Math.max(0, expiresAt - now())
  if (remainingMs === 0) {
    return { timedOut: true }
  }

  const controller = new AbortController()
  const combinedSignal = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal

  let timer = null
  const timerPromise = new Promise((resolve) => {
    timer = setTimeout(() => {
      controller.abort()
      resolve({ timedOut: true })
    }, remainingMs)
    if (typeof timer.unref === "function") timer.unref()
  })

  const streamPromise = (async () => {
    try {
      for await (const ev of ctx.event.subscribe({
        types: ["form.replied", "form.cancelled"],
        signal: combinedSignal,
      })) {
        // Native @opencode/schema Form.Event.{Replied,Cancelled} uses data.id & data.sessionID
        const evFormId = ev?.data?.id
        const evSessionId = ev?.data?.sessionID
        if (evFormId !== formID || evSessionId !== sessionID) continue
        const detail = await ctx.session.form.get({ sessionID, formID })
        return { detail, event: ev }
      }
    } catch {
      // Aborted or stream closed
    }
    const finalDetail = await ctx.session.form.get({ sessionID, formID }).catch(() => null)
    return { detail: finalDetail, event: null }
  })()

  try {
    return await Promise.race([streamPromise, timerPromise])
  } finally {
    if (timer) clearTimeout(timer)
    controller.abort()
  }
}

/**
 * Requests verified consent bound to (formID, Head sessionID, proposalId, canonical digest, policyRev).
 * Uses ONLY real @opencode/schema@2.5.1 fields (no fictitious responder fields).
 *
 * Both native permission and form replies can be scripted. Require an independent
 * attestation of the exact frozen proposal in addition to the digest-bound form.
 *
 * NEVER calls ctx.session.form.reply on the user's behalf.
 */
export async function requestAndVerifyConsent({
  ctx,
  pass,
  state,
  now,
  proposalId,
  sessionID,
  actor,
  currentPolicyRev,
  source = null,
  verifyConsent = null,
  requireInteractivePermission = false,
  signal,
}) {
  const hasVerifier = typeof verifyConsent === "function"
  const hasNativeInteractive =
    typeof ctx?.permission?.assert === "function" &&
    typeof ctx?.event?.subscribe === "function" &&
    state?.consentEvaluateHookInstalled === true

  const snap = await pass.read()
  const existing = findRecord(snap, "decision", proposalId)
  const proposalProfile = existing?.data?.proposal?.profile ?? null
  const policyProfile = state?.policy?.profile ?? null
  const proposalAction = existing?.data?.proposal?.action ?? null
  const isWorkProfile = policyProfile === "work" || proposalProfile === "work"

  if (signal?.aborted || (isWorkProfile && !hasVerifier)) {
    return { ok: false, code: "denied", reason: "trusted_consent_unavailable" }
  }

  const isHomeNoVerifier =
    !hasVerifier &&
    proposalProfile === "home" &&
    policyProfile === "home"
  const allowHomeAutoDispatch = isHomeNoVerifier && proposalAction === "dispatch_order"
  const allowHomeInteractiveOnly = isHomeNoVerifier && HOME_INTERACTIVE_ACTIONS.has(proposalAction)

  if (!allowHomeAutoDispatch) {
    if (!ctx?.session?.form?.create || !ctx?.session?.form?.get) {
      return { ok: false, code: "denied", reason: "trusted_form_unavailable" }
    }

    if ((requireInteractivePermission || allowHomeInteractiveOnly) && !hasNativeInteractive) {
      return { ok: false, code: "denied", reason: "interactive_permission_unavailable" }
    }
  }

  if (!hasVerifier && !allowHomeAutoDispatch && !allowHomeInteractiveOnly) {
    return { ok: false, code: "denied", reason: "trusted_consent_unavailable" }
  }

  if (!existing || !isPlainObject(existing.data)) {
    return { ok: false, code: "missing", reason: "proposal_not_found" }
  }

  const data = existing.data
  if (data.status !== "pending") {
    return { ok: false, code: "conflict", reason: "proposal_already_settled", status: data.status }
  }
  if (data.sessionID !== sessionID) {
    return { ok: false, code: "denied", reason: "session_mismatch" }
  }
  if (data.proposal?.actor !== actor) {
    return { ok: false, code: "denied", reason: "actor_mismatch" }
  }

  // Recompute digest from frozen proposal to detect tampering
  const expectedDigest = digestObject(data.proposal)
  if (expectedDigest !== data.digest || data.proposal.proposalId !== proposalId) {
    return { ok: false, code: "denied", reason: "proposal_digest_tampered" }
  }
  if (data.proposal.policyRev !== currentPolicyRev) {
    return { ok: false, code: "stale", reason: "policy_revision_changed" }
  }
  if (now() >= data.proposal.expiresAt) {
    await markDecisionTerminal(pass, existing, "expired", now())
    return { ok: false, code: "stale", reason: "proposal_expired" }
  }

  // Permissive Home default: routine dispatch_order without an external verifyConsent
  // wrapper proceeds directly and atomically consumes the frozen decision record.
  if (allowHomeAutoDispatch) {
    const consumedAt = now()
    if (consumedAt >= data.proposal.expiresAt) {
      await markDecisionTerminal(pass, existing, "expired", consumedAt)
      return { ok: false, code: "stale", reason: "proposal_expired" }
    }
    const consumeRes = await pass.apply({
      type: "put",
      id: `decision:consume:${proposalId}:auto:${randomUUID()}`,
      now: consumedAt,
      space: "decision",
      key: proposalId,
      version: existing.version,
      data: {
        ...data,
        status: "consumed",
        consumedAt,
      },
    })
    if (!consumeRes.ok) {
      return { ok: false, code: consumeRes.code, reason: "decision_consume_conflict" }
    }
    return {
      ok: true,
      proposalId,
      digest: expectedDigest,
      formId: null,
      proposal: data.proposal,
      consumedAt,
    }
  }

  // Preserve the forced-ask guard where available, but never use it as provenance.
  if (hasNativeInteractive) {
    const permRes = await assertInteractivePermission({
      ctx,
      state,
      sessionID,
      actor,
      proposalId,
      expectedDigest,
      summary: data.summary,
      source,
      signal,
    })
    if (!permRes.ok) {
      await markDecisionTerminal(pass, existing, "denied", now())
      return { ok: false, code: "denied", reason: permRes.reason }
    }
  }

  const shortDigest = expectedDigest.slice(0, SHORT_DIGEST_LEN)

  // Create trusted V2 session form with NO preselected default on approve or digest
  let formInfo
  try {
    formInfo = await ctx.session.form.create({
      sessionID,
      title: `Confirm Escoffier ${data.proposal.action} (${proposalId})`,
      metadata: {
        proposalId,
        digest: expectedDigest,
        policyRev: currentPolicyRev,
        action: data.proposal.action,
      },
      fields: [
        {
          key: "approve",
          type: "boolean",
          title: `Approve ${data.proposal.action}`,
          description: `${data.summary} | Confirmation code: ${shortDigest} | Full digest: ${expectedDigest}`,
          required: true,
        },
        {
          key: "digest",
          type: "string",
          title: "Confirmation code or full digest",
          description: `Enter "${shortDigest}" (or full SHA-256 digest) to confirm this exact proposal.`,
          required: true,
          minLength: SHORT_DIGEST_LEN,
          maxLength: 64,
          pattern: "^[0-9a-fA-F]{12,64}$",
        },
      ],
    })
  } catch {
    return { ok: false, code: "denied", reason: "form_create_failed" }
  }

  if (!formInfo?.id || (formInfo.sessionID && formInfo.sessionID !== sessionID)) {
    return { ok: false, code: "denied", reason: "invalid_form_binding" }
  }

  // Bind formId to the pending decision record via Pass CAS
  const bindRes = await pass.apply({
    type: "put",
    id: `decision:bind:${proposalId}:${formInfo.id}`,
    now: now(),
    space: "decision",
    key: proposalId,
    version: existing.version,
    data: {
      ...data,
      formId: formInfo.id,
    },
  })
  if (!bindRes.ok) {
    return { ok: false, code: bindRes.code, reason: "decision_bind_conflict" }
  }
  const boundRecord = bindRes.value

  // Wait for native Form.Event.{Replied,Cancelled} and fetch Form.Detail
  const outcome = await waitForFormSettlement({
    ctx,
    sessionID,
    formID: formInfo.id,
    expiresAt: data.proposal.expiresAt,
    now,
    signal,
  })

  if (outcome.timedOut || now() >= data.proposal.expiresAt) {
    await markDecisionTerminal(pass, boundRecord, "expired", now())
    return { ok: false, code: "stale", reason: "consent_timeout" }
  }

  if (outcome.untrusted || !outcome.detail) {
    await markDecisionTerminal(pass, boundRecord, "denied", now())
    return { ok: false, code: "denied", reason: "unverifiable_consent_responder" }
  }

  const detail = outcome.detail
  if (detail.id !== formInfo.id || detail.sessionID !== sessionID) {
    await markDecisionTerminal(pass, boundRecord, "denied", now())
    return { ok: false, code: "denied", reason: "form_identity_mismatch" }
  }

  if (detail.state?.status === "cancelled") {
    await markDecisionTerminal(pass, boundRecord, "cancelled", now())
    return { ok: false, code: "denied", reason: "consent_cancelled" }
  }

  if (detail.state?.status !== "answered") {
    await markDecisionTerminal(pass, boundRecord, "denied", now())
    return { ok: false, code: "denied", reason: "form_not_answered" }
  }

  // Verify immutable form metadata binding matches frozen proposal
  if (
    detail.metadata?.proposalId !== proposalId ||
    detail.metadata?.digest !== expectedDigest ||
    detail.metadata?.policyRev !== currentPolicyRev
  ) {
    await markDecisionTerminal(pass, boundRecord, "denied", now())
    return { ok: false, code: "denied", reason: "form_metadata_mismatch" }
  }

  const answer = detail.state.answer
  if (!isPlainObject(answer) || answer.approve !== true) {
    await markDecisionTerminal(pass, boundRecord, "denied", now())
    return { ok: false, code: "denied", reason: "consent_rejected" }
  }
  if (!matchesProposalDigest(answer.digest, expectedDigest)) {
    await markDecisionTerminal(pass, boundRecord, "denied", now())
    return { ok: false, code: "denied", reason: "consent_digest_mismatch" }
  }

  if (hasVerifier) {
    let attested = false
    try {
      const request = freezeTree({
        proposal: structuredClone(data.proposal),
        proposalId,
        digest: expectedDigest,
        formID: formInfo.id,
        sessionID,
      })
      attested = !signal?.aborted && await verifyConsent(request) === true
    } catch {
      // Never persist external verifier errors or approval material.
    }
    if (!attested || signal?.aborted) {
      await markDecisionTerminal(pass, boundRecord, "denied", now())
      return { ok: false, code: "denied", reason: "unverified_consent_provenance" }
    }
  } else if (signal?.aborted) {
    await markDecisionTerminal(pass, boundRecord, "denied", now())
    return { ok: false, code: "denied", reason: "unverified_consent_provenance" }
  }

  // Re-read decision and re-verify policyRev, digest, and expiry right before atomic consumption
  const freshSnap = await pass.read()
  const latest = findRecord(freshSnap, "decision", proposalId)
  if (!latest || latest.version !== boundRecord.version || latest.data?.status !== "pending") {
    return { ok: false, code: "conflict", reason: "consent_replay_or_concurrent_consumption" }
  }
  if (signal?.aborted || latest.data.formId !== formInfo.id || latest.data.sessionID !== sessionID ||
      latest.data.digest !== expectedDigest || digestObject(latest.data.proposal) !== expectedDigest) {
    return { ok: false, code: "denied", reason: "proposal_mutated_before_consume" }
  }
  if (latest.data.proposal.policyRev !== currentPolicyRev) {
    await markDecisionTerminal(pass, latest, "denied", now())
    return { ok: false, code: "stale", reason: "policy_changed_before_consume" }
  }
  const consumedAt = now()
  if (consumedAt >= latest.data.proposal.expiresAt) {
    await markDecisionTerminal(pass, latest, "expired", consumedAt)
    return { ok: false, code: "stale", reason: "proposal_expired_before_consume" }
  }

  const consumeRes = await pass.apply({
    type: "put",
    id: `decision:consume:${proposalId}:${formInfo.id}`,
    now: consumedAt,
    space: "decision",
    key: proposalId,
    version: latest.version,
    data: {
      ...latest.data,
      status: "consumed",
      consumedAt,
    },
  })
  if (!consumeRes.ok) {
    return { ok: false, code: consumeRes.code, reason: "decision_consume_conflict" }
  }

  return {
    ok: true,
    proposalId,
    digest: expectedDigest,
    formId: formInfo.id,
    proposal: latest.data.proposal,
    consumedAt,
  }
}

function freezeTree(value) {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) freezeTree(child)
    Object.freeze(value)
  }
  return value
}

async function markDecisionTerminal(pass, record, status, ts) {
  try {
    await pass.apply({
      type: "put",
      id: `decision:terminal:${record.key}:${status}:${record.version}`,
      now: ts,
      space: "decision",
      key: record.key,
      version: record.version,
      data: {
        ...record.data,
        status,
        settledAt: ts,
      },
    })
  } catch {
    // Best-effort terminal marking
  }
}
