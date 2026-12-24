import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import { openPass } from "../../src/pass/index.js"
import { createWorker, nextDeadline } from "../../src/host/worker.js"
import * as service from "../../src/service/index.js"
import { makeTempSandbox } from "./helpers.mjs"

function makePolicy(root, kitchenHome, { jobs = [], localJobs = jobs } = {}) {
  const dbDir = path.join(kitchenHome, "escoffier", "home")
  fs.mkdirSync(dbDir, { recursive: true, mode: 0o700 })
  return {
    ok: true,
    profile: "home",
    canonicalDir: root,
    headRoot: root,
    isHeadLocation: true,
    dbPath: path.join(dbDir, "pass.sqlite"),
    stationsById: new Map(),
    manifestsById: new Map(),
    activeLocalStationIds: new Set(),
    jobs,
    localJobs,
  }
}

function makeFakeTimers() {
  const handles = []
  return {
    handles,
    active: () => handles.filter((h) => !h.cleared),
    setTimeoutFn: (fn, ms) => {
      const h = { fn, ms, cleared: false, unref() {} }
      handles.push(h)
      return h
    },
    clearTimeoutFn: (h) => {
      h.cleared = true
    },
  }
}

test("idle rule: two ticks leave Pass revision unchanged and arm zero timers", async () => {
  const sb = makeTempSandbox("escoffier-reactor-idle-")
  try {
    const policy = makePolicy(sb.base, sb.kitchenHome)
    const pass = await openPass({ file: policy.dbPath, profile: "home" })
    const timers = makeFakeTimers()
    const worker = createWorker({
      ctx: { location: { directory: sb.base } },
      pass,
      service,
      product: {},
      policy,
      state: { policy, settings: {}, enabledAgents: {}, verificationErrors: {} },
      now: () => 1_700_000_000_000,
      kitchenHome: sb.kitchenHome,
      workerId: "w-idle",
      deps: { setTimeoutFn: timers.setTimeoutFn, clearTimeoutFn: timers.clearTimeoutFn },
    })

    await worker.tick()
    const rev1 = (await pass.read()).rev
    await worker.tick()
    const rev2 = (await pass.read()).rev
    assert.equal(rev1, rev2)
    assert.equal(timers.active().length, 0)

    await worker.stop()
    await pass.close()
  } finally {
    sb.cleanup()
  }
})

test("overdue job owned by another station does NOT arm a 0ms hot loop on HQ", async () => {
  const sb = makeTempSandbox("escoffier-reactor-remote-")
  try {
    const baseNow = 1_700_000_000_000
    const remoteJob = {
      job: { id: "remote-job", kind: "deterministic", cron: "*/5 * * * *", zone: "UTC", paused: false },
      root: "/other/station",
      stations: ["other"],
    }
    const policy = makePolicy(sb.base, sb.kitchenHome, { jobs: [remoteJob], localJobs: [] })
    const pass = await openPass({ file: policy.dbPath, profile: "home" })
    await pass.apply({
      type: "put",
      id: "sched-remote",
      now: baseNow - 60_000,
      space: "schedule",
      key: "remote-job",
      version: 0,
      data: { paused: false, nextDue: baseNow - 30_000, cursor: baseNow - 60_000, skipped: 0, lag: 0 },
    })
    const timers = makeFakeTimers()
    const worker = createWorker({
      ctx: { location: { directory: sb.base } },
      pass,
      service,
      product: {},
      policy,
      state: { policy, settings: {}, enabledAgents: {}, verificationErrors: {} },
      now: () => baseNow,
      kitchenHome: sb.kitchenHome,
      workerId: "w-hq",
      deps: { setTimeoutFn: timers.setTimeoutFn, clearTimeoutFn: timers.clearTimeoutFn },
    })

    await worker.tick()
    assert.equal(timers.active().length, 0)

    await worker.stop()
    await pass.close()
  } finally {
    sb.cleanup()
  }
})

test("new unpaused local job computes and arms nextDue on the very first tick", async () => {
  const sb = makeTempSandbox("escoffier-reactor-newjob-")
  try {
    const baseNow = Date.UTC(2026, 0, 1, 10, 2, 0)
    const localJob = {
      job: { id: "local-job", kind: "deterministic", cron: "*/15 * * * *", zone: "UTC", paused: false },
      root: sb.base,
      stations: [],
    }
    const policy = makePolicy(sb.base, sb.kitchenHome, { jobs: [localJob], localJobs: [localJob] })
    const pass = await openPass({ file: policy.dbPath, profile: "home" })
    const timers = makeFakeTimers()
    const worker = createWorker({
      ctx: { location: { directory: sb.base } },
      pass,
      service,
      product: {},
      policy,
      state: { policy, settings: {}, enabledAgents: {}, verificationErrors: {} },
      now: () => baseNow,
      kitchenHome: sb.kitchenHome,
      workerId: "w-local",
      deps: { setTimeoutFn: timers.setTimeoutFn, clearTimeoutFn: timers.clearTimeoutFn },
    })

    await worker.tick()
    const active = timers.active()
    assert.equal(active.length, 1)
    assert.equal(active[0].ms, 13 * 60_000)

    await worker.stop()
    await pass.close()
  } finally {
    sb.cleanup()
  }
})

test("single deadline timer covers pending non-station job retries and notification nextAttemptAt", async () => {
  const sb = makeTempSandbox("escoffier-reactor-retries-")
  try {
    const baseNow = 1_700_000_000_000
    const localJob = {
      job: { id: "local-job", kind: "deterministic", cron: "0 0 * * *", zone: "UTC", paused: true },
      root: sb.base,
      stations: [],
    }
    const policy = makePolicy(sb.base, sb.kitchenHome, { jobs: [localJob], localJobs: [localJob] })
    const pass = await openPass({ file: policy.dbPath, profile: "home" })
    await pass.apply({
      type: "enqueue",
      id: "enq:retry",
      now: baseNow,
      taskId: "job:local-job:r1",
      kind: "job",
      target: "local-job",
      payload: { at: baseNow, runId: "r1" },
      due: baseNow + 30_000,
    })
    await pass.apply({
      type: "put",
      id: "notif:retry",
      now: baseNow,
      space: "notify",
      key: "order:o1:done",
      version: 0,
      data: { status: "retrying", nextAttemptAt: baseNow + 12_000 },
    })
    const timers = makeFakeTimers()
    const worker = createWorker({
      ctx: { location: { directory: sb.base } },
      pass,
      service,
      product: {},
      policy,
      state: { policy, settings: {}, enabledAgents: {}, verificationErrors: {} },
      now: () => baseNow,
      kitchenHome: sb.kitchenHome,
      workerId: "w-retry",
      deps: { setTimeoutFn: timers.setTimeoutFn, clearTimeoutFn: timers.clearTimeoutFn },
    })

    await worker.tick()
    const active = timers.active()
    assert.equal(active.length, 1)
    assert.equal(active[0].ms, 12_000)

    await worker.stop()
    await pass.close()
  } finally {
    sb.cleanup()
  }
})

test("expired leased task floors deadline to at least 1000ms (no 0ms spin)", () => {
  const baseNow = 1_700_000_000_000
  const due = nextDeadline(
    {
      orders: [],
      records: [],
      tasks: [{ id: "t1", kind: "job", state: "leased", until: baseNow - 5_000 }],
    },
    { ok: true, localJobs: [] },
    baseNow,
  )
  assert.equal(due, baseNow + 1_000)
})

test("failed tick step arms 30s fallback retry timer so worker never sleeps permanently", async () => {
  const sb = makeTempSandbox("escoffier-reactor-err-")
  try {
    const baseNow = 1_700_000_000_000
    const policy = makePolicy(sb.base, sb.kitchenHome)
    let failNext = true
    const pass = {
      async read() {
        if (failNext) {
          failNext = false
          throw new Error("SQLITE_BUSY: database is locked")
        }
        return { rev: 0, orders: [], tasks: [], records: [] }
      },
      async apply() {
        return { ok: true, value: null }
      },
    }
    const timers = makeFakeTimers()
    const worker = createWorker({
      ctx: { location: { directory: sb.base } },
      pass,
      service,
      product: {},
      policy,
      state: { policy, settings: {}, enabledAgents: {}, verificationErrors: {} },
      now: () => baseNow,
      kitchenHome: sb.kitchenHome,
      workerId: "w-err",
      deps: { setTimeoutFn: timers.setTimeoutFn, clearTimeoutFn: timers.clearTimeoutFn },
    })

    await worker.tick()
    const active = timers.active()
    assert.equal(active.length, 1)
    assert.equal(active[0].ms, 30_000)

    await worker.stop()
  } finally {
    sb.cleanup()
  }
})

test("deterministic job completion unlocks jobrun atomically in batch without triggering active_lock_without_handoff", async () => {
  const sb = makeTempSandbox("escoffier-reactor-jobrun-")
  try {
    let nowTs = 1_700_000_000_000
    const job = { id: "demo-job", handler: "deterministic", schedule: "*/10 * * * *", station: "demo" }
    const policy = makePolicy(sb.base, sb.kitchenHome, {
      jobs: [{ job, root: sb.base, paused: false, stations: [] }],
      localJobs: [{ job, root: sb.base, paused: false, stations: [] }],
    })
    let worker
    const pass = await openPass({
      file: policy.dbPath,
      profile: "home",
      onWrite: () => worker?.notifyPassWrite(),
    })
    const timers = makeFakeTimers()
    worker = createWorker({
      ctx: { location: { directory: sb.base } },
      pass,
      service,
      product: {},
      policy,
      state: { policy, settings: {}, enabledAgents: {}, verificationErrors: {} },
      now: () => nowTs,
      kitchenHome: sb.kitchenHome,
      workerId: "w-jobrun",
      deps: {
        setTimeoutFn: timers.setTimeoutFn,
        clearTimeoutFn: timers.clearTimeoutFn,
        jobHandlers: {
          [job.id]: async () => ({ ok: true, empty: true }),
        },
      },
    })

    const enqRes = await pass.apply({
      type: "enqueue",
      id: "enq:jobrun:1",
      now: nowTs,
      taskId: "job:demo-job:1",
      kind: "job",
      target: "demo-job",
      payload: { at: nowTs, runId: "demo-job:1", manual: true },
      due: nowTs,
    })
    assert.equal(enqRes.ok, true)

    await worker.tick()
    // Allow any coalesced onWrite follow-up tick to run as well.
    nowTs += 10
    await worker.tick()

    const snap = await pass.read()
    const lockRec = snap.records.find((r) => r.space === "jobrun" && r.key === "demo-job")
    assert.ok(lockRec, "expected jobrun lock record")
    assert.equal(lockRec.data.active, false)
    assert.equal(lockRec.data.status, "done")
    const problemRecs = snap.records.filter(
      (r) => r.space === "problem" && r.data?.code === "active_lock_without_handoff",
    )
    assert.equal(problemRecs.length, 0)

    await worker.stop()
  } finally {
    sb.cleanup()
  }
})
