import assert from "node:assert/strict"
import fs from "node:fs"
import http from "node:http"
import path from "node:path"
import test from "node:test"
import { openPass } from "../../src/pass/index.js"
import * as product from "../../src/product/index.js"
import * as service from "../../src/service/index.js"
import { sha256Hex } from "../../src/host/constants.js"
import { createDiagLog } from "../../src/host/diag-log.js"
import { clearDocsIndexCache, getDocsIndex, getDocSection, hasDocAnchor, listDocs, searchDocs } from "../../src/host/docs-index.js"
import { start } from "../../src/host/index.js"
import { probeMemoryStatus, toLegacyMemoryHealth } from "../../src/host/memory.js"
import { clampInt, redactString, redactValue } from "../../src/host/redact.js"
import { createDemoManifest, createFakeCtx, makeTempSandbox, writePrivatePolicy, writeStationManifest } from "./helpers.mjs"

const DIAG_TOOLS = [
  "pass_doctor",
  "pass_logs",
  "pass_memory_status",
  "pass_memory_search",
  "pass_explain",
  "pass_docs",
  "pass_version",
  "pass_trace",
]

function setupHomeRepo(sb, { memory = false, jobs = [], catalog = [], stationId = "demo" } = {}) {
  const repo = path.join(sb.base, "repo")
  fs.mkdirSync(repo, { recursive: true })
  const manifestRel = `.opencode/stations/${stationId}.json`
  const manifest = createDemoManifest(stationId, repo, { maxConcurrentWorktrees: 2 })
  writeStationManifest(repo, manifestRel, manifest)
  const policy = {
    version: 1,
    profile: "home",
    headRoot: repo,
    locations: [
      {
        root: repo,
        stations: [
          {
            id: stationId,
            manifest: manifestRel,
            forgeRepo: "example/demo",
            jiraSite: null,
            legacy: {},
          },
        ],
      },
    ],
    mode: "auto",
    memory,
    jobs,
    catalog,
    jiraReadTools: [],
    slack: { enabled: false, team: null, channels: [] },
  }
  const { dir, file } = writePrivatePolicy(sb.kitchenHome, "home", policy)
  return { repo, manifestRel, policy, policyFile: file, dbPath: path.join(dir, "pass.sqlite") }
}

function assertValidDocRef(docRef, contextLabel) {
  assert.ok(docRef && typeof docRef.docId === "string", `${contextLabel}: missing docRef`)
  assert.equal(
    hasDocAnchor(docRef.docId, docRef.anchor),
    true,
    `${contextLabel}: invalid docRef ${docRef.docId}#${docRef.anchor}`,
  )
}

test("1. redactString / redactValue / clampInt redact secrets, URLs, PEMs, frames, cycles, and cap bounds", () => {
  assert.equal(clampInt(500, 10, 1, 100), 100)
  assert.equal(clampInt(-5, 10, 1, 100), 1)
  assert.equal(clampInt("bad", 10, 1, 100), 10)
  assert.equal(clampInt(7.9, 10, 1, 100), 7)

  const sample = [
    "Authorization: Bearer abcdef123456",
    "Bearer another_secret_token_99",
    "ghp_1234567890abcdef1234",
    "github_pat_1234567890abcdef1234",
    "glpat-abcdef1234567890",
    "xoxb-1234567890-abcdef",
    "sk-1234567890abcdef",
    "AKIA1234567890ABCDEF",
    "https://alice:hunter2@example.com/api?token=xyz&sig=999&ok=1",
    "password=topsecret api_key: 'mykey' private_key=abc",
    "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAK\n-----END RSA PRIVATE KEY-----",
    "at secretFn (/Users/alice/app/secret.js:42:13)",
  ].join(" ")

  const cleaned = redactString(sample, {
    maxLen: 2000,
    homeDir: "/Users/alice",
    redactPaths: true,
  })
  for (const forbidden of [
    "abcdef123456",
    "another_secret_token_99",
    "ghp_1234567890",
    "github_pat_1234567890",
    "glpat-abcdef1234567890",
    "xoxb-1234567890",
    "sk-1234567890",
    "AKIA1234567890ABCDEF",
    "alice:hunter2",
    "token=xyz",
    "sig=999",
    "topsecret",
    "mykey",
    "MIIEowIBAAK",
    "/Users/alice/app/secret.js",
  ]) {
    assert.equal(cleaned.includes(forbidden), false, `Secret leaked: ${forbidden} in ${cleaned}`)
  }
  assert.match(cleaned, /\[REDACTED_PEM\]/)
  assert.match(cleaned, /\[REDACTED_TOKEN\]/)
  assert.match(cleaned, /\[redacted-frame\]/)
  assert.match(cleaned, /ok=1/)

  const truncated = redactString("x".repeat(100), { maxLen: 40 })
  assert.equal(truncated.length, 40)
  assert.ok(truncated.endsWith("...[truncated]"))

  const homeMasked = redactString("path=/Users/alice/repo/file.js", {
    homeDir: "/Users/alice",
    redactPaths: true,
  })
  assert.equal(homeMasked, "path=~/repo/file.js")

  const cyclic = { name: "ok", token: "secret-val", nested: { apiKey: "k-123", a: { b: { c: { d: "deep" } } } } }
  cyclic.self = cyclic
  const out = redactValue(cyclic, { maxDepth: 3, maxArray: 2, maxKeys: 10 })
  assert.equal(out.token, "[REDACTED]")
  assert.equal(out.nested.apiKey, "[REDACTED]")
  assert.equal(out.self, "[circular]")
  assert.equal(out.nested.a.b, "[max-depth]")

  const arr = redactValue([1, 2, 3, 4], { maxArray: 2 })
  assert.deepEqual(arr, [1, 2, "[...2 more]"])

  const errObj = redactValue(new Error("failed with ghp_1234567890abcdef at /Users/alice/x.js"), {
    homeDir: "/Users/alice",
    redactPaths: true,
  })
  assert.equal(errObj.name, "Error")
  assert.equal(errObj.message.includes("ghp_"), false)
  assert.equal(errObj.message.includes("/Users/alice"), false)
})

test("2. all 8 diagnostics tools are closed, codemode:false, and deny non-Head callers", async () => {
  const sb = makeTempSandbox()
  let pass = null
  let cleanup = null
  try {
    const { repo, dbPath } = setupHomeRepo(sb)
    pass = await openPass({ file: dbPath, profile: "home" })
    const ctx = createFakeCtx({
      directory: repo,
      options: { profile: "home", stations: [".opencode/stations/demo.json"] },
    })
    cleanup = await start(ctx, {
      pass,
      service,
      product,
      kitchenHome: sb.kitchenHome,
      disableTimer: true,
      disableEventLoop: true,
    })

    for (const name of DIAG_TOOLS) {
      const tool = ctx.__test.tools.get(name)
      assert.ok(tool, `Missing tool ${name}`)
      assert.equal(tool.input.additionalProperties, false, `${name} schema must be closed`)
      assert.equal(tool.options.codemode, false, `${name} must disable codemode`)
      assert.equal(tool.options.permission, name)

      for (const badAgent of ["sous-chef", "aboyeur-jira", "chef-de-partie", "build"]) {
        await assert.rejects(
          () => ctx.__test.invokeTool(name, name === "pass_docs" ? { action: "list" } : name === "pass_explain" ? { subject: "consent" } : name === "pass_memory_search" ? { query: "test" } : {}, { agent: badAgent, sessionID: "s-bad" }),
          /Denied/i,
          `${name} must deny ${badAgent}`,
        )
        // Direct execute() call also enforces defense-in-depth denial
        const directRes = JSON.parse(
          (await tool.execute(
            name === "pass_docs" ? { action: "list" } : name === "pass_explain" ? { subject: "consent" } : name === "pass_memory_search" ? { query: "test" } : {},
            { agent: badAgent, sessionID: "s-bad" },
          )).content,
        )
        assert.equal(directRes.ok, false)
        assert.equal(directRes.code, "denied")
      }
    }
  } finally {
    if (cleanup) await cleanup()
    if (pass) await pass.close()
    sb.cleanup()
  }
})

test("3. pass_version matches package.json, plugin.toml, schema/policy v1, and docs digest", async () => {
  const sb = makeTempSandbox()
  let pass = null
  let cleanup = null
  try {
    const { repo, dbPath } = setupHomeRepo(sb)
    pass = await openPass({ file: dbPath, profile: "home" })
    const ctx = createFakeCtx({
      directory: repo,
      options: { profile: "home", stations: [".opencode/stations/demo.json"] },
    })
    cleanup = await start(ctx, {
      pass,
      service,
      product,
      kitchenHome: sb.kitchenHome,
      disableTimer: true,
      disableEventLoop: true,
    })

    const res = await ctx.__test.invokeTool("pass_version", {}, { agent: "head-chef", sessionID: "h1" })
    assert.equal(res.ok, true)
    assert.equal(res.package, "opencode-escoffier")
    assert.equal(res.version, "0.4.0")
    assert.equal(res.passSchemaVersion, 1)
    assert.equal(res.policyVersion, 1)
    assert.equal(res.guiContract, "1.22")
    assert.equal(res.docsVersion, res.version)
    assert.equal(res.docsDigest, getDocsIndex().docsDigest)
    assert.equal(res.policyState, "enabled")
    assert.equal(res.profile, "home")
    assert.equal(res.capabilities.verifyConsentInstalled, false)
    assert.equal(res.capabilities.nativeConsentHook, true)
  } finally {
    if (cleanup) await cleanup()
    if (pass) await pass.close()
    sb.cleanup()
  }
})

test("4. pass_doctor reports healthy, degraded settings, consent modes, project:<hash> wake health, bindings, pickup, and report/build counts", async () => {
  const sb = makeTempSandbox()
  let pass = null
  let cleanup = null
  try {
    const { repo, dbPath } = setupHomeRepo(sb, { memory: false })
    pass = await openPass({ file: dbPath, profile: "home" })
    let t = 1_700_000_000_000
    const now = () => (t += 100)

    const ctx = createFakeCtx({
      directory: repo,
      options: { profile: "home", stations: [".opencode/stations/demo.json"] },
    })
    cleanup = await start(ctx, {
      pass,
      service,
      product,
      now,
      kitchenHome: sb.kitchenHome,
      disableTimer: true,
      disableEventLoop: true,
    })

    const healthy = await ctx.__test.invokeTool("pass_doctor", {}, { agent: "head-chef", sessionID: "h1" })
    assert.equal(healthy.ok, true)
    assert.equal(healthy.overall, "healthy")
    for (const c of healthy.checks) {
      assertValidDocRef(c.docRef, `doctor.${c.id}`)
    }
    const consentCheck = healthy.checks.find((c) => c.id === "consent")
    assert.equal(consentCheck.status, "disabled")
    assert.equal(consentCheck.evidence.mode, "permissive_default")
    assert.match(consentCheck.summary, /default_permissive_dispatch_enabled/)

    // Inject unloaded project health, stuck binding, reserved/pending attempt=0 report node, running build node, waiting node
    const canonicalRepo = cleanup.controller.state.policy.stationsById.get("demo").root
    await pass.apply({
      type: "put",
      id: "health:proj:unloaded",
      now: now(),
      space: "health",
      key: `project:${sha256Hex(canonicalRepo).slice(0, 12)}`,
      version: 0,
      data: { component: `project:${sha256Hex(canonicalRepo).slice(0, 12)}`, status: "unavailable", detail: "EACCES", updatedAt: now() },
    })
    await pass.apply({
      type: "put",
      id: "binding:demo:stuck",
      now: now(),
      space: "binding",
      key: "demo",
      version: 0,
      data: { status: "binding", root: repo, agent: "chef-de-partie", profile: "home" },
    })
    await pass.apply({
      type: "submit",
      id: "submit:ord1",
      now: now(),
      order: {
        id: "ord1",
        nodes: [
          { id: "n1", station: "demo", source: "direct:ord1:n1", after: [], brief: "Report only." },
          { id: "n2", station: "demo", source: "build:ord1:n2", after: [], brief: "Build feature." },
          { id: "n3", station: "demo", source: "direct:ord1:n3", after: ["n1"], brief: "Follow-up." },
        ],
      },
    })
    await pass.apply({ type: "reserve", id: "res:ord1:n1", now: now(), orderId: "ord1", nodeId: "n1", limit: 2, occupied: [] })
    await pass.apply({ type: "reserve", id: "res:ord1:n2", now: now(), orderId: "ord1", nodeId: "n2", limit: 2, occupied: [] })
    const leaseN2 = await pass.apply({ type: "lease", id: "lease:n2", now: now(), kind: "station", target: "demo", worker: "w1", ttl: 60_000 })
    // Force n2 into sent (leave n1 as pending attempt=0 — wait: n1 sorts before n2, so check which was leased!)
    const leasedTask = leaseN2.value
    await pass.apply({ type: "settle", id: "settle:sent", now: now(), taskId: leasedTask.id, fence: leasedTask.fence, state: "sent", due: null, result: { sent: true } })

    // Simulate settings degradation
    cleanup.controller.state.settingsError = "invalid_settings_json"

    const diag = await ctx.__test.invokeTool("pass_doctor", { stationId: "demo" }, { agent: "head-chef", sessionID: "h1" })
    assert.equal(diag.ok, true)
    assert.equal(diag.overall, "degraded")

    const settingsCheck = diag.checks.find((c) => c.id === "settings")
    assert.equal(settingsCheck.status, "degraded")

    const stCheck = diag.checks.find((c) => c.id === "stations_and_bindings")
    assert.equal(stCheck.status, "degraded")
    assert.equal(stCheck.evidence.stations[0].bindingStatus, "binding")
    assert.equal(stCheck.evidence.stations[0].projectHealth.status, "unavailable")

    const pickupCheck = diag.checks.find((c) => c.id === "orders_and_pickup")
    assert.equal(pickupCheck.status, "degraded")
    assert.equal(pickupCheck.evidence.reservedPendingZeroAttempts, 1)
    assert.equal(pickupCheck.evidence.running, 1)
    assert.equal(pickupCheck.evidence.waiting, 1)
    assert.equal(pickupCheck.evidence.byMode.report, 2)
    assert.equal(pickupCheck.evidence.byMode.build, 1)

    // Unknown stationId rejected
    const badStation = await ctx.__test.invokeTool("pass_doctor", { stationId: "nope" }, { agent: "head-chef", sessionID: "h1" })
    assert.equal(badStation.ok, false)
    assert.equal(badStation.code, "denied")
  } finally {
    if (cleanup) await cleanup()
    if (pass) await pass.close()
    sb.cleanup()
  }
})

test("5. pass_doctor reports strict verifyConsent enabled vs degraded when native hook missing", async () => {
  const sb = makeTempSandbox()
  let pass = null
  let c1 = null
  let c2 = null
  try {
    const { repo, dbPath } = setupHomeRepo(sb)
    pass = await openPass({ file: dbPath, profile: "home" })

    const ctxWithHook = createFakeCtx({
      directory: repo,
      options: { profile: "home", stations: [".opencode/stations/demo.json"] },
    })
    c1 = await start(ctxWithHook, {
      pass,
      service,
      product,
      kitchenHome: sb.kitchenHome,
      verifyConsent: async () => true,
      disableTimer: true,
      disableEventLoop: true,
    })
    const d1 = await ctxWithHook.__test.invokeTool("pass_doctor", {}, { agent: "head-chef", sessionID: "h1" })
    assert.equal(d1.checks.find((c) => c.id === "consent").status, "enabled")
    assert.equal(d1.checks.find((c) => c.id === "consent").evidence.mode, "strict_verifier")
    await c1()
    c1 = null

    const ctxNoHook = createFakeCtx({
      directory: repo,
      options: { profile: "home", stations: [".opencode/stations/demo.json"] },
      disablePermission: true,
    })
    c2 = await start(ctxNoHook, {
      pass,
      service,
      product,
      kitchenHome: sb.kitchenHome,
      verifyConsent: async () => true,
      disableTimer: true,
      disableEventLoop: true,
    })
    const d2 = await ctxNoHook.__test.invokeTool("pass_doctor", {}, { agent: "head-chef", sessionID: "h1" })
    assert.equal(d2.checks.find((c) => c.id === "consent").status, "degraded")
    assert.equal(d2.checks.find((c) => c.id === "consent").evidence.mode, "strict_verifier_missing_native_hook")
  } finally {
    if (c1) await c1()
    if (c2) await c2()
    if (pass) await pass.close()
    sb.cleanup()
  }
})

test("6. pass_explain covers all 7 subjects with valid docRefs, redaction, and pickup/report-vs-build clarity", async () => {
  const sb = makeTempSandbox()
  let pass = null
  let cleanup = null
  try {
    const job = {
      id: "nightly",
      kind: "deterministic",
      cron: "0 2 * * *",
      zone: "UTC",
      paused: true,
      catchupMs: 0,
    }
    const { repo, dbPath } = setupHomeRepo(sb, {
      memory: false,
      jobs: [{ root: sb.base, stations: ["demo"], job }],
    })
    // Align job root with repo root
    const policyPath = path.join(sb.kitchenHome, "escoffier", "home", "policy.json")
    const pol = JSON.parse(fs.readFileSync(policyPath, "utf8"))
    pol.jobs[0].root = repo
    fs.writeFileSync(policyPath, JSON.stringify(pol, null, 2))
    fs.chmodSync(policyPath, 0o600)

    pass = await openPass({ file: dbPath, profile: "home" })
    let t = 1_700_000_000_000
    const now = () => (t += 100)

    const ctx = createFakeCtx({
      directory: repo,
      options: { profile: "home", stations: [".opencode/stations/demo.json"] },
    })
    cleanup = await start(ctx, {
      pass,
      service,
      product,
      now,
      kitchenHome: sb.kitchenHome,
      disableTimer: true,
      disableEventLoop: true,
    })

    // Seed order (report + build)
    await pass.apply({
      type: "submit",
      id: "submit:exp1",
      now: now(),
      order: {
        id: "exp1",
        nodes: [
          { id: "n1", station: "demo", source: "direct:exp1:n1", after: [], brief: "Report only." },
          { id: "n2", station: "demo", source: "build:exp1:n2", after: ["n1"], brief: "Build code." },
        ],
      },
    })
    await pass.apply({ type: "reserve", id: "res:exp1:n1", now: now(), orderId: "exp1", nodeId: "n1", limit: 2, occupied: [] })

    // Seed decision containing a secret in summary
    await pass.apply({
      type: "put",
      id: "dec:prop-1",
      now: now(),
      space: "decision",
      key: "prop-1",
      version: 0,
      data: {
        status: "pending",
        digest: "abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890",
        proposal: {
          action: "dispatch_order",
          actor: "head-chef",
          profile: "home",
          policyRev: cleanup.controller.state.policy.policyRev,
          targets: ["demo"],
          expiresAt: t - 10, // expired
          summary: "Order with token=should_not_leak",
          payload: { secret: "must_not_appear" },
        },
      },
    })

    await pass.apply({
      type: "put",
      id: "health:job:nightly",
      now: now(),
      space: "health",
      key: "job:nightly",
      version: 0,
      data: { component: "job:nightly", status: "paused_auth_failure", detail: "401 Bearer secret_tok", updatedAt: now() },
    })

    const ordRes = await ctx.__test.invokeTool("pass_explain", { subject: "order", orderId: "exp1" }, { agent: "head-chef", sessionID: "h1" })
    assert.equal(ordRes.ok, true)
    assert.equal(ordRes.nodes[0].mode, "report")
    assert.equal(ordRes.nodes[0].phase, "queued_not_picked_up")
    assert.equal(ordRes.nodes[1].mode, "build")
    assert.equal(ordRes.nodes[1].phase, "waiting")
    assert.deepEqual(ordRes.nodes[1].incompleteDeps, ["n1"])
    assertValidDocRef(ordRes.docRef, "explain.order")

    const stRes = await ctx.__test.invokeTool("pass_explain", { subject: "station", id: "demo" }, { agent: "head-chef", sessionID: "h1" })
    assert.equal(stRes.ok, true)
    assert.equal(stRes.counts.pendingZeroAttempts, 1)
    assertValidDocRef(stRes.docRef, "explain.station")

    const decRes = await ctx.__test.invokeTool("pass_explain", { subject: "decision", id: "prop-1" }, { agent: "head-chef", sessionID: "h1" })
    assert.equal(decRes.ok, true)
    assert.equal(decRes.decision.effectiveStatus, "expired")
    assert.equal(JSON.stringify(decRes).includes("should_not_leak"), false)
    assert.equal(JSON.stringify(decRes).includes("must_not_appear"), false)
    assertValidDocRef(decRes.docRef, "explain.decision")

    const memRes = await ctx.__test.invokeTool("pass_explain", { subject: "memory" }, { agent: "head-chef", sessionID: "h1" })
    assert.equal(memRes.ok, true)
    assert.equal(memRes.status.state, "disabled")
    assertValidDocRef(memRes.docRef, "explain.memory")

    const conRes = await ctx.__test.invokeTool("pass_explain", { subject: "consent" }, { agent: "head-chef", sessionID: "h1" })
    assert.equal(conRes.ok, true)
    assert.equal(conRes.mode, "permissive_default")
    assertValidDocRef(conRes.docRef, "explain.consent")

    const bindRes = await ctx.__test.invokeTool("pass_explain", { subject: "binding", id: "demo" }, { agent: "head-chef", sessionID: "h1" })
    assert.equal(bindRes.ok, true)
    assert.equal(bindRes.status, "unbound")
    assertValidDocRef(bindRes.docRef, "explain.binding")

    const jobRes = await ctx.__test.invokeTool("pass_explain", { subject: "job", id: "nightly" }, { agent: "head-chef", sessionID: "h1" })
    assert.equal(jobRes.ok, true)
    assert.equal(jobRes.health.status, "paused_auth_failure")
    assert.equal(jobRes.health.detail.includes("secret_tok"), false)
    assertValidDocRef(jobRes.docRef, "explain.job")
  } finally {
    if (cleanup) await cleanup()
    if (pass) await pass.close()
    sb.cleanup()
  }
})

test("7. pass_memory_status distinguishes all 5 states and sanitizes endpoint URL credentials/queries", async () => {
  assert.equal(toLegacyMemoryHealth("disabled"), "disabled")
  assert.equal(toLegacyMemoryHealth("enabled"), "enabled")
  assert.equal(toLegacyMemoryHealth("degraded"), "degraded")
  assert.equal(toLegacyMemoryHealth("unavailable"), "degraded")
  assert.equal(toLegacyMemoryHealth("unknown"), "degraded")

  assert.equal((await probeMemoryStatus({ policy: { ok: false } })).state, "unknown")
  assert.equal((await probeMemoryStatus({ policy: { ok: true, memory: false } })).state, "disabled")
  assert.equal((await probeMemoryStatus({ policy: { ok: true, memory: true }, deps: { probeMemory: async () => true } })).state, "enabled")
  assert.equal((await probeMemoryStatus({ policy: { ok: true, memory: true }, deps: { probeMemory: async () => false } })).state, "unavailable")
  assert.equal((await probeMemoryStatus({ policy: { ok: true, memory: true }, deps: { probeMemory: async () => { throw new Error("boom") } } })).state, "degraded")
  const timedOut = await probeMemoryStatus({
    policy: { ok: true, memory: true },
    timeoutMs: 50,
    deps: { probeMemory: () => new Promise(() => {}) },
  })
  assert.equal(timedOut.state, "unavailable")
  assert.equal(timedOut.reason, "probe_timeout")

  // Local ephemeral HTTP server for 200, 401, and 500
  let mode = 200
  const server = http.createServer((_req, res) => {
    res.writeHead(mode)
    res.end("ok")
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const port = server.address().port
  const secretUrl = `http://127.0.0.1:${port}/mcp?token=secretquery#frag`
  const credUrl = `http://user:pass@127.0.0.1:${port}/mcp?token=secretquery#frag`

  const sb = makeTempSandbox()
  let pass = null
  let cleanup = null
  try {
    const rCred = await probeMemoryStatus({ policy: { ok: true, memory: true }, deps: { memoryUrl: credUrl } })
    assert.equal(rCred.state, "degraded")
    assert.equal(rCred.reason, "url_credentials_unsupported")
    assert.equal(rCred.endpoint, `http://127.0.0.1:${port}/mcp`)
    assert.equal(JSON.stringify(rCred).includes("secretquery"), false)
    assert.equal(JSON.stringify(rCred).includes("user:pass"), false)

    const r200 = await probeMemoryStatus({ policy: { ok: true, memory: true }, deps: { memoryUrl: secretUrl } })
    assert.equal(r200.state, "enabled")
    assert.equal(r200.endpoint, `http://127.0.0.1:${port}/mcp`)
    assert.equal(JSON.stringify(r200).includes("secretquery"), false)
    assert.equal(JSON.stringify(r200).includes("user:pass"), false)

    mode = 401
    const r401 = await probeMemoryStatus({ policy: { ok: true, memory: true }, deps: { memoryUrl: secretUrl } })
    assert.equal(r401.state, "degraded")
    assert.equal(r401.reason, "auth_required")

    mode = 502
    const r502 = await probeMemoryStatus({ policy: { ok: true, memory: true }, deps: { memoryUrl: secretUrl } })
    assert.equal(r502.state, "degraded")
    assert.equal(r502.reason, "http_server_error")

    // Test refresh: true via pass_memory_status tool
    const { repo, dbPath } = setupHomeRepo(sb, { memory: true })
    pass = await openPass({ file: dbPath, profile: "home" })
    const ctx = createFakeCtx({
      directory: repo,
      options: { profile: "home", stations: [".opencode/stations/demo.json"], memory: true },
    })
    mode = 200
    cleanup = await start(ctx, {
      pass,
      service,
      product,
      kitchenHome: sb.kitchenHome,
      memoryUrl: secretUrl,
      disableTimer: true,
      disableEventLoop: true,
    })
    const m1 = await ctx.__test.invokeTool("pass_memory_status", {}, { agent: "head-chef", sessionID: "h1" })
    assert.equal(m1.state, "enabled")
    assert.equal(m1.searchAdapterAvailable, false)

    mode = 500
    const m2 = await ctx.__test.invokeTool("pass_memory_status", { refresh: true }, { agent: "head-chef", sessionID: "h1" })
    assert.equal(m2.state, "degraded")
    assert.equal(cleanup.controller.state.memoryHealth, "degraded")
  } finally {
    if (cleanup) await cleanup()
    if (pass) await pass.close()
    await new Promise((resolve) => server.close(resolve))
    sb.cleanup()
  }
})

test("8. pass_memory_search enforces profile/product/station scope, unavailable adapter, timeout, limit cap, and redaction", async () => {
  const sb = makeTempSandbox()
  let pass = null
  let cNoAdapter = null
  let cWithAdapter = null
  try {
    const catalog = [{ product: "Orchard", area: "Core", station: "demo", requires: [] }]
    const { repo, dbPath } = setupHomeRepo(sb, { memory: true, catalog })
    pass = await openPass({ file: dbPath, profile: "home" })

    const ctx1 = createFakeCtx({
      directory: repo,
      options: { profile: "home", stations: [".opencode/stations/demo.json"], memory: true },
    })
    cNoAdapter = await start(ctx1, {
      pass,
      service,
      product,
      kitchenHome: sb.kitchenHome,
      probeMemory: async () => true,
      disableTimer: true,
      disableEventLoop: true,
    })
    const unavail = await ctx1.__test.invokeTool("pass_memory_search", { query: "cart" }, { agent: "head-chef", sessionID: "h1" })
    assert.equal(unavail.ok, false)
    assert.equal(unavail.code, "unavailable")
    assert.equal(unavail.reason, "memory_search_adapter_unavailable")
    await cNoAdapter()
    cNoAdapter = null

    let seenRequest = null
    const ctx2 = createFakeCtx({
      directory: repo,
      options: { profile: "home", stations: [".opencode/stations/demo.json"], memory: true },
    })
    cWithAdapter = await start(ctx2, {
      pass,
      service,
      product,
      kitchenHome: sb.kitchenHome,
      probeMemory: async () => true,
      searchMemory: async (req) => {
        seenRequest = req
        if (req.query === "slow") return new Promise(() => {})
        return [
          { id: "1", profile: "work", title: "FOREIGN", snippet: "must drop" },
          { id: "2", profile: "home", stationId: "other", title: "OTHER_ST", snippet: "must drop" },
          { id: "3", profile: "home", stationId: "demo", product: "Orchard", title: "Match", snippet: "found ghp_1234567890abcdef" },
          { id: "4", profile: "home", stationId: "demo", product: "Orchard", title: "Match2", snippet: "ok" },
        ]
      },
      memorySearchTimeoutMs: 50,
      disableTimer: true,
      disableEventLoop: true,
    })

    const badStation = await ctx2.__test.invokeTool(
      "pass_memory_search",
      { query: "cart", stationId: "foreign" },
      { agent: "head-chef", sessionID: "h1" },
    )
    assert.equal(badStation.ok, false)
    assert.equal(badStation.code, "denied")

    const badProd = await ctx2.__test.invokeTool(
      "pass_memory_search",
      { query: "cart", product: "Unknown" },
      { agent: "head-chef", sessionID: "h1" },
    )
    assert.equal(badProd.ok, false)
    assert.equal(badProd.code, "denied")

    const res = await ctx2.__test.invokeTool(
      "pass_memory_search",
      { query: "cart", stationId: "demo", product: "Orchard", limit: 1 },
      { agent: "head-chef", sessionID: "h1" },
    )
    assert.equal(res.ok, true)
    assert.equal(seenRequest.profile, "home")
    assert.equal(seenRequest.readOnly, true)
    assert.equal(Object.isFrozen(seenRequest), true)
    assert.equal(res.filteredOutCount, 2)
    assert.equal(res.count, 1)
    assert.equal(res.truncated, true)
    assert.equal(res.results[0].snippet.includes("ghp_"), false)

    const timeoutRes = await ctx2.__test.invokeTool(
      "pass_memory_search",
      { query: "slow" },
      { agent: "head-chef", sessionID: "h1" },
    )
    assert.equal(timeoutRes.ok, false)
    assert.equal(timeoutRes.reason, "memory_search_timeout")
  } finally {
    if (cNoAdapter) await cNoAdapter()
    if (cWithAdapter) await cWithAdapter()
    if (pass) await pass.close()
    sb.cleanup()
  }
})

test("9. pass_logs caps ring buffer, filters cleanly, redacts secrets, and never mutates pass.sqlite rev", async () => {
  const log = createDiagLog({ maxEntries: 12, homeDir: "/Users/alice" })
  for (let i = 1; i <= 15; i++) {
    log.record({
      level: i % 3 === 0 ? "warn" : "info",
      component: i % 2 === 0 ? "worker" : "host",
      event: `ev_${i}`,
      message: `msg ${i} Bearer supersecret_${i} /Users/alice/code`,
    })
  }
  assert.equal(log.size(), 12)
  assert.equal(log.droppedCount(), 3)

  const q = log.query({ level: "warn", component: "worker", limit: 5 })
  assert.ok(q.entries.every((e) => e.level === "warn" && e.component === "worker"))
  assert.ok(q.entries.every((e) => !e.message.includes("supersecret_") && !e.message.includes("/Users/alice")))

  const sb = makeTempSandbox()
  let pass = null
  let cleanup = null
  try {
    const { repo, dbPath } = setupHomeRepo(sb)
    pass = await openPass({ file: dbPath, profile: "home" })
    const ctx = createFakeCtx({
      directory: repo,
      options: { profile: "home", stations: [".opencode/stations/demo.json"] },
    })
    cleanup = await start(ctx, {
      pass,
      service,
      product,
      kitchenHome: sb.kitchenHome,
      disableTimer: true,
      disableEventLoop: true,
    })
    const revBefore = (await pass.read()).rev
    const res = await ctx.__test.invokeTool("pass_logs", { limit: 10 }, { agent: "head-chef", sessionID: "h1" })
    const revAfter = (await pass.read()).rev
    assert.equal(res.ok, true)
    assert.ok(res.entries.length > 0)
    assert.equal(revAfter, revBefore)
  } finally {
    if (cleanup) await cleanup()
    if (pass) await pass.close()
    sb.cleanup()
  }
})

test("10. pass_trace returns bounded redacted timeline scoped to orderId / taskId / stationId / sinceRev", async () => {
  const sb = makeTempSandbox()
  let pass = null
  let cleanup = null
  try {
    const { repo, dbPath } = setupHomeRepo(sb)
    pass = await openPass({ file: dbPath, profile: "home" })
    let t = 1_700_000_000_000
    const now = () => (t += 100)
    const ctx = createFakeCtx({
      directory: repo,
      options: { profile: "home", stations: [".opencode/stations/demo.json"] },
    })
    cleanup = await start(ctx, {
      pass,
      service,
      product,
      now,
      kitchenHome: sb.kitchenHome,
      disableTimer: true,
      disableEventLoop: true,
    })

    await pass.apply({
      type: "submit",
      id: "submit:tr1",
      now: now(),
      order: {
        id: "tr1",
        nodes: [{ id: "n1", station: "demo", source: "direct:tr1:n1", after: [], brief: "Report." }],
      },
    })
    await pass.apply({ type: "reserve", id: "res:tr1:n1", now: now(), orderId: "tr1", nodeId: "n1", limit: 2, occupied: [] })
    await pass.apply({
      type: "submit",
      id: "submit:tr2",
      now: now(),
      order: {
        id: "tr2",
        nodes: [{ id: "n1", station: "demo", source: "build:tr2:n1", after: [], brief: "Build." }],
      },
    })

    const traced = await ctx.__test.invokeTool("pass_trace", { orderId: "tr1" }, { agent: "head-chef", sessionID: "h1" })
    assert.equal(traced.ok, true)
    assert.equal(traced.tasks.length, 1)
    assert.equal(traced.tasks[0].mode, "report")
    assert.equal(traced.tasks[0].phase, "queued_not_picked_up")
    assert.ok(traced.events.every((e) => e.id.includes("tr1")))

    const since = await ctx.__test.invokeTool("pass_trace", { sinceRev: 2, limit: 1 }, { agent: "head-chef", sessionID: "h1" })
    assert.equal(since.ok, true)
    assert.equal(since.events.length, 1)
    assert.ok(since.events[0].rev > 2)
  } finally {
    if (cleanup) await cleanup()
    if (pass) await pass.close()
    sb.cleanup()
  }
})

test("11. pass_docs serves allowlisted version-matched manual and blocks traversal, unknown IDs, and symlinks", async () => {
  const sb = makeTempSandbox()
  let pass = null
  let cleanup = null
  try {
    const listed = listDocs()
    assert.equal(listed.ok, true)
    assert.equal(listed.version, "0.4.0")
    assert.ok(listed.docs.length >= 15)
    assert.ok(listed.docs.some((d) => d.id === "diagnostics"))

    const searched = searchDocs({ query: "queued", limit: 5 })
    assert.equal(searched.ok, true)
    assert.ok(searched.results.length > 0)

    const sec = getDocSection({ docId: "diagnostics", anchor: "state-taxonomy", maxChars: 600 })
    assert.equal(sec.ok, true)
    assert.match(sec.content, /enabled/)

    assert.equal(getDocSection({ docId: "../package.json" }).ok, false)
    assert.equal(getDocSection({ docId: "diagnostics", anchor: "no-such-anchor" }).code, "missing")
    assert.equal(searchDocs({ query: "test", docId: "../../etc/passwd" }).ok, false)

    // Verify symlink rejection against a disposable fixture root
    const fakePkg = path.join(sb.base, "fake-pkg")
    fs.mkdirSync(path.join(fakePkg, "docs"), { recursive: true })
    fs.writeFileSync(path.join(fakePkg, "package.json"), JSON.stringify({ name: "x", version: "9.9.9" }))
    const outside = path.join(sb.base, "secret.md")
    fs.writeFileSync(outside, "# Secret\ntoken=abc")
    fs.symlinkSync(outside, path.join(fakePkg, "docs", "diagnostics.md"))
    clearDocsIndexCache()
    const fakeIdx = getDocsIndex(fakePkg)
    assert.equal(fakeIdx.byId.has("diagnostics"), false)
    assert.ok(fakeIdx.missing.includes("diagnostics"))
    clearDocsIndexCache()

    const { repo, dbPath } = setupHomeRepo(sb)
    pass = await openPass({ file: dbPath, profile: "home" })
    const ctx = createFakeCtx({
      directory: repo,
      options: { profile: "home", stations: [".opencode/stations/demo.json"] },
    })
    cleanup = await start(ctx, {
      pass,
      service,
      product,
      kitchenHome: sb.kitchenHome,
      disableTimer: true,
      disableEventLoop: true,
    })
    const docRes = await ctx.__test.invokeTool(
      "pass_docs",
      { action: "get", docId: "diagnostics", anchor: "all-eight-tools" },
      { agent: "head-chef", sessionID: "h1" },
    )
    assert.equal(docRes.ok, true)
    assert.equal(docRes.version, "0.4.0")
    assert.match(docRes.content, /pass_doctor/)
  } finally {
    if (cleanup) await cleanup()
    if (pass) await pass.close()
    sb.cleanup()
  }
})

test("12. failed policy keeps read-only diagnostics reachable for head-chef while failing closed on scoped tools; audit regressions intact", async () => {
  const sb = makeTempSandbox()
  let cleanup = null
  try {
    const unconfiguredRepo = path.join(sb.base, "unconfigured")
    fs.mkdirSync(unconfiguredRepo, { recursive: true })
    const ctx = createFakeCtx({
      directory: unconfiguredRepo,
      options: { profile: "home" },
    })
    cleanup = await start(ctx, {
      service,
      product,
      kitchenHome: sb.kitchenHome,
      installedProfile: "home",
      disableTimer: true,
      disableEventLoop: true,
    })

    // Invoke execute() directly as head-chef (when policy fails, host agent isolation disables execute.before for head-chef)
    const callDirect = async (name, input = {}) =>
      JSON.parse((await ctx.__test.tools.get(name).execute(input, { agent: "head-chef", sessionID: "h-fail" })).content)

    assert.equal((await callDirect("pass_version")).policyState, "disabled")
    assert.equal((await callDirect("pass_doctor")).overall, "disabled")
    assert.equal((await callDirect("pass_logs")).ok, true)
    assert.equal((await callDirect("pass_memory_status")).state, "unknown")
    assert.equal((await callDirect("pass_docs", { action: "list" })).ok, true)

    assert.equal((await callDirect("pass_memory_search", { query: "x" })).ok, false)
    assert.equal((await callDirect("pass_trace")).ok, false)
    assert.equal((await callDirect("pass_explain", { subject: "consent" })).ok, false)

    // Regression: briefing reads data.status and reportedAt (d945f57)
    const brief = service.briefing(
      {
        orders: [{ id: "o1", nodes: [{ id: "n1", station: "demo", source: "direct:o1:n1", after: [], state: "done", held: false }] }],
        tasks: [],
        records: [
          { space: "decision", key: "d1", version: 1, data: { status: "pending", proposal: { summary: "Needs review" } } },
          { space: "delivery", key: "dispatch:o1:n1", version: 1, data: { outcome: "done", reportedAt: 1_700_000_000_000, summary: "Done" } },
        ],
      },
      1_700_000_001_000,
    )
    assert.match(brief, /pending|review|d1/i)
  } finally {
    if (cleanup) await cleanup()
    sb.cleanup()
  }
})

test("13. regression: searchMemoryReadOnly fails closed on missing/null scope tags and caps iteration at 500 items", async () => {
  const sb = makeTempSandbox()
  let pass = null
  let cleanup = null
  try {
    const catalog = [{ product: "Orchard", area: "Core", station: "demo", requires: [] }]
    const { repo, dbPath } = setupHomeRepo(sb, { memory: true, catalog })
    pass = await openPass({ file: dbPath, profile: "home" })

    const ctx = createFakeCtx({
      directory: repo,
      options: { profile: "home", stations: [".opencode/stations/demo.json"], memory: true },
    })

    const hugeItems = [
      // Missing / null profile -> MUST drop
      { id: "no-prof", title: "NoProf", snippet: "drop me" },
      { id: "null-prof", profile: null, title: "NullProf", snippet: "drop me" },
      { id: "wrong-prof", profile: "work", title: "WrongProf", snippet: "drop me" },
      // Missing / null stationId when scoped -> MUST drop
      { id: "no-st", profile: "home", product: "Orchard", title: "NoStation", snippet: "drop me" },
      { id: "null-st", profile: "home", stationId: null, product: "Orchard", title: "NullStation", snippet: "drop me" },
      // Missing / null product when scoped -> MUST drop
      { id: "no-prod", profile: "home", stationId: "demo", title: "NoProd", snippet: "drop me" },
      { id: "null-prod", profile: "home", stationId: "demo", product: null, title: "NullProd", snippet: "drop me" },
      // Valid exact match
      { id: "ok-1", profile: "home", stationId: "demo", product: "Orchard", title: "Exact", snippet: "keep me" },
    ]
    // Push >500 trailing items with a valid match beyond index 500
    for (let i = 0; i < 600; i++) {
      hugeItems.push({
        id: `extra-${i}`,
        profile: "home",
        stationId: "demo",
        product: "Orchard",
        title: `Extra ${i}`,
        snippet: `item ${i}`,
      })
    }

    cleanup = await start(ctx, {
      pass,
      service,
      product,
      kitchenHome: sb.kitchenHome,
      probeMemory: async () => true,
      searchMemory: async () => hugeItems,
      disableTimer: true,
      disableEventLoop: true,
    })

    const res = await ctx.__test.invokeTool(
      "pass_memory_search",
      { query: "orchard", stationId: "demo", product: "Orchard", limit: 20 },
      { agent: "head-chef", sessionID: "h1" },
    )
    assert.equal(res.ok, true)
    assert.equal(res.filteredOutCount, 7)
    assert.equal(res.totalMatched, 500 - 7)
    assert.equal(res.truncated, true)
    assert.equal(res.count, 20)
    assert.equal(res.results[0].id, "ok-1")

    // Unscoped search also drops missing/null profile
    const unscopedRes = await ctx.__test.invokeTool(
      "pass_memory_search",
      { query: "orchard", limit: 20 },
      { agent: "head-chef", sessionID: "h1" },
    )
    assert.equal(unscopedRes.ok, true)
    assert.equal(unscopedRes.truncated, true)
    assert.equal(unscopedRes.results.every((r) => r.profile === "home"), true)
    assert.equal(unscopedRes.results.some((r) => r.id === "no-prof" || r.id === "null-prof"), false)
  } finally {
    if (cleanup) await cleanup()
    if (pass) await pass.close()
    sb.cleanup()
  }
})

test("14. regression: pass_trace uses exact token boundaries (n1 vs n10), strict AND semantics, and denies unregistered stationId", async () => {
  const sb = makeTempSandbox()
  let pass = null
  let cleanup = null
  try {
    const repo = path.join(sb.base, "repo")
    fs.mkdirSync(repo, { recursive: true })
    writeStationManifest(repo, ".opencode/stations/alpha.json", createDemoManifest("alpha", repo))
    writeStationManifest(repo, ".opencode/stations/beta.json", createDemoManifest("beta", repo))
    const policy = {
      version: 1,
      profile: "home",
      headRoot: repo,
      locations: [
        {
          root: repo,
          stations: [
            { id: "alpha", manifest: ".opencode/stations/alpha.json", forgeRepo: "example/alpha", jiraSite: null, legacy: {} },
            { id: "beta", manifest: ".opencode/stations/beta.json", forgeRepo: "example/beta", jiraSite: null, legacy: {} },
          ],
        },
      ],
      mode: "auto",
      memory: false,
      jobs: [],
      catalog: [],
      jiraReadTools: [],
      slack: { enabled: false, team: null, channels: [] },
    }
    const { dir } = writePrivatePolicy(sb.kitchenHome, "home", policy)
    pass = await openPass({ file: path.join(dir, "pass.sqlite"), profile: "home" })

    let t = 1_700_000_000_000
    const now = () => (t += 100)
    const ctx = createFakeCtx({
      directory: repo,
      options: { profile: "home" },
    })
    cleanup = await start(ctx, {
      pass,
      service,
      product,
      now,
      kitchenHome: sb.kitchenHome,
      disableTimer: true,
      disableEventLoop: true,
    })

    // Order o1 with n1 (alpha) and n10 (beta) to test substring collision + AND filters
    await pass.apply({
      type: "submit",
      id: "submit:o1",
      now: now(),
      order: {
        id: "o1",
        nodes: [
          { id: "n1", station: "alpha", source: "direct:o1:n1", after: [], brief: "n1 report." },
          { id: "n10", station: "beta", source: "direct:o1:n10", after: [], brief: "n10 report." },
        ],
      },
    })
    await pass.apply({ type: "reserve", id: "slot:o1:n1", now: now(), orderId: "o1", nodeId: "n1", limit: 2, occupied: [] })
    await pass.apply({ type: "reserve", id: "slot:o1:n10", now: now(), orderId: "o1", nodeId: "n10", limit: 2, occupied: [] })

    const l1 = (await pass.apply({ type: "lease", id: "lease:alpha:1", now: now(), kind: "station", target: "alpha", worker: "w", ttl: 60_000 })).value
    const l10 = (await pass.apply({ type: "lease", id: "lease:beta:1", now: now(), kind: "station", target: "beta", worker: "w", ttl: 60_000 })).value
    await pass.apply({ type: "settle", id: "send:dispatch:o1:n1:1", now: now(), taskId: l1.id, fence: l1.fence, state: "sent", due: null, result: {} })
    await pass.apply({ type: "settle", id: "send:dispatch:o1:n10:1", now: now(), taskId: l10.id, fence: l10.fence, state: "sent", due: null, result: {} })
    await pass.apply({ type: "put", id: "delivery:dispatch:o1:n1:done", now: now(), space: "delivery", key: "dispatch:o1:n1", version: 0, data: { taskId: "dispatch:o1:n1", stationId: "alpha", source: "direct:o1:n1", outcome: "done", summary: "ok", reportedAt: now() } })
    await pass.apply({ type: "put", id: "delivery:dispatch:o1:n10:done", now: now(), space: "delivery", key: "dispatch:o1:n10", version: 0, data: { taskId: "dispatch:o1:n10", stationId: "beta", source: "direct:o1:n10", outcome: "done", summary: "ok", reportedAt: now() } })
    await pass.apply({ type: "finish", id: "finish:dispatch:o1:n1:done", now: now(), taskId: "dispatch:o1:n1", state: "done", result: {} })
    await pass.apply({ type: "finish", id: "finish:dispatch:o1:n10:done", now: now(), taskId: "dispatch:o1:n10", state: "done", result: {} })

    await pass.apply({
      type: "put",
      id: "dec:o1-alpha",
      now: now(),
      space: "decision",
      key: "prop-o1-alpha",
      version: 0,
      data: { status: "consumed", proposal: { action: "dispatch_order", targets: ["alpha"], payload: { order: { id: "o1" } }, summary: "o1 alpha" } },
    })
    await pass.apply({
      type: "put",
      id: "dec:o1-beta",
      now: now(),
      space: "decision",
      key: "prop-o1-beta",
      version: 0,
      data: { status: "consumed", proposal: { action: "dispatch_order", targets: ["beta"], payload: { order: { id: "o1" } }, summary: "o1 beta" } },
    })
    await pass.apply({
      type: "put",
      id: "health:alpha",
      now: now(),
      space: "health",
      key: `project:${sha256Hex(cleanup.controller.state.policy.stationsById.get("alpha").root).slice(0, 12)}`,
      version: 0,
      data: { component: "project", status: "unavailable", detail: "test", updatedAt: now() },
    })

    // Exact boundary: dispatch:o1:n1 MUST NOT match dispatch:o1:n10 events/tasks/deliveries/decisions
    const n1Trace = await ctx.__test.invokeTool("pass_trace", { taskId: "dispatch:o1:n1" }, { agent: "head-chef", sessionID: "h1" })
    assert.equal(n1Trace.ok, true)
    assert.deepEqual(n1Trace.tasks.map((t) => t.id), ["dispatch:o1:n1"])
    assert.deepEqual(n1Trace.deliveries.map((d) => d.key), ["dispatch:o1:n1"])
    assert.equal(n1Trace.decisions.length, 0)
    assert.equal(n1Trace.health.length, 0)
    assert.equal(n1Trace.events.some((e) => e.id.includes("dispatch:o1:n10")), false)
    assert.equal(n1Trace.events.some((e) => e.id === "send:dispatch:o1:n1:1"), true)
    assert.equal(n1Trace.events.some((e) => e.id === "finish:dispatch:o1:n1:done"), true)

    // Strict AND: orderId=o1 + stationId=alpha must exclude beta tasks/deliveries/decisions/events and unrelated health
    const andTrace = await ctx.__test.invokeTool(
      "pass_trace",
      { orderId: "o1", stationId: "alpha" },
      { agent: "head-chef", sessionID: "h1" },
    )
    assert.equal(andTrace.ok, true)
    assert.deepEqual(andTrace.tasks.map((t) => t.id), ["dispatch:o1:n1"])
    assert.deepEqual(andTrace.deliveries.map((d) => d.key), ["dispatch:o1:n1"])
    assert.deepEqual(andTrace.decisions.map((d) => d.id), ["prop-o1-alpha"])
    assert.equal(andTrace.health.length, 0)
    assert.equal(andTrace.events.some((e) => e.id.includes("dispatch:o1:n10")), false)

    // Unregistered stationId denied
    const badStation = await ctx.__test.invokeTool("pass_trace", { stationId: "foreign" }, { agent: "head-chef", sessionID: "h1" })
    assert.equal(badStation.ok, false)
    assert.equal(badStation.code, "denied")
    assert.equal(badStation.reason, "unregistered_station")
  } finally {
    if (cleanup) await cleanup()
    if (pass) await pass.close()
    sb.cleanup()
  }
})

test("15. regression: probeMemoryStatus uses redirect:manual and reports http_redirect without following 302", async () => {
  let targetHits = 0
  const targetServer = http.createServer((_req, res) => {
    targetHits++
    res.writeHead(200)
    res.end("secret target")
  })
  await new Promise((resolve) => targetServer.listen(0, "127.0.0.1", resolve))
  const targetPort = targetServer.address().port

  const redirectServer = http.createServer((_req, res) => {
    res.writeHead(302, { Location: `http://127.0.0.1:${targetPort}/internal` })
    res.end()
  })
  await new Promise((resolve) => redirectServer.listen(0, "127.0.0.1", resolve))
  const redirectPort = redirectServer.address().port

  const sb = makeTempSandbox()
  let pass = null
  let cleanup = null
  try {
    const res = await probeMemoryStatus({
      policy: { ok: true, memory: true },
      deps: { memoryUrl: `http://127.0.0.1:${redirectPort}/mcp` },
    })
    assert.equal(res.state, "degraded")
    assert.equal(res.reason, "http_redirect")
    assert.equal(res.httpStatus, 302)
    assert.equal(targetHits, 0)

    const { repo, dbPath } = setupHomeRepo(sb, { memory: true })
    pass = await openPass({ file: dbPath, profile: "home" })
    const ctx = createFakeCtx({
      directory: repo,
      options: { profile: "home", stations: [".opencode/stations/demo.json"], memory: true },
    })
    cleanup = await start(ctx, {
      pass,
      service,
      product,
      kitchenHome: sb.kitchenHome,
      memoryUrl: `http://127.0.0.1:${redirectPort}/mcp`,
      disableTimer: true,
      disableEventLoop: true,
    })
    const toolRes = await ctx.__test.invokeTool("pass_memory_status", { refresh: true }, { agent: "head-chef", sessionID: "h1" })
    assert.equal(toolRes.state, "degraded")
    assert.equal(toolRes.reason, "http_redirect")
    assert.equal(targetHits, 0)
  } finally {
    if (cleanup) await cleanup()
    if (pass) await pass.close()
    await new Promise((resolve) => redirectServer.close(resolve))
    await new Promise((resolve) => targetServer.close(resolve))
    sb.cleanup()
  }
})

test("16. regression: redactString / redactValue redact camelCase secret names and stay fast on adversarial 'at ' input", () => {
  const camelObj = redactValue({
    accessToken: "tok_a",
    refreshToken: "tok_r",
    authToken: "tok_auth",
    clientSecret: "sec_c",
    webhookSecret: "sec_w",
    signingKey: "key_s",
    sessionCookie: "cook_1",
    botToken: "tok_b",
    jiraToken: "tok_j",
    slackToken: "tok_sl",
    maxTokens: 4096,
    monkey: "safe",
  })
  for (const k of [
    "accessToken",
    "refreshToken",
    "authToken",
    "clientSecret",
    "webhookSecret",
    "signingKey",
    "sessionCookie",
    "botToken",
    "jiraToken",
    "slackToken",
  ]) {
    assert.equal(camelObj[k], "[REDACTED]", `${k} should be redacted`)
  }
  assert.equal(camelObj.maxTokens, 4096)
  assert.equal(camelObj.monkey, "safe")

  const camelStr = redactString(
    "accessToken=a1 clientSecret: 'c2' webhookSecret=w3 signingKey=k4 sessionCookie=sc5 jiraToken=j6 slackToken=s7 maxTokens=99",
    { maxLen: 500 },
  )
  for (const secret of ["a1", "c2", "w3", "k4", "sc5", "j6", "s7"]) {
    assert.equal(camelStr.includes(secret), false, `camelCase assignment secret leaked: ${secret} in ${camelStr}`)
  }
  assert.match(camelStr, /maxTokens=99/)

  // Adversarial repeated "at " string must complete quickly without quadratic backtracking
  const adversarial = "at ".repeat(20_000) + "end"
  const startMs = Date.now()
  const out = redactString(adversarial, { maxLen: 200 })
  const elapsedMs = Date.now() - startMs
  assert.ok(elapsedMs < 500, `redactString took too long on adversarial input: ${elapsedMs}ms`)
  assert.equal(out.length, 200)
  assert.ok(out.endsWith("...[truncated]"))
})
