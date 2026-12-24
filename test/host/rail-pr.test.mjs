import assert from "node:assert/strict"
import test from "node:test"
import { createRailPrReader } from "../../src/host/rail-pr.js"
import { collectRailEvidence } from "../../src/host/rail.js"

const prJson = (state, merged = false) =>
  JSON.stringify({ state, merged, merged_at: merged ? "2026-01-01T00:00:00Z" : null })

test("createRailPrReader enforces strict read-only GitHub allowlist", async () => {
  const calls = []
  const reader = createRailPrReader({
    run: async (cmd, args) => {
      calls.push([cmd, args])
      return prJson("open")
    },
  })

  for (const bad of [
    { forge: "gitlab", repo: "org/repo", number: 1 },
    { forge: "github", repo: "../evil/repo", number: 1 },
    { forge: "github", repo: "../repo", number: 1 },
    { forge: "github", repo: "org/..", number: 1 },
    { forge: "github", repo: "./.", number: 1 },
    { forge: "github", repo: "org/repo/extra", number: 1 },
    { forge: "github", repo: "org/repo", number: 0 },
    { forge: "github", repo: "org/repo", number: -5 },
    { forge: "github", repo: "org/repo", number: 1.5 },
    { forge: "github", repo: "org/repo", number: "6" },
    null,
    undefined,
  ]) {
    const res = await reader.read(bad)
    assert.deepEqual(res, { state: "unknown", checkedAt: null, source: "unavailable", stale: false })
  }
  assert.equal(calls.length, 0)

  const ok = await reader.read({ forge: "github", repo: "patrick-leb/escoffier", number: 6 })
  assert.equal(ok.state, "open")
  assert.equal(ok.source, "forge")
  assert.equal(ok.stale, false)
  assert.deepEqual(calls, [["gh", ["api", "--method", "GET", "repos/patrick-leb/escoffier/pulls/6"]]])
})

test("createRailPrReader does not treat empty or boolean merged_at as merged", async () => {
  const responses = new Map([
    [1, JSON.stringify({ state: "open", merged: false, merged_at: "" })],
    [2, JSON.stringify({ state: "open", merged: false, merged_at: false })],
  ])
  const reader = createRailPrReader({
    run: async (_cmd, args) => responses.get(Number(args.at(-1).split("/").at(-1))),
  })

  assert.equal((await reader.read({ forge: "github", repo: "org/repo", number: 1 })).state, "open")
  assert.equal((await reader.read({ forge: "github", repo: "org/repo", number: 2 })).state, "open")
})

test("createRailPrReader applies open, terminal, and error TTLs with stale fallback", async () => {
  let clock = 1_000_000
  let mode = "open"
  let calls = 0
  const reader = createRailPrReader({
    now: () => clock,
    openTtlMs: 60_000,
    terminalTtlMs: 600_000,
    errorTtlMs: 60_000,
    run: async () => {
      calls += 1
      if (mode === "fail") throw new Error("network down")
      return mode === "merged" ? prJson("closed", true) : prJson("open")
    },
  })
  const ref = { forge: "github", repo: "org/repo", number: 7 }

  const r1 = await reader.read(ref)
  assert.equal(r1.state, "open")
  assert.equal(r1.source, "forge")
  assert.equal(r1.stale, false)
  assert.equal(calls, 1)

  // Inside open TTL -> cache hit, fresh
  clock += 30_000
  const r2 = await reader.read(ref)
  assert.equal(r2.state, "open")
  assert.equal(r2.source, "cache")
  assert.equal(r2.stale, false)
  assert.equal(calls, 1)

  // Past open TTL and forge fails -> last-known stale + error TTL suppresses retries
  clock += 40_000
  mode = "fail"
  const r3 = await reader.read(ref)
  assert.equal(r3.state, "open")
  assert.equal(r3.source, "cache")
  assert.equal(r3.stale, true)
  assert.equal(calls, 2)

  clock += 10_000
  const r4 = await reader.read(ref)
  assert.equal(r4.state, "open")
  assert.equal(r4.stale, true)
  assert.equal(calls, 2)

  // Past error TTL -> refetches and caches terminal merged state for 600s
  clock += 60_000
  mode = "merged"
  const r5 = await reader.read(ref)
  assert.equal(r5.state, "merged")
  assert.equal(r5.source, "forge")
  assert.equal(r5.stale, false)
  assert.equal(calls, 3)

  clock += 500_000
  const r6 = await reader.read(ref)
  assert.equal(r6.state, "merged")
  assert.equal(r6.source, "cache")
  assert.equal(r6.stale, false)
  assert.equal(calls, 3)
})

test("createRailPrReader dedups in-flight calls, bounds concurrency, maxPerRefresh, and cache size", async () => {
  let active = 0
  let peak = 0
  let calls = 0
  const reader = createRailPrReader({
    maxConcurrent: 3,
    maxPerRefresh: 12,
    maxCacheEntries: 5,
    run: async (_cmd, args) => {
      calls += 1
      active += 1
      peak = Math.max(peak, active)
      await new Promise((r) => setTimeout(r, 10))
      active -= 1
      const num = Number(args.at(-1).split("/").at(-1))
      return prJson(num % 2 === 0 ? "closed" : "open", num % 2 === 0)
    },
  })

  // In-flight dedup on identical ref
  const same = { forge: "github", repo: "org/repo", number: 42 }
  const [a, b] = await Promise.all([reader.read(same), reader.read(same)])
  assert.equal(calls, 1)
  assert.deepEqual(a, b)

  // readBatch respects maxPerRefresh=12 and maxConcurrent=3
  calls = 0
  peak = 0
  const refs = Array.from({ length: 15 }, (_, i) => ({ forge: "github", repo: "org/repo", number: i + 1 }))
  const batch = await reader.readBatch(refs)
  assert.equal(batch.size, 15)
  assert.equal(calls, 12)
  assert.ok(peak <= 3, `Expected peak concurrency <= 3, got ${peak}`)
  assert.equal(reader.cacheSize(), 5)
  assert.equal(batch.get("github:org/repo#15").source, "unavailable")
})

test("collectRailEvidence attaches landing and reconciled prState while keeping entry.pr strict", async () => {
  const order = {
    id: "escoffier-automation-rollout",
    updatedAt: 1_700_000_000_000,
    nodes: [
      { id: "notify", station: "escoffier", state: "done", held: false, source: "build:1" },
    ],
  }
  const snap = {
    orders: [order],
    tasks: [{ id: "dispatch:escoffier-automation-rollout:notify", state: "sent", due: 1_700_000_000_000, result: { sentAt: 1_700_000_000_000 } }],
    records: [
      { space: "delivery", key: "dispatch:escoffier-automation-rollout:notify", data: { ref: { number: 6 } } },
    ],
  }
  const policy = {
    profile: "home",
    stationsById: new Map([["escoffier", { id: "escoffier", forgeRepo: "patrick-leb/escoffier" }]]),
    manifestsById: new Map([["escoffier", { forge: { type: "github" }, landing: "merge" }]]),
  }
  const prCalls = []
  const evidence = await collectRailEvidence({
    ctx: {},
    snap,
    policy,
    kitchenHome: "/nonexistent",
    readBoard: () => ({ ok: false }),
    readPrStatus: async (ref) => {
      prCalls.push(ref)
      return { state: "merged", checkedAt: 1_700_000_000_500, source: "forge", stale: false }
    },
  })

  const entry = evidence.get("dispatch:escoffier-automation-rollout:notify")
  assert.deepEqual(prCalls, [{ forge: "github", repo: "patrick-leb/escoffier", number: 6 }])
  assert.deepEqual(Object.keys(entry.pr).sort(), ["number", "url"])
  assert.equal(entry.pr.number, 6)
  assert.equal(entry.pr.url, "https://github.com/patrick-leb/escoffier/pull/6")
  assert.equal(entry.landing, "merge")
  assert.deepEqual(entry.prState, {
    state: "merged",
    checkedAt: 1_700_000_000_500,
    source: "forge",
    stale: false,
  })
})

test("collectRailEvidence uses readPrBatch so cached PRs beyond maxPerRefresh are never dropped to unknown", async () => {
  let clock = 1_700_000_000_000
  const fetched = []
  const reader = createRailPrReader({
    now: () => clock,
    maxPerRefresh: 12,
    openTtlMs: 60_000,
    terminalTtlMs: 600_000,
    run: async (_cmd, args) => {
      const num = Number(args.at(-1).split("/").at(-1))
      fetched.push(num)
      return prJson(num >= 13 ? "closed" : "open", num >= 13)
    },
  })

  // Pre-warm cache for PRs #13, #14, #15 (which will sort AFTER uncached #1..#12).
  await reader.readBatch([13, 14, 15].map((number) => ({ forge: "github", repo: "patrick-leb/escoffier", number })))
  assert.deepEqual(fetched.sort((a, b) => a - b), [13, 14, 15])
  fetched.length = 0

  const orders = Array.from({ length: 15 }, (_, i) => {
    const num = i + 1
    return {
      id: `ord-${num}`,
      updatedAt: clock - num * 1000,
      nodes: [{ id: "step", station: "escoffier", state: num <= 12 ? "reserved" : "done", held: false, source: `build:${num}` }],
    }
  })
  const snap = {
    orders,
    tasks: orders.map((o, i) => ({
      id: `dispatch:${o.id}:step`,
      state: "sent",
      due: clock - (i + 1) * 1000,
      result: { sentAt: clock - (i + 1) * 1000 },
    })),
    records: orders.map((o, i) => ({
      space: "delivery",
      key: `dispatch:${o.id}:step`,
      data: { ref: { number: i + 1 } },
    })),
  }
  const policy = {
    profile: "home",
    stationsById: new Map([["escoffier", { id: "escoffier", forgeRepo: "patrick-leb/escoffier" }]]),
    manifestsById: new Map([["escoffier", { forge: { type: "github" }, landing: "merge" }]]),
  }

  const evidence = await collectRailEvidence({
    ctx: {},
    snap,
    policy,
    kitchenHome: "/nonexistent",
    readBoard: () => ({ ok: false }),
    readPrStatus: reader.read,
    readPrBatch: reader.readBatch,
  })

  // Uncached PRs #1..#12 consume the 12-refresh budget; cached #13..#15 return from cache without re-fetching.
  assert.equal(fetched.length, 12)
  assert.deepEqual(fetched.sort((a, b) => a - b), Array.from({ length: 12 }, (_, i) => i + 1))

  for (let num = 1; num <= 12; num += 1) {
    assert.equal(evidence.get(`dispatch:ord-${num}:step`).prState.state, "open")
    assert.equal(evidence.get(`dispatch:ord-${num}:step`).prState.source, "forge")
  }
  for (let num = 13; num <= 15; num += 1) {
    const prState = evidence.get(`dispatch:ord-${num}:step`).prState
    assert.equal(prState.state, "merged", `PR #${num} must stay merged from cache`)
    assert.equal(prState.source, "cache")
    assert.equal(prState.stale, false)
  }
})
