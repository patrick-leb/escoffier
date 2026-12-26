import {
  DEFAULT_RAIL_SETTINGS,
  RAIL_MAX_STATIONS,
  RAIL_PAGE_SIZE,
  RAIL_QUIET_MS,
  clampPollIntervalSeconds,
  deriveAutomationStatus,
  filterStations,
  flattenCardsToTaskItems,
  formatCadence,
  formatElapsed,
  formatFreshness,
  formatHoldReason,
  formatOrderUpdated,
  formatPrStatusLabel,
  formatSkipBreakdown,
  formatTimestampLabel,
  isQuietAssignment,
  isSafeGitHubIssueUrl,
  isSupervisorAttentionNeeded,
  summarizeAutomations,
  summarizeStations,
  workspaceLabel,
} from "./contract.ts"
import type {
  RailAssignmentStatus,
  RailAutomation,
  RailAutomationAction,
  RailAutomationStatus,
  RailCard,
  RailColumn,
  RailDecision,
  RailOrderSummary,
  RailProgress,
  RailSettings,
  RailStation,
  RailStationAssignment,
  RailStationStatus,
  RailSupervisor,
  RailTaskItem,
} from "./contract.ts"
import { deriveMode, hasPendingQuery } from "./store.ts"
import type {
  CompactColumnFilter,
  LocationState,
  RailPanelTab,
  StationFilter,
} from "./store.ts"

const LOAD_FAILURE = "Rail could not load the latest data. Try refreshing the board."

type TriageBucket = "needs_you" | "handling" | "cooking" | "queued" | "served"

const TRIAGE_BUCKETS: readonly TriageBucket[] = ["needs_you", "handling", "cooking", "queued", "served"]

const TRIAGE_META: Record<TriageBucket, { title: string; titleColor: string }> = {
  handling: { title: "Head Chef handling", titleColor: "text-weak" },
  needs_you: { title: "Needs You", titleColor: "status-danger" },
  cooking: { title: "Cooking", titleColor: "text-strong" },
  queued: { title: "Queued", titleColor: "text-weak" },
  served: { title: "Served", titleColor: "text-weak" },
}

interface OrderViewModel {
  card: RailCard
  tasks: RailTaskItem[]
  summary: RailOrderSummary
  bucket: TriageBucket
  title: string
  listSubtitle: string
  stageLabel: string
  quietState: string | null
  activeAgents: number
}

const STATION_STATUS_META: Record<
  RailStationStatus,
  {
    label: string
    icon: string
    badge: BadgeTone
    iconColor: string
    borderColor: string
    medallionFill: string
    dotColor: string
  }
> = {
  cooking: {
    label: "Cooking",
    icon: "clock",
    badge: "accent",
    iconColor: "accent",
    borderColor: "accent",
    medallionFill: "surface-2",
    dotColor: "accent",
  },
  idle: {
    label: "Pass idle",
    icon: "circle-check",
    badge: "subtle",
    iconColor: "icon-weak",
    borderColor: "border-weak",
    medallionFill: "bg-weak",
    dotColor: "icon-weak",
  },
  queued: {
    label: "Queued",
    icon: "checklist",
    badge: "neutral",
    iconColor: "icon-base",
    borderColor: "border-weak",
    medallionFill: "surface-2",
    dotColor: "icon-base",
  },
  held: {
    label: "Held",
    icon: "warning",
    badge: "warning",
    iconColor: "status-warning",
    borderColor: "status-warning",
    medallionFill: "status-warning-bg",
    dotColor: "status-warning",
  },
  blocked: {
    label: "Blocked",
    icon: "circle-exclamation",
    badge: "danger",
    iconColor: "status-danger",
    borderColor: "status-danger",
    medallionFill: "status-danger-bg",
    dotColor: "status-danger",
  },
}

const ASSIGNMENT_STATUS_META: Record<
  RailAssignmentStatus,
  { label: string; badge: BadgeTone; dotColor: string }
> = {
  running: { label: "Cooking", badge: "accent", dotColor: "accent" },
  leased: { label: "Leased", badge: "accent", dotColor: "accent" },
  reserved: { label: "Waiting for a cook", badge: "neutral", dotColor: "icon-weak" },
  held: { label: "Held", badge: "warning", dotColor: "status-warning" },
  uncertain: { label: "Uncertain", badge: "warning", dotColor: "status-warning" },
  failed: { label: "Failed", badge: "danger", dotColor: "status-danger" },
}

export function stationStatusBadgeVariant(status: RailStationStatus): BadgeTone {
  return STATION_STATUS_META[status]?.badge ?? "neutral"
}

const COMPACT_WIDTH_BREAKPOINT = 660

const TEXT_TITLE = Object.freeze({ size: 13, weight: "semibold" as const, color: "text-strong" as const })
const TEXT_SUBTLE = Object.freeze({ size: 11, color: "text-weak" as const })
const TEXT_MUTED = Object.freeze({ size: 11, color: "text-weaker" as const })
const TEXT_COUNT = Object.freeze({
  size: 14,
  weight: "semibold" as const,
  color: "text-strong" as const,
  tabular: true,
})

const ROW_CENTER = Object.freeze({ align: "center" as const, gap: 6 })
const ROW_WRAP = Object.freeze({ wrap: true, align: "center" as const, gap: 4 })

export type BadgeTone = "neutral" | "accent" | "subtle" | "warning" | "danger" | "success"

export function stageBadgeVariant(stage: string, column: RailColumn): BadgeTone {
  const s = stage.toLowerCase()
  if (s.includes("parked") || s.includes("cancel") || s.includes("dismiss") || s.includes("replaced")) return "neutral"
  if (s.includes("fail") || s.includes("error") || s.includes("block") || s.includes("reject")) {
    return "danger"
  }
  if (s.includes("approv") || s.includes("hold") || s.includes("wait") || s.includes("review") || s.includes("no news")) {
    return "warning"
  }
  if (s.includes("done") || s.includes("served") || s.includes("merg") || s.includes("complete")) {
    return "success"
  }
  if (column === "cooking") return "accent"
  if (column === "served") return "success"
  return "subtle"
}

export function nodeStateBadgeVariant(state: string): BadgeTone {
  const s = state.toLowerCase()
  if (s.includes("fail") || s.includes("error") || s.includes("block") || s.includes("reject")) {
    return "danger"
  }
  if (s.includes("approv") || s.includes("wait") || s.includes("hold") || s.includes("uncertain") || s.includes("no news")) {
    return "warning"
  }
  if (s.includes("done") || s.includes("complete") || s.includes("pass") || s.includes("served")) {
    return "success"
  }
  if (s.includes("run") || s.includes("active") || s.includes("cook") || s.includes("lease")) {
    return "accent"
  }
  return "neutral"
}

export interface SidebarViewInput {
  ui: any
  view: any
  state: LocationState | null
  collapsed: boolean
  stale: boolean
  isLive: boolean
  onToggleCollapsed: (nextCollapsed: boolean) => void
  onOpenPanel: () => void
  onOpenStations?: () => void
  onOpenAutomations?: () => void
  onRefresh: () => void
}

export function renderSidebarSummary(input: SidebarViewInput): any {
  const { ui, view, state, collapsed, stale, isLive } = input
  const rawSnapshot = state?.snapshot ?? null
  const pendingQuery = hasPendingQuery(state)
  const snapshot = rawSnapshot && !pendingQuery ? rawSnapshot : null
  const settings = snapshot?.settings ?? DEFAULT_RAIL_SETTINGS
  const mode = deriveMode(state?.query ?? "")
  const isFiltered = mode !== "live"
  const isPaginated = Boolean(
    snapshot && (snapshot.total > snapshot.cards.length || (state?.offset ?? 0) > 0),
  )

  const approvalCount = snapshot
    ? snapshot.cards.filter((c) => c.needsApproval).length
    : 0
  const blockedCount = snapshot
    ? snapshot.cards.filter((c) => c.blocked).length
    : 0

  const flattened = snapshot ? flattenCardsToTaskItems(snapshot.cards) : null
  const sidebarItems = flattened
    ? mode === "live"
      ? flattened.items.filter((item) => !item.dismissed && item.phase !== "replaced")
      : flattened.items
    : []
  const sidebarCounts = snapshot
    ? isPaginated
      ? snapshot.counts
      : {
          orders: sidebarItems.filter((item) => item.lane === "orders").length,
          cooking: sidebarItems.filter((item) => item.lane === "cooking").length,
          served: sidebarItems.filter((item) => item.lane === "served").length,
        }
    : null

  const headerTitle =
    mode === "history"
      ? "Escoffier Rail (History)"
      : mode === "search"
        ? "Escoffier Rail (Filtered)"
        : "Escoffier Rail"

  const headerBadge =
    settings.highlightApprovals && approvalCount > 0
      ? isPaginated
        ? `${approvalCount} on page`
        : `${approvalCount} approval`
      : snapshot
        ? isFiltered
          ? `${snapshot.total} matched`
          : String((sidebarCounts ?? snapshot.counts).orders + (sidebarCounts ?? snapshot.counts).cooking)
        : undefined

  const bodyChildren: any[] = []

  if (!state || !state.directory) {
    bodyChildren.push(
      ui.text("Open a workspace session to inspect its brigade rail.", TEXT_MUTED),
    )
  } else if ((state.loading || (pendingQuery && !state.error)) && !snapshot) {
    bodyChildren.push(
      ui.row({ key: "rail-sidebar-loading", align: "center", gap: 6, py: 4 }, [
        ui.loader(),
        ui.text(pendingQuery && rawSnapshot ? "Updating rail…" : "Loading rail…", TEXT_SUBTLE),
      ]),
    )
  } else if (state.error && !snapshot) {
    bodyChildren.push(
      ui.frame(
        {
          key: "rail-sidebar-error",
          direction: "row",
          w: "full",
          px: 8,
          py: 6,
          gap: 6,
          align: "center",
          radius: 6,
          fill: "status-danger-bg",
        },
        [
          ui.icon("circle-exclamation", { size: 13, color: "status-danger" }),
          ui.text(LOAD_FAILURE, { size: 11, color: "status-danger-strong", grow: 1, truncate: true }),
          ui.button({
            key: "rail-sidebar-retry",
            text: "Retry",
            size: "small",
            variant: "ghost",
            onPress: view.Handler(() => input.onRefresh()),
          }),
        ],
      ),
    )
  } else if (snapshot) {
    const counts = sidebarCounts ?? snapshot.counts

    if (isFiltered) {
      const scopeLabel =
        mode === "history"
          ? "History view · counts reflect history, not live board"
          : `Filtered by "${state.query.trim()}" · counts reflect search, not live board`
      bodyChildren.push(
        ui.row({ key: "rail-sidebar-filter-scope", w: "full", px: 2, gap: 6, align: "center" }, [
          ui.icon(mode === "history" ? "archive" : "magnifying-glass", {
            size: 11,
            color: "icon-weak",
          }),
          ui.text(scopeLabel, { size: 11, color: "text-weak", truncate: true, grow: 1 }),
        ]),
      )
    }

    bodyChildren.push(
      ui.row({ w: "full", gap: 6, cols: 3 }, [
        renderSidebarCounter(ui, "Orders", counts.orders, "orders"),
        renderSidebarCounter(ui, "Cooking", counts.cooking, "cooking"),
        renderSidebarCounter(ui, "Served", counts.served, "served"),
      ]),
    )
    if (isPaginated) {
      bodyChildren.push(
        ui.row({ key: "rail-sidebar-count-scope", w: "full", px: 2, gap: 6, align: "center" }, [
          ui.text("Counters show order totals across all pages", { size: 11, color: "text-weaker", wrap: true, grow: 1 }),
        ]),
      )
    }

    if (snapshot.stations !== null) {
      const stationSummary = summarizeStations(snapshot.stations)
      const stationsCapped = snapshot.stations.length >= RAIL_MAX_STATIONS
      const stationPrefix = stationsCapped
        ? `Pass stations (first ${RAIL_MAX_STATIONS}):`
        : "Pass stations:"
      const stationLine =
        stationSummary.total === 0
          ? "Pass stations: none registered"
          : stationSummary.active === 0
            ? `${stationPrefix} ${stationSummary.total} Pass idle`
            : `${stationPrefix} ${stationSummary.cooking > 0 ? `${stationSummary.cooking} cooking` : `${stationSummary.active} in Pass`} · ${stationSummary.idle} Pass idle${stationSummary.blocked > 0 ? ` · ${stationSummary.blocked} blocked` : ""}`
      bodyChildren.push(
        ui.row({ key: "rail-sidebar-stations", w: "full", px: 2, gap: 6, align: "center" }, [
          ui.icon(
            stationSummary.blocked > 0
              ? "circle-exclamation"
              : stationSummary.cooking > 0
                ? "clock"
                : "circle-check",
            {
              size: 11,
              color:
                stationSummary.blocked > 0
                  ? "status-danger"
                  : stationSummary.cooking > 0
                    ? "accent"
                    : "icon-weak",
            },
          ),
          ui.text(stationLine, { size: 11, color: "text-weak", truncate: true, grow: 1 }),
        ]),
      )
      if (stationsCapped) {
        bodyChildren.push(
          ui.row({ key: "rail-sidebar-stations-capped", w: "full", px: 2, gap: 6, align: "center" }, [
            ui.text(
              `Showing first ${RAIL_MAX_STATIONS} stations; more may exist — counts are bounded`,
              { size: 11, color: "text-weaker", wrap: true, grow: 1 },
            ),
          ]),
        )
      }
    }

    if (settings.highlightApprovals && approvalCount > 0) {
      const approvalText = isPaginated
        ? approvalCount === 1
          ? "1 awaiting approval (this page)"
          : `${approvalCount} awaiting approval (this page)`
        : approvalCount === 1
          ? "1 order awaiting approval"
          : `${approvalCount} orders awaiting approval`
      bodyChildren.push(
        ui.frame(
          {
            direction: "row",
            w: "full",
            px: 8,
            py: 5,
            gap: 6,
            align: "center",
            radius: 6,
            fill: "status-warning-bg",
          },
          [
            ui.icon("warning", { size: 12, color: "status-warning" }),
            ui.text(approvalText, {
              size: 11,
              weight: "medium",
              color: "text-strong",
              truncate: true,
              grow: 1,
            }),
          ],
        ),
      )
    }

    if (blockedCount > 0) {
      const blockedText = isPaginated
        ? blockedCount === 1
          ? "1 blocked (this page)"
          : `${blockedCount} blocked (this page)`
        : blockedCount === 1
          ? "1 blocked order"
          : `${blockedCount} blocked orders`
      bodyChildren.push(
        ui.row({ w: "full", px: 2, gap: 6, align: "center" }, [
          ui.icon("circle-exclamation", { size: 12, color: "status-danger" }),
          ui.text(blockedText, { size: 11, color: "status-danger-strong", truncate: true }),
        ]),
      )
    }

    if (isPaginated) {
      const start = snapshot.cards.length > 0 ? state.offset + 1 : 0
      const end = state.offset + snapshot.cards.length
      bodyChildren.push(
        ui.row({ key: "rail-sidebar-page-scope", w: "full", px: 2, gap: 6, align: "center" }, [
          ui.text(
            `Page ${start}–${end} of ${snapshot.total} · approval/blocked counts are page-local`,
            { size: 11, color: "text-weaker", wrap: true, grow: 1 },
          ),
        ]),
      )
    }

    if (stale) {
      bodyChildren.push(
        ui.row({ w: "full", px: 2, gap: 6, align: "center" }, [
          ui.icon("warning", { size: 11, color: "status-warning" }),
          ui.text(
            !isLive ? "Server offline · stale" : state.error ? "Refresh failed · stale" : "Data may be stale",
            { size: 11, color: "text-weaker", truncate: true, grow: 1 },
          ),
        ]),
      )
    }
  }

  bodyChildren.push(
    ui.row({ w: "full", align: "center", justify: "between", gap: 4, pt: 2 }, [
      ui.row({ align: "center", gap: 4 }, [
        ui.button({
          key: "rail-sidebar-open",
          text: "Open Rail",
          icon: "layout-right",
          size: "small",
          variant: "ghost",
          onPress: view.Handler(() => input.onOpenPanel()),
        }),
        snapshot && snapshot.stations !== null && input.onOpenStations
          ? ui.button({
              key: "rail-sidebar-open-stations",
              text: "Stations",
              size: "small",
              variant: "ghost",
              onPress: view.Handler(() => input.onOpenStations?.()),
            })
          : null,
        snapshot && snapshot.automations !== null && snapshot.automations.length > 0 && input.onOpenAutomations
          ? ui.button({
              key: "rail-sidebar-open-automations",
              text: "Automations",
              size: "small",
              variant: "ghost",
              onPress: view.Handler(() => input.onOpenAutomations?.()),
            })
          : null,
      ]),
      state?.directory
        ? ui.iconButton({
            key: "rail-sidebar-refresh",
            icon: "refresh",
            label: "Refresh Escoffier Rail",
            size: "small",
            variant: "ghost",
            disabled: state.loading,
            onPress: view.Handler(() => input.onRefresh()),
          })
        : null,
    ]),
  )

  return ui.col({ w: "full", px: 8, py: 4 }, [
    ui.collapsible(
      {
        key: "escoffier-rail-sidebar-collapsible",
        w: "full",
        title: headerTitle,
        icon: "checklist",
        badge: headerBadge,
        arrow: "end",
        ghost: true,
        size: "small",
        open: !collapsed,
        onToggle: view.Handler((ev: any) => {
          const nextOpen = typeof ev?.open === "boolean" ? ev.open : collapsed
          input.onToggleCollapsed(!nextOpen)
        }),
      },
      [ui.col({ w: "full", gap: 6, pt: 6, pb: 4 }, bodyChildren)],
    ),
  ])
}

function renderSidebarCounter(ui: any, label: string, count: number, key: string): any {
  return ui.frame(
    {
      key: `rail-sidebar-count-${key}`,
      direction: "col",
      px: 8,
      py: 6,
      gap: 2,
      radius: 6,
      fill: "surface-1",
      border: "border-weak",
      borderWidth: 1,
    },
    [
      ui.text(String(count), TEXT_COUNT),
      ui.text(label, TEXT_MUTED),
    ],
  )
}

export interface PanelViewInput {
  ui: any
  view: any
  state: LocationState | null
  searchEditor: any
  width: number
  stale: boolean
  isLive: boolean
  nowMs: number
  onRefresh: () => void
  onSelectMode: (mode: "live" | "history") => void
  onSelectTab: (tab: RailPanelTab) => void
  onSelectStationFilter: (filter: StationFilter) => void
  onSubmitSearch: (text: string) => void
  onClearSearch: () => void
  onToggleCard: (cardId: string) => void
  onSelectOrder?: (orderId: string | null) => void
  onCloseCompactDetail?: () => void
  onToggleDoneSteps?: (key: string) => void
  onTogglePendingSteps?: (key: string) => void
  onJumpToOrder?: (orderId: string) => void
  onToggleIsolateOrder?: (orderId: string) => void
  onClearIsolatedOrder?: () => void
  onToggleAutomation?: (jobId: string) => void
  onRequestAutomationAction?: (jobId: string, action: RailAutomationAction) => void
  onDismissAutomationNotice?: () => void
  onOpenOrder?: (orderId: string) => void
  onOpenUrl: (url: string) => void
  onCopyCard: (text: string) => void
  onSelectCompactColumn: (col: CompactColumnFilter) => void
  onPrevPage: () => void
  onNextPage: () => void
}

export function renderKanbanPanel(input: PanelViewInput): any {
  const { ui, view, state, searchEditor, width, stale, isLive, nowMs } = input
  const snapshot = state?.snapshot ?? null
  const settings: RailSettings = snapshot?.settings ?? DEFAULT_RAIL_SETTINGS
  const query = state?.query ?? ""
  const mode = deriveMode(query)
  const activeTab: RailPanelTab = state?.activeTab ?? "board"
  const isCompact = width > 0 && width < COMPACT_WIDTH_BREAKPOINT
  const wsName = workspaceLabel(state?.directory)
  const stationsLabel =
    snapshot && snapshot.stations !== null
      ? snapshot.stations.length >= RAIL_MAX_STATIONS
        ? `Stations (${RAIL_MAX_STATIONS}+)`
        : `Stations (${snapshot.stations.length})`
      : "Stations"
  const automationsLabel =
    snapshot && snapshot.automations !== null
      ? `Automations (${snapshot.automations.length})`
      : "Automations"

  const viewTabs = ui.segmented({
    key: "rail-view-tabs",
    value: activeTab,
    showLabels: true,
    items: [
      { id: "board", label: "Board", icon: "checklist" },
      { id: "stations", label: stationsLabel, icon: "clock" },
      { id: "automations", label: automationsLabel, icon: "refresh" },
    ],
    onChange: view.Handler((ev: any) => {
      const val =
        ev?.value === "stations"
          ? "stations"
          : ev?.value === "automations"
            ? "automations"
            : "board"
      input.onSelectTab(val)
    }),
  })

  const searchField = ui.field({
    key: "rail-search-field",
    editor: searchEditor,
    placeholder: "Search or * for history…",
    icon: "magnifying-glass",
    clearable: query.length > 0,
    size: "small",
    grow: isCompact ? 1 : 0,
    minW: isCompact ? 140 : 150,
    maxW: isCompact ? undefined : 220,
    disabled: !state?.directory,
    onSubmit: view.Handler((ev: any) => {
      input.onSubmitSearch(typeof ev?.text === "string" ? ev.text : searchEditor.Text())
    }),
  })

  const modeToggle = ui.segmented({
    key: "rail-mode-segmented",
    value: mode === "live" ? "live" : "history",
    showLabels: true,
    items: [
      { id: "live", label: "Live", icon: "clock" },
      { id: "history", label: "History", icon: "archive" },
    ],
    onChange: view.Handler((ev: any) => {
      const val = ev?.value === "history" ? "history" : "live"
      input.onSelectMode(val)
    }),
  })

  const freshnessText = snapshot
    ? ui.text(formatFreshness(snapshot.asOf, nowMs), {
        size: 11,
        color: stale ? "status-warning" : "text-weaker",
        tabular: true,
        noWrap: true,
      })
    : null

  const refreshBtn = ui.iconButton({
    key: "rail-refresh-btn",
    icon: "refresh",
    label: "Refresh rail",
    help: "Refresh snapshot",
    size: "small",
    variant: "ghost",
    disabled: !state?.directory || Boolean(state?.loading),
    onPress: view.Handler(() => input.onRefresh()),
  })

  const headerChildren: any[] = isCompact
    ? [
        ui.row({ w: "full", align: "center", gap: 8, wrap: true }, [
          ui.icon("checklist", { size: 15, color: "icon-base" }),
          ui.text("Escoffier Rail", TEXT_TITLE),
          wsName ? ui.text(wsName, { size: 11, color: "text-weaker", mono: true, noWrap: true }) : null,
          viewTabs,
          ui.spacer(),
          freshnessText,
          refreshBtn,
        ]),
        activeTab === "board"
          ? ui.row({ w: "full", align: "center", gap: 8, wrap: true }, [
              searchField,
              modeToggle,
            ])
          : null,
      ].filter(Boolean)
    : [
        ui.row({ w: "full", align: "center", gap: 8 }, [
          ui.icon("checklist", { size: 15, color: "icon-base" }),
          ui.text("Escoffier Rail", TEXT_TITLE),
          wsName ? ui.text(wsName, { size: 11, color: "text-weaker", mono: true, noWrap: true }) : null,
          viewTabs,
          ui.spacer(),
          activeTab === "board" ? searchField : null,
          activeTab === "board" ? modeToggle : null,
          freshnessText,
          refreshBtn,
        ]),
      ]

  const headerNode = ui.frame(
    {
      key: "rail-header",
      direction: "col",
      w: "full",
      px: 14,
      py: 8,
      gap: 6,
      fill: "bg-base",
      border: "border-weak",
      borderSides: [0, 0, 1, 0],
    },
    headerChildren,
  )

  const bannerNode = renderStatusBanner(input)
  const bodyNode =
    activeTab === "stations"
      ? renderStationsBody(input, settings, isCompact)
      : activeTab === "automations"
        ? renderAutomationsBody(input, settings, isCompact)
        : renderPanelBody(input, settings, isCompact)
  const footerNode = activeTab === "board" ? renderPaginationFooter(input) : null

  return ui.col({ key: "rail-root", w: "full", h: "full", fill: "bg-base" }, [
    headerNode,
    bannerNode,
    bodyNode,
    footerNode,
  ])
}

function renderStatusBanner(input: PanelViewInput): any {
  const { ui, view, state, stale, isLive } = input
  if (!state || !state.directory) return null
  if (state.activeTab === "board" && hasPendingQuery(state)) return null
  const hasSnapshot = state.snapshot !== null

  if (!hasSnapshot) return null
  if (!stale && !state.error && isLive) return null

  const isError = Boolean(state.error) || !isLive
  const message = !isLive
    ? "Server offline — showing last known snapshot."
    : state.error
      ? "Rail could not refresh. The last available data is still on screen."
      : "Snapshot may be stale."

  return ui.frame(
    {
      key: "rail-status-banner",
      direction: "row",
      w: "full",
      px: 14,
      py: 6,
      gap: 8,
      align: "center",
      fill: isError ? "status-warning-bg" : "surface-1",
      border: "border-weak",
      borderSides: [0, 0, 1, 0],
    },
    [
      ui.icon("warning", { size: 13, color: "status-warning" }),
      ui.text(message, { size: 11, color: "text-strong", grow: 1, truncate: true }),
      ui.button({
        key: "rail-banner-retry",
        text: "Retry",
        size: "small",
        variant: "ghost",
        disabled: state.loading,
        onPress: view.Handler(() => input.onRefresh()),
      }),
    ],
  )
}

function renderPanelBody(
  input: PanelViewInput,
  settings: RailSettings,
  isCompact: boolean,
): any {
  const { ui, view, state, width } = input

  if (!state || !state.directory) {
    return ui.col(
      { key: "rail-no-workspace", w: "full", grow: 1, center: true, pad: 24, gap: 8 },
      [
        ui.icon("checklist", { size: 22, color: "icon-weak" }),
        ui.text("No active workspace", TEXT_TITLE),
        ui.text(
          "Open a session in a workspace to view its read-only Escoffier Rail.",
          { size: 12, color: "text-weak", textAlign: "center", maxW: 320 },
        ),
      ],
    )
  }

  const pendingQuery = hasPendingQuery(state)
  const matchingSnapshot = !pendingQuery ? state.snapshot : null

  if ((state.loading || (pendingQuery && !state.error)) && !matchingSnapshot) {
    return ui.col(
      { key: "rail-loading", w: "full", grow: 1, center: true, pad: 24, gap: 10 },
      [
        ui.loader(),
        ui.text(pendingQuery && state.snapshot ? "Updating rail…" : "Loading brigade rail…", {
          size: 12,
          color: "text-weak",
        }),
      ],
    )
  }

  if (state.error && !matchingSnapshot) {
    return ui.col(
      { key: "rail-error", w: "full", grow: 1, center: true, pad: 24, gap: 10 },
      [
        ui.icon("circle-exclamation", { size: 22, color: "status-danger" }),
        ui.text("Unable to load Escoffier Rail", TEXT_TITLE),
        ui.text(LOAD_FAILURE, { size: 12, color: "text-weak", textAlign: "center", maxW: 360 }),
        ui.button({
          key: "rail-error-retry",
          text: "Try again",
          icon: "refresh",
          size: "small",
          variant: "outline",
          onPress: view.Handler(() => input.onRefresh()),
        }),
      ],
    )
  }

  const snapshot = matchingSnapshot
  if (!snapshot) return null

  if (snapshot.cards.length === 0 && !snapshot.decisions?.length) {
    const mode = deriveMode(state.query)
    return ui.col(
      { key: "rail-empty", w: "full", grow: 1, center: true, pad: 24, gap: 10 },
      [
        ui.icon(mode === "live" ? "checklist" : "magnifying-glass", {
          size: 22,
          color: "icon-weak",
        }),
        ui.text(
          mode === "live" ? "No active orders" : "No matching orders",
          TEXT_TITLE,
        ),
        ui.text(
          mode === "live"
            ? `Nothing queued, cooking, or served in the last ${settings.servedRetentionHours}h.`
            : "Try a different search query or return to the live board.",
          { size: 12, color: "text-weak", textAlign: "center", maxW: 340 },
        ),
        mode === "live"
          ? ui.button({
              key: "rail-empty-history",
              text: "Browse history",
              icon: "archive",
              size: "small",
              variant: "outline",
              onPress: view.Handler(() => input.onSelectMode("history")),
            })
          : ui.button({
              key: "rail-empty-live",
              text: "Back to Live",
              icon: "clock",
              size: "small",
              variant: "outline",
              onPress: view.Handler(() => input.onClearSearch()),
            }),
      ],
    )
  }

  const mode = deriveMode(state.query)
  const flattened = flattenCardsToTaskItems(snapshot.cards)
  const orders = groupTasksToOrders(snapshot.cards, flattened.items, flattened.orderSummaries, mode, settings, snapshot.decisions ?? [])

  if (orders.length === 0 && !snapshot.decisions?.length) {
    return ui.col(
      { key: "rail-empty", w: "full", grow: 1, center: true, pad: 24, gap: 10 },
      [
        ui.icon("checklist", { size: 22, color: "icon-weak" }),
        ui.text("No active orders", TEXT_TITLE),
        ui.text(
          `Nothing queued, cooking, or served in the last ${settings.servedRetentionHours}h.`,
          { size: 12, color: "text-weak", textAlign: "center", maxW: 340 },
        ),
        ui.button({
          key: "rail-empty-history",
          text: "Browse history",
          icon: "archive",
          size: "small",
          variant: "outline",
          onPress: view.Handler(() => input.onSelectMode("history")),
        }),
      ],
    )
  }

  const byBucket: Record<TriageBucket, OrderViewModel[]> = {
    needs_you: [],
    handling: [],
    cooking: [],
    queued: [],
    served: [],
  }
  for (const order of orders) {
    byBucket[order.bucket].push(order)
  }

  const orderedVisible = [
    ...byBucket.needs_you,
    ...byBucket.handling,
    ...byBucket.cooking,
    ...byBucket.queued,
    ...byBucket.served,
  ]
  const selected =
    orderedVisible.find((o) => o.card.id === state.selectedOrderId) ??
    orderedVisible[0] ??
    null

  const allDecisions = snapshot.decisions ?? []
  const listDecisions = isCompact
    ? allDecisions
    : allDecisions.filter((d) => !d.orderId || d.orderId !== selected?.card.id)
  const totalWorking = orders.reduce((sum, o) => sum + o.activeAgents, 0)
  const listWidth = Math.max(240, Math.min(310, Math.round((width > 0 ? width : 780) * 0.37)))

  const listPane = renderTriageList(input, byBucket, selected, totalWorking, settings, isCompact ? undefined : listWidth, listDecisions)
  const inspectorPane = selected ? renderInspector(cardInput(input, `detail:${selected.card.id}`), selected, settings, isCompact, allDecisions) : null

  if (isCompact) {
    if (state.compactDetailOpen && inspectorPane) {
      return ui.col(
        { key: "rail-compact-detail", w: "full", grow: 1, minW: 0, h: "full" },
        [inspectorPane],
      )
    }
    return ui.col(
      { key: "rail-compact-board", w: "full", grow: 1, minW: 0, h: "full" },
      [listPane],
    )
  }

  return ui.row(
    {
      key: "rail-split-board",
      w: "full",
      grow: 1,
      minW: 0,
      h: "full",
      align: "stretch",
    },
    [listPane, inspectorPane],
  )
}

// Filter before registering with the host: Handler may return an opaque handle.
function cardPress(view: PanelViewInput["view"], activate: () => void) {
  return view.Handler((event: any) => {
    if (event?.cancelled || (event?.kind && event.kind !== "press")) return
    return activate()
  })
}

// Memoize native text leaves, not snapshots: clocks and live activity can change
// independently. Never register onDrag or menuTrigger over selectable text: the
// host owns selection. The API does not expose a selection range on press.
function cardInput(input: PanelViewInput, scope: string): PanelViewInput {
  const { ui, view } = input
  // A changing number of activity lines must not renumber unrelated fields.
  const text = (value: string, { field, ...props }: { field?: string; key?: string; [name: string]: unknown }) => {
    const key = `rail-text:${scope}:${field ?? props.key}`
    return view.Memo(key, JSON.stringify([value, props]), () =>
      ui.text(value, { ...props, key: props.key ?? key, selectable: true, cursor: "text" }))
  }
  // Badges and button labels do not support selection. Use native text in
  // focusable rows for links and disclosures, keeping their accessible names.
  const tones: Record<BadgeTone, string> = {
    accent: "accent", warning: "status-warning", danger: "status-danger",
    success: "status-success", neutral: "text-base", subtle: "text-weak",
  }
  return { ...input, ui: {
    frame: ui.frame, col: ui.col, row: ui.row, icon: ui.icon, spacer: ui.spacer, loader: ui.loader, divider: ui.divider,
    text,
    badge: (p: any) => text(p.text, {
      key: p.key, field: p.field, size: 11, weight: "medium", color: tones[p.variant as BadgeTone], mono: p.mono, wrap: true,
    }),
    button: ui.button,
    action: (p: any) => ui.row({
      key: p.key, role: p.icon === "outline-arrow-up-right" ? "link" : "button",
      focusable: true, label: p.label ?? p.text, cursor: "pointer", align: "center", gap: 4, py: 3, onPress: p.onPress,
    }, [
      p.icon ? ui.icon(p.icon, { size: 12, color: "icon-weak" }) : null,
      text(p.text, { field: `${p.key}:label`, size: 11, color: "accent", wrap: true }),
    ]),
  } }
}

function classifyOrderBucket(card: RailCard, tasks: RailTaskItem[], decisions: RailDecision[]): TriageBucket {
  if (card.needsApproval || decisions.some(d => d.orderId === card.id && d.personal)) return "needs_you"
  if (card.blocked || card.holdReason || tasks.some(t => t.blocked || t.phase === "awaiting-approval" || t.node.holdReason) ||
      decisions.some(d => d.orderId === card.id)) return "handling"
  const hasCooking = card.column === "cooking" || tasks.some((t) => t.lane === "cooking")
  const hasMixedProgress =
    tasks.length > 1 &&
    tasks.some((t) => t.lane === "served") &&
    tasks.some((t) => t.lane !== "served")
  if (hasCooking || hasMixedProgress) return "cooking"
  if (card.column === "orders" || tasks.some((t) => t.lane === "orders")) return "queued"
  return "served"
}

function phaseDisplayLabel(phase: string, stage: string): string {
  const s = stage.toLowerCase()
  if (phase === "coding" && s === "coding") return "Coding"
  if (phase === "ci-wait") return stage === "CI wait" ? "CI wait" : stage
  if (phase === "review-wait") return stage === "review wait" ? "Review wait" : stage
  if (phase === "merge-wait") return stage === "merge wait" ? "Merge wait" : stage
  return stage
}

function phaseTextColor(phase: string, lane: RailColumn): string {
  if (phase === "parked") return "text-weak"
  if (phase === "blocked") return "text-weak"
  if (phase === "awaiting-approval" || phase === "ci-wait" || phase === "review-wait" || phase === "merge-wait") {
    return "status-warning"
  }
  if (phase === "coding" || phase === "admin" || lane === "cooking") return "accent"
  if (phase === "served" || phase === "report-delivered" || lane === "served") return "status-success"
  return "text-weak"
}

function buildOrderListSubtitle(
  card: RailCard,
  tasks: RailTaskItem[],
  summary: RailOrderSummary,
  bucket: TriageBucket,
  quietState: string | null,
  settings: RailSettings,
): string {
  if (card.replacedBy || tasks.length === 0) return card.stage
  if (tasks.length === 1) {
    const task = tasks[0]
    const stageText = phaseDisplayLabel(task.phase, task.stage)
    if (settings.highlightApprovals && card.needsApproval) return `Approval · ${stageText}`
    if (quietState) return quietState
    if (task.progress?.pr) return formatPrStatusLabel(task.progress.pr, task.progress.prState)
    if (isAdminTask(task) && task.progress?.links && task.progress.links.length > 0) {
      return `Admin · ${task.progress.links.length} ${task.progress.links.length === 1 ? "item" : "items"}`
    }
    if (task.lane === "served" && task.phase === "report-delivered") return "Report delivered"
    return stageText
  }

  if (bucket === "served") {
    const prs = tasks.map((t) => (t.progress?.pr ? `PR #${t.progress.pr.number}` : null)).filter(Boolean) as string[]
    const reports = tasks.filter((t) => t.phase === "report-delivered").length
    const parts: string[] = []
    if (prs.length > 0) parts.push(prs.join(", "))
    if (reports > 0) parts.push(`${reports} ${reports === 1 ? "report" : "reports"}`)
    if (parts.length > 0) return parts.join(" · ")
    return `${summary.done} of ${summary.total} tasks done`
  }

  const base = `${summary.done} of ${summary.total} tasks done`
  if (summary.blocked > 0) return `${base} · ${summary.blocked} blocked`
  if (quietState) return `${base} · ${quietState}`
  const active = tasks.find((t) => t.lane === "cooking" || t.phase === "awaiting-pickup")
  if (active) return `${base} · running ${active.nodeId}`
  if (settings.highlightApprovals && card.needsApproval) return `Approval · ${base}`
  return base
}

function groupTasksToOrders(
  cards: RailCard[],
  flattenedItems: RailTaskItem[],
  orderSummaries: Map<string, RailOrderSummary>,
  mode: string,
  settings: RailSettings,
  decisions: RailDecision[],
): OrderViewModel[] {
  const tasksByOrder = new Map<string, RailTaskItem[]>()
  for (const item of flattenedItems) {
    if (mode === "live" && (item.dismissed || item.phase === "replaced")) continue
    const list = tasksByOrder.get(item.orderId)
    if (list) list.push(item)
    else tasksByOrder.set(item.orderId, [item])
  }

  const models: OrderViewModel[] = []
  for (const card of cards) {
    const tasks = tasksByOrder.get(card.id)
    if (!tasks || tasks.length === 0) continue
    const summary = orderSummaries.get(card.id)
    if (!summary) continue
    const bucket = classifyOrderBucket(card, tasks, decisions)
    const quietTask = tasks.find((t) => /^running, no news/i.test(t.state))
    const quietState =
      quietTask ? quietTask.state : /^running, no news/i.test(card.stage) ? card.stage : null
    const words = card.id.split(/[-_]+/).filter(Boolean).join(" ")
    const title = tasks.find(t => t.blocked && t.progress?.title)?.progress?.title
      ?? tasks.find(t => t.progress?.title)?.progress?.title
      ?? (words.charAt(0).toUpperCase() + words.slice(1))
    const stageLabel = tasks.length === 1 ? phaseDisplayLabel(tasks[0].phase, tasks[0].stage)
      : bucket === "cooking" ? "Running" : card.stage
    const activeAgents = tasks.reduce((sum, t) => sum + (t.activeVerified ? t.activeCount : 0), 0)

    models.push({
      card,
      tasks,
      summary,
      bucket,
      title: title || card.id,
      listSubtitle: buildOrderListSubtitle(card, tasks, summary, bucket, quietState, settings),
      stageLabel,
      quietState,
      activeAgents,
    })
  }
  return models
}

const agentCount = (n: number) => `${n} ${n === 1 ? "agent" : "agents"}`

function renderOrderStatusDot(ui: any, order: OrderViewModel, settings: RailSettings): any {
  const showApproval = settings.highlightApprovals && order.card.needsApproval
  if (order.bucket === "needs_you") {
    if (order.card.blocked || order.tasks.some((t) => t.blocked)) {
      return ui.icon("circle-x", { size: 12, color: "status-danger" })
    }
    if (showApproval) {
      return ui.icon("warning", { size: 12, color: "status-warning" })
    }
    return ui.icon("circle-exclamation", { size: 12, color: "status-danger" })
  }
  if (order.bucket === "handling") return ui.icon("clock", { size: 12, color: "icon-weak" })
  if (order.bucket === "cooking") {
    return ui.frame({ w: 7, h: 7, radius: 4, fill: "accent" })
  }
  if (order.bucket === "queued" || order.card.stage === "parked") {
    return ui.frame({ w: 7, h: 7, radius: 4, border: "border-strong", borderWidth: 1 })
  }
  return ui.icon("circle-check", {
    size: 12,
    color: order.card.replacedBy || order.card.stage === "dismissed" || order.card.stage === "cancelled" ? "icon-weak" : "status-success",
  })
}

const isSafeForgeUrl = (url: unknown): url is string =>
  typeof url === "string" &&
  url.length <= 300 &&
  /^https:\/\/(github|gitlab)\.com\/[^\s\u0000-\u001f]+$/.test(url)

const isAdminTask = (task: RailTaskItem): boolean =>
  Boolean(task.progress?.facts?.some((f) => f.startsWith("Admin order")))

function collectUniqueTaskLinks(task: RailTaskItem): { label: string; url: string }[] {
  if (isAdminTask(task)) return []
  const seen = new Set<string>()
  const out: { label: string; url: string }[] = []
  for (const link of task.progress?.links ?? []) {
    if (!link.label || !isSafeForgeUrl(link.url) || seen.has(link.url)) continue
    seen.add(link.url)
    out.push(link)
  }
  return out
}

function collectOrderGitHubLinks(tasks: RailTaskItem[]): { label: string; url: string }[] {
  const seen = new Set<string>()
  const out: { label: string; url: string }[] = []
  const add = (label: string, url: string | null | undefined) => {
    if (!label || !isSafeForgeUrl(url) || seen.has(url)) return
    seen.add(url)
    out.push({ label, url })
  }
  for (const task of tasks) {
    if (isAdminTask(task)) continue
    const pr = task.progress?.pr
    if (pr?.url) add(formatPrStatusLabel(pr, task.progress?.prState), pr.url)
    for (const link of collectUniqueTaskLinks(task)) {
      add(link.label, link.url)
    }
  }
  return out
}

function renderOpenDecisionNotice(
  ui: any,
  decision: RailDecision,
  keyPrefix: string,
  input?: PanelViewInput,
  links: { label: string; url: string }[] = [],
): any {
  const scopeParts: string[] = []
  if (keyPrefix !== "rail-order-decision") {
    if (decision.orderId) scopeParts.push(decision.orderId)
    if (decision.stationId) scopeParts.push(decision.stationId)
  }
  const scopeText = scopeParts.join(" · ")
  const optionRows = decision.options.map((opt, idx) =>
    ui.col({ key: `${keyPrefix}-${decision.id}-opt-${opt.id || idx}`, w: "full", gap: 1, pl: 8 }, [
      ui.row({ w: "full", align: "center", gap: 6, wrap: true }, [
        ui.text(`${idx + 1}. ${opt.label}`, { field: `decision:${decision.id}:${opt.id}:label`, size: 11, weight: "medium", color: "text-strong", wrap: true }),
        opt.recommended ? ui.badge({ field: `decision:${decision.id}:${opt.id}:recommended`, text: "Recommended", variant: "accent" }) : null,
      ]),
      opt.description ? ui.text(opt.description, { field: `decision:${decision.id}:${opt.id}:description`, size: 11, color: "text-weak", wrap: true }) : null,
    ]),
  )
  const linkRow =
    links.length > 0 && input
      ? ui.row(
          { ...ROW_WRAP, w: "full", gap: 4 },
          links.map((link, i) =>
            ui.action({
              key: `${keyPrefix}-${decision.id}-link-${i}`,
              text: link.label,
              icon: "outline-arrow-up-right",
              size: "small",
              variant: "ghost",
              onPress: cardPress(input.view, () => input.onOpenUrl(link.url)),
            }),
          ),
        )
      : null
  return ui.frame(
    {
      key: `${keyPrefix}-${decision.id}`,
      direction: "col",
      w: "full",
      px: 10,
      py: 8,
      gap: 4,
      radius: 7,
      fill: decision.personal ? "status-warning-bg" : "bg-weak",
      border: decision.personal ? "status-warning" : "border-weak",
      borderWidth: 1,
      label: `Open decision ${decision.id}`,
    },
    [
      ui.row({ w: "full", align: "center", gap: 6, wrap: true }, [
        decision.personal ? ui.icon("warning", { size: 12, color: "status-warning" }) : null,
        ui.text(decision.personal ? "Decision needed" : "Head Chef handling", { field: `decision:${decision.id}:heading`, size: 11, weight: "semibold", color: "text-strong" }),
        ui.spacer(),
        scopeText ? ui.text(scopeText, { field: `decision:${decision.id}:scope`, size: 11, mono: true, color: "text-weak" }) : null,
      ]),
      ui.text(decision.question, { field: `decision:${decision.id}:question`, size: 12, color: "text-strong", wrap: true }),
      ...optionRows,
      linkRow,
      decision.personal ? ui.text("Answer in Head Chef", { field: `decision:${decision.id}:answer`, size: 11, color: "text-weaker" }) : null,
    ],
  )
}

function renderTriageList(
  input: PanelViewInput,
  byBucket: Record<TriageBucket, OrderViewModel[]>,
  selected: OrderViewModel | null,
  totalWorking: number,
  settings: RailSettings,
  width: number | undefined,
  globalDecisions: RailDecision[] = [],
): any {
  const { ui, view, nowMs } = cardInput(input, "list")
  const sections: any[] = []
  const ordersById = new Map<string, OrderViewModel>()
  for (const bucket of TRIAGE_BUCKETS) {
    for (const order of byBucket[bucket]) ordersById.set(order.card.id, order)
  }

  if (globalDecisions.length > 0) {
    sections.push(
      ui.col({ key: "rail-open-decisions", w: "full", gap: 4 }, [
        ui.row({ w: "full", px: 6, py: 2, align: "center", gap: 6 }, [
          ui.text("Open Decisions", { field: "decisions-heading", size: 11, weight: "semibold", color: "status-warning", grow: 1 }),
          ui.text(String(globalDecisions.length), { field: "decisions-count", size: 11, color: "status-warning", mono: true, tabular: true }),
        ]),
        ...globalDecisions.map((d) =>
          renderOpenDecisionNotice(
            ui,
            d,
            "rail-global-decision",
            input,
            d.orderId ? collectOrderGitHubLinks(ordersById.get(d.orderId)?.tasks ?? []) : [],
          ),
        ),
      ]),
    )
  }

  for (const bucket of TRIAGE_BUCKETS) {
    const bucketOrders = byBucket[bucket]
    if (bucketOrders.length === 0) continue
    const meta = TRIAGE_META[bucket]

    const headerRow = ui.row({ w: "full", px: 6, py: 2, align: "center", gap: 6 }, [
      ui.text(meta.title, { field: `section:${bucket}`, size: 11, weight: "semibold", color: meta.titleColor, grow: 1 }),
      bucket === "cooking" && totalWorking > 0 && !input.stale
        ? ui.badge({
            key: "rail-agents-working",
            text: `${agentCount(totalWorking)} working`,
            variant: "accent",
          })
        : null,
      ui.text(String(bucketOrders.length), {
        key: `rail-section-count-${bucket}`,
        size: 11,
        color: bucket === "needs_you" ? "status-danger" : "text-weaker",
        mono: true,
        tabular: true,
      }),
    ])

    const rows = bucketOrders.map((order) => {
      const { ui } = cardInput(input, `order:${order.card.id}`)
      const isSelected = selected?.card.id === order.card.id
      const showApproval = settings.highlightApprovals && order.card.needsApproval
      const elapsedSource =
        order.bucket === "cooking"
          ? (order.card.startedAt ?? order.card.updatedAt ?? order.card.createdAt)
          : (order.card.updatedAt ?? order.card.createdAt)
      const elapsedLabel = settings.showElapsedTime ? formatElapsed(elapsedSource, nowMs) : ""
      const borderColor = showApproval ? "status-warning" : "border-weak"
      const borderWidth = showApproval ? 1 : 0
      const orderLinks = order.bucket !== "served" ? collectOrderGitHubLinks(order.tasks) : []

      return ui.frame(
        {
          key: `rail-order-row-${order.card.id}`,
          direction: "col",
          w: "full",
          px: 9,
          py: 7,
          gap: 3,
          radius: 6,
          fill: isSelected ? "surface-selected" : "bg-weak",
          border: borderColor,
          borderWidth,
          cursor: "pointer",
          focusable: true,
          label: `Inspect order ${order.card.id}`,
          onPress: cardPress(view, () => input.onSelectOrder?.(order.card.id)),
        },
        [
          ui.row({ w: "full", align: "center", gap: 6 }, [
            renderOrderStatusDot(ui, order, settings),
            ui.text(order.title, {
              field: "title",
              size: 12,
              weight: isSelected ? "semibold" : "medium",
              color: "text-strong",
              wrap: true,
              grow: 1,
            }),
            elapsedLabel
              ? ui.text(elapsedLabel, {
                  field: "elapsed",
                  size: 11,
                  color: "text-weaker",
                  tabular: true,
                  noWrap: true,
                })
              : null,
          ]),
          order.title !== order.card.id
            ? ui.text(order.card.id, { field: "order-id", pl: 18, mono: true, size: 11, color: "text-weaker", wrap: true }) : null,
          ui.row({ w: "full", pl: 18 }, [
            ui.text(
              order.card.holdReason
                ? `${order.listSubtitle} · ${formatHoldReason(order.card.holdReason)}`
                : order.listSubtitle,
              {
                field: "subtitle",
                size: 11,
                color: order.quietState || order.card.holdReason ? "status-warning" : "text-weak",
                wrap: true,
                grow: 1,
              },
            ),
          ]),
          orderLinks.length > 0
            ? ui.row(
                { ...ROW_WRAP, w: "full", pl: 18, gap: 4 },
                orderLinks.map((link, i) =>
                  ui.action({
                    key: `rail-row-link-${order.card.id}-${i}`,
                    text: link.label,
                    icon: "outline-arrow-up-right",
                    size: "small",
                    variant: "ghost",
                    onPress: cardPress(view, () => input.onOpenUrl(link.url)),
                  }),
                ),
              )
            : null,
        ],
      )
    })

    sections.push(
      ui.col({ key: `rail-section-${bucket}`, w: "full", gap: 4 }, [
        headerRow,
        ...rows,
      ]),
    )
  }

  return ui.frame(
    {
      key: "rail-triage-list",
      direction: "col",
      w: width ?? "full",
      h: "full",
      fill: "bg-weak",
      border: "border-weak",
      borderSides: width ? [0, 1, 0, 0] : [0, 0, 0, 0],
      pad: 10,
      gap: 12,
      scrollY: true,
    },
    sections,
  )
}

const taskOpensByDefault = (item: RailTaskItem) =>
  item.progress !== null && (item.phase === "parked" ||
    (item.lane !== "served" && (item.lane === "cooking" || item.blocked || item.phase === "awaiting-pickup")))

function renderPrControl(input: PanelViewInput, key: string, progress: RailProgress): any {
  const { ui, view } = input
  const pr = progress.pr
  if (!pr) return null
  const label = formatPrStatusLabel(pr, progress.prState)
  if (pr.url) {
    return ui.action({
      key: `rail-pr-${key}`,
      text: label,
      icon: "outline-arrow-up-right",
      size: "small",
      variant: "ghost",
      onPress: cardPress(view, () => input.onOpenUrl(pr.url as string)),
    })
  }
  return ui.text(label, { ...TEXT_SUBTLE, field: `${key}:pr` })
}

function renderTaskMarker(ui: any, item: RailTaskItem): any {
  if (item.phase === "parked") return ui.frame({ w: 8, h: 8, radius: 4, border: "border-strong", borderWidth: 1 })
  if (item.lane === "served") {
    return ui.icon("circle-check", { size: 14, color: item.dismissed || item.phase === "replaced" ? "icon-weak" : "status-success" })
  }
  if (item.blocked) {
    return ui.icon("clock", { size: 14, color: "icon-weak" })
  }
  if (item.lane === "cooking" || item.phase === "awaiting-pickup") {
    return ui.frame({ w: 8, h: 8, radius: 4, fill: "accent" })
  }
  return ui.frame({ w: 8, h: 8, radius: 4, border: "border-strong", borderWidth: 1 })
}

function renderInspector(
  input: PanelViewInput,
  order: OrderViewModel,
  settings: RailSettings,
  isCompact: boolean,
  decisions: RailDecision[] = [],
): any {
  const { ui, view, state, nowMs } = input
  const { card, tasks, summary } = order
  const elapsedSource =
    order.bucket === "cooking"
      ? (card.startedAt ?? card.updatedAt ?? card.createdAt)
      : (card.updatedAt ?? card.createdAt)
  const elapsedLabel = settings.showElapsedTime ? formatElapsed(elapsedSource, nowMs) : ""
  const showApproval = settings.highlightApprovals && card.needsApproval

  const subtitleParts: string[] = [order.stageLabel]
  if (card.stations.length > 0) subtitleParts.push(card.stations.join(", "))
  if (settings.showAgent && card.agent) subtitleParts.push(card.agent)
  if (tasks.length > 1 && !card.replacedBy) {
    const blockedSuffix = summary.blocked > 0 ? ` · ${summary.blocked} blocked` : ""
    subtitleParts.push(`${summary.done} of ${summary.total} tasks done${blockedSuffix}`)
  }

  const headerNode = ui.frame(
    {
      key: "rail-inspector-header",
      direction: "col",
      w: "full",
      px: 16,
      py: 12,
      gap: 4,
      fill: "bg-base",
      border: "border-weak",
      borderSides: [0, 0, 1, 0],
    },
    [
      ui.row({ w: "full", align: "start", gap: 8 }, [
        isCompact
          ? ui.action({
              key: "rail-inspector-back",
              text: "Back",
              icon: "chevron-left",
              size: "small",
              variant: "ghost",
              onPress: cardPress(view, () => input.onCloseCompactDetail?.()),
            })
          : null,
        ui.text(order.title, {
          field: "title",
          size: 14,
          weight: "semibold",
          color: "text-strong",
          wrap: true,
          grow: 1,
        }),
        elapsedLabel
          ? ui.text(elapsedLabel, {
              field: "elapsed",
              size: 11,
              color: "text-weaker",
              tabular: true,
              noWrap: true,
            })
          : null,
      ]),
      ui.row({ ...ROW_WRAP, w: "full", gap: 6 }, [
        ui.text(subtitleParts.join(" · "), { field: "subtitle", size: 11, color: "text-weak", wrap: true }),
        showApproval
          ? ui.badge({ field: "approval", text: "Approval", variant: "warning", icon: "warning" })
          : null,
        order.quietState && !order.stageLabel.toLowerCase().includes("no news")
          ? ui.badge({ field: "quiet", text: order.quietState, variant: "warning" })
          : null,
      ]),
      ui.button({
        size: "small", variant: "outline",
        key: `rail-copy-${card.id}`,
        text: "Copy for Head Chef",
        onPress: cardPress(view, () => input.onCopyCard(`[Card: ${order.title} - ${card.id}]`)),
      }),
      order.title !== card.id
        ? ui.text(card.id, { field: "order-id", size: 11, color: "text-weaker", mono: true, wrap: true })
        : null,
    ],
  )

  const bodyChildren: any[] = []
  const orderDecisions = decisions.filter((d) => d.orderId === card.id)
  const holdReason = card.holdReason ?? tasks.find(t => t.node.holdReason)?.node.holdReason
  if (holdReason && (tasks.length === 1 || !tasks.some(t => t.node.holdReason))) {
    bodyChildren.push(
      ui.frame(
        {
          key: `rail-hold-reason-${card.id}`,
          direction: "row",
          w: "full",
          px: 10,
          py: 7,
          gap: 6,
          align: "center",
          radius: 7,
          fill: "status-warning-bg",
          border: "status-warning",
          borderWidth: 1,
        },
        [
          ui.icon("warning", { size: 12, color: "status-warning" }),
          ui.text(
            formatHoldReason(holdReason),
            { field: "hold-reason", size: 11, color: "text-strong", grow: 1, wrap: true },
          ),
        ],
      ),
    )
  }
  const orderLinks = collectOrderGitHubLinks(tasks)
  for (const decision of orderDecisions) {
    bodyChildren.push(renderOpenDecisionNotice(ui, decision, "rail-order-decision", input, orderLinks))
  }
  const anyClaimed = tasks.some((t) => Boolean(t.progress?.claimed))
  const allServed = tasks.every((t) => t.lane === "served")

  if (tasks.length === 1) {
    const item = tasks[0]
    const defaultOpen = item.lane !== "served" && item.progress !== null && orderDecisions.length === 0
    const toggleKey = defaultOpen ? `closed:${item.key}` : item.key
    const toggled = Boolean(state?.expandedCards.has(toggleKey))
    const expanded = toggled !== defaultOpen
    const isAdmin = isAdminTask(item)
    const nonAdminLinks = collectUniqueTaskLinks(item)
    const showGitHubBar = Boolean(item.progress && (item.progress.pr || nonAdminLinks.length > 0))

    if (showGitHubBar && item.progress) {
      bodyChildren.push(
        ui.frame(
          {
            direction: "row",
            w: "full",
            py: 6,
            gap: 8,
            align: "center",
            wrap: true,
            border: "border-weak",
            borderSides: [0, 0, 1, 0],
          },
          [
            renderPrControl(input, item.key, item.progress),
            ...nonAdminLinks.map((link, i) =>
              ui.action({
                key: `rail-link-${item.key}-${i}`,
                text: link.label,
                icon: "outline-arrow-up-right",
                size: "small",
                variant: "ghost",
                onPress: cardPress(view, () => input.onOpenUrl(link.url)),
              }),
            ),
            item.progress.facts.length > 0
              ? ui.text(item.progress.facts.join(" · "), { field: `${item.key}:facts`, ...TEXT_SUBTLE, wrap: true })
              : null,
          ],
        ),
      )
    }

    if (isAdmin && item.progress?.links && item.progress.links.length > 0) {
      bodyChildren.push(
        ui.col({ key: `rail-links-${item.key}`, w: "full", gap: 4 }, [
          ui.text("Created on GitHub", { field: `${item.key}:github`, size: 12, weight: "semibold", color: "text-strong" }),
          ...item.progress.links.map((link, i) =>
            ui.action({
              key: `rail-link-${item.key}-${i}`,
              text: link.label,
              icon: "outline-arrow-up-right",
              size: "small",
              variant: "ghost",
              onPress: cardPress(view, () => input.onOpenUrl(link.url)),
            }),
          ),
        ]),
      )
    }

    if (item.progress) {
      if (item.phase === "parked" || item.phase === "resolved-without-change") {
        bodyChildren.push(renderChecklist(input, item.key, item.progress, {
          completed: true, suppressClaimedCaption: true, suppressFacts: showGitHubBar, suppressLinks: true,
        }))
      } else if (item.lane === "served") {
        bodyChildren.push(
          ui.action({
            key: `rail-checklist-toggle-${item.key}`,
            text: `${expanded ? "Hide" : "Show"} recorded cook steps (${item.progress.steps.length})`,
            icon: expanded ? "chevron-down" : "chevron-right",
            size: "small",
            variant: "ghost",
            focusable: true,
            onPress: cardPress(view, () => input.onToggleCard(toggleKey)),
          }),
        )
        if (expanded) {
          bodyChildren.push(
            renderChecklist(input, item.key, item.progress, {
              completed: true,
              suppressClaimedCaption: false,
              suppressFacts: showGitHubBar,
              suppressLinks: true,
            }),
          )
        }
      } else {
        bodyChildren.push(
          ui.row(
            {
              key: `rail-task-header-${item.key}`,
              w: "full",
              align: "center",
              gap: 6,
              cursor: "pointer",
              focusable: true,
              label: `Toggle steps for ${item.orderId} / ${item.nodeId}`,
              onPress: cardPress(view, () => input.onToggleCard(toggleKey)),
            },
            [
              ui.icon(expanded ? "chevron-down" : "chevron-right", { size: 13, color: "icon-weak" }),
              ui.text("Progress", { field: `${item.key}:progress`, size: 12, weight: "semibold", color: "text-strong", grow: 1 }),
              ui.text(`${item.progress.steps.length} steps`, { ...TEXT_MUTED, field: `${item.key}:count` }),
            ],
          ),
        )
        if (expanded) {
          bodyChildren.push(
            renderChecklist(input, item.key, item.progress, {
              completed: false,
              suppressClaimedCaption: true,
              suppressFacts: showGitHubBar,
              suppressLinks: true,
            }),
          )
        }
      }
    } else if (item.lane !== "served") {
      bodyChildren.push(
        ui.text(phaseDisplayLabel(item.phase, item.stage), { ...TEXT_SUBTLE, field: `${item.key}:phase` }),
      )
    }
  } else {
    const timelineNodes = tasks.map((item, idx) => {
      const isLast = idx === tasks.length - 1
      const defaultOpen = taskOpensByDefault(item)
      const toggleKey = defaultOpen ? `closed:${item.key}` : item.key
      const toggled = Boolean(state?.expandedCards.has(toggleKey))
      const expanded = item.progress !== null && toggled !== defaultOpen

      const depsDone = item.dependsOn.filter((d) => !item.waitingOn.includes(d))
      const metaParts: string[] = [item.nodeId, item.station]
      if (item.progress?.facts?.length) metaParts.push(...item.progress.facts)
      if (item.waitingOn.length > 0) metaParts.push(`Waits on: ${item.waitingOn.join(", ")}`)
      if (depsDone.length > 0) metaParts.push(`After: ${depsDone.join(", ")}`)
      if (settings.showAgent && item.agent) metaParts.push(item.agent)
      if (item.progress?.pr) metaParts.push(phaseDisplayLabel(item.phase, item.stage))
      const taskLinks = collectUniqueTaskLinks(item)

      const rightDeliverable = item.progress?.pr
        ? renderPrControl(input, item.key, item.progress)
        : ui.text(phaseDisplayLabel(item.phase, item.stage), {
            field: `${item.key}:phase`,
            size: 11,
            weight: item.lane === "cooking" || item.blocked ? "medium" : "regular",
            color: phaseTextColor(item.phase, item.lane),
            noWrap: true,
          })

      return ui.row({ key: `rail-task-${item.key}`, w: "full", gap: 10, align: "stretch" }, [
        ui.col({ w: 16, align: "center", gap: 4, pt: 2 }, [
          renderTaskMarker(ui, item),
          !isLast ? ui.frame({ w: 1, grow: 1, fill: "border-weak" }) : null,
        ]),
        ui.col({ grow: 1, minW: 0, gap: 4, pb: isLast ? 0 : 12 }, [
          ui.row(
            {
              key: `rail-task-header-${item.key}`,
              w: "full",
              align: "start",
              gap: 8,
              cursor: item.progress ? "pointer" : undefined,
              focusable: Boolean(item.progress),
              label: `Toggle details for ${item.orderId} / ${item.nodeId}`,
              onPress: cardPress(view, () => {
                if (item.progress) input.onToggleCard(toggleKey)
              }),
            },
            [
              ui.text(item.taskName, {
                field: `${item.key}:title`,
                size: 12,
                weight: "medium",
                color: "text-strong",
                wrap: true,
                grow: 1,
              }),
              rightDeliverable,
            ],
          ),
          ui.text(metaParts.join(" · "), { field: `${item.key}:meta`, size: 11, color: "text-weaker", wrap: true }),
          item.node.holdReason
            ? ui.text(formatHoldReason(item.node.holdReason), { field: `${item.key}:hold`, size: 11, color: "status-warning", wrap: true })
            : null,
          taskLinks.length > 0
            ? ui.row(
                { ...ROW_WRAP, w: "full", gap: 4 },
                taskLinks.map((link, i) =>
                  ui.action({
                    key: `rail-link-${item.key}-${i}`,
                    text: link.label,
                    icon: "outline-arrow-up-right",
                    size: "small",
                    variant: "ghost",
                    onPress: cardPress(view, () => input.onOpenUrl(link.url)),
                  }),
                ),
              )
            : null,
          expanded && item.progress
            ? renderChecklist(input, item.key, item.progress, {
                completed: item.lane === "served",
                suppressClaimedCaption: true,
                suppressFacts: true,
                suppressLinks: taskLinks.length > 0,
              })
            : null,
        ]),
      ])
    })
    bodyChildren.push(ui.col({ w: "full", gap: 2 }, timelineNodes))
  }

  if (anyClaimed && !(tasks.length === 1 && allServed)) {
    bodyChildren.push(
      ui.text(
        allServed
          ? "Recorded cook checklist (not updated after completion)."
          : "Cook-reported steps · final delivery verified by Pass.",
        { ...TEXT_MUTED, field: "checklist-caption" },
      ),
    )
  }

  return ui.col(
    { key: "rail-inspector", grow: 1, minW: 0, h: "full", fill: "bg-base" },
    [
      headerNode,
      ui.col({ w: "full", grow: 1, px: 16, py: 12, gap: 12, scrollY: true }, bodyChildren),
    ],
  )
}

const STEP_ICON_SIZE = 14

function renderStepIcon(input: PanelViewInput, status: string, spinning: boolean): any {
  const { ui } = input
  if (status === "completed") {
    return ui.icon("circle-check", { size: STEP_ICON_SIZE, color: "status-success", role: "img", label: "Done" })
  }
  if (status === "stopped") {
    return ui.icon("circle-x", { size: STEP_ICON_SIZE, color: "status-danger", role: "img", label: "Stopped" })
  }
  if (spinning) return ui.loader({ size: STEP_ICON_SIZE, color: "accent", role: "img", label: "Working on this step" })
  const current = status === "in_progress"
  return ui.frame({
    w: STEP_ICON_SIZE,
    h: STEP_ICON_SIZE,
    radius: STEP_ICON_SIZE / 2,
    border: current ? "accent" : "border-weak",
    borderWidth: current ? 3 : 1,
    role: "img",
    label: current ? "Current step" : "Not started",
  })
}

function renderChecklist(
  input: PanelViewInput,
  key: string,
  progress: RailProgress,
  opts: {
    completed?: boolean
    suppressClaimedCaption?: boolean
    suppressFacts?: boolean
    suppressLinks?: boolean
  } = {},
): any {
  const { ui, view, nowMs, stale, state } = input
  const { steps, facts } = progress
  // Old data proves nothing about who works now.
  const activity = progress.activity && stale ? { state: "unknown" as const, count: 0, lastAt: null, agents: [] } : progress.activity
  const active = !opts.completed && activity?.state === "active"
  const showElapsed = state?.snapshot?.settings.showElapsedTime !== false

  const activityLines: any[] = []
  if (active && activity) {
    activityLines.push(ui.text(`${agentCount(activity.count)} working`, { field: `${key}:working`, size: 11, weight: "medium", color: "accent" }))
    for (const [index, agent] of activity.agents.entries()) {
      activityLines.push(
        ui.text(agent.title ? `${agent.role}: ${agent.title}` : agent.role, { field: `${key}:agent:${index}`, ...TEXT_SUBTLE, truncate: true }),
      )
    }
    const unlisted = activity.count - activity.agents.length
    if (activity.agents.length > 0 && unlisted > 0) activityLines.push(ui.text(`and ${unlisted} more`, { ...TEXT_SUBTLE, field: `${key}:unlisted` }))
  } else if (activity && !opts.completed) {
    const last =
      showElapsed && activity.lastAt !== null ? ` (last activity ${formatElapsed(activity.lastAt, nowMs)} ago)` : ""
    activityLines.push(
      ui.text(activity.state === "idle" ? `No agent working right now${last}` : "Activity unknown", { ...TEXT_SUBTLE, field: `${key}:activity` }),
    )
  }

  const renderStepRow = (step: RailProgress["steps"][number], i: number) => {
    const current = step.status === "in_progress"
    const here = current || step.status === "stopped"
    return ui.row({ key: `rail-step-${key}-${i}`, w: "full", gap: 8, align: "start", role: "listitem" }, [
      renderStepIcon(input, step.status, current && active && !view.reducedMotion),
      ui.col({ grow: 1, minW: 0, gap: 2 }, [
        ui.text(current && active && view.reducedMotion ? `${step.text} (working)` : step.text, {
          field: `${key}:step:${i}:text`,
          size: 12,
          weight: here ? "semibold" : "regular",
          color: here ? "text-strong" : step.status === "completed" ? "text-base" : "text-weaker",
          wrap: true,
        }),
        step.note
          ? ui.text(step.note, { field: `${key}:step:${i}:note`, size: 11, color: step.status === "stopped" ? "text-base" : "text-weak", wrap: true })
          : null,
        ...(current && !opts.completed ? activityLines : []),
      ]),
    ])
  }

  const rows: any[] = []
  const currentIdx = steps.findIndex((s) => s.status === "in_progress" || s.status === "stopped")
  const collapseDone =
    !opts.completed &&
    currentIdx >= 3 &&
    !state?.expandedDoneSteps.has(key) &&
    steps.slice(0, currentIdx).every((s) => s.status === "completed")
  const pendingAfterIndices =
    !opts.completed && currentIdx >= 0
      ? steps
          .map((s, idx) => (idx > currentIdx && s.status === "pending" ? idx : -1))
          .filter((idx) => idx >= 0)
      : []
  const collapsePending =
    !opts.completed &&
    pendingAfterIndices.length >= 4 &&
    !state?.expandedPendingSteps.has(key)
  const hiddenPendingStart = collapsePending ? pendingAfterIndices[2] : Infinity

  if (collapseDone) {
    rows.push(
      ui.action({
        key: `rail-done-steps-toggle-${key}`,
        text: `${currentIdx} completed steps`,
        icon: "chevron-right",
        size: "small",
        variant: "ghost",
        onPress: cardPress(view, () => input.onToggleDoneSteps?.(key)),
      }),
    )
  }

  let pendingToggleAdded = false
  for (let i = 0; i < steps.length; i += 1) {
    if (collapseDone && i < currentIdx) continue
    if (collapsePending && i >= hiddenPendingStart && steps[i].status === "pending") {
      if (!pendingToggleAdded) {
        pendingToggleAdded = true
        rows.push(
          ui.action({
            key: `rail-pending-steps-toggle-${key}`,
            text: `${pendingAfterIndices.length - 2} more upcoming steps`,
            icon: "chevron-right",
            size: "small",
            variant: "ghost",
            onPress: cardPress(view, () => input.onTogglePendingSteps?.(key)),
          }),
        )
      }
      continue
    }
    rows.push(renderStepRow(steps[i], i))
  }

  const claimedNotice =
    progress.claimed && !opts.suppressClaimedCaption
      ? opts.completed
        ? "Recorded cook checklist (not updated after completion)"
        : "Steps written by the cook; the last one is checked."
      : null

  return ui.col({ key: `rail-steps-${key}`, w: "full", gap: 6, px: 4, py: 2 }, [
    claimedNotice ? ui.text(claimedNotice, { ...TEXT_MUTED, field: `${key}:notice` }) : null,
    ui.col({ w: "full", gap: 6, role: "list", label: "Progress" }, rows),
    ...(!opts.suppressLinks
      ? (progress.links ?? []).map((link, i) =>
          ui.action({
            key: `rail-link-${key}-${i}`,
            text: link.label,
            icon: "outline-arrow-up-right",
            size: "small",
            variant: "ghost",
            onPress: cardPress(view, () => input.onOpenUrl(link.url)),
          }),
        )
      : []),
    !opts.suppressFacts && facts.length > 0 ? ui.text(facts.join(" · "), { field: `${key}:facts`, ...TEXT_SUBTLE, wrap: true }) : null,
  ])
}

function renderStationsBody(
  input: PanelViewInput,
  settings: RailSettings,
  isCompact: boolean,
): any {
  const { ui, view, state, isLive } = input

  if (!state || !state.directory) {
    return ui.col(
      { key: "rail-no-workspace", w: "full", grow: 1, center: true, pad: 24, gap: 8 },
      [
        ui.icon("checklist", { size: 22, color: "icon-weak" }),
        ui.text("No active workspace", TEXT_TITLE),
        ui.text(
          "Open a session in a workspace to inspect its registered brigade stations.",
          { size: 12, color: "text-weak", textAlign: "center", maxW: 320 },
        ),
      ],
    )
  }

  const snapshot = state.snapshot

  if (state.loading && !snapshot) {
    return ui.col(
      { key: "rail-loading", w: "full", grow: 1, center: true, pad: 24, gap: 10 },
      [
        ui.loader(),
        ui.text("Loading brigade stations…", { size: 12, color: "text-weak" }),
      ],
    )
  }

  if ((state.error || !isLive) && !snapshot) {
    return ui.col(
      { key: "rail-error", w: "full", grow: 1, center: true, pad: 24, gap: 10 },
      [
        ui.icon("circle-exclamation", { size: 22, color: "status-danger" }),
        ui.text(!isLive ? "Server offline" : "Unable to load brigade stations", TEXT_TITLE),
        ui.text(
          state.error ? LOAD_FAILURE : "Connect to your Escoffier server to view live station status.",
          { size: 12, color: "text-weak", textAlign: "center", maxW: 360 },
        ),
        ui.button({
          key: "rail-error-retry",
          text: "Try again",
          icon: "refresh",
          size: "small",
          variant: "outline",
          onPress: view.Handler(() => input.onRefresh()),
        }),
      ],
    )
  }

  if (!snapshot) return null

  if (snapshot.stations === null) {
    return ui.col(
      { key: "rail-stations-unknown", w: "full", grow: 1, center: true, pad: 24, gap: 10 },
      [
        ui.icon("warning", { size: 22, color: "status-warning" }),
        ui.text("Station inventory unknown", TEXT_TITLE),
        ui.text(
          "This server snapshot did not include registered station metadata.",
          { size: 12, color: "text-weak", textAlign: "center", maxW: 340 },
        ),
        ui.button({
          key: "rail-stations-unknown-retry",
          text: "Refresh",
          icon: "refresh",
          size: "small",
          variant: "outline",
          onPress: view.Handler(() => input.onRefresh()),
        }),
      ],
    )
  }

  if (snapshot.stations.length === 0) {
    return ui.col(
      { key: "rail-stations-empty", w: "full", grow: 1, center: true, pad: 24, gap: 10 },
      [
        ui.icon("circle-check", { size: 22, color: "icon-weak" }),
        ui.text("No stations registered", TEXT_TITLE),
        ui.text(
          "Register a station manifest in this workspace policy to see live station status here.",
          { size: 12, color: "text-weak", textAlign: "center", maxW: 340 },
        ),
      ],
    )
  }

  const summary = summarizeStations(snapshot.stations)
  const stationsCapped = snapshot.stations.length >= RAIL_MAX_STATIONS
  const activeFilter: StationFilter = state.stationFilter ?? "all"
  const visibleStations = filterStations(snapshot.stations, activeFilter)
  const pollSec = clampPollIntervalSeconds(settings.autoRefreshSeconds)
  const isFreshLive = isLive && !input.stale && !state.error
  const liveLabel = !isLive
    ? "Pass · Offline · Read-only"
    : input.stale || state.error
      ? "Pass · Stale · Read-only"
      : pollSec !== null
        ? `Pass · Live ${pollSec}s · Read-only`
        : "Pass · Manual · Read-only"

  const scopeNotice = ui.frame(
    {
      key: "rail-stations-scope",
      direction: "row",
      w: "full",
      px: 10,
      py: 7,
      gap: 7,
      align: "center",
      radius: 8,
      fill: "bg-weak",
      border: "border-weak",
      borderWidth: 1,
    },
    [
      ui.icon("checklist", { size: 12, color: "icon-weak" }),
      ui.text(
        "Pass reservations only — occupancy and Pass-idle status reflect Pass ledger reservations, not board-wide availability.",
        { size: 11, color: "text-weak", grow: 1, wrap: true },
      ),
    ],
  )

  const cappedNotice = stationsCapped
    ? ui.frame(
        {
          key: "rail-stations-capped",
          direction: "row",
          w: "full",
          px: 10,
          py: 7,
          gap: 7,
          align: "center",
          radius: 8,
          fill: "status-warning-bg",
          border: "status-warning",
          borderWidth: 1,
        },
        [
          ui.icon("warning", { size: 12, color: "status-warning" }),
          ui.text(
            `Showing first ${RAIL_MAX_STATIONS} stations; more may exist. Summary and filter counts are bounded to the first ${RAIL_MAX_STATIONS}.`,
            { size: 11, color: "text-strong", grow: 1, wrap: true },
          ),
        ],
      )
    : null

  const boundedSuffix = stationsCapped ? ` (in ${RAIL_MAX_STATIONS})` : ""
  const summaryTiles: any[] = [
    renderStationSummaryTile(
      ui,
      stationsCapped ? `Shown (first ${RAIL_MAX_STATIONS})` : "Registered",
      summary.total,
      "registered",
      "text-strong",
      "icon-base",
      stationsCapped
        ? {
            valueText: `${RAIL_MAX_STATIONS}+`,
            ariaLabel: `Showing first ${RAIL_MAX_STATIONS} stations; more may exist`,
          }
        : undefined,
    ),
    renderStationSummaryTile(
      ui,
      `Cooking${boundedSuffix}`,
      summary.cooking,
      "cooking",
      summary.cooking > 0 ? "accent" : "text-strong",
      summary.cooking > 0 ? "accent" : "icon-weak",
      stationsCapped
        ? { ariaLabel: `${summary.cooking} cooking stations in first ${RAIL_MAX_STATIONS}` }
        : undefined,
    ),
    renderStationSummaryTile(
      ui,
      `Pass idle${boundedSuffix}`,
      summary.idle,
      "idle",
      "text-strong",
      "icon-weak",
      stationsCapped
        ? { ariaLabel: `${summary.idle} pass idle stations in first ${RAIL_MAX_STATIONS}` }
        : undefined,
    ),
  ]
  if (summary.queued > 0) {
    summaryTiles.push(
      renderStationSummaryTile(
        ui,
        `Queued${boundedSuffix}`,
        summary.queued,
        "queued",
        "text-strong",
        "icon-base",
        stationsCapped
          ? { ariaLabel: `${summary.queued} queued stations in first ${RAIL_MAX_STATIONS}` }
          : undefined,
      ),
    )
  }
  if (summary.held > 0) {
    summaryTiles.push(
      renderStationSummaryTile(
        ui,
        `Held${boundedSuffix}`,
        summary.held,
        "held",
        "status-warning",
        "status-warning",
        stationsCapped
          ? { ariaLabel: `${summary.held} held stations in first ${RAIL_MAX_STATIONS}` }
          : undefined,
      ),
    )
  }
  if (summary.blocked > 0) {
    summaryTiles.push(
      renderStationSummaryTile(
        ui,
        `Blocked${boundedSuffix}`,
        summary.blocked,
        "blocked",
        "status-danger-strong",
        "status-danger",
        stationsCapped
          ? { ariaLabel: `${summary.blocked} blocked stations in first ${RAIL_MAX_STATIONS}` }
          : undefined,
      ),
    )
  }

  const toolbarRow = ui.row(
    {
      key: "rail-stations-toolbar",
      w: "full",
      align: "center",
      justify: "between",
      gap: 8,
      wrap: true,
    },
    [
      ui.segmented({
        key: "rail-stations-filter",
        value: activeFilter,
        showLabels: true,
        items: stationsCapped
          ? [
              { id: "all", label: `All shown (${RAIL_MAX_STATIONS}+)` },
              { id: "active", label: `In Pass (${summary.active} shown)` },
              { id: "idle", label: `Pass idle (${summary.idle} shown)` },
            ]
          : [
              { id: "all", label: `All (${summary.total})` },
              { id: "active", label: `In Pass (${summary.active})` },
              { id: "idle", label: `Pass idle (${summary.idle})` },
            ],
        onChange: view.Handler((ev: any) => {
          const val = ev?.value
          if (val === "all" || val === "active" || val === "idle") {
            input.onSelectStationFilter(val)
          }
        }),
      }),
      ui.frame(
        {
          key: "rail-stations-live-pill",
          direction: "row",
          px: 8,
          py: 4,
          gap: 6,
          align: "center",
          radius: 999,
          fill: "surface-1",
          border: "border-weak",
          borderWidth: 1,
        },
        [
          ui.frame({
            w: 6,
            h: 6,
            radius: 3,
            fill: isFreshLive ? "status-success" : "status-warning",
          }),
          ui.text(liveLabel, {
            size: 11,
            color: isFreshLive ? "text-weak" : "status-warning",
            noWrap: true,
          }),
        ],
      ),
    ],
  )

  let gridNode: any
  if (visibleStations.length === 0) {
    const emptyMsg = stationsCapped
      ? activeFilter === "active"
        ? `None of the first ${RAIL_MAX_STATIONS} stations have active or queued Pass work; more stations may exist.`
        : `All of the first ${RAIL_MAX_STATIONS} stations currently have Pass reservations or queued work; more stations may exist.`
      : activeFilter === "active"
        ? `No registered stations have active or queued Pass work (all ${summary.total} are Pass idle).`
        : `All ${summary.total} registered station${summary.total === 1 ? "" : "s"} currently have Pass reservations or queued work.`
    gridNode = ui.frame(
      {
        key: "rail-stations-filter-empty",
        direction: "col",
        w: "full",
        pad: 20,
        gap: 8,
        center: true,
        radius: 10,
        fill: "bg-weak",
        border: "border-weak",
        borderWidth: 1,
      },
      [
        ui.icon("circle-check", { size: 18, color: "icon-weak" }),
        ui.text(emptyMsg, { size: 12, color: "text-weak", textAlign: "center" }),
        ui.button({
          key: "rail-stations-show-all",
          text: "Show all stations",
          size: "small",
          variant: "outline",
          onPress: view.Handler(() => input.onSelectStationFilter("all")),
        }),
      ],
    )
  } else if (isCompact) {
    gridNode = ui.col(
      { key: "rail-stations-grid", w: "full", gap: 10 },
      visibleStations.map((station) => renderStationCard(input, station, settings)),
    )
  } else {
    const pairRows: any[] = []
    for (let i = 0; i < visibleStations.length; i += 2) {
      const left = visibleStations[i]
      const right = visibleStations[i + 1]
      pairRows.push(
        ui.row(
          {
            key: `rail-stations-row-${i}`,
            w: "full",
            gap: 10,
            cols: 2,
            align: "stretch",
          },
          [
            renderStationCard(input, left, settings),
            right ? renderStationCard(input, right, settings) : ui.box({ key: `rail-stations-pad-${i}` }),
          ],
        ),
      )
    }
    gridNode = ui.col({ key: "rail-stations-grid", w: "full", gap: 10 }, pairRows)
  }

  return ui.col(
    {
      key: "rail-stations-view",
      w: "full",
      grow: 1,
      pad: 12,
      gap: 10,
      scrollY: true,
    },
    [
      scopeNotice,
      cappedNotice,
      ui.row(
        {
          key: "rail-stations-summary",
          w: "full",
          gap: 8,
          cols: isCompact ? Math.min(summaryTiles.length, 3) : summaryTiles.length,
        },
        summaryTiles,
      ),
      toolbarRow,
      gridNode,
    ],
  )
}

function renderStationSummaryTile(
  ui: any,
  label: string,
  count: number,
  key: string,
  valueColor: string,
  dotColor: string,
  opts?: { valueText?: string; ariaLabel?: string },
): any {
  return ui.frame(
    {
      key: `rail-station-summary-${key}`,
      direction: "col",
      px: 10,
      py: 8,
      gap: 3,
      radius: 9,
      fill: "surface-1",
      border: "border-weak",
      borderWidth: 1,
      label: opts?.ariaLabel ?? `${count} ${label.toLowerCase()} stations`,
    },
    [
      ui.text(opts?.valueText ?? String(count), {
        size: 16,
        weight: "semibold",
        color: valueColor,
        tabular: true,
      }),
      ui.row({ align: "center", gap: 5 }, [
        ui.frame({
          w: 6,
          h: 6,
          radius: 3,
          fill: dotColor,
        }),
        ui.text(label, TEXT_MUTED),
      ]),
    ],
  )
}

function renderCapacityIndicator(ui: any, station: RailStation): any {
  if (station.capacity === null) {
    return ui.badge({
      key: `rail-station-cap-${station.id}`,
      text:
        station.activeCount > 0
          ? `${station.activeCount} in Pass · Cap unknown`
          : "Cap unknown",
      variant: "neutral",
    })
  }

  const isFull = station.activeCount >= station.capacity
  const pipFill = station.blocked
    ? "status-danger"
    : station.status === "held"
      ? "status-warning"
      : "accent"

  const items: any[] = []
  if (station.capacity <= 8) {
    const filled = Math.min(station.activeCount, station.capacity)
    for (let i = 0; i < station.capacity; i += 1) {
      items.push(
        ui.frame({
          key: `rail-station-pip-${station.id}-${i}`,
          w: 8,
          h: 8,
          radius: 4,
          fill: i < filled ? pipFill : "surface-2",
          border: i < filled ? pipFill : "border-weak",
          borderWidth: 1,
        }),
      )
    }
  }

  items.push(
    ui.text(`${station.activeCount}/${station.capacity} Pass`, {
      field: "capacity",
      size: 11,
      weight: isFull ? "semibold" : "medium",
      color: isFull ? "text-strong" : "text-weak",
      tabular: true,
      noWrap: true,
    }),
  )

  if (isFull) {
    items.push(ui.badge({ field: "full", text: "At Pass cap", variant: station.blocked ? "danger" : "warning" }))
  }

  return ui.row(
    {
      key: `rail-station-cap-${station.id}`,
      align: "center",
      gap: 4,
      label: `Pass reservations ${station.activeCount} of ${station.capacity} capacity`,
    },
    items,
  )
}

function formatTokens(tokens: number): string {
  if (tokens < 1000) return `${tokens} tok`
  return `${(tokens / 1000).toFixed(tokens < 10_000 ? 1 : 0)}k tok`
}

function renderSupervisorLine(ui: any, stationId: string, supervisor: RailSupervisor, asOfMs: number): any {
  const isStale = supervisor.lastSeenAt !== null && asOfMs - supervisor.lastSeenAt >= RAIL_QUIET_MS
  const needsAttention = isSupervisorAttentionNeeded(supervisor) || isStale
  const parts: string[] = [`Supervisor: ${supervisor.status}`]
  if (isStale && supervisor.lastSeenAt !== null) {
    parts.push(`last seen ${formatElapsed(supervisor.lastSeenAt, asOfMs)} ago`)
  }
  if (supervisor.knowledgePending > 0) {
    parts.push(`${supervisor.knowledgePending} knowledge pending`)
  }
  if (supervisor.compactions > 0) {
    parts.push(`${supervisor.compactions} compact`)
  }
  if (supervisor.estimatedTokens !== null && supervisor.estimatedTokens > 0 && (needsAttention || supervisor.knowledgePending > 0 || supervisor.compactions > 0)) {
    parts.push(formatTokens(supervisor.estimatedTokens))
  }

  const children: any[] = [
    ui.text(parts.join(" · "), {
      field: "supervisor",
      size: 11,
      color: needsAttention ? "status-warning" : supervisor.knowledgePending > 0 || supervisor.compactions > 0 ? "text-weak" : "text-weaker",
      wrap: true,
    }),
  ]
  if (supervisor.lastError) {
    children.push(
      ui.badge({
        field: "supervisor-error",
        text: "The supervisor reported a problem. Head Chef will check the station.",
        variant: "danger",
      }),
    )
  }
  if (needsAttention && !supervisor.lastError) {
    children.push(ui.text("Check with Head Chef", { field: "supervisor-next", size: 11, color: "text-weaker" }))
  }
  return ui.row({ ...ROW_WRAP, key: `rail-station-supervisor-${stationId}`, w: "full", gap: 6 }, children)
}

function renderStationCard(
  input: PanelViewInput,
  station: RailStation,
  settings: RailSettings,
): any {
  const card = cardInput(input, `station:${station.id}`)
  const { ui } = card
  const meta = STATION_STATUS_META[station.status]
  const showApprovalHighlight = settings.highlightApprovals && station.needsApproval
  const borderColor = station.blocked
    ? "status-danger"
    : showApprovalHighlight
      ? "status-warning"
      : meta.borderColor
  const emphasizeBorder =
    station.blocked ||
    showApprovalHighlight ||
    station.status === "cooking" ||
    station.status === "held"

  const metaChips: any[] = []
  if (!settings.showAgent) {
    metaChips.push(
      ui.text("Agent hidden", {
        key: `rail-station-agent-${station.id}`,
        size: 11,
        color: "text-weaker",
      }),
    )
  } else if (station.agent) {
    metaChips.push(
      ui.badge({
        key: `rail-station-agent-${station.id}`,
        text: `Agent: ${station.agent}`,
        variant: "subtle",
        mono: true,
      }),
    )
  } else {
    metaChips.push(
      ui.text("Agent unknown", {
        key: `rail-station-agent-${station.id}`,
        size: 11,
        color: "text-weaker",
      }),
    )
  }
  if (station.queuedCount > 0) {
    metaChips.push(
      ui.badge({
        key: `rail-station-queued-${station.id}`,
        text: `${station.queuedCount} queued in Pass`,
        variant: "subtle",
      }),
    )
  }
  if (showApprovalHighlight) {
    metaChips.push(
      ui.badge({
        field: "approval",
        text: "Approval",
        variant: "warning",
        icon: "warning",
      }),
    )
  }
  if (station.blocked) {
    metaChips.push(
      ui.badge({
        field: "blocked",
        text: "Blocked",
        variant: "danger",
        icon: "circle-exclamation",
      }),
    )
  }

  const extraActive = Math.max(0, station.activeCount - station.active.length)
  const activityNode =
    station.active.length === 0
      ? ui.frame(
          {
            key: `rail-station-idle-${station.id}`,
            direction: "row",
            w: "full",
            px: 9,
            py: 7,
            gap: 6,
            align: "center",
            radius: 7,
            fill: "bg-weak",
            border: "border-weak",
            borderWidth: 1,
          },
          [
            ui.icon(station.status === "queued" ? "clock" : "circle-check", {
              size: 12,
              color: "icon-weak",
            }),
            ui.text(
              station.status === "queued"
                ? `Queued in Pass · ${station.queuedCount} node${station.queuedCount === 1 ? "" : "s"} waiting`
                : "No Pass reservations",
              { field: "idle", size: 11, color: "text-weak", grow: 1, truncate: true },
            ),
          ],
        )
      : ui.col(
          { key: `rail-station-active-${station.id}`, w: "full", gap: 6 },
          [
            ...station.active.map((assignment) =>
              renderStationAssignment(card, station.id, assignment, settings),
            ),
            extraActive > 0
              ? ui.text(`+${extraActive} more Pass reservations`, {
                  key: `rail-station-more-${station.id}`,
                  size: 11,
                  color: "text-weaker",
                  px: 4,
                })
              : null,
          ],
        )

  const children: any[] = [
    ui.row({ w: "full", align: "center", gap: 7, wrap: true }, [
      ui.frame(
        {
          key: `rail-station-emblem-${station.id}`,
          w: 24,
          h: 24,
          radius: 7,
          center: true,
          fill: meta.medallionFill,
          border: borderColor,
          borderWidth: 1,
        },
        [ui.icon(meta.icon, { size: 13, color: meta.iconColor })],
      ),
      ui.text(station.id, {
        field: "station",
        size: 13,
        weight: "semibold",
        color: "text-strong",
        mono: true,
        truncate: true,
      }),
      ui.badge({
        field: "status",
        text: meta.label,
        variant: stationStatusBadgeVariant(station.status),
      }),
      ui.spacer(),
      renderCapacityIndicator(ui, station),
    ]),
  ]

  if (metaChips.length > 0) {
    children.push(ui.row(ROW_WRAP, metaChips))
  }

  if (station.supervisor) {
    children.push(renderSupervisorLine(ui, station.id, station.supervisor, input.state?.snapshot?.asOf ?? input.nowMs))
  }

  children.push(ui.divider({ my: 1 }))
  children.push(activityNode)

  const agentSummaryLabel = !settings.showAgent
    ? "agent hidden"
    : station.agent
      ? `agent ${station.agent}`
      : "agent unknown"
  const cardLabel = [
    `Station ${station.id}`,
    meta.label,
    agentSummaryLabel,
    station.capacity !== null
      ? `Pass reservations ${station.activeCount} of ${station.capacity} capacity`
      : `Pass reservations ${station.activeCount}, capacity unknown`,
  ].join(", ")

  return ui.frame(
    {
      key: `rail-station-card-${station.id}`,
      direction: "col",
      w: "full",
      pad: 12,
      gap: 8,
      radius: 10,
      fill: "surface-1",
      border: borderColor,
      borderWidth: emphasizeBorder ? 1.5 : 1,
      label: cardLabel,
    },
    children,
  )
}

function renderStationAssignment(
  input: PanelViewInput,
  stationId: string,
  assignment: RailStationAssignment,
  settings: RailSettings,
): any {
  const { ui, view, nowMs } = input
  // Judge silence on the snapshot's clock, not this computer's.
  const asOf = input.state?.snapshot?.asOf ?? nowMs
  const statusMeta = isQuietAssignment(assignment, asOf)
    ? {
        label: `Running, no news for ${formatElapsed(assignment.updatedAt, asOf)}`,
        badge: "warning" as const,
        dotColor: "status-warning",
      }
    : ASSIGNMENT_STATUS_META[assignment.status]
  const showApproval = settings.highlightApprovals && assignment.needsApproval
  const orderUpdatedLabel = settings.showElapsedTime
    ? assignment.updatedAt !== null
      ? formatOrderUpdated(assignment.updatedAt, nowMs, assignment.status === "running" ? "Last news" : undefined)
      : "Order update unknown"
    : ""
  const assignmentBorder = assignment.blocked
    ? "status-danger"
    : showApproval
      ? "status-warning"
      : "border-weak"

  const subItems: any[] = []
  if (settings.showAgent && assignment.status !== "reserved") {
    subItems.push(
      ui.text(assignment.agent ?? "Agent unknown", {
        field: `${assignment.orderId}:${assignment.nodeId}:agent`,
        size: 11,
        color: assignment.agent ? "text-weak" : "text-weaker",
        mono: Boolean(assignment.agent),
        truncate: true,
      }),
    )
  }
  if (showApproval) {
    subItems.push(ui.badge({ field: `${assignment.orderId}:${assignment.nodeId}:approval`, text: "Approval", variant: "warning", icon: "warning" }))
  }
  if (assignment.blocked) {
    subItems.push(ui.badge({ field: `${assignment.orderId}:${assignment.nodeId}:blocked`, text: "Blocked", variant: "danger", icon: "circle-exclamation" }))
  }
  if (orderUpdatedLabel) {
    subItems.push(ui.spacer())
    subItems.push(
      ui.text(orderUpdatedLabel, {
        field: `${assignment.orderId}:${assignment.nodeId}:elapsed`,
        size: 11,
        color: "text-weaker",
        tabular: true,
        noWrap: true,
      }),
    )
  }

  return ui.frame(
    {
      key: `rail-station-assignment-${stationId}-${assignment.orderId}-${assignment.nodeId}`,
      direction: "col",
      w: "full",
      px: 9,
      py: 7,
      gap: 4,
      radius: 7,
      fill: "surface-2",
      border: assignmentBorder,
      borderWidth: 1,
      cursor: "pointer",
      focusable: true,
      label: `Open order ${assignment.orderId} in Board`,
      onPress: cardPress(view, () => input.onJumpToOrder?.(assignment.orderId)),
    },
    [
      ui.row({ w: "full", align: "center", gap: 6 }, [
        ui.frame({
          w: 6,
          h: 6,
          radius: 3,
          fill: statusMeta.dotColor,
        }),
        ui.text(assignment.orderId, {
          field: `${assignment.orderId}:${assignment.nodeId}:order`,
          size: 12,
          weight: "semibold",
          color: "text-strong",
          mono: true,
          truncate: true,
        }),
        ui.text(`· ${assignment.nodeId}`, {
          field: `${assignment.orderId}:${assignment.nodeId}:node`,
          size: 11,
          color: "text-weak",
          mono: true,
          noWrap: true,
        }),
        ui.spacer(),
        ui.badge({
          field: `${assignment.orderId}:${assignment.nodeId}:status`,
          text: statusMeta.label,
          variant: statusMeta.badge,
        }),
      ]),
      subItems.length > 0 ? ui.row({ w: "full", align: "center", gap: 6, wrap: true }, subItems) : null,
    ],
  )
}

function renderPaginationFooter(input: PanelViewInput): any {
  const { ui, view, state } = input
  if (!state || !state.snapshot || hasPendingQuery(state)) return null

  const total = state.snapshot.total
  const count = state.snapshot.cards.length
  const offset = state.offset

  if (total <= RAIL_PAGE_SIZE && offset === 0) return null

  const start = count > 0 ? offset + 1 : 0
  const end = offset + count
  const hasPrev = offset > 0
  const hasNext = offset + RAIL_PAGE_SIZE < total

  return ui.frame(
    {
      key: "rail-pagination",
      direction: "row",
      w: "full",
      px: 14,
      py: 8,
      gap: 8,
      align: "center",
      fill: "bg-base",
      border: "border-weak",
      borderSides: [1, 0, 0, 0],
    },
    [
      ui.text(`Showing ${start}–${end} of ${total}`, {
        size: 11,
        color: "text-weak",
        tabular: true,
      }),
      ui.spacer(),
      ui.row(ROW_CENTER, [
        ui.button({
          key: "rail-page-prev",
          text: "Previous",
          icon: "chevron-left",
          size: "small",
          variant: "ghost",
          disabled: !hasPrev || state.loading,
          onPress: view.Handler(() => input.onPrevPage()),
        }),
        ui.button({
          key: "rail-page-next",
          text: "Next",
          icon: "chevron-right",
          size: "small",
          variant: "ghost",
          disabled: !hasNext || state.loading,
          onPress: view.Handler(() => input.onNextPage()),
        }),
      ]),
    ],
  )
}

const RUN_LABELS = new Map([
  ["already_tracked", "Already tracked"], ["board_blocked", "Station blocked"],
  ["capacity_full", "No space available"], ["would_dispatch", "Preview only"],
  ["busy", "Busy"], ["changed", "Changed"], ["dispatched", "Dispatched"], ["empty", "No work"],
  ["error", "Error"], ["failed", "Failed"], ["paused", "Paused"], ["skipped", "Skipped"], ["suppressed", "Skipped"],
])

const AUTOMATION_STATUS_META: Record<
  RailAutomationStatus,
  { label: string; icon: string; badge: BadgeTone; borderColor: string; iconColor: string }
> = {
  active: { label: "Active", icon: "circle-check", badge: "success", borderColor: "border-weak", iconColor: "status-success" },
  paused: { label: "Paused", icon: "clock", badge: "neutral", borderColor: "border-weak", iconColor: "icon-weak" },
  locked: { label: "Running", icon: "refresh", badge: "accent", borderColor: "accent", iconColor: "accent" },
  error: { label: "Error", icon: "circle-exclamation", badge: "danger", borderColor: "status-danger", iconColor: "status-danger" },
  unknown: { label: "Unknown", icon: "warning", badge: "warning", borderColor: "status-warning", iconColor: "status-warning" },
}

function renderAutomationsBody(
  input: PanelViewInput,
  _settings: RailSettings,
  isCompact: boolean,
): any {
  const { ui, view, state, isLive } = input

  if (!state || !state.directory) {
    return ui.col(
      { key: "rail-automations-no-workspace", w: "full", grow: 1, center: true, pad: 24, gap: 8 },
      [
        ui.icon("refresh", { size: 22, color: "icon-weak" }),
        ui.text("No active workspace", TEXT_TITLE),
        ui.text(
          "Open a session in a workspace to inspect its scoped automations.",
          { size: 12, color: "text-weak", textAlign: "center", maxW: 320 },
        ),
      ],
    )
  }

  const snapshot = state.snapshot

  if (state.loading && !snapshot) {
    return ui.col(
      { key: "rail-automations-loading", w: "full", grow: 1, center: true, pad: 24, gap: 10 },
      [
        ui.loader(),
        ui.text("Loading automations…", { size: 12, color: "text-weak" }),
      ],
    )
  }

  if ((state.error || !isLive) && !snapshot) {
    return ui.col(
      { key: "rail-automations-error", w: "full", grow: 1, center: true, pad: 24, gap: 10 },
      [
        ui.icon("circle-exclamation", { size: 22, color: "status-danger" }),
        ui.text(!isLive ? "Server offline" : "Unable to load automations", TEXT_TITLE),
        ui.text(
          state.error ? LOAD_FAILURE : "Connect to your Escoffier server to view automation status.",
          { size: 12, color: "text-weak", textAlign: "center", maxW: 360 },
        ),
        ui.button({
          key: "rail-automations-error-retry",
          text: "Try again",
          icon: "refresh",
          size: "small",
          variant: "outline",
          onPress: view.Handler(() => input.onRefresh()),
        }),
      ],
    )
  }

  if (!snapshot) return null

  if (snapshot.automations === null) {
    return ui.col(
      { key: "rail-automations-unknown", w: "full", grow: 1, center: true, pad: 24, gap: 10 },
      [
        ui.icon("warning", { size: 22, color: "status-warning" }),
        ui.text("Automation inventory unknown", TEXT_TITLE),
        ui.text(
          "This server snapshot did not include automation metadata.",
          { size: 12, color: "text-weak", textAlign: "center", maxW: 340 },
        ),
        ui.button({
          key: "rail-automations-unknown-retry",
          text: "Refresh",
          icon: "refresh",
          size: "small",
          variant: "outline",
          onPress: view.Handler(() => input.onRefresh()),
        }),
      ],
    )
  }

  if (snapshot.automations.length === 0) {
    return ui.col(
      { key: "rail-automations-empty", w: "full", grow: 1, center: true, pad: 24, gap: 10 },
      [
        ui.icon("circle-check", { size: 22, color: "icon-weak" }),
        ui.text("No automations configured", TEXT_TITLE),
        ui.text(
          "No scheduled jobs are registered for this workspace policy.",
          { size: 12, color: "text-weak", textAlign: "center", maxW: 340 },
        ),
      ],
    )
  }

  const summary = summarizeAutomations(snapshot.automations)
  const notice = state.automationNotice ?? null

  const scopeNotice = ui.frame(
    {
      key: "rail-automations-scope",
      direction: "row",
      w: "full",
      px: 10,
      py: 7,
      gap: 7,
      align: "center",
      radius: 8,
      fill: "bg-weak",
      border: "border-weak",
      borderWidth: 1,
    },
    [
      ui.icon("checklist", { size: 12, color: "icon-weak" }),
      ui.text(
        "Read-only view · Zero idle AI calls. Schedule actions never mutate directly — they route through consent-gated pass_schedule in Head Chef.",
        { size: 11, color: "text-weak", grow: 1, wrap: true },
      ),
    ],
  )

  const noticeBanner = notice
    ? ui.frame(
        {
          key: "rail-automations-notice",
          direction: "col",
          w: "full",
          px: 10,
          py: 8,
          gap: 6,
          radius: 8,
          fill: notice.allowed ? "surface-1" : "status-warning-bg",
          border: notice.allowed ? "accent" : "status-warning",
          borderWidth: 1,
          label: `Schedule control notice for ${notice.jobId}`,
        },
        [
          ui.row({ w: "full", align: "center", gap: 8, wrap: isCompact }, [
            ui.icon(notice.allowed ? "clock" : "warning", {
              size: 13,
              color: notice.allowed ? "accent" : "status-warning",
            }),
            ui.text(notice.message, {
              size: 11,
              color: "text-strong",
              grow: 1,
              wrap: true,
            }),
            ui.button({
              key: "rail-automations-notice-dismiss",
              text: "Dismiss",
              size: "small",
              variant: "ghost",
              label: "Dismiss schedule guidance notice",
              onPress: view.Handler(() => input.onDismissAutomationNotice?.()),
            }),
          ]),
          notice.command
            ? ui.text(notice.command, {
                key: "rail-automations-notice-cmd",
                size: 11,
                mono: true,
                color: "text-base",
                wrap: true,
              })
            : null,
        ],
      )
    : null

  const summaryTiles = [
    renderAutomationSummaryTile(ui, "Jobs", summary.total, "total", "text-strong", "icon-base"),
    renderAutomationSummaryTile(ui, "Active", summary.active, "active", summary.active > 0 ? "status-success" : "text-strong", summary.active > 0 ? "status-success" : "icon-weak"),
    renderAutomationSummaryTile(ui, "Paused", summary.paused, "paused", "text-strong", "icon-weak"),
    renderAutomationSummaryTile(ui, "Running", summary.locked, "locked", summary.locked > 0 ? "accent" : "text-strong", summary.locked > 0 ? "accent" : "icon-weak"),
    renderAutomationSummaryTile(ui, "Errors", summary.errors, "errors", summary.errors > 0 ? "status-danger-strong" : "text-strong", summary.errors > 0 ? "status-danger" : "icon-weak"),
  ]

  return ui.col(
    {
      key: "rail-automations-view",
      w: "full",
      grow: 1,
      pad: 12,
      gap: 10,
      scrollY: true,
    },
    [
      scopeNotice,
      noticeBanner,
      ui.row(
        {
          key: "rail-automations-summary",
          w: "full",
          gap: 8,
          cols: isCompact ? 3 : summaryTiles.length,
        },
        summaryTiles,
      ),
      ui.col(
        { key: "rail-automations-list", w: "full", gap: 10 },
        snapshot.automations.map((auto) => renderAutomationCard(input, auto, isCompact)),
      ),
    ],
  )
}

function renderAutomationSummaryTile(
  ui: any,
  label: string,
  count: number,
  key: string,
  valueColor: string,
  dotColor: string,
): any {
  return ui.frame(
    {
      key: `rail-automation-summary-${key}`,
      direction: "col",
      px: 10,
      py: 8,
      gap: 3,
      radius: 9,
      fill: "surface-1",
      border: "border-weak",
      borderWidth: 1,
      label: `${count} ${label.toLowerCase()} automations`,
    },
    [
      ui.text(String(count), {
        size: 16,
        weight: "semibold",
        color: valueColor,
        tabular: true,
      }),
      ui.row({ align: "center", gap: 5 }, [
        ui.frame({ w: 6, h: 6, radius: 3, fill: dotColor }),
        ui.text(label, TEXT_MUTED),
      ]),
    ],
  )
}

function renderAutomationCard(
  input: PanelViewInput,
  auto: RailAutomation,
  isCompact: boolean,
): any {
  const { ui, view, state } = cardInput(input, `automation:${auto.jobId}`)
  const status = deriveAutomationStatus(auto)
  const meta = AUTOMATION_STATUS_META[status]
  const expanded = Boolean(state?.expandedAutomations.has(auto.jobId))
  const hasScheduleRecord = auto.counts.skips !== null
  const controlsAvailable = auto.controls?.available === true
  const disabledReason =
    auto.controls === null
      ? "Controls unknown on this server snapshot"
      : auto.controls.reason === "not_head_location"
        ? "Controls unavailable: not the Head Chef location"
        : auto.controls.reason === "head_agent_unavailable"
          ? "Controls unavailable: head-chef agent unavailable"
          : "Controls unavailable"

  const stationsText =
    auto.stations === null
      ? "Stations: unknown"
      : auto.stations.length === 0
        ? "Stations: none"
        : `Stations: ${auto.stations.join(", ")}`

  const latestEntry = auto.history.length > 0 ? auto.history[auto.history.length - 1] : null
  const countLabel = (val: number | null) => (val === null ? "Unknown" : String(val))

  const headerRow = ui.row({ w: "full", align: "center", gap: 7, wrap: true }, [
    ui.icon(meta.icon, { size: 14, color: meta.iconColor }),
    ui.text(auto.jobId, {
      field: "job",
      size: 13,
      weight: "semibold",
      color: "text-strong",
      mono: true,
      truncate: true,
    }),
    ui.badge({
      key: `rail-automation-status-${auto.jobId}`,
      text: meta.label,
      variant: meta.badge,
    }),
    ui.badge({
      field: "kind",
      text: auto.kind === "deterministic" ? "Deterministic" : "Agent",
      variant: "subtle",
    }),
    ui.spacer(),
    auto.repo
      ? ui.badge({ field: "repo", text: auto.repo, variant: "neutral", mono: true })
      : null,
  ])

  const metaRow = ui.row({ ...ROW_WRAP, w: "full" }, [
    ui.text(stationsText, { field: "stations", size: 11, color: "text-weak", mono: auto.stations !== null && auto.stations.length > 0 }),
    ui.text("·", { ...TEXT_MUTED, field: "separator" }),
    ui.text(formatCadence(auto), { field: "cadence", size: 11, color: "text-weak", mono: true }),
  ])

  const timingRow = ui.row(
    { w: "full", gap: 10, cols: isCompact ? 1 : 3 },
    [
      renderAutomationField(ui, "Next run", formatTimestampLabel(auto.nextDue, "Unknown")),
      renderAutomationField(
        ui,
        "Last attempt",
        formatTimestampLabel(auto.lastAttempt, hasScheduleRecord ? "Never" : "Unknown"),
      ),
      renderAutomationField(
        ui,
        "Last success",
        formatTimestampLabel(auto.lastSuccess, hasScheduleRecord ? "Never" : "Unknown"),
      ),
    ],
  )

  const countsRow = ui.row({ ...ROW_WRAP, w: "full", gap: 8 }, [
    ui.badge({
      key: `rail-automation-runs-${auto.jobId}`,
      text: `Runs: ${countLabel(auto.counts.runs)}`,
      variant: auto.counts.runs === null ? "subtle" : "neutral",
      mono: true,
    }),
    ui.badge({
      key: `rail-automation-agents-${auto.jobId}`,
      text: `Agents: ${countLabel(auto.counts.agents)}`,
      variant: auto.counts.agents === null ? "subtle" : "neutral",
      mono: true,
    }),
    ui.badge({
      key: `rail-automation-skips-${auto.jobId}`,
      text: `Skips: ${countLabel(auto.counts.skips)}`,
      variant: auto.counts.skips === null ? "subtle" : "neutral",
      mono: true,
    }),
    latestEntry
      ? ui.text(`Latest skips: ${formatSkipBreakdown(latestEntry.skips)}`, {
          key: `rail-automation-latest-skips-${auto.jobId}`,
          size: 11,
          color: "text-weaker",
        })
      : null,
  ])

  const alertNodes: any[] = []
  if (auto.lockActive) {
    alertNodes.push(
      ui.frame(
        {
          key: `rail-automation-lock-${auto.jobId}`,
          direction: "row",
          w: "full",
          px: 9,
          py: 6,
          gap: 6,
          align: "center",
          radius: 7,
          fill: "surface-2",
          border: "accent",
          borderWidth: 1,
        },
        [
          ui.icon("refresh", { size: 12, color: "accent" }),
          ui.text("A run is already active. The next run will wait.", {
            field: "active",
            size: 11,
            color: "text-strong",
            wrap: true,
          }),
        ],
      ),
    )
  }
  if (auto.lastError) {
    alertNodes.push(
      ui.frame(
        {
          key: `rail-automation-error-${auto.jobId}`,
          direction: "row",
          w: "full",
          px: 9,
          py: 6,
          gap: 6,
          align: "center",
          radius: 7,
          fill: "status-danger-bg",
          border: "status-danger",
          borderWidth: 1,
        },
        [
          ui.icon("circle-exclamation", { size: 12, color: "status-danger" }),
          ui.text("The last run had a problem. Head Chef will check it.", {
            field: "error",
            size: 11,
            color: "status-danger-strong",
            wrap: true,
          }),
        ],
      ),
    )
  }

  const linkItems: any[] = []
  if (auto.activeIssueUrl && isSafeGitHubIssueUrl(auto.activeIssueUrl)) {
    linkItems.push(
      ui.action({
        key: `rail-automation-issue-${auto.jobId}`,
        text: auto.activeSource ?? "Open issue",
        icon: "outline-arrow-up-right",
        size: "small",
        variant: "ghost",
        label: `Open linked GitHub issue for ${auto.jobId}`,
        onPress: cardPress(view, () => input.onOpenUrl(auto.activeIssueUrl as string)),
      }),
    )
  } else if (auto.activeSource) {
    linkItems.push(ui.text(`Source: ${auto.activeSource}`, { field: "source", ...TEXT_SUBTLE, mono: true }))
  }
  if (auto.activeOrderId) {
    linkItems.push(
      ui.action({
        key: `rail-automation-order-${auto.jobId}`,
        text: `Order: ${auto.activeOrderId}`,
        icon: "checklist",
        size: "small",
        variant: "ghost",
        label: `Open order ${auto.activeOrderId} on Board`,
        onPress: cardPress(view, () => input.onOpenOrder?.(auto.activeOrderId as string)),
      }),
    )
  }

  const secondaryAction: RailAutomationAction = auto.paused ? "resume" : "pause"
  const secondaryLabel = auto.paused ? "Resume" : "Pause"
  const controlsRow = ui.row({ w: "full", align: "center", gap: 6, wrap: true }, [
    ui.button({
      key: `rail-automation-run-${auto.jobId}`,
      text: "Run now",
      icon: "refresh",
      size: "small",
      variant: "outline",
      disabled: !controlsAvailable,
      label: `Request manual run for ${auto.jobId} via pass_schedule`,
      onPress: cardPress(view, () => input.onRequestAutomationAction?.(auto.jobId, "run")),
    }),
    ui.button({
      key: `rail-automation-toggle-${auto.jobId}`,
      text: secondaryLabel,
      icon: auto.paused ? "circle-check" : "clock",
      size: "small",
      variant: "outline",
      disabled: !controlsAvailable,
      label: `Request ${secondaryAction} for ${auto.jobId} via pass_schedule`,
      onPress: cardPress(view, () => input.onRequestAutomationAction?.(auto.jobId, secondaryAction)),
    }),
    !controlsAvailable
      ? ui.text(disabledReason, {
          key: `rail-automation-controls-hint-${auto.jobId}`,
          size: 11,
          color: "text-weaker",
          wrap: true,
        })
      : ui.text("Routes through Head Chef consent", {
          field: "consent",
          size: 11,
          color: "text-weaker",
        }),
    ui.spacer(),
    auto.history.length > 0
      ? ui.action({
          key: `rail-automation-history-toggle-${auto.jobId}`,
          text: expanded ? `Hide history (${auto.history.length})` : `History (${auto.history.length})`,
          icon: expanded ? "chevron-down" : "chevron-right",
          size: "small",
          variant: "ghost",
          label: `${expanded ? "Collapse" : "Expand"} run history for ${auto.jobId}`,
          onPress: cardPress(view, () => input.onToggleAutomation?.(auto.jobId)),
        })
      : ui.text("No run history recorded", { ...TEXT_MUTED, field: "empty" }),
  ])

  const children: any[] = [
    headerRow,
    metaRow,
    timingRow,
    countsRow,
    ...alertNodes,
    ...(linkItems.length > 0 ? [ui.row({ ...ROW_WRAP, w: "full" }, linkItems)] : []),
    ui.divider({ my: 1 }),
    controlsRow,
  ]

  if (expanded && auto.history.length > 0) {
    children.push(ui.divider({ my: 1 }))
    children.push(
      ui.col(
        {
          key: `rail-automation-history-${auto.jobId}`,
          w: "full",
          gap: 6,
          role: "list",
          label: `History for ${auto.jobId}`,
        },
        [...auto.history].reverse().map((entry, idx) =>
          ui.frame(
            {
              key: `rail-automation-hist-${auto.jobId}-${entry.runId || idx}`,
              direction: "col",
              w: "full",
              px: 8,
              py: 6,
              gap: 3,
              radius: 6,
              fill: "surface-2",
              border: "border-weak",
              borderWidth: 1,
              role: "listitem",
            },
            [
              ui.row({ ...ROW_WRAP, w: "full", gap: 6 }, [
                ui.text(formatTimestampLabel(entry.at, "Unknown"), {
                  field: `run:${entry.runId || idx}:at`,
                  size: 11,
                  mono: true,
                  color: "text-weak",
                }),
                ui.badge({ field: `run:${entry.runId || idx}:status`, text: RUN_LABELS.get(entry.status) ?? "Unknown", variant: nodeStateBadgeVariant(entry.status) }),
                entry.reason
                  ? ui.text(entry.status === "skipped"
                    ? "This run was skipped. Head Chef can check the schedule."
                    : "The schedule recorded a problem. Head Chef can check this run.", { field: `run:${entry.runId || idx}:reason`, size: 11, color: "text-base", wrap: true })
                  : null,
                ui.spacer(),
                ui.text(formatSkipBreakdown(entry.skips), { field: `run:${entry.runId || idx}:skips`, size: 11, color: "text-weaker" }),
              ]),
              entry.issueUrl && isSafeGitHubIssueUrl(entry.issueUrl) || entry.orderId
                ? ui.row({ ...ROW_WRAP, w: "full", gap: 6 }, [
                    entry.issueUrl && isSafeGitHubIssueUrl(entry.issueUrl)
                      ? ui.action({
                          key: `rail-automation-hist-issue-${auto.jobId}-${idx}`,
                          text: entry.issueNumber ? `Issue #${entry.issueNumber}` : "Open issue",
                          icon: "outline-arrow-up-right",
                          size: "small",
                          variant: "ghost",
                          onPress: cardPress(view, () => input.onOpenUrl(entry.issueUrl as string)),
                        })
                      : null,
                    entry.orderId
                      ? ui.action({
                          key: `rail-automation-hist-order-${auto.jobId}-${idx}`,
                          text: `Order: ${entry.orderId}`,
                          size: "small",
                          variant: "ghost",
                          onPress: cardPress(view, () => input.onOpenOrder?.(entry.orderId as string)),
                        })
                      : null,
                  ])
                : null,
            ],
          ),
        ),
      ),
    )
  }

  return ui.frame(
    {
      key: `rail-automation-card-${auto.jobId}`,
      direction: "col",
      w: "full",
      pad: 12,
      gap: 8,
      radius: 10,
      fill: "surface-1",
      border: meta.borderColor,
      borderWidth: status === "error" || status === "locked" ? 1.5 : 1,
      label: `Automation ${auto.jobId}, status ${meta.label}, ${stationsText}`,
    },
    children,
  )
}

function renderAutomationField(ui: any, label: string, value: string): any {
  return ui.col({ gap: 1, minW: 0 }, [
    ui.text(label, { ...TEXT_MUTED, field: `${label}:label` }),
    ui.text(value, { field: `${label}:value`, size: 11, color: value === "Unknown" ? "text-weaker" : "text-base", mono: value !== "Unknown" && value !== "Never", truncate: true }),
  ])
}
