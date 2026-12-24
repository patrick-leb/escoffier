import os from "node:os"
import path from "node:path"
import { REGISTER_CONSENT_ACTION } from "./agents.js"
import {
  DEFAULT_CONSENT_TTL_MS,
  HEAD_AGENT_ID,
  REGISTER_PROJECT_TOOL,
  clampString,
  hasOnlyAllowedKeys,
  isPlainObject,
  isSafeId,
} from "./constants.js"
import { loadAndIntersectPolicy, safeRealpath } from "./policy.js"

const ALLOWED_INPUT_KEYS = new Set(["path", "product", "station", "area"])
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/
const MAX_PATH_LEN = 1024
const MAX_PRODUCT_LEN = 128
const MAX_AREA_LEN = 64
const SHORT_DIGEST_LEN = 12
const DEFAULT_PERMISSION_REPLY_WAIT_MS = 2_000

let cachedRegistrationsModulePromise = null

function jsonContent(payload) {
  return { content: JSON.stringify(payload) }
}

function safeErrorCode(err, fallback) {
  const code = typeof err?.code === "string" ? err.code : ""
  if (["invalid", "denied", "conflict", "missing", "stale", "blocked"].includes(code)) {
    return code
  }
  return fallback
}

function safeErrorReason(err, fallback) {
  if (typeof err?.reason === "string" && err.reason.trim().length > 0) {
    return clampString(err.reason, 160)
  }
  if (typeof err?.code === "string" && err.code.trim().length > 0) {
    return clampString(err.code, 160)
  }
  if (typeof err?.message === "string" && err.message.trim().length > 0) {
    return clampString(err.message, 160)
  }
  return fallback
}

function safeErrorMessage(err) {
  if (typeof err?.message === "string" && err.message.trim().length > 0) {
    return clampString(err.message, 200)
  }
  return null
}

function sanitizeEntry(entry) {
  return {
    product: entry.product,
    area: entry.area,
    station: entry.station,
    root: entry.root,
    forgeRepo: typeof entry.forgeRepo === "string" && entry.forgeRepo.length > 0 ? entry.forgeRepo : null,
  }
}

function isValidRegistrationEntry(entry) {
  return (
    isPlainObject(entry) &&
    typeof entry.product === "string" &&
    entry.product.length > 0 &&
    typeof entry.area === "string" &&
    entry.area.length > 0 &&
    typeof entry.station === "string" &&
    isSafeId(entry.station) &&
    typeof entry.root === "string" &&
    entry.root.length > 0
  )
}

export async function resolveRegistrationsApi(deps = {}) {
  if (deps && isPlainObject(deps.registrations)) {
    return deps.registrations
  }
  if (!cachedRegistrationsModulePromise) {
    cachedRegistrationsModulePromise = import("./registrations.js").catch(() => null)
  }
  return cachedRegistrationsModulePromise
}

export async function loadDynamicRegistrations({ kitchenHome, policy, deps = {} }) {
  if (!policy?.ok || policy.profile !== "home" || !policy.isHeadLocation) {
    return []
  }
  const api = await resolveRegistrationsApi(deps)
  if (!api || typeof api.loadRegistrations !== "function") {
    return []
  }
  try {
    const raw = api.loadRegistrations({ kitchenHome, policy })
    if (!Array.isArray(raw)) return []
    return raw.filter((entry) => isValidRegistrationEntry(entry) && !policy.stationsById.has(entry.station)).map(sanitizeEntry)
  } catch {
    return []
  }
}

export function buildProductsSummary(policyCatalog = [], dynamicRegistrations = []) {
  const byProduct = new Map()

  const addEntry = (entry, source, dispatchable) => {
    let group = byProduct.get(entry.product)
    if (!group) {
      group = {
        product: entry.product,
        areas: [],
        stations: [],
        source,
        dispatchable,
        entries: [],
        _areaSet: new Set(),
        _stationSet: new Set(),
        _entryKeySet: new Set(),
      }
      byProduct.set(entry.product, group)
    } else {
      if (group.source !== source) group.source = "mixed"
      if (dispatchable) group.dispatchable = true
    }

    const key = `${entry.area}::${entry.station}`
    if (group._entryKeySet.has(key)) return
    group._entryKeySet.add(key)

    if (!group._areaSet.has(entry.area)) {
      group._areaSet.add(entry.area)
      group.areas.push(entry.area)
    }
    if (!group._stationSet.has(entry.station)) {
      group._stationSet.add(entry.station)
      group.stations.push(entry.station)
    }
    group.entries.push({
      area: entry.area,
      station: entry.station,
      ...(entry.root ? { root: entry.root } : {}),
      ...(entry.forgeRepo !== undefined ? { forgeRepo: entry.forgeRepo } : {}),
      source,
      dispatchable,
    })
  }

  for (const item of policyCatalog) {
    addEntry(item, "policy", true)
  }
  for (const reg of dynamicRegistrations) {
    addEntry(reg, "registered", false)
  }

  return [...byProduct.values()].map(({ _areaSet, _stationSet, _entryKeySet, ...pub }) => pub)
}

export function buildPreviewCatalog(policyCatalog = [], dynamicRegistrations = []) {
  const merged = policyCatalog.map((c) => ({
    product: c.product,
    area: c.area,
    station: c.station,
    requires: [...(c.requires || [])],
  }))
  const existingKeys = new Set(merged.map((c) => `${c.product}::${c.area}`))
  for (const reg of dynamicRegistrations) {
    const key = `${reg.product}::${reg.area}`
    if (existingKeys.has(key)) continue
    existingKeys.add(key)
    merged.push({
      product: reg.product,
      area: reg.area,
      station: reg.station,
      requires: [],
    })
  }
  return merged
}

function assertHomeHeadEligibility(context, state) {
  if (!state.policy?.ok) {
    return { ok: false, code: "denied", reason: `policy_disabled:${state.policy?.reason ?? "unknown"}` }
  }
  if (state.policy.profile !== "home") {
    return { ok: false, code: "denied", reason: "home_profile_required" }
  }
  if (!state.policy.isHeadLocation) {
    return { ok: false, code: "denied", reason: "not_head_location" }
  }
  if (!state.enabledAgents?.[HEAD_AGENT_ID]) {
    return { ok: false, code: "denied", reason: "head_agent_isolation_unverified" }
  }
  if (context?.agent !== HEAD_AGENT_ID) {
    return { ok: false, code: "denied", reason: "caller_not_head_chef" }
  }
  if (typeof context?.sessionID !== "string" || context.sessionID.length === 0) {
    return { ok: false, code: "denied", reason: "missing_session_id" }
  }
  return { ok: true }
}

function validateRegistrationInput(input) {
  if (!isPlainObject(input) || !hasOnlyAllowedKeys(input, ALLOWED_INPUT_KEYS)) {
    return { ok: false, code: "invalid", reason: "invalid_registration_args" }
  }

  if (typeof input.path !== "string") {
    return { ok: false, code: "invalid", reason: "path_required" }
  }
  const cleanPath = input.path.trim()
  if (cleanPath.length === 0 || cleanPath.length > MAX_PATH_LEN || CONTROL_CHAR_RE.test(cleanPath)) {
    return { ok: false, code: "invalid", reason: "invalid_path" }
  }
  if (!path.isAbsolute(cleanPath)) {
    return { ok: false, code: "invalid", reason: "absolute_path_required" }
  }

  if (typeof input.product !== "string") {
    return { ok: false, code: "invalid", reason: "product_name_required" }
  }
  const cleanProduct = input.product.trim()
  if (cleanProduct.length === 0 || cleanProduct.length > MAX_PRODUCT_LEN || CONTROL_CHAR_RE.test(cleanProduct)) {
    return { ok: false, code: "invalid", reason: "invalid_product_name" }
  }

  let cleanStation
  if (input.station !== undefined) {
    if (typeof input.station !== "string") {
      return { ok: false, code: "invalid", reason: "invalid_station_slug" }
    }
    cleanStation = input.station.trim()
    if (!isSafeId(cleanStation)) {
      return { ok: false, code: "invalid", reason: "invalid_station_slug" }
    }
  }

  let cleanArea
  if (input.area !== undefined) {
    if (typeof input.area !== "string") {
      return { ok: false, code: "invalid", reason: "invalid_area" }
    }
    cleanArea = input.area.trim()
    if (cleanArea.length === 0 || cleanArea.length > MAX_AREA_LEN || CONTROL_CHAR_RE.test(cleanArea)) {
      return { ok: false, code: "invalid", reason: "invalid_area" }
    }
  }

  return {
    ok: true,
    value: {
      path: cleanPath,
      product: cleanProduct,
      ...(cleanStation !== undefined ? { station: cleanStation } : {}),
      ...(cleanArea !== undefined ? { area: cleanArea } : {}),
    },
  }
}

function buildRegistrationPreviewSummary(entry, digest) {
  const shortDigest = digest.slice(0, SHORT_DIGEST_LEN)
  return [
    "Register Home HQ observe-mode project (metadata-only, no target repo changes, no dispatch)",
    `Product: ${entry.product}`,
    `Path: ${entry.root}`,
    `Station: ${entry.station}`,
    `Area: ${entry.area}`,
    ...(entry.forgeRepo ? [`Forge repo: ${entry.forgeRepo}`] : []),
    "Scope: Home HQ observe-only catalog & status",
    `Ref: ${shortDigest}`,
  ].join(" | ")
}

async function confirmViaPermission({
  ctx,
  state,
  sessionID,
  actor,
  entry,
  digest,
  policyRev,
  summary,
  source,
  signal,
  replyTimeoutMs,
}) {
  if (
    typeof ctx?.permission?.assert !== "function" ||
    typeof ctx?.event?.subscribe !== "function" ||
    state?.registerEvaluateHookInstalled !== true
  ) {
    return { ok: false, code: "denied", reason: "interactive_confirmation_unavailable" }
  }

  const latchKey = `${sessionID}:${digest}:${entry.station}:${entry.root}`
  state.registerEvaluations?.delete(latchKey)

  const controller = new AbortController()
  const combinedSignal = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal
  const askedRequestIds = new Set()
  let observedReply = null
  let replySettled = false
  let resolveReply = null
  const replyPromise = new Promise((resolve) => {
    resolveReply = resolve
  })
  const settleReply = (reply) => {
    if (replySettled) return
    replySettled = true
    observedReply = reply
    resolveReply({ settled: true, reply })
  }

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
            d?.action === REGISTER_CONSENT_ACTION &&
            Array.isArray(d?.resources) &&
            d.resources.length === 3 &&
            d.resources[0] === digest &&
            d.resources[1] === entry.station &&
            d.resources[2] === entry.root &&
            typeof d?.id === "string"
          ) {
            askedRequestIds.add(d.id)
          }
        } else if (ev?.type === "permission.replied") {
          const d = ev.data
          if (d?.sessionID === sessionID && askedRequestIds.has(d?.requestID)) {
            settleReply(d.reply)
            break
          }
        }
      }
    } catch {
      // Aborted or stream closed
    }
  })()

  try {
    await ctx.permission.assert({
      sessionID,
      agent: actor,
      action: REGISTER_CONSENT_ACTION,
      resources: [digest, entry.station, entry.root],
      save: [],
      metadata: {
        action: "register_project",
        digest,
        shortDigest: digest.slice(0, SHORT_DIGEST_LEN),
        policyRev,
        path: entry.root,
        product: entry.product,
        station: entry.station,
        area: entry.area,
        forgeRepo: entry.forgeRepo ?? null,
        scope: "home-hq-observe-metadata-only",
        summary,
      },
      ...(source ? { source } : {}),
    })
  } catch {
    controller.abort()
    await streamTask.catch(() => {})
    state.registerEvaluations?.delete(latchKey)
    return {
      ok: false,
      code: "denied",
      reason: signal?.aborted ? "registration_cancelled" : "registration_rejected",
    }
  }

  const timeoutMs =
    typeof replyTimeoutMs === "number" && Number.isFinite(replyTimeoutMs) && replyTimeoutMs > 0
      ? replyTimeoutMs
      : DEFAULT_PERMISSION_REPLY_WAIT_MS

  let timedOut = false
  if (!replySettled && !signal?.aborted) {
    let timer = null
    let onAbort = null
    const waitOutcome = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs)
      if (typeof timer.unref === "function") timer.unref()
      if (signal) {
        onAbort = () => resolve({ aborted: true })
        signal.addEventListener("abort", onAbort, { once: true })
      }
    })
    try {
      const outcome = await Promise.race([
        replyPromise,
        streamTask.then(() => ({ streamEnded: true })),
        waitOutcome,
      ])
      timedOut = outcome?.timedOut === true
    } finally {
      if (timer) clearTimeout(timer)
      if (signal && onAbort) signal.removeEventListener("abort", onAbort)
    }
  }

  controller.abort()
  await streamTask.catch(() => {})

  const evaluated = state.registerEvaluations?.has(latchKey) === true
  state.registerEvaluations?.delete(latchKey)

  if (signal?.aborted) {
    return { ok: false, code: "denied", reason: "registration_cancelled" }
  }
  if (!evaluated) {
    return { ok: false, code: "denied", reason: "register_evaluate_hook_bypassed" }
  }
  if (askedRequestIds.size === 0) {
    return { ok: false, code: "denied", reason: "registration_auto_allowed_forbidden" }
  }
  if (observedReply === null) {
    return {
      ok: false,
      code: "denied",
      reason: timedOut ? "registration_reply_timeout" : "registration_auto_allowed_forbidden",
    }
  }
  if (observedReply !== "once") {
    return { ok: false, code: "denied", reason: "registration_auto_allowed_forbidden" }
  }
  return { ok: true, channel: "permission" }
}

async function waitForRegistrationForm({ ctx, sessionID, formID, expiresAt, now, signal }) {
  const initial = await ctx.session.form.get({ sessionID, formID })
  if (initial?.state?.status === "answered" || initial?.state?.status === "cancelled") {
    return { detail: initial }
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
        if (ev?.data?.id !== formID || ev?.data?.sessionID !== sessionID) continue
        const detail = await ctx.session.form.get({ sessionID, formID })
        return { detail }
      }
    } catch {
      // Aborted or closed
    }
    const finalDetail = await ctx.session.form.get({ sessionID, formID }).catch(() => null)
    return { detail: finalDetail }
  })()

  try {
    return await Promise.race([streamPromise, timerPromise])
  } finally {
    if (timer) clearTimeout(timer)
    controller.abort()
  }
}

async function confirmViaForm({
  ctx,
  now,
  sessionID,
  entry,
  digest,
  policyRev,
  summary,
  ttlMs,
  signal,
}) {
  if (
    typeof ctx?.session?.form?.create !== "function" ||
    typeof ctx?.session?.form?.get !== "function" ||
    typeof ctx?.event?.subscribe !== "function"
  ) {
    return { ok: false, code: "denied", reason: "interactive_confirmation_unavailable" }
  }

  let formInfo
  try {
    formInfo = await ctx.session.form.create({
      sessionID,
      title: `Register Escoffier project: ${entry.product}`,
      metadata: {
        action: "register_project",
        digest,
        policyRev,
        path: entry.root,
        product: entry.product,
        station: entry.station,
        area: entry.area,
        scope: "home-hq-observe-metadata-only",
      },
      fields: [
        {
          key: "approve",
          type: "boolean",
          title: "Approve observe-mode project registration",
          description: summary,
          required: true,
        },
      ],
    })
  } catch {
    return { ok: false, code: "denied", reason: "registration_form_create_failed" }
  }

  if (!formInfo?.id || (formInfo.sessionID && formInfo.sessionID !== sessionID)) {
    return { ok: false, code: "denied", reason: "invalid_form_binding" }
  }

  const expiresAt = now() + (typeof ttlMs === "number" && ttlMs > 0 ? ttlMs : DEFAULT_CONSENT_TTL_MS)
  const outcome = await waitForRegistrationForm({
    ctx,
    sessionID,
    formID: formInfo.id,
    expiresAt,
    now,
    signal,
  })

  if (signal?.aborted) {
    return { ok: false, code: "denied", reason: "registration_cancelled" }
  }
  if (outcome.timedOut || now() >= expiresAt) {
    return { ok: false, code: "stale", reason: "registration_timeout" }
  }

  const detail = outcome.detail
  if (!detail || detail.id !== formInfo.id || detail.sessionID !== sessionID) {
    return { ok: false, code: "denied", reason: "form_identity_mismatch" }
  }
  if (detail.state?.status === "cancelled") {
    return { ok: false, code: "denied", reason: "registration_cancelled" }
  }
  if (detail.state?.status !== "answered") {
    return { ok: false, code: "denied", reason: "registration_not_answered" }
  }
  if (
    detail.metadata?.action !== "register_project" ||
    detail.metadata?.digest !== digest ||
    detail.metadata?.policyRev !== policyRev ||
    detail.metadata?.path !== entry.root ||
    detail.metadata?.product !== entry.product ||
    detail.metadata?.station !== entry.station
  ) {
    return { ok: false, code: "denied", reason: "form_metadata_mismatch" }
  }
  if (!isPlainObject(detail.state.answer) || detail.state.answer.approve !== true) {
    return { ok: false, code: "denied", reason: "registration_rejected" }
  }
  return { ok: true, channel: "form" }
}

export function createRegisterProjectTool({ ctx, state, now, kitchenHome, deps = {} }) {
  const installedProfile = deps.installedProfile ?? deps.env?.ESCOFFIER_PROFILE ?? null
  const homeDir = deps.homeDir ?? os.homedir()
  return {
    name: REGISTER_PROJECT_TOOL,
    description:
      "Register an explicit local git repository as a Home HQ observe-mode product/station metadata entry after per-request native interactive confirmation. Never modifies the target repo or enables dispatch.",
    input: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Explicit absolute local git repository path provided by the user.",
        },
        product: {
          type: "string",
          description: "Product display name (supports apostrophes and punctuation).",
        },
        station: {
          type: "string",
          description: "Optional station slug (alphanumeric, hyphen, underscore).",
        },
        area: {
          type: "string",
          description: "Optional product area name.",
        },
      },
      required: ["path", "product"],
      additionalProperties: false,
    },
    options: { permission: REGISTER_PROJECT_TOOL, codemode: false },
    execute: async (input, context) => {
      const auth = assertHomeHeadEligibility(context, state)
      if (!auth.ok) return jsonContent(auth)

      if (context?.signal?.aborted) {
        return jsonContent({ ok: false, code: "denied", reason: "registration_cancelled" })
      }

      const validated = validateRegistrationInput(input)
      if (!validated.ok) return jsonContent(validated)

      const api = await resolveRegistrationsApi(deps)
      if (
        !api ||
        typeof api.prepareRegistration !== "function" ||
        typeof api.commitRegistration !== "function"
      ) {
        return jsonContent({ ok: false, code: "denied", reason: "registration_store_unavailable" })
      }

      const policy = state.policy
      const policyRev = policy.policyRev
      const regArgs = {
        kitchenHome,
        policy,
        ...validated.value,
      }

      let prepared
      try {
        prepared = api.prepareRegistration(regArgs)
      } catch (err) {
        const message = safeErrorMessage(err)
        return jsonContent({
          ok: false,
          code: safeErrorCode(err, "invalid"),
          reason: safeErrorReason(err, "registration_prepare_failed"),
          ...(message ? { message } : {}),
        })
      }

      if (
        !isPlainObject(prepared) ||
        !isValidRegistrationEntry(prepared.entry) ||
        typeof prepared.digest !== "string" ||
        prepared.digest.length < SHORT_DIGEST_LEN
      ) {
        return jsonContent({ ok: false, code: "invalid", reason: "invalid_registration_preview" })
      }

      const entry = sanitizeEntry(prepared.entry)
      const digest = prepared.digest

      if (prepared.alreadyRegistered === true) {
        return jsonContent({
          ok: true,
          registered: false,
          alreadyRegistered: true,
          mode: "observe",
          dispatchable: false,
          digest,
          entry,
        })
      }

      const summary = buildRegistrationPreviewSummary(entry, digest)
      const toolSource =
        context?.messageID && context?.id
          ? { type: "tool", messageID: String(context.messageID), id: String(context.id) }
          : null

      // Primary path: native per-request permission prompt (forced-ask, save: [], reply === "once").
      // Never fall back to form if ctx.permission exists and rejects/auto-allows/bypasses.
      const confirmation = ctx?.permission
        ? await confirmViaPermission({
            ctx,
            state,
            sessionID: context.sessionID,
            actor: context.agent,
            entry,
            digest,
            policyRev,
            summary,
            source: toolSource,
            signal: context.signal,
            replyTimeoutMs: deps.permissionReplyTimeoutMs,
          })
        : await confirmViaForm({
            ctx,
            now,
            sessionID: context.sessionID,
            entry,
            digest,
            policyRev,
            summary,
            ttlMs: deps.consentTtlMs,
            signal: context.signal,
          })

      if (!confirmation.ok) {
        return jsonContent({ ok: false, code: confirmation.code, reason: confirmation.reason, registered: false })
      }

      // Re-verify eligibility, policy revision, and abort state right before committing
      if (context?.signal?.aborted) {
        return jsonContent({ ok: false, code: "denied", reason: "registration_cancelled", registered: false })
      }
      const expectedDir = policy.canonicalDir
      if (
        !state.policy?.ok ||
        state.policy.profile !== "home" ||
        !state.policy.isHeadLocation ||
        !state.enabledAgents?.[HEAD_AGENT_ID] ||
        state.policy.policyRev !== policyRev ||
        safeRealpath(ctx?.location?.directory) !== expectedDir
      ) {
        return jsonContent({ ok: false, code: "stale", reason: "policy_changed_before_commit", registered: false })
      }

      const recheck = loadAndIntersectPolicy({
        options: ctx?.options ?? {},
        locationDirectory: ctx?.location?.directory,
        installedProfile,
        kitchenHome,
        homeDir,
      })
      if (
        !recheck.ok ||
        recheck.profile !== "home" ||
        !recheck.isHeadLocation ||
        recheck.canonicalDir !== expectedDir ||
        recheck.policyRev !== policyRev
      ) {
        return jsonContent({ ok: false, code: "stale", reason: "policy_changed_before_commit", registered: false })
      }

      let committed
      try {
        committed = api.commitRegistration({ ...regArgs, policy: recheck, digest })
      } catch (err) {
        const message = safeErrorMessage(err)
        return jsonContent({
          ok: false,
          code: safeErrorCode(err, "conflict"),
          reason: safeErrorReason(err, "registration_commit_failed"),
          ...(message ? { message } : {}),
          registered: false,
        })
      }

      const committedEntry = isValidRegistrationEntry(committed?.entry)
        ? sanitizeEntry(committed.entry)
        : isValidRegistrationEntry(committed)
          ? sanitizeEntry(committed)
          : entry

      return jsonContent({
        ok: true,
        registered: true,
        alreadyRegistered: false,
        mode: "observe",
        dispatchable: false,
        digest,
        entry: committedEntry,
        nextAction:
          "Registered in Home HQ observe-mode catalog. Check pass_status to inspect it; cooks cannot work there yet. If the user wants work done there, turn it on with pass_settings: changes {activate: [{station}]}.",
      })
    },
  }
}
