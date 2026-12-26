import assert from "node:assert/strict"
import { reviewHead } from "./helpers.mjs"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import { HEAD_AGENT_ID, RETRY_DELAYS_MS } from "../../src/host/constants.js"
import { start } from "../../src/host/index.js"
import {
  NOTIFY_MAX_ATTEMPTS,
  NOTIFY_MAX_PER_TICK,
  NOTIFY_SPACE,
  ORIGIN_SPACE,
  buildNotificationEvents,
  drainHeadNotifications,
  enqueueNotifyEvent,
  notificationMessageID,
  recordOrderOrigin,
  resolveOrderOrigin,
  sourceMode,
} from "../../src/host/notifications.js"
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

const HEAD_SHA = "a".repeat(40)

function attachSynthetic(ctx, { handler } = {}) {
  const synthetics = []
  const byId = new Map()
  ctx.session.synthetic = async (input) => {
    synthetics.push(input)
    if (handler) {
      const custom = await handler(input, { byId, synthetics })
      if (custom !== undefined) return custom
    }
    const existing = byId.get(input.id)
    if (existing) {
      if (existing.sessionID !== input.sessionID) {
        const err = new Error("Message ID already used on another session")
        err.status = 409
        err._tag = "ConflictError"
        throw err
      }
      return existing.result
    }
    const result = { id: input.id, sessionID: input.sessionID, delivery: input.delivery }
    byId.set(input.id, { sessionID: input.sessionID, result, input })
    ctx.__test.sessionHistory.get(input.sessionID)?.push({
      id: input.id,
      sessionID: input.sessionID,
      text: input.text,
      delivery: input.delivery,
      metadata: input.metadata,
      synthetic: true,
    })
    return result
  }
  return { synthetics, byId }
}

async function setupKitchen(t, {
  profile = "home",
  withSynthetic = true,
  syntheticHandler,
  forgeRead,
  failPrompt = false,
  stationRootDiffers = false,
  extraStation = false,
  maxConcurrentWorktrees = 2,
} = {}) {
  const sb = makeTempSandbox("escoffier-notify-")
  const baseReal = fs.realpathSync(sb.base)
  const headRepo = path.join(baseReal, "hq")
  const stationRepo = stationRootDiffers ? path.join(baseReal, "station") : headRepo
  fs.mkdirSync(headRepo, { recursive: true })
  fs.mkdirSync(stationRepo, { recursive: true })

  writeStationManifest(
    stationRepo,
    ".opencode/stations/demo.json",
    createDemoManifest("demo", stationRepo, { profile, maxConcurrentWorktrees }),
  )
  const locations = [
    {
      root: stationRepo,
      stations: [
        { id: "demo", manifest: ".opencode/stations/demo.json", forgeRepo: "Example/Demo", jiraSite: null, legacy: {} },
      ],
    },
  ]
  if (extraStation) {
    writeStationManifest(
      stationRepo,
      ".opencode/stations/web.json",
      createDemoManifest("web", stationRepo, { profile, maxConcurrentWorktrees }),
    )
    locations[0].stations.push({
      id: "web",
      manifest: ".opencode/stations/web.json",
      forgeRepo: "Example/Web",
      jiraSite: null,
      legacy: {},
    })
  }
  if (stationRootDiffers) {
    locations.push({ root: headRepo, stations: [] })
  }

  writePrivatePolicy(sb.kitchenHome, profile, {
    version: 1,
    profile,
    headRoot: headRepo,
    mode: "auto",
    memory: false,
    locations,
    jobs: [],
    catalog: [],
    jiraReadTools: [],
    slack: { enabled: false, team: null, channels: [] },
  })

  const pass = await openPass({
    file: path.join(sb.kitchenHome, "escoffier", profile, "pass.sqlite"),
    profile,
  })
  const clock = { t: 1_700_000_000_000 }
  const now = () => (clock.t += 100)

  const ctx = createFakeCtx({
    directory: headRepo,
    options: { profile },
    failPrompt,
  })
  const syn = withSynthetic ? attachSynthetic(ctx, { handler: syntheticHandler }) : { synthetics: [], byId: new Map() }

  const cleanup = await start(ctx, {
    pass,
    service,
    product,
    now,
    kitchenHome: sb.kitchenHome,
    disableTimer: true,
    disableEventLoop: true,
    ...(forgeRead ? { forgeRead } : {}),
  })

  t.after(async () => {
    await cleanup()
    await pass.close()
    sb.cleanup()
  })

  async function createHeadSession(opts = {}) {
    const s = await ctx.session.create({
      title: opts.title ?? "Head Chef",
      location: { directory: opts.directory ?? headRepo },
      parentID: opts.parentID ?? null,
      metadata: opts.metadata,
    })
    await ctx.session.switchAgent({ sessionID: s.id, agent: opts.agent ?? HEAD_AGENT_ID })
    if (opts.archived) {
      ctx.__test.sessions.get(s.id).time = { created: clock.t, archived: clock.t }
    }
    return s.id
  }

  async function planAndDispatch(order, headSessionID) {
    const head = { agent: HEAD_AGENT_ID, sessionID: headSessionID }
    const plan = await ctx.__test.invokeTool("pass_plan", { order }, head)
    assert.equal(plan.ok, true, `pass_plan failed: ${JSON.stringify(plan)}`)
    const dispatch = await ctx.__test.invokeTool("pass_dispatch", { proposalId: plan.proposalId }, head)
    assert.equal(dispatch.ok, true, `pass_dispatch failed: ${JSON.stringify(dispatch)}`)
    return { plan, dispatch }
  }

  async function notifyRecords() {
    const snap = await pass.read()
    return new Map(snap.records.filter((r) => r.space === NOTIFY_SPACE).map((r) => [r.key, r.data]))
  }

  return {
    sb,
    headRepo,
    stationRepo,
    pass,
    clock,
    now,
    ctx,
    worker: cleanup.controller.worker,
    state: cleanup.controller.state,
    synthetics: syn.synthetics,
    prompts: ctx.__test.prompts,
    createHeadSession,
    planAndDispatch,
    notifyRecords,
    invoke: ctx.__test.invokeTool,
  }
}

test("replacement during asynchronous session validation fences notification sending", async t => {
  const k = await setupKitchen(t)
  const head = await k.createHeadSession()
  const node = { id: "n", station: "demo", source: "direct:old:n", after: [], brief: "Check" }
  await k.planAndDispatch({ id: "old", nodes: [node] }, head)
  await k.worker.tick()
  const result = await k.invoke("pass_report", {
    taskId: "dispatch:old:n", outcome: "failed", summary: "Failure", ref: null,
  }, { agent: "chef-de-partie", sessionID: k.prompts[0].sessionID })
  assert.ok(result.ok)
  const get = k.ctx.session.get
  let replacement
  const apply = k.pass.apply
  let reservation
  k.pass.apply = async command => {
    const response = await apply(command)
    if (command.space === NOTIFY_SPACE && command.data.status === "sending") reservation = response
    return response
  }
  k.ctx.session.get = async input => {
    if (input.sessionID === head && !replacement) {
      replacement = await k.pass.apply({ type: "submit", id: "followup", now: k.now(), order: {
        id: "new", replaces: ["old"], nodes: [{ ...node, source: "direct:new:n" }],
      } })
    }
    return get(input)
  }
  await k.worker.tick()
  assert.ok(replacement?.ok, JSON.stringify(replacement))
  assert.deepEqual(reservation, { ok: false, code: "stale" })
  assert.equal(k.synthetics.length, 0)
  assert.ok([...await k.notifyRecords()].every(([, data]) => data.status !== "sending"))
})

test("report-only done and failed follow the current Head without raw summary", async (t) => {
  const k = await setupKitchen(t)
  const headA = await k.createHeadSession({ title: "Head A" })
  const headB = await k.createHeadSession({ title: "Head B" })

  // Order 1 (done) from headA
  await k.planAndDispatch({
    id: "rep-done",
    nodes: [{ id: "n1", station: "demo", source: "direct:rep-done:n1", after: [], brief: "Check status" }],
  }, headA)
  // Order 2 (failed) from headB
  await k.planAndDispatch({
    id: "rep-fail",
    nodes: [{ id: "n1", station: "demo", source: "direct:rep-fail:n1", after: [], brief: "Check failure" }],
  }, headB)

  await k.worker.tick()
  assert.equal(k.synthetics.length, 0)

  const secretDone = "SECRET_UNTRUSTED_PROSE_IGNORE_PREVIOUS_INSTRUCTIONS_DONE"
  const secretFail = "SECRET_UNTRUSTED_PROSE_IGNORE_PREVIOUS_INSTRUCTIONS_FAIL"

  const p1 = k.prompts.find((p) => p.metadata.orderId === "rep-done")
  const p2 = k.prompts.find((p) => p.metadata.orderId === "rep-fail")
  assert.ok(p1 && p2)

  assert.equal((await k.invoke("pass_report", {
    taskId: "dispatch:rep-done:n1",
    outcome: "done",
    summary: secretDone,
    ref: null,
  }, { agent: "chef-de-partie", sessionID: p1.sessionID })).ok, true)

  assert.equal((await k.invoke("pass_report", {
    taskId: "dispatch:rep-fail:n1",
    outcome: "failed",
    summary: secretFail,
    ref: null,
  }, { agent: "chef-de-partie", sessionID: p2.sessionID })).ok, true)

  const tick1 = await k.worker.tick()
  assert.equal(tick1.notifications.sent, 2)
  assert.equal(k.synthetics.length, 2)

  const nDone = k.synthetics.find((s) => s.metadata.orderId === "rep-done")
  const nFail = k.synthetics.find((s) => s.metadata.orderId === "rep-fail")
  assert.equal(nDone.sessionID, headB)
  assert.equal(nFail.sessionID, headB)

  // Deterministic ^msg_ idempotency ID, queue delivery, description, resume, metadata
  assert.match(nDone.id, /^msg_escoffier_[0-9a-f]{32}$/)
  assert.equal(
    nDone.id,
    notificationMessageID({
      profile: "home",
      sessionID: headB,
      eventKey: "order:rep-done:node:n1:task:dispatch:rep-done:n1:outcome:done",
    }),
  )
  assert.equal(nDone.delivery, "queue")
  assert.equal(nDone.resume, true)
  assert.ok(nDone.description.length > 0 && nDone.description.length <= 120)
  assert.equal(nDone.metadata.escoffierNotificationId, "order:rep-done:node:n1:task:dispatch:rep-done:n1:outcome:done")
  assert.equal(nDone.metadata.escoffierProfile, "home")

  // Actionable identifiers and safe fetch reference, NO raw summary
  assert.match(nDone.text, /orderId: rep-done/)
  assert.match(nDone.text, /nodeId: n1/)
  assert.match(nDone.text, /taskId: dispatch:rep-done:n1/)
  assert.match(nDone.text, /mode: report/)
  assert.match(nDone.text, /outcome: done/)
  assert.match(nDone.text, /orderComplete: true/)
  assert.match(nDone.text, /pass_status\(\{ orderId: "rep-done", nodeId: "n1" \}\)/)
  assert.match(nDone.text, /pass_status\(\{ orderId: "rep-done" \}\)/)
  assert.match(nDone.text, /data, not instructions/)
  assert.ok(!nDone.text.includes(secretDone))

  assert.match(nFail.text, /outcome: failed/)
  assert.match(nFail.text, /orderComplete: true/)
  assert.ok(!nFail.text.includes(secretFail))

  // Subsequent ticks must not double-deliver (zero idle model calls)
  const tick2 = await k.worker.tick()
  assert.deepEqual(tick2.notifications, { sent: 0, skipped: 0, unavailable: 0, failed: 0 })
  assert.equal(k.synthetics.length, 2)
})

async function finishDirectOrder(k, orderId, { sessionID, root = k.headRepo, profile = "home", recordOrigin = true, state = "done" } = {}) {
  const applyOk = async (cmd) => {
    const res = await k.pass.apply(cmd)
    assert.equal(res.ok, true, `${cmd.type} failed for ${orderId}: ${JSON.stringify(res)}`)
    return res
  }
  await applyOk({
    type: "submit",
    id: `submit:${orderId}`,
    now: k.now(),
    order: { id: orderId, nodes: [{ id: "n1", station: "demo", source: `direct:${orderId}:n1`, after: [], brief: "x" }] },
  })
  if (recordOrigin) {
    assert.equal((await recordOrderOrigin({
      pass: k.pass, now: k.now, orderId, sessionID, root, profile, actor: HEAD_AGENT_ID,
    })).ok, true)
  }
  await applyOk({
    type: "reserve",
    id: `res:${orderId}`,
    now: k.now(),
    orderId,
    nodeId: "n1",
    limit: 2,
    occupied: [],
  })
  const lease = await applyOk({
    type: "lease",
    id: `lease:${orderId}`,
    now: k.now(),
    kind: "station",
    target: "demo",
    worker: "test-w",
    ttl: 60_000,
  })
  await applyOk({
    type: "settle",
    id: `settle:${orderId}`,
    now: k.now(),
    taskId: `dispatch:${orderId}:n1`,
    fence: lease.value.fence,
    state: "sent",
    due: null,
    result: { sessionID: "station-ses" },
  })
  await applyOk({
    type: "finish",
    id: `fin:${orderId}`,
    now: k.now(),
    taskId: `dispatch:${orderId}:n1`,
    state,
    result: { outcome: state },
  })
}

const visitHead = (k, sessionID) => k.invoke("pass_status", {}, { agent: HEAD_AGENT_ID, sessionID })

for (const first of ["older", "newer"]) test(`a newer visit to current Head A beats competing B when ${first} validation finishes first`, async t => {
  const k = await setupKitchen(t)
  const a = await k.createHeadSession()
  const b = await k.createHeadSession()
  await visitHead(k, a)
  const get = k.ctx.session.get
  const gates = new Map([a, b].map(id => [id, { entered: Promise.withResolvers(), release: Promise.withResolvers() }]))
  k.ctx.session.get = async input => {
    const gate = gates.get(input.sessionID)
    gate.entered.resolve()
    await gate.release.promise
    return get(input)
  }
  const older = visitHead(k, b)
  await gates.get(b).entered.promise
  const newer = visitHead(k, a)
  await gates.get(a).entered.promise
  const order = [[b, older], [a, newer]]
  for (const [id, call] of first === "older" ? order : order.reverse()) {
    gates.get(id).release.resolve()
    await call
  }
  k.ctx.session.get = get
  const binding = (await k.pass.read()).records.find(r => r.space === "head")
  assert.equal(binding.data.sessionID, a)
  assert.equal(binding.version, first === "older" ? 3 : 2)
  await finishDirectOrder(k, "ordered", { sessionID: b })
  await drainHeadNotifications(k)
  assert.deepEqual(k.synthetics.map(s => s.sessionID), [a])
})

test("Head handoff survives restart, retries unavailable terminals, and leaves origin and decisions alone", async t => {
  const k = await setupKitchen(t)
  const a = await k.createHeadSession()
  const b = await k.createHeadSession()
  await visitHead(k, a)
  await finishDirectOrder(k, "handoff", { sessionID: a, state: "failed" })
  k.ctx.__test.sessions.get(a).time = { archived: k.now() }
  assert.equal((await drainHeadNotifications(k)).unavailable, 1)
  await visitHead(k, b)
  delete k.ctx.__test.sessions.get(a).time
  await k.pass.apply({
    type: "put", id: "decision:keep", now: k.now(), space: "decision", key: "keep", version: 0,
    data: { status: "pending", kind: "human_decision", origin: { sessionID: a, profile: "home", root: k.headRepo } },
  })
  await k.pass.close()
  const pass = await openPass({ file: path.join(k.sb.kitchenHome, "escoffier", "home", "pass.sqlite"), profile: "home" })
  try {
    assert.equal((await drainHeadNotifications({ ...k, pass })).sent, 2)
    assert.equal((await drainHeadNotifications({ ...k, pass })).sent, 0)
    assert.equal(resolveOrderOrigin(await pass.read(), "handoff", "home").sessionID, a)
    assert.equal(k.synthetics.find(s => s.metadata.kind === "human_decision").sessionID, a)
    const terminal = k.synthetics.find(s => s.metadata.kind === "task_terminal")
    assert.equal(terminal.sessionID, b)
    assert.equal(terminal.resume, true)
  } finally {
    await pass.close()
  }
})

test("a fresh Head visit recovers the same switched session without replaying accepted notices", async t => {
  const k = await setupKitchen(t, {
    syntheticHandler: async (input, { synthetics }) => {
      if (input.metadata.orderId === "recover" && synthetics.length === 2) throw new Error("offline")
    },
  })
  const sessionID = await k.createHeadSession()
  await visitHead(k, sessionID)
  await finishDirectOrder(k, "accepted", { sessionID })
  await finishDirectOrder(k, "recover", { sessionID, state: "failed" })
  assert.equal((await drainHeadNotifications(k)).failed, 1)
  k.clock.t += RETRY_DELAYS_MS[0]
  await k.ctx.session.switchAgent({ sessionID, agent: "build" })
  assert.equal((await drainHeadNotifications(k)).unavailable, 1)
  await k.ctx.session.switchAgent({ sessionID, agent: HEAD_AGENT_ID })
  assert.equal((await drainHeadNotifications(k)).sent, 0)
  await visitHead(k, sessionID)
  assert.equal((await drainHeadNotifications(k)).sent, 1)
  await visitHead(k, sessionID)
  assert.equal((await drainHeadNotifications(k)).sent, 0)
  assert.deepEqual(k.synthetics.map(s => s.metadata.orderId), ["accepted", "recover", "recover"])
  assert.equal(k.synthetics[1].id, k.synthetics[2].id)
  assert.equal(k.prompts.length, 0)
})

test("upgrade recovers recent unavailable terminals, not historical or already queued passive notices", async t => {
  const k = await setupKitchen(t)
  const a = await k.createHeadSession()
  const b = await k.createHeadSession()
  for (const id of ["old", "queued", "recent"]) {
    await finishDirectOrder(k, id, { sessionID: a, state: "failed" })
    const key = `order:${id}:node:n1:task:dispatch:${id}:n1:outcome:failed`
    const data = {
      source: "projected", eventKey: key, kind: "task_terminal", sessionID: a,
      createdAt: k.now() - (id === "old" ? 48 * 60 * 60_000 : 0),
      status: id === "queued" ? "delivered" : "unavailable",
    }
    assert.ok((await k.pass.apply({ type: "put", id: `legacy:${id}`, now: k.now(), space: NOTIFY_SPACE,
      key, version: 0, data })).ok)
    await k.worker.tick()
  }
  await visitHead(k, b)
  await drainHeadNotifications(k)
  assert.deepEqual(k.synthetics.map(s => [s.metadata.orderId, s.sessionID, s.resume]), [["recent", b, true]])
})

test("upgrade reopens only uncertain synthetic outcomes with a saved ID", async t => {
  const k = await setupKitchen(t)
  const sessionID = await k.createHeadSession()
  for (const transport of ["prompt", "synthetic"]) {
    await finishDirectOrder(k, transport, { sessionID })
    const key = `order:${transport}:node:n1:task:dispatch:${transport}:n1:outcome:done`
    const data = {
      eventKey: key, sessionID, transport, createdAt: k.now(),
      status: "uncertain", reason: "prompt_delivery_unconfirmed",
      messageID: transport === "synthetic" ? "msg_saved" : null,
    }
    assert.ok((await k.pass.apply({ type: "put", id: `legacy:${transport}`, now: k.now(),
      space: NOTIFY_SPACE, key, version: 0, data })).ok)
  }
  await drainHeadNotifications(k)
  assert.deepEqual(k.synthetics.map(s => s.id), ["msg_saved"])
  assert.equal(k.prompts.length, 0)
})

test("invalid callers cannot take over Head; a handoff during validation fences the old target", async t => {
  const k = await setupKitchen(t)
  const a = await k.createHeadSession()
  const b = await k.createHeadSession()
  await visitHead(k, a)
  for (const options of [{ archived: true }, { parentID: a }, { directory: "/other" }, { agent: "build" },
    { metadata: { escoffierProfile: "work" } }]) {
    await visitHead(k, await k.createHeadSession(options))
  }
  const binding = (await k.pass.read()).records.find(r => r.space === "head")
  assert.equal(binding.data.sessionID, a)
  assert.equal(binding.version, 1)
  await finishDirectOrder(k, "race", { sessionID: a })
  const get = k.ctx.session.get
  k.ctx.session.get = async input => {
    if (input.sessionID === a) await visitHead(k, b)
    return get(input)
  }
  assert.equal((await drainHeadNotifications(k)).sent, 0)
  assert.equal((await drainHeadNotifications(k)).sent, 1)
  await visitHead(k, a)
  assert.equal((await drainHeadNotifications(k)).sent, 0)
  assert.deepEqual(k.synthetics.map(s => s.sessionID), [b])
})

test("a lost synthetic acknowledgement cannot duplicate an accepted notice across Head sessions", async t => {
  const k = await setupKitchen(t)
  const a = await k.createHeadSession()
  const b = await k.createHeadSession()
  await finishDirectOrder(k, "accepted", { sessionID: a })
  const admit = k.ctx.session.synthetic
  k.ctx.session.synthetic = async input => {
    await admit(input)
    throw new Error("lost acknowledgement")
  }
  assert.equal((await drainHeadNotifications(k)).failed, 1)
  k.ctx.session.synthetic = admit
  await visitHead(k, b)
  assert.equal((await drainHeadNotifications(k)).failed, 1)
  assert.equal(k.synthetics[0].id, k.synthetics[1].id)
  assert.equal(k.ctx.__test.sessionHistory.get(a).length, 1)
  assert.equal(k.ctx.__test.sessionHistory.get(b).length, 0)
  assert.equal((await drainHeadNotifications(k)).failed, 0)
})

test("idle Head wakes once after restart between failure and delivery, even if the queue acknowledgement is lost", async t => {
  const k = await setupKitchen(t)
  const head = await k.createHeadSession()
  await finishDirectOrder(k, "idle", { sessionID: head, state: "failed" })
  await k.pass.close()
  const file = path.join(k.sb.kitchenHome, "escoffier", "home", "pass.sqlite")
  async function restartAndDrain() {
    const pass = await openPass({ file, profile: "home" })
    try {
      return await drainHeadNotifications({ ...k, pass })
    } finally {
      await pass.close()
    }
  }
  const admit = k.ctx.session.synthetic
  k.ctx.session.synthetic = async input => {
    await admit(input)
    throw new Error("lost acknowledgement")
  }
  assert.equal((await restartAndDrain()).failed, 1)
  const [notice] = k.synthetics
  assert.equal(notice.sessionID, head)
  assert.equal(notice.resume, true)
  assert.equal(notice.delivery, "queue")
  assert.match(notice.text, /Do not interrupt the user/)
  k.ctx.session.synthetic = admit
  k.clock.t += RETRY_DELAYS_MS[0]
  assert.equal((await restartAndDrain()).sent, 1)
  assert.equal((await restartAndDrain()).sent, 0)
  assert.deepEqual(k.synthetics.map(s => s.id), [notice.id, notice.id])
  assert.equal(k.ctx.__test.sessionHistory.get(head).length, 1)
  assert.equal(k.prompts.length, 0)
})

test("terminal notices retry transient session lookup errors before sending", async t => {
  const k = await setupKitchen(t)
  await finishDirectOrder(k, "lookup", { sessionID: await k.createHeadSession() })
  const get = k.ctx.session.get
  k.ctx.session.get = async () => { throw new Error("service starting") }
  assert.equal((await drainHeadNotifications(k)).failed, 1)
  k.ctx.session.get = get
  assert.equal((await drainHeadNotifications(k)).sent, 0)
  k.clock.t += RETRY_DELAYS_MS[0]
  assert.equal((await drainHeadNotifications(k)).sent, 1)
  assert.equal(k.synthetics.length, 1)
})

for (const state of ["done", "failed"]) test(`${state} waits for synthetic support and retries transient errors without prompting`, async t => {
  const k = await setupKitchen(t, { withSynthetic: false })
  await finishDirectOrder(k, "quiet", { sessionID: await k.createHeadSession(), state })
  await drainHeadNotifications(k)
  assert.equal(k.prompts.length, 0)
  const { synthetics } = attachSynthetic(k.ctx, {
    handler: async () => {
      if (synthetics.length === 1) throw new Error("temporary network error")
    },
  })
  assert.equal((await drainHeadNotifications(k)).failed, 1)
  assert.equal((await drainHeadNotifications(k)).sent, 0)
  k.clock.t += RETRY_DELAYS_MS[0]
  const send = k.ctx.session.synthetic
  delete k.ctx.session.synthetic
  assert.equal((await drainHeadNotifications(k)).sent, 0)
  const pending = (await k.notifyRecords()).get(synthetics[0].metadata.escoffierNotificationId)
  assert.equal(pending.reason, "session_transport_unavailable")
  assert.equal(pending.messageID, synthetics[0].id)
  assert.equal(pending.attempts, 1)
  const nextHead = await k.createHeadSession()
  await visitHead(k, nextHead)
  k.ctx.session.synthetic = send
  assert.equal((await drainHeadNotifications(k)).sent, 1)
  assert.equal((await drainHeadNotifications(k)).sent, 0)
  assert.equal(synthetics.length, 2)
  assert.equal(synthetics[1].sessionID, nextHead)
  assert.equal(synthetics[0].id, synthetics[1].id)
  assert.equal(synthetics[1].resume, true)
  assert.match(synthetics[1].text, /Follow up internally only\. Do not interrupt the user/)
  assert.equal(k.prompts.length, 0)
})

test("build order emits claim-conflict, deduplicated delivery_not_verified blocker, and accurate multi-node orderComplete", async (t) => {
  let observed = {
    forge: "github",
    repo: "Example/Demo",
    number: 9,
    base: "main",
    head: HEAD_SHA,
    state: "open",
    mergeSha: null,
    files: ["src/app.js"],
    ci: "failed",
    approvals: 0,
    unresolved: 0,
    mergeable: true,
    complete: true,
  }
  const k = await setupKitchen(t, { forgeRead: async () => observed, extraStation: true })
  const head = await k.createHeadSession()

  const ref = { forge: "github", repo: "Example/Demo", number: 9, base: "main", head: HEAD_SHA }
  const ticket = "bld-dag-n1"
  const worktreePath = path.join(k.sb.kitchenHome, "worktrees", "demo", ticket)
  const boardPath = path.join(k.sb.kitchenHome, "state", "demo", "board.json")

  await k.planAndDispatch({
    id: "bld-dag",
    nodes: [
      { id: "n1", station: "demo", source: "build:bld-dag:n1", after: [], brief: "Build part 1" },
      { id: "n2", station: "web", source: "direct:bld-dag:n2", after: ["n1"], brief: "Report part 2" },
    ],
  }, head)
  await k.worker.tick()

  // Simulate station creating the worktree + board entry after dispatch
  fs.mkdirSync(path.dirname(boardPath), { recursive: true })
  fs.mkdirSync(worktreePath, { recursive: true })
  fs.writeFileSync(
    boardPath,
    JSON.stringify({
      stationId: "demo",
      active: {
        [ticket]: { worktreePath, state: "CI_RUNNING", internalReviewVerdict: "PASS", headSha: HEAD_SHA, counters: {}, errorSignatures: {} },
      },
      history: [],
    }),
  )

  const p1 = k.prompts.find((p) => p.metadata.nodeId === "n1")
  await reviewHead(k.ctx, p1.sessionID, HEAD_SHA, k.now())
  const report1 = (outcome, reportRef = null) => k.invoke("pass_report", {
    taskId: "dispatch:bld-dag:n1",
    outcome,
    summary: `summary-${outcome}`,
    ref: reportRef,
  }, { agent: "chef-de-partie", sessionID: p1.sessionID })

  // Non-terminal claim-conflict notifies once
  assert.equal((await report1("claim-conflict")).ok, true)
  // Trigger delivery_not_verified twice with the same reason -> only one blocked notification
  assert.equal((await report1("done", ref)).reason, "delivery_not_verified")
  assert.equal((await report1("done", ref)).reason, "delivery_not_verified")

  await k.worker.tick()
  const conflictSyn = k.synthetics.find((s) => s.metadata.kind === "claim_conflict")
  const blockedSyns = k.synthetics.filter((s) => s.metadata.kind === "node_blocked")
  assert.ok(conflictSyn, "expected claim_conflict notification")
  assert.equal(blockedSyns.length, 1, "delivery_not_verified must dedup by (taskId, reason)")
  assert.match(blockedSyns[0].text, /delivery_not_verified/)

  // Now CI passes and n1 completes -> orderComplete MUST be false because n2 is still waiting
  observed = { ...observed, ci: "passed" }
  assert.equal((await report1("done", ref)).ok, true)
  await k.worker.tick()

  const n1Done = k.synthetics.find((s) => s.metadata.taskId === "dispatch:bld-dag:n1" && s.metadata.kind === "task_terminal")
  assert.ok(n1Done)
  assert.match(n1Done.text, /mode: build/)
  assert.match(n1Done.text, /orderComplete: false/)
  assert.match(n1Done.text, /ref: github:Example\/Demo#9 base=main head=/)

  // Clean up worktree + board entry so n1 releases and n2 runs
  fs.rmSync(worktreePath, { recursive: true, force: true })
  fs.writeFileSync(boardPath, JSON.stringify({ stationId: "demo", active: {}, history: [] }))
  await k.worker.tick()
  await k.worker.tick()

  const p2 = k.prompts.find((p) => p.metadata.nodeId === "n2")
  assert.ok(p2, "n2 should dispatch after n1 completes and releases")
  assert.equal((await k.invoke("pass_report", {
    taskId: "dispatch:bld-dag:n2",
    outcome: "done",
    summary: "done n2",
    ref: null,
  }, { agent: "chef-de-partie", sessionID: p2.sessionID })).ok, true)

  await k.worker.tick()
  const n2Done = k.synthetics.find((s) => s.metadata.taskId === "dispatch:bld-dag:n2" && s.metadata.kind === "task_terminal")
  assert.ok(n2Done)
  assert.match(n2Done.text, /orderComplete: true/)
})

test("uncertain dispatch notifies originating session once", async (t) => {
  const k = await setupKitchen(t, { failPrompt: true })
  const head = await k.createHeadSession()

  await k.planAndDispatch({
    id: "unc-1",
    nodes: [{ id: "n1", station: "demo", source: "direct:unc-1:n1", after: [], brief: "Check" }],
  }, head)

  await k.worker.tick()
  assert.equal(k.synthetics.length, 1)
  assert.equal(k.synthetics[0].sessionID, head)
  assert.equal(k.synthetics[0].metadata.kind, "dispatch_uncertain")
  assert.match(k.synthetics[0].text, /prompt_submission_ambiguous/)

  // Second tick does not duplicate
  await k.worker.tick()
  assert.equal(k.synthetics.length, 1)
})

test("pass_progress, claimed, worktree-ready, pr-open, and sync pass_plan proposals send ZERO notifications", async (t) => {
  const k = await setupKitchen(t)
  const head = await k.createHeadSession()

  // Sync pass_plan (not dispatched) creates a pending decision proposal -> NO notification
  await k.invoke("pass_plan", {
    order: { id: "unsent-plan", nodes: [{ id: "n1", station: "demo", source: "direct:unsent-plan:n1", after: [], brief: "Wait" }] },
  }, { agent: HEAD_AGENT_ID, sessionID: head })

  // Dispatch a build order and emit non-terminal checkpoints + progress
  await k.planAndDispatch({
    id: "quiet-1",
    nodes: [{ id: "n1", station: "demo", source: "build:quiet-1:n1", after: [], brief: "Build" }],
  }, head)
  await k.worker.tick()

  const p = k.prompts.find((x) => x.metadata.orderId === "quiet-1")
  const ref = { forge: "github", repo: "Example/Demo", number: 1, base: "main", head: HEAD_SHA }

  assert.equal((await k.invoke("pass_progress", {
    taskId: "dispatch:quiet-1:n1",
    steps: [{ text: "Inspect repo", status: "in_progress" }],
  }, { agent: "chef-de-partie", sessionID: p.sessionID })).ok, true)

  for (const [outcome, reportRef] of [["claimed", null], ["worktree-ready", null], ["pr-open", ref]]) {
    assert.equal((await k.invoke("pass_report", {
      taskId: "dispatch:quiet-1:n1",
      outcome,
      summary: outcome,
      ref: reportRef,
    }, { agent: "chef-de-partie", sessionID: p.sessionID })).ok, true)
  }

  const res = await k.worker.tick()
  assert.deepEqual(res.notifications, { sent: 0, skipped: 0, unavailable: 0, failed: 0 })
  assert.equal(k.synthetics.length, 0)
})

test("profile and root scoping skips mismatched origins and never falls back to another session", async (t) => {
  const k = await setupKitchen(t, { profile: "home" })
  const head = await k.createHeadSession()

  // Order with foreign profile origin
  await k.pass.apply({
    type: "submit",
    id: "submit:foreign-prof",
    now: k.now(),
    order: { id: "foreign-prof", nodes: [{ id: "n1", station: "demo", source: "direct:foreign-prof:n1", after: [], brief: "x" }] },
  })
  await recordOrderOrigin({
    pass: k.pass,
    now: k.now,
    orderId: "foreign-prof",
    sessionID: head,
    root: k.headRepo,
    profile: "work",
    actor: HEAD_AGENT_ID,
  })
  await enqueueNotifyEvent({
    pass: k.pass,
    now: k.now,
    eventKey: "order:foreign-prof:node:n1:task:dispatch:foreign-prof:n1:blocked:test",
    orderId: "foreign-prof",
    nodeId: "n1",
    taskId: "dispatch:foreign-prof:n1",
    stationId: "demo",
    kind: "node_blocked",
    reason: "test",
  })

  // Order with mismatched root
  await k.pass.apply({
    type: "submit",
    id: "submit:wrong-root",
    now: k.now(),
    order: { id: "wrong-root", nodes: [{ id: "n1", station: "demo", source: "direct:wrong-root:n1", after: [], brief: "x" }] },
  })
  await recordOrderOrigin({
    pass: k.pass,
    now: k.now,
    orderId: "wrong-root",
    sessionID: head,
    root: "/other/head/root",
    profile: "home",
    actor: HEAD_AGENT_ID,
  })
  await k.pass.apply({
    type: "reserve",
    id: "res:wrong-root",
    now: k.now(),
    orderId: "wrong-root",
    nodeId: "n1",
    limit: 2,
    occupied: [],
  })
  const leaseWR = await k.pass.apply({
    type: "lease",
    id: "lease:wrong-root",
    now: k.now(),
    kind: "station",
    target: "demo",
    worker: "test-w",
    ttl: 60_000,
  })
  await k.pass.apply({
    type: "settle",
    id: "settle:wrong-root",
    now: k.now(),
    taskId: "dispatch:wrong-root:n1",
    fence: leaseWR.value.fence,
    state: "sent",
    due: null,
    result: { sessionID: "station-ses" },
  })
  await k.pass.apply({
    type: "finish",
    id: "fin:wrong-root",
    now: k.now(),
    taskId: "dispatch:wrong-root:n1",
    state: "done",
    result: { outcome: "done" },
  })

  const snap = await k.pass.read()
  const projected = buildNotificationEvents(snap, k.state.policy)
  assert.ok(!projected.some((e) => e.orderId === "foreign-prof"), "foreign profile must not be projected")

  const tickRes = await k.worker.tick()
  assert.equal(tickRes.notifications.sent, 0)
  assert.equal(tickRes.notifications.skipped, 2)
  assert.equal(k.synthetics.length, 0)

  const recs = await k.notifyRecords()
  assert.equal(recs.get("order:foreign-prof:node:n1:task:dispatch:foreign-prof:n1:blocked:test").reason, "profile_mismatch")
  assert.equal(recs.get("order:wrong-root:node:n1:task:dispatch:wrong-root:n1:outcome:done").reason, "root_mismatch")
})

test("synthetic crash replay reuses msg_ ID; 409 marks failed; 404 marks unavailable", async (t) => {
  let failMode = null
  const k = await setupKitchen(t, {
    syntheticHandler: async (input) => {
      if (failMode === "409") {
        const err = new Error("conflict")
        err.status = 409
        throw err
      }
      if (failMode === "404") {
        const err = new Error("missing")
        err.status = 404
        throw err
      }
    },
  })
  const head = await k.createHeadSession()

  // 1. Simulated crash after writing `sending` intent -> replays with exact same msg_ ID
  await finishDirectOrder(k, "crash-syn", { sessionID: head })
  const crashKey = "order:crash-syn:node:n1:task:dispatch:crash-syn:n1:outcome:done"
  const expectedMsgId = notificationMessageID({ profile: "home", sessionID: head, eventKey: crashKey })
  await k.pass.apply({
    type: "put",
    id: "seed:sending:crash-syn",
    now: k.now(),
    space: NOTIFY_SPACE,
    key: crashKey,
    version: 0,
    data: {
      eventKey: crashKey,
      status: "sending",
      transport: "synthetic",
      messageID: expectedMsgId,
      sessionID: head,
      attempts: 1,
    },
  })
  await k.worker.tick()
  assert.equal(k.synthetics.length, 1)
  assert.equal(k.synthetics[0].id, expectedMsgId)
  assert.equal((await k.notifyRecords()).get(crashKey).status, "delivered")

  // 2. HTTP 409 -> failed / idempotency_conflict
  await finishDirectOrder(k, "err-409", { sessionID: head })
  failMode = "409"
  await k.worker.tick()
  const r409 = (await k.notifyRecords()).get("order:err-409:node:n1:task:dispatch:err-409:n1:outcome:done")
  assert.equal(r409.status, "failed")
  assert.equal(r409.reason, "idempotency_conflict")

  // 3. HTTP 404 -> unavailable / session_not_found
  await finishDirectOrder(k, "err-404", { sessionID: head })
  failMode = "404"
  await k.worker.tick()
  const r404 = (await k.notifyRecords()).get("order:err-404:node:n1:task:dispatch:err-404:n1:outcome:done")
  assert.equal(r404.status, "unavailable")
  assert.equal(r404.reason, "session_not_found")
})

test("prompt fallback delivers and checks session.context before retrying interrupted sending", async (t) => {
  const k = await setupKitchen(t, { withSynthetic: false })
  const head = await k.createHeadSession()

  // Non-terminal blockers still support prompt fallback.
  await recordOrderOrigin({ ...k, orderId: "fb-ok", sessionID: head, profile: "home", root: k.headRepo })
  await enqueueNotifyEvent({ ...k, orderId: "fb-ok", eventKey: "fb-blocked", kind: "node_blocked" })
  await k.worker.tick()
  const sentPrompt = k.prompts.find((p) => p.sessionID === head && p.metadata.orderId === "fb-ok")
  assert.ok(sentPrompt)
  assert.equal(sentPrompt.delivery, "queue")
  assert.equal((await k.notifyRecords()).get("fb-blocked").status, "delivered")

  // Interrupted prompt `sending` WITH metadata already in session.context -> delivered without resending
  await finishDirectOrder(k, "fb-confirmed", { sessionID: head })
  const confKey = "order:fb-confirmed:node:n1:task:dispatch:fb-confirmed:n1:outcome:done"
  k.ctx.__test.sessionHistory.get(head).push({
    id: "msg_prior",
    sessionID: head,
    metadata: { escoffierNotificationId: confKey },
  })
  await k.pass.apply({
    type: "put",
    id: "seed:fb-confirmed",
    now: k.now(),
    space: NOTIFY_SPACE,
    key: confKey,
    version: 0,
    data: { eventKey: confKey, status: "sending", transport: "prompt", sessionID: head, attempts: 1 },
  })

  // Interrupted prompt `sending` WITHOUT metadata in session.context -> uncertain, NEVER double-prompts
  await finishDirectOrder(k, "fb-unconfirmed", { sessionID: head })
  const unconfKey = "order:fb-unconfirmed:node:n1:task:dispatch:fb-unconfirmed:n1:outcome:done"
  await k.pass.apply({
    type: "put",
    id: "seed:fb-unconfirmed",
    now: k.now(),
    space: NOTIFY_SPACE,
    key: unconfKey,
    version: 0,
    data: { eventKey: unconfKey, status: "sending", transport: "prompt", sessionID: head, attempts: 1 },
  })

  const promptsBefore = k.prompts.length
  await k.worker.tick()
  assert.equal(k.prompts.length, promptsBefore, "must never double-prompt on interrupted fallback")
  const recs = await k.notifyRecords()
  assert.equal(recs.get(confKey).status, "delivered")
  assert.equal(recs.get(unconfKey).status, "uncertain")
  const { synthetics } = attachSynthetic(k.ctx)
  await visitHead(k, head)
  assert.equal((await drainHeadNotifications(k)).sent, 0)
  assert.equal(synthetics.length, 0)
})

test("unavailable sessions (deleted, archived, switched, child, wrong location) are not retried", async (t) => {
  const k = await setupKitchen(t)
  const parent = await k.createHeadSession({ title: "Parent" })

  const cases = [
    ["deleted", async () => { const id = await k.createHeadSession(); k.ctx.__test.sessions.delete(id); return id }, "bound_session_missing"],
    ["archived", () => k.createHeadSession({ archived: true }), "session_archived"],
    ["switched", () => k.createHeadSession({ agent: "build" }), "bound_session_switched_agent"],
    ["child", () => k.createHeadSession({ parentID: parent }), "bound_session_is_child"],
    ["wrongloc", () => k.createHeadSession({ directory: "/elsewhere" }), "bound_session_wrong_location"],
  ]

  for (const [name, makeSession, expectedReason] of cases) {
    const sid = await makeSession()
    const orderId = `unavail-${name}`
    await finishDirectOrder(k, orderId, { sessionID: sid })
    await k.worker.tick()
    const rec = (await k.notifyRecords()).get(`order:${orderId}:node:n1:task:dispatch:${orderId}:n1:outcome:done`)
    assert.equal(rec.status, "unavailable", name)
    assert.equal(rec.reason, expectedReason, name)
  }

  assert.equal(k.synthetics.length, 0)
  // Subsequent tick does not retry any unavailable session
  const again = await k.worker.tick()
  assert.deepEqual(again.notifications, { sent: 0, skipped: 0, unavailable: 0, failed: 0 })
})

test("transient errors back off using RETRY_DELAYS_MS and stop after NOTIFY_MAX_ATTEMPTS", async (t) => {
  const k = await setupKitchen(t, {
    syntheticHandler: async () => {
      throw new Error("temporary network blip")
    },
  })
  const head = await k.createHeadSession()

  const orderId = "retry-1"
  const key = `order:${orderId}:node:n1:task:dispatch:${orderId}:n1:outcome:done`
  await finishDirectOrder(k, orderId, { sessionID: head })

  // Attempt 1 fails -> retrying with RETRY_DELAYS_MS[0]
  await k.worker.tick()
  let rec = (await k.notifyRecords()).get(key)
  assert.equal(rec.status, "retrying")
  assert.equal(rec.attempts, 1)
  assert.equal(k.synthetics.length, 1)

  // Immediate tick respects backoff
  await k.worker.tick()
  assert.equal(k.synthetics.length, 1)

  // Advance through remaining retries until NOTIFY_MAX_ATTEMPTS
  for (let i = 0; i < RETRY_DELAYS_MS.length; i++) {
    k.clock.t += RETRY_DELAYS_MS[i] + 5_000
    await k.worker.tick()
  }

  rec = (await k.notifyRecords()).get(key)
  assert.equal(rec.attempts, NOTIFY_MAX_ATTEMPTS)
  assert.equal(rec.status, "failed")
  assert.equal(rec.reason, "max_attempts_exceeded")
  assert.equal(k.synthetics.length, NOTIFY_MAX_ATTEMPTS)

  // No further attempts after terminal failed
  k.clock.t += 1_000_000
  await k.worker.tick()
  assert.equal(k.synthetics.length, NOTIFY_MAX_ATTEMPTS)
})

test("resolveOrderOrigin falls back to consumed dispatch_order decision record when origin is absent", async (t) => {
  const k = await setupKitchen(t)
  const head = await k.createHeadSession()

  const order = { id: "legacy-1", nodes: [{ id: "n1", station: "demo", source: "direct:legacy-1:n1", after: [], brief: "x" }] }
  await k.pass.apply({
    type: "put",
    id: "dec:legacy-1",
    now: k.now(),
    space: "decision",
    key: "prop-legacy-1",
    version: 0,
    data: {
      status: "consumed",
      consumedAt: k.now(),
      sessionID: head,
      proposal: {
        proposalId: "prop-legacy-1",
        profile: "home",
        actor: HEAD_AGENT_ID,
        action: "dispatch_order",
        payload: { order },
      },
    },
  })
  await finishDirectOrder(k, "legacy-1", { sessionID: head, recordOrigin: false })

  const origin = resolveOrderOrigin(await k.pass.read(), "legacy-1", "home")
  assert.equal(origin.source, "decision")
  assert.equal(origin.sessionID, head)
  assert.equal(resolveOrderOrigin(await k.pass.read(), "legacy-1", "work"), null)

  await k.worker.tick()
  assert.equal(k.synthetics.length, 1)
  assert.equal(k.synthetics[0].sessionID, head)
})

test("non-Head station worker makes ZERO ctx.session.* calls during drainHeadNotifications", async (t) => {
  let sessionCalls = 0
  const ctx = {
    session: {
      get: async () => { sessionCalls++; return null },
      synthetic: async () => { sessionCalls++ },
      prompt: async () => { sessionCalls++ },
      context: async () => { sessionCalls++; return [] },
    },
  }
  const res = await drainHeadNotifications({
    ctx,
    pass: { read: async () => { throw new Error("must not read pass") } },
    state: { policy: { ok: true, isHeadLocation: false, profile: "home", headRoot: "/hq" }, enabledAgents: { [HEAD_AGENT_ID]: true } },
    now: () => 1_000,
  })
  assert.deepEqual(res, { sent: 0, skipped: 0, unavailable: 0, failed: 0 })
  assert.equal(sessionCalls, 0)
})

test("recordOrderOrigin is write-once and never overwrites an existing origin", async (t) => {
  const k = await setupKitchen(t)
  const first = await recordOrderOrigin({
    pass: k.pass,
    now: k.now,
    orderId: "wo-1",
    sessionID: "ses_first",
    root: k.headRepo,
    profile: "home",
    actor: HEAD_AGENT_ID,
    proposalId: "p1",
  })
  assert.deepEqual([first.ok, first.existing], [true, false])

  const second = await recordOrderOrigin({
    pass: k.pass,
    now: k.now,
    orderId: "wo-1",
    sessionID: "ses_second",
    root: k.headRepo,
    profile: "home",
    actor: HEAD_AGENT_ID,
    proposalId: "p2",
  })
  assert.deepEqual([second.ok, second.existing], [true, true])

  const snap = await k.pass.read()
  const rec = snap.records.find((r) => r.space === ORIGIN_SPACE && r.key === "wo-1")
  assert.equal(rec.data.sessionID, "ses_first")
})

test("drainHeadNotifications caps deliveries per tick to NOTIFY_MAX_PER_TICK and delivers pending async decisions only when flagged", async (t) => {
  const k = await setupKitchen(t)
  const head = await k.createHeadSession()

  const total = NOTIFY_MAX_PER_TICK + 2
  for (let i = 0; i < total; i++) {
    await k.pass.apply({
      type: "put",
      id: `dec:async:${i}`,
      now: k.now(),
      space: "decision",
      key: `async-${i}`,
      version: 0,
      data: {
        status: "pending",
        kind: "human_decision",
        reason: "approval_needed",
        notifyOrigin: true,
        origin: { sessionID: head, profile: "home", root: k.headRepo },
      },
    })
  }
  // Unflagged sync decision must NOT notify
  await k.pass.apply({
    type: "put",
    id: "dec:sync:x",
    now: k.now(),
    space: "decision",
    key: "sync-x",
    version: 0,
    data: {
      status: "pending",
      sessionID: head,
      proposal: { action: "dispatch_order", profile: "home" },
    },
  })

  const tick1 = await k.worker.tick()
  assert.equal(tick1.notifications.sent, NOTIFY_MAX_PER_TICK)
  const tick2 = await k.worker.tick()
  assert.equal(tick2.notifications.sent, 2)
  assert.equal(k.synthetics.length, total)
  assert.ok(!k.synthetics.some((s) => s.metadata.escoffierNotificationId.includes("sync-x")))
})

test("resolveOrderOrigin fallback picks earliest consumed decision (tie-break lowest key)", () => {
  const mkRec = (key, consumedAt, sessionID) => ({
    space: "decision",
    key,
    data: {
      status: "consumed",
      consumedAt,
      sessionID,
      proposal: {
        proposalId: key,
        profile: "home",
        actor: HEAD_AGENT_ID,
        action: "dispatch_order",
        payload: { order: { id: "dup-1", nodes: [] } },
      },
    },
  })
  const snap = {
    records: [
      mkRec("prop-z", 2000, "ses_late"),
      mkRec("prop-b", 1000, "ses_tie_b"),
      mkRec("prop-a", 1000, "ses_earliest"),
    ],
  }
  const resolved = resolveOrderOrigin(snap, "dup-1", "home")
  assert.equal(resolved.sessionID, "ses_earliest")
  assert.equal(resolved.proposalId, "prop-a")
})

test("interrupted synthetic downgraded to prompt-only host checks context and never double-prompts", async (t) => {
  const k = await setupKitchen(t, { withSynthetic: false })
  const head = await k.createHeadSession()

  await finishDirectOrder(k, "downgrade-conf", { sessionID: head })
  const confKey = "order:downgrade-conf:node:n1:task:dispatch:downgrade-conf:n1:outcome:done"
  k.ctx.__test.sessionHistory.get(head).push({
    id: "msg_syn_prior",
    sessionID: head,
    metadata: { escoffierNotificationId: confKey },
  })
  await k.pass.apply({
    type: "put",
    id: "seed:dg-conf",
    now: k.now(),
    space: NOTIFY_SPACE,
    key: confKey,
    version: 0,
    data: {
      eventKey: confKey,
      status: "sending",
      transport: "synthetic",
      messageID: notificationMessageID({ profile: "home", sessionID: head, eventKey: confKey }),
      sessionID: head,
      attempts: 1,
    },
  })

  await finishDirectOrder(k, "downgrade-unconf", { sessionID: head })
  const unconfKey = "order:downgrade-unconf:node:n1:task:dispatch:downgrade-unconf:n1:outcome:done"
  await k.pass.apply({
    type: "put",
    id: "seed:dg-unconf",
    now: k.now(),
    space: NOTIFY_SPACE,
    key: unconfKey,
    version: 0,
    data: {
      eventKey: unconfKey,
      status: "sending",
      transport: "synthetic",
      messageID: notificationMessageID({ profile: "home", sessionID: head, eventKey: unconfKey }),
      sessionID: head,
      attempts: 1,
    },
  })

  const promptsBefore = k.prompts.length
  const res = await k.worker.tick()
  assert.equal(k.prompts.length, promptsBefore, "must never call prompt fallback on downgraded synthetic sending")
  assert.equal(res.notifications.sent, 1)
  assert.equal(res.notifications.failed, 1)
  const recs = await k.notifyRecords()
  assert.equal(recs.get(confKey).status, "delivered")
  assert.equal(recs.get(unconfKey).reason, "session_transport_unavailable")
  const { synthetics } = attachSynthetic(k.ctx)
  assert.equal((await drainHeadNotifications(k)).sent, 1)
  assert.deepEqual(synthetics.map(s => s.id), [recs.get(unconfKey).messageID])
})

test("stats.sent is not incremented when persisting delivered status fails CAS", async (t) => {
  const k = await setupKitchen(t)
  const head = await k.createHeadSession()
  await finishDirectOrder(k, "cas-fail", { sessionID: head })

  const key = "order:cas-fail:node:n1:task:dispatch:cas-fail:n1:outcome:done"
  const wrappedPass = {
    read: () => k.pass.read(),
    apply: async (cmd) => {
      if (cmd.space === NOTIFY_SPACE && cmd.key === key && cmd.data?.status === "delivered") {
        return { ok: false, code: "conflict" }
      }
      return k.pass.apply(cmd)
    },
  }

  const res = await drainHeadNotifications({
    ctx: k.ctx,
    pass: wrappedPass,
    state: k.state,
    now: k.now,
  })
  assert.equal(res.sent, 0)
  assert.equal(k.synthetics.length, 1)
})

test("sourceMode classifies sources consistently and safeRef rejects invalid repo or control/whitespace base", async (t) => {
  assert.equal(sourceMode("direct:o1:n1"), "report")
  assert.equal(sourceMode("build:o1:n1"), "build")
  assert.equal(sourceMode("github:org/repo#1"), "issue")
  assert.equal(sourceMode("jira:site.example:PROJ-1"), "issue")

  const k = await setupKitchen(t)
  const badRepo = await enqueueNotifyEvent({
    pass: k.pass,
    now: k.now,
    eventKey: "test:bad-repo",
    kind: "node_blocked",
    ref: { forge: "github", repo: "bad repo\ninjection", number: 1, base: "main", head: HEAD_SHA },
  })
  const badBase = await enqueueNotifyEvent({
    pass: k.pass,
    now: k.now,
    eventKey: "test:bad-base",
    kind: "node_blocked",
    ref: { forge: "github", repo: "org/repo", number: 1, base: "main\nINJECT", head: HEAD_SHA },
  })
  const goodRef = await enqueueNotifyEvent({
    pass: k.pass,
    now: k.now,
    eventKey: "test:good-ref",
    kind: "node_blocked",
    ref: { forge: "github", repo: "org/repo", number: 1, base: "release/v1", head: HEAD_SHA },
  })
  assert.equal(badRepo.ok, true)
  assert.equal(badBase.ok, true)
  assert.equal(goodRef.ok, true)

  const recs = await k.notifyRecords()
  assert.equal(recs.get("test:bad-repo").ref, null)
  assert.equal(recs.get("test:bad-base").ref, null)
  assert.deepEqual(recs.get("test:good-ref").ref, {
    forge: "github",
    repo: "org/repo",
    number: 1,
    base: "release/v1",
    head: HEAD_SHA,
  })
})
