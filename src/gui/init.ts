import plugin from "@opencode/plugin"
import ui from "@opencode/ui"
import { setupRailWindow } from "./rail-window.ts"

export default plugin.defineWindow((ctx) => {
  setupRailWindow(ctx, ui, task)
})
