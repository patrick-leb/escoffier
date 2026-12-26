import { For, Show, createEffect, createMemo, onCleanup } from "solid-js"
import { usePlugin } from "@opencode/plugin/tui"
import {
  RAIL_STATION_FILTERS,
  RAIL_STATIONS_CAP_NOTICE,
  STATION_STATUS_LABELS,
  filterStations,
  formatAssignmentStatus,
  formatCapacity,
  formatCapacityPips,
  formatElapsed,
  formatStationCount,
  isQuietAssignment,
  isSupervisorAttentionNeeded,
  resolveRailTheme,
  scrollContainerToItem,
  summarizeStations,
  truncateText,
} from "../model.js"

export interface StationsViewProps {
  readonly stations: any[] | null
  readonly settings: any
  readonly asOf: number
  readonly filter: string
  readonly selectedIndex: number
  readonly width: number
  readonly onSelectFilter: (filter: string) => void
  readonly onSelectIndex: (index: number) => void
}

function stationStatusColor(status: string, colors: ReturnType<typeof resolveRailTheme>) {
  if (status === "blocked") return colors.error
  if (status === "held") return colors.warning
  if (status === "cooking") return colors.info
  if (status === "queued") return colors.textBase
  return colors.textFaint
}

function assignmentStatusColor(status: string, colors: ReturnType<typeof resolveRailTheme>) {
  if (status === "failed") return colors.error
  if (status === "uncertain" || status === "held") return colors.warning
  if (status === "running" || status === "leased") return colors.info
  return colors.textMuted
}

export function StationsView(props: StationsViewProps) {
  const context = usePlugin()
  const colors = createMemo(() => resolveRailTheme(context.theme))
  const summary = createMemo(() => summarizeStations(props.stations))
  const visible = createMemo(() => filterStations(props.stations ?? [], props.filter))
  const contentWidth = createMemo(() => Math.max(28, props.width - 6))
  const isNarrow = createMemo(() => props.width < 68)
  let scrollRef: any = null
  const rowRefs = new Map<string, any>()

  createEffect(() => {
    const list = visible()
    const idx = props.selectedIndex
    const filter = props.filter
    void filter
    if (list.length === 0) return
    const clampedIdx = Math.max(0, Math.min(list.length - 1, idx))
    const station = list[clampedIdx]
    if (!station) return

    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const syncScroll = () => {
      if (cancelled) return
      const rowEl = rowRefs.get(station.id)
      scrollContainerToItem(scrollRef, rowEl, {
        isFirst: clampedIdx === 0,
        isLast: clampedIdx === list.length - 1,
      })
    }

    syncScroll()
    queueMicrotask(syncScroll)
    timer = setTimeout(syncScroll, 0)
    if (timer && typeof (timer as any).unref === "function") {
      ;(timer as any).unref()
    }
    onCleanup(() => {
      cancelled = true
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
    })
  })

  function filterLabel(filterId: string) {
    const s = summary()
    if (filterId === "active") return `In Pass (${formatStationCount(s.active, s.capped)})`
    if (filterId === "idle") return `Pass idle (${formatStationCount(s.idle, s.capped)})`
    return `All (${formatStationCount(s.total, s.capped)})`
  }

  return (
    <Show
      when={props.stations !== null}
      fallback={
        <box
          flexDirection="column"
          flexGrow={1}
          justifyContent="center"
          alignItems="center"
          gap={1}
          border={true}
          borderColor={colors().warning}
        >
          <text fg={colors().warning}>Station inventory unknown</text>
          <text fg={colors().textMuted}>
            This server snapshot did not include registered station metadata.
          </text>
          <text fg={colors().textFaint}>Press r to refresh.</text>
        </box>
      }
    >
      <Show
        when={(props.stations?.length ?? 0) > 0}
        fallback={
          <box
            flexDirection="column"
            flexGrow={1}
            justifyContent="center"
            alignItems="center"
            gap={1}
            border={true}
            borderColor={colors().border}
          >
            <text fg={colors().textBase}>No stations registered</text>
            <text fg={colors().textMuted}>
              Register a station manifest in this workspace policy to see live station status here.
            </text>
          </box>
        }
      >
        <box flexDirection="column" flexGrow={1} gap={1}>
          {/* Summary + Filter bar */}
          <box
            flexDirection={isNarrow() ? "column" : "row"}
            justifyContent="space-between"
            alignItems={isNarrow() ? "flex-start" : "center"}
            gap={1}
          >
            <box flexDirection="row" gap={2}>
              <text fg={colors().textBase}>
                {`Registered: ${formatStationCount(summary().total, summary().capped)}`}
              </text>
              <text fg={summary().cooking > 0 ? colors().info : colors().textMuted}>
                {`Cooking: ${formatStationCount(summary().cooking, summary().capped)}`}
              </text>
              <text fg={colors().textMuted}>
                {`Pass idle: ${formatStationCount(summary().idle, summary().capped)}`}
              </text>
              <Show when={summary().queued > 0}>
                <text fg={colors().textBase}>
                  {`Queued: ${formatStationCount(summary().queued, summary().capped)}`}
                </text>
              </Show>
              <Show when={summary().held > 0}>
                <text fg={colors().warning}>
                  {`Held: ${formatStationCount(summary().held, summary().capped)}`}
                </text>
              </Show>
              <Show when={summary().blocked > 0}>
                <text fg={colors().error}>
                  {`Blocked: ${formatStationCount(summary().blocked, summary().capped)}`}
                </text>
              </Show>
            </box>

            <box flexDirection="row" gap={1}>
              <For each={RAIL_STATION_FILTERS}>
                {(filterId) => {
                  const active = () => props.filter === filterId
                  return (
                    <box
                      paddingLeft={1}
                      paddingRight={1}
                      backgroundColor={active() ? colors().bgSelection : colors().bgRaised}
                      onMouseUp={() => props.onSelectFilter(filterId)}
                    >
                      <text fg={active() ? colors().textSelection : colors().textMuted}>
                        {filterLabel(filterId)}
                      </text>
                    </box>
                  )
                }}
              </For>
            </box>
          </box>

          <text fg={colors().textFaint}>
            Pass reservations only — occupancy and Pass-idle status reflect Pass ledger reservations, not board-wide availability.
          </text>

          <Show when={summary().capped}>
            <box paddingLeft={1} paddingRight={1} backgroundColor={colors().warningBg}>
              <text fg={colors().warning}>{`▲ ${RAIL_STATIONS_CAP_NOTICE}`}</text>
            </box>
          </Show>

          {/* Stations list */}
          <Show
            when={visible().length > 0}
            fallback={
              <box
                flexDirection="column"
                flexGrow={1}
                justifyContent="center"
                alignItems="center"
                gap={1}
                border={true}
                borderColor={colors().border}
              >
                <text fg={colors().textBase}>
                  {props.filter === "active"
                    ? summary().capped
                      ? `All ${summary().total} shown stations are currently Pass-idle (no Pass reservations). ${RAIL_STATIONS_CAP_NOTICE}.`
                      : `All ${summary().total} registered station${summary().total === 1 ? " is" : "s are"} currently Pass-idle (no Pass reservations).`
                    : summary().capped
                      ? `All ${summary().total} shown stations are currently active in Pass. ${RAIL_STATIONS_CAP_NOTICE}.`
                      : `All ${summary().total} registered station${summary().total === 1 ? " is" : "s are"} currently active in Pass.`}
                </text>
                <text fg={colors().textMuted}>Press f or 1 to show all stations.</text>
              </box>
            }
          >
            <scrollbox
              ref={(el: any) => {
                scrollRef = el
              }}
              flexGrow={1}
              flexDirection="column"
              gap={1}
            >
              <For each={visible()}>
                {(station, idx) => {
                  onCleanup(() => {
                    rowRefs.delete(station.id)
                  })
                  const isSelected = () => idx() === props.selectedIndex
                  const highlightApproval = () =>
                    Boolean(props.settings?.highlightApprovals ?? true) && Boolean(station.needsApproval)
                  const borderColor = () => {
                    if (isSelected()) return highlightApproval() ? colors().warning : colors().accent
                    if (station.blocked) return colors().error
                    if (highlightApproval()) return colors().warning
                    if (station.status === "cooking") return colors().info
                    return colors().border
                  }
                  const bgColor = () => {
                    if (isSelected()) return colors().bgSelection
                    if (highlightApproval()) return colors().warningBg
                    return colors().bgRaised
                  }
                  const statusLabel = () =>
                    STATION_STATUS_LABELS[station.status as keyof typeof STATION_STATUS_LABELS] ?? station.status
                  const pips = () => formatCapacityPips(station)
                  const capText = () => formatCapacity(station)
                  const innerW = () => Math.max(20, contentWidth() - 4)

                  return (
                    <box
                      ref={(el: any) => {
                        if (el) rowRefs.set(station.id, el)
                        else rowRefs.delete(station.id)
                      }}
                      flexDirection="column"
                      paddingLeft={1}
                      paddingRight={1}
                      paddingTop={0}
                      paddingBottom={0}
                      marginBottom={1}
                      border={true}
                      borderColor={borderColor()}
                      backgroundColor={bgColor()}
                      onMouseUp={() => props.onSelectIndex(idx())}
                    >
                      {/* Station header row */}
                      <box flexDirection="row" justifyContent="space-between" gap={1}>
                        <box flexDirection="row" gap={1}>
                          <text fg={isSelected() ? colors().textSelection : colors().textBase}>
                            {`${isSelected() ? "▸ " : ""}${truncateText(station.id, Math.max(12, Math.floor(innerW() * 0.4)))}`}
                          </text>
                          <text fg={stationStatusColor(station.status, colors())}>
                            {`[${statusLabel()}]`}
                          </text>
                          <Show when={highlightApproval()}>
                            <text fg={colors().warning}>▲ APPROVAL</text>
                          </Show>
                          <Show when={station.blocked}>
                            <text fg={colors().error}>! BLOCKED</text>
                          </Show>
                        </box>

                        <box flexDirection="row" gap={1}>
                          <Show when={pips().length > 0}>
                            <text fg={stationStatusColor(station.status, colors())}>{pips()}</text>
                          </Show>
                          <text fg={colors().textMuted}>{capText()}</text>
                        </box>
                      </box>

                      {/* Station meta row (agent + queued) */}
                      <box flexDirection="row" justifyContent="space-between" gap={1}>
                        <Show when={props.settings?.showAgent !== false}>
                          <text fg={station.agent ? colors().textMuted : colors().textFaint}>
                            {station.agent ? `Agent: ${station.agent}` : "Agent: unknown"}
                          </text>
                        </Show>
                        <Show when={station.queuedCount > 0}>
                          <text fg={colors().textMuted}>
                            {`${station.queuedCount} queued in Pass`}
                          </text>
                        </Show>
                      </box>

                      <Show when={station.supervisor}>
                        {(() => {
                          const sup = station.supervisor
                          const needsAttention = isSupervisorAttentionNeeded(sup)
                          const parts = [`Supervisor: ${sup.status}`]
                          if (sup.knowledgePending > 0) parts.push(`${sup.knowledgePending} knowledge pending`)
                          if (sup.compactions > 0) parts.push(`${sup.compactions} compact`)
                          if (sup.estimatedTokens !== null && sup.estimatedTokens > 0) {
                            parts.push(
                              sup.estimatedTokens < 1000
                                ? `${sup.estimatedTokens} tok`
                                : `${(sup.estimatedTokens / 1000).toFixed(sup.estimatedTokens < 10_000 ? 1 : 0)}k tok`,
                            )
                          }
                          if (sup.lastError) parts.push("The supervisor reported a problem. Head Chef will check it.")
                          return (
                            <text fg={needsAttention ? colors().warning : colors().textFaint}>
                              {parts.join(" · ")}
                            </text>
                          )
                        })()}
                      </Show>

                      {/* Active Pass reservations */}
                      <Show
                        when={station.active.length > 0}
                        fallback={
                          <text fg={colors().textFaint}>
                            {station.status === "queued"
                              ? `Queued in Pass · ${station.queuedCount} node${station.queuedCount === 1 ? "" : "s"} waiting`
                              : "No Pass reservations"}
                          </text>
                        }
                      >
                        <box flexDirection="column" gap={0} paddingTop={0}>
                          <For each={station.active}>
                            {(assignment) => {
                              const assignLabel = () => formatAssignmentStatus(assignment, props.asOf)
                              const assignColor = () =>
                                isQuietAssignment(assignment, props.asOf)
                                  ? colors().warning
                                  : assignmentStatusColor(assignment.status, colors())
                              const assignApproval = () =>
                                Boolean(props.settings?.highlightApprovals ?? true) &&
                                Boolean(assignment.needsApproval)
                              const timeLabel = () => {
                                if (props.settings?.showElapsedTime === false) return ""
                                return assignment.updatedAt !== null
                                  ? `order updated ${formatElapsed(assignment.updatedAt, props.asOf)} ago`
                                  : "order updated unknown"
                              }
                              const chefLabel = () => {
                                if (props.settings?.showAgent === false || assignment.status === "reserved") return ""
                                return assignment.agent ?? "agent unknown"
                              }

                              return (
                                <box flexDirection="row" justifyContent="space-between" gap={1}>
                                  <box flexDirection="row" gap={1}>
                                    <text fg={colors().textBase}>
                                      {`• ${truncateText(assignment.orderId, Math.max(10, Math.floor(innerW() * 0.3)))}`}
                                    </text>
                                    <text fg={colors().textMuted}>{`· ${assignment.nodeId}`}</text>
                                    <text fg={assignColor()}>
                                      {`[${assignLabel()}]`}
                                    </text>
                                    <Show when={chefLabel().length > 0}>
                                      <text fg={assignment.agent ? colors().textMuted : colors().textFaint}>
                                        {truncateText(chefLabel(), 20)}
                                      </text>
                                    </Show>
                                    <Show when={assignApproval()}>
                                      <text fg={colors().warning}>▲</text>
                                    </Show>
                                    <Show when={assignment.blocked}>
                                      <text fg={colors().error}>!</text>
                                    </Show>
                                  </box>
                                  <Show when={timeLabel().length > 0}>
                                    <text fg={colors().textFaint}>{timeLabel()}</text>
                                  </Show>
                                </box>
                              )
                            }}
                          </For>
                        </box>
                      </Show>
                    </box>
                  )
                }}
              </For>
            </scrollbox>
          </Show>
        </box>
      </Show>
    </Show>
  )
}
