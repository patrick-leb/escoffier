import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import test from "node:test"
import {
  collectScorecard,
  computeCacheHitPct,
  isSqliteBusyError,
  median,
} from "../../src/telemetry/scorecard.js"

const DAY_MS = 86_400_000
const HOUR_MS = 3_600_000
const NOW = Date.parse("2026-12-24T12:00:00.000Z")

function makeTempDir(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "escoffier-telemetry-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function createPassDb(filePath, { orders = [], tasks = [], events = [], records = [] } = {}) {
  const db = new DatabaseSync(filePath)
  try {
    db.exec(`
      CREATE TABLE metadata (singleton INTEGER PRIMARY KEY CHECK(singleton=1), profile TEXT NOT NULL);
      CREATE TABLE orders (id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE tasks (id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE events (rev INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, type TEXT NOT NULL,
                           now INTEGER NOT NULL, digest TEXT NOT NULL, receipt TEXT NOT NULL);
      CREATE TABLE records (space TEXT, key TEXT, version INTEGER NOT NULL, data TEXT NOT NULL,
                            PRIMARY KEY(space, key));
    `)
    db.prepare("INSERT INTO metadata VALUES (1, 'home')").run()
    const insOrder = db.prepare("INSERT INTO orders VALUES (?, ?)")
    for (const o of orders) insOrder.run(o.id, JSON.stringify(o))
    const insTask = db.prepare("INSERT INTO tasks VALUES (?, ?)")
    for (const tk of tasks) insTask.run(tk.id, JSON.stringify(tk))
    const insEvent = db.prepare("INSERT INTO events (id, type, now, digest, receipt) VALUES (?, ?, ?, ?, ?)")
    for (const ev of events) {
      insEvent.run(ev.id, ev.type, ev.now, ev.digest ?? "d", JSON.stringify(ev.receipt ?? {}))
    }
    const insRec = db.prepare("INSERT INTO records VALUES (?, ?, ?, ?)")
    for (const r of records) {
      insRec.run(r.space, r.key, r.version ?? 1, JSON.stringify(r.data))
    }
  } finally {
    db.close()
  }
}

function createOpencodeDb(filePath, { sessions = [], messages = [], parts = [] } = {}) {
  const db = new DatabaseSync(filePath)
  try {
    db.exec(`
      CREATE TABLE session_v2 (
        id TEXT PRIMARY KEY,
        parent_id TEXT,
        agent TEXT,
        model TEXT,
        tokens_input INTEGER,
        tokens_output INTEGER,
        tokens_reasoning INTEGER,
        tokens_cache_read INTEGER,
        tokens_cache_write INTEGER,
        time_created INTEGER,
        time_updated INTEGER,
        time_busy INTEGER,
        time_idle INTEGER,
        idle_outcome TEXT,
        resume_attempts INTEGER
      );
      CREATE TABLE session_message (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        type TEXT NOT NULL,
        seq INTEGER,
        time_created INTEGER,
        time_updated INTEGER,
        data TEXT NOT NULL
      );
      CREATE TABLE session_part (
        message_id TEXT,
        session_id TEXT NOT NULL,
        ordinal INTEGER,
        type TEXT NOT NULL,
        call_id TEXT,
        time_created INTEGER,
        time_updated INTEGER,
        data TEXT NOT NULL
      );
    `)
    const insSession = db.prepare(`
      INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    for (const s of sessions) {
      insSession.run(
        s.id,
        s.parent_id ?? null,
        s.agent ?? null,
        s.model ?? null,
        s.tokens_input ?? 0,
        s.tokens_output ?? 0,
        s.tokens_reasoning ?? 0,
        s.tokens_cache_read ?? 0,
        s.tokens_cache_write ?? 0,
        s.time_created ?? null,
        s.time_updated ?? null,
        s.time_busy ?? null,
        s.time_idle ?? null,
        s.idle_outcome ?? null,
        s.resume_attempts ?? 0,
      )
    }
    const insMsg = db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)")
    for (const m of messages) {
      insMsg.run(
        m.id,
        m.session_id,
        m.type,
        m.seq ?? 1,
        m.time_created ?? null,
        m.time_updated ?? null,
        m.raw ?? JSON.stringify(m.data),
      )
    }
    const insPart = db.prepare("INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    for (const p of parts) {
      insPart.run(
        p.message_id ?? "m1",
        p.session_id,
        p.ordinal ?? 0,
        p.type,
        p.call_id ?? null,
        p.time_created ?? null,
        p.time_updated ?? null,
        p.raw ?? JSON.stringify(p.data),
      )
    }
  } finally {
    db.close()
  }
}

test("per-order metrics across pass.sqlite, opencode.db session tree, and board.json", (t) => {
  const dir = makeTempDir(t)
  const passDbPath = path.join(dir, "pass.sqlite")
  const opencodeDbPath = path.join(dir, "opencode.db")
  const stateDir = path.join(dir, "state")
  mkdirSync(path.join(stateDir, "escoffier"), { recursive: true })

  const startedAt = NOW - 2 * DAY_MS
  const endedAt = startedAt + 600_000

  createPassDb(passDbPath, {
    orders: [
      {
        id: "ord-1",
        createdAt: startedAt,
        updatedAt: endedAt,
        nodes: [
          { id: "n1", station: "escoffier", source: "github:acme/repo#1", after: [], state: "done", held: false, attempt: 2 },
        ],
      },
    ],
    tasks: [
      {
        id: "dispatch:ord-1:n1:2",
        kind: "station",
        target: "escoffier",
        payload: { orderId: "ord-1", nodeId: "n1", source: "github:acme/repo#1" },
        state: "done",
        attempt: 2,
        result: { outcome: "done", ref: { forge: "github", repo: "acme/repo", number: 12 } },
      },
    ],
    events: [
      {
        id: "retry-ord-1-n1",
        type: "retry",
        now: startedAt + 1000,
        receipt: { id: "n1", source: "github:acme/repo#1", station: "escoffier", state: "waiting", attempt: 2 },
      },
    ],
    records: [
      {
        space: "delivery",
        key: "del-1",
        data: {
          taskId: "dispatch:ord-1:n1:2",
          stationId: "escoffier",
          outcome: "done",
          ref: { forge: "github", repo: "acme/repo", number: 12 },
          reportedAt: endedAt,
        },
      },
      {
        space: "decision",
        key: "dec-1",
        data: { orderId: "ord-1", nodeId: "n1", kind: "human_decision", status: "approved", createdAt: startedAt + 2000 },
      },
      {
        space: "followthrough",
        key: "ft-1",
        data: { orderId: "ord-1", nodeId: "n1", escalated: true, nudges: 1, recovers: 0, updatedAt: endedAt },
      },
    ],
  })

  createOpencodeDb(opencodeDbPath, {
    sessions: [
      { id: "s-root", parent_id: null, agent: "chef-de-partie", time_created: startedAt, time_idle: endedAt, idle_outcome: "succeeded" },
      { id: "s-coder", parent_id: "s-root", agent: "cook-coder", time_created: startedAt + 1000, time_idle: endedAt - 5000, idle_outcome: "succeeded" },
      { id: "s-rev1", parent_id: "s-root", agent: "cook-reviewer", time_created: startedAt + 2000, time_idle: endedAt - 1000, idle_outcome: "succeeded" },
      { id: "s-rev2", parent_id: "s-root", agent: "cook-reviewer", time_created: startedAt + 3000, time_idle: endedAt, idle_outcome: "succeeded" },
    ],
    messages: [
      { id: "m-user", session_id: "s-root", type: "user", data: { metadata: { orderId: "ord-1", nodeId: "n1", stationId: "escoffier" }, text: "secret brief" } },
      {
        id: "m-chef-1",
        session_id: "s-root",
        type: "assistant",
        data: { agent: "chef-de-partie", tokens: { input: 1000, output: 200, reasoning: 100, cache: { read: 4000, write: 500 } }, time: { created: startedAt, completed: startedAt + 500 } },
      },
      {
        id: "m-chef-2",
        session_id: "s-root",
        type: "assistant",
        data: { agent: "chef-de-partie", tokens: { input: 500, output: 100, reasoning: 0, cache: { read: 1000, write: 0 } } },
      },
      {
        id: "m-coder-1",
        session_id: "s-coder",
        type: "assistant",
        data: { agent: "cook-coder", tokens: { input: 2000, output: 500, reasoning: 200, cache: { read: 8000, write: 1000 } } },
      },
      {
        id: "m-comp-1",
        session_id: "s-coder",
        type: "compaction",
        data: { status: "completed", tokens: { input: 500, output: 200, reasoning: 0, cache: { read: 0, write: 0 } } },
      },
    ],
    parts: [
      { session_id: "s-root", type: "tool", data: { name: "read", state: { status: "completed", input: "secret" } } },
      { session_id: "s-root", type: "tool", data: { name: "grep", state: { status: "completed" } } },
      { session_id: "s-root", type: "tool", data: { name: "read", state: { status: "completed" } } },
      { session_id: "s-coder", type: "tool", data: { name: "read", state: { status: "completed" } } },
    ],
  })

  writeFileSync(
    path.join(stateDir, "escoffier", "board.json"),
    JSON.stringify({
      stationId: "escoffier",
      active: [],
      history: [{ ticket: "ord-1-n1", branch: "chef/escoffier/ord-1-n1", counters: { internalReviewRounds: 4 }, state: "closed" }],
    }),
  )

  const scorecard = collectScorecard({
    passDbPath,
    opencodeDbPath,
    stateDir,
    now: NOW,
    noGh: true,
  })

  assert.equal(scorecard.orders.length, 1)
  const o = scorecard.orders[0]
  assert.equal(o.orderId, "ord-1")
  assert.deepEqual(o.stations, ["escoffier"])
  assert.equal(o.outcome, "done")
  assert.equal(o.durationMs, 600_000)
  // input: 1000+500+2000+500=4000, output: 200+100+500+200=1000, reasoning: 300, cacheRead: 13000, cacheWrite: 1500
  assert.equal(o.tokensInput, 4000)
  assert.equal(o.tokensOutput, 1000)
  assert.equal(o.tokensReasoning, 300)
  assert.equal(o.tokensCacheRead, 13000)
  assert.equal(o.tokensCacheWrite, 1500)
  assert.equal(o.totalTokens, 19800)
  // promptTokens = 4000 + 13000 + 1500 = 18500; cacheHitPct = round(13000/18500*100, 1) = 70.3
  assert.equal(o.cacheHitPct, 70.3)
  assert.equal(o.orchestratorTurns, 2)
  // peakContext = max(1000+4000+500=5500, 500+1000=1500, 2000+8000+1000=11000)
  assert.equal(o.peakContext, 11000)
  assert.equal(o.chefDirectReads, 2)
  assert.equal(o.chefDirectGreps, 1)
  assert.equal(o.chefDirectReadGrep, 3)
  assert.equal(o.reviewRounds, 4)
  assert.equal(o.reviewRoundsSource, "board")
  assert.equal(o.escalations, 1)
  // nodeAttemptRetries=1, retryEvents=1 => max(1,1)=1 + extraTaskAttempts=1 => 2
  assert.equal(o.retries, 2)

  // Ensure no message text leaked anywhere in JSON output
  const serialized = JSON.stringify(scorecard)
  assert.equal(serialized.includes("secret brief"), false)
})

test("malformed OpenCode rows do not hide siblings or disable per-session fallback", (t) => {
  const dir = makeTempDir(t)
  const opencodeDbPath = path.join(dir, "opencode.db")
  createOpencodeDb(opencodeDbPath, {
    sessions: [
      { id: "root", agent: "chef-de-partie", time_created: NOW },
      { id: "a", parent_id: "root", tokens_input: 999 },
      { id: "b", parent_id: "root", tokens_input: 10, tokens_output: 2, tokens_cache_read: 5 },
    ],
    messages: [
      { id: "bad-user", session_id: "root", type: "user", raw: "{" },
      { id: "user", session_id: "root", type: "user", data: { metadata: { orderId: "ord" } } },
      { id: "bad-turn", session_id: "b", type: "assistant", raw: "{" },
      { id: "turn", session_id: "a", type: "assistant", data: { tokens: { input: 5 } } },
    ],
    parts: [
      { session_id: "root", type: "tool", raw: "{" },
      { session_id: "root", type: "tool", data: { name: "grep" } },
    ],
  })
  const result = collectScorecard({ passDbPath: path.join(dir, "missing"), opencodeDbPath, now: NOW, noGh: true })
  assert.deepEqual(result.warnings.map((w) => w.source), ["pass"])
  const [order] = result.recentOrders
  assert.equal(order.totalTokens, 22)
  assert.equal(order.cacheHitPct, 25)
  assert.equal(order.peakContext, 5)
  assert.equal(order.chefDirectGreps, 1)
})

test("board and retry matches respect station, node and order boundaries", (t) => {
  const stateDir = makeTempDir(t)
  const passDbPath = path.join(stateDir, "pass.sqlite")
  createPassDb(passDbPath, {
    orders: [{ id: "ord-1", nodes: [{ station: "a", id: "n1" }, { station: "b", id: "n2" }] }],
    events: ["retry:ord-1:n1", "retry:ord-10:n1"].map((id) => ({ id, type: "retry", now: NOW })),
  })
  mkdirSync(path.join(stateDir, "a"))
  const counters = { internalReviewRounds: 2 }
  writeFileSync(path.join(stateDir, "a", "board.json"), JSON.stringify({
    active: [{ branch: "chef/a/ord-1-n1", counters }],
    history: [
      { ticket: "ord-1-2", counters },
      { ticket: "ord-1-n2", counters },
      { branch: "chef/a/ord-1-n10", counters },
    ],
  }))
  const [order] = collectScorecard({
    passDbPath, stateDir, opencodeDbPath: path.join(stateDir, "missing"), noGh: true,
  }).orders
  assert.equal(order.reviewRounds, 2)
  assert.equal(order.retries, 1)
})

test("cacheHitPct returns null on zero, null, or NaN denominators and median handles even/odd", () => {
  assert.equal(computeCacheHitPct(0, 0), null)
  assert.equal(computeCacheHitPct(500, 0), null)
  assert.equal(computeCacheHitPct(500, null), null)
  assert.equal(computeCacheHitPct(null, 500), null)
  assert.equal(computeCacheHitPct(500, Number.NaN), null)
  assert.equal(computeCacheHitPct(500, -10), null)
  assert.equal(computeCacheHitPct(400, 1000), 40)

  assert.equal(median([]), null)
  assert.equal(median([null, undefined, Number.NaN]), null)
  assert.equal(median([10, 2, 8]), 8)
  assert.equal(median([10, 2, 8, 4]), 6)
})

test("rolling 4-week baseline vs 7-day recent window boundaries and anomaly flags", (t) => {
  const dir = makeTempDir(t)
  const passDbPath = path.join(dir, "pass.sqlite")
  const opencodeDbPath = path.join(dir, "opencode.db")

  const orders = [
    // Baseline orders (inside [NOW-35d, NOW-7d))
    { id: "b1", createdAt: NOW - 10 * DAY_MS, updatedAt: NOW - 10 * DAY_MS + 100_000, nodes: [{ id: "n1", station: "s1", state: "done" }] },
    { id: "b2", createdAt: NOW - 20 * DAY_MS, updatedAt: NOW - 20 * DAY_MS + 200_000, nodes: [{ id: "n1", station: "s1", state: "done" }] },
    // Exact boundary: NOW - 7d is inside recent window, NOT baseline
    { id: "r-edge", createdAt: NOW - 7 * DAY_MS - 60_000, updatedAt: NOW - 7 * DAY_MS, nodes: [{ id: "n1", station: "s1", state: "done" }] },
    // Outside baseline (older than 35d) -> ignored in both buckets
    { id: "old", createdAt: NOW - 40 * DAY_MS, updatedAt: NOW - 40 * DAY_MS + 900_000, nodes: [{ id: "n1", station: "s1", state: "done" }] },
    // Recent outlier + silent failure + review churn
    { id: "r-bad", createdAt: NOW - 1 * DAY_MS, updatedAt: NOW - 1 * DAY_MS + 2_000_000, nodes: [{ id: "n1", station: "s1", state: "done", attempt: 3 }] },
  ]

  createPassDb(passDbPath, {
    orders,
    records: [
      { space: "delivery", key: "d-b1", data: { orderId: "b1", outcome: "done", ref: { forge: "github", repo: "acme/app", number: 1 } } },
    ],
  })

  createOpencodeDb(opencodeDbPath, {
    sessions: [
      { id: "s-b1", agent: "chef-de-partie", tokens_input: 50_000, tokens_cache_read: 50_000, idle_outcome: "succeeded" },
      { id: "s-b2", agent: "chef-de-partie", tokens_input: 100_000, tokens_cache_read: 100_000, idle_outcome: "succeeded" },
      { id: "s-re", agent: "chef-de-partie", tokens_input: 80_000, tokens_cache_read: 80_000, idle_outcome: "succeeded" },
      { id: "s-old", agent: "chef-de-partie", tokens_input: 999_999, idle_outcome: "succeeded" },
      { id: "s-rb", agent: "chef-de-partie", time_created: NOW - 1 * DAY_MS, time_idle: NOW - 1 * DAY_MS + 2_000_000, idle_outcome: "succeeded" },
      { id: "s-rb-child", parent_id: "s-rb", agent: "cook-coder", idle_outcome: "failed" },
      { id: "s-rb-rev1", parent_id: "s-rb", agent: "cook-reviewer", idle_outcome: "succeeded" },
      { id: "s-rb-rev2", parent_id: "s-rb", agent: "cook-reviewer", idle_outcome: "succeeded" },
      { id: "s-rb-rev3", parent_id: "s-rb", agent: "cook-reviewer", idle_outcome: "succeeded" },
    ],
    messages: [
      { id: "mb1", session_id: "s-b1", type: "user", data: { metadata: { orderId: "b1" } } },
      { id: "mb2", session_id: "s-b2", type: "user", data: { metadata: { orderId: "b2" } } },
      { id: "mre", session_id: "s-re", type: "user", data: { metadata: { orderId: "r-edge" } } },
      { id: "mold", session_id: "s-old", type: "user", data: { metadata: { orderId: "old" } } },
      { id: "mrb", session_id: "s-rb", type: "user", data: { metadata: { orderId: "r-bad" } } },
      {
        id: "mrb-a",
        session_id: "s-rb",
        type: "assistant",
        data: { agent: "chef-de-partie", tokens: { input: 350_000, output: 10_000, reasoning: 0, cache: { read: 50_000, write: 0 } } },
      },
    ],
    parts: [
      { session_id: "s-rb", type: "tool", data: { name: "read", state: { status: "completed" } } },
      { session_id: "s-rb", type: "tool", data: { name: "grep", state: { status: "completed" } } },
      { session_id: "s-rb", type: "tool", data: { name: "read", state: { status: "error", error: { type: "ENOENT", message: "do not leak" } } } },
      { session_id: "s-rb-child", type: "tool", data: { name: "shell", state: { status: "completed", metadata: { exit: 2 } } } },
    ],
  })

  const ghRunner = () =>
    JSON.stringify([
      {
        number: 42,
        title: "Stale PR",
        url: "https://github.com/acme/app/pull/42",
        isDraft: false,
        createdAt: new Date(NOW - 80 * HOUR_MS).toISOString(),
        updatedAt: new Date(NOW - 60 * HOUR_MS).toISOString(),
        headRefName: "feat/stale",
        reviewRequests: [{ login: "reviewer" }],
        reviews: [],
        author: { login: "alice" },
        labels: [{ name: "needs-human" }],
      },
      {
        number: 43,
        title: "Draft PR",
        url: "https://github.com/acme/app/pull/43",
        isDraft: true,
        createdAt: new Date(NOW - 100 * HOUR_MS).toISOString(),
        updatedAt: new Date(NOW - 100 * HOUR_MS).toISOString(),
        headRefName: "wip",
        reviewRequests: [],
        reviews: [],
        author: { login: "bob" },
        labels: [],
      },
    ])

  const scorecard = collectScorecard({
    passDbPath,
    opencodeDbPath,
    stateDir: path.join(dir, "missing-state"),
    now: NOW,
    ghRunner,
  })

  assert.equal(scorecard.window.baselineCount, 2)
  assert.equal(scorecard.window.recentCount, 2)
  assert.equal(scorecard.metrics.totalTokens.baselineMedian, 150_000)
  assert.equal(scorecard.metrics.durationMs.baselineMedian, 150_000)

  // Efficiency outlier on r-bad (totalTokens 410000 > max(300000,200000), peakContext 400000 > 80000, durationMs 2000000 > 1800000, chefDirectReadGrep=3, cacheHitPct=12.5% < 40%)
  assert.equal(scorecard.flags.efficiencyOutliers.length, 1)
  assert.equal(scorecard.flags.efficiencyOutliers[0].orderId, "r-bad")
  assert.ok(scorecard.flags.efficiencyOutliers[0].reasons.length >= 4)

  // Review churn on r-bad (reviewRounds=3, retries=2)
  assert.equal(scorecard.flags.reviewChurn.length, 1)
  assert.equal(scorecard.flags.reviewChurn[0].orderId, "r-bad")
  assert.equal(scorecard.flags.reviewChurn[0].reviewRounds, 3)

  // Silent failure on r-bad (read error + shell exit 2 + failed child session)
  assert.equal(scorecard.flags.silentFailures.length, 1)
  const sf = scorecard.flags.silentFailures[0]
  assert.equal(sf.orderId, "r-bad")
  assert.equal(sf.toolErrors, 2)
  assert.equal(sf.failedChildSessions, 1)
  assert.deepEqual(sf.tools, { read: 1, shell: 1 })
  assert.equal(JSON.stringify(scorecard).includes("do not leak"), false)

  // Stale PRs: #42 flagged, draft #43 skipped
  assert.equal(scorecard.flags.stalePrs.available, true)
  assert.equal(scorecard.flags.stalePrs.items.length, 1)
  assert.equal(scorecard.flags.stalePrs.items[0].number, 42)
  assert.deepEqual(scorecard.flags.stalePrs.items[0].reasons, ["pending_review_request", "needs-human", "unapproved"])
})

test("graceful handling for missing DBs, empty DBs, gh errors, and busy detector", (t) => {
  const dir = makeTempDir(t)

  // Both missing
  const bothMissing = collectScorecard({
    passDbPath: path.join(dir, "nope-pass.sqlite"),
    opencodeDbPath: path.join(dir, "nope-oc.db"),
    stateDir: path.join(dir, "nope-state"),
    now: NOW,
    noGh: true,
  })
  assert.equal(bothMissing.sources.passAvailable, false)
  assert.equal(bothMissing.sources.opencodeAvailable, false)
  assert.equal(bothMissing.warnings.length, 2)
  assert.equal(bothMissing.flags.stalePrs.available, false)
  assert.equal(bothMissing.flags.stalePrs.reason, "disabled")

  // Pass exists, opencode missing
  const passOnlyPath = path.join(dir, "pass-only.sqlite")
  createPassDb(passOnlyPath, {
    orders: [{ id: "po-1", createdAt: NOW - 1000, updatedAt: NOW, nodes: [{ id: "n1", station: "st", state: "done" }] }],
  })
  const passOnly = collectScorecard({
    passDbPath: passOnlyPath,
    opencodeDbPath: path.join(dir, "missing-oc.db"),
    now: NOW,
    noGh: true,
  })
  assert.equal(passOnly.orders.length, 1)
  assert.equal(passOnly.orders[0].totalTokens, null)
  assert.equal(passOnly.orders[0].cacheHitPct, null)
  assert.equal(passOnly.orders[0].reviewRoundsSource, "none")

  // Empty DBs with no tables
  const emptyPass = path.join(dir, "empty-pass.sqlite")
  const emptyOc = path.join(dir, "empty-oc.db")
  new DatabaseSync(emptyPass).close()
  new DatabaseSync(emptyOc).close()
  const emptyRes = collectScorecard({
    passDbPath: emptyPass,
    opencodeDbPath: emptyOc,
    now: NOW,
    repos: ["acme/repo"],
    ghRunner: () => {
      const err = new Error("spawn gh ENOENT")
      err.code = "ENOENT"
      throw err
    },
  })
  assert.equal(emptyRes.orders.length, 0)
  assert.equal(emptyRes.flags.stalePrs.available, false)
  assert.equal(emptyRes.flags.stalePrs.reason, "gh_not_found")

  const badJsonRes = collectScorecard({
    passDbPath: emptyPass,
    opencodeDbPath: emptyOc,
    now: NOW,
    repos: ["acme/repo"],
    ghRunner: () => "{not-json",
  })
  assert.equal(badJsonRes.flags.stalePrs.available, false)
  assert.equal(badJsonRes.flags.stalePrs.reason, "invalid_json")

  const calls = []
  const timeout = collectScorecard({
    passDbPath: emptyPass,
    opencodeDbPath: emptyOc,
    repos: ["-bad/app", "../app", "owner/..", "acme-org/.github"],
    ghRunner(args) {
      calls.push(args[3])
      throw Object.assign(new Error("private stderr"), { code: "ETIMEDOUT" })
    },
  })
  assert.deepEqual(calls, ["acme-org/.github"])
  assert.equal(timeout.flags.stalePrs.reason, "timeout")
  assert.doesNotMatch(JSON.stringify(timeout), /private stderr/)

  // Busy/locked detector
  assert.equal(isSqliteBusyError({ errcode: 5 }), true)
  assert.equal(isSqliteBusyError({ errcode: 262 }), true) // 262 & 0xff === 6
  assert.equal(isSqliteBusyError(new Error("database is locked")), true)
  assert.equal(isSqliteBusyError(new Error("no such table")), false)
})

test("CLI outputs valid JSON and Markdown with --no-gh and rejects invalid numeric flags", (t) => {
  const dir = makeTempDir(t)
  const passDbPath = path.join(dir, "pass.sqlite")
  const opencodeDbPath = path.join(dir, "opencode.db")
  createPassDb(passDbPath, {
    orders: [{ id: "cli-1", createdAt: NOW - 5000, updatedAt: NOW, nodes: [{ id: "n1", station: "escoffier", state: "done" }] }],
  })
  createOpencodeDb(opencodeDbPath)

  const cliPath = path.resolve("src/telemetry/cli.js")
  assert.throws(() => execFileSync(process.execPath, [cliPath, "--profile", "../bad", "--no-gh"],
    { stdio: "pipe" }), /expected home or work/)
  const jsonOut = execFileSync(
    process.execPath,
    [
      cliPath,
      "--pass-db",
      passDbPath,
      "--opencode-db",
      opencodeDbPath,
      "--state-dir",
      path.join(dir, "state"),
      "--now",
      new Date(NOW).toISOString(),
      "--format",
      "json",
      "--no-gh",
    ],
    { encoding: "utf8" },
  )
  const parsed = JSON.parse(jsonOut)
  assert.equal(parsed.window.recentCount, 1)
  assert.equal(parsed.recentOrders[0].orderId, "cli-1")
  assert.equal(parsed.flags.stalePrs.reason, "disabled")

  const mdOut = execFileSync(
    process.execPath,
    [
      cliPath,
      "--pass-db",
      passDbPath,
      "--opencode-db",
      opencodeDbPath,
      "--now",
      String(NOW),
      "--format",
      "markdown",
      "--no-gh",
    ],
    { encoding: "utf8" },
  )
  assert.match(mdOut, /# Kitchen Scorecard Digest/)
  assert.match(mdOut, /`cli-1`/)
  assert.match(mdOut, /Unavailable \(disabled\)/)

  assert.throws(() => {
    execFileSync(process.execPath, [cliPath, "--window-days", "abc"], { stdio: "pipe" })
  })
})
