import { createMemo, createSignal, onCleanup, Show } from "solid-js"
import { usePlugin } from "@opencode/plugin/tui"
import {
  countApprovalsAndBlocked,
  formatElapsed,
  getStaleState,
  isPaginatedSnapshot,
  resolveRailTheme,
  summarizeStations,
  truncateText,
} from "../model.js"

export interface SidebarSectionProps {
  readonly controller: any
  readonly collapsed: () => boolean
  readonly onToggleCollapse: () => void
  readonly onOpenRail: () => void
  readonly onOpenStations?: () => void
}

export function SidebarSection(props: SidebarSectionProps) {
  const context = usePlugin()
  const [railState, setRailState] = createSignal(props.controller.getState())
  const [nowMs, setNowMs] = createSignal(Date.now())

  const unsubscribe = props.controller.subscribe((next: any) => {
    setRailState(() => next)
    setNowMs(Date.now())
  })
  onCleanup(unsubscribe)

  const clockTimer = setInterval(() => {
    setNowMs(Date.now())
  }, 5000)
  if (typeof (clockTimer as any).unref === "function") {
    ;(clockTimer as any).unref()
  }
  onCleanup(() => clearInterval(clockTimer))

  const colors = createMemo(() => resolveRailTheme(context.theme))
  const snapshot = createMemo(() => railState().snapshot)
  const counts = createMemo(() => snapshot()?.counts ?? { orders: 0, cooking: 0, served: 0 })
  const settings = createMemo(() => snapshot()?.settings)
  const stations = createMemo(() => snapshot()?.stations ?? null)
  const stationSummary = createMemo(() => summarizeStations(stations()))
  const stationLine = createMemo(() => {
    const s = stationSummary()
    if (s.total === 0) return "Pass stations: none registered"
    if (s.active === 0) return `Pass stations: ${s.total} Pass idle`
    const activePart = s.cooking > 0 ? `${s.cooking} cooking` : `${s.active} reserved`
    const blockedPart = s.blocked > 0 ? ` · ${s.blocked} blocked` : ""
    return `Pass stations: ${activePart} · ${s.idle} Pass idle${blockedPart}`
  })
  const badges = createMemo(() => countApprovalsAndBlocked(snapshot()?.cards ?? []))
  const isPaginated = createMemo(() => isPaginatedSnapshot(snapshot(), railState().offset))
  const stale = createMemo(() =>
    getStaleState({
      snapshot: snapshot(),
      lastSuccessAt: railState().lastSuccessAt,
      error: railState().error,
      nowMs: nowMs(),
    }),
  )
  const showApprovalAccent = createMemo(
    () => Boolean(settings()?.highlightApprovals ?? true) && badges().approvals > 0,
  )

  return (
    <box
      flexDirection="column"
      gap={0}
      paddingTop={1}
      paddingBottom={1}
      paddingLeft={1}
      paddingRight={1}
      border={["top"]}
      borderColor={colors().border}
    >
      <box
        flexDirection="row"
        justifyContent="space-between"
        alignItems="center"
        onMouseUp={() => props.onToggleCollapse()}
      >
        <text fg={colors().textBase}>
          {props.collapsed() ? "▸ Rail" : "▾ Rail"}
        </text>
        <Show
          when={props.collapsed()}
          fallback={
            <text
              fg={colors().accent}
              onMouseUp={() => props.onOpenRail()}
            >
              /rail
            </text>
          }
        >
          <box flexDirection="row" gap={1}>
            <text fg={colors().textMuted}>
              {`O:${counts().orders} C:${counts().cooking} S:${counts().served}`}
            </text>
            <Show when={showApprovalAccent()}>
              <text fg={colors().warning}>
                {`▲${badges().approvals}${isPaginated() ? "p" : ""}`}
              </text>
            </Show>
            <Show when={stale().stale}>
              <text fg={colors().warning}>!</text>
            </Show>
          </box>
        </Show>
      </box>

      <Show when={!props.collapsed()}>
        <box flexDirection="column" gap={0} paddingTop={1}>
          <Show
            when={snapshot() !== null}
            fallback={
              <Show
                when={railState().error}
                fallback={
                  <text fg={colors().textMuted}>
                    {railState().loading ? "Loading rail…" : "No orders yet"}
                  </text>
                }
              >
                <text fg={colors().error}>
                  {truncateText(railState().error, 34)}
                </text>
              </Show>
            }
          >
            <box flexDirection="row" justifyContent="space-between">
              <text fg={colors().textMuted}>Orders</text>
              <text fg={colors().textBase}>{String(counts().orders)}</text>
            </box>
            <box flexDirection="row" justifyContent="space-between">
              <text fg={colors().info}>Cooking</text>
              <text fg={colors().info}>{String(counts().cooking)}</text>
            </box>
            <box flexDirection="row" justifyContent="space-between">
              <text fg={colors().success}>Served</text>
              <text fg={colors().success}>{String(counts().served)}</text>
            </box>

            <Show when={stations() !== null}>
              <text
                fg={
                  stationSummary().blocked > 0
                    ? colors().error
                    : stationSummary().cooking > 0
                      ? colors().info
                      : colors().textFaint
                }
              >
                {truncateText(stationLine(), 34)}
              </text>
            </Show>

            <Show when={showApprovalAccent()}>
              <box
                marginTop={1}
                paddingLeft={1}
                paddingRight={1}
                backgroundColor={colors().warningBg}
              >
                <text fg={colors().warning}>
                  {`▲ ${badges().approvals} awaiting approval${isPaginated() ? " (page)" : ""}`}
                </text>
              </box>
            </Show>

            <Show when={badges().blocked > 0}>
              <text fg={colors().error}>
                {`! ${badges().blocked} blocked${isPaginated() ? " (page)" : ""}`}
              </text>
            </Show>

            <Show when={isPaginated()}>
              <text fg={colors().textFaint}>
                {`page-local (${snapshot().cards.length}/${snapshot().total})`}
              </text>
            </Show>

            <Show when={stale().stale}>
              <text fg={stale().reason === "error" ? colors().error : colors().warning}>
                {stale().reason === "error"
                  ? truncateText(`STALE: ${railState().error}`, 34)
                  : `STALE · ok ${formatElapsed(stale().lastSuccessAt, nowMs())} ago`}
              </text>
            </Show>

            <box flexDirection="row" justifyContent="space-between" paddingTop={1}>
              <text fg={stale().stale ? colors().warning : colors().textFaint}>
                {railState().refreshing
                  ? "Syncing…"
                  : `ok ${formatElapsed(stale().lastSuccessAt, nowMs())} ago`}
              </text>
              <box flexDirection="row" gap={1}>
                <Show when={stations() !== null && Boolean(props.onOpenStations)}>
                  <text fg={colors().accent} onMouseUp={() => props.onOpenStations?.()}>
                    Stations
                  </text>
                </Show>
                <text fg={colors().accent} onMouseUp={() => props.onOpenRail()}>
                  Board
                </text>
              </box>
            </box>
          </Show>
        </box>
      </Show>
    </box>
  )
}
