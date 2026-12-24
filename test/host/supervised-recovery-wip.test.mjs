import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import { HEAD_AGENT_ID, STATION_AGENT_ID } from "../../src/host/constants.js"
import { start } from "../../src/host/index.js"
import { NOTIFY_SPACE } from "../../src/host/notifications.js"
import { ensureSupervisorBinding, followThroughTick } from "../../src/host/supervisor.js"
import { openPass } from "../../src/pass/index.js"
import * as product from "../../src/product/index.js"
import * as service from "../../src/service/index.js"
import {
  createDemoManifest,
  createFakeCtx,
  makeTempSandbox,
  writePrivatePolicy,
  writeStationManifest,
} from "./helpers.mjs"

test("full-WIP station recovers a stuck node through the supervisor without deadlocking or consuming a worktree slot", async (t) => {
  const sb = makeTempSandbox("escoffier-sup-wip-")
  const repo = path.join(fs.realpathSync(sb.base), "demo")
  fs.mkdirSync(repo, { recursive: true })
  writeStationManifest(
    repo,
    ".opencode/stations/demo.json",
    createDemoManifest("demo", repo, { maxConcurrentWorktrees: 2 }),
  )
  writePrivatePolicy(sb.kitchenHome, "home", {
    version: 1,
    profile: "home",
    headRoot: repo,
    mode: "auto",
    memory: false,
    locations: [
      {
        root: repo,
        stations: [
          { id: "demo", manifest: ".opencode/stations/demo.json", forgeRepo: "example/demo", jiraSite: null, legacy: {} },
        ],
      },
    ],
    jobs: [],
    catalog: [],
    jiraReadTools: [],
    slack: { enabled: false, team: null, channels: [] },
  })
  const pass = await openPass({ file: path.join(sb.kitchenHome, "escoffier", "home", "pass.sqlite"), profile: "home" })
  const clock = { t: 1_700_000_000_000 }
  const now = () => (clock.t += 10)
  const ctx = createFakeCtx({ directory: repo, options: { profile: "home" } })
  const cleanup = await start(ctx, {
    pass,
    service,
    product,
    now,
    kitchenHome: sb.kitchenHome,
    disableTimer: true,
    disableEventLoop: true,
  })
  t.after(async () => {
    await cleanup()
    await pass.close()
    sb.cleanup()
  })

  const { worker, state } = cleanup.controller
  const stationReg = state.policy.stationsById.get("demo")
  const head = await ctx.session.create({ title: "Head Chef", location: { directory: repo } })
  await ctx.session.switchAgent({ sessionID: head.id, agent: HEAD_AGENT_ID })

  // Bind persistent supervisor first: must consume zero WIP slots.
  const sup = await ensureSupervisorBinding({
    ctx,
    pass,
    stationReg,
    profile: "home",
    policy: state.policy,
    workerId: "w1",
    now,
  })
  assert.equal(sup.ok, true)

  // Submit 3 orders on a 2-slot station: o1 and o2 fill WIP, o3 waits.
  for (const id of ["o1", "o2", "o3"]) {
    const plan = await ctx.__test.invokeTool(
      "pass_plan",
      { order: { id, nodes: [{ id: "n1", station: "demo", source: `direct:${id}:n1`, after: [], brief: `Work ${id}` }] } },
      { agent: HEAD_AGENT_ID, sessionID: head.id },
    )
    assert.equal(plan.ok, true)
    const disp = await ctx.__test.invokeTool(
      "pass_dispatch",
      { proposalId: plan.proposalId },
      { agent: HEAD_AGENT_ID, sessionID: head.id },
    )
    assert.equal(disp.ok, true)
  }
  await worker.tick()

  const snap0 = await pass.read()
  const stateOf = (snap, id) => snap.orders.find((o) => o.id === id).nodes[0]
  assert.equal(stateOf(snap0, "o1").state, "reserved")
  assert.equal(stateOf(snap0, "o2").state, "reserved")
  assert.equal(stateOf(snap0, "o3").state, "waiting", "WIP must be completely full at 2/2")

  const p1 = ctx.__test.prompts.find((p) => p.metadata.orderId === "o1")
  const p2 = ctx.__test.prompts.find((p) => p.metadata.orderId === "o2")
  assert.ok(p1 && p2)
  assert.notEqual(p1.sessionID, p2.sessionID)
  assert.notEqual(p1.sessionID, sup.sessionID)
  assert.notEqual(p2.sessionID, sup.sessionID)

  // Only o1 is stuck (o2 is actively making progress).
  ctx.__test.running.add(p1.sessionID).add(p2.sessionID)
  const readActivity = async ({ sessionID }) =>
    sessionID === p1.sessionID ? { lastAt: clock.t - 2 * 60 * 60_000 } : { lastAt: clock.t }

  const tickFollow = () => followThroughTick({ ctx, pass, state, worker, now, deps: {}, cooldownMs: 0, readActivity })

  assert.equal((await tickFollow()).nudged, 1)
  assert.equal((await tickFollow()).nudged, 1)
  assert.equal((await tickFollow()).notified, 1)
  const supNotify = (await pass.read()).records.find(
    (r) => r.space === NOTIFY_SPACE && r.data.recipient === "supervisor" && r.data.orderId === "o1",
  )
  assert.ok(supNotify)

  // Supervisor recovers o1 while station is at 2/2 WIP without deadlocking or touching o2.
  const rec = await tickFollow()
  assert.equal(rec.recovered, 1)
  assert.deepEqual(ctx.__test.interrupts, [p1.sessionID], "must interrupt only stuck o1, never active o2")

  await worker.tick()
  const snap1 = await pass.read()
  assert.equal(stateOf(snap1, "o1").state, "reserved")
  assert.equal(stateOf(snap1, "o1").attempt, 2)
  assert.equal(stateOf(snap1, "o2").state, "reserved")
  assert.equal(stateOf(snap1, "o3").state, "waiting", "recovered o1 keeps its slot; supervisor used 0 slots")

  // Both o1's retry and o2 can finish cleanly, freeing slots for o3.
  const p1Retry = ctx.__test.prompts.find((p) => p.metadata.escoffierDispatchId === "dispatch:o1:n1#2")
  assert.ok(p1Retry)
  assert.equal(
    (await ctx.__test.invokeTool("pass_report", { taskId: "dispatch:o1:n1#2", outcome: "done", summary: "ok", ref: null }, {
      agent: STATION_AGENT_ID,
      sessionID: p1Retry.sessionID,
    })).ok,
    true,
  )
  assert.equal(
    (await ctx.__test.invokeTool("pass_report", { taskId: "dispatch:o2:n1", outcome: "done", summary: "ok", ref: null }, {
      agent: STATION_AGENT_ID,
      sessionID: p2.sessionID,
    })).ok,
    true,
  )
  await worker.tick()

  const snap2 = await pass.read()
  assert.equal(stateOf(snap2, "o1").state, "done")
  assert.equal(stateOf(snap2, "o2").state, "done")
  assert.equal(stateOf(snap2, "o3").state, "reserved", "o3 advances once WIP frees")
})
