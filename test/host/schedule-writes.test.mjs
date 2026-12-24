import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import { openPass } from "../../src/pass/index.js"
import * as service from "../../src/service/index.js"
import { start } from "../../src/host/index.js"
import { createDemoManifest, createFakeCtx, makeTempSandbox, writePrivatePolicy, writeStationManifest } from "./helpers.mjs"

const HOUR = 3_600_000

// `tick` present is the shipped path; without it the worker falls back to `due`.
for (const [name, svc] of [["service.tick", service], ["service.due", { due: service.due }]]) {
  test(`idle ticks write nothing, slots still run once, edits never back-run (${name})`, async () => {
    const sb = makeTempSandbox()
    let pass = null
    let cleanup = null
    try {
      const root = path.join(sb.base, "repo")
      const manifest = ".opencode/stations/demo.json"
      fs.mkdirSync(root)
      writeStationManifest(root, manifest, createDemoManifest("demo", root))
      const job = { id: "daily", kind: "deterministic", cron: "0 8 * * *", zone: "UTC", paused: false, catchupMs: 24 * HOUR }
      writePrivatePolicy(sb.kitchenHome, "home", {
        version: 1, profile: "home", headRoot: root, mode: "observe", memory: false,
        locations: [{ root, stations: [{ id: "demo", manifest, forgeRepo: "example/demo", jiraSite: null, legacy: {} }] }],
        jobs: [{ root, stations: ["demo"], job }], catalog: [], jiraReadTools: [],
        slack: { enabled: false, team: null, channels: [] },
      })
      let t = Date.parse("2026-01-05T09:00:00Z")
      let runs = 0
      pass = await openPass({ file: path.join(sb.kitchenHome, "escoffier", "home", "pass.sqlite"), profile: "home" })
      cleanup = await start(createFakeCtx({ directory: root, options: { profile: "home" } }), {
        pass, service: svc, now: () => t, kitchenHome: sb.kitchenHome, disableTimer: true, disableEventLoop: true,
        jobHandlers: { daily: async () => { runs++; return {} } },
      })
      const { worker, state } = cleanup.controller
      const at = async (iso) => { t = Date.parse(iso); await worker.tick() }
      const events = async () => (await pass.read()).events.length

      await worker.tick()
      await at("2026-01-05T09:01:00Z")
      const before = await events()
      for (let i = 0; i < 20; i++) { t += HOUR; await worker.tick() }
      assert.equal(await events(), before, "idle ticks must not grow the ledger")
      assert.equal(runs, 0)

      await at("2026-01-06T08:00:15Z")
      await at("2026-01-06T08:00:30Z")
      assert.equal(runs, 1)

      // 08:30 has already passed today and the saved cursor predates it.
      await at("2026-01-06T12:00:00Z")
      state.policy.localJobs[0].job = { ...job, cron: "30 8 * * *" }
      await at("2026-01-06T12:01:00Z")
      assert.equal(runs, 1, "an edited schedule must not run a slot from before the edit")
      await at("2026-01-07T08:30:15Z")
      assert.equal(runs, 2)
    } finally {
      await cleanup?.()
      await pass?.close()
      sb.cleanup()
    }
  })
}
