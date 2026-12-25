import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import { usePlugin } from "@opencode/plugin/tui"
import {
  countWaitingChecks,
  countWorkingAgents,
  currentStepLine,
  findCardById,
  flattenCardsToTaskItems,
  formatAutomationsTabLabel,
  formatElapsed,
  formatFreshness,
  formatPrStatusLabel,
  formatStationsTabLabel,
  formatTimestamp,
  getPaginationInfo,
  getQueryMode,
  getResponsiveLayout,
  getStaleState,
  groupItemsByLane,
  isPaginatedSnapshot,
  resolveRailTheme,
  scrollContainerToItem,
  showsBlockedFlag,
  truncateText,
  COLUMN_LABELS,
  RAIL_COLUMNS,
  countApprovalsAndBlocked,
} from "../model.js"
import { OrderDetail } from "./OrderDetail.tsx"
import { StationsView } from "./StationsView.tsx"
import { AutomationsView } from "./AutomationsView.tsx"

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
  const activeView = createMemo(() => railState().view ?? "board")
  const stations = createMemo(() => snapshot()?.stations ?? null)
  const automations = createMemo(() => snapshot()?.automations ?? null)
  const queryMode = createMemo(() => getQueryMode(railState().query))
  const isolatedOrderId = createMemo(() => railState().isolatedOrderId ?? null)
  const flattened = createMemo(() => flattenCardsToTaskItems(snapshot()?.cards ?? []))
  const visibleItems = createMemo(() =>
    queryMode() === "live"
      ? flattened().items.filter((item: any) => !item.dismissed && item.phase !== "replaced")
      : flattened().items,
  )
  const displayedItems = createMemo(() => {
    const iso = isolatedOrderId()
    return iso ? visibleItems().filter((item: any) => item.orderId === iso) : visibleItems()
  })
  const grouped = createMemo(() => groupItemsByLane(displayedItems()))
  const isolatedSummary = createMemo(() => {
    const iso = isolatedOrderId()
    return iso ? flattened().orderSummaries.get(iso) ?? null : null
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
  const paging = createMemo(() =>
    getPaginationInfo(
      railState().offset,
      snapshot()?.total ?? 0,
      snapshot()?.cards?.length ?? 0,
    ),
  )
  const detailCard = createMemo(() => {
    if (activeView() !== "board") return null
    const id = railState().selection?.detailCardId
    if (!id) return null
    const item = displayedItems().find((it: any) => it.key === id || it.orderId === id)
    if (item) return item
    return findCardById(snapshot()?.cards ?? [], id)
  })

  const columnScrollRefs = new Map<string, any>()
  const cardRefs = new Map<string, any>()

  createEffect(() => {
    if (activeView() !== "board" || detailCard()) return
    const sel = railState().selection
    const col = sel?.column ?? "orders"
    const cards = grouped()[col as "orders" | "cooking" | "served"] ?? []
    const colCount = layout().columnCount
    void colCount
    if (cards.length === 0) return
    const clampedIdx = Math.max(0, Math.min(cards.length - 1, sel?.index ?? 0))
    const card = cards[clampedIdx]
    if (!card) return

    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const syncScroll = () => {
      if (cancelled) return
      const scrollEl = columnScrollRefs.get(col)
      const cardEl = cardRefs.get(`${col}:${card.key ?? card.id}`)
      scrollContainerToItem(scrollEl, cardEl, {
        isFirst: clampedIdx === 0,
        isLast: clampedIdx === cards.length - 1,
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
    if (railState().isolatedOrderId) {
      props.controller.clearIsolatedOrder()
      return
    }
    props.onExit()
  }

  context.keymap.layer(() => ({
    mode: "global",
    priority: 50,
    commands: [
      {
        id: "escoffier.rail.view.toggle",
        title: "Switch Rail Board / Stations / Automations view",
        bind: "tab",
        run: () => {
          if (railState().selection?.detailCardId) return
          props.controller.toggleView()
        },
      },
      {
        bind: "s",
        run: () => {
          if (railState().selection?.detailCardId) return
          props.controller.setView(activeView() === "stations" ? "board" : "stations")
        },
      },
      {
        bind: "a",
        run: () => {
          if (railState().selection?.detailCardId) return
          props.controller.setView(activeView() === "automations" ? "board" : "automations")
        },
      },
      {
        bind: "x",
        run: () => {
          if (activeView() === "automations") {
            props.controller.clearAutomationNotice()
          }
        },
      },
      {
        id: "escoffier.rail.stations.filter",
        title: "Cycle Stations filter (All / Active / Idle)",
        bind: "f",
        run: () => {
          if (activeView() === "stations") {
            props.controller.cycleStationFilter()
          }
        },
      },
      {
        id: "escoffier.rail.nav.left",
        title: "Previous Rail column",
        bind: "left",
        run: () => {
          if (activeView() === "board") {
            props.controller.navigate("left")
          }
        },
      },
      {
        bind: "h",
        run: () => {
          if (activeView() === "board") {
            props.controller.navigate("left")
          }
        },
      },
      {
        id: "escoffier.rail.nav.right",
        title: "Next Rail column",
        bind: "right",
        run: () => {
          if (activeView() === "board") {
            props.controller.navigate("right")
          }
        },
      },
      {
        bind: "l",
        run: () => {
          if (activeView() === "board") {
            props.controller.navigate("right")
          }
        },
      },
      {
        bind: "1",
        run: () => {
          if (activeView() === "stations") {
            props.controller.setStationFilter("all")
          } else if (activeView() === "board") {
            props.controller.navigate("column:orders")
          }
        },
      },
      {
        bind: "2",
        run: () => {
          if (activeView() === "stations") {
            props.controller.setStationFilter("active")
          } else if (activeView() === "board") {
            props.controller.navigate("column:cooking")
          }
        },
      },
      {
        bind: "3",
        run: () => {
          if (activeView() === "stations") {
            props.controller.setStationFilter("idle")
          } else if (activeView() === "board") {
            props.controller.navigate("column:served")
          }
        },
      },
      {
        id: "escoffier.rail.nav.down",
        title: "Next Rail item",
        bind: "down",
        run: () => {
          if (activeView() === "stations") {
            props.controller.navigateStation("down")
          } else if (activeView() === "automations") {
            props.controller.navigateAutomation("down")
          } else {
            props.controller.navigate("down")
          }
        },
      },
      {
        bind: "j",
        run: () => {
          if (activeView() === "stations") {
            props.controller.navigateStation("down")
          } else if (activeView() === "automations") {
            props.controller.navigateAutomation("down")
          } else {
            props.controller.navigate("down")
          }
        },
      },
      {
        id: "escoffier.rail.nav.up",
        title: "Previous Rail item",
        bind: "up",
        run: () => {
          if (activeView() === "stations") {
            props.controller.navigateStation("up")
          } else if (activeView() === "automations") {
            props.controller.navigateAutomation("up")
          } else {
            props.controller.navigate("up")
          }
        },
      },
      {
        bind: "k",
        run: () => {
          if (activeView() === "stations") {
            props.controller.navigateStation("up")
          } else if (activeView() === "automations") {
            props.controller.navigateAutomation("up")
          } else {
            props.controller.navigate("up")
          }
        },
      },
      {
        bind: "g",
        run: () => {
          if (activeView() === "stations") {
            props.controller.navigateStation("first")
          } else if (activeView() === "automations") {
            props.controller.navigateAutomation("first")
          } else {
            props.controller.navigate("first")
          }
        },
      },
      {
        bind: "home",
        run: () => {
          if (activeView() === "stations") {
            props.controller.navigateStation("first")
          } else if (activeView() === "automations") {
            props.controller.navigateAutomation("first")
          } else {
            props.controller.navigate("first")
          }
        },
      },
      {
        bind: "shift+g",
        run: () => {
          if (activeView() === "stations") {
            props.controller.navigateStation("last")
          } else if (activeView() === "automations") {
            props.controller.navigateAutomation("last")
          } else {
            props.controller.navigate("last")
          }
        },
      },
      {
        bind: "end",
        run: () => {
          if (activeView() === "stations") {
            props.controller.navigateStation("last")
          } else if (activeView() === "automations") {
            props.controller.navigateAutomation("last")
          } else {
            props.controller.navigate("last")
          }
        },
      },
      {
        id: "escoffier.rail.detail.toggle",
        title: "Inspect Rail order",
        bind: "return",
        run: () => {
          if (activeView() === "automations") {
            const list = automations() ?? []
            const selected = list[railState().automationIndex ?? 0]
            if (selected?.activeOrderId) {
              props.controller.openOrderFromAutomation(selected.activeOrderId)
            }
            return
          }
          if (activeView() !== "board") return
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
          if (activeView() !== "board") return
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
        run: () => {
          if (activeView() !== "board") {
            props.controller.setView("board")
          }
          return openSearchPrompt()
        },
      },
      {
        id: "escoffier.rail.history",
        title: "Toggle Rail history",
        bind: "shift+h",
        run: () => {
          if (activeView() !== "board") {
            props.controller.setView("board")
          }
          void props.controller.toggleHistory()
        },
      },
      {
        id: "escoffier.rail.isolate",
        title: "Isolate selected order across lanes",
        bind: "o",
        run: () => {
          if (activeView() === "automations") {
            const list = automations() ?? []
            const selected = list[railState().automationIndex ?? 0]
            if (selected?.activeOrderId) {
              props.controller.openOrderFromAutomation(selected.activeOrderId)
            }
            return
          }
          if (activeView() === "board" && !railState().selection?.detailCardId) {
            props.controller.toggleIsolateSelected()
          }
        },
      },
      {
        id: "escoffier.rail.clear",
        title: "Return to live Rail",
        bind: "c",
        run: () => {
          if (activeView() === "stations") {
            props.controller.setStationFilter("all")
            return
          }
          void props.controller.clearQuery()
        },
      },
      {
        id: "escoffier.rail.page.prev",
        title: "Previous Rail page",
        bind: "[",
        run: () => {
          if (activeView() === "board") {
            void props.controller.prevPage()
          }
        },
      },
      {
        bind: "pageup",
        run: () => {
          if (activeView() === "board") {
            void props.controller.prevPage()
          }
        },
      },
      {
        id: "escoffier.rail.page.next",
        title: "Next Rail page",
        bind: "]",
        run: () => {
          if (activeView() === "board") {
            void props.controller.nextPage()
          }
        },
      },
      {
        bind: "pagedown",
        run: () => {
          if (activeView() === "board") {
            void props.controller.nextPage()
          }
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

  function renderCard(item: any, col: string, idx: number, colWidth: number) {
    const card = { ...item, id: item.key ?? item.id }
    const isSelected = () =>
      railState().selection?.column === col && railState().selection?.index === idx
    const isIsolated = () => isolatedOrderId() === item.orderId
    const highlightApproval = () =>
      Boolean(settings()?.highlightApprovals ?? true) && Boolean(item.needsApproval)
    const innerWidth = Math.max(14, colWidth - 4)
    const summary = flattened().orderSummaries.get(item.orderId) ?? null
    const depsDone = (item.dependsOn ?? []).filter((d: string) => !(item.waitingOn ?? []).includes(d))
    const depParts: string[] = []
    if ((item.waitingOn ?? []).length > 0) depParts.push(`Waits on: ${item.waitingOn.join(", ")}`)
    if (depsDone.length > 0) depParts.push(`After: ${depsDone.map((d: string) => `${d} (done)`).join(", ")}`)
    const depLine = depParts.join(" · ")
    const prLabel = item.progress?.pr ? formatPrStatusLabel(item.progress.pr, item.progress.prState) : ""

    const borderColor = () => {
      if (isSelected()) return highlightApproval() ? colors().warning : colors().accent
      if (highlightApproval()) return colors().warning
      if (item.blocked) return colors().error
      if (isIsolated()) return colors().accent
      return colors().border
    }

    const bgColor = () => {
      if (isSelected()) return colors().bgSelection
      if (highlightApproval()) return colors().warningBg
      return colors().bgRaised
    }

    const stageColor = () => {
      if (item.phase === "blocked") return colors().error
      if (item.phase === "ci-wait" || item.phase === "review-wait" || item.phase === "merge-wait" || item.phase === "awaiting-approval") {
        return colors().warning
      }
      if (item.phase === "coding" || item.phase === "admin") return colors().info
      if (item.phase === "served" || item.phase === "report-delivered") return colors().success
      return colors().textMuted
    }

    const fullId = item.synthetic ? item.orderId : `${item.orderId} / ${item.nodeId}`
    const elapsedSource =
      item.lane === "cooking"
        ? (item.startedAt ?? item.updatedAt ?? item.createdAt)
        : (item.updatedAt ?? item.createdAt)

    const cardKey = `${col}:${card.id}`
    onCleanup(() => {
      cardRefs.delete(cardKey)
    })

    return (
      <box
        ref={(el: any) => {
          if (el) cardRefs.set(cardKey, el)
          else cardRefs.delete(cardKey)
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
        onMouseUp={() => {
          props.controller.selectCard(card.id, { openDetail: true })
        }}
      >
        <box flexDirection="row" justifyContent="space-between" gap={1}>
          <text fg={isSelected() ? colors().textSelection : colors().textBase}>
            {`${isSelected() ? "▸ " : ""}${truncateText(item.taskName, Math.max(10, innerWidth - 8))}`}
          </text>
          <Show when={settings()?.showElapsedTime !== false}>
            <text fg={colors().textFaint}>
              {formatElapsed(elapsedSource, snapshot()?.asOf)}
            </text>
          </Show>
        </box>

        <box flexDirection="row" justifyContent="space-between" gap={1}>
          <text fg={colors().accent}>
            {`${item.badge.symbol} ${item.badge.label}`}
          </text>
          <Show when={summary}>
            <text fg={summary.blocked > 0 ? colors().error : colors().textFaint}>
              {summary.progressLabel}
            </text>
          </Show>
        </box>

        <text fg={colors().textFaint}>{fullId}</text>

        <box flexDirection="row" gap={1}>
          <text fg={stageColor()}>{item.stage}</text>
          <Show when={highlightApproval()}>
            <text fg={colors().warning}>▲ APPROVAL</text>
          </Show>
          <Show when={showsBlockedFlag(item)}>
            <text fg={colors().error}>! BLOCKED</text>
          </Show>
        </box>

        <Show when={depLine}>
          <text fg={colors().textFaint}>{depLine}</text>
        </Show>

        <Show when={prLabel}>
          <text fg={item.progress?.prState?.state === "merged" ? colors().success : colors().textMuted}>
            {prLabel}
          </text>
        </Show>

        <Show when={item.lane !== "served" && currentStepLine(item, { stale: stale().stale })}>
          {(line: () => string) => (
            <text fg={item.blocked ? colors().error : colors().info}>{truncateText(line(), innerWidth)}</text>
          )}
        </Show>

        <Show when={!layout().showCompactMeta}>
          <box flexDirection="row" justifyContent="space-between" gap={1}>
            <text fg={colors().textFaint}>{item.station}</text>
            <Show when={settings()?.showAgent !== false && item.agent}>
              <text fg={colors().textFaint}>{truncateText(item.agent, Math.max(8, innerWidth - 10))}</text>
            </Show>
          </box>
        </Show>
      </box>
    )
  }

  function renderColumn(col: string, colWidth: number) {
    const isActiveCol = () => railState().selection?.column === col
    const items = () => grouped()[col as "orders" | "cooking" | "served"] ?? []
    const workingAgents = () => (stale().stale ? 0 : countWorkingAgents(items()))
    const waitingChecks = () => (stale().stale ? 0 : countWaitingChecks(items()))
    const totalColCount = () => items().length

    onCleanup(() => {
      columnScrollRefs.delete(col)
    })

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
          <text fg={colors().textMuted}>
            {col === "cooking" && workingAgents() > 0
              ? `${workingAgents()} working · ${totalColCount()}`
              : col === "cooking" && waitingChecks() > 0
                ? `${waitingChecks()} waiting checks · ${totalColCount()}`
                : String(totalColCount())}
          </text>
        </box>

        <Show
          when={items().length > 0}
          fallback={
            <box paddingTop={1}>
              <text fg={colors().textFaint}>(empty)</text>
            </box>
          }
        >
          <scrollbox
            ref={(el: any) => {
              if (el) columnScrollRefs.set(col, el)
              else columnScrollRefs.delete(col)
            }}
            flexGrow={1}
            flexDirection="column"
            paddingTop={1}
          >
            <For each={items()}>
              {(item, idx) => renderCard(item, col, idx(), colWidth)}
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
        <box flexDirection="row" gap={1}>
          <text fg={colors().accent}>Escoffier Rail</text>
          <box
            paddingLeft={1}
            paddingRight={1}
            backgroundColor={activeView() === "board" ? colors().bgSelection : colors().bgRaised}
            onMouseUp={() => props.controller.setView("board")}
          >
            <text fg={activeView() === "board" ? colors().textSelection : colors().textMuted}>
              Board
            </text>
          </box>
          <box
            paddingLeft={1}
            paddingRight={1}
            backgroundColor={activeView() === "stations" ? colors().bgSelection : colors().bgRaised}
            onMouseUp={() => props.controller.setView("stations")}
          >
            <text fg={activeView() === "stations" ? colors().textSelection : colors().textMuted}>
              {formatStationsTabLabel(stations())}
            </text>
          </box>
          <box
            paddingLeft={1}
            paddingRight={1}
            backgroundColor={activeView() === "automations" ? colors().bgSelection : colors().bgRaised}
            onMouseUp={() => props.controller.setView("automations")}
          >
            <text fg={activeView() === "automations" ? colors().textSelection : colors().textMuted}>
              {formatAutomationsTabLabel(automations())}
            </text>
          </box>
          <Show when={activeView() === "board"}>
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
          </Show>
          <Show when={activeView() === "stations"}>
            <text fg={colors().textMuted}>[LIVE FLOOR]</text>
          </Show>
        </box>

        <box flexDirection="row" gap={2}>
          <Show when={snapshot() !== null && activeView() === "board"}>
            <text fg={colors().textMuted}>
              {paging().start > 0
                ? `${paging().start}–${paging().end} of ${snapshot().total} (p${paging().page}/${paging().totalPages})`
                : `0 of ${snapshot().total}`}
            </text>
          </Show>
          <Show when={snapshot() !== null}>
            <text fg={stale().stale ? colors().warning : colors().textFaint}>
              {formatFreshness(snapshot().asOf, nowMs())}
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

      {/* Order isolation banner */}
      <Show when={isolatedOrderId()}>
        <box
          flexDirection="row"
          justifyContent="space-between"
          paddingLeft={1}
          paddingRight={1}
          backgroundColor={colors().bgSelection}
        >
          <text fg={colors().textSelection}>
            {`ORDER: ${isolatedSummary() ? `${isolatedSummary().badge.symbol} ${isolatedSummary().badge.label} · ` : ""}${isolatedOrderId()}${isolatedSummary() ? ` · ${isolatedSummary().progressLabel}` : ""}`}
          </text>
          <text fg={colors().textMuted} onMouseUp={() => props.controller.clearIsolatedOrder()}>
            [c / Esc / o] Clear filter
          </text>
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
            stale={stale().stale}
            width={termWidth()}
            decisions={snapshot()?.decisions ?? []}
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
            when={activeView() === "board"}
            fallback={
              <Show
                when={activeView() === "stations"}
                fallback={
                  <AutomationsView
                    automations={automations()}
                    selectedIndex={railState().automationIndex ?? 0}
                    notice={railState().automationNotice ?? null}
                    width={termWidth()}
                    onSelectIndex={(idx) => {
                      const cur = railState().automationIndex ?? 0
                      if (idx === cur) return
                      const action = idx > cur ? "down" : "up"
                      for (let step = 0; step < Math.abs(idx - cur); step += 1) {
                        props.controller.navigateAutomation(action)
                      }
                    }}
                    onRequestAction={(jobId, action) => props.controller.requestAutomationAction(jobId, action)}
                    onDismissNotice={() => props.controller.clearAutomationNotice()}
                    onOpenOrder={(orderId) => props.controller.openOrderFromAutomation(orderId)}
                  />
                }
              >
                <StationsView
                  stations={stations()}
                  settings={settings()}
                  asOf={snapshot()?.asOf ?? nowMs()}
                  filter={railState().stationFilter ?? "all"}
                  selectedIndex={railState().stationIndex ?? 0}
                  width={termWidth()}
                  onSelectFilter={(nextFilter) => props.controller.setStationFilter(nextFilter)}
                  onSelectIndex={(idx) => {
                    const cur = railState().stationIndex ?? 0
                    if (idx === cur) return
                    const action = idx > cur ? "down" : "up"
                    for (let step = 0; step < Math.abs(idx - cur); step += 1) {
                      props.controller.navigateStation(action)
                    }
                  }}
                />
              </Show>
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
                      ? "Press s/Tab for Stations, Shift+H for history, / to search, or r to refresh."
                      : "Press c to return to live view, s/Tab for Stations, or / to search again."}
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
                      const count = () => grouped()[col].length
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
          {activeView() === "stations"
            ? layout().mode === "narrow"
              ? "↑/↓ station  f filter  Tab view  r refresh  Esc back"
              : "j/k or ↑/↓ station  •  f or 1/2/3 filter (All/Active/Idle)  •  Tab cycle  •  s board  •  a automations  •  r refresh  •  Esc back"
            : activeView() === "automations"
              ? layout().mode === "narrow"
                ? "↑/↓ job  o/Enter order  x dismiss  Tab view  r refresh"
                : "j/k or ↑/↓ job  •  o/Enter open order  •  x dismiss notice  •  Tab cycle  •  a/s views  •  r refresh  •  Esc back (Run/Pause/Resume via Head Chef consent)"
              : layout().mode === "narrow"
                ? "←/→ col  ↑/↓ task  Enter detail  o isolate  / search  Esc back"
                : "h/l or ←/→ col  •  j/k or ↑/↓ task  •  Enter detail  •  o isolate order  •  Tab/s/a views  •  / search  •  Shift+H history  •  c clear  •  [/] page  •  r refresh  •  Esc back"}
        </text>
        <text fg={colors().textFaint}>Read-only</text>
      </box>
    </box>
  )
}
