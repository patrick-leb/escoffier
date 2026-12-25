import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { OpenCode } from "@opencode/client"
import { openPass } from "../../src/pass/index.js"
import { start } from "../../src/host/index.js"
import { loadAndIntersectPolicy, validateRailOptions } from "../../src/host/policy.js"
import { collectRailAutomations, collectRailPrograms, sanitizeSnapshotOutput } from "../../src/host/rail.js"
import {
  DEFAULT_RAIL_SETTINGS,
  RAIL_PAGE_SIZE,
  RAIL_RPC_ID,
  RAIL_SETTINGS_BOUNDS,
  RailRpc,
} from "../../src/rail/rpc.js"
import {
  createDemoManifest,
  createFakeCtx,
  makeTempSandbox,
  writePrivatePolicy,
  writeStationManifest,
} from "./helpers.mjs"

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

function buildHomePolicy(rootDir, stations) {
  return {
    version: 1,
    profile: "home",
    headRoot: rootDir,
    mode: "observe",
    memory: false,
    locations: [{ root: rootDir, stations }],
    jobs: [],
    catalog: [],
    jiraReadTools: [],
    slack: { enabled: false, team: null, channels: [] },
  }
}

function makeSampleCard(id, overrides = {}) {
  return {
    id,
    column: "cooking",
    stage: "in-progress",
    stations: ["demo"],
    agent: "chef-de-partie",
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_005_000,
    needsApproval: false,
    blocked: false,
    nodes: [{ id: "n1", station: "demo", state: "reserved" }],
    ...overrides,
  }
}

function makeSampleSnapshot(asOf, settings, cards = [makeSampleCard("ord-1")], overrides = {}) {
  return {
    asOf,
    settings,
    counts: {
      orders: cards.filter((c) => c.column === "orders").length,
      cooking: cards.filter((c) => c.column === "cooking").length,
      served: cards.filter((c) => c.column === "served").length,
    },
    total: cards.length,
    cards,
    stations: overrides.stations ?? [
      {
        id: "demo",
        status: "idle",
        agent: null,
        capacity: 2,
        activeCount: 0,
        queuedCount: 0,
        needsApproval: false,
        blocked: false,
        active: [],
      },
    ],
    ...overrides,
  }
}

test("RailRpc definition is ESM, UI-safe, and matches exact schema contract", () => {
  const rpcSource = fs.readFileSync(path.join(PKG_ROOT, "src/rail/rpc.js"), "utf8")
  assert.equal(rpcSource.includes("node:"), false, "src/rail/rpc.js must not import Node builtins")
  assert.equal(rpcSource.includes("from \"../host"), false, "src/rail/rpc.js must not import host code")
  assert.equal(RailRpc.id, "escoffier.rail")
  assert.equal(RAIL_RPC_ID, "escoffier.rail")
  assert.equal(RAIL_PAGE_SIZE, 60)
  assert.deepEqual(Object.keys(RailRpc.events), ["changed"])
  assert.equal(RailRpc.events.changed.schema.additionalProperties, false)
  assert.deepEqual(RailRpc.events.changed.schema.required, ["profile", "rev"])
  assert.equal(RailRpc.methods.snapshot.input.additionalProperties, false)
  assert.deepEqual(RailRpc.methods.snapshot.input.required, ["query", "offset"])
  assert.equal(RailRpc.methods.snapshot.output.properties.cards.maxItems, 60)
  assert.deepEqual(RailRpc.methods.snapshot.output.required, [
    "asOf",
    "settings",
    "counts",
    "total",
    "cards",
    "stations",
  ])
  assert.equal(RailRpc.methods.snapshot.output.properties.stations.items.additionalProperties, false)
  assert.equal(
    RailRpc.methods.snapshot.output.properties.stations.items.properties.active.items.additionalProperties,
    false,
  )
  assert.deepEqual(DEFAULT_RAIL_SETTINGS, {
    servedRetentionHours: 24,
    autoRefreshSeconds: 10,
    showAgent: true,
    showElapsedTime: true,
    highlightApprovals: true,
  })
  assert.deepEqual(RAIL_SETTINGS_BOUNDS, {
    servedRetentionHours: { min: 1, max: 8760 },
    autoRefreshSeconds: { min: 5, max: 300 },
  })
})

test("options.rail validation enforces defaults, integer bounds (1..8760h, 5..300s), and closed schema", () => {
  // Defaults when omitted
  const defaults = validateRailOptions(undefined)
  assert.equal(defaults.ok, true)
  assert.deepEqual(defaults.settings, DEFAULT_RAIL_SETTINGS)

  // Boundary values
  const minBounds = validateRailOptions({
    servedRetentionHours: 1,
    autoRefreshSeconds: 5,
    showAgent: false,
    showElapsedTime: false,
    highlightApprovals: false,
  })
  assert.equal(minBounds.ok, true)
  assert.deepEqual(minBounds.settings, {
    servedRetentionHours: 1,
    autoRefreshSeconds: 5,
    showAgent: false,
    showElapsedTime: false,
    highlightApprovals: false,
  })

  const maxBounds = validateRailOptions({
    servedRetentionHours: 8760,
    autoRefreshSeconds: 300,
  })
  assert.equal(maxBounds.ok, true)
  assert.equal(maxBounds.settings.servedRetentionHours, 8760)
  assert.equal(maxBounds.settings.autoRefreshSeconds, 300)
  assert.equal(maxBounds.settings.showAgent, true)

  // Reject out-of-bounds, floats, strings, unknown keys, non-objects
  const invalidCases = [
    null,
    [],
    "24",
    { unknownFlag: true },
    { servedRetentionHours: 0 },
    { servedRetentionHours: -1 },
    { servedRetentionHours: 8761 },
    { servedRetentionHours: 24.5 },
    { servedRetentionHours: "24" },
    { autoRefreshSeconds: 4 },
    { autoRefreshSeconds: 301 },
    { autoRefreshSeconds: 10.5 },
    { autoRefreshSeconds: "10" },
    { showAgent: "true" },
    { showElapsedTime: 1 },
    { highlightApprovals: null },
  ]
  for (const bad of invalidCases) {
    const res = validateRailOptions(bad)
    assert.equal(res.ok, false, `Expected invalid options.rail to fail closed: ${JSON.stringify(bad)}`)
  }
})

test("read-only rail RPC: zero tool grants, read-only pass facade, validated settings, and cleanup", async () => {
  const sb = makeTempSandbox()
  let pass
  let cleanup
  try {
    const repo = path.join(sb.base, "demo")
    fs.mkdirSync(repo, { recursive: true })
    const realRepo = fs.realpathSync(repo)
    writeStationManifest(realRepo, ".opencode/stations/demo.json", createDemoManifest("demo", realRepo))
    writePrivatePolicy(
      sb.kitchenHome,
      "home",
      buildHomePolicy(realRepo, [
        { id: "demo", manifest: ".opencode/stations/demo.json", forgeRepo: "example/demo", jiraSite: null, legacy: {} },
      ]),
    )

    const options = {
      profile: "home",
      stations: [".opencode/stations/demo.json"],
      rail: { servedRetentionHours: 48, autoRefreshSeconds: 15, showAgent: false },
    }
    const policy = loadAndIntersectPolicy({
      options,
      locationDirectory: realRepo,
      kitchenHome: sb.kitchenHome,
    })
    assert.equal(policy.ok, true)
    assert.deepEqual(policy.rail, {
      servedRetentionHours: 48,
      autoRefreshSeconds: 15,
      showAgent: false,
      showElapsedTime: true,
      highlightApprovals: true,
    })

    pass = await openPass({ file: policy.dbPath, profile: "home" })
    const calls = []
    const ctx = createFakeCtx({ directory: realRepo, options, enableRpc: true, serverID: "srv-1" })
    const fixedNow = 1_700_000_123_456

    cleanup = await start(ctx, {
      pass,
      kitchenHome: sb.kitchenHome,
      now: () => fixedNow,
      disableEventLoop: true,
      projectRail: async (arg) => {
        calls.push(arg)
        // Verify read-only pass facade: only read() exists, no apply/close
        assert.equal(typeof arg.pass.read, "function")
        assert.equal("apply" in arg.pass, false)
        assert.equal("close" in arg.pass, false)
        assert.equal(Object.isFrozen(arg.pass), true)
        assert.equal(Object.isFrozen(arg.settings), true)
        const snap = await arg.pass.read()
        assert.equal(Array.isArray(snap.orders), true)
        return makeSampleSnapshot(arg.now, arg.settings, [
          makeSampleCard(`ord-${arg.query || "live"}-${arg.offset}`),
        ])
      },
    })

    // Zero new tool grants: only existing pass_* tools exist, no rail tools
    for (const toolName of ctx.__test.tools.keys()) {
      assert.equal(toolName.includes("rail"), false, `Unexpected rail tool registered: ${toolName}`)
    }
    const headAgent = ctx.__test.agents.get("head-chef")
    assert.equal(
      headAgent.permissions.some((p) => p.action.includes("rail")),
      false,
      "Head Chef must not receive rail tool grants",
    )

    // Registered under escoffier.rail
    assert.equal(ctx.__test.rpcRegistrations.has("escoffier.rail"), true)

    // Live (''), history ('*'), and text search queries
    const rpc = ctx.rpc(RailRpc)
    const live = await rpc.snapshot({ query: "", offset: 0 })
    assert.equal(live.asOf, fixedNow)
    assert.deepEqual(live.settings, {
      servedRetentionHours: 48,
      autoRefreshSeconds: 15,
      showAgent: false,
      showElapsedTime: true,
      highlightApprovals: true,
    })
    assert.equal(live.cards[0].id, "ord-live-0")

    const history = await rpc.snapshot({ query: "*", offset: 60 })
    assert.equal(history.cards[0].id, "ord-*-60")

    const search = await rpc.snapshot({ query: "billing", offset: 0 })
    assert.equal(search.cards[0].id, "ord-billing-0")
    assert.equal(calls.length, 3)

    // Cleanup disposes registration cleanly
    await cleanup()
    assert.equal(ctx.__test.rpcRegistrations.has("escoffier.rail"), false)
    await assert.rejects(() => rpc.snapshot({ query: "", offset: 0 }), (err) => err?.type === "rpc.unavailable")
  } finally {
    await cleanup?.()
    await pass?.close()
    sb.cleanup()
  }
})

test("fail closed on invalid policy, profile mismatch, policy tamper, location/server mismatch, and old hosts", async () => {
  const sb = makeTempSandbox()
  let pass
  let cleanup
  try {
    const repo = path.join(sb.base, "demo")
    const other = path.join(sb.base, "other")
    fs.mkdirSync(repo, { recursive: true })
    fs.mkdirSync(other, { recursive: true })
    const realRepo = fs.realpathSync(repo)
    const realOther = fs.realpathSync(other)
    writeStationManifest(realRepo, ".opencode/stations/demo.json", createDemoManifest("demo", realRepo))

    // 1. Missing policy -> RPC must NOT register
    const missingPolicyCtx = createFakeCtx({
      directory: realRepo,
      options: { profile: "home", stations: [".opencode/stations/demo.json"] },
      enableRpc: true,
    })
    const c1 = await start(missingPolicyCtx, { kitchenHome: sb.kitchenHome, disableEventLoop: true })
    assert.equal(missingPolicyCtx.__test.rpcRegistrations.size, 0)
    await c1()

    // Write valid policy
    writePrivatePolicy(
      sb.kitchenHome,
      "home",
      buildHomePolicy(realRepo, [
        { id: "demo", manifest: ".opencode/stations/demo.json", forgeRepo: "example/demo", jiraSite: null, legacy: {} },
      ]),
    )
    const policy = loadAndIntersectPolicy({
      options: { profile: "home", stations: [".opencode/stations/demo.json"] },
      locationDirectory: realRepo,
      kitchenHome: sb.kitchenHome,
    })
    assert.equal(policy.ok, true)
    pass = await openPass({ file: policy.dbPath, profile: "home" })

    // 2. Old host without ctx.rpc -> starts and cleans up without error
    const oldHostCtx = createFakeCtx({
      directory: realRepo,
      options: { profile: "home", stations: [".opencode/stations/demo.json"] },
      enableRpc: false,
    })
    assert.equal(oldHostCtx.rpc, undefined)
    const cOld = await start(oldHostCtx, { pass, kitchenHome: sb.kitchenHome, disableEventLoop: true })
    await cOld()

    // 3. Profile mismatch -> RPC must NOT register
    const mismatchCtx = createFakeCtx({
      directory: realRepo,
      options: { profile: "home", stations: [".opencode/stations/demo.json"] },
      enableRpc: true,
    })
    const cMismatch = await start(mismatchCtx, {
      pass,
      kitchenHome: sb.kitchenHome,
      installedProfile: "work",
      disableEventLoop: true,
    })
    assert.equal(mismatchCtx.__test.rpcRegistrations.size, 0)
    await cMismatch()

    // 4. Valid start, then runtime server mismatch / location mismatch / policy tamper -> fail closed
    const ctx = createFakeCtx({
      directory: realRepo,
      options: { profile: "home", stations: [".opencode/stations/demo.json"] },
      enableRpc: true,
      serverID: "srv-a",
    })
    cleanup = await start(ctx, {
      pass,
      kitchenHome: sb.kitchenHome,
      now: () => 1_700_000_000_000,
      disableEventLoop: true,
      projectRail: async ({ now, settings }) => makeSampleSnapshot(now, settings),
    })

    const rpc = ctx.rpc(RailRpc)
    const okSnap = await rpc.snapshot({ query: "", offset: 0 })
    assert.equal(okSnap.total, 1)

    // Mutate serverID -> server_mismatch
    ctx.app.serverID = "srv-b"
    await assert.rejects(
      () => rpc.snapshot({ query: "", offset: 0 }),
      (err) => err?.type === "policy_denied" && err?.data?.reason === "server_mismatch",
    )
    ctx.app.serverID = "srv-a"

    // Mutate location.directory -> location_mismatch
    ctx.location.directory = realOther
    await assert.rejects(
      () => rpc.snapshot({ query: "", offset: 0 }),
      (err) => err?.type === "policy_denied" && err?.data?.reason === "location_mismatch",
    )
    ctx.location.directory = realRepo

    // Tamper policy file permissions (0644) -> policy_mismatch (redacted, no path leaked)
    fs.chmodSync(policy.policyPath, 0o644)
    await assert.rejects(
      () => rpc.snapshot({ query: "", offset: 0 }),
      (err) =>
        err?.type === "policy_denied" &&
        err?.data?.reason === "policy_mismatch" &&
        !JSON.stringify(err).includes(policy.policyPath),
    )
  } finally {
    await cleanup?.()
    await pass?.close()
    sb.cleanup()
  }
})

test("malformed inputs, oversized pages (>60), secret fields, and raw exceptions fail closed without leaks", async () => {
  const sb = makeTempSandbox()
  let pass
  let cleanup
  try {
    const repo = path.join(sb.base, "demo")
    fs.mkdirSync(repo, { recursive: true })
    const realRepo = fs.realpathSync(repo)
    writeStationManifest(realRepo, ".opencode/stations/demo.json", createDemoManifest("demo", realRepo))
    writePrivatePolicy(
      sb.kitchenHome,
      "home",
      buildHomePolicy(realRepo, [
        { id: "demo", manifest: ".opencode/stations/demo.json", forgeRepo: "example/demo", jiraSite: null, legacy: {} },
      ]),
    )
    const options = { profile: "home", stations: [".opencode/stations/demo.json"] }
    const policy = loadAndIntersectPolicy({
      options,
      locationDirectory: realRepo,
      kitchenHome: sb.kitchenHome,
    })
    pass = await openPass({ file: policy.dbPath, profile: "home" })

    let mode = "ok"
    const ctx = createFakeCtx({ directory: realRepo, options, enableRpc: true })
    cleanup = await start(ctx, {
      pass,
      kitchenHome: sb.kitchenHome,
      now: () => 1_700_000_000_000,
      disableEventLoop: true,
      projectRail: async ({ now, settings }) => {
        if (mode === "throw") {
          throw new Error("SECRET_TOKEN=ghp_supersecret /private/path/pass.sqlite")
        }
        if (mode === "too-many-cards") {
          const cards = Array.from({ length: 61 }, (_, i) => makeSampleCard(`ord-${i}`))
          return makeSampleSnapshot(now, settings, cards)
        }
        if (mode === "extra-secret-field") {
          return makeSampleSnapshot(now, settings, [
            { ...makeSampleCard("ord-1"), secretToken: "sk-live-secret" },
          ])
        }
        if (mode === "extra-station-secret") {
          return makeSampleSnapshot(now, settings, [makeSampleCard("ord-1")], {
            stations: [
              {
                id: "demo",
                status: "idle",
                agent: null,
                capacity: 2,
                activeCount: 0,
                queuedCount: 0,
                needsApproval: false,
                blocked: false,
                active: [],
                repoRoot: "/srv/private/secret-station-path",
              },
            ],
          })
        }
        if (mode === "empty-station-agent") {
          return makeSampleSnapshot(now, settings, [makeSampleCard("ord-1")], {
            stations: [
              {
                id: "demo",
                status: "idle",
                agent: "",
                capacity: 2,
                activeCount: 0,
                queuedCount: 0,
                needsApproval: false,
                blocked: false,
                active: [],
              },
            ],
          })
        }
        return makeSampleSnapshot(now, settings)
      },
    })

    const rpc = ctx.rpc(RailRpc)

    // Malformed inputs
    const badInputs = [
      null,
      {},
      { query: "" },
      { offset: 0 },
      { query: "", offset: 0, extra: true },
      { query: 123, offset: 0 },
      { query: "a".repeat(257), offset: 0 },
      { query: "bad\0query", offset: 0 },
      { query: "", offset: -1 },
      { query: "", offset: 1.5 },
      { query: "", offset: "0" },
      { query: "", offset: Number.NaN },
    ]
    for (const bad of badInputs) {
      await assert.rejects(
        () => rpc.snapshot(bad),
        (err) => err?.type === "invalid_input",
        `Expected invalid_input for ${JSON.stringify(bad)}`,
      )
    }

    // Raw exception must NOT leak token or file path
    mode = "throw"
    await assert.rejects(
      () => rpc.snapshot({ query: "", offset: 0 }),
      (err) =>
        err?.type === "unavailable" &&
        err?.data?.reason === "projection_failed" &&
        !JSON.stringify(err).includes("ghp_supersecret") &&
        !JSON.stringify(err).includes("pass.sqlite"),
    )

    // > 60 cards must fail closed
    mode = "too-many-cards"
    await assert.rejects(
      () => rpc.snapshot({ query: "", offset: 0 }),
      (err) => err?.type === "unavailable" && err?.data?.reason === "invalid_projection_output",
    )

    // Extra secret field on card must fail closed
    mode = "extra-secret-field"
    await assert.rejects(
      () => rpc.snapshot({ query: "", offset: 0 }),
      (err) =>
        err?.type === "unavailable" &&
        err?.data?.reason === "invalid_projection_output" &&
        !JSON.stringify(err).includes("sk-live-secret"),
    )

    // Extra path field on station must fail closed without leaking path
    mode = "extra-station-secret"
    await assert.rejects(
      () => rpc.snapshot({ query: "", offset: 0 }),
      (err) =>
        err?.type === "unavailable" &&
        err?.data?.reason === "invalid_projection_output" &&
        !JSON.stringify(err).includes("secret-station-path"),
    )

    // Empty agent string on station must fail closed
    mode = "empty-station-agent"
    await assert.rejects(
      () => rpc.snapshot({ query: "", offset: 0 }),
      (err) => err?.type === "unavailable" && err?.data?.reason === "invalid_projection_output",
    )
  } finally {
    await cleanup?.()
    await pass?.close()
    sb.cleanup()
  }
})

test("rail RPC returns ALL registered stations (incl. idle & capacity) and isolates Home vs Work profiles", async () => {
  const sb = makeTempSandbox()
  let homePass
  let workPass
  let homeCleanup
  let workCleanup
  try {
    const homeRepo = path.join(sb.base, "home-hq")
    const workRepo = path.join(sb.base, "work-hq")
    fs.mkdirSync(homeRepo, { recursive: true })
    fs.mkdirSync(workRepo, { recursive: true })
    const realHome = fs.realpathSync(homeRepo)
    const realWork = fs.realpathSync(workRepo)

    // Home has 2 registered stations: home-core (cap 3) and home-idle (cap 1)
    writeStationManifest(realHome, ".opencode/stations/home-core.json", {
      ...createDemoManifest("home-core", realHome),
      profile: "home",
      maxConcurrentWorktrees: 3,
    })
    writeStationManifest(realHome, ".opencode/stations/home-idle.json", {
      ...createDemoManifest("home-idle", realHome),
      profile: "home",
      maxConcurrentWorktrees: 1,
    })
    writePrivatePolicy(
      sb.kitchenHome,
      "home",
      buildHomePolicy(realHome, [
        { id: "home-core", manifest: ".opencode/stations/home-core.json", forgeRepo: "home/core", jiraSite: null, legacy: {} },
        { id: "home-idle", manifest: ".opencode/stations/home-idle.json", forgeRepo: "home/idle", jiraSite: null, legacy: {} },
      ]),
    )

    // Work has 1 registered station: work-corp (cap 4)
    writeStationManifest(realWork, ".opencode/stations/work-corp.json", {
      ...createDemoManifest("work-corp", realWork),
      profile: "work",
      intake: { provider: "jira-mcp", query: "project = CORP" },
      forge: { type: "gitlab", repo: "corp/secret-app" },
      maxConcurrentWorktrees: 4,
    })
    writePrivatePolicy(sb.kitchenHome, "work", {
      version: 1,
      profile: "work",
      headRoot: realWork,
      mode: "observe",
      memory: false,
      locations: [
        {
          root: realWork,
          stations: [
            { id: "work-corp", manifest: ".opencode/stations/work-corp.json", forgeRepo: "corp/secret-app", jiraSite: "jira.example.invalid", legacy: {} },
          ],
        },
      ],
      jobs: [],
      catalog: [],
      jiraReadTools: [],
      slack: { enabled: false, team: null, channels: [] },
    })

    const homeOptions = {
      profile: "home",
      stations: [".opencode/stations/home-core.json", ".opencode/stations/home-idle.json"],
    }
    const workOptions = {
      profile: "work",
      stations: [".opencode/stations/work-corp.json"],
    }

    const homePol = loadAndIntersectPolicy({ options: homeOptions, locationDirectory: realHome, kitchenHome: sb.kitchenHome })
    const workPol = loadAndIntersectPolicy({ options: workOptions, locationDirectory: realWork, kitchenHome: sb.kitchenHome })
    assert.equal(homePol.ok, true)
    assert.equal(workPol.ok, true)

    homePass = await openPass({ file: homePol.dbPath, profile: "home" })
    workPass = await openPass({ file: workPol.dbPath, profile: "work" })

    // Seed an active order in Work and a ready binding + order in Home
    await homePass.apply({
      type: "put",
      id: "bind-home-core",
      now: 1_700_000_000_000,
      space: "binding",
      key: "home-core",
      version: 0,
      data: { key: "home-core", status: "ready", agent: "chef-de-partie", root: realHome, sessionID: "ses-home-1" },
    })
    await homePass.apply({
      type: "submit",
      id: "sub-home-1",
      now: 1_700_000_000_001,
      order: {
        id: "ORD-HOME-1",
        nodes: [{ id: "n1", station: "home-core", source: "direct:home-1", after: [], brief: "Home brief secret" }],
      },
    })
    await homePass.apply({
      type: "reserve",
      id: "res-home-1",
      now: 1_700_000_000_002,
      orderId: "ORD-HOME-1",
      nodeId: "n1",
      limit: 3,
      occupied: [],
    })

    await workPass.apply({
      type: "submit",
      id: "sub-work-1",
      now: 1_700_000_000_001,
      order: {
        id: "ORD-WORK-SECRET",
        nodes: [{ id: "n1", station: "work-corp", source: "direct:work-1", after: [], brief: "Work confidential" }],
      },
    })

    const homeCtx = createFakeCtx({ directory: realHome, options: homeOptions, enableRpc: true, serverID: "srv-home" })
    const workCtx = createFakeCtx({ directory: realWork, options: workOptions, enableRpc: true, serverID: "srv-work" })

    homeCleanup = await start(homeCtx, {
      pass: homePass,
      kitchenHome: sb.kitchenHome,
      now: () => 1_700_000_010_000,
      disableEventLoop: true,
      disableTimer: true,
    })
    workCleanup = await start(workCtx, {
      pass: workPass,
      kitchenHome: sb.kitchenHome,
      now: () => 1_700_000_010_000,
      disableEventLoop: true,
      disableTimer: true,
    })

    const homeSnap = await homeCtx.rpc(RailRpc).snapshot({ query: "", offset: 0 })
    const workSnap = await workCtx.rpc(RailRpc).snapshot({ query: "", offset: 0 })

    // Home sees both registered Home stations (queued + idle) with manifest capacities, ZERO Work data
    assert.deepEqual(
      homeSnap.stations.map((s) => ({ id: s.id, status: s.status, capacity: s.capacity, agent: s.agent })),
      [
        { id: "home-core", status: "queued", capacity: 3, agent: "chef-de-partie" },
        { id: "home-idle", status: "idle", capacity: 1, agent: null },
      ],
    )
    assert.equal(homeSnap.stations[0].active.length, 1)
    assert.equal(homeSnap.stations[0].active[0].orderId, "ORD-HOME-1")
    const homeJson = JSON.stringify(homeSnap)
    assert.equal(homeJson.includes("work-corp"), false)
    assert.equal(homeJson.includes("ORD-WORK-SECRET"), false)
    assert.equal(homeJson.includes(realHome), false)
    assert.equal(homeJson.includes("ses-home-1"), false)

    // Work sees only Work station (queued, cap 4), ZERO Home data
    assert.deepEqual(
      workSnap.stations.map((s) => ({ id: s.id, status: s.status, capacity: s.capacity, queuedCount: s.queuedCount })),
      [{ id: "work-corp", status: "queued", capacity: 4, queuedCount: 1 }],
    )
    const workJson = JSON.stringify(workSnap)
    assert.equal(workJson.includes("home-core"), false)
    assert.equal(workJson.includes("home-idle"), false)
    assert.equal(workJson.includes("ORD-HOME-1"), false)
    assert.equal(workJson.includes(realWork), false)
  } finally {
    await homeCleanup?.()
    await workCleanup?.()
    await homePass?.close()
    await workPass?.close()
    sb.cleanup()
  }
})

test("multi-location HQ setup: stations, manifest capacities, truthful bindings, showAgent=false suppression, and retired station exclusion", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "escoffier-hq-stations-"))
  const realBase = fs.realpathSync(base)
  const hqRoot = path.join(realBase, "kitchen")
  const extRepo = path.join(realBase, "store-repo")
  const kitchenHome = path.join(realBase, "home-state")
  let cleanup
  let pass
  try {
    fs.mkdirSync(path.join(hqRoot, ".opencode/stations"), { recursive: true })
    fs.mkdirSync(path.join(extRepo, ".opencode/stations"), { recursive: true })
    fs.mkdirSync(kitchenHome, { recursive: true, mode: 0o700 })

    // Real station manifests with distinct maxConcurrentWorktrees
    writeStationManifest(hqRoot, ".opencode/stations/hq-ops.json", {
      ...createDemoManifest("hq-ops", hqRoot),
      maxConcurrentWorktrees: 2,
      forge: { type: "github", repo: "example/hq-ops" },
    })
    writeStationManifest(extRepo, ".opencode/stations/store-api.json", {
      ...createDemoManifest("store-api", extRepo),
      maxConcurrentWorktrees: 3,
      forge: { type: "github", repo: "example/store-api" },
    })

    // Private multi-location policy covering HQ and external repository
    writePrivatePolicy(kitchenHome, "home", {
      version: 1,
      profile: "home",
      headRoot: hqRoot,
      mode: "observe",
      memory: false,
      locations: [
        {
          root: hqRoot,
          stations: [
            {
              id: "hq-ops",
              manifest: ".opencode/stations/hq-ops.json",
              forgeRepo: "example/hq-ops",
              jiraSite: null,
              legacy: {},
            },
          ],
        },
        {
          root: extRepo,
          stations: [
            {
              id: "store-api",
              manifest: ".opencode/stations/store-api.json",
              forgeRepo: "example/store-api",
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

    const compiledOptions = {
      profile: "home",
      stations: [".opencode/stations/hq-ops.json"],
      mode: "observe",
      rail: {
        servedRetentionHours: 24,
        autoRefreshSeconds: 10,
        showAgent: true,
        showElapsedTime: true,
        highlightApprovals: true,
      },
    }

    const dbPath = path.join(kitchenHome, "escoffier", "home", "pass.sqlite")
    pass = await openPass({ file: dbPath, profile: "home" })

    const ctx = createFakeCtx({
      directory: hqRoot,
      options: compiledOptions,
      enableRpc: true,
      serverID: "srv-hq",
    })
    cleanup = await start(ctx, {
      pass,
      kitchenHome,
      now: () => 1_700_000_050_000,
      disableEventLoop: true,
    })

    // 1. Fresh HQ with zero orders & zero bindings: ALL stations appear idle, agent=null (zero invented roles)
    const emptySnap = await ctx.rpc(RailRpc).snapshot({ query: "", offset: 0 })
    assert.deepEqual(
      emptySnap.stations.map((s) => ({
        id: s.id,
        status: s.status,
        agent: s.agent,
        capacity: s.capacity,
        activeCount: s.activeCount,
        queuedCount: s.queuedCount,
      })),
      [
        { id: "hq-ops", status: "idle", agent: null, capacity: 2, activeCount: 0, queuedCount: 0 },
        { id: "store-api", status: "idle", agent: null, capacity: 3, activeCount: 0, queuedCount: 0 },
      ],
    )

    // 2. Seed ready binding (approved public role) on store-api + active reservation + retired station order
    await pass.apply({
      type: "put",
      id: "put:bind:store-api",
      now: 1_700_000_001_000,
      space: "binding",
      key: "store-api",
      version: 0,
      data: {
        key: "store-api",
        status: "ready",
        agent: "chef-de-partie",
        root: extRepo,
        sessionID: "ses-secret-store",
      },
    })
    await pass.apply({
      type: "submit",
      id: "sub:ord-store",
      now: 1_700_000_002_000,
      order: {
        id: "ORD-STORE-1",
        nodes: [{ id: "n1", station: "store-api", source: "direct:store:n1", after: [], brief: "PRIVATE_STORE_BRIEF" }],
      },
    })
    const resApply = await pass.apply({
      type: "reserve",
      id: "res:ord-store",
      now: 1_700_000_003_000,
      orderId: "ORD-STORE-1",
      nodeId: "n1",
      limit: 3,
      occupied: [],
    })
    assert.equal(resApply.ok, true, `reserve failed: ${JSON.stringify(resApply)}`)
    // Retired/unregistered station order must NOT appear in live stations inventory
    await pass.apply({
      type: "submit",
      id: "sub:ord-old",
      now: 1_700_000_004_000,
      order: {
        id: "ORD-RETIRED-1",
        nodes: [{ id: "n1", station: "retired-station", source: "direct:old:n1", after: [], brief: "OLD_BRIEF" }],
      },
    })

    const liveSnap = await ctx.rpc(RailRpc).snapshot({ query: "", offset: 0 })
    assert.deepEqual(
      liveSnap.stations.map((s) => ({
        id: s.id,
        status: s.status,
        agent: s.agent,
        capacity: s.capacity,
        activeCount: s.activeCount,
      })),
      [
        { id: "store-api", status: "queued", agent: "chef-de-partie", capacity: 3, activeCount: 1 },
        { id: "hq-ops", status: "idle", agent: null, capacity: 2, activeCount: 0 },
      ],
    )
    assert.equal(liveSnap.stations.some((s) => s.id === "retired-station"), false)
    const liveJson = JSON.stringify(liveSnap)
    for (const secret of [hqRoot, extRepo, "ses-secret-store", "PRIVATE_STORE_BRIEF", "OLD_BRIEF"]) {
      assert.equal(liveJson.includes(secret), false, `HQ snapshot leaked: ${secret}`)
    }

    // 3. Re-start with showAgent=false: suppresses binding identity in actual output (even idle & active)
    await cleanup()
    cleanup = null
    const hiddenOptions = {
      ...compiledOptions,
      rail: { ...compiledOptions.rail, showAgent: false },
    }
    const hiddenCtx = createFakeCtx({
      directory: hqRoot,
      options: hiddenOptions,
      enableRpc: true,
      serverID: "srv-hq",
    })
    cleanup = await start(hiddenCtx, {
      pass,
      kitchenHome,
      now: () => 1_700_000_050_000,
      disableEventLoop: true,
    })
    const hiddenSnap = await hiddenCtx.rpc(RailRpc).snapshot({ query: "", offset: 0 })
    assert.equal(hiddenSnap.settings.showAgent, false)
    for (const card of hiddenSnap.cards) assert.equal(card.agent, null)
    for (const st of hiddenSnap.stations) {
      assert.equal(st.agent, null)
      for (const a of st.active) assert.equal(a.agent, null)
    }
    assert.equal(JSON.stringify(hiddenSnap).includes("chef-de-partie"), false)

    // 4. sanitizeSnapshotOutput rejects non-public role strings
    const badRole = sanitizeSnapshotOutput({
      ...liveSnap,
      stations: [
        {
          ...liveSnap.stations[0],
          agent: "private-user-role",
        },
      ],
    })
    assert.equal(badRole.ok, false)
    assert.equal(badRole.reason, "invalid_output_station_agent")
  } finally {
    await cleanup?.()
    await pass?.close()
    fs.rmSync(base, { recursive: true, force: true })
  }
})

test("Home HQ Rail refresh shows only effective jobs across station roots without prompting", async (t) => {
  const sb = makeTempSandbox()
  t.after(() => sb.cleanup())
  const hq = fs.realpathSync(sb.base)
  const doc = buildHomePolicy(hq, [])
  for (const id of ["alpha", "beta", "excluded"]) {
    const root = path.join(hq, id)
    const manifest = `.opencode/stations/${id}.json`
    writeStationManifest(root, manifest, createDemoManifest(id, root))
    doc.locations.push({ root, stations: [{ id, manifest, forgeRepo: `example/${id}`, jiraSite: null, legacy: {} }] })
    doc.jobs.push({
      root,
      stations: [id],
      job: { id: `job-${id}`, kind: "deterministic", cron: "0 * * * *", zone: "UTC", paused: id === "beta", catchupMs: 0 },
    })
  }
  writePrivatePolicy(sb.kitchenHome, "home", doc)
  const options = { profile: "home", mode: "observe", jobs: doc.jobs.slice(0, 2).map(({ job }) => job) }
  const policy = loadAndIntersectPolicy({ options, locationDirectory: hq, kitchenHome: sb.kitchenHome })
  assert.equal(policy.ok, true, policy.reason)
  assert.equal(policy.isHeadLocation, true)
  const pass = await openPass({ file: policy.dbPath, profile: "home" })
  const ctx = createFakeCtx({ directory: hq, options, enableRpc: true })
  const cleanup = await start(ctx, { pass, kitchenHome: sb.kitchenHome, disableEventLoop: true })
  try {
    const rpc = ctx.rpc(RailRpc)
    for (const query of ["", "unrelated"]) {
      const { automations } = await rpc.snapshot({ query, offset: 0 })
      assert.deepEqual(automations.map(({ jobId, stations, paused }) => [jobId, stations, paused]), [
        ["job-alpha", ["alpha"], false],
        ["job-beta", ["beta"], true],
      ])
      assert.equal(JSON.stringify(automations).includes(hq), false)
    }
    assert.deepEqual(ctx.__test.prompts, [])
  } finally {
    await cleanup()
    await pass.close()
  }
})

test("Home HQ observe-only project registrations appear on next Rail RPC refresh without restart, with capacity=null, zero leaks, and no dispatch authority change", async () => {
  const sb = makeTempSandbox()
  let pass
  let cleanup
  try {
    const hqDir = path.join(sb.base, "home-hq")
    fs.mkdirSync(hqDir, { recursive: true })
    const realHq = fs.realpathSync(hqDir)

    writeStationManifest(realHq, ".opencode/stations/hq-ops.json", {
      ...createDemoManifest("hq-ops", realHq),
      profile: "home",
      maxConcurrentWorktrees: 2,
    })
    writePrivatePolicy(
      sb.kitchenHome,
      "home",
      buildHomePolicy(realHq, [
        {
          id: "hq-ops",
          manifest: ".opencode/stations/hq-ops.json",
          forgeRepo: "example/hq-ops",
          jiraSite: null,
          legacy: {},
        },
      ]),
    )

    const options = {
      profile: "home",
      stations: [".opencode/stations/hq-ops.json"],
      mode: "observe",
    }
    const policy = loadAndIntersectPolicy({
      options,
      locationDirectory: realHq,
      kitchenHome: sb.kitchenHome,
    })
    assert.equal(policy.ok, true)
    assert.equal(policy.isHeadLocation, true)

    pass = await openPass({ file: policy.dbPath, profile: "home" })

    let savedRegistrations = []
    let throwOnLoad = false
    const loaderCalls = []
    const loadRegistrations = ({ kitchenHome, policy: recheck }) => {
      loaderCalls.push({
        kitchenHome,
        profile: recheck.profile,
        isHeadLocation: recheck.isHeadLocation,
        canonicalDir: recheck.canonicalDir,
      })
      if (throwOnLoad) {
        throw new Error("EACCES /synthetic/secret/registrations.json")
      }
      return savedRegistrations
    }

    const ctx = createFakeCtx({ directory: realHq, options, enableRpc: true, serverID: "srv-home-hq" })
    cleanup = await start(ctx, {
      pass,
      kitchenHome: sb.kitchenHome,
      now: () => 1_700_000_060_000,
      disableEventLoop: true,
      loadRegistrations,
    })

    const rpc = ctx.rpc(RailRpc)

    // 1. Initial refresh: only policy-registered station hq-ops appears
    const snap1 = await rpc.snapshot({ query: "", offset: 0 })
    assert.deepEqual(
      snap1.stations.map((s) => ({ id: s.id, status: s.status, capacity: s.capacity, agent: s.agent })),
      [{ id: "hq-ops", status: "idle", capacity: 2, agent: null }],
    )
    assert.equal(loaderCalls.length, 1)
    assert.deepEqual(loaderCalls[0], {
      kitchenHome: sb.kitchenHome,
      profile: "home",
      isHeadLocation: true,
      canonicalDir: realHq,
    })

    // 2. Save new observe-only registration (plus policy-id collision & unsafe id) — NO restart
    savedRegistrations = [
      {
        product: "widget-suite",
        area: "web",
        station: "obs-widget",
        root: "/synthetic/private/widget-repo",
        forgeRepo: "synthetic-owner/widget-repo",
      },
      {
        product: "hq",
        area: "ops",
        station: "hq-ops",
        root: "/synthetic/private/override-attempt",
        forgeRepo: "synthetic-owner/override-attempt",
      },
      {
        product: "bad",
        area: "traversal",
        station: "../escape",
        root: "/synthetic/private/bad",
        forgeRepo: "synthetic-owner/bad",
      },
    ]

    const snap2 = await rpc.snapshot({ query: "", offset: 0 })
    assert.equal(loaderCalls.length, 2)
    assert.deepEqual(
      snap2.stations,
      [
        {
          id: "hq-ops",
          status: "idle",
          agent: null,
          capacity: 2,
          activeCount: 0,
          queuedCount: 0,
          needsApproval: false,
          blocked: false,
          active: [],
        },
        {
          id: "obs-widget",
          status: "idle",
          agent: null,
          capacity: null,
          activeCount: 0,
          queuedCount: 0,
          needsApproval: false,
          blocked: false,
          active: [],
        },
      ],
    )

    // Zero leaked paths, forgeRepos, products, or areas
    const snap2Json = JSON.stringify(snap2)
    for (const secret of [
      realHq,
      "/synthetic/private/widget-repo",
      "/synthetic/private/override-attempt",
      "synthetic-owner/widget-repo",
      "widget-suite",
      "../escape",
    ]) {
      assert.equal(snap2Json.includes(secret), false, `Snapshot leaked forbidden value: ${secret}`)
    }

    // Dispatch authority and policy state remain untouched
    assert.equal(cleanup.controller.state.policy.stationsById.has("obs-widget"), false)
    assert.equal(cleanup.controller.state.policy.activeLocalStationIds.has("obs-widget"), false)
    assert.equal(cleanup.controller.state.policy.localRegisteredStationIds.has("obs-widget"), false)

    // 3. Loader error fails safely to policy stations without leaking error path
    throwOnLoad = true
    const snap3 = await rpc.snapshot({ query: "", offset: 0 })
    assert.deepEqual(
      snap3.stations.map((s) => ({ id: s.id, status: s.status, capacity: s.capacity })),
      [{ id: "hq-ops", status: "idle", capacity: 2 }],
    )
    assert.equal(JSON.stringify(snap3).includes("registrations.json"), false)
  } finally {
    await cleanup?.()
    await pass?.close()
    sb.cleanup()
  }
})

test("observe-only registrations are strictly gated to validated Home HQ (never called on Home non-HQ or Work HQ)", async () => {
  const sb = makeTempSandbox()
  let homePass
  let workPass
  let satCleanup
  let workCleanup
  try {
    const homeHq = path.join(sb.base, "home-hq")
    const homeSat = path.join(sb.base, "home-sat")
    const workHq = path.join(sb.base, "work-hq")
    for (const d of [homeHq, homeSat, workHq]) {
      fs.mkdirSync(d, { recursive: true })
    }
    const realHomeHq = fs.realpathSync(homeHq)
    const realHomeSat = fs.realpathSync(homeSat)
    const realWorkHq = fs.realpathSync(workHq)

    writeStationManifest(realHomeHq, ".opencode/stations/hq-ops.json", {
      ...createDemoManifest("hq-ops", realHomeHq),
      profile: "home",
      maxConcurrentWorktrees: 2,
    })
    writeStationManifest(realHomeSat, ".opencode/stations/sat-app.json", {
      ...createDemoManifest("sat-app", realHomeSat),
      profile: "home",
      maxConcurrentWorktrees: 1,
    })
    writePrivatePolicy(sb.kitchenHome, "home", {
      version: 1,
      profile: "home",
      headRoot: realHomeHq,
      mode: "observe",
      memory: false,
      locations: [
        {
          root: realHomeHq,
          stations: [
            { id: "hq-ops", manifest: ".opencode/stations/hq-ops.json", forgeRepo: "example/hq-ops", jiraSite: null, legacy: {} },
          ],
        },
        {
          root: realHomeSat,
          stations: [
            { id: "sat-app", manifest: ".opencode/stations/sat-app.json", forgeRepo: "example/sat-app", jiraSite: null, legacy: {} },
          ],
        },
      ],
      jobs: [],
      catalog: [],
      jiraReadTools: [],
      slack: { enabled: false, team: null, channels: [] },
    })

    writeStationManifest(realWorkHq, ".opencode/stations/work-core.json", {
      ...createDemoManifest("work-core", realWorkHq),
      profile: "work",
      intake: { provider: "jira-mcp", query: "project = CORP" },
      forge: { type: "gitlab", repo: "corp/core" },
      maxConcurrentWorktrees: 3,
    })
    writePrivatePolicy(sb.kitchenHome, "work", {
      version: 1,
      profile: "work",
      headRoot: realWorkHq,
      mode: "observe",
      memory: false,
      locations: [
        {
          root: realWorkHq,
          stations: [
            { id: "work-core", manifest: ".opencode/stations/work-core.json", forgeRepo: "corp/core", jiraSite: "jira.example.invalid", legacy: {} },
          ],
        },
      ],
      jobs: [],
      catalog: [],
      jiraReadTools: [],
      slack: { enabled: false, team: null, channels: [] },
    })

    const satOptions = { profile: "home", stations: [".opencode/stations/sat-app.json"] }
    const workOptions = { profile: "work", stations: [".opencode/stations/work-core.json"] }

    const satPol = loadAndIntersectPolicy({ options: satOptions, locationDirectory: realHomeSat, kitchenHome: sb.kitchenHome })
    const workPol = loadAndIntersectPolicy({ options: workOptions, locationDirectory: realWorkHq, kitchenHome: sb.kitchenHome })
    assert.equal(satPol.ok, true)
    assert.equal(satPol.isHeadLocation, false)
    assert.equal(workPol.ok, true)
    assert.equal(workPol.isHeadLocation, true)

    homePass = await openPass({ file: satPol.dbPath, profile: "home" })
    workPass = await openPass({ file: workPol.dbPath, profile: "work" })

    let satLoaderCalls = 0
    let workLoaderCalls = 0
    const syntheticObserve = [
      {
        product: "home-obs",
        area: "api",
        station: "obs-home-only",
        root: "/synthetic/home-only/repo",
        forgeRepo: "synthetic-owner/home-only",
      },
    ]

    const satCtx = createFakeCtx({ directory: realHomeSat, options: satOptions, enableRpc: true, serverID: "srv-sat" })
    const workCtx = createFakeCtx({ directory: realWorkHq, options: workOptions, enableRpc: true, serverID: "srv-work" })

    satCleanup = await start(satCtx, {
      pass: homePass,
      kitchenHome: sb.kitchenHome,
      now: () => 1_700_000_070_000,
      disableEventLoop: true,
      loadRegistrations: () => {
        satLoaderCalls += 1
        return syntheticObserve
      },
    })
    workCleanup = await start(workCtx, {
      pass: workPass,
      kitchenHome: sb.kitchenHome,
      now: () => 1_700_000_070_000,
      disableEventLoop: true,
      loadRegistrations: () => {
        workLoaderCalls += 1
        return syntheticObserve
      },
    })

    const satSnap = await satCtx.rpc(RailRpc).snapshot({ query: "", offset: 0 })
    const workSnap = await workCtx.rpc(RailRpc).snapshot({ query: "", offset: 0 })

    assert.equal(satLoaderCalls, 0, "loadRegistrations must never run on non-HQ Home location")
    assert.equal(workLoaderCalls, 0, "loadRegistrations must never run on Work HQ location")
    assert.equal(satSnap.stations.some((s) => s.id === "obs-home-only"), false)
    assert.equal(workSnap.stations.some((s) => s.id === "obs-home-only"), false)
    assert.deepEqual(
      workSnap.stations.map((s) => ({ id: s.id, capacity: s.capacity })),
      [{ id: "work-core", capacity: 3 }],
    )
  } finally {
    await satCleanup?.()
    await workCleanup?.()
    await homePass?.close()
    await workPass?.close()
    sb.cleanup()
  }
})

function hasOpenCode26() {
  const res = spawnSync("opencode", ["--version"], { encoding: "utf8" })
  return res.status === 0 && typeof res.stdout === "string" && /\bv?2\.(?:[5-9]|[1-9]\d)\./.test(res.stdout)
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.on("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address()
      const port = typeof addr === "object" && addr ? addr.port : 0
      srv.close(() => resolve(port))
    })
  })
}

async function waitForPassword(proc, logChunks, timeoutMs = 15_000) {
  const startMs = Date.now()
  while (Date.now() - startMs < timeoutMs) {
    const combined = logChunks.join("")
    const match = /^server password (\S+)/m.exec(combined)
    if (match) return match[1]
    if (proc.exitCode !== null) {
      throw new Error(`opencode serve exited early (${proc.exitCode}): ${combined.slice(0, 800)}`)
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`Timed out waiting for opencode serve password: ${logChunks.join("").slice(0, 800)}`)
}

test(
  "Native loopback CLI RPC smoke (isolated temp HOME/XDG, zero user service/links/credentials): SDK & HTTP location-scoped snapshot",
  { skip: !hasOpenCode26(), timeout: 30_000 },
  async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "escoffier-rail-rpc-smoke-"))
    const isoHome = path.join(base, "home")
    const isoConfig = path.join(base, "config")
    const isoData = path.join(base, "data")
    const isoCache = path.join(base, "cache")
    const isoState = path.join(base, "state")
    const isoTmp = path.join(base, "tmp")
    const kitchenHome = path.join(base, "kitchen-home")
    const projectDir = path.join(base, "project")
    const foreignDir = path.join(base, "foreign")
    for (const d of [
      isoHome,
      isoConfig,
      isoData,
      isoCache,
      isoState,
      isoTmp,
      kitchenHome,
      projectDir,
      foreignDir,
    ]) {
      fs.mkdirSync(d, { recursive: true })
    }

    const realProjectDir = fs.realpathSync(projectDir)
    const realForeignDir = fs.realpathSync(foreignDir)
    writeStationManifest(
      realProjectDir,
      ".opencode/stations/demo.json",
      createDemoManifest("demo", realProjectDir),
    )
    writePrivatePolicy(
      kitchenHome,
      "home",
      buildHomePolicy(realProjectDir, [
        {
          id: "demo",
          manifest: ".opencode/stations/demo.json",
          forgeRepo: "example/demo",
          jiraSite: null,
          legacy: {},
        },
      ]),
    )

    // Seed real Pass SQLite with one order so the loopback RPC reads real Pass data
    const seededPass = await openPass({
      file: path.join(kitchenHome, "escoffier", "home", "pass.sqlite"),
      profile: "home",
    })
    const submitRes = await seededPass.apply({
      type: "submit",
      id: "submit:ord-smoke-1",
      now: 1_700_000_000_000,
      order: {
        id: "ord-smoke-1",
        nodes: [
          {
            id: "n1",
            station: "demo",
            source: "direct:ord-smoke-1:n1",
            after: [],
            brief: "Smoke test order (must not leak brief)",
          },
        ],
      },
    })
    assert.equal(submitRes.ok, true)
    await seededPass.close()

    // Configure project opencode.json pointing directly at packaged plugin root (PKG_ROOT)
    fs.writeFileSync(
      path.join(realProjectDir, "opencode.json"),
      JSON.stringify(
        {
          $schema: "https://opencode.ai/config.json",
          plugins: [
            {
              package: PKG_ROOT,
              options: {
                profile: "home",
                stations: [".opencode/stations/demo.json"],
                mode: "observe",
                rail: {
                  servedRetentionHours: 72,
                  autoRefreshSeconds: 20,
                  showAgent: true,
                  showElapsedTime: false,
                  highlightApprovals: true,
                },
              },
            },
          ],
        },
        null,
        2,
      ),
    )

    const port = await getFreePort()
    const logChunks = []
    const proc = spawn("opencode", ["serve", "--hostname", "127.0.0.1", "--port", String(port)], {
      cwd: realProjectDir,
      env: {
        PATH: process.env.PATH,
        HOME: isoHome,
        USER: process.env.USER ?? "smoke",
        XDG_CONFIG_HOME: isoConfig,
        XDG_DATA_HOME: isoData,
        XDG_CACHE_HOME: isoCache,
        XDG_STATE_HOME: isoState,
        TMPDIR: isoTmp,
        OPENCODE_KITCHEN_HOME: kitchenHome,
        ESCOFFIER_PROFILE: "home",
        OPENCODE_DISABLE_AUTOUPDATE: "true",
      },
      stdio: ["ignore", "pipe", "pipe"],
    })
    proc.stdout.on("data", (d) => logChunks.push(d.toString("utf8")))
    proc.stderr.on("data", (d) => logChunks.push(d.toString("utf8")))

    try {
      const password = await waitForPassword(proc, logChunks)
      const baseUrl = `http://127.0.0.1:${port}`
      const auth = Buffer.from(`opencode:${password}`).toString("base64")
      const headers = { Authorization: `Basic ${auth}` }

      // 1. Wait for escoffier plugin to reach active state at realProjectDir
      const client = OpenCode.make({ baseUrl, headers })
      let activePlugin = null
      let lastPlugins = null
      const deadline = Date.now() + 12_000
      while (Date.now() < deadline) {
        const listed = await client.plugin.list({ location: { directory: realProjectDir } })
        lastPlugins = listed?.data ?? listed
        const items = Array.isArray(lastPlugins) ? lastPlugins : []
        activePlugin = items.find((p) => p.id === "escoffier" && p.state?.status === "active")
        if (activePlugin) break
        await new Promise((r) => setTimeout(r, 200))
      }
      assert.ok(
        activePlugin,
        `escoffier plugin did not activate. plugins=${JSON.stringify(lastPlugins)} logs=${logChunks.join("").slice(-1200)}`,
      )

      // 2. Assert server delivers escoffier-rail GUI files via GET /api/plugin/gui?include=files (as Desktop 2.6.7 does)
      const guiUrl = `${baseUrl}/api/plugin/gui?id=${encodeURIComponent(activePlugin.id)}&include=files&location%5Bdirectory%5D=${encodeURIComponent(realProjectDir)}`
      const guiRes = await fetch(guiUrl, { headers })
      assert.equal(
        guiRes.status,
        200,
        `GET /api/plugin/gui?id=${activePlugin.id}&include=files failed: HTTP ${guiRes.status} ${await guiRes.clone().text()} activePlugin=${JSON.stringify(activePlugin)}`,
      )
      const guiJson = await guiRes.json()
      const bundle = guiJson?.data ?? guiJson
      const guiFiles = bundle?.files ?? null
      assert.ok(
        guiFiles && (Array.isArray(guiFiles) ? guiFiles.length > 0 : Object.keys(guiFiles).length > 0),
        `GET /api/plugin/gui?include=files missing files for escoffier-rail: ${JSON.stringify(guiJson).slice(0, 1500)}`,
      )
      const fileKeys = Array.isArray(guiFiles)
        ? guiFiles.map((f) => f?.path ?? f?.name ?? String(f))
        : Object.keys(guiFiles)
      for (const expectedFile of ["plugin.toml", "init.ts", "rail-window.ts", "contract.ts", "store.ts", "views.ts"]) {
        assert.ok(
          fileKeys.some((k) => k === expectedFile || k.endsWith(`/${expectedFile}`)),
          `escoffier-rail GUI files missing ${expectedFile}: ${JSON.stringify(fileKeys)}`,
        )
      }
      const manifestEntry = Array.isArray(guiFiles)
        ? guiFiles.find((f) => (f?.path ?? f?.name ?? "").endsWith("plugin.toml"))
        : guiFiles[fileKeys.find((k) => k.endsWith("plugin.toml"))]
      const manifestText = typeof manifestEntry === "string"
        ? manifestEntry
        : manifestEntry?.content ?? manifestEntry?.text ?? ""
      assert.ok(
        manifestText.includes('id = "escoffier-rail"') && manifestText.includes('capabilities = ["server-rpc"]'),
        `Delivered plugin.toml missing expected escoffier-rail manifest content: ${manifestText.slice(0, 300)}`,
      )

      // 3. Official @opencode/client SDK contract (real production projectRail + Pass SQLite)
      const railClient = client.rpc(RailRpc)
      const sdkRes = await railClient.snapshot(
        { query: "", offset: 0 },
        { location: { directory: realProjectDir } },
      )
      assert.equal(sdkRes.total, 1)
      assert.equal(sdkRes.cards.length, 1)
      assert.equal(sdkRes.cards[0].id, "ord-smoke-1")
      assert.ok(Array.isArray(sdkRes.stations) && sdkRes.stations.length === 1)
      assert.equal(sdkRes.stations[0].id, "demo")
      // The live worker starts on load, so the order may already have been admitted.
      assert.ok(["queued", "cooking"].includes(sdkRes.stations[0].status))
      assert.equal(sdkRes.stations[0].capacity, 1)
      assert.deepEqual(sdkRes.settings, {
        servedRetentionHours: 72,
        autoRefreshSeconds: 20,
        showAgent: true,
        showElapsedTime: false,
        highlightApprovals: true,
      })
      assert.equal(JSON.stringify(sdkRes).includes("must not leak brief"), false)

      // 4. Direct HTTP call with location[directory] query param (GUI direct HTTP contract)
      const directUrl = `${baseUrl}/api/rpc/escoffier.rail/snapshot?location%5Bdirectory%5D=${encodeURIComponent(realProjectDir)}`
      const httpRes = await fetch(directUrl, {
        method: "POST",
        headers: {
          ...headers,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ input: { query: "*", offset: 0 } }),
      })
      assert.equal(httpRes.status, 200, `Direct HTTP RPC failed: ${httpRes.status}`)
      const httpJson = await httpRes.json()
      assert.equal(httpJson.output.cards[0].id, "ord-smoke-1")

      // 5. Malformed input rejected by live OpenCode server
      await assert.rejects(
        () =>
          railClient.snapshot(
            { query: "", offset: -5 },
            { location: { directory: realProjectDir } },
          ),
        (err) => err?.type === "rpc.invalid_input" || err?.type === "invalid_input",
      )

      // 6. Unvalidated foreign location fails closed (never exposes validated location's RPC)
      await assert.rejects(
        () =>
          railClient.snapshot(
            { query: "", offset: 0 },
            { location: { directory: realForeignDir } },
          ),
        (err) => err?.type === "rpc.unavailable" || err?.type === "rpc.method_not_found",
      )
    } finally {
      proc.kill("SIGTERM")
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          proc.kill("SIGKILL")
          resolve()
        }, 3_000)
        proc.once("exit", () => {
          clearTimeout(timer)
          resolve()
        })
      })
      fs.rmSync(base, { recursive: true, force: true })
    }
  },
)

test("Rail omits unavailable inventory but preserves a known empty list", () => {
  for (const jobs of [undefined, null, {}, []]) {
    const automations = collectRailAutomations({ policy: { jobs } })
    const result = sanitizeSnapshotOutput(makeSampleSnapshot(1, DEFAULT_RAIL_SETTINGS, [], { automations }))
    assert.equal(result.ok, true)
    if (Array.isArray(jobs)) assert.deepEqual(result.value.automations, [])
    else assert.equal("automations" in result.value, false)
  }
})

test("collectRailAutomations and sanitizeSnapshotOutput enrich optional fields, scope jobs, distinguish unknown vs 0, and reject unsafe URLs", () => {
  const now = 1_700_000_000_000
  const policy = {
    profile: "work",
    canonicalDir: "/work/head",
    isHeadLocation: true,
    stationsById: new Map([
      ["demo", { forgeRepo: "Example/Demo" }],
      ["other", { forgeRepo: "Example/Other" }],
    ]),
    jobs: [
      {
        root: "/work/head",
        stations: ["demo"],
        job: { id: "job-scoped", kind: "deterministic", cron: "*/15 * * * *", zone: "UTC", paused: false, catchupMs: 0 },
      },
      {
        root: "/work/head",
        stations: ["demo", "other"],
        job: { id: "job-multi-repo", kind: "agent", cron: "0 9 * * *", zone: "UTC", paused: true },
      },
      {
        root: "/work/foreign",
        stations: ["other"],
        job: { id: "job-foreign", kind: "deterministic", cron: "0 * * * *", zone: "UTC", paused: false, catchupMs: 0 },
      },
      {
        stations: ["demo"],
        job: { id: "job-rootless", kind: "deterministic", cron: "0 * * * *", zone: "UTC", paused: false, catchupMs: 0 },
      },
    ],
  }
  const snap = {
    tasks: [
      { kind: "job", target: "job-scoped", state: "done" },
      { kind: "job", target: "job-scoped", state: "leased" },
      { kind: "station", target: "demo", state: "sent", payload: { orderId: "ord-9" } },
      { kind: "station", target: "demo", state: "sent", payload: { orderId: "unrelated-ord" } },
    ],
    records: [
      {
        space: "schedule",
        key: "job-scoped",
        data: { paused: false, nextDue: now + 60_000, lastAttempt: now, lastSuccess: now, skipped: 0, lastError: null },
      },
      {
        space: "jobrun",
        key: "job-scoped",
        data: { active: true, state: "awaiting_terminal_release", handedOffOrderId: "ord-9", handedOffSource: "github:example/demo#9" },
      },
      {
        space: "backlog_history",
        key: "job-scoped",
        data: {
          entries: [
            {
              runId: "r-1",
              at: now - 1000,
              status: "dispatched",
              reason: null,
              orderId: "ord-9",
              source: "github:example/demo#9",
              issueNumber: 9,
              skips: { pull_request: 1, assigned: 0, label: 0, too_new: 0, already_tracked: 0, suppressed: 0, linked_pr: 0 },
            },
          ],
        },
      },
    ],
  }

  // Head location with head-chef enabled -> controls available
  const autos = collectRailAutomations({ snap, policy, state: { enabledAgents: { "head-chef": true } } })
  assert.deepEqual(autos.map((a) => a.jobId), ["job-multi-repo", "job-scoped"])
  const homeHead = collectRailAutomations({ snap, policy: { ...policy, profile: "home" } })
  assert.deepEqual(homeHead.map((a) => a.jobId), ["job-foreign", "job-multi-repo", "job-scoped"])
  const multi = autos[0]
  assert.equal(multi.repo, null, "mixed station repos must yield null")
  assert.equal(multi.catchupMs, 0)
  assert.deepEqual(multi.counts, { runs: 0, agents: 0, skips: null }, "missing schedule record keeps counts.skips as null")

  const scoped = autos[1]
  assert.deepEqual(scoped.stations, ["demo"])
  assert.equal(scoped.cron, "*/15 * * * *")
  assert.equal(scoped.zone, "UTC")
  assert.equal(scoped.catchupMs, 0)
  assert.equal(scoped.repo, "example/demo")
  assert.equal(scoped.activeIssueUrl, "https://github.com/example/demo/issues/9")
  assert.equal(scoped.history[0].issueUrl, "https://github.com/example/demo/issues/9")
  assert.deepEqual(scoped.counts, { runs: 2, agents: 1, skips: 0 }, "measured 0 skips preserved; unrelated station task not double-counted")
  assert.deepEqual(scoped.controls, { available: true, mode: "head_session", reason: null })

  // head-chef unavailable -> controls unavailable
  const noHead = collectRailAutomations({ snap, policy, state: { enabledAgents: {} } })
  assert.deepEqual(noHead[1].controls, { available: false, mode: "unavailable", reason: "head_agent_unavailable" })

  // non-head location -> controls unavailable
  const nonHead = collectRailAutomations({ snap: { records: [] }, policy: { ...policy, profile: "home", isHeadLocation: false }, state: { enabledAgents: { "head-chef": true } } })
  assert.deepEqual(nonHead.map((a) => a.jobId), ["job-multi-repo", "job-scoped"])
  assert.deepEqual(nonHead[1].controls, { available: false, mode: "unavailable", reason: "not_head_location" })
  assert.deepEqual(nonHead[1].counts, { runs: null, agents: null, skips: null })

  // sanitizeSnapshotOutput rejects unsafe URLs (coerces to null) & stays backwards compatible with legacy items omitting new optional fields
  const sanitized = sanitizeSnapshotOutput(
    makeSampleSnapshot(now, DEFAULT_RAIL_SETTINGS, [makeSampleCard("ord-1")], {
      automations: [
        {
          ...scoped,
          activeIssueUrl: "javascript:alert(1)",
          history: [{ ...scoped.history[0], issueUrl: "http://github.com/example/demo/issues/9" }],
        },
        {
          ...scoped,
          history: [
            {
              ...scoped.history[0],
              skips: { pull_request: 0, assigned: 0, label: 0, too_new: 0, already_tracked: 0, suppressed: 0, linked_pr: 0, blocked_by: 2, milestone: 1 },
            },
          ],
        },
        {
          jobId: "legacy-job",
          kind: "deterministic",
          paused: false,
          nextDue: null,
          lastAttempt: null,
          lastSuccess: null,
          skipped: 0,
          lastError: null,
          lockActive: false,
          lockState: null,
          activeOrderId: null,
          activeSource: null,
          history: [],
        },
      ],
    }),
  )
  assert.equal(sanitized.ok, true)
  assert.equal(sanitized.value.automations[0].activeIssueUrl, null)
  assert.equal(sanitized.value.automations[0].history[0].issueUrl, null)
  assert.equal(sanitized.value.automations[1].history[0].skips.blocked_by, 2)
  assert.equal(sanitized.value.automations[1].history[0].skips.milestone, 1)
  assert.equal(sanitized.value.automations[2].jobId, "legacy-job")
  assert.equal("controls" in sanitized.value.automations[2], false)
  assert.equal(
    sanitizeSnapshotOutput(
      makeSampleSnapshot(now, DEFAULT_RAIL_SETTINGS, [makeSampleCard("ord-1")], {
        automations: [{ ...scoped, controls: { available: true, mode: "unavailable", reason: null } }],
      }),
    ).ok,
    false,
    "mismatched controls.available and controls.mode must be rejected",
  )

  const unsafeUrls = [
    "https://github.com/example/demo/issues/42?redirect=https://evil.example",
    "https://github.com/example/demo/issues/42#frag",
    "https://github.com/example/demo/../other/issues/42",
    "https://github.com/example/demo/issues/42/comments",
    "https://github.com/example/demo/issues/42/",
    "https://github.com@evil.com/example/demo/issues/42",
    "https://github.com/example/demo/issues/0",
    "https://github.com/example/demo/issues/01",
  ]
  for (const url of unsafeUrls) {
    const res = sanitizeSnapshotOutput(
      makeSampleSnapshot(now, DEFAULT_RAIL_SETTINGS, [makeSampleCard("ord-1")], {
        automations: [
          {
            ...scoped,
            activeIssueUrl: url,
            history: [{ ...scoped.history[0], issueUrl: url }],
          },
        ],
      }),
    )
    assert.equal(res.ok, true, `expected snapshot valid with coerced url: ${url}`)
    assert.equal(res.value.automations[0].activeIssueUrl, null, `activeIssueUrl must reject ${url}`)
    assert.equal(res.value.automations[0].history[0].issueUrl, null, `history issueUrl must reject ${url}`)
  }

  for (const bad of [{ cron: "" }, { zone: "" }]) {
    assert.equal(
      sanitizeSnapshotOutput(
        makeSampleSnapshot(now, DEFAULT_RAIL_SETTINGS, [makeSampleCard("ord-1")], {
          automations: [{ ...scoped, ...bad }],
        }),
      ).ok,
      false,
      `empty ${Object.keys(bad)[0]} must be rejected`,
    )
  }
})

test("collectRailPrograms, RailRpc.methods.snapshot.output, and sanitizeSnapshotOutput handle programs safely and cap at 50", () => {
  const now = 1_700_000_000_000

  // 1. Schema includes optional programs array with closed object & remains backward compatible when omitted
  const outputProps = RailRpc.methods.snapshot.output.properties
  assert.ok(outputProps.programs, "RailRpc snapshot output should declare optional programs property")
  assert.equal(outputProps.programs.type, "array")
  assert.equal(outputProps.programs.maxItems, 50)
  assert.equal(outputProps.programs.items.additionalProperties, false)
  assert.deepEqual(outputProps.programs.items.required, [
    "programId",
    "name",
    "blueprint",
    "status",
    "currentStageIndex",
    "totalStages",
    "currentStageId",
    "pendingDecisions",
    "updatedAt",
  ])
  assert.equal(RailRpc.methods.snapshot.output.required.includes("programs"), false)

  // Backward compatibility when programs is omitted
  const legacySnap = makeSampleSnapshot(now, DEFAULT_RAIL_SETTINGS, [makeSampleCard("ord-1")])
  assert.equal(sanitizeSnapshotOutput(legacySnap).ok, true)

  // 2. collectRailPrograms extracts space==="program" records, counts pending human_decision records, scrubs secrets/control chars, redacts unsafe IDs/statuses
  const snap = {
    records: [
      {
        space: "program",
        key: "prg-alpha",
        data: {
          id: "prg-alpha",
          title: "Release\x00\n Train token=ghp_1234567890abcdef",
          blueprintId: "release-train",
          status: "waiting_human",
          currentStageIndex: 1,
          stages: [{ id: "build" }, { id: "gate" }, { id: "deploy" }],
          updatedAt: now - 5000,
        },
      },
      {
        space: "program",
        key: "bad id with spaces!",
        data: {
          id: "bad id with spaces!",
          title: "Unsafe Program",
          blueprintId: "bad blueprint!",
          status: "bad status!",
          currentStageIndex: 0,
          stages: [{ id: "bad stage!" }],
          updatedAt: now - 1000,
        },
      },
      // Pending human_decision records for prg-alpha
      {
        space: "decision",
        key: "prg:prg-alpha:gate:approve",
        data: { kind: "human_decision", status: "pending" },
      },
      {
        space: "decision",
        key: "prg:prg-alpha:gate:ack",
        data: { kind: "human_decision", status: "pending" },
      },
      // Non-pending or non-human_decision or other program should not count
      {
        space: "decision",
        key: "prg:prg-alpha:gate:old",
        data: { kind: "human_decision", status: "consumed" },
      },
      {
        space: "decision",
        key: "prg:prg-alpha:gate:other",
        data: { kind: "proposal", status: "pending" },
      },
      {
        space: "decision",
        key: "prg:other-prg:gate:approve",
        data: { kind: "human_decision", status: "pending" },
      },
      // Unrelated space
      {
        space: "schedule",
        key: "nightly",
        data: { paused: false },
      },
    ],
  }

  const programs = collectRailPrograms({ snap })
  assert.equal(programs.length, 2)
  const alpha = programs.find((p) => p.programId === "prg-alpha")
  assert.ok(alpha)
  assert.equal(alpha.blueprint, "release-train")
  assert.equal(alpha.status, "waiting_human")
  assert.equal(alpha.currentStageIndex, 1)
  assert.equal(alpha.totalStages, 3)
  assert.equal(alpha.currentStageId, "gate")
  assert.equal(alpha.pendingDecisions, 2)
  assert.equal(alpha.updatedAt, now - 5000)
  assert.doesNotMatch(alpha.name, /ghp_1234567890abcdef/)
  assert.doesNotMatch(alpha.name, /[\u0000-\u001f\u007f]/)
  assert.match(alpha.name, /Release Train/)

  const unsafe = programs.find((p) => p.programId !== "prg-alpha")
  assert.ok(unsafe)
  assert.equal(unsafe.programId, "redacted_id")
  assert.equal(unsafe.blueprint, "redacted_id")
  assert.equal(unsafe.status, "unknown")
  assert.equal(unsafe.currentStageId, "redacted_id")

  // 3. Caps at 50 programs
  const manyRecords = Array.from({ length: 65 }, (_, i) => ({
    space: "program",
    key: `prg-${i}`,
    data: {
      id: `prg-${i}`,
      title: `Program ${i}`,
      blueprintId: "bp",
      status: "running",
      currentStageIndex: 0,
      stages: [{ id: "s1" }],
      updatedAt: now + i,
    },
  }))
  const capped = collectRailPrograms({ snap: { records: manyRecords } })
  assert.equal(capped.length, 50)

  // 4. sanitizeSnapshotOutput validates, scrubs, and caps programs
  const sanitized = sanitizeSnapshotOutput(
    makeSampleSnapshot(now, DEFAULT_RAIL_SETTINGS, [makeSampleCard("ord-1")], {
      programs: [
        {
          programId: "bad id!",
          name: "Deploy\x07 secret=abc123456789",
          blueprint: "bad bp!",
          status: "invalid status!",
          currentStageIndex: 0,
          totalStages: 2,
          currentStageId: "bad stage!",
          pendingDecisions: 1,
          updatedAt: now,
        },
      ],
    }),
  )
  assert.equal(sanitized.ok, true)
  assert.equal(sanitized.value.programs[0].programId, "redacted_id")
  assert.equal(sanitized.value.programs[0].blueprint, "redacted_id")
  assert.equal(sanitized.value.programs[0].status, "unknown")
  assert.equal(sanitized.value.programs[0].currentStageId, "redacted_id")
  assert.doesNotMatch(sanitized.value.programs[0].name, /abc123456789|[\u0000-\u001f]/)

  // Rejects > 50 programs or extra keys in sanitizeSnapshotOutput
  assert.equal(
    sanitizeSnapshotOutput(
      makeSampleSnapshot(now, DEFAULT_RAIL_SETTINGS, [makeSampleCard("ord-1")], {
        programs: Array.from({ length: 51 }, (_, i) => ({
          programId: `p-${i}`,
          name: `P ${i}`,
          blueprint: null,
          status: "running",
          currentStageIndex: 0,
          totalStages: 1,
          currentStageId: "s1",
          pendingDecisions: 0,
          updatedAt: now,
        })),
      }),
    ).ok,
    false,
  )
  assert.equal(
    sanitizeSnapshotOutput(
      makeSampleSnapshot(now, DEFAULT_RAIL_SETTINGS, [makeSampleCard("ord-1")], {
        programs: [
          {
            programId: "p-1",
            name: "P 1",
            blueprint: null,
            status: "running",
            currentStageIndex: 0,
            totalStages: 1,
            currentStageId: "s1",
            pendingDecisions: 0,
            updatedAt: now,
            extra: true,
          },
        ],
      }),
    ).ok,
    false,
  )
})
