import { For, Show, createMemo, createSignal, onCleanup } from "solid-js"
import { usePlugin } from "@opencode/plugin/tui"
import {
  COLUMN_LABELS,
  RAIL_COLUMNS,
  countApprovalsAndBlocked,
  findCardById,
  formatElapsed,
  formatTimestamp,
  getPaginationInfo,
  getQueryMode,
  getResponsiveLayout,
  getStaleState,
  groupCardsByColumn,
  isPaginatedSnapshot,
  resolveRailTheme,
  truncateText,
} from "../model.js"
import { OrderDetail } from "./OrderDetail.tsx"

export interface RailBoardProps {
  readonly controller: any
  readonly onExit: () => void
}

function columnAccent(column: string, colors: ReturnType<typeof resolveRailTheme>) {
  if (column === "cooking") return colors.info
  if (column === "served") return colors.success
  return colors.textBase
}

export function RailBoard(props: RailBoardProps) {
  const context = usePlugin()
  const [railState, setRailState] = createSignal(props.controller.getState())
  const [nowMs, setNowMs] = createSignal(Date.now())
  const [termWidth, setTermWidth] = createSignal<number>(
    typeof context.renderer?.width === "number" ? context.renderer.width : 100,
  )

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

  const renderer: any = context.renderer
  if (renderer && typeof renderer.on === "function") {
    const onResize = (width?: number) => {
      const nextWidth =
        typeof width === "number" && width > 0
          ? width
          : typeof renderer.width === "number"
            ? renderer.width
            : 100
      setTermWidth(nextWidth)
    }
    renderer.on("resize", onResize)
    onCleanup(() => {
      if (typeof renderer.off === "function") {
        renderer.off("resize", onResize)
      } else if (typeof renderer.removeListener === "function") {
        renderer.removeListener("resize", onResize)
      }
    })
  }

  const colors = createMemo(() => resolveRailTheme(context.theme))
  const layout = createMemo(() => getResponsiveLayout(termWidth()))
  const snapshot = createMemo(() => railState().snapshot)
  const settings = createMemo(() => snapshot()?.settings)
  const grouped = createMemo(() => groupCardsByColumn(snapshot()?.cards ?? []))
  const queryMode = createMemo(() => getQueryMode(railState().query))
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
  const paging = createMemo(() =>
    getPaginationInfo(
      railState().offset,
      snapshot()?.total ?? 0,
      snapshot()?.cards?.length ?? 0,
    ),
  )
  const detailCard = createMemo(() =>
    findCardById(snapshot()?.cards ?? [], railState().selection?.detailCardId),
  )

  async function openSearchPrompt() {
    const current = railState().query === "*" ? "" : railState().query
    const value = await context.ui.dialog.prompt({
      title: "Search Escoffier Rail",
      description: "Filter by order ID, station, stage, or enter * for full history (leave blank for live)",
      placeholder: "e.g. ORDER-2026, frontend, or *",
      value: current,
    })
    if (value === undefined) return
    await props.controller.setQuery(value)
  }

  function handleBackOrClose() {
    if (railState().selection?.detailCardId) {
      props.controller.navigate("closeDetail")
      return
    }
    props.onExit()
  }

  context.keymap.layer(() => ({
    mode: "global",
    priority: 50,
    commands: [
      {
        id: "escoffier.rail.nav.left",
        title: "Previous Rail column",
        bind: "left",
        run: () => {
          props.controller.navigate("left")
        },
      },
      {
        bind: "h",
        run: () => {
          props.controller.navigate("left")
        },
      },
      {
        id: "escoffier.rail.nav.right",
        title: "Next Rail column",
        bind: "right",
        run: () => {
          props.controller.navigate("right")
        },
      },
      {
        bind: "l",
        run: () => {
          props.controller.navigate("right")
        },
      },
      {
        bind: "1",
        run: () => {
          props.controller.navigate("column:orders")
        },
      },
      {
        bind: "2",
        run: () => {
          props.controller.navigate("column:cooking")
        },
      },
      {
        bind: "3",
        run: () => {
          props.controller.navigate("column:served")
        },
      },
      {
        id: "escoffier.rail.nav.down",
        title: "Next Rail order",
        bind: "down",
        run: () => {
          props.controller.navigate("down")
        },
      },
      {
        bind: "j",
        run: () => {
          props.controller.navigate("down")
        },
      },
      {
        id: "escoffier.rail.nav.up",
        title: "Previous Rail order",
        bind: "up",
        run: () => {
          props.controller.navigate("up")
        },
      },
      {
        bind: "k",
        run: () => {
          props.controller.navigate("up")
        },
      },
      {
        bind: "g",
        run: () => {
          props.controller.navigate("first")
        },
      },
      {
        bind: "shift+g",
        run: () => {
          props.controller.navigate("last")
        },
      },
      {
        id: "escoffier.rail.detail.toggle",
        title: "Inspect Rail order",
        bind: "return",
        run: () => {
          if (railState().selection?.detailCardId) {
            props.controller.navigate("closeDetail")
          } else {
            props.controller.navigate("openDetail")
          }
        },
      },
      {
        bind: "space",
        run: () => {
          if (railState().selection?.detailCardId) {
            props.controller.navigate("closeDetail")
          } else {
            props.controller.navigate("openDetail")
          }
        },
      },
      {
        id: "escoffier.rail.search",
        title: "Search Rail orders",
        bind: "/",
        run: () => openSearchPrompt(),
      },
      {
        id: "escoffier.rail.history",
        title: "Toggle Rail history",
        bind: "shift+h",
        run: () => {
          void props.controller.toggleHistory()
        },
      },
      {
        id: "escoffier.rail.clear",
        title: "Return to live Rail",
        bind: "c",
        run: () => {
          void props.controller.clearQuery()
        },
      },
      {
        id: "escoffier.rail.page.prev",
        title: "Previous Rail page",
        bind: "[",
        run: () => {
          void props.controller.prevPage()
        },
      },
      {
        bind: "pageup",
        run: () => {
          void props.controller.prevPage()
        },
      },
      {
        id: "escoffier.rail.page.next",
        title: "Next Rail page",
        bind: "]",
        run: () => {
          void props.controller.nextPage()
        },
      },
      {
        bind: "pagedown",
        run: () => {
          void props.controller.nextPage()
        },
      },
      {
        id: "escoffier.rail.board.refresh",
        title: "Refresh Rail board",
        bind: "r",
        run: () => {
          void props.controller.refresh()
        },
      },
      {
        id: "escoffier.rail.close",
        title: "Close Rail board",
        bind: "escape",
        run: () => handleBackOrClose(),
      },
      {
        bind: "q",
        run: () => handleBackOrClose(),
      },
    ],
  }))

  const modeBadge = createMemo(() => {
    const mode = queryMode()
    if (mode === "history") return "HISTORY"
    if (mode === "search") return `SEARCH: ${truncateText(railState().query, 24)}`
    const retention = settings()?.servedRetentionHours
    return retention ? `LIVE (${retention}h served)` : "LIVE"
  })

  const refreshLabel = createMemo(() => {
    if (railState().refreshing) return "Syncing…"
    if (stale().stale) return "STALE"
    const sec = settings()?.autoRefreshSeconds
    if (typeof sec === "number" && sec > 0) return `Auto ${sec}s`
    return "Manual"
  })

  function renderCard(card: any, col: string, idx: number, colWidth: number) {
    const isSelected = () =>
      railState().selection?.column === col && railState().selection?.index === idx
    const highlightApproval = () =>
      Boolean(settings()?.highlightApprovals ?? true) && Boolean(card.needsApproval)
    const innerWidth = Math.max(14, colWidth - 4)

    const borderColor = () => {
      if (isSelected()) return highlightApproval() ? colors().warning : colors().accent
      if (highlightApproval()) return colors().warning
      if (card.blocked) return colors().error
      return colors().border
    }

    const bgColor = () => {
      if (isSelected()) return colors().bgSelection
      if (highlightApproval()) return colors().warningBg
      return colors().bgRaised
    }

    const stationsText = () =>
      card.stations.length > 0 ? card.stations.join(", ") : "no stations"

    return (
      <box
        flexDirection="column"
        paddingLeft={1}
        paddingRight={1}
        paddingTop={0}
        paddingBottom={0}
        marginBottom={1}
        border={true}
        borderColor={borderColor()}
        backgroundColor={bgColor()}
        onMouseUp={() => {
          props.controller.selectCard(card.id, { openDetail: true })
        }}
      >
        <box flexDirection="row" justifyContent="space-between" gap={1}>
          <text fg={isSelected() ? colors().textSelection : colors().textBase}>
            {`${isSelected() ? "▸ " : ""}${truncateText(card.id, Math.max(10, innerWidth - 8))}`}
          </text>
          <Show when={settings()?.showElapsedTime !== false}>
            <text fg={colors().textFaint}>
              {formatElapsed(card.updatedAt ?? card.createdAt, snapshot()?.asOf)}
            </text>
          </Show>
        </box>

        <box flexDirection="row" gap={1}>
          <text fg={colors().textMuted}>
            {truncateText(card.stage, Math.max(8, innerWidth - 4))}
          </text>
          <Show when={highlightApproval()}>
            <text fg={colors().warning}>▲ APPROVAL</text>
          </Show>
          <Show when={card.blocked}>
            <text fg={colors().error}>! BLOCKED</text>
          </Show>
        </box>

        <text fg={colors().textFaint}>
          {truncateText(stationsText(), innerWidth)}
        </text>

        <Show when={!layout().showCompactMeta}>
          <box flexDirection="row" justifyContent="space-between" gap={1}>
            <Show when={settings()?.showAgent !== false}>
              <text fg={colors().textFaint}>
                {truncateText(card.agent ?? "unassigned", Math.max(8, innerWidth - 10))}
              </text>
            </Show>
            <text fg={colors().textFaint}>
              {`${card.nodes.length} node${card.nodes.length === 1 ? "" : "s"}`}
            </text>
          </box>
        </Show>
      </box>
    )
  }

  function renderColumn(col: string, colWidth: number) {
    const isActiveCol = () => railState().selection?.column === col
    const cards = () => grouped()[col as "orders" | "cooking" | "served"] ?? []
    const totalColCount = () => snapshot()?.counts?.[col] ?? cards().length

    return (
      <box
        flexDirection="column"
        flexGrow={1}
        width={layout().columnCount === 3 ? colWidth : undefined}
        border={true}
        borderColor={isActiveCol() ? colors().accent : colors().border}
        backgroundColor={colors().bgBase}
        paddingLeft={1}
        paddingRight={1}
        paddingTop={0}
        paddingBottom={0}
      >
        <box
          flexDirection="row"
          justifyContent="space-between"
          paddingBottom={1}
          border={["bottom"]}
          borderColor={colors().border}
        >
          <text fg={isActiveCol() ? colors().accent : columnAccent(col, colors())}>
            {`${isActiveCol() ? "● " : ""}${COLUMN_LABELS[col as keyof typeof COLUMN_LABELS]}`}
          </text>
          <text fg={colors().textMuted}>{String(totalColCount())}</text>
        </box>

        <Show
          when={cards().length > 0}
          fallback={
            <box paddingTop={1}>
              <text fg={colors().textFaint}>(empty)</text>
            </box>
          }
        >
          <scrollbox flexGrow={1} flexDirection="column" paddingTop={1}>
            <For each={cards()}>
              {(card, idx) => renderCard(card, col, idx(), colWidth)}
            </For>
          </scrollbox>
        </Show>
      </box>
    )
  }

  return (
    <box
      flexDirection="column"
      flexGrow={1}
      padding={1}
      gap={1}
      backgroundColor={colors().bgBase}
    >
      {/* Header */}
      <box
        flexDirection="row"
        justifyContent="space-between"
        alignItems="center"
        paddingBottom={1}
        border={["bottom"]}
        borderColor={colors().border}
      >
        <box flexDirection="row" gap={2}>
          <text fg={colors().accent}>Escoffier Rail</text>
          <text fg={colors().textMuted}>{`[${modeBadge()}]`}</text>
          <Show
            when={
              Boolean(settings()?.highlightApprovals ?? true) && badges().approvals > 0
            }
          >
            <text fg={colors().warning} bg={colors().warningBg}>
              {` ▲ ${badges().approvals} approval${badges().approvals === 1 ? "" : "s"}${isPaginated() ? " (page)" : ""} `}
            </text>
          </Show>
          <Show when={badges().blocked > 0}>
            <text fg={colors().error}>
              {`! ${badges().blocked} blocked${isPaginated() ? " (page)" : ""}`}
            </text>
          </Show>
          <Show when={isPaginated() && badges().approvals === 0 && badges().blocked === 0}>
            <text fg={colors().textFaint}>
              {`(page-local badges · ${snapshot().cards.length}/${snapshot().total})`}
            </text>
          </Show>
        </box>

        <box flexDirection="row" gap={2}>
          <Show when={snapshot() !== null}>
            <text fg={colors().textMuted}>
              {paging().start > 0
                ? `${paging().start}–${paging().end} of ${snapshot().total} (p${paging().page}/${paging().totalPages})`
                : `0 of ${snapshot().total}`}
            </text>
          </Show>
          <text fg={stale().stale ? colors().warning : colors().textFaint}>
            {refreshLabel()}
          </text>
        </box>
      </box>

      {/* Non-destructive stale banner when refresh failed or is delayed */}
      <Show when={stale().stale && snapshot() !== null}>
        <box
          flexDirection="row"
          justifyContent="space-between"
          paddingLeft={1}
          paddingRight={1}
          backgroundColor={stale().reason === "error" ? colors().errorBg : colors().warningBg}
        >
          <text fg={stale().reason === "error" ? colors().error : colors().warning}>
            {stale().reason === "error"
              ? `STALE · ${railState().error} · last ok ${formatElapsed(stale().lastSuccessAt, nowMs())} ago (${formatTimestamp(stale().lastSuccessAt)})`
              : `STALE · refresh delayed · last ok ${formatElapsed(stale().lastSuccessAt, nowMs())} ago (${formatTimestamp(stale().lastSuccessAt)})`}
          </text>
          <text fg={colors().textMuted}>Press r to retry</text>
        </box>
      </Show>

      {/* Main Content */}
      <Show
        when={!detailCard()}
        fallback={
          <OrderDetail
            card={detailCard()}
            settings={settings()}
            asOf={snapshot()?.asOf ?? Date.now()}
            width={termWidth()}
            onClose={() => props.controller.navigate("closeDetail")}
          />
        }
      >
        <Show
          when={snapshot() !== null}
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
              <Show
                when={railState().error}
                fallback={
                  <text fg={colors().textMuted}>
                    {railState().loading
                      ? "Loading Escoffier Rail…"
                      : "Connecting to Escoffier Rail…"}
                  </text>
                }
              >
                <text fg={colors().error}>{railState().error}</text>
                <text fg={colors().textMuted}>Press r to retry, or Esc to return.</text>
              </Show>
            </box>
          }
        >
          <Show
            when={snapshot().cards.length > 0}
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
                  {queryMode() === "search"
                    ? `No orders match "${railState().query}".`
                    : queryMode() === "history"
                      ? "No historical orders recorded yet."
                      : "No active orders on the rail."}
                </text>
                <text fg={colors().textMuted}>
                  {queryMode() === "live"
                    ? "Press Shift+H for history, / to search, or r to refresh."
                    : "Press c to return to live view, or / to search again."}
                </text>
              </box>
            }
          >
            {/* Narrow tab bar */}
            <Show when={layout().columnCount === 1}>
              <box flexDirection="row" gap={1}>
                <For each={RAIL_COLUMNS}>
                  {(col) => {
                    const active = () => railState().selection?.column === col
                    const count = () => snapshot()?.counts?.[col] ?? grouped()[col].length
                    return (
                      <box
                        paddingLeft={1}
                        paddingRight={1}
                        backgroundColor={active() ? colors().bgSelection : colors().bgRaised}
                        onMouseUp={() => props.controller.navigate(`column:${col}`)}
                      >
                        <text fg={active() ? colors().textSelection : colors().textMuted}>
                          {`${COLUMN_LABELS[col]} (${count()})`}
                        </text>
                      </box>
                    )
                  }}
                </For>
              </box>
            </Show>

            {/* Kanban Columns */}
            <Show
              when={layout().columnCount === 3}
              fallback={renderColumn(railState().selection?.column ?? "orders", layout().columnWidth)}
            >
              <box flexDirection="row" flexGrow={1} gap={1}>
                <For each={RAIL_COLUMNS}>
                  {(col) => renderColumn(col, layout().columnWidth)}
                </For>
              </box>
            </Show>
          </Show>
        </Show>
      </Show>

      {/* Footer keybind legend */}
      <box
        flexDirection="row"
        justifyContent="space-between"
        paddingTop={0}
        border={["top"]}
        borderColor={colors().border}
      >
        <text fg={colors().textFaint}>
          {layout().mode === "narrow"
            ? "←/→ col  ↑/↓ card  Enter detail  / search  H hist  Esc back"
            : "h/l or ←/→ col  •  j/k or ↑/↓ card  •  Enter detail  •  / search  •  Shift+H history  •  c live  •  [/] page  •  r refresh  •  Esc back"}
        </text>
        <text fg={colors().textFaint}>Read-only</text>
      </box>
    </box>
  )
}
