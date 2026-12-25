import {
  RAIL_MAX_QUERY_LENGTH,
  RAIL_PAGE_SIZE,
  RAIL_STATION_FILTERS,
  RAIL_VIEWS,
  buildScheduleGuidance,
  clampAutomationIndex,
  clampSelection,
  clampStationIndex,
  createInitialSelection,
  flattenCardsToTaskItems,
  formatRpcError,
  getPaginationInfo,
  getQueryMode,
  getSelectedCard,
  groupItemsByLane,
  moveAutomationIndex,
  moveSelection,
  moveStationIndex,
  normalizeSnapshot,
  selectCardById,
} from "./model.js"

function isAbortError(error) {
  if (!error) return false
  if (error.name === "AbortError") return true
  if (typeof error.code === "string" && error.code === "ABORT_ERR") return true
  return false
}

export function createRailController({
  rpcClient,
  location,
  pageSize = RAIL_PAGE_SIZE,
  now = () => Date.now(),
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
} = {}) {
  const listeners = new Set()
  let timer = null
  let activeAbort = null
  let requestSeq = 0

  let state = {
    loading: false,
    refreshing: false,
    error: null,
    snapshot: null,
    lastSuccessAt: null,
    query: "",
    offset: 0,
    isolatedOrderId: null,
    view: "board",
    stationFilter: "all",
    stationIndex: 0,
    automationIndex: 0,
    automationNotice: null,
    selection: createInitialSelection(),
    disposed: false,
  }

  function groupedForState(snapshot, query, isolatedOrderId) {
    const flattened = flattenCardsToTaskItems(snapshot?.cards ?? [])
    const visible = getQueryMode(query) !== "live" ? flattened.items : flattened.items.filter((item) => !item.dismissed && item.phase !== "replaced")
    const displayed = isolatedOrderId
      ? visible.filter((item) => item.orderId === isolatedOrderId)
      : visible
    return groupItemsByLane(displayed)
  }

  function emit() {
    for (const listener of listeners) {
      try {
        listener(state)
      } catch {
        // Isolate subscriber errors so controller stays healthy
      }
    }
  }

  function updateState(patch) {
    state = { ...state, ...patch }
    emit()
  }

  function clearTimer() {
    if (timer !== null) {
      clearTimeoutFn(timer)
      timer = null
    }
  }

  function abortInFlight() {
    if (activeAbort) {
      try {
        activeAbort.abort()
      } catch {
        // Ignore abort errors
      }
      activeAbort = null
    }
  }

  function scheduleAutoRefresh() {
    clearTimer()
    if (state.disposed) return
    const seconds = state.snapshot?.settings?.autoRefreshSeconds
    if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) {
      return
    }
    const delayMs = Math.max(1000, Math.round(seconds * 1000))
    timer = setTimeoutFn(() => {
      timer = null
      if (state.disposed) return
      if (activeAbort) {
        // Skip overlapping auto-refresh; the active fetch will reschedule when it settles
        return
      }
      void fetchSnapshot({ background: true })
    }, delayMs)
    if (timer && typeof timer.unref === "function") {
      timer.unref()
    }
  }

  async function fetchSnapshot({ background = false } = {}) {
    if (state.disposed) return null
    if (!rpcClient || typeof rpcClient.snapshot !== "function") {
      updateState({
        loading: false,
        refreshing: false,
        error: "Escoffier Rail RPC client is unavailable",
      })
      return null
    }

    clearTimer()
    abortInFlight()

    const seq = ++requestSeq
    const controller = new AbortController()
    activeAbort = controller

    const hasSnapshot = state.snapshot !== null
    updateState({
      loading: !hasSnapshot || !background,
      refreshing: hasSnapshot,
      error: background ? state.error : null,
    })

    const requestInput = {
      query: state.query,
      offset: state.offset,
    }
    const callOptions = {
      signal: controller.signal,
      ...(location !== undefined ? { location } : {}),
    }

    try {
      const raw = await rpcClient.snapshot(requestInput, callOptions)
      if (state.disposed || seq !== requestSeq || controller.signal.aborted) {
        return null
      }
      activeAbort = null
      const snapshot = normalizeSnapshot(raw)
      const grouped = groupedForState(snapshot, state.query, state.isolatedOrderId)
      const nextSelection = clampSelection(grouped, state.selection)
      const nextStationIndex = clampStationIndex(
        snapshot.stations ?? [],
        state.stationFilter,
        state.stationIndex,
      )
      const nextAutomationIndex = clampAutomationIndex(
        snapshot.automations ?? [],
        state.automationIndex,
      )
      updateState({
        loading: false,
        refreshing: false,
        error: null,
        snapshot,
        lastSuccessAt: now(),
        selection: nextSelection,
        stationIndex: nextStationIndex,
        automationIndex: nextAutomationIndex,
      })
      scheduleAutoRefresh()
      return snapshot
    } catch (error) {
      if (state.disposed || seq !== requestSeq || controller.signal.aborted || isAbortError(error)) {
        return null
      }
      activeAbort = null
      updateState({
        loading: false,
        refreshing: false,
        error: formatRpcError(error),
      })
      scheduleAutoRefresh()
      return null
    }
  }

  return {
    getState() {
      return state
    },

    subscribe(listener) {
      if (typeof listener !== "function") return () => {}
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },

    refresh() {
      return fetchSnapshot({ background: state.snapshot !== null })
    },

    setQuery(nextQuery) {
      if (state.disposed) return Promise.resolve(null)
      const normalized =
        typeof nextQuery === "string" ? nextQuery.trim().slice(0, RAIL_MAX_QUERY_LENGTH) : ""
      const selection = { ...state.selection, index: 0, detailCardId: null }
      updateState({ query: normalized, offset: 0, selection })
      return fetchSnapshot({ background: false })
    },

    toggleHistory() {
      const nextQuery = state.query === "*" ? "" : "*"
      return this.setQuery(nextQuery)
    },

    clearQuery() {
      if (state.isolatedOrderId) {
        this.clearIsolatedOrder()
        return Promise.resolve(state.snapshot)
      }
      if (state.query === "" && state.offset === 0) {
        return this.refresh()
      }
      return this.setQuery("")
    },

    setIsolatedOrder(orderId) {
      if (state.disposed) return state.isolatedOrderId
      const next = typeof orderId === "string" && orderId.length > 0 ? orderId : null
      if (next === state.isolatedOrderId) return state.isolatedOrderId
      const grouped = groupedForState(state.snapshot, state.query, next)
      const nextSelection = clampSelection(grouped, { ...state.selection, index: 0 })
      updateState({ isolatedOrderId: next, selection: nextSelection })
      return next
    },

    toggleIsolatedOrder(orderId) {
      const next = state.isolatedOrderId === orderId ? null : orderId
      return this.setIsolatedOrder(next)
    },

    toggleIsolateSelected() {
      const grouped = groupedForState(state.snapshot, state.query, state.isolatedOrderId)
      const selected = getSelectedCard(grouped, state.selection)
      const targetId = selected?.orderId ?? state.isolatedOrderId
      if (!targetId) return null
      return this.toggleIsolatedOrder(targetId)
    },

    clearIsolatedOrder() {
      return this.setIsolatedOrder(null)
    },

    setOffset(nextOffset) {
      if (state.disposed) return Promise.resolve(null)
      const safe =
        typeof nextOffset === "number" && Number.isFinite(nextOffset)
          ? Math.max(0, Math.trunc(nextOffset))
          : 0
      if (safe === state.offset) return Promise.resolve(state.snapshot)
      const selection = { ...state.selection, index: 0, detailCardId: null }
      updateState({ offset: safe, selection })
      return fetchSnapshot({ background: false })
    },

    nextPage() {
      if (state.disposed || !state.snapshot) return Promise.resolve(null)
      const paging = getPaginationInfo(
        state.offset,
        state.snapshot.total,
        state.snapshot.cards.length,
        pageSize,
      )
      if (!paging.hasNext) return Promise.resolve(state.snapshot)
      return this.setOffset(paging.nextOffset)
    },

    prevPage() {
      if (state.disposed) return Promise.resolve(null)
      const paging = getPaginationInfo(
        state.offset,
        state.snapshot?.total ?? 0,
        state.snapshot?.cards?.length ?? 0,
        pageSize,
      )
      if (!paging.hasPrev) return Promise.resolve(state.snapshot)
      return this.setOffset(paging.prevOffset)
    },

    navigate(action) {
      if (state.disposed) return state.selection
      const grouped = groupedForState(state.snapshot, state.query, state.isolatedOrderId)
      const nextSelection = moveSelection(grouped, state.selection, action)
      if (
        nextSelection.column !== state.selection.column ||
        nextSelection.index !== state.selection.index ||
        nextSelection.detailCardId !== state.selection.detailCardId
      ) {
        updateState({ selection: nextSelection })
      }
      return nextSelection
    },

    selectCard(cardId, options = {}) {
      if (state.disposed) return state.selection
      const grouped = groupedForState(state.snapshot, state.query, state.isolatedOrderId)
      const nextSelection = selectCardById(grouped, state.selection, cardId, options)
      if (
        nextSelection.column !== state.selection.column ||
        nextSelection.index !== state.selection.index ||
        nextSelection.detailCardId !== state.selection.detailCardId
      ) {
        updateState({ selection: nextSelection })
      }
      return nextSelection
    },

    setView(nextView) {
      if (state.disposed) return state.view
      const target = RAIL_VIEWS.includes(nextView) ? nextView : "board"
      if (target === state.view) return state.view
      const nextSelection =
        target !== "board" && state.selection.detailCardId
          ? { ...state.selection, detailCardId: null }
          : state.selection
      const nextStationIndex = clampStationIndex(
        state.snapshot?.stations ?? [],
        state.stationFilter,
        state.stationIndex,
      )
      const nextAutomationIndex = clampAutomationIndex(
        state.snapshot?.automations ?? [],
        state.automationIndex,
      )
      updateState({
        view: target,
        selection: nextSelection,
        stationIndex: nextStationIndex,
        automationIndex: nextAutomationIndex,
      })
      return target
    },

    toggleView() {
      const idx = RAIL_VIEWS.indexOf(state.view)
      const next = RAIL_VIEWS[(idx + 1) % RAIL_VIEWS.length]
      return this.setView(next)
    },

    navigateAutomation(action) {
      if (state.disposed) return state.automationIndex
      const nextIndex = moveAutomationIndex(
        state.snapshot?.automations ?? [],
        state.automationIndex,
        action,
      )
      if (nextIndex !== state.automationIndex) {
        updateState({ automationIndex: nextIndex })
      }
      return nextIndex
    },

    requestAutomationAction(jobId, action) {
      if (state.disposed) return null
      const auto = (state.snapshot?.automations ?? []).find((a) => a.jobId === jobId) ?? null
      if (!auto) return null
      const guidance = buildScheduleGuidance(jobId, action, auto.controls)
      const notice = {
        jobId,
        action,
        message: guidance.message,
        command: guidance.command,
        allowed: guidance.allowed,
      }
      updateState({ automationNotice: notice })
      return notice
    },

    clearAutomationNotice() {
      if (state.disposed || state.automationNotice === null) return
      updateState({ automationNotice: null })
    },

    openOrderFromAutomation(orderId) {
      if (state.disposed || typeof orderId !== "string" || orderId.length === 0) return null
      const clearSearch = state.query !== ""
      const nextQuery = clearSearch ? "" : state.query
      const grouped = groupedForState(state.snapshot, nextQuery, orderId)
      const nextSelection = clampSelection(grouped, { ...state.selection, index: 0, detailCardId: null })
      updateState({
        view: "board",
        isolatedOrderId: orderId,
        selection: nextSelection,
      })
      if (clearSearch) {
        void this.setQuery("")
      }
      return orderId
    },

    setStationFilter(nextFilter) {
      if (state.disposed) return state.stationFilter
      const target = RAIL_STATION_FILTERS.includes(nextFilter) ? nextFilter : "all"
      if (target === state.stationFilter) return state.stationFilter
      updateState({
        stationFilter: target,
        stationIndex: 0,
      })
      return target
    },

    cycleStationFilter() {
      const idx = RAIL_STATION_FILTERS.indexOf(state.stationFilter)
      const next = RAIL_STATION_FILTERS[(idx + 1) % RAIL_STATION_FILTERS.length]
      return this.setStationFilter(next)
    },

    navigateStation(action) {
      if (state.disposed) return state.stationIndex
      const nextIndex = moveStationIndex(
        state.snapshot?.stations ?? [],
        state.stationFilter,
        state.stationIndex,
        action,
      )
      if (nextIndex !== state.stationIndex) {
        updateState({ stationIndex: nextIndex })
      }
      return nextIndex
    },

    dispose() {
      if (state.disposed) return
      clearTimer()
      abortInFlight()
      state = { ...state, disposed: true, loading: false, refreshing: false }
      listeners.clear()
    },
  }
}
