import {
  RAIL_PAGE_SIZE,
  RAIL_RPC_ID,
  RAIL_RPC_METHOD,
  DEFAULT_RAIL_SETTINGS,
  buildScheduleGuidance,
  buildSnapshotInput,
  clampPollIntervalSeconds,
  isSnapshotStale,
  locationKey,
  normalizeSnapshot,
  staleAfterMs,
} from "./contract.ts"
import type { RailAutomationAction, RailColumn, RailSnapshot } from "./contract.ts"

export type RailViewMode = "live" | "history" | "search"
export type RailPanelTab = "board" | "stations" | "automations"
export type StationFilter = "all" | "active" | "idle"
export type CompactColumnFilter = "all" | RailColumn

export interface AutomationNotice {
  jobId: string
  action: RailAutomationAction
  message: string
  command: string | null
  allowed: boolean
}

export interface LocationTarget {
  server: string | null
  directory: string | null
}

export interface LocationState {
  key: string
  server: string | null
  directory: string | null
  query: string
  offset: number
  fetchedQuery: string | null
  fetchedOffset: number | null
  attempt: number
  loading: boolean
  snapshot: RailSnapshot | null
  error: string | null
  lastErrorAt: number | null
  expandedCards: Set<string>
  expandedCards: Set<string>
  expandedAutomations: Set<string>
  automationNotice: AutomationNotice | null
  selectedOrderId: string | null
  compactDetailOpen: boolean
  expandedDoneSteps: Set<string>
  expandedPendingSteps: Set<string>
  compactColumn: CompactColumnFilter
  activeTab: RailPanelTab
  stationFilter: StationFilter
  isolatedOrderId: string | null
  hasFetched: boolean
}

export interface RpcResponseLike {
  ok: boolean
  status: number
  json?: unknown
  text?: string
  error?: string
}

export interface RailStoreDeps {
  rpc: (
    rpcId: string,
    method: string,
    input: { query: string; offset: number },
    options: { server?: string; directory?: string },
  ) => Promise<RpcResponseLike>
  isLive: () => boolean
  scheduleDelay: (seconds: number, cb: () => void) => unknown
  cancelTask: (handle: unknown) => void
  onChanged: () => void
  now?: () => number
  maxLocations?: number
}

const MAX_LOCATIONS_DEFAULT = 16
const SEARCH_DEBOUNCE_SECONDS = 0.25
const INVALIDATION_DEBOUNCE_SECONDS = 0.15

function createLocationState(server: string | null, directory: string | null): LocationState {
  return {
    key: locationKey(server, directory),
    server,
    directory,
    query: "",
    offset: 0,
    fetchedQuery: null,
    fetchedOffset: null,
    attempt: 0,
    loading: false,
    snapshot: null,
    error: null,
    lastErrorAt: null,
    expandedCards: new Set<string>(),
    expandedCards: new Set<string>(),
    expandedAutomations: new Set<string>(),
    automationNotice: null,
    selectedOrderId: null,
    compactDetailOpen: false,
    expandedDoneSteps: new Set<string>(),
    expandedPendingSteps: new Set<string>(),
    compactColumn: "all",
    activeTab: "board",
    stationFilter: "all",
    isolatedOrderId: null,
    hasFetched: false,
  }
}

export function hasPendingQuery(state: LocationState | null): boolean {
  if (!state) return false
  return state.fetchedQuery !== state.query || state.fetchedOffset !== state.offset
}

export function deriveMode(query: string): RailViewMode {
  const trimmed = query.trim()
  if (trimmed === "") return "live"
  if (trimmed === "*") return "history"
  return "search"
}

export function createRailStore(deps: RailStoreDeps) {
  const now = deps.now ?? (() => Date.now())
  const maxLocations = deps.maxLocations ?? MAX_LOCATIONS_DEFAULT

  const locations = new Map<string, LocationState>()
  let activeKey: string | null = null
  let pollHandle: unknown = null
  let debounceHandle: unknown = null
  let invalidationHandle: unknown = null
  let refetchAfterCurrent = false
  let focused = true
  let disposed = false

  function cancelPoll() {
    if (pollHandle !== null) {
      deps.cancelTask(pollHandle)
      pollHandle = null
    }
  }

  function cancelDebounce() {
    if (debounceHandle !== null) {
      deps.cancelTask(debounceHandle)
      debounceHandle = null
    }
  }

  function cancelInvalidation() {
    if (invalidationHandle !== null) {
      deps.cancelTask(invalidationHandle)
      invalidationHandle = null
    }
    refetchAfterCurrent = false
  }

  function touchLocation(state: LocationState) {
    locations.delete(state.key)
    locations.set(state.key, state)
    while (locations.size > maxLocations) {
      const oldestKey = locations.keys().next().value
      if (oldestKey === undefined || oldestKey === activeKey) break
      locations.delete(oldestKey)
    }
  }

  function getOrCreate(server: string | null, directory: string | null): LocationState {
    const key = locationKey(server, directory)
    const existing = locations.get(key)
    if (existing) {
      touchLocation(existing)
      return existing
    }
    const created = createLocationState(server, directory)
    touchLocation(created)
    return created
  }

  function getActiveState(): LocationState | null {
    if (!activeKey) return null
    return locations.get(activeKey) ?? null
  }

  // Nothing polls while the window is blurred or a request hangs, so a panel with a spinner
  // must be redrawn once when its data goes stale, or it would keep turning on old news.
  function scheduleStaleRedraw(state: LocationState) {
    if (disposed || pollHandle !== null || activeKey !== state.key || !state.snapshot) return
    const { asOf, settings, cards } = state.snapshot
    if (!cards.some((c) => c.nodes.some((n) => n.progress?.activity?.state === "active"))) return
    const seconds = (asOf + staleAfterMs(settings.autoRefreshSeconds) - now()) / 1000 + 1
    if (seconds <= 0) return
    pollHandle = deps.scheduleDelay(seconds, () => {
      pollHandle = null
      if (!disposed) deps.onChanged()
    })
  }

  function scheduleNextPoll(state: LocationState) {
    if (!focused) scheduleStaleRedraw(state)
    if (disposed || !focused || activeKey !== state.key || !state.directory) return
    cancelPoll()

    const seconds = clampPollIntervalSeconds(
      state.snapshot?.settings.autoRefreshSeconds ?? DEFAULT_RAIL_SETTINGS.autoRefreshSeconds,
    )
    if (seconds === null) {
      scheduleStaleRedraw(state)
      return
    }

    const targetKey = state.key
    pollHandle = deps.scheduleDelay(seconds, () => {
      pollHandle = null
      if (disposed || !focused || activeKey !== targetKey) return
      const current = locations.get(targetKey)
      if (!current || !current.directory) return
      void fetchLocation(current)
    })
  }

  function settle(state: LocationState, targetKey: string) {
    scheduleNextPoll(state)
    if (refetchAfterCurrent && activeKey === targetKey && focused && state.directory) {
      refetchAfterCurrent = false
      notifyChanged()
    }
  }

  async function fetchLocation(state: LocationState): Promise<void> {
    if (disposed || !state.directory) return

    const targetKey = state.key
    const attempt = state.attempt + 1
    state.attempt = attempt

    if (!deps.isLive()) {
      state.loading = false
      state.error = "Server offline"
      state.lastErrorAt = now()
      state.hasFetched = true
      deps.onChanged()
      scheduleNextPoll(state)
      return
    }

    state.loading = true
    deps.onChanged()
    scheduleStaleRedraw(state)

    const input = buildSnapshotInput(state.query, state.offset)
    const reqQuery = input.query
    const reqOffset = input.offset
    const options: { server?: string; directory?: string } = {
      directory: state.directory,
    }
    if (state.server) {
      options.server = state.server
    }

    let res: RpcResponseLike
    try {
      res = await deps.rpc(RAIL_RPC_ID, RAIL_RPC_METHOD, input, options)
    } catch (err) {
      if (
        disposed ||
        state.attempt !== attempt ||
        locations.get(targetKey) !== state ||
        state.query !== reqQuery ||
        state.offset !== reqOffset
      ) {
        return
      }
      state.loading = false
      state.error = err instanceof Error ? err.message : "Failed to load rail snapshot"
      state.lastErrorAt = now()
      state.hasFetched = true
      deps.onChanged()
      settle(state, targetKey)
      return
    }

    if (
      disposed ||
      state.attempt !== attempt ||
      locations.get(targetKey) !== state ||
      state.query !== reqQuery ||
      state.offset !== reqOffset
    ) {
      return
    }

    state.loading = false
    state.hasFetched = true

    if (!res.ok) {
      state.error = res.error || `Request failed (${res.status || "network"})`
      state.lastErrorAt = now()
      deps.onChanged()
      settle(state, targetKey)
      return
    }

    const payload =
      res.json && typeof res.json === "object" && !Array.isArray(res.json) && "output" in res.json
        ? (res.json as Record<string, unknown>).output
        : res.json
    const normalized = normalizeSnapshot(payload)
    if (!normalized.ok) {
      state.error = normalized.error
      state.lastErrorAt = now()
      deps.onChanged()
      settle(state, targetKey)
      return
    }

    const snap = normalized.snapshot
    // If current offset is past total, clamp cleanly to last valid page.
    if (state.offset > 0 && snap.cards.length === 0 && snap.total > 0) {
      const lastPageOffset = Math.max(0, Math.floor((snap.total - 1) / RAIL_PAGE_SIZE) * RAIL_PAGE_SIZE)
      if (lastPageOffset !== state.offset) {
        state.offset = lastPageOffset
        void fetchLocation(state)
        return
      }
    }

    state.snapshot = snap
    state.fetchedQuery = reqQuery
    state.fetchedOffset = reqOffset
    state.error = null
    state.lastErrorAt = null
    deps.onChanged()
    settle(state, targetKey)
  }

  function selectLocation(target: LocationTarget): LocationState | null {
    if (disposed) return null
    const server = target.server && target.server.length > 0 ? target.server : null
    const directory = target.directory && target.directory.length > 0 ? target.directory : null

    if (!directory) {
      if (activeKey !== null) {
        activeKey = null
        cancelPoll()
        cancelDebounce()
        cancelInvalidation()
        deps.onChanged()
      }
      return null
    }

    const nextKey = locationKey(server, directory)
    const changedLocation = activeKey !== nextKey
    const state = getOrCreate(server, directory)
    activeKey = nextKey

    if (changedLocation) {
      state.isolatedOrderId = null
      state.compactDetailOpen = false
      cancelPoll()
      cancelDebounce()
      cancelInvalidation()
      deps.onChanged()
    }

    if (!state.hasFetched && !state.loading) {
      void fetchLocation(state)
    } else if (changedLocation) {
      const autoRefresh =
        state.snapshot?.settings.autoRefreshSeconds ?? DEFAULT_RAIL_SETTINGS.autoRefreshSeconds
      if (
        hasPendingQuery(state) ||
        (state.snapshot && isSnapshotStale(state.snapshot.asOf, autoRefresh, now()))
      ) {
        void fetchLocation(state)
      } else {
        scheduleNextPoll(state)
      }
    }

    return state
  }

  function refreshActive(): Promise<void> {
    if (disposed) return Promise.resolve()
    const state = getActiveState()
    if (!state || !state.directory) return Promise.resolve()
    cancelDebounce()
    cancelInvalidation()
    return fetchLocation(state)
  }

  function notifyChanged(_event?: { profile?: string; rev?: number | null }) {
    if (disposed || !focused) return
    const state = getActiveState()
    if (!state || !state.directory) return
    if (state.loading) {
      refetchAfterCurrent = true
      return
    }
    if (invalidationHandle !== null) return
    const targetKey = state.key
    invalidationHandle = deps.scheduleDelay(INVALIDATION_DEBOUNCE_SECONDS, () => {
      invalidationHandle = null
      if (disposed || !focused || activeKey !== targetKey) return
      const current = locations.get(targetKey)
      if (!current || !current.directory) return
      if (current.loading) {
        refetchAfterCurrent = true
        return
      }
      void fetchLocation(current)
    })
  }

  function setQuery(query: string, opts?: { immediate?: boolean }) {
    if (disposed) return
    const state = getActiveState()
    if (!state || !state.directory) return

    const nextQuery = typeof query === "string" ? query : ""
    if (state.query === nextQuery && !opts?.immediate) return

    state.query = nextQuery
    state.offset = 0
    state.attempt += 1
    state.loading = false
    state.error = null
    state.compactDetailOpen = false
    cancelDebounce()
    deps.onChanged()

    if (opts?.immediate) {
      void fetchLocation(state)
      return
    }

    const targetKey = state.key
    debounceHandle = deps.scheduleDelay(SEARCH_DEBOUNCE_SECONDS, () => {
      debounceHandle = null
      if (disposed || activeKey !== targetKey) return
      const current = locations.get(targetKey)
      if (!current || !current.directory) return
      void fetchLocation(current)
    })
  }

  function setMode(mode: "live" | "history") {
    const query = mode === "history" ? "*" : ""
    setQuery(query, { immediate: true })
  }

  function goToOffset(nextOffset: number) {
    if (disposed) return
    const state = getActiveState()
    if (!state || !state.directory) return
    const safeOffset = Math.max(0, Math.floor(nextOffset))
    if (safeOffset === state.offset) return
    state.offset = safeOffset
    cancelDebounce()
    deps.onChanged()
    void fetchLocation(state)
  }

  function nextPage() {
    const state = getActiveState()
    if (!state || !state.snapshot) return
    const next = state.offset + RAIL_PAGE_SIZE
    if (next >= state.snapshot.total) return
    goToOffset(next)
  }

  function prevPage() {
    const state = getActiveState()
    if (!state) return
    if (state.offset <= 0) return
    goToOffset(Math.max(0, state.offset - RAIL_PAGE_SIZE))
  }

  function toggleCard(cardId: string) {
    if (disposed) return
    const state = getActiveState()
    if (!state) return
    if (state.expandedCards.has(cardId)) {
      state.expandedCards.delete(cardId)
    } else {
      state.expandedCards.add(cardId)
    }
    deps.onChanged()
  }

  function selectOrder(orderId: string | null) {
    if (disposed) return
    const state = getActiveState()
    if (!state) return
    const next = typeof orderId === "string" && orderId.length > 0 ? orderId : null
    state.selectedOrderId = next
    state.compactDetailOpen = Boolean(next)
    deps.onChanged()
  }

  function closeCompactDetail() {
    if (disposed) return
    const state = getActiveState()
    if (!state || !state.compactDetailOpen) return
    state.compactDetailOpen = false
    deps.onChanged()
  }

  function toggleDoneSteps(key: string) {
    if (disposed) return
    const state = getActiveState()
    if (!state) return
    if (state.expandedDoneSteps.has(key)) {
      state.expandedDoneSteps.delete(key)
    } else {
      state.expandedDoneSteps.add(key)
    }
    deps.onChanged()
  }

  function togglePendingSteps(key: string) {
    if (disposed) return
    const state = getActiveState()
    if (!state) return
    if (state.expandedPendingSteps.has(key)) {
      state.expandedPendingSteps.delete(key)
    } else {
      state.expandedPendingSteps.add(key)
    }
    deps.onChanged()
  }

  function jumpToOrder(orderId: string) {
    if (disposed) return
    const state = getActiveState()
    if (!state || !orderId) return
    state.activeTab = "board"
    state.selectedOrderId = orderId
    state.compactDetailOpen = true
    deps.onChanged()
  }

  function setCompactColumn(col: CompactColumnFilter) {
    if (disposed) return
    const state = getActiveState()
    if (!state || state.compactColumn === col) return
    state.compactColumn = col
    deps.onChanged()
  }

  function setActiveTab(tab: RailPanelTab) {
    if (disposed) return
    const state = getActiveState()
    if (!state || state.activeTab === tab) return
    state.activeTab = tab
    deps.onChanged()
  }

  function setStationFilter(filter: StationFilter) {
    if (disposed) return
    const state = getActiveState()
    if (!state || state.stationFilter === filter) return
    state.stationFilter = filter
    deps.onChanged()
  }

  function setIsolatedOrder(orderId: string | null) {
    if (disposed) return
    const state = getActiveState()
    if (!state) return
    const next = typeof orderId === "string" && orderId.length > 0 ? orderId : null
    if (state.isolatedOrderId === next) return
    state.isolatedOrderId = next
    deps.onChanged()
  }

  function toggleIsolatedOrder(orderId: string) {
    if (disposed) return
    const state = getActiveState()
    if (!state) return
    const next = state.isolatedOrderId === orderId ? null : orderId
    setIsolatedOrder(next)
  }

  function toggleAutomation(jobId: string) {
    if (disposed) return
    const state = getActiveState()
    if (!state) return
    if (state.expandedAutomations.has(jobId)) {
      state.expandedAutomations.delete(jobId)
    } else {
      state.expandedAutomations.add(jobId)
    }
    deps.onChanged()
  }

  function requestAutomationAction(jobId: string, action: RailAutomationAction) {
    if (disposed) return
    const state = getActiveState()
    if (!state) return
    const auto = state.snapshot?.automations?.find((a) => a.jobId === jobId) ?? null
    if (!auto) return
    const guidance = buildScheduleGuidance(jobId, action, auto.controls)
    state.automationNotice = {
      jobId,
      action,
      message: guidance.message,
      command: guidance.command,
      allowed: guidance.allowed,
    }
    deps.onChanged()
  }

  function clearAutomationNotice() {
    if (disposed) return
    const state = getActiveState()
    if (!state || state.automationNotice === null) return
    state.automationNotice = null
    deps.onChanged()
  }

  function openOrderFromAutomation(orderId: string) {
    if (disposed) return
    const state = getActiveState()
    if (!state || typeof orderId !== "string" || orderId.length === 0) return
    state.activeTab = "board"
    state.isolatedOrderId = orderId
    if (state.query !== "") {
      if (state.directory) {
        setQuery("", { immediate: true })
        return
      }
      state.query = ""
      state.offset = 0
    }
    deps.onChanged()
  }

  function setFocused(isFocused: boolean) {
    if (disposed) return
    const wasFocused = focused
    focused = isFocused
    const state = getActiveState()
    if (!focused) {
      cancelPoll()
      cancelInvalidation()
      if (state) scheduleStaleRedraw(state)
      return
    }
    if (!state || !state.directory) return
    const autoRefresh =
      state.snapshot?.settings.autoRefreshSeconds ?? DEFAULT_RAIL_SETTINGS.autoRefreshSeconds
    if (
      (!wasFocused && !state.loading) ||
      !state.hasFetched ||
      hasPendingQuery(state) ||
      state.error !== null ||
      (state.snapshot && isSnapshotStale(state.snapshot.asOf, autoRefresh, now()))
    ) {
      void fetchLocation(state)
    } else {
      scheduleNextPoll(state)
    }
  }

  function getStateFor(server: string | null, directory: string | null): LocationState | null {
    if (!directory) return null
    return locations.get(locationKey(server, directory)) ?? null
  }

  function isStale(state: LocationState | null): boolean {
    if (!state || !state.snapshot) return false
    if (!deps.isLive() || state.error !== null) return true
    if (state.activeTab === "board" && hasPendingQuery(state)) return true
    return isSnapshotStale(state.snapshot.asOf, state.snapshot.settings.autoRefreshSeconds, now())
  }

  function dispose() {
    if (disposed) return
    disposed = true
    cancelPoll()
    cancelDebounce()
    cancelInvalidation()
    locations.clear()
    activeKey = null
  }

  return {
    selectLocation,
    getActiveState,
    getStateFor,
    refreshActive,
    notifyChanged,
    setQuery,
    setMode,
    goToOffset,
    nextPage,
    prevPage,
    toggleCard,
    selectOrder,
    closeCompactDetail,
    toggleDoneSteps,
    togglePendingSteps,
    jumpToOrder,
    setCompactColumn,
    setActiveTab,
    setStationFilter,
    setIsolatedOrder,
    toggleIsolatedOrder,
    toggleAutomation,
    requestAutomationAction,
    clearAutomationNotice,
    openOrderFromAutomation,
    setFocused,
    isStale,
    dispose,
  }
}

export type RailStore = ReturnType<typeof createRailStore>
