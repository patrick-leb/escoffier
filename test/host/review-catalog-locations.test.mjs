import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import { openPass } from "../../src/pass/index.js"
import * as service from "../../src/service/index.js"
import * as product from "../../src/product/index.js"
import { start } from "../../src/host/index.js"
import { loadAndIntersectPolicy } from "../../src/host/policy.js"
import {
  getRegistrationsPath,
  loadRegistrations,
  prepareRegistration,
} from "../../src/host/registrations.js"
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

test("pass_plan uses original policy catalog exclusively: observe-only api metadata never satisfies unknown-requirement:web->api", async () => {
  const sb = makeTempSandbox("escoffier-rev-cat-")
  let pass = null
  let cleanup = null
  try {
    const hqDir = path.join(sb.base, "hq")
    fs.mkdirSync(hqDir, { recursive: true })
    const realHq = fs.realpathSync(hqDir)
    writeStationManifest(realHq, ".opencode/stations/hq-web.json", createDemoManifest("hq-web", realHq))

    const rawPolicy = {
      version: 1,
      profile: "home",
      headRoot: realHq,
      mode: "observe",
      memory: false,
      locations: [
        {
          root: realHq,
          stations: [
            { id: "hq-web", manifest: ".opencode/stations/hq-web.json", forgeRepo: "example/hq-web", jiraSite: null, legacy: {} },
          ],
        },
      ],
      jobs: [],
      catalog: [
        { product: "widget", area: "web", station: "hq-web", requires: ["api"] },
        { product: "HQ Suite", area: "core", station: "hq-web", requires: [] },
      ],
      jiraReadTools: [],
      slack: { enabled: false, team: null, channels: [] },
    }
    writePrivatePolicy(sb.kitchenHome, "home", rawPolicy)

    const apiRepo = createLocalGitRepo(sb.base, "widget-api", "https://github.com/example/widget-api.git")
    const suiteDocsRepo = createLocalGitRepo(sb.base, "suite-docs", "https://github.com/example/suite-docs.git")
    const dbPath = path.join(sb.kitchenHome, "escoffier", "home", "pass.sqlite")
    pass = await openPass({ file: dbPath, profile: "home" })

    const ctx = createFakeCtx({
      directory: realHq,
      options: { profile: "home", stations: [".opencode/stations/hq-web.json"] },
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

    // Register observe-only metadata for widget/api (which satisfies web's missing requires: ["api"] in preview catalog)
    const regApi = await ctx.__test.invokeTool(
      "pass_register_project",
      { path: apiRepo, product: "widget", station: "dyn-api", area: "api" },
      { agent: "head-chef", sessionID: "ses-hq-1", messageID: "msg-1", id: "call-1" },
    )
    assert.equal(regApi.ok, true)
    assert.equal(regApi.dispatchable, false)

    // Register observe-only metadata for HQ Suite/docs (unrelated to HQ Suite/core)
    const regDocs = await ctx.__test.invokeTool(
      "pass_register_project",
      { path: suiteDocsRepo, product: "HQ Suite", station: "suite-docs", area: "docs" },
      { agent: "head-chef", sessionID: "ses-hq-1", messageID: "msg-2", id: "call-2" },
    )
    assert.equal(regDocs.ok, true)
    assert.equal(regDocs.dispatchable, false)

    // Calling pass_plan for widget/web MUST fail with unknown-requirement:web->api from original policy catalog
    const webOnly = await ctx.__test.invokeTool(
      "pass_plan",
      { product: "widget", areas: ["web"], orderId: "ord-web-only" },
      { agent: "head-chef", sessionID: "ses-hq-1" },
    )
    assert.equal(webOnly.ok, false)
    assert.equal(webOnly.code, "blocked")
    assert.equal(webOnly.reason, "unknown-requirement:web->api")
    assert.equal(webOnly.proposalId, undefined)

    // Calling pass_plan for widget/web+api MUST stay blocked and preview-only (never dispatchable)
    const webAndApi = await ctx.__test.invokeTool(
      "pass_plan",
      { product: "widget", areas: ["web", "api"], orderId: "ord-web-api" },
      { agent: "head-chef", sessionID: "ses-hq-1" },
    )
    assert.equal(webAndApi.ok, false)
    assert.equal(webAndApi.code, "blocked")
    assert.equal(webAndApi.reason, "observe_only_registration_cannot_dispatch")
    assert.equal(webAndApi.previewOnly, true)
    assert.equal(webAndApi.dispatchable, false)
    assert.deepEqual(webAndApi.observeOnlyStations, ["dyn-api"])
    assert.equal(webAndApi.proposalId, undefined)

    // No proposals, orders, or tasks created from blocked routes
    const snapBefore = await pass.read()
    assert.equal(snapBefore.orders.length, 0)
    assert.equal(snapBefore.tasks.length, 0)
    assert.equal(snapBefore.records.filter((r) => r.space === "decision").length, 0)

    // Valid policy-only route still works cleanly even with dynamic metadata on another area
    const validPlan = await ctx.__test.invokeTool(
      "pass_plan",
      { product: "HQ Suite", areas: ["core"], orderId: "ord-suite-core", mode: "report" },
      { agent: "head-chef", sessionID: "ses-hq-1" },
    )
    assert.equal(validPlan.ok, true)
    assert.deepEqual(validPlan.stations, ["hq-web"])
    assert.equal(validPlan.orderId, "ord-suite-core")
  } finally {
    if (cleanup) await cleanup()
    if (pass) await pass.close()
    sb.cleanup()
  }
})

test("effective policy preserves all validated location roots including zero-station locations and rejects registration overlap", async () => {
  const sb = makeTempSandbox("escoffier-rev-loc-")
  let pass = null
  let cleanup = null
  try {
    const hqDir = path.join(sb.base, "hq")
    fs.mkdirSync(hqDir, { recursive: true })
    const realHq = fs.realpathSync(hqDir)
    writeStationManifest(realHq, ".opencode/stations/hq-demo.json", createDemoManifest("hq-demo", realHq))

    // Zero-station policy location distinct from headRoot
    const zeroStationDir = createLocalGitRepo(sb.base, "zero-station-loc", "https://github.com/example/zero-loc.git")
    const nestedRepo = createLocalGitRepo(zeroStationDir, "nested-app", "https://github.com/example/nested-app.git")

    // Parent directory containing a separate zero-station policy location
    const parentRepo = createLocalGitRepo(sb.base, "parent-wrap", "https://github.com/example/parent-wrap.git")
    const childZeroLoc = path.join(parentRepo, "reserved-zone")
    fs.mkdirSync(childZeroLoc, { recursive: true })
    const realChildZeroLoc = fs.realpathSync(childZeroLoc)

    const rawPolicy = {
      version: 1,
      profile: "home",
      headRoot: realHq,
      mode: "observe",
      memory: false,
      locations: [
        {
          root: realHq,
          stations: [
            { id: "hq-demo", manifest: ".opencode/stations/hq-demo.json", forgeRepo: "example/hq-demo", jiraSite: null, legacy: {} },
          ],
        },
        { root: zeroStationDir, stations: [] },
        { root: realChildZeroLoc, stations: [] },
      ],
      jobs: [],
      catalog: [],
      jiraReadTools: [],
      slack: { enabled: false, team: null, channels: [] },
    }
    writePrivatePolicy(sb.kitchenHome, "home", rawPolicy)

    // Effective policy preserves all validated locationRoots including zero-station locations (even if options.stations is [])
    const effective = loadAndIntersectPolicy({
      options: { profile: "home", stations: [] },
      locationDirectory: realHq,
      kitchenHome: sb.kitchenHome,
    })
    assert.equal(effective.ok, true)
    assert.deepEqual(
      [...effective.locationRoots].sort(),
      [realHq, zeroStationDir, realChildZeroLoc].sort(),
    )

    // Direct prepareRegistration rejects exact, nested, and enclosing overlaps with zero-station policy locations
    for (const [label, candidatePath] of [
      ["exact", zeroStationDir],
      ["nested", nestedRepo],
      ["enclosing", parentRepo],
    ]) {
      assert.throws(
        () =>
          prepareRegistration({
            kitchenHome: sb.kitchenHome,
            policy: effective,
            path: candidatePath,
            product: `Overlap ${label}`,
          }),
        (err) => err.code === "repo_overlaps_policy_location",
        `${label} overlap with zero-station policy location must be rejected`,
      )
    }

    // Set form of policy.locationRoots (without policy.locations) is also honored
    const setOnlyPolicy = { ...effective, locationRoots: new Set(effective.locationRoots) }
    delete setOnlyPolicy.locations
    assert.throws(
      () =>
        prepareRegistration({
          kitchenHome: sb.kitchenHome,
          policy: setOnlyPolicy,
          path: zeroStationDir,
          product: "Set Location Check",
        }),
      (err) => err.code === "repo_overlaps_policy_location",
    )

    // Persisted registration overlapping a zero-station policy location is rejected on load
    const regPath = getRegistrationsPath(sb.kitchenHome)
    fs.mkdirSync(path.dirname(regPath), { recursive: true, mode: 0o700 })
    fs.writeFileSync(
      regPath,
      JSON.stringify({
        version: 1,
        profile: "home",
        headRoot: realHq,
        entries: [
          {
            product: "Rogue",
            area: "main",
            station: "rogue",
            root: zeroStationDir,
            forgeRepo: "example/rogue",
          },
        ],
      }),
      { mode: 0o600 },
    )
    assert.throws(
      () => loadRegistrations({ kitchenHome: sb.kitchenHome, policy: effective }),
      (err) => err.code === "corrupt_registry",
    )
    fs.unlinkSync(regPath)

    // End-to-end via pass_register_project tool
    const dbPath = path.join(sb.kitchenHome, "escoffier", "home", "pass.sqlite")
    pass = await openPass({ file: dbPath, profile: "home" })
    const ctx = createFakeCtx({
      directory: realHq,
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

    const toolRes = await ctx.__test.invokeTool(
      "pass_register_project",
      { path: zeroStationDir, product: "Zero Loc Tool" },
      { agent: "head-chef", sessionID: "ses-hq-1", messageID: "msg-1", id: "call-1" },
    )
    assert.equal(toolRes.ok, false)
    assert.equal(toolRes.reason, "repo_overlaps_policy_location")
    assert.equal(ctx.__test.permissionAsserts.length, 0)
  } finally {
    if (cleanup) await cleanup()
    if (pass) await pass.close()
    sb.cleanup()
  }
})
