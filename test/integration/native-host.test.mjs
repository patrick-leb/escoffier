import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { createDemoManifest, writePrivatePolicy, writeStationManifest } from "../host/helpers.mjs"

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

function hasOpenCode251() {
  const res = spawnSync("opencode", ["--version"], { encoding: "utf8" })
  return res.status === 0 && typeof res.stdout === "string" && res.stdout.includes("2.5.1")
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

async function waitForPassword(proc, logChunks, timeoutMs = 10_000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const combined = logChunks.join("")
    const match = /^server password (\S+)/m.exec(combined)
    if (match) return match[1]
    if (proc.exitCode !== null) {
      throw new Error(`opencode serve exited early (${proc.exitCode}): ${combined.slice(0, 600)}`)
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`Timed out waiting for opencode serve password: ${logChunks.join("").slice(0, 600)}`)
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

test(
  "Native OpenCode 2.5.1 host smoke: loads opencode-escoffier in isolated HOME/XDG, verifies head-chef & sous-chef isolation",
  { skip: !hasOpenCode251(), timeout: 30_000 },
  async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "escoffier-native-"))
    const isoHome = path.join(base, "home")
    const isoConfig = path.join(base, "config")
    const isoData = path.join(base, "data")
    const isoCache = path.join(base, "cache")
    const isoState = path.join(base, "state")
    const isoTmp = path.join(base, "tmp")
    const kitchenHome = path.join(base, "kitchen-home")
    const projectDir = path.join(base, "project")
    for (const d of [isoHome, isoConfig, isoData, isoCache, isoState, isoTmp, kitchenHome, projectDir]) {
      fs.mkdirSync(d, { recursive: true })
    }

    const realProjectDir = fs.realpathSync(projectDir)
    writeStationManifest(realProjectDir, ".opencode/stations/demo.json", createDemoManifest("demo", realProjectDir))
    writePrivatePolicy(kitchenHome, "home", {
      version: 1,
      profile: "home",
      headRoot: realProjectDir,
      mode: "observe",
      memory: false,
      locations: [
        {
          root: realProjectDir,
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

    // Configure project opencode.json pointing at the package root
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
              },
            },
          ],
        },
        null,
        2,
      ) + "\n",
      "utf8",
    )

    const port = await getFreePort()
    const logs = []
    const proc = spawn("opencode", ["serve", "--hostname", "127.0.0.1", "--port", String(port), "--print-logs"], {
      cwd: realProjectDir,
      env: {
        ...process.env,
        HOME: isoHome,
        XDG_CONFIG_HOME: isoConfig,
        XDG_DATA_HOME: isoData,
        XDG_CACHE_HOME: isoCache,
        XDG_STATE_HOME: isoState,
        TMPDIR: isoTmp,
        OPENCODE_KITCHEN_HOME: kitchenHome,
      },
      stdio: ["ignore", "pipe", "pipe"],
    })
    proc.stdout.on("data", (chunk) => logs.push(String(chunk)))
    proc.stderr.on("data", (chunk) => logs.push(String(chunk)))

    try {
      const password = await waitForPassword(proc, logs)
      const dirQ = encodeURIComponent(realProjectDir)

      // Poll until escoffier plugin reaches active state
      let activePlugin = null
      const deadline = Date.now() + 12_000
      while (Date.now() < deadline) {
        const pluginsRes = await fetchJson(
          `http://127.0.0.1:${port}/api/plugin?directory=${dirQ}`,
          password,
          realProjectDir,
        )
        activePlugin = (pluginsRes.data || []).find((p) => p.id === "escoffier" && p.state?.status === "active")
        if (activePlugin) break
        await new Promise((r) => setTimeout(r, 250))
      }

      assert.ok(activePlugin, `escoffier plugin failed to activate. Logs:\n${logs.join("").slice(-1500)}`)

      // Verify head-chef and sous-chef agents registered with deny-all baseline + exact exceptions
      const agentsRes = await fetchJson(
        `http://127.0.0.1:${port}/api/agent?directory=${dirQ}`,
        password,
        realProjectDir,
      )
      const head = (agentsRes.data || []).find((a) => a.id === "head-chef")
      const sous = (agentsRes.data || []).find((a) => a.id === "sous-chef")
      assert.ok(head, "head-chef agent must be registered")
      assert.ok(sous, "sous-chef agent must be registered")
      assert.equal(head.mode, "primary")
      assert.equal(sous.mode, "subagent")

      // Verify leading deny-all and zero allow rules after deny-all for sous-chef
      const sousDenyIdx = sous.permissions.findLastIndex(
        (r) => r.action === "*" && r.resource === "*" && r.effect === "deny",
      )
      assert.ok(sousDenyIdx >= 0, "sous-chef must have deny-all rule")
      const sousAfterDeny = sous.permissions.slice(sousDenyIdx + 1).filter((r) => r.effect !== "deny")
      assert.equal(sousAfterDeny.length, 0, "sous-chef must have ZERO allow exceptions")

      // Verify head-chef allows ONLY exact 15 pass tools + subagent:sous-chef after deny-all
      const headDenyIdx = head.permissions.findLastIndex(
        (r) => r.action === "*" && r.resource === "*" && r.effect === "deny",
      )
      assert.ok(headDenyIdx >= 0, "head-chef must have deny-all rule")
      const headAllowed = head.permissions
        .slice(headDenyIdx + 1)
        .filter((r) => r.effect === "allow")
        .map((r) => `${r.action}:${r.resource}`)
        .sort()
      assert.deepEqual(headAllowed, [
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

      // Verify Pass SQLite DB was created strictly inside isolated kitchenHome
      assert.equal(
        fs.existsSync(path.join(kitchenHome, "escoffier", "home", "pass.sqlite")),
        true,
        "pass.sqlite must be initialized inside isolated private profile dir",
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
