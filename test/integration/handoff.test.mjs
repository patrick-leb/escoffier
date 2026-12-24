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
} from "../host/helpers.mjs"

test("Phase 1 handoff: Head + demo station, duplicate confirm -> 1 root & 1 queued prompt, reload, report, release", async () => {
  const sb = makeTempSandbox("escoffier-handoff-")
  const dbPath = path.join(sb.kitchenHome, "escoffier", "home", "pass.sqlite")
  let pass1 = null
  let pass2 = null
  let headCleanup = null
  let stationCleanup = null
  let unrelatedCleanup = null
  try {
    const headRoot = path.join(sb.base, "head-hq")
    const demoRoot = path.join(sb.base, "demo-app")
    const otherRoot = path.join(sb.base, "other-app")
    fs.mkdirSync(headRoot, { recursive: true })
    fs.mkdirSync(demoRoot, { recursive: true })
    fs.mkdirSync(otherRoot, { recursive: true })

    writeStationManifest(demoRoot, ".opencode/stations/demo.json", createDemoManifest("demo", demoRoot))
    writeStationManifest(otherRoot, ".opencode/stations/other.json", createDemoManifest("other", otherRoot))

    writePrivatePolicy(sb.kitchenHome, "home", {
      version: 1,
      profile: "home",
      headRoot,
      mode: "observe",
      memory: false,
      locations: [
        { root: headRoot, stations: [] },
        {
          root: demoRoot,
          stations: [
            { id: "demo", manifest: ".opencode/stations/demo.json", forgeRepo: "example/demo", jiraSite: null, legacy: {} },
          ],
        },
        {
          root: otherRoot,
          stations: [
            { id: "other", manifest: ".opencode/stations/other.json", forgeRepo: "example/other", jiraSite: null, legacy: {} },
          ],
        },
      ],
      jobs: [],
      catalog: [],
      jiraReadTools: [],
      slack: { enabled: false, team: null, channels: [] },
    })

    let t = 1_700_000_000_000
    const now = () => (t += 100)

    pass1 = await openPass({ file: dbPath, profile: "home" })

    const headCtx = createFakeCtx({
      directory: headRoot,
      options: { profile: "home", stations: [] },
      formBehavior: "auto-approve",
    })
    const demoCtx = createFakeCtx({
      directory: demoRoot,
      options: { profile: "home", stations: [".opencode/stations/demo.json"] },
    })
    const otherCtx = createFakeCtx({
      directory: otherRoot,
      options: { profile: "home", stations: [".opencode/stations/other.json"] },
    })

    headCleanup = await start(headCtx, { pass: pass1, service, product, now, kitchenHome: sb.kitchenHome,
      verifyConsent: async ({ sessionID, proposal }) => sessionID === "head-ses" && proposal.action === "dispatch_order",
      disableTimer: true, disableEventLoop: true })
    stationCleanup = await start(demoCtx, { pass: pass1, service, product, now, kitchenHome: sb.kitchenHome, disableTimer: true, disableEventLoop: true })
    unrelatedCleanup = await start(otherCtx, { pass: pass1, service, product, now, kitchenHome: sb.kitchenHome, disableTimer: true, disableEventLoop: true })

    const order = {
      id: "o1",
      nodes: [
        {
          id: "n1",
          station: "demo",
          source: "direct:o1:n1",
          after: [],
          brief: "Investigate the empty cart in the demo app; report only.",
        },
      ],
    }

    // Confirm the same order TWICE via separate proposals -> idempotent single order & single slot
    const plan1 = await headCtx.__test.invokeTool("pass_plan", { order }, { agent: "head-chef", sessionID: "head-ses" })
    assert.equal(plan1.ok, true)
    const disp1 = await headCtx.__test.invokeTool("pass_dispatch", { proposalId: plan1.proposalId }, { agent: "head-chef", sessionID: "head-ses" })
    assert.equal(disp1.ok, true)
    assert.equal(disp1.admitted.length, 1)

    const plan2 = await headCtx.__test.invokeTool("pass_plan", { order }, { agent: "head-chef", sessionID: "head-ses" })
    assert.equal(plan2.ok, true)
    const disp2 = await headCtx.__test.invokeTool("pass_dispatch", { proposalId: plan2.proposalId }, { agent: "head-chef", sessionID: "head-ses" })
    assert.equal(disp2.ok, true)
    assert.equal(disp2.admitted.length, 0, "repeat confirmation must NOT reserve a second slot")

    // Tick all workers -> ONLY demo station creates 1 root & sends 1 queued prompt
    await headCleanup.controller.worker.tick()
    await unrelatedCleanup.controller.worker.tick()
    await stationCleanup.controller.worker.tick()

    assert.equal(headCtx.__test.prompts.length, 0)
    assert.equal(otherCtx.__test.prompts.length, 0, "unrelated location must NEVER be prompted")
    assert.equal(demoCtx.__test.sessions.size, 1)
    const demoSession = [...demoCtx.__test.sessions.values()][0]
    assert.equal(demoSession.parentID, null, "station session must be an independent root, never a child")
    assert.equal(demoSession.agent, "chef-de-partie")
    assert.equal(demoCtx.__test.prompts.length, 1)
    assert.equal(demoCtx.__test.prompts[0].delivery, "queue")

    // Hold report -> assert Head status is NOT done (queued is not complete!)
    const midStatus = await headCtx.__test.invokeTool("pass_status", { orderId: "o1" }, { agent: "head-chef", sessionID: "head-ses" })
    assert.equal(midStatus.orders[0].nodes[0].state, "reserved")
    assert.equal(midStatus.orders[0].nodes[0].held, true)
    assert.equal(midStatus.tasks[0].state, "sent")

    // Simulate reload: stop all instances & reopen fresh SQLite Pass handle
    await headCleanup()
    await stationCleanup()
    await unrelatedCleanup()
    headCleanup = stationCleanup = unrelatedCleanup = null
    await pass1.close()
    pass1 = null

    pass2 = await openPass({ file: dbPath, profile: "home" })
    headCleanup = await start(headCtx, { pass: pass2, service, product, now, kitchenHome: sb.kitchenHome, disableTimer: true, disableEventLoop: true })
    stationCleanup = await start(demoCtx, { pass: pass2, service, product, now, kitchenHome: sb.kitchenHome, disableTimer: true, disableEventLoop: true })

    // Tick after reload -> NO duplicate prompt!
    await stationCleanup.controller.worker.tick()
    assert.equal(demoCtx.__test.prompts.length, 1)

    // Inject matching bound station report -> transitions to done, retains held until release
    const rep = await demoCtx.__test.invokeTool(
      "pass_report",
      {
        taskId: "dispatch:o1:n1",
        outcome: "done",
        summary: "Empty cart caused by missing session cookie hydration.",
        ref: null,
      },
      { agent: "chef-de-partie", sessionID: demoSession.id },
    )
    assert.equal(rep.ok, true)
    assert.equal(rep.finished, true)
    assert.equal(rep.held, true)

    // Safe direct release
    const rel = await stationCleanup.controller.worker.releaseNode({ orderId: "o1", nodeId: "n1" })
    assert.equal(rel.ok, true)

    // Query Head status after reload + completion + release
    const finalStatus = await headCtx.__test.invokeTool("pass_status", { orderId: "o1" }, { agent: "head-chef", sessionID: "head-ses" })
    assert.equal(finalStatus.orders[0].nodes[0].state, "done")
    assert.equal(finalStatus.orders[0].nodes[0].held, false)
    assert.equal(finalStatus.tasks[0].state, "done")

    // Briefing works via real C `service.briefing`
    const brief = await headCtx.__test.invokeTool("pass_briefing", {}, { agent: "head-chef", sessionID: "head-ses" })
    assert.equal(brief.ok, true)
    assert.equal(typeof brief.briefing, "string")
  } finally {
    if (headCleanup) await headCleanup()
    if (stationCleanup) await stationCleanup()
    if (unrelatedCleanup) await unrelatedCleanup()
    if (pass1) await pass1.close()
    if (pass2) await pass2.close()
    sb.cleanup()
  }
})

test("Phase 2 B+D brigade: Core blocks Market and Website until done; independent stations progress concurrently; unknown area asks Sous", async () => {
  const sb = makeTempSandbox("escoffier-dag-")
  const dbPath = path.join(sb.kitchenHome, "escoffier", "home", "pass.sqlite")
  let pass = null
  const cleanups = []
  try {
    const coreRoot = path.join(sb.base, "core")
    const marketRoot = path.join(sb.base, "market")
    const webRoot = path.join(sb.base, "web")
    for (const d of [coreRoot, marketRoot, webRoot]) fs.mkdirSync(d, { recursive: true })

    writeStationManifest(coreRoot, ".opencode/stations/core.json", createDemoManifest("core", coreRoot))
    writeStationManifest(marketRoot, ".opencode/stations/market.json", createDemoManifest("market", marketRoot))
    writeStationManifest(webRoot, ".opencode/stations/web.json", createDemoManifest("web", webRoot))

    writePrivatePolicy(sb.kitchenHome, "home", {
      version: 1,
      profile: "home",
      headRoot: coreRoot,
      mode: "observe",
      memory: false,
      locations: [
        {
          root: coreRoot,
          stations: [
            { id: "core", manifest: ".opencode/stations/core.json", forgeRepo: "example/core", jiraSite: null, legacy: {} },
          ],
        },
        {
          root: marketRoot,
          stations: [
            { id: "market", manifest: ".opencode/stations/market.json", forgeRepo: "example/market", jiraSite: null, legacy: {} },
          ],
        },
        {
          root: webRoot,
          stations: [
            { id: "web", manifest: ".opencode/stations/web.json", forgeRepo: "example/web", jiraSite: null, legacy: {} },
          ],
        },
      ],
      jobs: [],
      catalog: [
        { product: "Orchard", area: "Core", station: "core", requires: [] },
        { product: "Orchard", area: "Market", station: "market", requires: ["Core"] },
        { product: "Orchard", area: "Website", station: "web", requires: ["Core"] },
      ],
      jiraReadTools: [],
      slack: { enabled: false, team: null, channels: [] },
    })

    pass = await openPass({ file: dbPath, profile: "home" })
    let t = 1_700_000_000_000
    const now = () => (t += 100)

    const coreCtx = createFakeCtx({
      directory: coreRoot,
      options: { profile: "home", stations: [".opencode/stations/core.json"] },
      formBehavior: "auto-approve",
    })
    const marketCtx = createFakeCtx({
      directory: marketRoot,
      options: { profile: "home", stations: [".opencode/stations/market.json"] },
    })
    const webCtx = createFakeCtx({
      directory: webRoot,
      options: { profile: "home", stations: [".opencode/stations/web.json"] },
    })

    const cCore = await start(coreCtx, { pass, service, product, now, kitchenHome: sb.kitchenHome,
      verifyConsent: async ({ proposal }) => proposal.payload.order.id === "roll1",
      disableTimer: true, disableEventLoop: true })
    const cMarket = await start(marketCtx, { pass, service, product, now, kitchenHome: sb.kitchenHome, disableTimer: true, disableEventLoop: true })
    const cWeb = await start(webCtx, { pass, service, product, now, kitchenHome: sb.kitchenHome, disableTimer: true, disableEventLoop: true })
    cleanups.push(cCore, cMarket, cWeb)

    // Unknown area -> blocked with Sous Chef advice, NO automatic scope expansion
    const unknownPlan = await coreCtx.__test.invokeTool(
      "pass_plan",
      { product: "Orchard", areas: ["Mobile"], orderId: "unk1", brief: "Check mobile" },
      { agent: "head-chef", sessionID: "head-1" },
    )
    assert.equal(unknownPlan.ok, false)
    assert.equal(unknownPlan.code, "blocked")
    assert.match(unknownPlan.nextAction, /sous-chef/i)

    // Valid product DAG for Core + Market + Website
    const plan = await coreCtx.__test.invokeTool(
      "pass_plan",
      { product: "Orchard", areas: ["Core", "Market", "Website"], orderId: "roll1", brief: "Rollout field", mode: "report" },
      { agent: "head-chef", sessionID: "head-1" },
    )
    assert.equal(plan.ok, true)

    const disp = await coreCtx.__test.invokeTool(
      "pass_dispatch",
      { proposalId: plan.proposalId },
      { agent: "head-chef", sessionID: "head-1" },
    )
    assert.equal(disp.ok, true)
    assert.equal(disp.admitted.length, 1, "ONLY Core should be admitted initially")

    await cCore.controller.worker.tick()
    await cMarket.controller.worker.tick()
    await cWeb.controller.worker.tick()

    assert.equal(coreCtx.__test.prompts.length, 1)
    assert.equal(marketCtx.__test.prompts.length, 0, "Market blocked by Core")
    assert.equal(webCtx.__test.prompts.length, 0, "Website blocked by Core")

    // Complete Core -> unlocks BOTH Market and Website concurrently!
    const coreSessionId = coreCtx.__test.prompts[0].sessionID
    const coreTaskId = disp.admitted[0].taskId
    const coreDone = await coreCtx.__test.invokeTool(
      "pass_report",
      { taskId: coreTaskId, outcome: "done", summary: "Core complete", ref: null },
      { agent: "chef-de-partie", sessionID: coreSessionId },
    )
    assert.equal(coreDone.ok, true)

    await cCore.controller.worker.tick()
    await cMarket.controller.worker.tick()
    await cWeb.controller.worker.tick()

    assert.equal(marketCtx.__test.prompts.length, 1, "Market unblocked and dispatched")
    assert.equal(webCtx.__test.prompts.length, 1, "Website unblocked and dispatched concurrently")
  } finally {
    for (const c of cleanups) await c()
    if (pass) await pass.close()
    sb.cleanup()
  }
})

test("Phase 3 C+B integration: real clock + Work Jira aboyeur-jira MCP intake + guarded Slack fail-closed & dedup", async () => {
  const sb = makeTempSandbox("escoffier-work-")
  const dbPath = path.join(sb.kitchenHome, "escoffier", "work", "pass.sqlite")
  let pass = null
  let cleanup = null
  try {
    const repo = path.join(sb.base, "platform")
    fs.mkdirSync(repo, { recursive: true })
    writeStationManifest(
      repo,
      ".opencode/stations/billing.json",
      createDemoManifest("billing", repo, {
        profile: "work",
        intake: {
          provider: "jira-mcp",
          mcpServer: "jira",
          jql: "project = PLAT AND status = 'Ready for Dev'",
          claimTransition: "In Progress",
          reviewTransition: "In Review",
          doneTransition: "Done",
          blockedLabel: "needs-human",
        },
        forge: { type: "gitlab", baseBranch: "main", mergeMethod: "squash", deleteBranchOnMerge: true },
      }),
    )

    writePrivatePolicy(sb.kitchenHome, "work", {
      version: 1,
      profile: "work",
      headRoot: repo,
      mode: "triage",
      memory: false,
      locations: [
        {
          root: repo,
          stations: [
            {
              id: "billing",
              manifest: ".opencode/stations/billing.json",
              forgeRepo: "example/platform",
              jiraSite: "jira.example.com",
              legacy: {},
            },
          ],
        },
      ],
      jobs: [
        {
          root: repo,
          stations: ["billing"],
          job: {
            id: "jira-intake",
            kind: "agent",
            cron: "*/5 * * * *",
            zone: "UTC",
            paused: false,
            catchupMs: 600_000,
          },
        },
      ],
      catalog: [],
      jiraReadTools: ["jira_search_issues"],
      slack: { enabled: true, team: "T12345", channels: ["C11111"] },
    })

    pass = await openPass({ file: dbPath, profile: "work" })
    // Start at exact minute boundary 00:00 UTC
    let t = Date.UTC(2026, 5, 1, 10, 0, 0)
    const now = () => t

    const ctx = createFakeCtx({
      directory: repo,
      options: { profile: "work", stations: [".opencode/stations/billing.json"] },
    })
    cleanup = await start(ctx, {
      pass,
      verifyJiraScope: async ({ profile, tools, jql }) => profile === "work" &&
        tools.join() === "jira_search_issues" && jql === "project = PLAT AND status = 'Ready for Dev'",
      service,
      product,
      now,
      kitchenHome: sb.kitchenHome,
      disableTimer: true,
      disableEventLoop: true,
    })

    // First tick initializes schedule cursor at 10:00
    await cleanup.controller.worker.tick()
    assert.equal(ctx.__test.prompts.length, 0)

    // Advance 5 minutes -> 10:05 is due -> enqueues and prompts aboyeur-jira root
    t = Date.UTC(2026, 5, 1, 10, 5, 0)
    await cleanup.controller.worker.tick()
    assert.equal(ctx.__test.prompts.length, 1)
    const aboyeurPrompt = ctx.__test.prompts[0]
    assert.equal(aboyeurPrompt.delivery, "queue")
    const aboyeurSession = ctx.__test.sessions.get(aboyeurPrompt.sessionID)
    assert.equal(aboyeurSession.agent, "aboyeur-jira")
    assert.equal(aboyeurSession.parentID, null)

    // Advance another 5 minutes while report is still pending -> active-run lock prevents overlap!
    t = Date.UTC(2026, 5, 1, 10, 10, 0)
    await cleanup.controller.worker.tick()
    assert.equal(ctx.__test.prompts.length, 1, "active-run lock must prevent overlapping aboyeur runs")

    const runId = aboyeurPrompt.metadata.escoffierRunId

    // Foreign Jira site rejected
    const badSite = await ctx.__test.invokeTool(
      "pass_intake_report",
      {
        jobId: "jira-intake",
        runId,
        items: [{ source: "jira:evil.example.com:PLAT-9", provider: "jira", revision: "1", eligible: true }],
      },
      { agent: "aboyeur-jira", sessionID: aboyeurSession.id },
    )
    assert.equal(badSite.ok, false)
    assert.equal(badSite.reason, "foreign_jira_site")

    // Valid Jira report recorded via real C `service.intake` (triage -> propose, never claims!)
    const goodIntake = await ctx.__test.invokeTool(
      "pass_intake_report",
      {
        jobId: "jira-intake",
        runId,
        items: [{ source: "jira:jira.example.com:PLAT-42", provider: "jira", revision: "rev-1", eligible: true }],
      },
      { agent: "aboyeur-jira", sessionID: aboyeurSession.id },
    )
    assert.equal(goodIntake.ok, true)
    assert.equal(goodIntake.recorded[0].action, "propose")

    // Guarded Slack via real C `service.handleSlack`:
    let readCount = 0
    let postCount = 0
    const baseIo = {
      publicOnly: true,
      metadata: async (team, id) => ({ team, id, type: "channel", private: false, shared: false }),
      read: async () => {
        readCount++
        return { topic: "release status" }
      },
      fact: async () => ({
        verified: true,
        public: true,
        lowRisk: true,
        approved: true,
        text: "Deployment is green",
        expires: t + 60_000,
      }),
      post: async () => {
        postCount++
        return { ts: "1700000001.000100" }
      },
      now,
    }

    // 1. Fails closed when publicOnly !== true (unsupported port)
    const noPublicOnly = await cleanup.controller.worker.handleSlackEvent(
      { team: "T12345", channel: "C11111", ts: "1700000000.000100", threadTs: null, bot: false },
      { ...baseIo, publicOnly: false },
    )
    assert.equal(noPublicOnly.action, "deny")
    assert.equal(readCount, 0)
    assert.equal(postCount, 0)

    // 2. Unlisted channel / DM -> ZERO reads and posts
    const unlisted = await cleanup.controller.worker.handleSlackEvent(
      { team: "T12345", channel: "D99999", ts: "1700000000.000200", threadTs: null, bot: false },
      baseIo,
    )
    assert.equal(unlisted.action, "deny")
    assert.equal(readCount, 0)
    assert.equal(postCount, 0)

    // 3. Approved public fact -> posts ONCE; replay deduplicates -> still 1 post!
    const validEvent = { team: "T12345", channel: "C11111", ts: "1700000000.000300", threadTs: null, bot: false }
    const firstPost = await cleanup.controller.worker.handleSlackEvent(validEvent, baseIo)
    assert.equal(firstPost.action, "posted")
    assert.equal(postCount, 1)

    const replayPost = await cleanup.controller.worker.handleSlackEvent(validEvent, baseIo)
    assert.equal(replayPost.action, "deny")
    assert.equal(replayPost.reason, "duplicate")
    assert.equal(postCount, 1)
  } finally {
    if (cleanup) await cleanup()
    if (pass) await pass.close()
    sb.cleanup()
  }
})
