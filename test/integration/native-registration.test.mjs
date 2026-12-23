import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { createDemoManifest, writePrivatePolicy, writeStationManifest } from "../host/helpers.mjs"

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
      throw new Error(`opencode serve exited early (${proc.exitCode}): ${combined.slice(-1200)}`)
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`Timed out waiting for opencode serve password: ${logChunks.join("").slice(-1200)}`)
}

function authHeader(password) {
  return `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`
}

async function apiRequest(url, password, directory, { method = "GET", body } = {}) {
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: authHeader(password),
      "x-opencode-directory": directory,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  if (!res.ok) {
    const text = await res.text().catch(() => "")
    throw new Error(`HTTP ${res.status} for ${method} ${url}: ${text.slice(0, 400)}`)
  }
  if (res.status === 204) return null
  return res.json()
}

async function waitForPermissionRequest({ port, password, directory, sessionID, station, timeoutMs = 10_000 }) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const list = await apiRequest(
      `http://127.0.0.1:${port}/api/session/${encodeURIComponent(sessionID)}/permission`,
      password,
      directory,
    )
    const items = Array.isArray(list) ? list : Array.isArray(list?.data) ? list.data : []
    const match = items.find(
      (req) =>
        req?.action === "escoffier_register_project" &&
        Array.isArray(req?.resources) &&
        req.resources[1] === station,
    )
    if (match) return match
    await new Promise((r) => setTimeout(r, 50))
  }
  throw new Error(`Timed out waiting for escoffier_register_project permission prompt for station ${station}`)
}

function createSyntheticGitRepo(dir, remoteUrl) {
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

function buildHomeObservePolicy(headRoot, stations, catalog = []) {
  return {
    version: 1,
    profile: "home",
    headRoot,
    mode: "observe",
    memory: false,
    locations: [{ root: headRoot, stations }],
    jobs: [],
    catalog,
    jiraReadTools: [],
    slack: { enabled: false, team: null, channels: [] },
  }
}

test(
  "OpenCode 2.6.7 native execution: real permission rejection, approval (once), and mid-approval policy edit denial",
  { skip: !hasOpenCode267(), timeout: 45_000 },
  async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "escoffier-native-reg-"))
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
    const infoFile = path.join(base, "probe-info.json")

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
    const repoOne = createSyntheticGitRepo(
      path.join(base, "harbor-lights"),
      "https://github.com/example-org/harbor-lights.git",
    )
    const repoTwo = createSyntheticGitRepo(
      path.join(base, "coastal-drift"),
      "https://github.com/example-org/coastal-drift.git",
    )

    writeStationManifest(
      realHq,
      ".opencode/stations/hq-ops.json",
      createDemoManifest("hq-ops", realHq, { profile: "home", maxConcurrentWorktrees: 1 }),
    )
    const policyStations = [
      {
        id: "hq-ops",
        manifest: ".opencode/stations/hq-ops.json",
        forgeRepo: "example/hq-ops",
        jiraSite: null,
        legacy: {},
      },
    ]
    const initialPolicy = buildHomeObservePolicy(realHq, policyStations)
    const { file: policyFile } = writePrivatePolicy(realKitchenHome, "home", initialPolicy)
    const policyBefore = fs.readFileSync(policyFile, "utf8")
    const registrationsPath = path.join(realKitchenHome, "escoffier", "home", "registrations.json")

    // Thin probe wrapper: leaves ctx.permission, ctx.event, ctx.session, ctx.agent, ctx.location,
    // and ctx.options 100% untouched stock OpenCode 2.6.7. Only captures the registered
    // pass_register_project tool object so this credential-free test can invoke its real execute().
    fs.symlinkSync(path.join(realPkgRoot, "node_modules"), path.join(stagedPkg, "node_modules"), "dir")
    fs.writeFileSync(
      path.join(stagedPkg, "package.json"),
      JSON.stringify(
        {
          name: "escoffier-native-reg-probe",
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
import http from "node:http"
import { Plugin } from "@opencode/plugin"
import realPlugin from ${JSON.stringify(realPluginEntryUrl)}

export default Plugin.define({
  id: realPlugin.id,
  async setup(ctx) {
    let regTool = null
    const beforeHooks = []
    const origTransform = ctx.tool.transform.bind(ctx.tool)
    const origHook = ctx.tool.hook.bind(ctx.tool)
    const wrappedCtx = Object.create(ctx)
    wrappedCtx.tool = Object.create(ctx.tool)
    wrappedCtx.tool.transform = (cb) =>
      origTransform((editor) => {
        const wrappedEditor = Object.create(editor)
        wrappedEditor.add = (tool) => {
          if (tool?.name === "pass_register_project") regTool = tool
          return editor.add(tool)
        }
        return cb(wrappedEditor)
      })
    wrappedCtx.tool.hook = (name, cb) => {
      if (name === "execute.before") beforeHooks.push(cb)
      return origHook(name, cb)
    }

    const cleanup = await realPlugin.setup(wrappedCtx)
    const session = await ctx.session.create({ title: "native-reg-test", agent: "head-chef" })

    const server = http.createServer(async (req, res) => {
      if (req.method !== "POST" || req.url !== "/invoke") {
        res.writeHead(404).end()
        return
      }
      const chunks = []
      for await (const c of req) chunks.push(c)
      const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"))
      try {
        if (!regTool) throw new Error("pass_register_project not captured")
        const context = {
          agent: payload.agent ?? "head-chef",
          sessionID: payload.sessionID ?? session.id,
          messageID: payload.messageID ?? "msg-native-1",
          id: payload.id ?? "call-native-1",
          signal: new AbortController().signal,
          progress: async () => {},
        }
        for (const h of beforeHooks) {
          await h({ tool: "pass_register_project", input: payload.input, ...context })
        }
        const out = await regTool.execute(payload.input, context)
        res.writeHead(200, { "content-type": "application/json" }).end(out.content)
      } catch (err) {
        res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ error: String(err?.message ?? err) }))
      }
    })
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
    const addr = server.address()
    fs.writeFileSync(
      ${JSON.stringify(infoFile)},
      JSON.stringify({
        appVersion: ctx.app?.version ?? null,
        sessionID: session.id,
        probePort: typeof addr === "object" && addr ? addr.port : 0,
      }, null, 2) + "\\n",
      "utf8",
    )

    return async () => {
      await new Promise((resolve) => server.close(resolve))
      await cleanup()
    }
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
        const pluginsRes = await apiRequest(
          `http://127.0.0.1:${port}/api/plugin?directory=${dirQ}`,
          password,
          realHq,
        )
        activePlugin = (pluginsRes.data || []).find((p) => p.id === "escoffier" && p.state?.status === "active")
        if (activePlugin && fs.existsSync(infoFile)) break
        await new Promise((r) => setTimeout(r, 150))
      }
      assert.ok(activePlugin, `escoffier plugin failed to activate. Logs:\n${logs.join("").slice(-1500)}`)
      assert.equal(fs.existsSync(infoFile), true, "probe info file must be written")

      const info = JSON.parse(fs.readFileSync(infoFile, "utf8"))
      assert.match(String(info.appVersion ?? ""), /2\.6\.7/)

      const invokeTool = (input, meta = {}) =>
        fetch(`http://127.0.0.1:${info.probePort}/invoke`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ input, sessionID: info.sessionID, ...meta }),
        }).then((r) => r.json())

      const replyPermission = (requestID, decision) =>
        apiRequest(
          `http://127.0.0.1:${port}/api/session/${encodeURIComponent(info.sessionID)}/permission/${encodeURIComponent(requestID)}/reply`,
          password,
          realHq,
          { method: "POST", body: { decision } },
        )

      // 1. REJECTION via real stock OpenCode 2.6.7 permission prompt
      const rejectCall = invokeTool(
        { path: repoOne, product: "Harbor Lights", station: "harbor-lights", area: "main" },
        { messageID: "msg-rej-1", id: "call-rej-1" },
      )
      const rejectReq = await waitForPermissionRequest({
        port,
        password,
        directory: realHq,
        sessionID: info.sessionID,
        station: "harbor-lights",
      })
      assert.equal(rejectReq.action, "escoffier_register_project")
      assert.deepEqual(rejectReq.save ?? [], [], "registration prompt must never offer saved/always grants")
      assert.equal(rejectReq.resources.length, 3)
      assert.equal(rejectReq.resources[1], "harbor-lights")
      assert.equal(rejectReq.resources[2], repoOne)
      assert.match(String(rejectReq.metadata?.summary ?? ""), /Harbor Lights/)

      await replyPermission(rejectReq.id, "reject")
      const rejectRes = await rejectCall
      assert.equal(rejectRes.ok, false, `Expected rejection, got ${JSON.stringify(rejectRes)}`)
      assert.equal(rejectRes.code, "denied")
      assert.equal(rejectRes.reason, "registration_rejected")
      assert.equal(rejectRes.registered, false)
      assert.equal(fs.existsSync(registrationsPath), false, "rejected registration must not persist")
      assert.equal(fs.readFileSync(policyFile, "utf8"), policyBefore)

      // 2. APPROVAL (once) via real stock OpenCode 2.6.7 permission prompt + real event bus reply
      const approveCall = invokeTool(
        { path: repoOne, product: "Harbor Lights", station: "harbor-lights", area: "main" },
        { messageID: "msg-app-1", id: "call-app-1" },
      )
      const approveReq = await waitForPermissionRequest({
        port,
        password,
        directory: realHq,
        sessionID: info.sessionID,
        station: "harbor-lights",
      })
      assert.deepEqual(approveReq.save ?? [], [])
      assert.equal(approveReq.resources[1], "harbor-lights")
      assert.equal(approveReq.resources[2], repoOne)

      await replyPermission(approveReq.id, "once")
      const approveRes = await approveCall
      assert.equal(approveRes.ok, true, `Expected native approval success, got ${JSON.stringify(approveRes)}`)
      assert.equal(approveRes.registered, true)
      assert.equal(approveRes.alreadyRegistered, false)
      assert.equal(approveRes.mode, "observe")
      assert.equal(approveRes.dispatchable, false)
      assert.deepEqual(approveRes.entry, {
        product: "Harbor Lights",
        area: "main",
        station: "harbor-lights",
        root: repoOne,
        forgeRepo: "example-org/harbor-lights",
      })

      assert.equal(fs.existsSync(registrationsPath), true)
      if (process.platform !== "win32") {
        assert.equal(fs.lstatSync(registrationsPath).mode & 0o777, 0o600)
      }
      assert.equal(fs.readFileSync(policyFile, "utf8"), policyBefore)

      // 3. MID-APPROVAL POLICY EDIT denied even when user approves once
      const staleCall = invokeTool(
        { path: repoTwo, product: "Coastal Drift", station: "coastal-drift", area: "main" },
        { messageID: "msg-stale-1", id: "call-stale-1" },
      )
      const staleReq = await waitForPermissionRequest({
        port,
        password,
        directory: realHq,
        sessionID: info.sessionID,
        station: "coastal-drift",
      })
      assert.equal(staleReq.resources[1], "coastal-drift")

      // Mutate policy.json on disk WHILE the permission prompt is pending
      writePrivatePolicy(
        realKitchenHome,
        "home",
        buildHomeObservePolicy(realHq, policyStations, [
          { product: "HQ Ops", area: "main", station: "hq-ops", requires: [] },
        ]),
      )

      await replyPermission(staleReq.id, "once")
      const staleRes = await staleCall
      assert.equal(staleRes.ok, false, `Expected mid-approval policy edit denial, got ${JSON.stringify(staleRes)}`)
      assert.equal(staleRes.code, "stale")
      assert.equal(staleRes.reason, "policy_changed_before_commit")
      assert.equal(staleRes.registered, false)

      const persisted = JSON.parse(fs.readFileSync(registrationsPath, "utf8"))
      assert.deepEqual(
        persisted.entries.map((e) => e.station),
        ["harbor-lights"],
        "mid-approval stale registration must not persist",
      )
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
