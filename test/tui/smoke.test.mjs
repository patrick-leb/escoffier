import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { createDemoManifest, writePrivatePolicy, writeStationManifest } from "../host/helpers.mjs"

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const SRC_TUI_DIR = path.join(PKG_ROOT, "src", "tui")

function hasOpenCode267AndPython() {
  const oc = spawnSync("opencode", ["--version"], { encoding: "utf8" })
  if (oc.status !== 0 || typeof oc.stdout !== "string" || !/\bv?2\.6\.7\b/.test(oc.stdout)) {
    return false
  }
  const py = spawnSync("python3", ["-c", "import pty"], { encoding: "utf8" })
  return py.status === 0
}

function copyDirRecursive(src, dst) {
  fs.mkdirSync(dst, { recursive: true })
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name)
    const dstPath = path.join(dst, entry.name)
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, dstPath)
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, dstPath)
    }
  }
}

// Mandatory CI-safe contract checks (always run even when opencode CLI is absent)
test("TUI plugin contract checks (CI-safe): exports ./tui, isolates sidebar live controller, selects clicked card by ID, labels page-local & stale states", () => {
  const pkgJson = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, "package.json"), "utf8"))
  assert.equal(pkgJson.exports?.["./tui"], "./src/tui/index.tsx")

  const indexSrc = fs.readFileSync(path.join(SRC_TUI_DIR, "index.tsx"), "utf8")
  assert.match(indexSrc, /import\s+\{\s*RailRpc\s*\}\s+from\s+["']\.\.\/rail\/rpc\.js["']/)
  assert.match(indexSrc, /const\s+liveController\s*=\s*createRailController/)
  assert.match(indexSrc, /const\s+boardController\s*=\s*createRailController/)
  assert.match(indexSrc, /<SidebarSection[\s\S]*controller=\{liveController\}/)
  assert.match(indexSrc, /<RailBoard[\s\S]*controller=\{boardController\}/)
  assert.match(indexSrc, /liveController\.dispose\(\)/)
  assert.match(indexSrc, /boardController\.dispose\(\)/)
  assert.match(indexSrc, /append:\s*["']sidebar\.content["']/)
  assert.match(indexSrc, /name:\s*["']rail["']/)

  const boardSrc = fs.readFileSync(path.join(SRC_TUI_DIR, "components", "RailBoard.tsx"), "utf8")
  assert.match(boardSrc, /props\.controller\.selectCard\(card\.id,\s*\{\s*openDetail:\s*true\s*\}\)/)
  assert.match(boardSrc, /isPaginatedSnapshot/)
  assert.match(boardSrc, /page-local/)
  assert.match(boardSrc, /getStaleState/)
  assert.match(boardSrc, /lastSuccessAt/)
  assert.match(boardSrc, /formatStationsTabLabel/)
  assert.match(boardSrc, /scrollContainerToItem/)
  assert.match(boardSrc, /bind:\s*["']home["']/)
  assert.match(boardSrc, /bind:\s*["']end["']/)

  const sidebarSrc = fs.readFileSync(path.join(SRC_TUI_DIR, "components", "SidebarSection.tsx"), "utf8")
  assert.match(sidebarSrc, /isPaginatedSnapshot/)
  assert.match(sidebarSrc, /page-local/)
  assert.match(sidebarSrc, /getStaleState/)
  assert.match(sidebarSrc, /lastSuccessAt/)
  assert.match(sidebarSrc, /formatSidebarStationLine/)
  assert.match(sidebarSrc, /RAIL_STATIONS_CAP_NOTICE/)

  const modelSrc = fs.readFileSync(path.join(SRC_TUI_DIR, "model.js"), "utf8")
  assert.match(modelSrc, /Pass stations:/)
  assert.match(modelSrc, /in Pass/)

  assert.match(indexSrc, /name:\s*["']stations["']/)
  assert.match(boardSrc, /<StationsView/)

  const stationsSrc = fs.readFileSync(path.join(SRC_TUI_DIR, "components", "StationsView.tsx"), "utf8")
  assert.match(stationsSrc, /Pass reservations only/)
  assert.match(stationsSrc, /No Pass reservations/)
  assert.match(stationsSrc, /order updated/)
  assert.match(stationsSrc, /showAgent !== false/)
  assert.match(stationsSrc, /scrollContainerToItem/)
  assert.match(stationsSrc, /formatStationCount/)
  assert.match(stationsSrc, /RAIL_STATIONS_CAP_NOTICE/)
})

// Optional native smoke #1: HQ-shaped discovery using package root + external OPENCODE_CONFIG & OPENCODE_CONFIG_DIR
test(
  "OpenCode 2.6.7 isolated HQ-shaped discovery smoke: loads package ./tui via external OPENCODE_CONFIG and OPENCODE_CONFIG_DIR",
  { skip: !hasOpenCode267AndPython(), timeout: 30_000 },
  () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "escoffier-hq-tui-"))
    try {
      const isoHome = path.join(base, "user-home")
      const hqHome = path.join(base, "hq-home")
      const configDir = path.join(hqHome, "config")
      const xdgCfg = path.join(hqHome, "xdg-config")
      const xdgData = path.join(hqHome, "data")
      const xdgState = path.join(hqHome, "state")
      const xdgCache = path.join(hqHome, "cache")
      const isoTmp = path.join(base, "tmp")
      const proj = path.join(base, "proj")

      for (const d of [isoHome, hqHome, configDir, xdgCfg, xdgData, xdgState, xdgCache, isoTmp, proj]) {
        fs.mkdirSync(d, { recursive: true, mode: 0o700 })
      }
      fs.chmodSync(hqHome, 0o700)

      const realProj = fs.realpathSync(proj)
      const realHqHome = fs.realpathSync(hqHome)
      const realPkgRoot = fs.realpathSync(PKG_ROOT)

      // Station manifest inside proj, but NO project-local opencode.json (HQ-shaped!)
      writeStationManifest(realProj, ".opencode/stations/demo.json", createDemoManifest("demo", realProj))
      assert.equal(fs.existsSync(path.join(realProj, "opencode.json")), false)

      // Valid owner-only private policy inside HQ home
      writePrivatePolicy(realHqHome, "home", {
        version: 1,
        profile: "home",
        headRoot: realProj,
        mode: "observe",
        memory: false,
        locations: [
          {
            root: realProj,
            stations: [
              {
                id: "demo",
                manifest: ".opencode/stations/demo.json",
                forgeRepo: "example/demo",
                jiraSite: null,
                legacy: {},
              },
            ],
          },
        ],
        jobs: [],
        catalog: [],
        jiraReadTools: [],
        slack: { enabled: false, team: null, channels: [] },
      })

      // External OPENCODE_CONFIG pointing directly at the package root
      const externalConfigPath = path.join(realHqHome, "opencode.json")
      fs.writeFileSync(
        externalConfigPath,
        JSON.stringify(
          {
            $schema: "https://opencode.ai/config.json",
            plugins: [
              {
                package: realPkgRoot,
                options: {
                  profile: "home",
                  stations: [".opencode/stations/demo.json"],
                  mode: "observe",
                },
              },
            ],
          },
          null,
          2,
        ) + "\n",
        { encoding: "utf8", mode: 0o600 },
      )

      const logFile = path.join(xdgData, "opencode", "log", "opencode.log")
      const passDb = path.join(realHqHome, "escoffier", "home", "pass.sqlite")

      const pyScript = `
import os, pty, select, subprocess, time, sys

proj = sys.argv[1]
log_file = sys.argv[2]
pass_db = sys.argv[3]

env = os.environ.copy()
env.update({
    "HOME": sys.argv[4],
    "ESCOFFIER_PROFILE": "home",
    "OPENCODE_KITCHEN_HOME": sys.argv[5],
    "OPENCODE_CONFIG": sys.argv[6],
    "OPENCODE_CONFIG_DIR": sys.argv[7],
    "XDG_CONFIG_HOME": sys.argv[8],
    "XDG_DATA_HOME": sys.argv[9],
    "XDG_STATE_HOME": sys.argv[10],
    "XDG_CACHE_HOME": sys.argv[11],
    "TMPDIR": sys.argv[12],
    "TERM": "xterm-256color",
})

master, slave = pty.openpty()
proc = subprocess.Popen(
    ["opencode", "--standalone", "--log-level", "debug", proj],
    stdin=slave, stdout=slave, stderr=slave,
    env=env, cwd=proj, close_fds=True,
)
os.close(slave)

deadline = time.time() + 18
while time.time() < deadline:
    if os.path.exists(pass_db) and os.path.exists(log_file):
        try:
            text = open(log_file, errors="replace").read()
            if "escoffier.tui" in text:
                time.sleep(0.5)
                break
        except OSError:
            pass
    r, _, _ = select.select([master], [], [], 0.2)
    if r:
        try:
            os.read(master, 4096)
        except OSError:
            break
    if proc.poll() is not None:
        break

proc.terminate()
try:
    proc.wait(timeout=3)
except subprocess.TimeoutExpired:
    proc.kill()
os.close(master)
`

      const run = spawnSync(
        "python3",
        [
          "-c",
          pyScript,
          realProj,
          logFile,
          passDb,
          isoHome,
          realHqHome,
          externalConfigPath,
          configDir,
          xdgCfg,
          xdgData,
          xdgState,
          xdgCache,
          isoTmp,
        ],
        { encoding: "utf8", timeout: 25_000 },
      )

      assert.equal(run.status, 0, `HQ discovery smoke runner failed: ${run.stderr || run.stdout}`)
      assert.equal(
        fs.existsSync(passDb),
        true,
        "Actual escoffier server plugin must initialize pass.sqlite inside isolated HQ home",
      )
      assert.equal(fs.existsSync(logFile), true, "Isolated opencode.log must exist")

      const logText = fs.readFileSync(logFile, "utf8")
      assert.match(
        logText,
        /escoffier\.tui/,
        `Expected package ./tui plugin (escoffier.tui) to load via external OPENCODE_CONFIG/OPENCODE_CONFIG_DIR.\nLog tail:\n${logText.slice(-2000)}`,
      )
      assert.doesNotMatch(
        logText,
        /escoffier\.tui[^\n]*(error|failed|exception)/i,
        `Unexpected error loading escoffier.tui:\n${logText.slice(-2000)}`,
      )
    } finally {
      fs.rmSync(base, { recursive: true, force: true })
    }
  },
)

// Optional native smoke #2: end-to-end RailRpc.snapshot + /rail route mount/render verification
test(
  "OpenCode 2.6.7 isolated TUI contract smoke: registers sidebar/route/slash, calls RailRpc.snapshot end-to-end, navigates to /rail, cleans up",
  { skip: !hasOpenCode267AndPython(), timeout: 30_000 },
  () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "escoffier-tui-smoke-"))
    try {
      const isoHome = path.join(base, "home")
      const isoCfg = path.join(base, "config")
      const isoData = path.join(base, "data")
      const isoCache = path.join(base, "cache")
      const isoState = path.join(base, "state")
      const isoTmp = path.join(base, "tmp")
      const proj = path.join(base, "proj")
      const stagedPkg = path.join(base, "staged-escoffier")
      const reportFile = path.join(base, "smoke-report.json")
      const serverCallsFile = path.join(base, "server-calls.json")

      for (const d of [
        isoHome,
        isoCfg,
        isoData,
        isoCache,
        isoState,
        isoTmp,
        proj,
        stagedPkg,
        path.join(isoCfg, "opencode"),
        path.join(stagedPkg, "src", "rail"),
      ]) {
        fs.mkdirSync(d, { recursive: true })
      }

      copyDirRecursive(SRC_TUI_DIR, path.join(stagedPkg, "src", "tui"))
      copyDirRecursive(path.join(PKG_ROOT, "src", "rail"), path.join(stagedPkg, "src", "rail"))
      fs.symlinkSync(
        path.join(PKG_ROOT, "node_modules"),
        path.join(stagedPkg, "node_modules"),
        "dir",
      )

      fs.writeFileSync(
        path.join(stagedPkg, "src", "index.js"),
        `import fs from "node:fs"
import { Plugin } from "@opencode/plugin"
import { RailRpc } from "./rail/rpc.js"

export default Plugin.define({
  id: "escoffier.smoke.server",
  async setup(ctx) {
    const calls = []
    const reg = await ctx.rpc.register(RailRpc, {
      snapshot: async (input) => {
        calls.push({ input, directory: ctx.location?.directory ?? null })
        fs.writeFileSync(${JSON.stringify(serverCallsFile)}, JSON.stringify(calls, null, 2))
        return {
          asOf: Date.now(),
          settings: {
            servedRetentionHours: 24,
            autoRefreshSeconds: 10,
            showAgent: true,
            showElapsedTime: true,
            highlightApprovals: true,
          },
          counts: { orders: 1, cooking: 1, served: 1 },
          total: 3,
          cards: [
            {
              id: "ORDER-SMOKE-1",
              column: "orders",
              stage: "awaiting_approval",
              stations: ["core"],
              agent: null,
              createdAt: Date.now() - 120_000,
              updatedAt: Date.now() - 60_000,
              needsApproval: true,
              blocked: false,
              nodes: [{ id: "n1", station: "core", state: "waiting_approval" }],
            },
            {
              id: "ORDER-SMOKE-2",
              column: "cooking",
              stage: "implementing",
              stations: ["tui"],
              agent: "cook-coder",
              createdAt: Date.now() - 300_000,
              updatedAt: Date.now() - 15_000,
              needsApproval: false,
              blocked: false,
              nodes: [{ id: "n2", station: "tui", state: "running", progress: {
                claimed: true, title: "Smoke", facts: ["Checks running"], pr: { number: 7, url: null },
                steps: [
                  { text: "Read", status: "completed", note: null },
                  { text: "Fix", status: "in_progress", note: "Checks running" },
                ],
                activity: { state: "active", count: 1, lastAt: null, agents: [{ role: "cook-coder", title: "Fix it" }] },
              } }],
            },
            {
              id: "ORDER-SMOKE-3",
              column: "served",
              stage: "merged",
              stations: ["docs"],
              agent: "cook-docs",
              createdAt: Date.now() - 600_000,
              updatedAt: Date.now() - 30_000,
              needsApproval: false,
              blocked: false,
              nodes: [{ id: "n3", station: "docs", state: "done" }],
            },
          ],
          stations: [
            {
              id: "tui",
              status: "cooking",
              agent: "chef-de-partie",
              capacity: 2,
              activeCount: 1,
              queuedCount: 0,
              needsApproval: false,
              blocked: false,
              active: [
                {
                  orderId: "ORDER-SMOKE-2",
                  nodeId: "n2",
                  status: "running",
                  agent: "chef-de-partie",
                  updatedAt: Date.now() - 15_000,
                  needsApproval: false,
                  blocked: false,
                },
              ],
            },
            {
              id: "docs",
              status: "idle",
              agent: null,
              capacity: 1,
              activeCount: 0,
              queuedCount: 0,
              needsApproval: false,
              blocked: false,
              active: [],
            },
          ],
        }
      },
    })
    return () => reg.dispose()
  },
})
`,
        "utf8",
      )

      fs.writeFileSync(
        path.join(stagedPkg, "src", "tui", "smoke-entry.tsx"),
        `import fs from "node:fs"
import { Plugin } from "@opencode/plugin/tui"
import railPlugin from "./index.tsx"

export default Plugin.define({
  id: "escoffier.tui.smoke.wrapper",
  setup(context) {
    const observed = {
      pluginId: railPlugin.id,
      appVersion: context.app?.version ?? null,
      slots: [],
      routes: [],
      slashCommands: [],
      rpcResults: [],
      rpcErrors: [],
      setupError: null,
      routeNavigated: null,
      stationsRouteView: null,
      completed: false,
    }
    let stage = "initial"

    const wrappedClient = new Proxy(context.client, {
      get(target, prop, receiver) {
        if (prop === "rpc") {
          return (def) => {
            const sub = target.rpc(def)
            return new Proxy(sub, {
              get(subTarget, subProp, subReceiver) {
                if (subProp === "snapshot") {
                  return async (input, options) => {
                    try {
                      const out = await subTarget.snapshot(input, options)
                      observed.rpcResults.push({
                        input,
                        total: out?.total,
                        counts: out?.counts,
                        stationsCount: Array.isArray(out?.stations) ? out.stations.length : null,
                        locationDirectory: options?.location?.directory ?? null,
                      })
                      if (stage === "initial") {
                        stage = "scheduling_rail"
                        setTimeout(() => {
                          try {
                            stage = "rail_dispatched"
                            context.keymap.dispatch("escoffier.rail.open")
                            const cur = context.ui.router.current()
                            observed.routeNavigated = cur?.type === "plugin" ? cur.name : cur?.type ?? null
                            fs.writeFileSync(${JSON.stringify(reportFile)}, JSON.stringify(observed, null, 2))
                          } catch (err) {
                            observed.setupError = String(err?.stack ?? err)
                            fs.writeFileSync(${JSON.stringify(reportFile)}, JSON.stringify(observed, null, 2))
                          }
                        }, 50)
                      } else if (stage === "rail_dispatched") {
                        stage = "scheduling_stations"
                        setTimeout(() => {
                          try {
                            stage = "stations_dispatched"
                            context.keymap.dispatch("escoffier.rail.stations")
                            const stCur = context.ui.router.current()
                            observed.stationsRouteView =
                              stCur?.type === "plugin" && stCur?.name === "rail"
                                ? stCur?.data?.view ?? null
                                : null
                            fs.writeFileSync(${JSON.stringify(reportFile)}, JSON.stringify(observed, null, 2))
                          } catch (err) {
                            observed.setupError = String(err?.stack ?? err)
                            fs.writeFileSync(${JSON.stringify(reportFile)}, JSON.stringify(observed, null, 2))
                          }
                        }, 50)
                      } else if (stage === "stations_dispatched") {
                        stage = "done"
                        observed.completed = true
                      }
                      fs.writeFileSync(${JSON.stringify(reportFile)}, JSON.stringify(observed, null, 2))
                      return out
                    } catch (err) {
                      observed.rpcErrors.push(String(err?.message ?? err))
                      fs.writeFileSync(${JSON.stringify(reportFile)}, JSON.stringify(observed, null, 2))
                      throw err
                    }
                  }
                }
                return Reflect.get(subTarget, subProp, subReceiver)
              },
            })
          }
        }
        return Reflect.get(target, prop, receiver)
      },
    })

    const wrappedUi = {
      ...context.ui,
      slot(claim) {
        observed.slots.push(Object.keys(claim).filter((k) => k !== "render").map((k) => k + ":" + claim[k]))
        return context.ui.slot(claim)
      },
      router: {
        ...context.ui.router,
        register(page) {
          observed.routes.push(page.name)
          return context.ui.router.register(page)
        },
      },
    }

    const wrappedKeymap = {
      ...context.keymap,
      layer(factory) {
        const layer = factory()
        for (const cmd of layer.commands ?? []) {
          if (cmd.slash?.name) {
            observed.slashCommands.push({
              id: cmd.id,
              slash: cmd.slash.name,
              aliases: cmd.slash.aliases ?? [],
              arguments: Boolean(cmd.slash.arguments),
            })
          }
        }
        return context.keymap.layer(factory)
      },
    }

    const wrappedContext = {
      ...context,
      client: wrappedClient,
      ui: wrappedUi,
      keymap: wrappedKeymap,
    }

    let cleanup = null
    try {
      cleanup = railPlugin.setup(wrappedContext)
    } catch (err) {
      observed.setupError = String(err?.stack ?? err)
    }
    fs.writeFileSync(${JSON.stringify(reportFile)}, JSON.stringify(observed, null, 2))

    return () => {
      if (typeof cleanup === "function") cleanup()
    }
  },
})
`,
        "utf8",
      )

      fs.writeFileSync(
        path.join(stagedPkg, "package.json"),
        JSON.stringify(
          {
            name: "opencode-escoffier-tui-smoke",
            type: "module",
            exports: {
              ".": "./src/index.js",
              "./tui": "./src/tui/smoke-entry.tsx",
            },
          },
          null,
          2,
        ),
        "utf8",
      )

      fs.writeFileSync(
        path.join(proj, "opencode.json"),
        JSON.stringify(
          {
            $schema: "https://opencode.ai/config.json",
            plugins: [stagedPkg],
          },
          null,
          2,
        ),
        "utf8",
      )

      const pyScript = `
import os, pty, select, subprocess, time, sys

proj = sys.argv[1]
report_file = sys.argv[2]
server_calls_file = sys.argv[3]

env = os.environ.copy()
env.update({
    "HOME": sys.argv[4],
    "XDG_CONFIG_HOME": sys.argv[5],
    "XDG_DATA_HOME": sys.argv[6],
    "XDG_CACHE_HOME": sys.argv[7],
    "XDG_STATE_HOME": sys.argv[8],
    "TMPDIR": sys.argv[9],
    "TERM": "xterm-256color",
})

master, slave = pty.openpty()
proc = subprocess.Popen(
    ["opencode", "--standalone", proj],
    stdin=slave, stdout=slave, stderr=slave,
    env=env, cwd=proj, close_fds=True,
)
os.close(slave)

deadline = time.time() + 18
while time.time() < deadline:
    if os.path.exists(report_file) and os.path.exists(server_calls_file):
        try:
            text = open(report_file).read()
            if '"completed": true' in text and '"routeNavigated": "rail"' in text and '"stationsRouteView": "stations"' in text and '"total": 3' in text:
                time.sleep(0.1)
                break
        except OSError:
            pass
    r, _, _ = select.select([master], [], [], 0.2)
    if r:
        try:
            os.read(master, 4096)
        except OSError:
            break
    if proc.poll() is not None:
        break

proc.terminate()
try:
    proc.wait(timeout=3)
except subprocess.TimeoutExpired:
    proc.kill()
os.close(master)
`

      const run = spawnSync(
        "python3",
        [
          "-c",
          pyScript,
          proj,
          reportFile,
          serverCallsFile,
          isoHome,
          isoCfg,
          isoData,
          isoCache,
          isoState,
          isoTmp,
        ],
        { encoding: "utf8", timeout: 25_000 },
      )

      assert.equal(run.status, 0, `Smoke runner failed: ${run.stderr || run.stdout}`)
      assert.equal(fs.existsSync(reportFile), true, "TUI plugin smoke report must be written")

      const report = JSON.parse(fs.readFileSync(reportFile, "utf8"))
      assert.equal(report.setupError, null, `TUI setup threw: ${report.setupError}`)
      assert.equal(report.pluginId, "escoffier.tui")
      assert.equal(report.routeNavigated, "rail", "Dispatching escoffier.rail.open must navigate to rail route")
      assert.equal(
        report.stationsRouteView,
        "stations",
        "Dispatching escoffier.rail.stations must navigate to rail route with stations view",
      )
      assert.ok(
        report.slots.some((s) => s.includes("append:sidebar.content")),
        `Expected append:sidebar.content slot, got ${JSON.stringify(report.slots)}`,
      )
      assert.ok(
        report.routes.includes("rail"),
        `Expected 'rail' route registration, got ${JSON.stringify(report.routes)}`,
      )
      assert.ok(
        report.slashCommands.some(
          (c) => c.id === "escoffier.rail.open" && c.slash === "rail" && c.arguments === true,
        ),
        `Expected /rail slash command, got ${JSON.stringify(report.slashCommands)}`,
      )
      assert.ok(
        report.slashCommands.some(
          (c) => c.id === "escoffier.rail.stations" && c.slash === "stations" && c.arguments === false,
        ),
        `Expected /stations slash command, got ${JSON.stringify(report.slashCommands)}`,
      )
      assert.equal(report.rpcErrors.length, 0, `Unexpected RPC errors: ${JSON.stringify(report.rpcErrors)}`)
      assert.ok(
        report.rpcResults.length >= 1,
        `Expected RailRpc.snapshot call from TUI, got ${JSON.stringify(report)}`,
      )
      assert.deepEqual(report.rpcResults[0].input, { query: "", offset: 0 })
      assert.equal(report.rpcResults[0].total, 3)
      assert.deepEqual(report.rpcResults[0].counts, { orders: 1, cooking: 1, served: 1 })
      assert.equal(report.rpcResults[0].stationsCount, 2)
      assert.equal(
        fs.realpathSync(report.rpcResults[0].locationDirectory),
        fs.realpathSync(proj),
        "TUI RPC call must pass current location explicitly",
      )

      assert.equal(fs.existsSync(serverCallsFile), true, "Server RPC handler must have been invoked")
      const serverCalls = JSON.parse(fs.readFileSync(serverCallsFile, "utf8"))
      assert.ok(serverCalls.length >= 1)
      assert.deepEqual(serverCalls[0].input, { query: "", offset: 0 })
    } finally {
      fs.rmSync(base, { recursive: true, force: true })
    }
  },
)
