import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import fs from "node:fs"
import net from "node:net"
import path from "node:path"
import test from "node:test"
import { activeEscoffier, hasNative, nativeFixture } from "../native-smoke.mjs"
import { fileURLToPath } from "node:url"
import { createDemoManifest, writePrivatePolicy, writeStationManifest } from "../host/helpers.mjs"

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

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
  "Native OpenCode 2.5.1 host smoke: loads opencode-escoffier in isolated HOME/XDG, verifies head-chef isolation",
  { skip: !hasNative(/\bv?2\.5\.1\b/), timeout: 30_000 },
  async () => {
    const { base, project: realProjectDir, kitchenHome, config, launchEnv } = nativeFixture()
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

    // Configure external opencode.json pointing at the package root
    fs.writeFileSync(
      config,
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
      env: launchEnv(PKG_ROOT),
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
        activePlugin = activeEscoffier(pluginsRes.data || [], PKG_ROOT)
        if (activePlugin) break
        await new Promise((r) => setTimeout(r, 250))
      }

      assert.ok(activePlugin, `escoffier plugin failed to activate. Logs:\n${logs.join("").slice(-1500)}`)

      // Verify head-chef agent registered with deny-all baseline + exact exceptions
      const agentsRes = await fetchJson(
        `http://127.0.0.1:${port}/api/agent?directory=${dirQ}`,
        password,
        realProjectDir,
      )
      const head = (agentsRes.data || []).find((a) => a.id === "head-chef")
      assert.ok(head, "head-chef agent must be registered")
      assert.equal(head.mode, "primary")

      // Verify head-chef allows ONLY exact 8 pass tools after deny-all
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
        "pass_plan:*",
        "pass_recover:*",
        "pass_register_project:*",
        "pass_schedule:*",
        "pass_settings:*",
        "pass_status:*",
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
