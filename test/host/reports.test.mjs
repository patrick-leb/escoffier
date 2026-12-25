import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import { MAX_SUMMARY_LEN } from "../../src/host/constants.js"
import { start } from "../../src/host/index.js"
import { openPass } from "../../src/pass/index.js"
import * as product from "../../src/product/index.js"
import * as service from "../../src/service/index.js"
import { createDemoManifest, createFakeCtx, makeTempSandbox, writePrivatePolicy, writeStationManifest } from "./helpers.mjs"

for (const outcome of ["done", "failed"]) test(`${outcome} reports are refused when too long, survive every finish path at maximum size, and read back whole`, async () => {
  const sb = makeTempSandbox("escoffier-reports-")
  let pass, cleanup
  try {
    const repo = path.join(sb.base, "demo")
    fs.mkdirSync(repo, { recursive: true })
    writeStationManifest(repo, ".opencode/stations/demo.json", createDemoManifest("demo", repo, { maxConcurrentWorktrees: 8 }))
    writePrivatePolicy(sb.kitchenHome, "home", {
      version: 1, profile: "home", headRoot: repo, mode: "auto", memory: false,
      locations: [{ root: repo, stations: [
        { id: "demo", manifest: ".opencode/stations/demo.json", forgeRepo: "example/demo", jiraSite: null, legacy: {} },
      ] }],
      jobs: [], catalog: [], jiraReadTools: [], slack: { enabled: false, team: null, channels: [] },
    })
    pass = await openPass({ file: path.join(sb.kitchenHome, "escoffier", "home", "pass.sqlite"), profile: "home" })
    let t = 1_700_000_000_000
    const ctx = createFakeCtx({ directory: repo, options: { profile: "home", stations: [".opencode/stations/demo.json"] } })
    // The largest ref the tool accepts travels with the largest summary.
    const ref = { forge: "github", repo: "\u0001".repeat(200), number: 1, base: "\u0001".repeat(128), head: "a".repeat(64) }
    const report = (sessionID, taskId, summary) => ctx.__test.invokeTool(
      "pass_report", { taskId, summary, ref, ...(outcome === "done" ? { outcome } : { outcome, noRetryReason: "external" }) }, { agent: "chef-de-partie", sessionID })

    const biggest = {
      n1: "漢".repeat(MAX_SUMMARY_LEN), // finished normally
      n2: "\"\n".repeat(MAX_SUMMARY_LEN / 2 - 1) + "ok", // reported before the prompt settled, then replayed
      n3: "\ud800".repeat(MAX_SUMMARY_LEN), // reported, then the prompt call failed, then resolved
    }
    const prompt = ctx.session.prompt
    ctx.session.prompt = async (input) => {
      const { nodeId } = input.metadata
      const receipt = await prompt(input)
      if (nodeId === "n1") return receipt
      const early = await report(input.sessionID, input.metadata.escoffierDispatchId, biggest[nodeId])
      assert.equal(early.earlyTerminal, true, JSON.stringify(early))
      if (nodeId === "n3") throw new Error("lost receipt")
      return receipt
    }
    cleanup = await start(ctx, {
      pass, service, product, now: () => (t += 100), kitchenHome: sb.kitchenHome, disableTimer: true, disableEventLoop: true,
    })
    const nodes = Object.keys(biggest).map((id) => ({ id, station: "demo", source: `direct:o1:${id}`, after: [], brief: "Audit" }))
    assert.ok((await pass.apply({ type: "submit", id: "submit:o1", now: t, order: { id: "o1", nodes } })).ok)
    for (let i = 0; i < 6; i++) await cleanup.controller.worker.tick()

    const { sessionID } = ctx.__test.prompts.find((p) => p.metadata.nodeId === "n1")
    const refused = await report(sessionID, "dispatch:o1:n1", "x".repeat(MAX_SUMMARY_LEN + 1))
    assert.deepEqual([refused.ok, refused.reason, refused.limit, refused.length], [false, "summary_too_long", MAX_SUMMARY_LEN, MAX_SUMMARY_LEN + 1])
    assert.ok(refused.nextAction.includes(String(MAX_SUMMARY_LEN)))
    assert.equal((await pass.read()).records.some((r) => r.space === "delivery" && r.key === "dispatch:o1:n1"), false)
    const accepted = await report(sessionID, "dispatch:o1:n1", biggest.n1)
    assert.equal(accepted.finished, true, JSON.stringify(accepted))
    for (let i = 0; i < 3; i++) await cleanup.controller.worker.tick()

    const snap = await pass.read()
    for (const [id, text] of Object.entries(biggest)) {
      const task = snap.tasks.find((x) => x.id === `dispatch:o1:${id}`)
      assert.equal(task.state, outcome, id)
      if (outcome === "failed") assert.equal(task.result.noRetryReason, "external")
      assert.equal(task.result.summary, text.toWellFormed(), id)
    }

    const status = (input) => ctx.__test.tools.get("pass_status").execute(input, { agent: "head-chef", sessionID: "head-1" })
    for (const input of [{}, { orderId: "o1" }]) {
      const res = await status(input)
      const body = JSON.parse(res.content)
      assert.ok(Buffer.byteLength(res.content) < 8_000)
      assert.equal(res.metadata, undefined)
      assert.deepEqual(body.tasks.map((x) => x.report.summaryLength), [MAX_SUMMARY_LEN, MAX_SUMMARY_LEN, MAX_SUMMARY_LEN])
      assert.match(body.nextAction, input.orderId ? /orderId and nodeId/ : /orderId to read/)
    }
    for (const [nodeId, text] of Object.entries(biggest)) {
      const res = await status({ orderId: "o1", nodeId })
      const { tasks } = JSON.parse(res.content)
      assert.deepEqual(tasks.map((x) => x.report.summary), [text.toWellFormed()])
      // Without this flag OpenCode would cut the result at 50 KB.
      assert.equal(res.metadata.truncated, false)
    }
    assert.equal(JSON.parse((await status({ nodeId: "n1" })).content).reason, "invalid_node_id")
    assert.match(JSON.stringify(ctx.__test.tools.get("pass_report").input), new RegExp(`at most ${MAX_SUMMARY_LEN} characters`))
  } finally {
    await cleanup?.()
    await pass?.close()
    sb.cleanup()
  }
})
