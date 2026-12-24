import { createSignal } from "solid-js"
import { Plugin } from "@opencode/plugin/tui"
import type { Context, Destination, Route } from "@opencode/plugin/tui/context"
import { RailRpc } from "../rail/rpc.js"
import { createRailController } from "./controller.js"
import {
  locationScopeKey,
  parseRailNavigationInput,
  resolveLocationRef,
} from "./model.js"
import { RailBoard } from "./components/RailBoard.tsx"
import { SidebarSection } from "./components/SidebarSection.tsx"

export const RAIL_PLUGIN_ID = "escoffier.tui"
export const RAIL_ROUTE_NAME = "rail"

function toExitDestination(route: Route | null | undefined): Destination {
  if (route && route.type === "session" && typeof route.sessionID === "string") {
    return { type: "session", sessionID: route.sessionID }
  }
  return { type: "home" }
}

export function createRailTuiPlugin(deps?: { readonly railRpc?: typeof RailRpc }) {
  const railRpc = deps?.railRpc ?? RailRpc

  return Plugin.define({
    id: RAIL_PLUGIN_ID,
    setup(context: Context) {
      const location = resolveLocationRef(context)
      const scopeKey = locationScopeKey(location)
      const rpcClient = context.client.rpc(railRpc)
      // Dedicated live controller for sidebar counts; independent of /rail search/history/paging
      const liveController = createRailController({ rpcClient, location })
      const boardController = createRailController({ rpcClient, location })

      // Per-location durable sidebar collapse preference (never leaks across locations)
      const [localCollapsed, setLocalCollapsed] = createSignal(false)
      let storeState: { collapsedByLocation?: Record<string, boolean> } | null = null
      let updateStore:
        | ((mutation: (draft: { collapsedByLocation: Record<string, boolean> }) => void) => Promise<void>)
        | null = null

      try {
        if (context.storage && typeof context.storage.store === "function") {
          const [stored, mutate] = context.storage.store("escoffier.rail.ui", {
            initial: { collapsedByLocation: {} as Record<string, boolean> },
          })
          storeState = stored
          updateStore = mutate
        }
      } catch {
        storeState = null
        updateStore = null
      }

      const isCollapsed = () => {
        if (storeState && storeState.collapsedByLocation) {
          return Boolean(storeState.collapsedByLocation[scopeKey])
        }
        return localCollapsed()
      }

      const toggleCollapsed = () => {
        const next = !isCollapsed()
        setLocalCollapsed(next)
        if (updateStore) {
          void updateStore((draft) => {
            if (!draft.collapsedByLocation || typeof draft.collapsedByLocation !== "object") {
              draft.collapsedByLocation = {}
            }
            draft.collapsedByLocation[scopeKey] = next
          }).catch(() => {})
        }
      }

      let returnRoute: Route | null = null

      const openRail = async (input?: string) => {
        const currentRoute = context.ui.router.current()
        if (currentRoute.type !== "plugin" || currentRoute.name !== RAIL_ROUTE_NAME) {
          returnRoute = currentRoute
        }
        const parsed = parseRailNavigationInput(input)
        boardController.setView(parsed.view)
        context.ui.router.navigate({
          type: "plugin",
          name: RAIL_ROUTE_NAME,
          data: { query: parsed.query, view: parsed.view },
        })
        if (parsed.view === "stations" || parsed.view === "automations") {
          await boardController.refresh()
        } else if (input !== undefined && input.trim().length > 0) {
          await boardController.setQuery(parsed.query)
        } else {
          await boardController.refresh()
        }
      }

      const exitRail = () => {
        context.ui.router.navigate(toExitDestination(returnRoute))
      }

      const unregisterSidebar = context.ui.slot({
        append: "sidebar.content",
        render: () => (
          <SidebarSection
            controller={liveController}
            collapsed={isCollapsed}
            onToggleCollapse={toggleCollapsed}
            onOpenRail={() => {
              void openRail()
            }}
            onOpenStations={() => {
              void openRail("stations")
            }}
          />
        ),
      })

      const unregisterRoute = context.ui.router.register({
        name: RAIL_ROUTE_NAME,
        render: () => <RailBoard controller={boardController} onExit={exitRail} />,
      })

      context.keymap.layer(() => ({
        mode: "global",
        priority: 10,
        commands: [
          {
            id: "escoffier.rail.open",
            title: "Open Escoffier Rail",
            description: "View Orders, Cooking, Served Kanban board and live Stations floor",
            group: "Escoffier",
            palette: true,
            suggested: true,
            slash: {
              name: "rail",
              aliases: ["board", "orders"],
              arguments: true,
            },
            run: async (input) => {
              await openRail(input)
            },
          },
          {
            id: "escoffier.rail.stations",
            title: "Open Escoffier Stations",
            description: "View live station statuses, Pass slot reservations, and active assignments",
            group: "Escoffier",
            palette: true,
            slash: {
              name: "stations",
              arguments: false,
            },
            run: async () => {
              await openRail("stations")
            },
          },
          {
            id: "escoffier.rail.sidebar.toggle",
            title: "Toggle Escoffier Rail sidebar",
            description: "Collapse or expand the Rail counts in the sidebar",
            group: "Escoffier",
            palette: true,
            run: () => {
              toggleCollapsed()
            },
          },
          {
            id: "escoffier.rail.refresh",
            title: "Refresh Escoffier Rail",
            description: "Fetch the latest Rail snapshot for this location",
            group: "Escoffier",
            palette: true,
            run: async () => {
              const refreshes = [liveController.refresh()]
              if (boardController.getState().snapshot !== null) {
                refreshes.push(boardController.refresh())
              }
              await Promise.all(refreshes)
            },
          },
        ],
      }))

      // Initial read-only live snapshot fetch for sidebar counts
      void liveController.refresh()

      let cleaned = false
      return () => {
        if (cleaned) return
        cleaned = true
        liveController.dispose()
        boardController.dispose()
        try {
          unregisterSidebar()
        } catch {
          // Ignore teardown errors
        }
        try {
          unregisterRoute()
        } catch {
          // Ignore teardown errors
        }
      }
    },
  })
}

export default createRailTuiPlugin()
