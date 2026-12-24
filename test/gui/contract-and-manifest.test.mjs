import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve, dirname } from "node:path"
import { fileURLToPath } from "node:url"

import {
  DEFAULT_RAIL_SETTINGS,
  RAIL_ASSIGNMENT_STATUSES,
  RAIL_COLUMNS,
  RAIL_MAX_STATIONS,
  RAIL_PAGE_SIZE,
  RAIL_QUIET_MS,
  RAIL_RPC_ID,
  RAIL_RPC_METHOD,
  RAIL_STATION_STATUSES,
  buildSnapshotInput,
  clampPollIntervalSeconds,
  filterStations,
  formatElapsed,
  formatFreshness,
  formatOrderUpdated,
  isSnapshotStale,
  locationKey,
  normalizeSnapshot,
  summarizeStations,
  workspaceLabel,
} from "../../src/gui/contract.ts"

import { RAIL_QUIET_MS as SERVER_QUIET_MS } from "../../src/rail/settings.js"
import { RAIL_QUIET_MS as TUI_QUIET_MS } from "../../src/tui/model.js"

const __dirname = dirname(fileURLToPath(import.meta.url))
const GUI_DIR = resolve(__dirname, "../../src/gui")

test("plugin.toml declares a valid read-only OpenCode Desktop GUI manifest", () => {
  const raw = readFileSync(resolve(GUI_DIR, "plugin.toml"), "utf8")

  assert.match(raw, /^id\s*=\s*"escoffier-rail"$/m)
  assert.match(raw, /^name\s*=\s*"Escoffier Rail"$/m)
  assert.match(raw, /^version\s*=\s*"0\.4\.0"$/m)
  assert.match(raw, /^contract\s*=\s*"1\.22"$/m)
  assert.match(raw, /^entry\s*=\s*"init\.ts"$/m)
  assert.match(raw, /^capabilities\s*=\s*\["server-rpc"\]$/m)

  // Strictly read-only: must never request write or privileged capabilities.
  for (const forbidden of [
    "server-write",
    "workspace-write",
    "process",
    "network",
    "terminal",
    "secrets",
    "shaders",
  ]) {
    assert.equal(raw.includes(`"${forbidden}"`), false, `must not request ${forbidden}`)
  }

  const initSource = readFileSync(resolve(GUI_DIR, "init.ts"), "utf8")
  assert.match(initSource, /from\s+"@opencode\/plugin"/)
  assert.match(initSource, /from\s+"@opencode\/ui"/)
  assert.match(initSource, /plugin\.defineWindow/)
})

test("RPC contract constants match the server RailRpc specification", () => {
  assert.equal(RAIL_RPC_ID, "escoffier.rail")
  assert.equal(RAIL_RPC_METHOD, "snapshot")
  assert.equal(RAIL_PAGE_SIZE, 60)
  assert.equal(RAIL_MAX_STATIONS, 256)
  assert.equal(RAIL_QUIET_MS, SERVER_QUIET_MS)
  assert.equal(TUI_QUIET_MS, SERVER_QUIET_MS)
  assert.deepEqual(RAIL_COLUMNS, ["orders", "cooking", "served"])

  assert.deepEqual(buildSnapshotInput("", 0), { query: "", offset: 0 })
  assert.deepEqual(buildSnapshotInput("*", 60), { query: "*", offset: 60 })
  assert.deepEqual(buildSnapshotInput("orchard", -10), { query: "orchard", offset: 0 })
  assert.deepEqual(buildSnapshotInput("orchard", 60.9), { query: "orchard", offset: 60 })
})

test("normalizeSnapshot validates full server snapshots and rejects malformed payloads", () => {
  const valid = normalizeSnapshot({
    asOf: 1_700_000_000_000,
    settings: {
      servedRetentionHours: 48,
      autoRefreshSeconds: 20,
      showAgent: false,
      showElapsedTime: true,
      highlightApprovals: true,
    },
    counts: { orders: 2, cooking: 1, served: 3 },
    total: 6,
    cards: [
      {
        id: "ORDER-101",
        column: "cooking",
        stage: "review-gate",
        stations: ["core", "website"],
        agent: "chef-core",
        createdAt: 1_699_999_000_000,
        updatedAt: 1_699_999_900_000,
        needsApproval: true,
        blocked: false,
        nodes: [
          { id: "n1", station: "core", state: "done" },
          { id: "n2", station: "website", state: "waiting-approval" },
        ],
      },
      {
        id: "ORDER-102",
        column: "orders",
        stage: "queued",
        stations: [],
        agent: null,
        createdAt: null,
        updatedAt: null,
        needsApproval: false,
        blocked: true,
        nodes: [],
      },
    ],
  })

  assert.equal(valid.ok, true)
  assert.equal(valid.snapshot.settings.servedRetentionHours, 48)
  assert.equal(valid.snapshot.settings.autoRefreshSeconds, 20)
  assert.equal(valid.snapshot.settings.showAgent, false)
  assert.equal(valid.snapshot.counts.cooking, 1)
  assert.equal(valid.snapshot.total, 6)
  assert.equal(valid.snapshot.cards.length, 2)
  assert.equal(valid.snapshot.cards[0].stage, "review-gate")
  assert.equal(valid.snapshot.cards[0].nodes.length, 2)
  assert.equal(valid.snapshot.cards[1].agent, null)
  assert.equal(valid.snapshot.cards[1].createdAt, null)

  assert.equal(normalizeSnapshot(null).ok, false)
  assert.equal(normalizeSnapshot({ asOf: "bad", cards: [] }).ok, false)
  assert.equal(normalizeSnapshot({ asOf: 123, cards: "not-array" }).ok, false)

  // Missing settings fall back to defaults cleanly
  const minimal = normalizeSnapshot({ asOf: 1000, cards: [] })
  assert.equal(minimal.ok, true)
  assert.deepEqual(minimal.snapshot.settings, DEFAULT_RAIL_SETTINGS)
})

test("time formatting, staleness, polling clamps, and location keys behave predictably", () => {
  const base = 1_700_000_000_000
  assert.equal(formatElapsed(null, base), "")
  assert.equal(formatElapsed(base - 12_000, base), "12s")
  assert.equal(formatElapsed(base - 180_000, base), "3m")
  assert.equal(formatElapsed(base - 4_500_000, base), "1h 15m")
  assert.equal(formatElapsed(base - 172_800_000, base), "2d")

  assert.equal(formatFreshness(base - 2_000, base), "Updated just now")
  assert.equal(formatFreshness(base - 25_000, base), "Updated 25s ago")
  assert.equal(formatFreshness(base - 120_000, base), "Updated 2m ago")

  assert.equal(formatOrderUpdated(null, base), "")
  assert.equal(formatOrderUpdated(base - 2_000, base), "Order updated just now")
  assert.equal(formatOrderUpdated(base - 25_000, base), "Order updated 25s ago")
  assert.equal(formatOrderUpdated(base - 120_000, base), "Order updated 2m ago")
  assert.equal(formatOrderUpdated(base - 4_500_000, base), "Order updated 1h 15m ago")

  assert.equal(isSnapshotStale(base - 20_000, 15, base), false)
  assert.equal(isSnapshotStale(base - 35_000, 15, base), true)
  assert.equal(isSnapshotStale(base - 60_000, 0, base), false)
  assert.equal(isSnapshotStale(base - 305_000, 0, base), true)

  assert.equal(clampPollIntervalSeconds(0), null)
  assert.equal(clampPollIntervalSeconds(-5), null)
  assert.equal(clampPollIntervalSeconds(2), 5)
  assert.equal(clampPollIntervalSeconds(15), 15)

  assert.notEqual(
    locationKey("local", "/work/repo"),
    locationKey("local", "/home/repo"),
  )
  assert.notEqual(
    locationKey("remote-a", "/repo"),
    locationKey("remote-b", "/repo"),
  )
  assert.equal(workspaceLabel("/srv/dev/escoffier/"), "escoffier")
})

test("normalizeSnapshot, summarizeStations, and filterStations distinguish unknown, empty, idle, and active stations", () => {
  assert.deepEqual(RAIL_STATION_STATUSES, ["idle", "queued", "cooking", "held", "blocked"])
  assert.deepEqual(RAIL_ASSIGNMENT_STATUSES, [
    "running",
    "leased",
    "reserved",
    "held",
    "uncertain",
    "failed",
  ])

  // Missing stations field -> stations is null (unknown inventory, never fabricated as [])
  const unknown = normalizeSnapshot({ asOf: 1000, cards: [] })
  assert.equal(unknown.ok, true)
  assert.equal(unknown.snapshot.stations, null)
  assert.deepEqual(summarizeStations(null), {
    total: 0,
    cooking: 0,
    active: 0,
    idle: 0,
    queued: 0,
    held: 0,
    blocked: 0,
    needsApproval: 0,
  })

  // Non-array stations field -> rejected
  assert.equal(normalizeSnapshot({ asOf: 1000, cards: [], stations: "bad" }).ok, false)

  // Empty array -> distinct from unknown
  const empty = normalizeSnapshot({ asOf: 1000, cards: [], stations: [] })
  assert.equal(empty.ok, true)
  assert.deepEqual(empty.snapshot.stations, [])

  // Full station inventory normalization
  const full = normalizeSnapshot({
    asOf: 2000,
    cards: [],
    stations: [
      {
        id: "core",
        status: "cooking",
        agent: "chef-core",
        capacity: 3,
        activeCount: 1,
        queuedCount: 2,
        needsApproval: false,
        blocked: false,
        active: [
          {
            orderId: "ORD-1",
            nodeId: "n1",
            status: "running",
            agent: "chef-core",
            updatedAt: 1500,
            needsApproval: false,
            blocked: false,
          },
        ],
      },
      {
        id: "garden",
        status: "idle",
        agent: null,
        capacity: null,
        activeCount: 0,
        queuedCount: 0,
        needsApproval: false,
        blocked: false,
        active: [],
      },
      {
        id: "ops",
        status: "blocked",
        agent: null,
        capacity: 1,
        activeCount: 1,
        queuedCount: 0,
        needsApproval: true,
        blocked: true,
        active: [
          {
            orderId: "ORD-2",
            nodeId: "n1",
            status: "failed",
            agent: null,
            updatedAt: null,
            needsApproval: true,
            blocked: true,
          },
        ],
      },
      { id: "", status: "idle" }, // dropped
      { id: "bad-status", status: "exploded" }, // dropped
    ],
  })

  assert.equal(full.ok, true)
  assert.equal(full.snapshot.stations.length, 3)
  assert.equal(full.snapshot.stations[1].capacity, null)
  assert.equal(full.snapshot.stations[2].active[0].updatedAt, null)

  assert.deepEqual(summarizeStations(full.snapshot.stations), {
    total: 3,
    cooking: 1,
    active: 2,
    idle: 1,
    queued: 0,
    held: 0,
    blocked: 1,
    needsApproval: 1,
  })

  assert.deepEqual(
    filterStations(full.snapshot.stations, "all").map((s) => s.id),
    ["core", "garden", "ops"],
  )
  assert.deepEqual(
    filterStations(full.snapshot.stations, "active").map((s) => s.id),
    ["core", "ops"],
  )
  assert.deepEqual(
    filterStations(full.snapshot.stations, "idle").map((s) => s.id),
    ["garden"],
  )
})
