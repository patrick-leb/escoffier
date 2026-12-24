import { For, Show, createMemo, createSignal } from "solid-js"
import { usePlugin } from "@opencode/plugin/tui"
import {
  COLUMN_LABELS,
  formatElapsed,
  formatHoldReason,
  formatPrStatusLabel,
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
  readonly decisions?: any[]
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
  const [expandedNodes, setExpandedNodes] = createSignal<Record<string, boolean>>({})

  // Accepts either a flattened task item (`{ orderId, nodeId, card, node, ... }`) or a raw RailCard.
  const baseCard = createMemo(() => props.card?.card ?? props.card)
  const focusedNode = createMemo(() => props.card?.node ?? null)
  const orderId = createMemo(() => props.card?.orderId ?? baseCard()?.id ?? "")
  const nodes = createMemo(() => {
    const f = focusedNode()
    if (f) return [f]
    return Array.isArray(baseCard()?.nodes) ? baseCard().nodes : []
  })
  const lane = createMemo(() => props.card?.lane ?? baseCard()?.column ?? "orders")
  const stage = createMemo(() => props.card?.stage ?? baseCard()?.stage ?? "")
  const highlightApproval = createMemo(
    () => Boolean(props.settings?.highlightApprovals ?? true) && Boolean(props.card?.needsApproval ?? baseCard()?.needsApproval),
  )
  const contentWidth = createMemo(() => Math.max(30, props.width - 6))
  const holdReason = createMemo(
    () => focusedNode()?.holdReason ?? baseCard()?.holdReason ?? null,
  )
  const orderDecisions = createMemo(() =>
    Array.isArray(props.decisions)
      ? props.decisions.filter((d) => d && d.orderId === orderId())
      : [],
  )
  const isNodeCompleted = (node: any) =>
    node?.lane === "served" || node?.state === "done" || node?.state === "cancelled" || lane() === "served"
  const isChecklistCollapsed = (node: any) =>
    isNodeCompleted(node) && Boolean(node?.progress?.claimed) && !expandedNodes()[node.id]
  const toggleNodeChecklist = (nodeId: string) =>
    setExpandedNodes((prev) => ({ ...prev, [nodeId]: !prev[nodeId] }))
  const depSummary = (node: any) => {
    const dependsOn: string[] = Array.isArray(node?.dependsOn) ? node.dependsOn : []
    const waitingOn: string[] = Array.isArray(node?.waitingOn) ? node.waitingOn : []
    const done = dependsOn.filter((d) => !waitingOn.includes(d))
    const parts: string[] = []
    if (waitingOn.length > 0) parts.push(`Waits on: ${waitingOn.join(", ")}`)
    if (done.length > 0) parts.push(`After: ${done.map((d) => `${d} (done)`).join(", ")}`)
    return parts.join(" · ")
  }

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
          <Show when={props.card?.badge}>
            <text fg={colors().accent}>{`${props.card.badge.symbol} ${props.card.badge.label}`}</text>
          </Show>
        </box>
        <text fg={colors().textMuted} onMouseUp={() => props.onClose()}>
          [Esc / q] Back
        </text>
      </box>
      <text fg={colors().textBase}>
        {focusedNode() ? `${orderId()} / ${focusedNode().id}` : orderId()}
      </text>

      <box flexDirection="row" gap={2}>
        <text fg={colors().textBase}>
          {`Lane: ${COLUMN_LABELS[lane()] ?? lane()}`}
        </text>
        <text fg={colors().textMuted}>{`Stage: ${stage()}`}</text>
        <Show when={highlightApproval()}>
          <text fg={colors().warning} bg={colors().warningBg}>
            {" ▲ NEEDS APPROVAL "}
          </text>
        </Show>
        <Show when={showsBlockedFlag({ blocked: props.card?.blocked ?? baseCard()?.blocked, stage: stage() })}>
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
          {`Stations: ${baseCard().stations.length > 0 ? baseCard().stations.join(", ") : "—"}`}
        </text>
        <Show when={props.settings?.showAgent !== false}>
          <text fg={colors().textMuted}>
            {`Agent: ${baseCard().agent ?? "—"}`}
          </text>
        </Show>
        <Show when={props.settings?.showElapsedTime !== false}>
          <box flexDirection="row" gap={2}>
            <text fg={colors().textMuted}>
              {`Elapsed: ${formatElapsed(baseCard().startedAt ?? baseCard().createdAt ?? baseCard().updatedAt, props.asOf)}`}
            </text>
            <text fg={colors().textFaint}>
              {`Created: ${formatTimestamp(baseCard().createdAt)}`}
            </text>
            <text fg={colors().textFaint}>
              {`Updated: ${formatTimestamp(baseCard().updatedAt)}`}
            </text>
          </box>
        </Show>
      </box>

      <Show when={holdReason()}>
        <box
          flexDirection="column"
          paddingLeft={1}
          paddingRight={1}
          border={true}
          borderColor={colors().warning}
          backgroundColor={colors().warningBg}
        >
          <text fg={colors().warning}>
            {`Hold reason: ${formatHoldReason(holdReason())} · Read-only — ask Head Chef to inspect or recover.`}
          </text>
        </box>
      </Show>

      <Show when={orderDecisions().length > 0}>
        <box flexDirection="column" gap={0}>
          <For each={orderDecisions()}>
            {(decision) => (
              <box
                flexDirection="column"
                paddingLeft={1}
                paddingRight={1}
                border={true}
                borderColor={colors().warning}
                backgroundColor={colors().warningBg}
              >
                <text fg={colors().warning}>
                  {`Decision needed${decision.reason ? ` (${formatHoldReason(decision.reason)})` : ""}: ${decision.question}`}
                </text>
                <Show when={Array.isArray(decision.options) && decision.options.length > 0}>
                  <For each={decision.options}>
                    {(opt: any, idx) => (
                      <text fg={colors().textMuted}>
                        {`  ${idx() + 1}. ${opt.label}${opt.recommended ? " (Recommended)" : ""}${opt.description ? ` — ${opt.description}` : ""}`}
                      </text>
                    )}
                  </For>
                </Show>
                <text fg={colors().textFaint}>Answer in Head Chef.</text>
              </box>
            )}
          </For>
        </box>
      </Show>

      <box flexDirection="column" flexGrow={1} gap={0}>
        <text fg={colors().textBase}>
          {`Nodes (${nodes().length})`}
        </text>
        <Show
          when={nodes().length > 0}
          fallback={<text fg={colors().textFaint}>No station nodes recorded for this order.</text>}
        >
          <scrollbox flexGrow={1} flexDirection="column" gap={0} paddingTop={1}>
            <For each={nodes()}>
              {(node) => {
                const completed = () => isNodeCompleted(node)
                const checkedCount = () =>
                  Array.isArray(node.progress?.steps)
                    ? node.progress.steps.filter((s: any) => s.status === "completed").length
                    : 0
                const totalSteps = () =>
                  Array.isArray(node.progress?.steps) ? node.progress.steps.length : 0
                const prLabel = () =>
                  node.progress?.pr ? formatPrStatusLabel(node.progress.pr, node.progress.prState) : ""
                const deps = () => depSummary(node)
                return (
                  <box flexDirection="column" flexShrink={0}>
                    <box flexDirection="row" justifyContent="space-between" gap={2} paddingBottom={0}>
                      <text fg={colors().textBase}>
                        {truncateText(node.id, Math.max(12, Math.floor(contentWidth() * 0.35)))}
                      </text>
                      <text fg={colors().textMuted}>
                        {truncateText(node.station, Math.max(10, Math.floor(contentWidth() * 0.35)))}
                      </text>
                      <text fg={nodeStateColor(node.nodeStage ?? node.state, colors())}>
                        {truncateText(node.nodeStage ?? node.state, Math.max(8, Math.floor(contentWidth() * 0.25)))}
                      </text>
                    </box>
                    <Show when={deps()}>
                      <text fg={colors().textFaint}>{deps()}</text>
                    </Show>
                    <Show when={node.progress?.title}>
                      <text fg={colors().textBase}>{node.progress.title}</text>
                    </Show>
                    <Show when={prLabel()}>
                      <text fg={node.progress?.prState?.state === "merged" ? colors().success : colors().textMuted}>
                        {`${prLabel()}${node.progress?.pr?.url ? ` ${node.progress.pr.url}` : ""}`}
                      </text>
                    </Show>
                    <Show
                      when={!isChecklistCollapsed(node)}
                      fallback={
                        <text
                          fg={colors().textFaint}
                          onMouseUp={() => toggleNodeChecklist(node.id)}
                        >
                          {`▸ Recorded cook checklist (${checkedCount()}/${totalSteps()} checked — not updated after completion)`}
                        </text>
                      }
                    >
                      <Show when={completed() && node.progress?.claimed}>
                        <text
                          fg={colors().textFaint}
                          onMouseUp={() => toggleNodeChecklist(node.id)}
                        >
                          {"▾ Hide recorded cook checklist"}
                        </text>
                      </Show>
                      <For each={node.progress ? progressLines(node.progress, { asOf: props.asOf, stale: props.stale, completed: completed() }) : []}>
                        {(line) => <text fg={stepColor(line.tone, colors())}>{line.text}</text>}
                      </For>
                    </Show>
                  </box>
                )
              }}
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
