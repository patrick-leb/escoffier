import { For, Show, createMemo } from "solid-js"
import { usePlugin } from "@opencode/plugin/tui"
import {
  COLUMN_LABELS,
  formatElapsed,
  formatTimestamp,
  progressLines,
  resolveRailTheme,
  showsBlockedFlag,
  truncateText,
} from "../model.js"

export interface OrderDetailProps {
  readonly card: any
  readonly settings: any
  readonly asOf: number
  readonly stale: boolean
  readonly width: number
  readonly onClose: () => void
}

function nodeStateColor(state: string, colors: ReturnType<typeof resolveRailTheme>) {
  const s = String(state || "").toLowerCase()
  if (s.includes("fail") || s.includes("block") || s.includes("error")) return colors.error
  if (s.includes("approv") || s.includes("wait") || s.includes("hold") || s.includes("no news")) return colors.warning
  if (s.includes("done") || s.includes("serv") || s.includes("complete")) return colors.success
  if (s.includes("cook") || s.includes("run") || s.includes("active") || s.includes("claim")) {
    return colors.info
  }
  return colors.textMuted
}

function stepColor(tone: string, colors: ReturnType<typeof resolveRailTheme>) {
  if (tone === "completed") return colors.success
  if (tone === "in_progress") return colors.info
  if (tone === "stopped") return colors.error
  return colors.textFaint
}

export function OrderDetail(props: OrderDetailProps) {
  const context = usePlugin()
  const colors = createMemo(() => resolveRailTheme(context.theme))
  const highlightApproval = createMemo(
    () => Boolean(props.settings?.highlightApprovals ?? true) && Boolean(props.card?.needsApproval),
  )
  const contentWidth = createMemo(() => Math.max(30, props.width - 6))

  return (
    <box
      flexDirection="column"
      flexGrow={1}
      padding={1}
      gap={1}
      border={true}
      borderColor={highlightApproval() ? colors().warning : colors().accent}
      backgroundColor={colors().bgRaised}
    >
      <box flexDirection="row" justifyContent="space-between" alignItems="center">
        <box flexDirection="row" gap={1}>
          <text fg={colors().accent}>Order Detail</text>
          <text fg={colors().textBase}>
            {truncateText(props.card.id, Math.max(16, contentWidth() - 28))}
          </text>
        </box>
        <text fg={colors().textMuted} onMouseUp={() => props.onClose()}>
          [Esc / q] Back
        </text>
      </box>

      <box flexDirection="row" gap={2}>
        <text fg={colors().textBase}>
          {`Column: ${COLUMN_LABELS[props.card.column] ?? props.card.column}`}
        </text>
        <text fg={colors().textMuted}>{`Stage: ${props.card.stage}`}</text>
        <Show when={highlightApproval()}>
          <text fg={colors().warning} bg={colors().warningBg}>
            {" ▲ NEEDS APPROVAL "}
          </text>
        </Show>
        <Show when={showsBlockedFlag(props.card)}>
          <text fg={colors().error} bg={colors().errorBg}>
            {" ! BLOCKED "}
          </text>
        </Show>
      </box>

      <box
        flexDirection="column"
        gap={0}
        padding={1}
        border={true}
        borderColor={colors().border}
        backgroundColor={colors().bgBase}
      >
        <text fg={colors().textBase}>
          {`Stations: ${props.card.stations.length > 0 ? props.card.stations.join(", ") : "—"}`}
        </text>
        <Show when={props.settings?.showAgent !== false}>
          <text fg={colors().textMuted}>
            {`Agent: ${props.card.agent ?? "—"}`}
          </text>
        </Show>
        <Show when={props.settings?.showElapsedTime !== false}>
          <box flexDirection="row" gap={2}>
            <text fg={colors().textMuted}>
              {`Elapsed: ${formatElapsed(props.card.startedAt ?? props.card.createdAt ?? props.card.updatedAt, props.asOf)}`}
            </text>
            <text fg={colors().textFaint}>
              {`Created: ${formatTimestamp(props.card.createdAt)}`}
            </text>
            <text fg={colors().textFaint}>
              {`Updated: ${formatTimestamp(props.card.updatedAt)}`}
            </text>
          </box>
        </Show>
      </box>

      <box flexDirection="column" flexGrow={1} gap={0}>
        <text fg={colors().textBase}>
          {`Nodes (${props.card.nodes.length})`}
        </text>
        <Show
          when={props.card.nodes.length > 0}
          fallback={<text fg={colors().textFaint}>No station nodes recorded for this order.</text>}
        >
          <scrollbox flexGrow={1} flexDirection="column" gap={0} paddingTop={1}>
            <For each={props.card.nodes}>
              {(node) => (
                <box flexDirection="column" flexShrink={0}>
                <box flexDirection="row" justifyContent="space-between" gap={2} paddingBottom={0}>
                  <text fg={colors().textBase}>
                    {truncateText(node.id, Math.max(12, Math.floor(contentWidth() * 0.35)))}
                  </text>
                  <text fg={colors().textMuted}>
                    {truncateText(node.station, Math.max(10, Math.floor(contentWidth() * 0.35)))}
                  </text>
                  <text fg={nodeStateColor(node.state, colors())}>
                    {truncateText(node.state, Math.max(8, Math.floor(contentWidth() * 0.25)))}
                  </text>
                </box>
                <Show when={node.progress?.title}>
                  <text fg={colors().textBase}>{node.progress.title}</text>
                </Show>
                <For each={node.progress ? progressLines(node.progress, { asOf: props.asOf, stale: props.stale }) : []}>
                  {(line) => <text fg={stepColor(line.tone, colors())}>{line.text}</text>}
                </For>
                </box>
              )}
            </For>
          </scrollbox>
        </Show>
      </box>

      <box flexDirection="row" justifyContent="space-between">
        <text fg={colors().textFaint}>Read-only view</text>
        <text fg={colors().textMuted}>Esc / Enter / q: close detail</text>
      </box>
    </box>
  )
}
