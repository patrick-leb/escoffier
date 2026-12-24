import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import { openPass } from "../../src/pass/index.js"
import * as service from "../../src/service/index.js"
import * as product from "../../src/product/index.js"
import { start } from "../../src/host/index.js"
import {
  createDemoManifest,
  createFakeCtx,
  makeTempSandbox,
  writePrivatePolicy,
  writeStationManifest,
} from "./helpers.mjs"

function createLocalGitRepo(parentDir, name, remoteUrl = `https://github.com/example/${name}.git`) {
  const repoDir = path.join(parentDir, name)
  const gitDir = path.join(repoDir, ".git")
  fs.mkdirSync(gitDir, { recursive: true })
  fs.writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n", "utf8")
  fs.writeFileSync(
    path.join(gitDir, "config"),
    [
      "[core]",
      "\trepositoryformatversion = 0",
      "\tfilemode = true",
      "\tbare = false",
      '[remote "origin"]',
      `\turl = ${remoteUrl}`,
      "\tfetch = +refs/heads/*:refs/remotes/origin/*",
      "",
    ].join("\n"),
    "utf8",
  )
  fs.writeFileSync(path.join(repoDir, "README.md"), `# ${name}\n`, "utf8")
  return fs.realpathSync(repoDir)
}

function setupHomeHq(sb, { extraLocation } = {}) {
  const hqDir = path.join(sb.base, "hq")
  fs.mkdirSync(hqDir, { recursive: true })
  const realHq = fs.realpathSync(hqDir)
  writeStationManifest(realHq, ".opencode/stations/hq-demo.json", createDemoManifest("hq-demo", realHq))

  const locations = [
    {
      root: realHq,
      stations: [
        { id: "hq-demo", manifest: ".opencode/stations/hq-demo.json", forgeRepo: "example/hq-demo", jiraSite: null, legacy: {} },
      ],
    },
  ]
  if (extraLocation) {
    locations.push(extraLocation)
  }

  const policy = {
    version: 1,
    profile: "home",
    headRoot: realHq,
    mode: "observe",
    memory: false,
    locations,
    jobs: [],
    catalog: [{ product: "HQ Suite", area: "core", station: "hq-demo", requires: [] }],
    jiraReadTools: [],
    slack: { enabled: false, team: null, channels: [] },
  }
  writePrivatePolicy(sb.kitchenHome, "home", policy)
  return {
    hqDir: realHq,
    dbPath: path.join(sb.kitchenHome, "escoffier", "home", "pass.sqlite"),
  }
}

test("pass_register_project registers Home HQ observe-mode project without external verifier, updates pass_status, and keeps pass_plan preview-only", async () => {
  const sb = makeTempSandbox()
  let pass = null
  let cleanup = null
  try {
    const { hqDir, dbPath } = setupHomeHq(sb)
    const targetRepo = createLocalGitRepo(sb.base, "oreilly-workshop", "https://github.com/example/oreilly-workshop.git")
    const beforeFiles = fs.readdirSync(targetRepo).sort()

    pass = await openPass({ file: dbPath, profile: "home" })
    const ctx = createFakeCtx({
      directory: hqDir,
      options: { profile: "home", stations: [".opencode/stations/hq-demo.json"] },
      permissionBehavior: "once",
    })

    // Note: NO verifyConsent provided (stock OpenCode 2.6.7 without external verifier!)
    cleanup = await start(ctx, {
      pass,
      service,
      product,
      now: () => 1_700_000_000_000,
      kitchenHome: sb.kitchenHome,
      disableTimer: true,
      disableEventLoop: true,
    })

    // Register with display name containing apostrophe + optional station & area
    const regRes = await ctx.__test.invokeTool(
      "pass_register_project",
      {
        path: targetRepo,
        product: "O'Reilly's Workshop",
        station: "oreilly-workshop",
        area: "web",
      },
      { agent: "head-chef", sessionID: "ses-hq-1", messageID: "msg-1", id: "call-1" },
    )

    assert.equal(regRes.ok, true)
    assert.equal(regRes.registered, true)
    assert.equal(regRes.alreadyRegistered, false)
    assert.equal(regRes.mode, "observe")
    assert.equal(regRes.dispatchable, false)
    assert.deepEqual(regRes.entry, {
      product: "O'Reilly's Workshop",
      area: "web",
      station: "oreilly-workshop",
      root: targetRepo,
      forgeRepo: "example/oreilly-workshop",
    })
    assert.match(regRes.digest, /^[0-9a-f]{64}$/)

    // Verify native permission prompt was per-request (save: []), bound to session/tool/request, with preview
    assert.equal(ctx.__test.permissionAsserts.length, 1)
    const permCall = ctx.__test.permissionAsserts[0]
    assert.equal(permCall.sessionID, "ses-hq-1")
    assert.equal(permCall.agent, "head-chef")
    assert.equal(permCall.action, "escoffier_register_project")
    assert.deepEqual(permCall.save, [])
    assert.deepEqual(permCall.resources, [regRes.digest, "oreilly-workshop", targetRepo])
    assert.deepEqual(permCall.source, { type: "tool", messageID: "msg-1", id: "call-1" })
    assert.match(permCall.metadata.summary, /O'Reilly's Workshop/)
    assert.match(permCall.metadata.summary, /oreilly-workshop/)
    assert.match(permCall.metadata.summary, /observe-mode/)

    // Target repo MUST remain completely untouched
    assert.deepEqual(fs.readdirSync(targetRepo).sort(), beforeFiles)

    // pass_status immediately lists both the new product and the new observe-only station
    const status = await ctx.__test.invokeTool("pass_status", {}, { agent: "head-chef", sessionID: "ses-hq-1" })
    assert.equal(status.ok, true)
    const dynStation = status.stations.find((s) => s.id === "oreilly-workshop")
    assert.ok(dynStation, "newly registered station must appear in pass_status immediately")
    assert.equal(dynStation.root, targetRepo)
    assert.equal(dynStation.limit, 0)
    assert.equal(dynStation.localActive, false)
    assert.equal(dynStation.bindingStatus, "observe-only")
    assert.equal(dynStation.dispatchable, false)
    assert.equal(dynStation.source, "registered")
    assert.equal(dynStation.product, "O'Reilly's Workshop")

    const dynProduct = status.products.find((p) => p.product === "O'Reilly's Workshop")
    assert.ok(dynProduct, "newly registered product must appear in pass_status immediately")
    assert.deepEqual(dynProduct.areas, ["web"])
    assert.deepEqual(dynProduct.stations, ["oreilly-workshop"])
    assert.equal(dynProduct.dispatchable, false)
    assert.equal(dynProduct.source, "registered")

    // pass_plan previews catalog for registered product, but NEVER freezes a proposal or enables dispatch
    const previewPlan = await ctx.__test.invokeTool(
      "pass_plan",
      { product: "O'Reilly's Workshop", areas: ["web"], orderId: "ord-preview" },
      { agent: "head-chef", sessionID: "ses-hq-1" },
    )
    assert.equal(previewPlan.ok, false)
    assert.equal(previewPlan.code, "blocked")
    assert.equal(previewPlan.reason, "observe_only_registration_cannot_dispatch")
    assert.equal(previewPlan.previewOnly, true)
    assert.equal(previewPlan.dispatchable, false)
    assert.deepEqual(previewPlan.stations, ["oreilly-workshop"])
    assert.deepEqual(previewPlan.observeOnlyStations, ["oreilly-workshop"])
    assert.equal(previewPlan.proposalId, undefined)

    // Direct order targeting dynamically registered station is rejected as unregistered_station
    const directPlan = await ctx.__test.invokeTool(
      "pass_plan",
      {
        order: {
          id: "ord-dyn",
          nodes: [{ id: "n1", station: "oreilly-workshop", source: "direct:ord-dyn:n1", after: [], brief: "Try" }],
        },
      },
      { agent: "head-chef", sessionID: "ses-hq-1" },
    )
    assert.equal(directPlan.ok, false)
    assert.equal(directPlan.reason, "unregistered_station")

    // Zero orders, tasks, or decisions were created
    const snap = await pass.read()
    assert.equal(snap.orders.length, 0)
    assert.equal(snap.tasks.length, 0)
    assert.equal(snap.records.filter((r) => r.space === "decision").length, 0)

    // Idempotent repeat registration returns alreadyRegistered without prompting again
    const repeatRes = await ctx.__test.invokeTool(
      "pass_register_project",
      {
        path: targetRepo,
        product: "O'Reilly's Workshop",
        station: "oreilly-workshop",
        area: "web",
      },
      { agent: "head-chef", sessionID: "ses-hq-1" },
    )
    assert.equal(repeatRes.ok, true)
    assert.equal(repeatRes.alreadyRegistered, true)
    assert.equal(repeatRes.registered, false)
    assert.equal(ctx.__test.permissionAsserts.length, 1)

    // Policy-registered Home stations can dispatch routine orders directly without an external verifier
    const realPlan = await ctx.__test.invokeTool(
      "pass_plan",
      {
        order: {
          id: "ord-real",
          nodes: [{ id: "n1", station: "hq-demo", source: "direct:ord-real:n1", after: [], brief: "Check" }],
        },
      },
      { agent: "head-chef", sessionID: "ses-hq-1" },
    )
    assert.equal(realPlan.ok, true)
    const disp = await ctx.__test.invokeTool(
      "pass_dispatch",
      { proposalId: realPlan.proposalId },
      { agent: "head-chef", sessionID: "ses-hq-1" },
    )
    assert.equal(disp.ok, true)
    assert.equal(disp.orderId, "ord-real")
    const decisionRec = (await pass.read()).records.find((r) => r.space === "decision" && r.key === realPlan.proposalId)
    assert.equal(decisionRec?.data?.status, "consumed")
  } finally {
    if (cleanup) await cleanup()
    if (pass) await pass.close()
    sb.cleanup()
  }
})

test("pass_register_project fails closed on auto-allow, always, bypass-hook, rejection, cancellation, and invalid paths", async () => {
  const scenarios = [
    { name: "auto-allow forbidden", permissionBehavior: "auto-allow", expectReason: "registration_auto_allowed_forbidden" },
    { name: "always reply forbidden", permissionBehavior: "always", expectReason: "registration_auto_allowed_forbidden" },
    { name: "evaluate hook bypassed", permissionBehavior: "bypass-hook", expectReason: "register_evaluate_hook_bypassed" },
    { name: "user rejection", permissionBehavior: "reject", expectReason: "registration_rejected" },
    { name: "no confirmation channel", disablePermission: true, disableForm: true, expectReason: "interactive_confirmation_unavailable" },
  ]

  for (const sc of scenarios) {
    const sb = makeTempSandbox()
    let pass = null
    let cleanup = null
    try {
      const { hqDir, dbPath } = setupHomeHq(sb)
      const targetRepo = createLocalGitRepo(sb.base, "sample-app")
      pass = await openPass({ file: dbPath, profile: "home" })
      const ctx = createFakeCtx({
        directory: hqDir,
        options: { profile: "home", stations: [".opencode/stations/hq-demo.json"] },
        permissionBehavior: sc.permissionBehavior,
        disablePermission: sc.disablePermission,
        disableForm: sc.disableForm,
      })
      cleanup = await start(ctx, {
        pass,
        service,
        product,
        now: () => 1_700_000_000_000,
        kitchenHome: sb.kitchenHome,
        disableTimer: true,
        disableEventLoop: true,
      })

      const res = await ctx.__test.invokeTool(
        "pass_register_project",
        { path: targetRepo, product: "Sample App" },
        { agent: "head-chef", sessionID: "ses-1" },
      )
      assert.equal(res.ok, false, sc.name)
      assert.equal(res.reason, sc.expectReason, sc.name)

      const status = await ctx.__test.invokeTool("pass_status", {}, { agent: "head-chef", sessionID: "ses-1" })
      assert.equal(status.stations.some((s) => s.id === "sample-app"), false, `${sc.name}: must not persist`)
    } finally {
      if (cleanup) await cleanup()
      if (pass) await pass.close()
      sb.cleanup()
    }
  }

  // Relative path, HQ overlap, non-git dir, and aborted signal
  const sb = makeTempSandbox()
  let pass = null
  let cleanup = null
  try {
    const { hqDir, dbPath } = setupHomeHq(sb)
    const nonGitDir = path.join(sb.base, "not-a-repo")
    fs.mkdirSync(nonGitDir, { recursive: true })
    const targetRepo = createLocalGitRepo(sb.base, "valid-repo")

    pass = await openPass({ file: dbPath, profile: "home" })
    const ctx = createFakeCtx({
      directory: hqDir,
      options: { profile: "home", stations: [".opencode/stations/hq-demo.json"] },
      permissionBehavior: "once",
    })
    cleanup = await start(ctx, {
      pass,
      service,
      product,
      now: () => 1_700_000_000_000,
      kitchenHome: sb.kitchenHome,
      disableTimer: true,
      disableEventLoop: true,
    })

    // Relative path (e.g. guessing "this repo" as ".") -> rejected before prompt
    const rel = await ctx.__test.invokeTool(
      "pass_register_project",
      { path: ".", product: "Guessed Repo" },
      { agent: "head-chef", sessionID: "ses-1" },
    )
    assert.equal(rel.ok, false)
    assert.equal(rel.reason, "absolute_path_required")
    assert.equal(ctx.__test.permissionAsserts.length, 0)

    // Non-git dir -> safe error code before prompt
    const nonGit = await ctx.__test.invokeTool(
      "pass_register_project",
      { path: nonGitDir, product: "Not Git" },
      { agent: "head-chef", sessionID: "ses-1" },
    )
    assert.equal(nonGit.ok, false)
    assert.equal(nonGit.reason, "not_a_git_repository")
    assert.equal(ctx.__test.permissionAsserts.length, 0)

    // Aborted signal -> fails closed as registration_cancelled
    const abortController = new AbortController()
    abortController.abort()
    const aborted = await ctx.__test.invokeTool(
      "pass_register_project",
      { path: targetRepo, product: "Valid Repo" },
      { agent: "head-chef", sessionID: "ses-1", signal: abortController.signal },
    )
    assert.equal(aborted.ok, false)
    assert.equal(aborted.reason, "registration_cancelled")
    assert.equal(ctx.__test.permissionAsserts.length, 0)
  } finally {
    if (cleanup) await cleanup()
    if (pass) await pass.close()
    sb.cleanup()
  }
})

test("pass_register_project supports native session form fallback when ctx.permission is absent and fails on cancel/reject/tamper", async () => {
  for (const [behavior, expectOk, expectReason] of [
    ["cancel", false, "registration_cancelled"],
    ["reject", false, "registration_rejected"],
    ["tamper-metadata", false, "form_metadata_mismatch"],
    ["auto-approve", true, null],
  ]) {
    const sb = makeTempSandbox()
    let pass = null
    let cleanup = null
    try {
      const { hqDir, dbPath } = setupHomeHq(sb)
      const targetRepo = createLocalGitRepo(sb.base, "form-app")
      pass = await openPass({ file: dbPath, profile: "home" })
      const ctx = createFakeCtx({
        directory: hqDir,
        options: { profile: "home", stations: [".opencode/stations/hq-demo.json"] },
        disablePermission: true,
        formBehavior: behavior,
      })
      cleanup = await start(ctx, {
        pass,
        service,
        product,
        now: () => 1_700_000_000_000,
        kitchenHome: sb.kitchenHome,
        disableTimer: true,
        disableEventLoop: true,
      })

      const res = await ctx.__test.invokeTool(
        "pass_register_project",
        { path: targetRepo, product: "Form's App" },
        { agent: "head-chef", sessionID: "ses-form-1" },
      )
      assert.equal(res.ok, expectOk, behavior)
      if (!expectOk) {
        assert.equal(res.reason, expectReason, behavior)
      } else {
        assert.equal(res.registered, true)
        const createdForm = [...ctx.__test.forms.values()][0]
        const approveField = createdForm.fields.find((f) => f.key === "approve")
        assert.equal(approveField.default, undefined, "approve field must not have a preselected default")
      }
    } finally {
      if (cleanup) await cleanup()
      if (pass) await pass.close()
      sb.cleanup()
    }
  }
})

test("pass_register_project denies non-Head agents and non-HQ Home locations", async () => {
  const sb = makeTempSandbox()
  let pass = null
  let cleanup = null
  try {
    const stationRepo = path.join(sb.base, "other-station")
    fs.mkdirSync(stationRepo, { recursive: true })
    const realStation = fs.realpathSync(stationRepo)
    writeStationManifest(realStation, ".opencode/stations/other.json", createDemoManifest("other", realStation))

    const { dbPath } = setupHomeHq(sb, {
      extraLocation: {
        root: realStation,
        stations: [
          { id: "other", manifest: ".opencode/stations/other.json", forgeRepo: "example/other", jiraSite: null, legacy: {} },
        ],
      },
    })
    const targetRepo = createLocalGitRepo(sb.base, "another-repo")

    pass = await openPass({ file: dbPath, profile: "home" })
    // Start plugin at non-HQ station location
    const ctx = createFakeCtx({
      directory: realStation,
      options: { profile: "home", stations: [".opencode/stations/other.json"] },
      permissionBehavior: "once",
    })
    cleanup = await start(ctx, {
      pass,
      service,
      product,
      now: () => 1_700_000_000_000,
      kitchenHome: sb.kitchenHome,
      disableTimer: true,
      disableEventLoop: true,
    })

    // Non-Head agent denied by execute.before
    await assert.rejects(
      ctx.__test.invokeTool(
        "pass_register_project",
        { path: targetRepo, product: "Another" },
        { agent: "build", sessionID: "ses-1" },
      ),
      /Denied: agent build cannot invoke pass_register_project/,
    )
    await assert.rejects(
      ctx.__test.invokeTool(
        "pass_register_project",
        { path: targetRepo, product: "Another" },
        { agent: "chef-de-partie", sessionID: "ses-1" },
      ),
      /Denied: agent chef-de-partie cannot invoke pass_register_project/,
    )

    // Direct execute on non-HQ location fails closed
    const tool = ctx.__test.tools.get("pass_register_project")
    const directRes = JSON.parse(
      (await tool.execute({ path: targetRepo, product: "Another" }, { agent: "head-chef", sessionID: "ses-1" })).content,
    )
    assert.equal(directRes.ok, false)
    assert.equal(directRes.reason, "not_head_location")
  } finally {
    if (cleanup) await cleanup()
    if (pass) await pass.close()
    sb.cleanup()
  }
})

test("pass_register_project awaits delayed correlated permission.replied and ignores unrelated replies", async () => {
  const sb = makeTempSandbox()
  let pass = null
  let cleanup = null
  try {
    const { hqDir, dbPath } = setupHomeHq(sb)
    const targetRepo = createLocalGitRepo(sb.base, "delayed-reply")
    pass = await openPass({ file: dbPath, profile: "home" })
    const ctx = createFakeCtx({
      directory: hqDir,
      options: { profile: "home", stations: [".opencode/stations/hq-demo.json"] },
      permissionBehavior: "once",
    })

    // Override assert to deliver permission.asked and correlated permission.replied asynchronously
    // AFTER assert resolves, with an unrelated reply in between.
    ctx.permission.assert = async (input) => {
      ctx.__test.permissionAsserts.push(input)
      const evalEvent = {
        sessionID: input.sessionID,
        agent: input.agent,
        action: input.action,
        resources: [...(input.resources ?? [])],
        metadata: input.metadata,
        source: input.source,
        effect: "allow",
        message: undefined,
      }
      for (const h of ctx.__test.permissionEvaluateHooks) {
        await h(evalEvent)
      }
      if (evalEvent.effect !== "ask") {
        throw new Error(`Expected ask effect, got ${evalEvent.effect}`)
      }
      setTimeout(() => {
        ctx.__test.emitEvent({
          type: "permission.asked",
          data: {
            id: "per_delayed_1",
            sessionID: input.sessionID,
            action: input.action,
            resources: [...(input.resources ?? [])],
            save: input.save ?? [],
            metadata: input.metadata,
          },
        })
        // Unrelated reply for a different requestID must be ignored
        ctx.__test.emitEvent({
          type: "permission.replied",
          data: { sessionID: input.sessionID, requestID: "per_other_999", reply: "always" },
        })
        // Unrelated reply for a different sessionID must be ignored
        ctx.__test.emitEvent({
          type: "permission.replied",
          data: { sessionID: "ses-other", requestID: "per_delayed_1", reply: "reject" },
        })
        setTimeout(() => {
          ctx.__test.emitEvent({
            type: "permission.replied",
            data: { sessionID: input.sessionID, requestID: "per_delayed_1", reply: "once" },
          })
        }, 30)
      }, 20)
    }

    cleanup = await start(ctx, {
      pass,
      service,
      product,
      now: () => 1_700_000_000_000,
      kitchenHome: sb.kitchenHome,
      permissionReplyTimeoutMs: 500,
      disableTimer: true,
      disableEventLoop: true,
    })

    const res = await ctx.__test.invokeTool(
      "pass_register_project",
      { path: targetRepo, product: "Delayed Reply", station: "delayed-reply", area: "main" },
      { agent: "head-chef", sessionID: "ses-delayed-1" },
    )
    assert.equal(res.ok, true)
    assert.equal(res.registered, true)
  } finally {
    if (cleanup) await cleanup()
    if (pass) await pass.close()
    sb.cleanup()
  }
})

test("pass_register_project fails closed on bounded timeout when correlated permission.replied never arrives", async () => {
  const sb = makeTempSandbox()
  let pass = null
  let cleanup = null
  try {
    const { hqDir, dbPath } = setupHomeHq(sb)
    const targetRepo = createLocalGitRepo(sb.base, "timeout-repo")
    pass = await openPass({ file: dbPath, profile: "home" })
    const ctx = createFakeCtx({
      directory: hqDir,
      options: { profile: "home", stations: [".opencode/stations/hq-demo.json"] },
      permissionBehavior: "once",
    })

    ctx.permission.assert = async (input) => {
      const evalEvent = {
        sessionID: input.sessionID,
        agent: input.agent,
        action: input.action,
        resources: [...(input.resources ?? [])],
        metadata: input.metadata,
        source: input.source,
        effect: "allow",
        message: undefined,
      }
      for (const h of ctx.__test.permissionEvaluateHooks) {
        await h(evalEvent)
      }
      ctx.__test.emitEvent({
        type: "permission.asked",
        data: {
          id: "per_timeout_1",
          sessionID: input.sessionID,
          action: input.action,
          resources: [...(input.resources ?? [])],
          save: input.save ?? [],
        },
      })
      // Never emit correlated permission.replied
    }

    cleanup = await start(ctx, {
      pass,
      service,
      product,
      now: () => 1_700_000_000_000,
      kitchenHome: sb.kitchenHome,
      permissionReplyTimeoutMs: 60,
      disableTimer: true,
      disableEventLoop: true,
    })

    const res = await ctx.__test.invokeTool(
      "pass_register_project",
      { path: targetRepo, product: "Timeout Repo", station: "timeout-repo", area: "main" },
      { agent: "head-chef", sessionID: "ses-timeout-1" },
    )
    assert.equal(res.ok, false)
    assert.equal(res.code, "denied")
    assert.equal(res.reason, "registration_reply_timeout")
    assert.equal(res.registered, false)

    const status = await ctx.__test.invokeTool("pass_status", {}, { agent: "head-chef", sessionID: "ses-timeout-1" })
    assert.equal(status.stations.some((s) => s.id === "timeout-repo"), false)
  } finally {
    if (cleanup) await cleanup()
    if (pass) await pass.close()
    sb.cleanup()
  }
})

test("pass_register_project reloads and intersects policy before commit to deny mid-approval edits", async () => {
  const scenarios = [
    {
      name: "policy.json modified mid-approval",
      mutate({ sb, hqDir }) {
        writePrivatePolicy(sb.kitchenHome, "home", {
          version: 1,
          profile: "home",
          headRoot: hqDir,
          mode: "observe",
          memory: false,
          locations: [
            {
              root: hqDir,
              stations: [
                {
                  id: "hq-demo",
                  manifest: ".opencode/stations/hq-demo.json",
                  forgeRepo: "example/hq-demo",
                  jiraSite: null,
                  legacy: {},
                },
              ],
            },
          ],
          jobs: [],
          catalog: [{ product: "HQ Suite", area: "ops", station: "hq-demo", requires: [] }],
          jiraReadTools: [],
          slack: { enabled: false, team: null, channels: [] },
        })
      },
    },
    {
      name: "policy.json permissions loosened mid-approval",
      mutate({ sb }) {
        const policyPath = path.join(sb.kitchenHome, "escoffier", "home", "policy.json")
        fs.chmodSync(policyPath, 0o644)
      },
    },
    {
      name: "station manifest edited mid-approval",
      mutate({ hqDir }) {
        writeStationManifest(
          hqDir,
          ".opencode/stations/hq-demo.json",
          createDemoManifest("hq-demo", hqDir, { maxConcurrentWorktrees: 2 }),
        )
      },
    },
    {
      name: "ctx.options widened mid-approval",
      mutate({ ctx }) {
        ctx.options.mode = "auto"
      },
    },
  ]

  for (const sc of scenarios) {
    const sb = makeTempSandbox()
    let pass = null
    let cleanup = null
    try {
      const { hqDir, dbPath } = setupHomeHq(sb)
      const targetRepo = createLocalGitRepo(sb.base, "mid-edit-repo")
      pass = await openPass({ file: dbPath, profile: "home" })
      const ctx = createFakeCtx({
        directory: hqDir,
        options: { profile: "home", stations: [".opencode/stations/hq-demo.json"], mode: "observe" },
        permissionBehavior: "once",
      })

      const origAssert = ctx.permission.assert.bind(ctx.permission)
      ctx.permission.assert = async (input) => {
        sc.mutate({ sb, hqDir, ctx })
        return origAssert(input)
      }

      cleanup = await start(ctx, {
        pass,
        service,
        product,
        now: () => 1_700_000_000_000,
        kitchenHome: sb.kitchenHome,
        disableTimer: true,
        disableEventLoop: true,
      })

      const res = await ctx.__test.invokeTool(
        "pass_register_project",
        { path: targetRepo, product: "Mid Edit Repo", station: "mid-edit-repo", area: "main" },
        { agent: "head-chef", sessionID: "ses-mid-edit" },
      )
      assert.equal(res.ok, false, sc.name)
      assert.equal(res.code, "stale", sc.name)
      assert.equal(res.reason, "policy_changed_before_commit", sc.name)
      assert.equal(res.registered, false, sc.name)

      const regPath = path.join(sb.kitchenHome, "escoffier", "home", "registrations.json")
      assert.equal(fs.existsSync(regPath), false, `${sc.name}: must not persist`)
    } finally {
      if (cleanup) await cleanup()
      if (pass) await pass.close()
      sb.cleanup()
    }
  }
})
