import { For, Show, createEffect, createMemo, onCleanup } from "solid-js"
import { usePlugin } from "@opencode/plugin/tui"
import {
  buildScheduleGuidance,
  deriveAutomationStatus,
  formatAutomationCadence,
  formatSkipBreakdown,
  formatTimestamp,
  isSafeGitHubIssueUrl,
  resolveRailTheme,
  scrollContainerToItem,
  summarizeAutomations,
  truncateText,
} from "../model.js"

export interface AutomationsViewProps {
  readonly automations: any[] | null
  readonly selectedIndex: number
  readonly notice: {
    jobId: string
    action: string
    message: string
    command: string | null
    allowed: boolean
  } | null
  readonly width: number
  readonly onSelectIndex: (index: number) => void
  readonly onRequestAction: (jobId: string, action: "run" | "pause" | "resume") => void
  readonly onDismissNotice: () => void
  readonly onOpenOrder: (orderId: string) => void
}

function statusColor(status: string, colors: ReturnType<typeof resolveRailTheme>) {
  if (status === "error") return colors.error
  if (status === "locked") return colors.info
  if (status === "active") return colors.success
  if (status === "unknown") return colors.warning
  return colors.textMuted
}

function statusLabel(status: string) {
  if (status === "paused") return "Paused"
  if (status === "locked") return "Running"
  if (status === "error") return "Error"
  if (status === "active") return "Active"
  return "Unknown"
}

export function AutomationsView(props: AutomationsViewProps) {
  const context = usePlugin()
  const colors = createMemo(() => resolveRailTheme(context.theme))
  const summary = createMemo(() => summarizeAutomations(props.automations))
  const isNarrow = createMemo(() => props.width < 68)
  const innerW = createMemo(() => Math.max(24, props.width - 8))
  let scrollRef: any = null
  const rowRefs = new Map<string, any>()

  createEffect(() => {
    const list = props.automations ?? []
    const idx = props.selectedIndex
    if (list.length === 0) return
    const clampedIdx = Math.max(0, Math.min(list.length - 1, idx))
    const auto = list[clampedIdx]
    if (!auto) return

    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const syncScroll = () => {
      if (cancelled) return
      const rowEl = rowRefs.get(auto.jobId)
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

  return (
    <Show
      when={props.automations !== null}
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
          <text fg={colors().warning}>Automation inventory unknown</text>
          <text fg={colors().textMuted}>
            This server snapshot did not include automation metadata.
          </text>
          <text fg={colors().textFaint}>Press r to refresh.</text>
        </box>
      }
    >
      <Show
        when={(props.automations?.length ?? 0) > 0}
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
            <text fg={colors().textBase}>No automations configured</text>
            <text fg={colors().textMuted}>
              No scheduled jobs are registered for this workspace policy.
            </text>
          </box>
        }
      >
        <box flexDirection="column" flexGrow={1} gap={1}>
          {/* Summary */}
          <box flexDirection="row" gap={2}>
            <text fg={colors().textBase}>{`Jobs: ${summary().total}`}</text>
            <text fg={summary().active > 0 ? colors().success : colors().textMuted}>
              {`Active: ${summary().active}`}
            </text>
            <text fg={colors().textMuted}>{`Paused: ${summary().paused}`}</text>
            <text fg={summary().locked > 0 ? colors().info : colors().textMuted}>
              {`Running: ${summary().locked}`}
            </text>
            <Show when={summary().errors > 0}>
              <text fg={colors().error}>{`Errors: ${summary().errors}`}</text>
            </Show>
          </box>

          <text fg={colors().textFaint}>
            Read-only · Zero idle AI calls · Controls guide you to consent-gated pass_schedule in Head Chef.
          </text>

          <Show when={props.notice}>
            {(notice) => (
              <box
                flexDirection="column"
                paddingLeft={1}
                paddingRight={1}
                border={true}
                borderColor={notice().allowed ? colors().accent : colors().warning}
                backgroundColor={notice().allowed ? colors().bgSelection : colors().warningBg}
              >
                <box flexDirection="row" justifyContent="space-between" gap={1}>
                  <text fg={notice().allowed ? colors().textSelection : colors().warning}>
                    {notice().message}
                  </text>
                  <text fg={colors().textMuted} onMouseUp={() => props.onDismissNotice()}>
                    [x] Dismiss
                  </text>
                </box>
                <Show when={notice().command}>
                  <text fg={colors().textBase}>{notice().command}</text>
                </Show>
              </box>
            )}
          </Show>

          <scrollbox
            ref={(el: any) => {
              scrollRef = el
            }}
            flexGrow={1}
            flexDirection="column"
            gap={1}
          >
            <For each={props.automations ?? []}>
              {(auto, idx) => {
                onCleanup(() => {
                  rowRefs.delete(auto.jobId)
                })
                const isSelected = () => idx() === props.selectedIndex
                const status = () => deriveAutomationStatus(auto)
                const hasSched = () => auto.counts?.skips !== null && auto.counts?.skips !== undefined
                const countStr = (val: number | null | undefined) =>
                  val === null || val === undefined ? "Unknown" : String(val)
                const stationsText = () =>
                  auto.stations === null
                    ? "Stations: unknown"
                    : auto.stations.length === 0
                      ? "Stations: none"
                      : `Stations: ${auto.stations.join(", ")}`
                const latest = () =>
                  Array.isArray(auto.history) && auto.history.length > 0
                    ? auto.history[auto.history.length - 1]
                    : null
                const controlsOk = () => auto.controls?.available === true
                const secondaryAction = () => (auto.paused ? "resume" : "pause") as "resume" | "pause"
                const borderColor = () => {
                  if (isSelected()) return colors().accent
                  if (status() === "error") return colors().error
                  if (status() === "locked") return colors().info
                  return colors().border
                }

                return (
                  <box
                    ref={(el: any) => {
                      if (el) rowRefs.set(auto.jobId, el)
                      else rowRefs.delete(auto.jobId)
                    }}
                    flexDirection="column"
                    paddingLeft={1}
                    paddingRight={1}
                    marginBottom={1}
                    border={true}
                    borderColor={borderColor()}
                    backgroundColor={isSelected() ? colors().bgSelection : colors().bgRaised}
                    onMouseUp={() => props.onSelectIndex(idx())}
                  >
                    <box flexDirection="row" justifyContent="space-between" gap={1}>
                      <box flexDirection="row" gap={1}>
                        <text fg={isSelected() ? colors().textSelection : colors().textBase}>
                          {`${isSelected() ? "▸ " : ""}${truncateText(auto.jobId, Math.max(12, Math.floor(innerW() * 0.45)))}`}
                        </text>
                        <text fg={statusColor(status(), colors())}>{`[${statusLabel(status())}]`}</text>
                        <text fg={colors().textFaint}>{auto.kind}</text>
                      </box>
                      <Show when={auto.repo}>
                        <text fg={colors().textMuted}>{auto.repo}</text>
                      </Show>
                    </box>

                    <text fg={colors().textMuted}>
                      {`${stationsText()} · ${formatAutomationCadence(auto)}`}
                    </text>

                    <box flexDirection={isNarrow() ? "column" : "row"} gap={2}>
                      <text fg={colors().textFaint}>
                        {`Next: ${auto.nextDue !== null ? formatTimestamp(auto.nextDue) : "Unknown"}`}
                      </text>
                      <text fg={colors().textFaint}>
                        {`Attempt: ${auto.lastAttempt !== null ? formatTimestamp(auto.lastAttempt) : hasSched() ? "Never" : "Unknown"}`}
                      </text>
                      <text fg={colors().textFaint}>
                        {`Success: ${auto.lastSuccess !== null ? formatTimestamp(auto.lastSuccess) : hasSched() ? "Never" : "Unknown"}`}
                      </text>
                    </box>

                    <box flexDirection="row" gap={2}>
                      <text fg={colors().textMuted}>{`Runs: ${countStr(auto.counts?.runs)}`}</text>
                      <text fg={colors().textMuted}>{`Agents: ${countStr(auto.counts?.agents)}`}</text>
                      <text fg={colors().textMuted}>{`Skips: ${countStr(auto.counts?.skips)}`}</text>
                      <Show when={latest()}>
                        {(entry) => (
                          <text fg={colors().textFaint}>
                            {`Latest: ${formatSkipBreakdown(entry().skips)}`}
                          </text>
                        )}
                      </Show>
                    </box>

                    <Show when={auto.lockActive}>
                      <text fg={colors().info}>A run is already active. The next run will wait.</text>
                    </Show>
                    <Show when={auto.lastError}>
                      <text fg={colors().error}>The last run had a problem. Head Chef will check it.</text>
                    </Show>

                    <Show when={auto.activeOrderId || auto.activeIssueUrl}>
                      <box flexDirection="row" gap={2}>
                        <Show when={auto.activeIssueUrl && isSafeGitHubIssueUrl(auto.activeIssueUrl)}>
                          <text fg={colors().info}>{auto.activeIssueUrl}</text>
                        </Show>
                        <Show when={auto.activeOrderId}>
                          <text
                            fg={colors().accent}
                            onMouseUp={() => props.onOpenOrder(auto.activeOrderId)}
                          >
                            {`Order: ${auto.activeOrderId} [o]`}
                          </text>
                        </Show>
                      </box>
                    </Show>

                    <box flexDirection="row" gap={2} flexWrap="wrap">
                      <text
                        fg={controlsOk() ? colors().accent : colors().textFaint}
                        onMouseUp={() => {
                          if (controlsOk()) props.onRequestAction(auto.jobId, "run")
                        }}
                      >
                        [Run now]
                      </text>
                      <text
                        fg={controlsOk() ? colors().accent : colors().textFaint}
                        onMouseUp={() => {
                          if (controlsOk()) props.onRequestAction(auto.jobId, secondaryAction())
                        }}
                      >
                        {auto.paused ? "[Resume]" : "[Pause]"}
                      </text>
                      <Show when={!controlsOk()}>
                        <text fg={colors().textFaint}>
                          {buildScheduleGuidance(auto.jobId, "run", auto.controls).message}
                        </text>
                      </Show>
                    </box>
                  </box>
                )
              }}
            </For>
          </scrollbox>
        </box>
      </Show>
    </Show>
  )
}
