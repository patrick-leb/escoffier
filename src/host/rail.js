import { hasExactKeys, isSafeId } from "./constants.js"
import { loadAndIntersectPolicy, safeRealpath, validateRailOptions } from "./policy.js"
import {
  RAIL_ASSIGNMENT_STATUSES,
  RAIL_MAX_QUERY_LENGTH,
  RAIL_MAX_STATIONS,
  RAIL_MAX_STATION_ACTIVE,
  RAIL_PAGE_SIZE,
  RAIL_PUBLIC_ROLES,
  RAIL_STATION_STATUSES,
  RailRpc,
} from "../rail/rpc.js"

const INPUT_KEYS = ["query", "offset"]
const OUTPUT_KEYS = ["asOf", "settings", "counts", "total", "cards", "stations"]
const SETTINGS_KEYS = [
  "servedRetentionHours",
  "autoRefreshSeconds",
  "showAgent",
  "showElapsedTime",
  "highlightApprovals",
]
const COUNTS_KEYS = ["orders", "cooking", "served"]
const CARD_KEYS = [
  "id",
  "column",
  "stage",
  "stations",
  "agent",
  "createdAt",
  "updatedAt",
  "needsApproval",
  "blocked",
  "nodes",
]
const NODE_KEYS = ["id", "station", "state"]
const STATION_KEYS = [
  "id",
  "status",
  "agent",
  "capacity",
  "activeCount",
  "queuedCount",
  "needsApproval",
  "blocked",
  "active",
]
const ASSIGNMENT_KEYS = [
  "orderId",
  "nodeId",
  "status",
  "agent",
  "updatedAt",
  "needsApproval",
  "blocked",
]
const VALID_COLUMNS = new Set(["orders", "cooking", "served"])
const VALID_STATION_STATUSES = new Set(RAIL_STATION_STATUSES)
const VALID_ASSIGNMENT_STATUSES = new Set(RAIL_ASSIGNMENT_STATUSES)
const VALID_PUBLIC_ROLES = new Set(RAIL_PUBLIC_ROLES)

function isNonNegativeInt(value) {
  return Number.isInteger(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER
}

function isNullableFiniteNumber(value) {
  return value === null || (typeof value === "number" && Number.isFinite(value))
}

export function validateSnapshotInput(input) {
  if (!hasExactKeys(input, INPUT_KEYS)) {
    return { ok: false, reason: "invalid_input_shape" }
  }
  if (typeof input.query !== "string") {
    return { ok: false, reason: "invalid_query_type" }
  }
  if (input.query.length > RAIL_MAX_QUERY_LENGTH) {
    return { ok: false, reason: "query_too_long" }
  }
  if (input.query.includes("\0")) {
    return { ok: false, reason: "invalid_query_chars" }
  }
  if (!isNonNegativeInt(input.offset)) {
    return { ok: false, reason: "invalid_offset" }
  }
  return { ok: true, query: input.query, offset: input.offset }
}

export function sanitizeSnapshotOutput(raw) {
  if (!hasExactKeys(raw, OUTPUT_KEYS)) {
    return { ok: false, reason: "invalid_output_shape" }
  }
  if (typeof raw.asOf !== "number" || !Number.isFinite(raw.asOf)) {
    return { ok: false, reason: "invalid_output_as_of" }
  }
  if (!hasExactKeys(raw.settings, SETTINGS_KEYS)) {
    return { ok: false, reason: "invalid_output_settings_shape" }
  }
  const settingsCheck = validateRailOptions(raw.settings)
  if (!settingsCheck.ok) {
    return { ok: false, reason: "invalid_output_settings" }
  }
  if (!hasExactKeys(raw.counts, COUNTS_KEYS)) {
    return { ok: false, reason: "invalid_output_counts_shape" }
  }
  if (
    !isNonNegativeInt(raw.counts.orders) ||
    !isNonNegativeInt(raw.counts.cooking) ||
    !isNonNegativeInt(raw.counts.served)
  ) {
    return { ok: false, reason: "invalid_output_counts" }
  }
  if (!isNonNegativeInt(raw.total)) {
    return { ok: false, reason: "invalid_output_total" }
  }
  if (!Array.isArray(raw.cards) || raw.cards.length > RAIL_PAGE_SIZE) {
    return { ok: false, reason: "invalid_output_cards" }
  }

  const showAgent = settingsCheck.settings.showAgent

  const cards = []
  for (const card of raw.cards) {
    if (!hasExactKeys(card, CARD_KEYS)) {
      return { ok: false, reason: "invalid_output_card_shape" }
    }
    if (typeof card.id !== "string") return { ok: false, reason: "invalid_output_card_id" }
    if (!VALID_COLUMNS.has(card.column)) return { ok: false, reason: "invalid_output_card_column" }
    if (typeof card.stage !== "string") return { ok: false, reason: "invalid_output_card_stage" }
    if (!Array.isArray(card.stations) || !card.stations.every((s) => typeof s === "string")) {
      return { ok: false, reason: "invalid_output_card_stations" }
    }
    if (card.agent !== null && !VALID_PUBLIC_ROLES.has(card.agent)) {
      return { ok: false, reason: "invalid_output_card_agent" }
    }
    if (!isNullableFiniteNumber(card.createdAt) || !isNullableFiniteNumber(card.updatedAt)) {
      return { ok: false, reason: "invalid_output_card_timestamps" }
    }
    if (typeof card.needsApproval !== "boolean" || typeof card.blocked !== "boolean") {
      return { ok: false, reason: "invalid_output_card_flags" }
    }
    if (!Array.isArray(card.nodes)) {
      return { ok: false, reason: "invalid_output_card_nodes" }
    }
    const nodes = []
    for (const node of card.nodes) {
      if (!hasExactKeys(node, NODE_KEYS)) {
        return { ok: false, reason: "invalid_output_node_shape" }
      }
      if (
        typeof node.id !== "string" ||
        typeof node.station !== "string" ||
        typeof node.state !== "string"
      ) {
        return { ok: false, reason: "invalid_output_node_fields" }
      }
      nodes.push({
        id: node.id,
        station: node.station,
        state: node.state,
      })
    }
    cards.push({
      id: card.id,
      column: card.column,
      stage: card.stage,
      stations: [...card.stations],
      agent: showAgent ? card.agent : null,
      createdAt: card.createdAt,
      updatedAt: card.updatedAt,
      needsApproval: card.needsApproval,
      blocked: card.blocked,
      nodes,
    })
  }

  if (!Array.isArray(raw.stations) || raw.stations.length > RAIL_MAX_STATIONS) {
    return { ok: false, reason: "invalid_output_stations" }
  }

  const stations = []
  for (const station of raw.stations) {
    if (!hasExactKeys(station, STATION_KEYS)) {
      return { ok: false, reason: "invalid_output_station_shape" }
    }
    if (typeof station.id !== "string" || station.id.length === 0) {
      return { ok: false, reason: "invalid_output_station_id" }
    }
    if (!VALID_STATION_STATUSES.has(station.status)) {
      return { ok: false, reason: "invalid_output_station_status" }
    }
    if (station.agent !== null && !VALID_PUBLIC_ROLES.has(station.agent)) {
      return { ok: false, reason: "invalid_output_station_agent" }
    }
    if (
      station.capacity !== null &&
      (!Number.isInteger(station.capacity) || station.capacity < 1 || station.capacity > 64)
    ) {
      return { ok: false, reason: "invalid_output_station_capacity" }
    }
    if (!isNonNegativeInt(station.activeCount) || !isNonNegativeInt(station.queuedCount)) {
      return { ok: false, reason: "invalid_output_station_counts" }
    }
    if (typeof station.needsApproval !== "boolean" || typeof station.blocked !== "boolean") {
      return { ok: false, reason: "invalid_output_station_flags" }
    }
    if (!Array.isArray(station.active) || station.active.length > RAIL_MAX_STATION_ACTIVE) {
      return { ok: false, reason: "invalid_output_station_active" }
    }

    const active = []
    for (const item of station.active) {
      if (!hasExactKeys(item, ASSIGNMENT_KEYS)) {
        return { ok: false, reason: "invalid_output_assignment_shape" }
      }
      if (
        typeof item.orderId !== "string" ||
        item.orderId.length === 0 ||
        typeof item.nodeId !== "string" ||
        item.nodeId.length === 0
      ) {
        return { ok: false, reason: "invalid_output_assignment_ids" }
      }
      if (!VALID_ASSIGNMENT_STATUSES.has(item.status)) {
        return { ok: false, reason: "invalid_output_assignment_status" }
      }
      if (item.agent !== null && !VALID_PUBLIC_ROLES.has(item.agent)) {
        return { ok: false, reason: "invalid_output_assignment_agent" }
      }
      if (!isNullableFiniteNumber(item.updatedAt)) {
        return { ok: false, reason: "invalid_output_assignment_timestamp" }
      }
      if (typeof item.needsApproval !== "boolean" || typeof item.blocked !== "boolean") {
        return { ok: false, reason: "invalid_output_assignment_flags" }
      }
      active.push({
        orderId: item.orderId,
        nodeId: item.nodeId,
        status: item.status,
        agent: showAgent ? item.agent : null,
        updatedAt: item.updatedAt,
        needsApproval: item.needsApproval,
        blocked: item.blocked,
      })
    }

    stations.push({
      id: station.id,
      status: station.status,
      agent: showAgent ? station.agent : null,
      capacity: station.capacity,
      activeCount: station.activeCount,
      queuedCount: station.queuedCount,
      needsApproval: station.needsApproval,
      blocked: station.blocked,
      active,
    })
  }

  return {
    ok: true,
    value: {
      asOf: raw.asOf,
      settings: { ...settingsCheck.settings },
      counts: {
        orders: raw.counts.orders,
        cooking: raw.counts.cooking,
        served: raw.counts.served,
      },
      total: raw.total,
      cards,
      stations,
    },
  }
}

function rpcError(context, type, message, reason) {
  if (typeof context?.error === "function") {
    return context.error(type, message, { reason })
  }
  return { type, message, data: { reason } }
}

/**
 * Registers the read-only `escoffier.rail` server RPC for a validated location/profile.
 * Grants zero agent tools and fails closed on policy, location, or server mismatch.
 * Skips cleanly when running on older OpenCode hosts without `ctx.rpc.register`.
 */
export async function registerRailRpc({
  ctx,
  pass,
  state,
  now,
  installedProfile,
  kitchenHome,
  homeDir,
  deps = {},
}) {
  if (!state?.policy?.ok || !pass || typeof pass.read !== "function") {
    return []
  }
  if (deps.providers?.profile !== undefined && deps.providers.profile !== state.policy.profile) {
    return []
  }
  if (typeof ctx?.rpc?.register !== "function") {
    return []
  }

  const expectedDir = state.policy.canonicalDir
  const expectedProfile = state.policy.profile
  const expectedPolicyRev = state.policy.policyRev
  const expectedServerId = ctx?.app?.serverID ?? ctx?.location?.serverID ?? null
  const expectedProjectCanonical = ctx?.location?.project?.canonical ?? null
  const expectedProjectId = ctx?.location?.project?.id ?? null

  if (safeRealpath(ctx?.location?.directory) !== expectedDir) {
    return []
  }

  const readOnlyPass = Object.freeze({
    read: () => pass.read(),
  })

  let disposed = false
  let cachedProjectRail = typeof deps.projectRail === "function" ? deps.projectRail : null
  let cachedLoadRegistrations =
    typeof deps.loadRegistrations === "function" ? deps.loadRegistrations : null
  let registrationsModuleResolved = cachedLoadRegistrations !== null

  async function resolveProjectRail() {
    if (cachedProjectRail) return cachedProjectRail
    try {
      const mod = await import("../rail/projection.js")
      if (typeof mod?.projectRail === "function") {
        cachedProjectRail = mod.projectRail
        return cachedProjectRail
      }
    } catch {
      // Projection module not yet present or failed to load; fail closed
    }
    return null
  }

  async function resolveLoadRegistrations() {
    if (registrationsModuleResolved) return cachedLoadRegistrations
    registrationsModuleResolved = true
    try {
      const mod = await import("./registrations.js")
      if (typeof mod?.loadRegistrations === "function") {
        cachedLoadRegistrations = mod.loadRegistrations
      }
    } catch {
      // Optional sibling registrations module not yet present or failed to load
    }
    return cachedLoadRegistrations
  }

  const reg = await ctx.rpc.register(RailRpc, {
    snapshot: async (input, context) => {
      if (disposed) {
        return rpcError(context, "unavailable", "Rail RPC is unavailable", "disposed")
      }
      if (context?.signal?.aborted) {
        return rpcError(context, "unavailable", "Rail snapshot aborted", "aborted")
      }
      if (!state?.policy?.ok) {
        return rpcError(context, "policy_denied", "Rail snapshot denied by policy", "policy_disabled")
      }
      if (safeRealpath(ctx?.location?.directory) !== expectedDir) {
        return rpcError(context, "policy_denied", "Rail snapshot denied by policy", "location_mismatch")
      }
      if (
        expectedServerId !== null &&
        (ctx?.app?.serverID ?? ctx?.location?.serverID ?? null) !== expectedServerId
      ) {
        return rpcError(context, "policy_denied", "Rail snapshot denied by policy", "server_mismatch")
      }
      if (
        expectedProjectCanonical !== null &&
        (ctx?.location?.project?.canonical ?? null) !== expectedProjectCanonical
      ) {
        return rpcError(context, "policy_denied", "Rail snapshot denied by policy", "server_mismatch")
      }
      if (
        expectedProjectId !== null &&
        (ctx?.location?.project?.id ?? null) !== expectedProjectId
      ) {
        return rpcError(context, "policy_denied", "Rail snapshot denied by policy", "server_mismatch")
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
        recheck.profile !== expectedProfile ||
        recheck.canonicalDir !== expectedDir ||
        recheck.policyRev !== expectedPolicyRev
      ) {
        return rpcError(context, "policy_denied", "Rail snapshot denied by policy", "policy_mismatch")
      }

      const inputCheck = validateSnapshotInput(input)
      if (!inputCheck.ok) {
        return rpcError(context, "invalid_input", "Invalid rail snapshot input", inputCheck.reason)
      }

      const projectRail = await resolveProjectRail()
      if (!projectRail) {
        return rpcError(context, "unavailable", "Rail projection unavailable", "projection_unavailable")
      }

      const ts = now()
      if (typeof ts !== "number" || !Number.isFinite(ts)) {
        return rpcError(context, "unavailable", "Invalid host clock", "invalid_clock")
      }

      const stationDescriptors = new Map()
      for (const id of recheck.stationsById.keys()) {
        const limit = recheck.manifestsById?.get(id)?.maxConcurrentWorktrees
        stationDescriptors.set(id, {
          id,
          capacity: Number.isInteger(limit) && limit >= 1 && limit <= 64 ? limit : null,
        })
      }

      if (recheck.profile === "home" && recheck.isHeadLocation === true) {
        const loadRegistrations = await resolveLoadRegistrations()
        if (typeof loadRegistrations === "function") {
          let extraRegistrations = null
          try {
            extraRegistrations = loadRegistrations({ kitchenHome, policy: recheck })
          } catch {
            extraRegistrations = null
          }
          if (Array.isArray(extraRegistrations)) {
            for (const entry of extraRegistrations) {
              const stationId = entry?.station
              if (!isSafeId(stationId) || stationDescriptors.has(stationId)) continue
              stationDescriptors.set(stationId, { id: stationId, capacity: null })
            }
          }
        }
      }

      const registeredStations = [...stationDescriptors.values()]
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .map((entry) => Object.freeze({ id: entry.id, capacity: entry.capacity }))

      let raw
      try {
        raw = await projectRail({
          pass: readOnlyPass,
          now: ts,
          settings: Object.freeze({ ...recheck.rail }),
          query: inputCheck.query,
          offset: inputCheck.offset,
          stations: Object.freeze(registeredStations),
        })
      } catch {
        return rpcError(context, "unavailable", "Rail snapshot failed", "projection_failed")
      }

      if (disposed || context?.signal?.aborted) {
        return rpcError(context, "unavailable", "Rail snapshot aborted", "aborted")
      }

      const sanitized = sanitizeSnapshotOutput(raw)
      if (!sanitized.ok) {
        return rpcError(
          context,
          "unavailable",
          "Invalid rail projection output",
          "invalid_projection_output",
        )
      }

      return sanitized.value
    },
  })

  return [
    {
      async dispose() {
        disposed = true
        if (reg && typeof reg.dispose === "function") {
          await reg.dispose()
        }
      },
    },
  ]
}
