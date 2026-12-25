import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import { assertBacklogGhCommand, checkBacklogSetting, MAX_BACKLOG_MIN_AGE_MS } from "../../src/host/backlog.js"
import { HEAD_AGENT_ID } from "../../src/host/constants.js"
import { start } from "../../src/host/index.js"
import { readSettingsFile } from "../../src/host/settings.js"
import { openPass } from "../../src/pass/index.js"
import * as product from "../../src/product/index.js"
import * as service from "../../src/service/index.js"
import { createDemoManifest, createFakeCtx, makeTempSandbox, writePrivatePolicy, writeStationManifest } from "./helpers.mjs"

const REPO = "example/shop"
const JOB = "shop-backlog"
const NOW = Date.parse("2026-12-24T12:00:00Z")

const issue = (number, day, labels = []) => ({
  number, repository_url: `https://api.github.com/repos/${REPO}`, state: "open", title: "t", body: "b",
  assignee: null, assignees: [], labels: labels.map((name) => ({ name })),
  created_at: `2026-12-${day}T00:00:00Z`, updated_at: `2026-12-${day}T00:00:00Z`,
})

async function kitchen(t, { backlog, folder = [{ name: "10.json" }, { name: "README.md" }] } = {}) {
  const sb = makeTempSandbox("escoffier-backlog-setting-")
  const repo = path.join(fs.realpathSync(sb.base), "shop")
  fs.mkdirSync(repo)
  writeStationManifest(repo, ".opencode/stations/shop.json", createDemoManifest("shop", repo, { profile: "home" }))
  const { dir } = writePrivatePolicy(sb.kitchenHome, "home", {
    version: 1, profile: "home", headRoot: repo, mode: "auto", memory: false, catalog: [], jiraReadTools: [],
    locations: [{ root: repo, stations: [{ id: "shop", manifest: ".opencode/stations/shop.json", forgeRepo: REPO, jiraSite: null, legacy: {} }] }],
    jobs: [{ root: repo, stations: ["shop"], job: { id: JOB, kind: "deterministic", cron: "0 0 1 1 *", zone: "UTC", paused: false, catchupMs: 0 } }],
    slack: { enabled: false, team: null, channels: [] },
  })
  if (backlog) fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ backlog: { [JOB]: backlog } }), { mode: 0o600 })
  const pass = await openPass({ file: path.join(dir, "pass.sqlite"), profile: "home" })
  let clock = NOW
  const issues = [issue(10, "01"), issue(20, "02", ["wontfix"]), issue(30, "03")]
  const ctx = createFakeCtx({ directory: repo, options: { profile: "home" } })
  const cleanup = await start(ctx, {
    pass, service, product, providers: {}, now: () => (clock += 10), kitchenHome: sb.kitchenHome, disableTimer: true, disableEventLoop: true,
    async backlogGh(args) {
      assertBacklogGhCommand(args, REPO)
      const endpoint = args[5].slice(`repos/${REPO}/`.length)
      if (endpoint === "contents/docs/review") {
        if (folder instanceof Error) throw folder
        return folder
      }
      if (endpoint.startsWith("issues?")) return issues
      const one = /^issues\/(\d+)$/.exec(endpoint)
      return one ? issues.find((i) => i.number === Number(one[1])) : []
    },
  })
  t.after(async () => {
    await cleanup()
    await pass.close()
    sb.cleanup()
  })
  const head = await ctx.session.create({ title: "Head", location: { directory: repo } })
  await ctx.session.switchAgent({ sessionID: head.id, agent: HEAD_AGENT_ID })
  let runs = 0
  return {
    pass,
    settings: () => readSettingsFile({ profile: "home", kitchenHome: sb.kitchenHome }).settings,
    set: (changes) => ctx.__test.invokeTool("pass_settings", { action: "apply", changes }, { agent: HEAD_AGENT_ID, sessionID: head.id }),
    localJobs: () => cleanup.controller.state.policy.localJobs.length,
    async run() {
      const id = `job:t${++runs}`
      await pass.apply({ type: "enqueue", id: `enq:${id}`, now: (clock += 10), taskId: id, kind: "job", target: JOB, payload: { runId: `r${runs}` }, due: clock })
      await cleanup.controller.worker.tick()
      const snap = await pass.read()
      return { orders: snap.orders, last: snap.records.find((r) => r.space === "backlog_history")?.data.entries.at(-1) }
    },
  }
}

const SETTING = { dryRun: true, skipLabels: ["wontfix"], holdFolder: "docs/review" }

test("a dry run set in the settings records the ticket it would take and orders nothing; dryRun false orders it at once", async (t) => {
  const k = await kitchen(t, { backlog: SETTING })
  const dry = await k.run()
  assert.equal(dry.last.status, "would_dispatch")
  assert.equal(dry.last.issueNumber, 30, "10 waits in the folder, 20 has a skipped label")
  assert.equal(dry.last.skips.suppressed, 1)
  assert.equal(dry.last.skips.label, 1)
  assert.deepEqual(dry.orders, [])

  assert.equal((await k.set({ instructions: { cooks: "Be brief" } })).ok, true)
  assert.deepEqual(k.settings().backlog[JOB], SETTING, "another setting must not remove it")

  const live = await k.set({ backlog: { [JOB]: { ...SETTING, dryRun: false } } })
  assert.equal(live.settings.backlog[JOB].dryRun, false)
  const real = await k.run()
  assert.equal(real.last.status, "dispatched")
  assert.deepEqual(real.orders.map((o) => o.nodes[0].source), [`github:${REPO}#30`])
})

test("nothing is taken when the folder with waiting tickets cannot be read in full", async (t) => {
  const gone = Object.assign(new Error("gh: Not Found (HTTP 404)"), { status: 404 })
  for (const folder of [gone, { name: "a-file" }, Array.from({ length: 1000 }, (_, i) => ({ name: `${i + 500}.json` }))]) {
    const k = await kitchen(t, { backlog: { ...SETTING, dryRun: false }, folder })
    const { orders, last } = await k.run()
    assert.equal(last.status, "error")
    assert.deepEqual(orders, [])
  }
})

test("a job without the setting is not run, and bad settings are refused", async (t) => {
  const k = await kitchen(t)
  assert.equal(k.localJobs(), 0)
  assert.equal((await k.set({ backlog: { other: SETTING } })).reason, "unregistered_job")
  assert.equal((await k.set({ backlog: { [JOB]: {} } })).ok, false)
  assert.equal((await k.set({ backlog: { [JOB]: SETTING } })).ok, true)
  assert.equal((await k.set({ backlog: { [JOB]: null } })).ok, true)
  assert.deepEqual(k.settings().backlog, {})

  for (const holdFolder of ["../x", "/etc", "a/../b", "a//b", "a?ref=b", "a b", "", ".."]) {
    assert.equal(checkBacklogSetting({ dryRun: true, holdFolder }), "invalid_backlog_hold_folder", holdFolder)
    assert.throws(() => assertBacklogGhCommand(["api", "--hostname", "github.com", "--method", "GET", `repos/${REPO}/contents/${holdFolder}`], REPO), holdFolder)
  }
  assert.equal(checkBacklogSetting({ dryRun: true, skipLabels: [""] }), "invalid_backlog_skip_labels")
  assert.equal(checkBacklogSetting({ skipLabels: [] }), "invalid_backlog_setting")

  for (const minAgeMs of [-1, 1.5, MAX_BACKLOG_MIN_AGE_MS + 1, "0"]) {
    assert.equal(checkBacklogSetting({ dryRun: true, minAgeMs }), "invalid_backlog_min_age")
  }
  assert.equal(checkBacklogSetting({ dryRun: true, order: "newest" }), "invalid_backlog_order")
  assert.equal(checkBacklogSetting({ dryRun: true, priorityLabels: [""] }), "invalid_backlog_priority_labels")
  assert.equal(checkBacklogSetting({ dryRun: true, priorityLabels: "P0" }), "invalid_backlog_priority_labels")
  assert.equal(
    checkBacklogSetting({ dryRun: true, priorityLabels: Array.from({ length: 21 }, (_, i) => `P${i}`) }),
    "invalid_backlog_priority_labels",
  )
  for (const milestone of ["", "   ", "a".repeat(257), "Wave\n1", 123]) {
    assert.equal(checkBacklogSetting({ dryRun: true, milestone }), "invalid_backlog_milestone")
  }
  for (const maxConcurrent of [0, -1, 17, 1.5, "2", null]) {
    assert.equal(checkBacklogSetting({ dryRun: true, maxConcurrent }), "invalid_backlog_max_concurrent", String(maxConcurrent))
  }
  assert.equal(
    checkBacklogSetting({
      dryRun: false,
      minAgeMs: 0,
      order: "milestone",
      priorityLabels: ["P0", "P1"],
      milestone: "Wave 1",
      maxConcurrent: 4,
    }),
    null,
  )
})

test("pass_settings persists and applies minAgeMs, order, priorityLabels, milestone, and maxConcurrent live", async (t) => {
  const k = await kitchen(t, { backlog: { dryRun: false, minAgeMs: 0, order: "milestone", priorityLabels: ["P0", "P1"], milestone: "Wave 1", maxConcurrent: 2 } })
  assert.equal(k.settings().backlog[JOB].minAgeMs, 0)
  assert.equal(k.settings().backlog[JOB].order, "milestone")
  assert.deepEqual(k.settings().backlog[JOB].priorityLabels, ["P0", "P1"])
  assert.equal(k.settings().backlog[JOB].milestone, "Wave 1")
  assert.equal(k.settings().backlog[JOB].maxConcurrent, 2)

  const updated = await k.set({
    backlog: {
      [JOB]: {
        dryRun: false,
        minAgeMs: 60_000,
        order: "priority",
        priorityLabels: ["P0"],
        milestone: null,
        maxConcurrent: 3,
      },
    },
  })
  assert.equal(updated.ok, true)
  assert.equal(k.settings().backlog[JOB].minAgeMs, 60_000)
  assert.equal(k.settings().backlog[JOB].order, "priority")
  assert.deepEqual(k.settings().backlog[JOB].priorityLabels, ["P0"])
  assert.equal(k.settings().backlog[JOB].milestone, null)
  assert.equal(k.settings().backlog[JOB].maxConcurrent, 3)
})
