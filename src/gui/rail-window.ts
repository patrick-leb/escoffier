import { RAIL_RPC_ID, formatFreshness, locationKey } from "./contract.ts"
import { createRailStore } from "./store.ts"
import type { LocationTarget } from "./store.ts"
import { renderKanbanPanel, renderSidebarSummary } from "./views.ts"

export interface TaskSchedulerLike {
  delay: (seconds: number, callback: () => void) => unknown
  defer: (callback: () => void) => unknown
  cancel: (handle: unknown) => void
}

export function setupRailWindow(
  ctx: any,
  ui: any,
  scheduler: TaskSchedulerLike,
  opts?: { now?: () => number },
) {
  const Server = ctx.GetService("Server")
  const Sessions = ctx.GetService("Sessions")
  const Servers = ctx.GetService("Servers")
  const Layout = ctx.GetService("Layout")
  const Store = ctx.GetService("Store")

  const changed = ctx.CreateSignal()
  const searchEditor = ctx.CreateEditor("")
  const collapsedStore = Store.Value("sidebar-collapsed", false)
  const now = opts?.now ?? (() => Date.now())

  let syncingEditor = false
  let pendingSyncKey: string | null = null
  let disposed = false

  const store = createRailStore({
    rpc: (rpcId, method, input, options) => Server.RpcAsync(rpcId, method, input, options),
    isLive: () => Boolean(Server.IsLive()),
    scheduleDelay: (seconds, cb) => scheduler.delay(seconds, cb),
    cancelTask: (handle) => scheduler.cancel(handle),
    onChanged: () => {
      if (!disposed) changed.Fire()
    },
    now,
  })

  function syncEditorText(nextText: string) {
    if (searchEditor.Text() === nextText) return
    syncingEditor = true
    try {
      searchEditor.SetText(nextText)
    } finally {
      syncingEditor = false
    }
  }

  function resolveTarget(props?: { server?: string; directory?: string }): LocationTarget {
    const routed = Sessions.Routed()
    const directory =
      (typeof props?.directory === "string" && props.directory.length > 0
        ? props.directory
        : null) ??
      (typeof routed?.directory === "string" && routed.directory.length > 0
        ? routed.directory
        : null)

    const server =
      (typeof props?.server === "string" && props.server.length > 0 ? props.server : null) ??
      (typeof routed?.serverId === "string" && routed.serverId.length > 0
        ? routed.serverId
        : null) ??
      (typeof Servers.Current() === "string" && Servers.Current().length > 0
        ? Servers.Current()
        : null)

    return { server, directory }
  }

  function applyLocation(target: LocationTarget) {
    if (disposed) return
    const state = store.selectLocation(target)
    syncEditorText(state?.query ?? "")
  }

  function scheduleLocationSyncIfNeeded(target: LocationTarget) {
    const active = store.getActiveState()
    const targetKey = target.directory ? locationKey(target.server, target.directory) : null
    const activeKey = active?.key ?? null
    if (targetKey === activeKey || pendingSyncKey === targetKey) return
    pendingSyncKey = targetKey
    scheduler.defer(() => {
      pendingSyncKey = null
      if (!disposed) applyLocation(target)
    })
  }

  const connections: Array<{ Disconnect: () => void }> = []

  connections.push(
    searchEditor.Changed.Connect((text: string) => {
      if (syncingEditor || disposed) return
      store.setQuery(text, { immediate: false })
    }),
  )

  connections.push(
    searchEditor.Submitted.Connect((text: string) => {
      if (syncingEditor || disposed) return
      store.setQuery(text, { immediate: true })
    }),
  )

  connections.push(
    Sessions.RoutedChanged.Connect(() => {
      if (disposed) return
      applyLocation(resolveTarget())
    }),
  )

  connections.push(
    Servers.Changed.Connect(() => {
      if (disposed) return
      applyLocation(resolveTarget())
    }),
  )

  connections.push(
    Server.Connected.Connect((connected: boolean) => {
      if (disposed) return
      if (connected) {
        void store.refreshActive()
      } else {
        changed.Fire()
      }
    }),
  )

  if (typeof Server.OnRpcEvent === "function") {
    const sub = Server.OnRpcEvent(RAIL_RPC_ID, "changed", (data: any) => {
      if (disposed) return
      store.notifyChanged(data)
    })
    if (typeof sub === "function") {
      connections.push({ Disconnect: sub })
    } else if (sub && typeof sub.Disconnect === "function") {
      connections.push(sub)
    }
  }

  if (ctx.FocusChanged && typeof ctx.FocusChanged.Connect === "function") {
    connections.push(
      ctx.FocusChanged.Connect((focused: boolean) => {
        if (disposed) return
        store.setFocused(Boolean(focused))
      }),
    )
  }

  if (collapsedStore.Changed && typeof collapsedStore.Changed.Connect === "function") {
    connections.push(
      collapsedStore.Changed.Connect(() => {
        if (!disposed) changed.Fire()
      }),
    )
  }

  // Initialize from current routed session if available.
  applyLocation(resolveTarget())

  ctx.AddSlot({
    id: "sidebar",
    at: "sidebar.section",
    order: 30,
    render: (view: any, props: any) => {
      const target = resolveTarget(props)
      scheduleLocationSyncIfNeeded(target)
      const state = store.getStateFor(target.server, target.directory)
      const isLive = Boolean(Server.IsLive())
      const collapsed = Boolean(collapsedStore.Get())
      const stale = store.isStale(state)
      const memoVer = `${target.server ?? ""}:${target.directory ?? ""}:${isLive}:${collapsed}:${stale}:${view.dark}:${changed.Version()}`

      return view.Memo("escoffier-rail-sidebar", memoVer, () =>
        renderSidebarSummary({
          ui,
          view,
          state,
          collapsed,
          stale,
          isLive,
          onToggleCollapsed: (nextCollapsed) => {
            collapsedStore.Set(nextCollapsed)
            changed.Fire()
          },
          onOpenPanel: () => {
            Layout.OpenPanel("rail")
          },
          onOpenStations: () => {
            applyLocation(target)
            store.setActiveTab("stations")
            Layout.OpenPanel("rail")
          },
          onOpenAutomations: () => {
            applyLocation(target)
            store.setActiveTab("automations")
            Layout.OpenPanel("rail")
          },
          onRefresh: () => {
            applyLocation(target)
            void store.refreshActive()
          },
        }),
      )
    },
  })

  ctx.AddPanel({
    id: "rail",
    title: "Escoffier Rail",
    description: "Read-only Kanban rail for Escoffier brigade orders",
    icon: "checklist",
    width: 780,
    wide: true,
    render: (view: any, props: any) => {
      if (props?.placement === "mobile") return null
      const target = resolveTarget(props)
      scheduleLocationSyncIfNeeded(target)
      const state = store.getStateFor(target.server, target.directory)
      const isLive = Boolean(Server.IsLive())
      const nowMs = now()
      const stale = store.isStale(state)
      const freshness = state?.snapshot ? formatFreshness(state.snapshot.asOf, nowMs) : ""
      const width = typeof props?.width === "number" ? Math.round(props.width) : 780
      const memoVer = `${target.server ?? ""}:${target.directory ?? ""}:${width}:${isLive}:${stale}:${freshness}:${view.dark}:${view.reducedMotion}:${searchEditor.Version()}:${changed.Version()}`

      return view.Memo("escoffier-rail-panel", memoVer, () =>
        renderKanbanPanel({
          ui,
          view,
          state,
          searchEditor,
          width,
          stale,
          isLive,
          nowMs,
          onRefresh: () => {
            applyLocation(target)
            void store.refreshActive()
          },
          onSelectMode: (mode) => {
            applyLocation(target)
            const nextQuery = mode === "history" ? "*" : ""
            syncEditorText(nextQuery)
            store.setMode(mode)
          },
          onSelectTab: (tab) => {
            applyLocation(target)
            store.setActiveTab(tab)
          },
          onSelectStationFilter: (filter) => {
            applyLocation(target)
            store.setStationFilter(filter)
          },
          onSubmitSearch: (text) => {
            applyLocation(target)
            store.setQuery(text, { immediate: true })
          },
          onClearSearch: () => {
            applyLocation(target)
            syncEditorText("")
            store.setMode("live")
          },
          onToggleCard: (cardId) => {
            store.toggleCard(cardId)
          },
          onSelectOrder: (orderId) => {
            store.selectOrder(orderId)
          },
          onCloseCompactDetail: () => {
            store.closeCompactDetail()
          },
          onToggleDoneSteps: (key) => {
            store.toggleDoneSteps(key)
          },
          onTogglePendingSteps: (key) => {
            store.togglePendingSteps(key)
          },
          onJumpToOrder: (orderId) => {
            store.jumpToOrder(orderId)
          },
          onToggleIsolateOrder: (orderId) => {
            store.toggleIsolatedOrder(orderId)
          },
          onClearIsolatedOrder: () => {
            store.setIsolatedOrder(null)
          },
          onToggleAutomation: (jobId) => {
            store.toggleAutomation(jobId)
          },
          onRequestAutomationAction: (jobId, action) => {
            store.requestAutomationAction(jobId, action)
          },
          onDismissAutomationNotice: () => {
            store.clearAutomationNotice()
          },
          onOpenOrder: (orderId) => {
            applyLocation(target)
            syncEditorText("")
            store.openOrderFromAutomation(orderId)
          },
          onSelectCompactColumn: (col) => {
            store.setCompactColumn(col)
          },
          onCopyCard: (text) => ctx.GetService("System").CopyText(text),
          onOpenUrl: (url) => {
            ctx.GetService("System").OpenExternal(url)
          },
          onPrevPage: () => {
            store.prevPage()
          },
          onNextPage: () => {
            store.nextPage()
          },
        }),
      )
    },
  })

  ctx.AddCommand({
    id: "open",
    title: "Escoffier: Toggle Rail",
    description: "Open or hide the read-only Escoffier brigade Kanban rail",
    group: "Escoffier",
    slash: { name: "rail" },
    run: () => Layout.TogglePanel("rail"),
  })

  ctx.AddCommand({
    id: "stations",
    title: "Escoffier: Open Stations",
    description: "Open the read-only Pass Stations view in Escoffier Rail",
    group: "Escoffier",
    run: () => {
      applyLocation(resolveTarget())
      store.setActiveTab("stations")
      Layout.OpenPanel("rail")
    },
  })

  ctx.AddCommand({
    id: "automations",
    title: "Escoffier: Open Automations",
    description: "Open the read-only Automations view in Escoffier Rail",
    group: "Escoffier",
    run: () => {
      applyLocation(resolveTarget())
      store.setActiveTab("automations")
      Layout.OpenPanel("rail")
    },
  })

  ctx.AddCommand({
    id: "refresh",
    title: "Escoffier: Refresh Rail",
    description: "Refresh the current workspace Escoffier Rail snapshot",
    group: "Escoffier",
    run: () => store.refreshActive(),
  })

  ctx.Disposing.Connect(() => {
    disposed = true
    for (const conn of connections) {
      conn.Disconnect()
    }
    connections.length = 0
    store.dispose()
  })

  return { store, searchEditor, collapsedStore }
}
