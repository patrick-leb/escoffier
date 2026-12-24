import {
  DEFAULT_RAIL_SETTINGS,
  RAIL_COLUMNS,
  RAIL_MAX_STATIONS,
  RAIL_PAGE_SIZE,
  clampPollIntervalSeconds,
  filterStations,
  formatElapsed,
  formatFreshness,
  formatOrderUpdated,
  isQuietAssignment,
  summarizeStations,
  workspaceLabel,
} from "./contract.ts"
import type {
  RailAssignmentStatus,
  RailCard,
  RailColumn,
  RailNode,
  RailProgress,
  RailSettings,
  RailStation,
  RailStationAssignment,
  RailStationStatus,
} from "./contract.ts"
import { deriveMode, hasPendingQuery } from "./store.ts"
import type {
  CompactColumnFilter,
  LocationState,
  RailPanelTab,
  StationFilter,
} from "./store.ts"

const COLUMN_META: Record<
  RailColumn,
  { title: string; icon: string; emptyHint: string }
> = {
  orders: {
    title: "Orders",
    icon: "checklist",
    emptyHint: "No queued orders",
  },
  cooking: {
    title: "Cooking",
    icon: "clock",
    emptyHint: "Nothing cooking",
  },
  served: {
    title: "Served",
    icon: "circle-check",
    emptyHint: "No served orders",
  },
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
const TEXT_CARD_ID = Object.freeze({
  size: 12,
  weight: "semibold" as const,
  color: "text-strong" as const,
  mono: true,
  truncate: true,
  grow: 1,
})
const TEXT_COUNT = Object.freeze({
  size: 14,
  weight: "semibold" as const,
  color: "text-strong" as const,
  tabular: true,
})
const TEXT_NODE_ID = Object.freeze({
  size: 11,
  color: "text-base" as const,
  mono: true,
  truncate: true,
})
const TEXT_NODE_STATION = Object.freeze({
  size: 11,
  color: "text-weak" as const,
  truncate: true,
})

const ROW_CENTER = Object.freeze({ align: "center" as const, gap: 6 })
const ROW_WRAP = Object.freeze({ wrap: true, align: "center" as const, gap: 4 })

export type BadgeTone = "neutral" | "accent" | "subtle" | "warning" | "danger" | "success"

export function stageBadgeVariant(stage: string, column: RailColumn): BadgeTone {
  const s = stage.toLowerCase()
  if (s.includes("cancel") || s.includes("dismiss")) return "neutral"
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
          : String(snapshot.counts.orders + snapshot.counts.cooking)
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
          ui.text(state.error, { size: 11, color: "status-danger-strong", grow: 1, truncate: true }),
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
    const { counts } = snapshot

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
  onOpenUrl: (url: string) => void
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

  const headerChildren: any[] = [
    ui.row({ w: "full", align: "center", gap: 8, wrap: isCompact }, [
      ui.icon("checklist", { size: 15, color: "icon-base" }),
      ui.text("Escoffier Rail", TEXT_TITLE),
      wsName
        ? ui.badge({ text: wsName, variant: "subtle", mono: true })
        : null,
      ui.segmented({
        key: "rail-view-tabs",
        value: activeTab,
        showLabels: true,
        items: [
          { id: "board", label: "Board", icon: "checklist" },
          { id: "stations", label: stationsLabel, icon: "clock" },
        ],
        onChange: view.Handler((ev: any) => {
          const val = ev?.value === "stations" ? "stations" : "board"
          input.onSelectTab(val)
        }),
      }),
      ui.spacer(),
      snapshot
        ? ui.text(formatFreshness(snapshot.asOf, nowMs), {
            size: 11,
            color: stale ? "status-warning" : "text-weaker",
            tabular: true,
            noWrap: true,
          })
        : null,
      ui.iconButton({
        key: "rail-refresh-btn",
        icon: "refresh",
        label: "Refresh rail",
        help: "Refresh snapshot",
        size: "small",
        variant: "ghost",
        disabled: !state?.directory || Boolean(state?.loading),
        onPress: view.Handler(() => input.onRefresh()),
      }),
    ]),
  ]

  if (activeTab === "board") {
    headerChildren.push(
      ui.row({ w: "full", align: "center", gap: 8, wrap: isCompact }, [
        ui.field({
          key: "rail-search-field",
          editor: searchEditor,
          placeholder: "Search orders or * for history…",
          icon: "magnifying-glass",
          clearable: query.length > 0,
          size: "small",
          grow: 1,
          minW: 160,
          disabled: !state?.directory,
          onSubmit: view.Handler((ev: any) => {
            input.onSubmitSearch(typeof ev?.text === "string" ? ev.text : searchEditor.Text())
          }),
        }),
        ui.segmented({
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
        }),
      ]),
    )
  }

  const headerNode = ui.frame(
    {
      key: "rail-header",
      direction: "col",
      w: "full",
      px: 14,
      py: 10,
      gap: 8,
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
      ? `Refresh failed (${state.error}) — showing cached data.`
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
  const { ui, view, state } = input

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
        ui.text(state.error, { size: 12, color: "text-weak", textAlign: "center", maxW: 360 }),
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

  if (snapshot.cards.length === 0) {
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

  const grouped: Record<RailColumn, RailCard[]> = {
    orders: [],
    cooking: [],
    served: [],
  }
  for (const card of snapshot.cards) {
    grouped[card.column].push(card)
  }

  if (isCompact) {
    const activeFilter = state.compactColumn
    const columnsToShow: RailColumn[] =
      activeFilter === "all" ? [...RAIL_COLUMNS] : [activeFilter]

    return ui.col({ key: "rail-compact-board", w: "full", grow: 1, pad: 12, gap: 10, scrollY: true }, [
      ui.segmented({
        key: "rail-compact-filter",
        w: "full",
        value: activeFilter,
        showLabels: true,
        items: [
          { id: "all", label: `All (${snapshot.cards.length})` },
          { id: "orders", label: `Orders (${snapshot.counts.orders})` },
          { id: "cooking", label: `Cooking (${snapshot.counts.cooking})` },
          { id: "served", label: `Served (${snapshot.counts.served})` },
        ],
        onChange: view.Handler((ev: any) => {
          const val = ev?.value
          if (val === "orders" || val === "cooking" || val === "served" || val === "all") {
            input.onSelectCompactColumn(val)
          }
        }),
      }),
      ...columnsToShow.map((col) =>
        renderColumn(input, col, grouped[col], snapshot.counts[col], settings, true),
      ),
    ])
  }

  return ui.row(
    {
      key: "rail-kanban-board",
      w: "full",
      grow: 1,
      pad: 12,
      gap: 10,
      align: "stretch",
    },
    RAIL_COLUMNS.map((col) =>
      renderColumn(input, col, grouped[col], snapshot.counts[col], settings, false),
    ),
  )
}

function renderColumn(
  input: PanelViewInput,
  column: RailColumn,
  cards: RailCard[],
  count: number,
  settings: RailSettings,
  stacked: boolean,
): any {
  const { ui, state } = input
  const meta = COLUMN_META[column]

  const activities = cards.flatMap((c) => c.nodes).map((n) => n.progress?.activity).filter((a) => a && a.state !== "unknown")
  const working = activities.reduce((sum, a) => sum + (a?.count ?? 0), 0)

  const cardNodes =
    cards.length === 0
      ? [
          ui.col({ w: "full", py: 18, center: true }, [
            ui.text(meta.emptyHint, TEXT_MUTED),
          ]),
        ]
      : cards.map((card) => {
          // Live and failed work shows its checklist at once; every other card opens on click.
          const toggleKey = opensByDefault(card) ? `closed:${card.id}` : card.id
          const toggled = Boolean(state?.expandedCards.has(toggleKey))
          return renderCard(input, card, settings, toggled !== opensByDefault(card), toggleKey)
        })

  return ui.frame(
    {
      key: `rail-col-${column}`,
      direction: "col",
      w: stacked ? "full" : undefined,
      grow: stacked ? 0 : 1,
      minW: 0,
      h: stacked ? undefined : "full",
      fill: "bg-weak",
      border: "border-weak",
      borderWidth: 1,
      radius: 8,
      pad: 8,
      gap: 8,
    },
    [
      ui.row({ w: "full", px: 4, py: 2, align: "center", gap: 6 }, [
        ui.icon(meta.icon, {
          size: 13,
          color:
            column === "cooking"
              ? "accent"
              : column === "served"
                ? "status-success"
                : "icon-weak",
        }),
        ui.text(meta.title, { size: 12, weight: "semibold", color: "text-strong", grow: 1 }),
        column === "cooking" && activities.length > 0 && !input.stale
          ? ui.badge({
              key: "rail-agents-working",
              text: `${agentCount(working)} working`,
              variant: working > 0 ? "accent" : "subtle",
            })
          : null,
        ui.badge({ text: String(count), variant: "subtle", mono: true }),
      ]),
      ui.col(
        {
          key: `rail-col-list-${column}`,
          w: "full",
          grow: stacked ? 0 : 1,
          gap: 8,
          scrollY: !stacked,
        },
        cardNodes,
      ),
    ],
  )
}

const agentCount = (n: number) => `${n} ${n === 1 ? "agent" : "agents"}`

const opensByDefault = (card: RailCard) =>
  (card.column === "cooking" || card.blocked) && card.nodes.some((n) => n.progress !== null)

function renderCard(
  input: PanelViewInput,
  card: RailCard,
  settings: RailSettings,
  expanded: boolean,
  toggleKey: string,
): any {
  const { ui, view, nowMs } = input
  const title = card.nodes.length === 1 ? card.nodes[0].progress?.title : null
  const showApprovalHighlight = settings.highlightApprovals && card.needsApproval
  const elapsedSource = card.startedAt ?? card.updatedAt ?? card.createdAt
  const elapsedLabel = settings.showElapsedTime ? formatElapsed(elapsedSource, nowMs) : ""

  const borderColor = showApprovalHighlight
    ? "status-warning"
    : card.blocked
      ? "status-danger"
      : "border-weak"

  const cardChildren: any[] = [
    ui.row(
      {
        key: `rail-card-header-${card.id}`,
        w: "full",
        align: "center",
        gap: 6,
        cursor: "pointer",
        focusable: true,
        label: `Toggle details for order ${card.id}`,
        onPress: view.Handler(() => input.onToggleCard(toggleKey)),
      },
      [
        ui.icon(expanded ? "chevron-down" : "chevron-right", {
          size: 13,
          color: "icon-weak",
        }),
        title ? ui.text(title, { ...TEXT_CARD_ID, mono: false }) : ui.text(card.id, TEXT_CARD_ID),
        elapsedLabel
          ? ui.text(elapsedLabel, {
              size: 11,
              color: "text-weaker",
              tabular: true,
              noWrap: true,
            })
          : null,
      ],
    ),
    title ? ui.text(card.id, { ...TEXT_MUTED, mono: true, truncate: true }) : null,
    ui.row(ROW_WRAP, [
      ui.badge({
        text: card.stage,
        variant: stageBadgeVariant(card.stage, card.column),
      }),
      showApprovalHighlight
        ? ui.badge({
            text: "Approval",
            variant: "warning",
            icon: "warning",
          })
        : null,
      card.blocked && !/fail|uncertain|block/i.test(card.stage)
        ? ui.badge({
            text: "Blocked",
            variant: "danger",
            icon: "circle-exclamation",
          })
        : null,
    ]),
  ]

  if (card.stations.length > 0 || (settings.showAgent && card.agent)) {
    const metaItems: any[] = card.stations.map((station) =>
      ui.badge({
        key: `rail-station-${card.id}-${station}`,
        text: station,
        variant: "neutral",
      }),
    )
    if (settings.showAgent && card.agent) {
      metaItems.push(
        ui.text(`· ${card.agent}`, {
          size: 11,
          color: "text-weak",
          truncate: true,
        }),
      )
    }
    cardChildren.push(ui.row(ROW_WRAP, metaItems))
  }

  if (expanded) {
    cardChildren.push(ui.divider({ my: 2 }))
    cardChildren.push(renderNodeDetails(input, card))
  }

  return ui.frame(
    {
      key: `rail-card-${card.id}`,
      direction: "col",
      w: "full",
      pad: 10,
      gap: 6,
      radius: 8,
      fill: "surface-1",
      border: borderColor,
      borderWidth: showApprovalHighlight ? 1.5 : 1,
    },
    cardChildren,
  )
}

function renderNodeDetails(input: PanelViewInput, card: RailCard): any {
  const { ui } = input
  if (card.nodes.length === 0) {
    return ui.text("No node details recorded.", TEXT_MUTED)
  }

  return ui.col(
    { key: `rail-card-nodes-${card.id}`, w: "full", gap: 4 },
    card.nodes.map((node: RailNode) => {
      const row = ui.row(
        {
          key: `rail-node-${card.id}-${node.id}`,
          w: "full",
          px: 6,
          py: 4,
          gap: 6,
          align: "center",
          radius: 5,
          fill: "surface-2",
        },
        [
          ui.text(node.id, TEXT_NODE_ID),
          ui.text(node.station, TEXT_NODE_STATION),
          ui.spacer(),
          ui.badge({
            text: node.state,
            variant: nodeStateBadgeVariant(node.state),
          }),
        ],
      )
      if (!node.progress) return row
      const list = renderChecklist(input, `${card.id}-${node.id}`, node.progress)
      if (card.nodes.length === 1) return list
      return ui.col({ key: `rail-node-group-${card.id}-${node.id}`, w: "full", gap: 4 }, [
        row,
        node.progress.title ? ui.text(node.progress.title, { ...TEXT_SUBTLE, wrap: true }) : null,
        list,
      ])
    }),
  )
}

const STEP_ICON_SIZE = 14

function renderStepIcon(input: PanelViewInput, status: string, spinning: boolean): any {
  const { ui } = input
  if (status === "completed") {
    return ui.icon("circle-check-bold", { size: STEP_ICON_SIZE, color: "status-success", role: "img", label: "Done" })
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

function renderChecklist(input: PanelViewInput, key: string, progress: RailProgress): any {
  const { ui, view, nowMs, stale, state } = input
  const { steps, facts, pr } = progress
  // Old data proves nothing about who works now.
  const activity = progress.activity && stale ? { state: "unknown" as const, count: 0, lastAt: null, agents: [] } : progress.activity
  const active = activity?.state === "active"
  const showElapsed = state?.snapshot?.settings.showElapsedTime !== false

  const activityLines: any[] = []
  if (active) {
    activityLines.push(ui.text(`${agentCount(activity.count)} working`, { size: 11, weight: "medium", color: "accent" }))
    for (const agent of activity.agents) {
      activityLines.push(
        ui.text(agent.title ? `${agent.role}: ${agent.title}` : agent.role, { ...TEXT_SUBTLE, truncate: true }),
      )
    }
    const unlisted = activity.count - activity.agents.length
    if (activity.agents.length > 0 && unlisted > 0) activityLines.push(ui.text(`and ${unlisted} more`, TEXT_SUBTLE))
  } else if (activity) {
    const last =
      showElapsed && activity.lastAt !== null ? ` (last activity ${formatElapsed(activity.lastAt, nowMs)} ago)` : ""
    activityLines.push(
      ui.text(activity.state === "idle" ? `No agent working right now${last}` : "Activity unknown", TEXT_SUBTLE),
    )
  }

  const rows = steps.map((step, i) => {
    const current = step.status === "in_progress"
    const here = current || step.status === "stopped"
    return ui.row({ key: `rail-step-${key}-${i}`, w: "full", gap: 8, align: "start", role: "listitem" }, [
      renderStepIcon(input, step.status, current && active && !view.reducedMotion),
      ui.col({ grow: 1, minW: 0, gap: 2 }, [
        ui.text(current && active && view.reducedMotion ? `${step.text} (working)` : step.text, {
          size: 12,
          weight: here ? "semibold" : "normal",
          color: here ? "text-strong" : step.status === "completed" ? "text-base" : "text-weaker",
          wrap: true,
        }),
        step.note
          ? ui.text(step.note, { size: 11, color: step.status === "stopped" ? "text-base" : "text-weak", wrap: true })
          : null,
        ...(here ? activityLines : []),
      ]),
    ])
  })

  const verified = [
    pr
      ? pr.url
        ? ui.button({
            key: `rail-pr-${key}`,
            text: `PR #${pr.number}`,
            icon: "outline-arrow-up-right",
            size: "small",
            variant: "ghost",
            onPress: view.Handler(() => input.onOpenUrl(pr.url as string)),
          })
        : ui.text(`PR #${pr.number}`, TEXT_SUBTLE)
      : null,
    facts.length > 0 ? ui.text(facts.join(" · "), { ...TEXT_SUBTLE, wrap: true }) : null,
  ].filter(Boolean)

  return ui.col({ key: `rail-steps-${key}`, w: "full", gap: 6, px: 4, py: 2 }, [
    ui.col({ w: "full", gap: 6, role: "list", label: "Progress" }, rows),
    verified.length > 0 ? ui.row({ ...ROW_WRAP, w: "full" }, verified) : null,
    progress.claimed ? ui.text("Steps written by the cook; the last one is checked.", TEXT_MUTED) : null,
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
          state.error || "Connect to your Escoffier server to view live station status.",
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
      size: 11,
      weight: isFull ? "semibold" : "medium",
      color: isFull ? "text-strong" : "text-weak",
      tabular: true,
      noWrap: true,
    }),
  )

  if (isFull) {
    items.push(ui.badge({ text: "At Pass cap", variant: station.blocked ? "danger" : "warning" }))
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

function renderStationCard(
  input: PanelViewInput,
  station: RailStation,
  settings: RailSettings,
): any {
  const { ui } = input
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
        text: "Approval",
        variant: "warning",
        icon: "warning",
      }),
    )
  }
  if (station.blocked) {
    metaChips.push(
      ui.badge({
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
              { size: 11, color: "text-weak", grow: 1, truncate: true },
            ),
          ],
        )
      : ui.col(
          { key: `rail-station-active-${station.id}`, w: "full", gap: 6 },
          [
            ...station.active.map((assignment) =>
              renderStationAssignment(input, station.id, assignment, settings),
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
        size: 13,
        weight: "semibold",
        color: "text-strong",
        mono: true,
        truncate: true,
      }),
      ui.badge({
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
  const { ui, nowMs } = input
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
        size: 11,
        color: assignment.agent ? "text-weak" : "text-weaker",
        mono: Boolean(assignment.agent),
        truncate: true,
      }),
    )
  }
  if (showApproval) {
    subItems.push(ui.badge({ text: "Approval", variant: "warning", icon: "warning" }))
  }
  if (assignment.blocked) {
    subItems.push(ui.badge({ text: "Blocked", variant: "danger", icon: "circle-exclamation" }))
  }
  if (orderUpdatedLabel) {
    subItems.push(ui.spacer())
    subItems.push(
      ui.text(orderUpdatedLabel, {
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
          size: 12,
          weight: "semibold",
          color: "text-strong",
          mono: true,
          truncate: true,
        }),
        ui.text(`· ${assignment.nodeId}`, {
          size: 11,
          color: "text-weak",
          mono: true,
          noWrap: true,
        }),
        ui.spacer(),
        ui.badge({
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
