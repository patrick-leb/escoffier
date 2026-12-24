import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { openPass } from "../../src/pass/index.js"
import * as service from "../../src/service/index.js"
import * as product from "../../src/product/index.js"
import { start } from "../../src/host/index.js"
import { RailRpc } from "../../src/rail/rpc.js"
import {
  createDemoManifest,
  createFakeCtx,
  makeTempSandbox,
  writePrivatePolicy,
  writeStationManifest,
} from "../host/helpers.mjs"

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

function hasOpenCode267() {
  const res = spawnSync("opencode", ["--version"], { encoding: "utf8" })
  return res.status === 0 && typeof res.stdout === "string" && /\bv?2\.6\.7\b/.test(res.stdout)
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
      throw new Error(`opencode serve exited early (${proc.exitCode}): ${combined.slice(-800)}`)
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`Timed out waiting for opencode serve password: ${logChunks.join("").slice(-800)}`)
}

async function fetchJson(url, password, directory) {
  const auth = Buffer.from(`opencode:${password}`).toString("base64")
  const res = await fetch(url, {
    headers: {
      Authorization: `Basic ${auth}`,
      "x-opencode-directory": directory,
    },
  })
  assert.equal(res.ok, true, `HTTP ${res.status} for ${url}`)
  return res.json()
}

function buildHomeObservePolicy(headRoot, stations = []) {
  return {
    version: 1,
    profile: "home",
    headRoot,
    mode: "observe",
    memory: false,
    locations: [
      {
        root: headRoot,
        stations,
      },
    ],
    jobs: [],
    catalog: [],
    jiraReadTools: [],
    slack: { enabled: false, team: null, channels: [] },
  }
}

function createSyntheticGitRepo(dir, remoteUrl = "https://github.com/example-org/harbor-lights.git") {
  fs.mkdirSync(path.join(dir, ".git"), { recursive: true, mode: 0o700 })
  fs.writeFileSync(path.join(dir, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8")
  fs.writeFileSync(
    path.join(dir, ".git", "config"),
    [
      "[core]",
      "\trepositoryformatversion = 0",
      "\tbare = false",
      '[remote "origin"]',
      `\turl = ${remoteUrl}`,
      "\tfetch = +refs/heads/*:refs/remotes/origin/*",
      "",
    ].join("\n"),
    "utf8",
  )
  return fs.realpathSync(dir)
}

function getToolSchema(toolEntry) {
  return toolEntry?.input ?? toolEntry?.parameters ?? null
}

function assertRegisterProjectSchema(toolEntry) {
  assert.ok(toolEntry, "pass_register_project tool must be exposed")
  const schema = getToolSchema(toolEntry)
  assert.ok(schema && typeof schema === "object", "pass_register_project must expose an object input schema")
  assert.equal(schema.type, "object")
  assert.equal(schema.additionalProperties, false, "input schema must reject extra keys")

  const props = schema.properties ?? {}
  assert.equal(props.path?.type, "string")
  assert.equal(props.product?.type, "string")
  assert.equal(props.station?.type, "string")
  assert.equal(props.area?.type, "string")

  const required = [...(schema.required ?? [])].sort()
  assert.deepEqual(required, ["path", "product"])

  // Must never expose model-supplied approval or bypass flags
  assert.deepEqual(Object.keys(props).sort(), ["area", "path", "product", "station"])

  if (toolEntry.options) {
    assert.equal(toolEntry.options.permission, "pass_register_project")
    assert.equal(toolEntry.options.codemode, false)
  }
}

function summarizePermissionsAfterDenyAll(permissions) {
  assert.ok(Array.isArray(permissions), "agent permissions must be an array")
  const denyIdx = permissions.findLastIndex(
    (r) => r.action === "*" && r.resource === "*" && r.effect === "deny",
  )
  assert.ok(denyIdx >= 0, "agent must have a deny-all baseline rule")
  const tail = permissions.slice(denyIdx + 1)
  return {
    allowed: tail
      .filter((r) => r.effect === "allow")
      .map((r) => `${r.action}:${r.resource}`)
      .sort(),
    asked: tail
      .filter((r) => r.effect === "ask")
      .map((r) => `${r.action}:${r.resource}`)
      .sort(),
  }
}

// 1. Real isolated OpenCode 2.6.7 host smoke (HQ-shaped Home observe mode, no model calls)
test(
  "OpenCode 2.6.7 isolated Home HQ observe smoke: exposes pass_register_project schema and Head Chef permissions without live model calls",
  { skip: !hasOpenCode267(), timeout: 35_000 },
  async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "escoffier-onboard-267-"))
    const isoHome = path.join(base, "home")
    const isoConfig = path.join(base, "xdg-config")
    const isoConfigDir = path.join(base, "config-dir")
    const isoData = path.join(base, "data")
    const isoCache = path.join(base, "cache")
    const isoState = path.join(base, "state")
    const isoTmp = path.join(base, "tmp")
    const kitchenHome = path.join(base, "kitchen-home")
    const hqDir = path.join(base, "home-hq")
    const stagedPkg = path.join(base, "staged-plugin")
    const reportFile = path.join(base, "native-schema-report.json")

    for (const d of [
      isoHome,
      isoConfig,
      isoConfigDir,
      isoData,
      isoCache,
      isoState,
      isoTmp,
      kitchenHome,
      hqDir,
      stagedPkg,
    ]) {
      fs.mkdirSync(d, { recursive: true, mode: 0o700 })
    }

    const realHq = fs.realpathSync(hqDir)
    const realKitchenHome = fs.realpathSync(kitchenHome)
    const realPkgRoot = fs.realpathSync(PKG_ROOT)

    // HQ-shaped setup: station manifest at HQ, NO project-local opencode.json
    writeStationManifest(
      realHq,
      ".opencode/stations/hq-ops.json",
      createDemoManifest("hq-ops", realHq, { profile: "home", maxConcurrentWorktrees: 1 }),
    )
    assert.equal(fs.existsSync(path.join(realHq, "opencode.json")), false)

    writePrivatePolicy(
      realKitchenHome,
      "home",
      buildHomeObservePolicy(realHq, [
        {
          id: "hq-ops",
          manifest: ".opencode/stations/hq-ops.json",
          forgeRepo: "example/hq-ops",
          jiraSite: null,
          legacy: {},
        },
      ]),
    )

    // Thin probe wrapper around the REAL package plugin to inspect native ctx.tool.list()
    fs.symlinkSync(path.join(realPkgRoot, "node_modules"), path.join(stagedPkg, "node_modules"), "dir")
    fs.writeFileSync(
      path.join(stagedPkg, "package.json"),
      JSON.stringify(
        {
          name: "escoffier-onboarding-probe",
          type: "module",
          exports: { ".": "./index.js" },
        },
        null,
        2,
      ) + "\n",
      "utf8",
    )
    const realPluginEntryUrl = pathToFileURL(path.join(realPkgRoot, "src", "index.js")).href
    fs.writeFileSync(
      path.join(stagedPkg, "index.js"),
      `import fs from "node:fs"
import { Plugin } from "@opencode/plugin"
import realPlugin from ${JSON.stringify(realPluginEntryUrl)}

export default Plugin.define({
  id: realPlugin.id,
  async setup(ctx) {
    const cleanup = await realPlugin.setup(ctx)
    const rawTools = await ctx.tool.list()
    const toolList = Array.isArray(rawTools) ? rawTools : Array.isArray(rawTools?.data) ? rawTools.data : []
    const passTools = toolList
      .filter((t) => String(t?.id ?? t?.name ?? "").startsWith("pass_"))
      .map((t) => ({
        id: t.id ?? t.name,
        name: t.name ?? t.id,
        description: t.description ?? null,
        input: t.input ?? null,
        parameters: t.parameters ?? null,
        options: t.options
          ? {
              permission: t.options.permission ?? null,
              codemode: t.options.codemode ?? null,
            }
          : null,
      }))
    const report = {
      appVersion: ctx.app?.version ?? null,
      optionsMode: ctx.options?.mode ?? null,
      optionsProfile: ctx.options?.profile ?? null,
      passTools,
    }
    fs.writeFileSync(${JSON.stringify(reportFile)}, JSON.stringify(report, null, 2) + "\\n", "utf8")
    return cleanup
  },
})
`,
      "utf8",
    )

    const externalConfigPath = path.join(realKitchenHome, "opencode.json")
    fs.writeFileSync(
      externalConfigPath,
      JSON.stringify(
        {
          $schema: "https://opencode.ai/config.json",
          plugins: [
            {
              package: stagedPkg,
              options: {
                profile: "home",
                stations: [".opencode/stations/hq-ops.json"],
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

    const port = await getFreePort()
    const logs = []
    const proc = spawn("opencode", ["serve", "--hostname", "127.0.0.1", "--port", String(port), "--print-logs"], {
      cwd: realHq,
      env: {
        ...process.env,
        HOME: isoHome,
        XDG_CONFIG_HOME: isoConfig,
        XDG_DATA_HOME: isoData,
        XDG_CACHE_HOME: isoCache,
        XDG_STATE_HOME: isoState,
        TMPDIR: isoTmp,
        ESCOFFIER_PROFILE: "home",
        OPENCODE_KITCHEN_HOME: realKitchenHome,
        OPENCODE_CONFIG: externalConfigPath,
        OPENCODE_CONFIG_DIR: isoConfigDir,
      },
      stdio: ["ignore", "pipe", "pipe"],
    })
    proc.stdout.on("data", (chunk) => logs.push(String(chunk)))
    proc.stderr.on("data", (chunk) => logs.push(String(chunk)))

    try {
      const password = await waitForPassword(proc, logs)
      const dirQ = encodeURIComponent(realHq)

      let activePlugin = null
      const deadline = Date.now() + 15_000
      while (Date.now() < deadline) {
        const pluginsRes = await fetchJson(
          `http://127.0.0.1:${port}/api/plugin?directory=${dirQ}`,
          password,
          realHq,
        )
        activePlugin = (pluginsRes.data || []).find((p) => p.id === "escoffier" && p.state?.status === "active")
        if (activePlugin && fs.existsSync(reportFile)) break
        await new Promise((r) => setTimeout(r, 250))
      }

      assert.ok(activePlugin, `escoffier plugin failed to activate. Logs:\n${logs.join("").slice(-1500)}`)
      assert.equal(fs.existsSync(reportFile), true, "native tool schema report must be written")

      // 1. Verify exposed tool schema directly from native OpenCode 2.6.7 host
      const report = JSON.parse(fs.readFileSync(reportFile, "utf8"))
      assert.match(String(report.appVersion ?? ""), /2\.6\.7/)
      assert.equal(report.optionsProfile, "home")
      assert.equal(report.optionsMode, "observe")

      const regTool = report.passTools.find((t) => t.name === "pass_register_project" || t.id === "pass_register_project")
      assertRegisterProjectSchema(regTool)

      // 2. Verify native /api/agent permissions for head-chef & sous-chef
      const agentsRes = await fetchJson(
        `http://127.0.0.1:${port}/api/agent?directory=${dirQ}`,
        password,
        realHq,
      )
      const head = (agentsRes.data || []).find((a) => a.id === "head-chef")
      const sous = (agentsRes.data || []).find((a) => a.id === "sous-chef")
      assert.ok(head, "head-chef agent must be registered")
      assert.ok(sous, "sous-chef agent must be registered")
      assert.equal(head.mode, "primary")
      assert.equal(sous.mode, "subagent")

      const headPerms = summarizePermissionsAfterDenyAll(head.permissions)
      assert.deepEqual(headPerms.allowed, [
        "pass_briefing:*",
        "pass_dispatch:*",
        "pass_docs:*",
        "pass_doctor:*",
        "pass_explain:*",
        "pass_logs:*",
        "pass_memory_search:*",
        "pass_memory_status:*",
        "pass_plan:*",
        "pass_register_project:*",
        "pass_schedule:*",
        "pass_settings:*",
        "pass_status:*",
        "pass_trace:*",
        "pass_version:*",
        "subagent:sous-chef",
      ])
      assert.ok(
        headPerms.asked.includes("escoffier_register_project:*"),
        `head-chef must require interactive ask for escoffier_register_project, got ${JSON.stringify(headPerms.asked)}`,
      )

      const sousPerms = summarizePermissionsAfterDenyAll(sous.permissions)
      assert.deepEqual(sousPerms.allowed, [], "sous-chef must have ZERO allow exceptions")

      // 3. Verify Pass DB stays strictly inside isolated kitchenHome and no premature registration exists
      const profileDir = path.join(realKitchenHome, "escoffier", "home")
      assert.equal(fs.existsSync(path.join(profileDir, "pass.sqlite")), true)
      assert.equal(fs.existsSync(path.join(profileDir, "registrations.json")), false)
    } finally {
      proc.kill("SIGTERM")
      await new Promise((resolve) => {
        const t = setTimeout(() => {
          proc.kill("SIGKILL")
          resolve()
        }, 3000)
        proc.once("exit", () => {
          clearTimeout(t)
          resolve()
        })
      })
      fs.rmSync(base, { recursive: true, force: true })
    }
  },
)

// 2. Simulated host integration: real start + openPass + service + product + RailRpc
test("Simulated Home HQ observe-mode onboarding: denies unconfirmed/non-head calls, persists on explicit confirmation, refreshes pass_status and RailRpc without restart", async () => {
  const sb = makeTempSandbox("escoffier-onboard-sim-")
  const dbPath = path.join(sb.kitchenHome, "escoffier", "home", "pass.sqlite")
  const registrationsPath = path.join(sb.kitchenHome, "escoffier", "home", "registrations.json")
  let pass = null
  let rejectCleanup = null
  let approveCleanup = null

  try {
    const hqDir = path.join(sb.base, "home-hq")
    const synthRepo = path.join(sb.base, "harbor-lights")
    fs.mkdirSync(hqDir, { recursive: true, mode: 0o700 })
    const realHq = fs.realpathSync(hqDir)
    const realSynthRepo = createSyntheticGitRepo(synthRepo, "https://github.com/example-org/harbor-lights.git")
    const gitConfigPath = path.join(realSynthRepo, ".git", "config")
    const gitConfigBefore = fs.readFileSync(gitConfigPath, "utf8")

    writeStationManifest(
      realHq,
      ".opencode/stations/hq-ops.json",
      createDemoManifest("hq-ops", realHq, { profile: "home", maxConcurrentWorktrees: 1 }),
    )
    const { file: policyFile } = writePrivatePolicy(
      sb.kitchenHome,
      "home",
      buildHomeObservePolicy(realHq, [
        {
          id: "hq-ops",
          manifest: ".opencode/stations/hq-ops.json",
          forgeRepo: "example/hq-ops",
          jiraSite: null,
          legacy: {},
        },
      ]),
    )
    const policyBefore = fs.readFileSync(policyFile, "utf8")

    const options = {
      profile: "home",
      stations: [".opencode/stations/hq-ops.json"],
      mode: "observe",
    }

    let t = 1_700_000_100_000
    const now = () => (t += 100)
    pass = await openPass({ file: dbPath, profile: "home" })

    // Phase A: explicit native confirmation rejected -> fails safely with zero persistence
    const rejectCtx = createFakeCtx({
      directory: realHq,
      options,
      permissionBehavior: "reject",
      enableRpc: true,
      serverID: "srv-onboard-reject",
    })
    rejectCleanup = await start(rejectCtx, {
      pass,
      service,
      product,
      now,
      kitchenHome: sb.kitchenHome,
      disableTimer: true,
      disableEventLoop: true,
    })

    // Verify tool schema and agent boundary isolation
    assertRegisterProjectSchema(rejectCtx.__test.tools.get("pass_register_project"))
    const headTools = rejectCtx.__test.runContextHooks("head-chef", {
      pass_register_project: {},
      pass_status: {},
      shell: {},
      edit: {},
    })
    assert.deepEqual(Object.keys(headTools).sort(), ["pass_register_project", "pass_status"])
    const sousTools = rejectCtx.__test.runContextHooks("sous-chef", { pass_register_project: {}, pass_status: {} })
    assert.deepEqual(Object.keys(sousTools), [])
    const stationTools = rejectCtx.__test.runContextHooks("chef-de-partie", {
      pass_register_project: {},
      pass_report: {},
    })
    assert.deepEqual(Object.keys(stationTools), ["pass_report"])

    // Non-head caller denied
    await assert.rejects(
      () =>
        rejectCtx.__test.invokeTool(
          "pass_register_project",
          { path: realSynthRepo, product: "Harbor Lights" },
          { agent: "chef-de-partie", sessionID: "ses-station" },
        ),
      /Denied/i,
    )

    // Rejected native permission prompt must NOT persist or mutate policy
    const rejected = await rejectCtx.__test.invokeTool(
      "pass_register_project",
      { path: realSynthRepo, product: "Harbor Lights", station: "harbor-lights", area: "main" },
      { agent: "head-chef", sessionID: "ses-head-reject" },
    )
    assert.equal(rejected.ok, false)
    assert.equal(fs.existsSync(registrationsPath), false)
    assert.equal(fs.readFileSync(policyFile, "utf8"), policyBefore)
    assert.equal(fs.readFileSync(gitConfigPath, "utf8"), gitConfigBefore)

    await rejectCleanup()
    rejectCleanup = null

    // Phase B: explicit once confirmation -> persists observe-only registration, visible live in pass_status and RailRpc
    const approveCtx = createFakeCtx({
      directory: realHq,
      options,
      permissionBehavior: "once",
      enableRpc: true,
      serverID: "srv-onboard-approve",
    })
    approveCleanup = await start(approveCtx, {
      pass,
      service,
      product,
      now,
      kitchenHome: sb.kitchenHome,
      disableTimer: true,
      disableEventLoop: true,
    })

    const rpc = approveCtx.rpc(RailRpc)
    const beforeRail = await rpc.snapshot({ query: "", offset: 0 })
    assert.deepEqual(
      beforeRail.stations.map((s) => s.id),
      ["hq-ops"],
    )

    const registered = await approveCtx.__test.invokeTool(
      "pass_register_project",
      { path: realSynthRepo, product: "Harbor Lights", station: "harbor-lights", area: "main" },
      { agent: "head-chef", sessionID: "ses-head-approve" },
    )
    assert.equal(registered.ok, true, `Expected registration success, got ${JSON.stringify(registered)}`)
    assert.equal(registered.registered, true)
    assert.equal(registered.alreadyRegistered, false)
    assert.equal(registered.mode, "observe")
    assert.equal(registered.dispatchable, false)
    assert.deepEqual(registered.entry, {
      product: "Harbor Lights",
      area: "main",
      station: "harbor-lights",
      root: realSynthRepo,
      forgeRepo: "example-org/harbor-lights",
    })

    // Confirm interactive permission prompt was actually asserted with save: []
    const regAsserts = approveCtx.__test.permissionAsserts.filter((p) => p.action === "escoffier_register_project")
    assert.equal(regAsserts.length, 1, "expected exactly one escoffier_register_project permission prompt")
    assert.deepEqual(regAsserts[0].save, [], "registration approval must never offer saved/always grants")

    // Re-registering the exact same entry is idempotent and does not prompt again or duplicate data
    const reregistered = await approveCtx.__test.invokeTool(
      "pass_register_project",
      { path: realSynthRepo, product: "Harbor Lights", station: "harbor-lights", area: "main" },
      { agent: "head-chef", sessionID: "ses-head-approve" },
    )
    assert.equal(reregistered.ok, true)
    assert.equal(reregistered.alreadyRegistered, true)
    assert.equal(reregistered.registered, false)
    assert.equal(
      approveCtx.__test.permissionAsserts.filter((p) => p.action === "escoffier_register_project").length,
      1,
    )

    // Confirm registrations.json persisted owner-only and policy.json untouched
    assert.equal(fs.existsSync(registrationsPath), true)
    if (process.platform !== "win32") {
      const mode = fs.lstatSync(registrationsPath).mode & 0o777
      assert.equal(mode, 0o600, `registrations.json must be 0600, got ${mode.toString(8)}`)
    }
    const persisted = JSON.parse(fs.readFileSync(registrationsPath, "utf8"))
    assert.equal(persisted.version, 1)
    assert.equal(persisted.profile, "home")
    assert.equal(persisted.headRoot, realHq)
    assert.deepEqual(persisted.entries, [
      {
        product: "Harbor Lights",
        area: "main",
        station: "harbor-lights",
        root: realSynthRepo,
        forgeRepo: "example-org/harbor-lights",
      },
    ])
    assert.equal(fs.readFileSync(policyFile, "utf8"), policyBefore)
    assert.equal(fs.readFileSync(gitConfigPath, "utf8"), gitConfigBefore)

    // Confirm live pass_status reflects observe-only registration without restart or dispatch authority
    const status = await approveCtx.__test.invokeTool("pass_status", {}, { agent: "head-chef", sessionID: "ses-head-approve" })
    assert.equal(status.ok, true)
    assert.equal(status.mode, "observe")
    assert.ok(
      JSON.stringify(status).includes("harbor-lights"),
      `pass_status must reflect newly registered station without restart, got ${JSON.stringify(status)}`,
    )
    assert.equal(approveCleanup.controller.state.policy.stationsById.has("harbor-lights"), false)
    assert.equal(approveCleanup.controller.state.policy.activeLocalStationIds.has("harbor-lights"), false)

    // Confirm live RailRpc.snapshot includes harbor-lights with capacity=null and zero leaked paths/remotes/product names
    const afterRail = await rpc.snapshot({ query: "", offset: 0 })
    assert.deepEqual(
      afterRail.stations.map((s) => ({ id: s.id, status: s.status, capacity: s.capacity, agent: s.agent })),
      [
        { id: "harbor-lights", status: "idle", capacity: null, agent: null },
        { id: "hq-ops", status: "idle", capacity: 1, agent: null },
      ],
    )
    const railJson = JSON.stringify(afterRail)
    for (const secret of [realHq, realSynthRepo, "example-org/harbor-lights", "Harbor Lights"]) {
      assert.equal(railJson.includes(secret), false, `Rail snapshot leaked forbidden value: ${secret}`)
    }
  } finally {
    await rejectCleanup?.()
    await approveCleanup?.()
    await pass?.close()
    sb.cleanup()
  }
})

// 3. Simulated host integration: actual path+product prompt (no station, no area)
test("Simulated Home HQ observe-mode onboarding with path+product only: derives station slug, prompts natively, handles duplicates and override safely", async () => {
  const sb = makeTempSandbox("escoffier-onboard-minimal-")
  const dbPath = path.join(sb.kitchenHome, "escoffier", "home", "pass.sqlite")
  const registrationsPath = path.join(sb.kitchenHome, "escoffier", "home", "registrations.json")
  let pass = null
  let rejectCleanup = null
  let approveCleanup = null

  try {
    const hqDir = path.join(sb.base, "home-hq")
    fs.mkdirSync(hqDir, { recursive: true, mode: 0o700 })
    const realHq = fs.realpathSync(hqDir)
    const repoMain = createSyntheticGitRepo(
      path.join(sb.base, "sailors-path"),
      "https://github.com/example-org/sailors-path.git",
    )
    const repoDup = createSyntheticGitRepo(
      path.join(sb.base, "sailors-alt"),
      "https://github.com/example-org/sailors-alt.git",
    )

    writeStationManifest(
      realHq,
      ".opencode/stations/hq-ops.json",
      createDemoManifest("hq-ops", realHq, { profile: "home", maxConcurrentWorktrees: 1 }),
    )
    const { file: policyFile } = writePrivatePolicy(
      sb.kitchenHome,
      "home",
      buildHomeObservePolicy(realHq, [
        {
          id: "hq-ops",
          manifest: ".opencode/stations/hq-ops.json",
          forgeRepo: "example/hq-ops",
          jiraSite: null,
          legacy: {},
        },
      ]),
    )
    const policyBefore = fs.readFileSync(policyFile, "utf8")
    const options = {
      profile: "home",
      stations: [".opencode/stations/hq-ops.json"],
      mode: "observe",
    }

    let t = 1_700_000_200_000
    const now = () => (t += 100)
    pass = await openPass({ file: dbPath, profile: "home" })

    // Phase A: native ask rejects minimal path+product prompt -> zero persistence
    const rejectCtx = createFakeCtx({
      directory: realHq,
      options,
      permissionBehavior: "reject",
      enableRpc: true,
      serverID: "srv-minimal-reject",
    })
    rejectCleanup = await start(rejectCtx, {
      pass,
      service,
      product,
      now,
      kitchenHome: sb.kitchenHome,
      disableTimer: true,
      disableEventLoop: true,
    })

    const rejected = await rejectCtx.__test.invokeTool(
      "pass_register_project",
      { path: repoMain, product: "Sailor's Path" },
      { agent: "head-chef", sessionID: "ses-minimal-reject" },
    )
    assert.equal(rejected.ok, false)
    assert.equal(rejected.registered, false)
    const rejectAsserts = rejectCtx.__test.permissionAsserts.filter((p) => p.action === "escoffier_register_project")
    assert.equal(rejectAsserts.length, 1)
    assert.deepEqual(rejectAsserts[0].save, [])
    assert.equal(rejectAsserts[0].resources[1], "sailors-path")
    assert.equal(rejectAsserts[0].resources[2], repoMain)
    assert.equal(fs.existsSync(registrationsPath), false)
    assert.equal(fs.readFileSync(policyFile, "utf8"), policyBefore)

    await rejectCleanup()
    rejectCleanup = null

    // Phase B: native ask approves minimal path+product prompt -> derives sailors-path/main
    const approveCtx = createFakeCtx({
      directory: realHq,
      options,
      permissionBehavior: "once",
      enableRpc: true,
      serverID: "srv-minimal-approve",
    })
    approveCleanup = await start(approveCtx, {
      pass,
      service,
      product,
      now,
      kitchenHome: sb.kitchenHome,
      disableTimer: true,
      disableEventLoop: true,
    })

    const registered = await approveCtx.__test.invokeTool(
      "pass_register_project",
      { path: repoMain, product: "Sailor's Path" },
      { agent: "head-chef", sessionID: "ses-minimal-approve" },
    )
    assert.equal(registered.ok, true, `Expected minimal registration success, got ${JSON.stringify(registered)}`)
    assert.equal(registered.registered, true)
    assert.equal(registered.alreadyRegistered, false)
    assert.equal(registered.mode, "observe")
    assert.equal(registered.dispatchable, false)
    assert.deepEqual(registered.entry, {
      product: "Sailor's Path",
      area: "main",
      station: "sailors-path",
      root: repoMain,
      forgeRepo: "example-org/sailors-path",
    })

    let regAsserts = approveCtx.__test.permissionAsserts.filter((p) => p.action === "escoffier_register_project")
    assert.equal(regAsserts.length, 1)
    assert.deepEqual(regAsserts[0].save, [])
    assert.equal(regAsserts[0].resources[1], "sailors-path")

    // Exact duplicate (omitted station/area) is idempotent without re-prompting
    const dupOmitted = await approveCtx.__test.invokeTool(
      "pass_register_project",
      { path: repoMain, product: "Sailor's Path" },
      { agent: "head-chef", sessionID: "ses-minimal-approve" },
    )
    assert.equal(dupOmitted.ok, true)
    assert.equal(dupOmitted.alreadyRegistered, true)
    assert.equal(dupOmitted.registered, false)

    // Matching explicit station/area is also idempotent without re-prompting
    const dupExplicit = await approveCtx.__test.invokeTool(
      "pass_register_project",
      { path: repoMain, product: "Sailor's Path", station: "sailors-path", area: "main" },
      { agent: "head-chef", sessionID: "ses-minimal-approve" },
    )
    assert.equal(dupExplicit.ok, true)
    assert.equal(dupExplicit.alreadyRegistered, true)
    assert.equal(dupExplicit.registered, false)

    // Conflicting derived station on another repo fails safely without prompting or mutating registry
    const conflict = await approveCtx.__test.invokeTool(
      "pass_register_project",
      { path: repoDup, product: "Sailors Path" },
      { agent: "head-chef", sessionID: "ses-minimal-approve" },
    )
    assert.equal(conflict.ok, false)
    assert.equal(conflict.reason, "duplicate_station")
    regAsserts = approveCtx.__test.permissionAsserts.filter((p) => p.action === "escoffier_register_project")
    assert.equal(regAsserts.length, 1)

    // Explicit station override succeeds after confirmation
    const overridden = await approveCtx.__test.invokeTool(
      "pass_register_project",
      { path: repoDup, product: "Sailors Path", station: "sailors-alt" },
      { agent: "head-chef", sessionID: "ses-minimal-approve" },
    )
    assert.equal(overridden.ok, true, `Expected override success, got ${JSON.stringify(overridden)}`)
    assert.equal(overridden.registered, true)
    assert.equal(overridden.entry.station, "sailors-alt")
    assert.equal(overridden.entry.area, "main")

    regAsserts = approveCtx.__test.permissionAsserts.filter((p) => p.action === "escoffier_register_project")
    assert.equal(regAsserts.length, 2)
    assert.deepEqual(regAsserts[1].save, [])
    assert.equal(regAsserts[1].resources[1], "sailors-alt")

    // Verify persisted registry and live RailRpc snapshot
    const persisted = JSON.parse(fs.readFileSync(registrationsPath, "utf8"))
    assert.equal(persisted.entries.length, 2)
    assert.equal(fs.readFileSync(policyFile, "utf8"), policyBefore)

    const rpc = approveCtx.rpc(RailRpc)
    const afterRail = await rpc.snapshot({ query: "", offset: 0 })
    assert.deepEqual(
      afterRail.stations.map((s) => ({ id: s.id, status: s.status, capacity: s.capacity, agent: s.agent })),
      [
        { id: "hq-ops", status: "idle", capacity: 1, agent: null },
        { id: "sailors-alt", status: "idle", capacity: null, agent: null },
        { id: "sailors-path", status: "idle", capacity: null, agent: null },
      ],
    )
    const railJson = JSON.stringify(afterRail)
    for (const secret of [realHq, repoMain, repoDup, "example-org/sailors-path", "Sailor's Path"]) {
      assert.equal(railJson.includes(secret), false, `Rail snapshot leaked forbidden value: ${secret}`)
    }
  } finally {
    await rejectCleanup?.()
    await approveCleanup?.()
    await pass?.close()
    sb.cleanup()
  }
})
