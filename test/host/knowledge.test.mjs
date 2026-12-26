import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { registerPreCompactionHook } from "../../src/host/compaction.js"
import { HEAD_AGENT_ID, KNOWLEDGE_SPACE, STATION_AGENT_ID, ABOYEUR_AGENT_ID } from "../../src/host/constants.js"
import { resolveStationIdFromBinding, start } from "../../src/host/index.js"
import { PROBLEM_SPACE } from "../../src/host/problems.js"
import {
  MAX_KNOWLEDGE_BYTES,
  MAX_KNOWLEDGE_ENTRIES,
  MAX_KNOWLEDGE_TEXT_LEN,
  applyKnowledgeDiffs,
  createKnowledgeTool,
  handleCompactionEvent,
  parseKnowledgeDiffs,
  pumpKnowledgeTasks,
  retrieveKnowledge,
  scrubSecrets,
} from "../../src/host/knowledge.js"
import { openPass } from "../../src/pass/index.js"

function makeSandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "escoffier-knowledge-"))
  return {
    dir,
    dbPath: path.join(dir, "pass.sqlite"),
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true })
    },
  }
}

function makeAssertHeadCaller(allowed = true) {
  return (context) => {
    if (!allowed || context?.agent !== HEAD_AGENT_ID || !context?.sessionID) {
      return { ok: false, code: "denied", reason: "caller_not_head_chef" }
    }
    return { ok: true }
  }
}

async function openTestPass(sandbox) {
  return openPass({ file: sandbox.dbPath, profile: "home" })
}

test("pre-compaction hook enqueues durable knowledge task, injects diff prompt with existing IDs, and is idempotent", async (t) => {
  const sb = makeSandbox()
  t.after(() => sb.cleanup())
  const pass = await openTestPass(sb)
  t.after(() => pass.close())

  let clock = 1_700_000_000_000
  const now = () => clock

  // Seed an existing knowledge entry so the prompt references its ID.
  const seeded = await applyKnowledgeDiffs({
    pass,
    stationId: "alpha",
    diffs: [{ op: "add", id: "ent-1", kind: "decision", text: "Use Node test runner", scope: "station", userDecision: true }],
    now,
    provenance: { source: "seed", sessionID: "sess-0", orderId: "ord-1" },
    allowUserDecision: true,
  })
  assert.equal(seeded.ok, true)

  let registeredCallback = null
  const ctx = {
    session: {
      async hook(name, cb) {
        assert.equal(name, "compaction")
        registeredCallback = cb
        return { async dispose() {} }
      },
    },
  }

  const regs = await registerPreCompactionHook({
    ctx,
    pass,
    stationIdForSession: (sid) => (sid === "sess-alpha" ? "alpha" : null),
    now,
  })
  assert.equal(regs.length, 1)
  assert.equal(typeof registeredCallback, "function")

  const input = { sessionID: "sess-alpha", agent: "chef-de-partie", system: [], messages: [] }
  await registeredCallback(input)

  assert.equal(input.result, undefined)
  assert.equal(input.system.length, 1)
  assert.equal(input.system[0].type, "text")
  assert.match(input.system[0].text, /ent-1/)
  assert.match(input.system[0].text, /Use Node test runner/)
  assert.match(input.system[0].text, /add|replace|remove/i)

  const snap1 = await pass.read()
  const tasks1 = snap1.tasks.filter((task) => task.kind === "knowledge")
  assert.equal(tasks1.length, 1)
  assert.equal(tasks1[0].target, "alpha")
  assert.equal(tasks1[0].payload.sessionID, "sess-alpha")
  assert.equal(tasks1[0].payload.stationId, "alpha")
  assert.equal(tasks1[0].payload.phase, "consolidate")

  // Re-invoking for the same session/cycle must stay idempotent.
  clock += 5_000
  const input2 = { sessionID: "sess-alpha", agent: "chef-de-partie", system: [], messages: [] }
  await registeredCallback(input2)
  const snap2 = await pass.read()
  assert.equal(snap2.tasks.filter((task) => task.kind === "knowledge").length, 1)

  // Unbound session is ignored without touching Pass or system parts.
  const unbound = { sessionID: "sess-other", agent: "head-chef", system: [], messages: [] }
  await registeredCallback(unbound)
  assert.equal(unbound.system.length, 0)

  // Completing compaction #1 allows compaction #2 in the same session to enqueue a fresh task.
  await handleCompactionEvent({
    pass,
    ev: { type: "session.compaction.ended", data: { sessionID: "sess-alpha", text: "" } },
    sessionID: "sess-alpha",
    stationId: "alpha",
    now,
  })
  clock += 5_000
  const input3 = { sessionID: "sess-alpha", agent: "chef-de-partie", system: [], messages: [] }
  await registeredCallback(input3)
  const snap3 = await pass.read()
  assert.equal(snap3.tasks.filter((task) => task.kind === "knowledge").length, 2)
})

test("pre-compaction hook swallows all errors and never blocks compaction", async (t) => {
  const errors = []
  let callback = null
  const ctx = {
    session: {
      async hook(name, cb) {
        callback = cb
        return { async dispose() {} }
      },
    },
  }
  const brokenPass = {
    async read() {
      throw new Error("sqlite exploded")
    },
    async apply() {
      throw new Error("write exploded")
    },
  }

  await registerPreCompactionHook({
    ctx,
    pass: brokenPass,
    stationIdForSession: () => "alpha",
    now: () => 1_700_000_000_000,
    onError: (err) => errors.push(err),
  })

  const input = { sessionID: "sess-1", system: [] }
  await assert.doesNotReject(() => callback(input))
  assert.equal(errors.length, 1)
  assert.match(errors[0].message, /sqlite exploded/)
})

test("scrubSecrets redacts common tokens, keys, PEM blocks, JWTs, DB URLs, and avoids over-matching", () => {
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U"
  const samples = [
    ["Bearer eyJhbGciOiJIUzI1NiJ9.abcdef.ghijkl", /eyJhbGciOiJIUzI1NiJ9/],
    ["key is sk-proj-abcdefghijklmnopqrstuvwxyz123456", /sk-proj-/],
    [`stripe ${"sk_live_"}51AbcDefGhijKlmnOpqRstUv`, /sk_live_/],
    ["token ghp_1234567890abcdefghijklmnopqrstuv", /ghp_/],
    ["gitlab glpat-abcdefghijklmnopqrstuv", /glpat-/],
    ["aws AKIAIOSFODNN7EXAMPLE", /AKIAIOSFODNN7EXAMPLE/],
    ["password=superSecretPassword!", /superSecretPassword!/],
    ["DB_PASSWORD=myDbPassword123", /myDbPassword123/],
    ["GITHUB_TOKEN=tok_abc123456789", /tok_abc123456789/],
    ['{"password":"jsonSecretValue"}', /jsonSecretValue/],
    ['secret: "my-top-secret-value"', /my-top-secret-value/],
    ["-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----", /MIIEowIBAAKCAQEA/],
    ["url https://alice:s3cr3tPass@example.com/repo.git", /s3cr3tPass/],
    ["postgres://app:dbP4ssw0rd@db.internal:5432/prod", /dbP4ssw0rd/],
    [`jwt ${jwt}`, /dozjgNryP4J3jVmNHl0w5N/],
  ]
  for (const [raw, forbidden] of samples) {
    const out = scrubSecrets(raw)
    assert.doesNotMatch(out, forbidden, `Failed to scrub: ${raw}`)
    assert.match(out, /\[REDACTED\]/, `Missing redaction marker for: ${raw}`)
  }
  assert.equal(scrubSecrets("Use basic authentication for health checks"), "Use basic authentication for health checks")
})

test("applyKnowledgeDiffs handles add/replace/remove, scrubs secrets, rejects transcripts, deduplicates, and enforces caps", async (t) => {
  const sb = makeSandbox()
  t.after(() => sb.cleanup())
  const pass = await openTestPass(sb)
  t.after(() => pass.close())

  let clock = 1_700_000_000_000
  const now = () => clock++

  const res1 = await applyKnowledgeDiffs({
    pass,
    stationId: "alpha",
    diffs: [
      { op: "add", id: "e1", kind: "fact", text: "API uses Bearer secret_token_1234567890", scope: "station" },
      { op: "add", id: "e2", kind: "fact", text: "Build runs with npm run build", scope: "station" },
      // Duplicate with userDecision: true should win priority over e2 when allowed
      { op: "add", id: "e3", kind: "fact", text: "build runs with npm run build.", scope: "station", userDecision: true },
      // Multi-line transcript dump must be rejected
      {
        op: "add",
        id: "e-transcript",
        kind: "fact",
        text: "User: fix the bug\nAssistant: sure, checking file\nTool: read_file src/index.js\nAssistant: found issue\nUser: great\nAssistant: done",
        scope: "station",
      },
      // Bare secret with no useful text must be rejected
      { op: "add", id: "e-secret-only", kind: "fact", text: "sk-1234567890abcdefghijklmnopqrstuvwxyz", scope: "station" },
    ],
    now,
    provenance: { source: "compaction", sessionID: "sess-a", orderId: "ord-1" },
    allowUserDecision: true,
  })

  assert.equal(res1.ok, true)
  const snap1 = await pass.read()
  const rec1 = snap1.records.find((r) => r.space === KNOWLEDGE_SPACE && r.key === "alpha")
  assert.ok(rec1)
  assert.equal(rec1.data.entries.length, 2)
  assert.match(rec1.data.entries.find((e) => e.id === "e1").text, /API uses Bearer \[REDACTED\]/)
  assert.doesNotMatch(JSON.stringify(rec1.data), /secret_token_1234567890/)
  assert.doesNotMatch(JSON.stringify(rec1.data), /sk-1234567890/)

  const deduped = rec1.data.entries.find((e) => /npm run build/i.test(e.text))
  assert.ok(deduped)
  assert.equal(deduped.userDecision, true)
  assert.equal(rec1.data.entries.some((e) => e.id === "e-transcript"), false)
  assert.equal(rec1.data.entries.some((e) => e.id === "e-secret-only"), false)

  // Replace & remove (allowUserDecision: true for explicit removal of user-decided entry)
  const res2 = await applyKnowledgeDiffs({
    pass,
    stationId: "alpha",
    diffs: [
      { op: "replace", id: "e1", text: "API uses mTLS certificates" },
      { op: "remove", id: deduped.id },
    ],
    now,
    provenance: { source: "compaction", sessionID: "sess-b", orderId: null },
    allowUserDecision: true,
  })
  assert.equal(res2.ok, true)
  const rec2 = (await pass.read()).records.find((r) => r.space === KNOWLEDGE_SPACE && r.key === "alpha")
  assert.equal(rec2.data.entries.length, 1)
  assert.equal(rec2.data.entries[0].id, "e1")
  assert.equal(rec2.data.entries[0].text, "API uses mTLS certificates")
  // Provenance preserved on replace
  assert.equal(rec2.data.entries[0].provenance.sessionID, "sess-a")

  // Enforce entry count & text length caps while protecting userDecision entries
  const manyDiffs = [
    { op: "add", id: "keep-user", kind: "decision", text: "Always preserve user decision", scope: "station", userDecision: true },
  ]
  for (let i = 0; i < MAX_KNOWLEDGE_ENTRIES + 20; i++) {
    manyDiffs.push({
      op: "add",
      id: `bulk-${i}`,
      kind: "fact",
      text: `Bulk fact number ${i} ${"x".repeat(MAX_KNOWLEDGE_TEXT_LEN)}`,
      scope: "station",
    })
  }
  const res3 = await applyKnowledgeDiffs({ pass, stationId: "alpha", diffs: manyDiffs, now, allowUserDecision: true })
  assert.equal(res3.ok, true)
  const rec3 = (await pass.read()).records.find((r) => r.space === KNOWLEDGE_SPACE && r.key === "alpha")
  assert.ok(rec3.data.entries.length <= MAX_KNOWLEDGE_ENTRIES)
  assert.ok(Buffer.byteLength(JSON.stringify(rec3.data), "utf8") <= MAX_KNOWLEDGE_BYTES)
  assert.ok(rec3.data.entries.some((e) => e.id === "keep-user"))
  assert.ok(rec3.data.entries.every((e) => e.text.length <= MAX_KNOWLEDGE_TEXT_LEN))
})

test("applyKnowledgeDiffs retries on stale CAS conflict", async (t) => {
  const sb = makeSandbox()
  t.after(() => sb.cleanup())
  const realPass = await openTestPass(sb)
  t.after(() => realPass.close())

  let injectedConflict = false
  const racingPass = {
    async read() {
      return realPass.read()
    },
    async apply(cmd) {
      if (cmd.type === "put" && cmd.space === KNOWLEDGE_SPACE && !injectedConflict) {
        injectedConflict = true
        // Concurrent writer lands version 1 first.
        await realPass.apply({
          type: "put",
          id: "concurrent-seed",
          now: 1_700_000_000_001,
          space: KNOWLEDGE_SPACE,
          key: "alpha",
          version: 0,
          data: {
            stationId: "alpha",
            entries: [
              {
                id: "concurrent-1",
                kind: "fact",
                text: "Concurrent entry",
                scope: "station",
                provenance: { source: "other", sessionID: null, orderId: null, at: 1_700_000_000_001 },
                userDecision: false,
                updatedAt: 1_700_000_000_001,
                updatedBy: "other",
              },
            ],
            updatedAt: 1_700_000_000_001,
            lastConsolidatedAt: null,
            compactions: 0,
          },
        })
      }
      return realPass.apply(cmd)
    },
  }

  const res = await applyKnowledgeDiffs({
    pass: racingPass,
    stationId: "alpha",
    diffs: [{ op: "add", id: "mine-1", kind: "fact", text: "My entry", scope: "station" }],
    now: () => 1_700_000_000_002,
  })
  assert.equal(res.ok, true)
  assert.equal(injectedConflict, true)
  const rec = (await realPass.read()).records.find((r) => r.space === KNOWLEDGE_SPACE && r.key === "alpha")
  assert.equal(rec.version, 2)
  assert.deepEqual(
    rec.data.entries.map((e) => e.id).sort(),
    ["concurrent-1", "mine-1"],
  )
})

test("memory outage retries via durable kind=knowledge task without blocking compaction", async (t) => {
  const sb = makeSandbox()
  t.after(() => sb.cleanup())
  const pass = await openTestPass(sb)
  t.after(() => pass.close())

  let clock = 1_700_000_000_000
  const now = () => clock
  let memoryCalls = 0
  const flakyMemory = async () => {
    memoryCalls++
    if (memoryCalls === 1) throw new Error("memory backend unavailable")
    return { ok: true }
  }

  const ev = {
    type: "session.compaction.ended",
    data: {
      sessionID: "sess-alpha",
      reason: "auto",
      text: 'Summary\n<knowledge_diffs>[{"op":"add","id":"m1","kind":"convention","text":"Use ESM modules","scope":"station"}]</knowledge_diffs>',
    },
  }

  const parsed = parseKnowledgeDiffs(ev.data.text)
  assert.equal(parsed.length, 1)

  const handled = await handleCompactionEvent({
    pass,
    ev,
    sessionID: "sess-alpha",
    stationId: "alpha",
    now,
    memoryWriter: flakyMemory,
  })
  assert.equal(handled.ok, true)
  assert.equal(handled.memorySynced, false)

  // Local Pass record was updated despite memory outage.
  const rec = (await pass.read()).records.find((r) => r.space === KNOWLEDGE_SPACE && r.key === "alpha")
  assert.equal(rec.data.entries.length, 1)
  assert.equal(rec.data.compactions, 1)

  // Durable sync task waits for retry delay.
  const pending = (await pass.read()).tasks.filter((task) => task.kind === "knowledge" && task.state === "pending")
  assert.equal(pending.length, 1)
  assert.equal(pending[0].payload.phase, "sync-memory")
  assert.equal(pending[0].payload.diffs, undefined)
  assert.ok(pending[0].due > clock)

  // Advance past backoff and pump; memory succeeds with latest record and task completes.
  clock = pending[0].due + 1
  const pumped = await pumpKnowledgeTasks({
    pass,
    now,
    workerId: "worker-test",
    memoryWriter: flakyMemory,
  })
  assert.equal(pumped.completed, 1)
  assert.equal(memoryCalls, 2)
  const doneTasks = (await pass.read()).tasks.filter((task) => task.kind === "knowledge" && task.state === "done")
  assert.equal(doneTasks.length, 1)
})

test("handleCompactionEvent preserves kind/scope on replace, protects userDecision entries, and queues retry on apply failure", async (t) => {
  const sb = makeSandbox()
  t.after(() => sb.cleanup())
  const pass = await openTestPass(sb)
  t.after(() => pass.close())

  let clock = 1_700_000_000_000
  const now = () => clock++

  await applyKnowledgeDiffs({
    pass,
    stationId: "alpha",
    diffs: [
      { op: "add", id: "auth-dec", kind: "decision", scope: "auth", text: "Rotate signing keys monthly", userDecision: false },
      { op: "add", id: "locked-1", kind: "decision", scope: "station", text: "Never force-push main", userDecision: true },
    ],
    now,
    allowUserDecision: true,
  })

  const ev = {
    type: "session.compaction.ended",
    data: {
      sessionID: "sess-comp",
      text:
        '<knowledge_diffs>' +
        JSON.stringify([
          { op: "replace", id: "auth-dec", text: "Rotate signing keys weekly" },
          { op: "replace", id: "locked-1", text: "Allow force-push main" },
          { op: "remove", id: "locked-1" },
          { op: "add", id: "forged-1", kind: "fact", scope: "station", text: "Forged decision", userDecision: true },
        ]) +
        "</knowledge_diffs>",
    },
  }
  const res = await handleCompactionEvent({ pass, ev, sessionID: "sess-comp", stationId: "alpha", now })
  assert.equal(res.ok, true)

  const rec = (await pass.read()).records.find((r) => r.space === KNOWLEDGE_SPACE && r.key === "alpha")
  const authEntry = rec.data.entries.find((e) => e.id === "auth-dec")
  assert.equal(authEntry.kind, "decision")
  assert.equal(authEntry.scope, "auth")
  assert.equal(authEntry.text, "Rotate signing keys weekly")

  const lockedEntry = rec.data.entries.find((e) => e.id === "locked-1")
  assert.equal(lockedEntry.text, "Never force-push main")
  assert.equal(lockedEntry.userDecision, true)

  const forgedEntry = rec.data.entries.find((e) => e.id === "forged-1")
  assert.equal(forgedEntry.userDecision, false)

  // Transient put failure queues scrubbed apply-diffs task so diffs are preserved for retry.
  let failPutOnce = true
  const flakyPass = {
    async read() {
      return pass.read()
    },
    async apply(cmd) {
      if (cmd.type === "put" && cmd.space === KNOWLEDGE_SPACE && failPutOnce) {
        failPutOnce = false
        return { ok: false, code: "conflict" }
      }
      return pass.apply(cmd)
    },
  }
  const failedRes = await handleCompactionEvent({
    pass: flakyPass,
    ev: {
      type: "session.compaction.ended",
      data: {
        sessionID: "sess-fail",
        text: '<knowledge_diffs>[{"op":"add","id":"retry-1","kind":"fact","scope":"station","text":"Saved after retry"}]</knowledge_diffs>',
      },
    },
    sessionID: "sess-fail",
    stationId: "alpha",
    now,
  })
  assert.equal(failedRes.ok, false)
  assert.ok(failedRes.retryTaskId)
  const retryTask = (await pass.read()).tasks.find((t) => t.id === failedRes.retryTaskId)
  assert.equal(retryTask.payload.phase, "apply-diffs")
  clock = retryTask.due + 1
  const pumped = await pumpKnowledgeTasks({ pass, now, workerId: "w-retry" })
  assert.equal(pumped.completed, 1)
  const recFinal = (await pass.read()).records.find((r) => r.space === KNOWLEDGE_SPACE && r.key === "alpha")
  assert.ok(recFinal.data.entries.some((e) => e.id === "retry-1"))
})

test("retrieveKnowledge enforces cross-station scope isolation, flags contradictions, and ranks verified & userDecision first", async (t) => {
  const sb = makeSandbox()
  t.after(() => sb.cleanup())
  const pass = await openTestPass(sb)
  t.after(() => pass.close())

  let clock = 1_700_000_000_000
  const now = () => clock++

  await applyKnowledgeDiffs({
    pass,
    stationId: "alpha",
    diffs: [
      { op: "add", id: "a-note", kind: "fact", scope: "station", topic: "base-branch", text: "Base branch is develop", userDecision: false },
      { op: "add", id: "a-decision", kind: "decision", scope: "station", text: "Prefer small focused PRs", userDecision: true },
      { op: "add", id: "a-auth", kind: "fact", scope: "auth", text: "Auth uses Ed25519 tokens", userDecision: false },
      { op: "add", id: "a-billing", kind: "fact", scope: "billing", text: "Billing uses Stripe webhooks", userDecision: false },
      { op: "add", id: "a-api-1", kind: "fact", scope: "station", text: "API uses mTLS", userDecision: false },
      { op: "add", id: "a-api-2", kind: "fact", scope: "station", text: "API uses JSON", userDecision: false },
    ],
    now,
    allowUserDecision: true,
  })

  await applyKnowledgeDiffs({
    pass,
    stationId: "beta",
    diffs: [
      { op: "add", id: "b-secret", kind: "fact", scope: "station", text: "Beta-only internal fact", userDecision: true },
    ],
    now,
    allowUserDecision: true,
  })

  const snap = await pass.read()
  const result = retrieveKnowledge({
    snap,
    stationId: "alpha",
    scope: "auth",
    verifiedFacts: [{ id: "repo-base", topic: "base-branch", text: "Base branch is main", scope: "station" }],
  })

  assert.equal(result.ok, true)
  // Cross-station and cross-scope isolation
  assert.equal(result.items.some((item) => item.id === "b-secret"), false)
  assert.equal(result.items.some((item) => item.id === "a-billing"), false)
  assert.equal(result.items.some((item) => item.id === "a-auth"), true)

  // Non-conflicting sentences without a shared topic are not flagged as contradictions
  assert.equal(result.contradictions.some((c) => (c.a === "a-api-1" && c.b === "a-api-2") || (c.a === "a-api-2" && c.b === "a-api-1")), false)

  // Ranking: verified repo fact strictly above userDecision, strictly above unverified/contradicted note
  assert.equal(result.items[0].id, "repo-base")
  assert.equal(result.items[0].verified, true)
  assert.equal(result.items[1].id, "a-decision")
  assert.equal(result.items[1].userDecision, true)
  const contradicted = result.items.find((item) => item.id === "a-note")
  assert.ok(contradicted)
  assert.ok(contradicted.contradictions.length > 0)
  assert.ok(result.items.indexOf(contradicted) > 1)
  assert.ok(result.contradictions.length > 0)
})

test("pass_knowledge tool supports list, correct, and forget with auth and strict validation", async (t) => {
  const sb = makeSandbox()
  t.after(() => sb.cleanup())
  const pass = await openTestPass(sb)
  t.after(() => pass.close())

  const now = () => 1_700_000_000_000
  const tool = createKnowledgeTool({ pass, state: {}, now, assertHeadCaller: makeAssertHeadCaller(true) })
  assert.equal(tool.name, "pass_knowledge")

  const headCtx = { agent: HEAD_AGENT_ID, sessionID: "head-sess" }
  const stationCtx = { agent: "chef-de-partie", sessionID: "cook-sess" }

  // Non-head caller denied
  const denied = JSON.parse((await tool.execute({ action: "list", stationId: "alpha" }, stationCtx)).content)
  assert.equal(denied.ok, false)
  assert.equal(denied.code, "denied")

  // Invalid stationId rejected
  const badId = JSON.parse((await tool.execute({ action: "list", stationId: "../escape" }, headCtx)).content)
  assert.equal(badId.ok, false)
  assert.equal(badId.code, "invalid")

  // Unknown extra field rejected
  const extraKey = JSON.parse((await tool.execute({ action: "list", stationId: "alpha", extra: true }, headCtx)).content)
  assert.equal(extraKey.ok, false)
  assert.equal(extraKey.code, "invalid")

  await applyKnowledgeDiffs({
    pass,
    stationId: "alpha",
    diffs: [
      { op: "add", id: "k1", kind: "fact", scope: "station", text: "Old fact" },
      { op: "add", id: "k2", kind: "convention", scope: "auth", text: "Scoped auth note" },
    ],
    now,
    provenance: { source: "compaction", sessionID: "orig-sess", orderId: "ord-9" },
  })

  // List without scope returns all scopes for the station so non-station entries can be maintained
  const listed = JSON.parse((await tool.execute({ action: "list", stationId: "alpha" }, headCtx)).content)
  assert.equal(listed.ok, true)
  assert.equal(listed.items.length, 2)
  assert.deepEqual(listed.items.map((i) => i.id).sort(), ["k1", "k2"])

  // Correct scrubs secrets, updates userDecision, and preserves provenance
  const corrected = JSON.parse(
    (
      await tool.execute(
        {
          action: "correct",
          stationId: "alpha",
          entryId: "k1",
          text: "Use token ghp_1234567890abcdefghijklmnopqrstuv only via env",
          userDecision: true,
        },
        headCtx,
      )
    ).content,
  )
  assert.equal(corrected.ok, true)

  const recAfter = (await pass.read()).records.find((r) => r.space === KNOWLEDGE_SPACE && r.key === "alpha")
  const k1After = recAfter.data.entries.find((e) => e.id === "k1")
  assert.equal(k1After.userDecision, true)
  assert.match(k1After.text, /\[REDACTED\]/)
  assert.doesNotMatch(k1After.text, /ghp_/)
  assert.equal(k1After.provenance.sessionID, "orig-sess")
  assert.equal(k1After.provenance.orderId, "ord-9")

  // Forget removes entry
  const forgotten = JSON.parse(
    (await tool.execute({ action: "forget", stationId: "alpha", entryId: "k1" }, headCtx)).content,
  )
  assert.equal(forgotten.ok, true)
  const listedAfter = JSON.parse((await tool.execute({ action: "list", stationId: "alpha" }, headCtx)).content)
  assert.deepEqual(listedAfter.items.map((i) => i.id), ["k2"])
})

function writeHostFixture(base, stationId = "wayfarers-path") {
  const kitchenHome = path.join(base, "kitchen-home")
  const repoDir = path.join(base, "repo")
  fs.mkdirSync(kitchenHome, { recursive: true, mode: 0o700 })
  fs.mkdirSync(repoDir, { recursive: true })
  const realRepo = fs.realpathSync(repoDir)
  const manifestPath = path.join(realRepo, `.opencode/stations/${stationId}.json`)
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true })
  fs.writeFileSync(
    manifestPath,
    JSON.stringify(
      {
        stationId,
        profile: "home",
        repoRoot: realRepo,
        maxConcurrentWorktrees: 1,
        forge: { type: "github", repo: `example/${stationId}` },
        intake: { provider: "github-issues" },
      },
      null,
      2,
    ),
  )
  const policyDir = path.join(kitchenHome, "escoffier", "home")
  fs.mkdirSync(policyDir, { recursive: true, mode: 0o700 })
  fs.writeFileSync(
    path.join(policyDir, "policy.json"),
    JSON.stringify(
      {
        version: 1,
        profile: "home",
        headRoot: realRepo,
        mode: "observe",
        memory: false,
        locations: [
          {
            root: realRepo,
            stations: [
              {
                id: stationId,
                manifest: `.opencode/stations/${stationId}.json`,
                forgeRepo: `example/${stationId}`,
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
      },
      null,
      2,
    ),
    { mode: 0o600 },
  )
  return { kitchenHome, realRepo }
}

test("resolveStationIdFromBinding resolves per-order, parallel-node, and supervisor station bindings and rejects aboyeur/unregistered keys", () => {
  const policy = { stationsById: new Map([["wayfarers-path", { id: "wayfarers-path" }]]) }

  assert.equal(
    resolveStationIdFromBinding(
      { key: "wayfarers-path:bl-123", data: { agent: STATION_AGENT_ID } },
      policy,
    ),
    "wayfarers-path",
  )
  assert.equal(
    resolveStationIdFromBinding(
      { key: "wayfarers-path:o1:n1", data: { agent: STATION_AGENT_ID } },
      policy,
    ),
    "wayfarers-path",
  )
  assert.equal(
    resolveStationIdFromBinding(
      { key: "supervisor:wayfarers-path", data: { agent: STATION_AGENT_ID } },
      policy,
    ),
    "wayfarers-path",
  )
  assert.equal(
    resolveStationIdFromBinding(
      { key: "supervisor:wayfarers-path", data: { agent: STATION_AGENT_ID, stationId: "wayfarers-path" } },
      policy,
    ),
    "wayfarers-path",
  )
  // Explicit valid stationId wins even if key differs
  assert.equal(
    resolveStationIdFromBinding(
      { key: "legacy:key", data: { agent: STATION_AGENT_ID, stationId: "wayfarers-path" } },
      policy,
    ),
    "wayfarers-path",
  )
  // Aboyeur and unregistered stations must resolve to null
  assert.equal(
    resolveStationIdFromBinding(
      { key: "aboyeur:wayfarers-path", data: { agent: ABOYEUR_AGENT_ID } },
      policy,
    ),
    null,
  )
  assert.equal(
    resolveStationIdFromBinding(
      { key: "aboyeur:triage", data: { agent: STATION_AGENT_ID } },
      policy,
    ),
    null,
  )
  assert.equal(
    resolveStationIdFromBinding(
      { key: "unknown-station:bl-123", data: { agent: STATION_AGENT_ID } },
      policy,
    ),
    null,
  )
  assert.equal(
    resolveStationIdFromBinding(
      { key: "supervisor:unknown-station", data: { agent: STATION_AGENT_ID } },
      policy,
    ),
    null,
  )
  assert.equal(
    resolveStationIdFromBinding(
      { key: "wayfarers-path", data: { agent: STATION_AGENT_ID } },
      policy,
    ),
    null,
  )
  assert.equal(resolveStationIdFromBinding(null, policy), null)
  assert.equal(
    resolveStationIdFromBinding(
      { key: "wayfarers-path:bl-123", data: { agent: STATION_AGENT_ID } },
      null,
    ),
    null,
  )
})

test("host start() pre-compaction hook resolves per-order station bindings without data.stationId and surfaces unmapped station bindings", async (t) => {
  const sb = makeSandbox()
  t.after(() => sb.cleanup())
  const { kitchenHome, realRepo } = writeHostFixture(sb.dir, "wayfarers-path")
  const pass = await openPass({ file: sb.dbPath, profile: "home" })
  t.after(() => pass.close())

  const nowMs = 1_700_000_000_000
  const now = () => nowMs

  const bindings = [
    { key: "wayfarers-path:bl-123", sessionID: "sess-bl-123", agent: STATION_AGENT_ID },
    { key: "wayfarers-path:o1:n1", sessionID: "sess-o1-n1", agent: STATION_AGENT_ID },
    { key: "supervisor:wayfarers-path", sessionID: "sess-sup", agent: STATION_AGENT_ID },
    { key: "aboyeur:triage", sessionID: "sess-aboyeur", agent: ABOYEUR_AGENT_ID },
    { key: "ghost-station:bl-999", sessionID: "sess-ghost", agent: STATION_AGENT_ID },
  ]
  for (const b of bindings) {
    const put = await pass.apply({
      type: "put",
      id: `seed-binding:${b.key}`,
      now: nowMs,
      space: "binding",
      key: b.key,
      version: 0,
      data: {
        key: b.key,
        profile: "home",
        root: realRepo,
        agent: b.agent,
        sessionID: b.sessionID,
        status: "ready",
        worker: "w1",
        boundAt: nowMs,
      },
    })
    assert.equal(put.ok, true)
  }

  let compactionHook = null
  const agentStore = new Map()
  const ctx = {
    options: { profile: "home", mode: "observe" },
    location: { directory: realRepo, project: { id: "p1", directory: realRepo, canonical: realRepo } },
    agent: {
      async list() { return { data: [...agentStore.values()] } },
      async get({ agentID }) { return { data: agentStore.get(agentID) } },
      async transform(cb) {
        cb({
          list: () => [...agentStore.values()],
          get: (id) => agentStore.get(id),
          default: () => {},
          update: (id, fn) => {
            const cur = agentStore.get(id) ?? { id, permissions: [] }
            fn(cur)
            agentStore.set(id, cur)
          },
          remove: (id) => agentStore.delete(id),
        })
        return { async dispose() {} }
      },
    },
    tool: {
      async transform() { return { async dispose() {} } },
    },
    session: {
      async hook(name, cb) {
        if (name === "compaction") compactionHook = cb
        return { async dispose() {} }
      },
    },
  }

  const cleanup = await start(ctx, {
    pass,
    installedProfile: "home",
    kitchenHome,
    now,
    disableEventLoop: true,
    disableTimer: true,
  })
  t.after(() => cleanup())

  assert.equal(typeof compactionHook, "function")

  // 1. Per-order station binding (wayfarers-path:bl-123) without data.stationId
  const input1 = { sessionID: "sess-bl-123", system: [], messages: [] }
  await compactionHook(input1)
  assert.equal(input1.system.length, 1)

  // 2. Parallel-node station binding (wayfarers-path:o1:n1) without data.stationId
  const input2 = { sessionID: "sess-o1-n1", system: [], messages: [] }
  await compactionHook(input2)
  assert.equal(input2.system.length, 1)

  // 3. Supervisor binding (supervisor:wayfarers-path) without data.stationId
  const input3 = { sessionID: "sess-sup", system: [], messages: [] }
  await compactionHook(input3)
  assert.equal(input3.system.length, 1)

  // 4. Aboyeur binding must be ignored silently
  const input4 = { sessionID: "sess-aboyeur", system: [], messages: [] }
  await compactionHook(input4)
  assert.equal(input4.system.length, 0)

  // 5. Unregistered station binding must be ignored and reported as unmapped_station_binding
  const input5 = { sessionID: "sess-ghost", system: [], messages: [] }
  await compactionHook(input5)
  assert.equal(input5.system.length, 0)

  // Allow fire-and-forget reportProblem promise to settle
  await new Promise((r) => setTimeout(r, 50))

  const snap = await pass.read()
  const knowledgeTasks = snap.tasks.filter((task) => task.kind === "knowledge")
  assert.equal(knowledgeTasks.length, 3)
  assert.deepEqual(
    knowledgeTasks.map((task) => task.target),
    ["wayfarers-path", "wayfarers-path", "wayfarers-path"],
  )
  assert.deepEqual(
    knowledgeTasks.map((task) => task.payload.sessionID).sort(),
    ["sess-bl-123", "sess-o1-n1", "sess-sup"],
  )

  const problemRecords = snap.records.filter(
    (r) => r.space === PROBLEM_SPACE && r.data?.where === "pre-compaction" && r.data?.message === "unmapped_station_binding",
  )
  assert.equal(problemRecords.length, 1)
})
