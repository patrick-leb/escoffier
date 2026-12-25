import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import { start } from "../../src/host/index.js"
import { openPass } from "../../src/pass/index.js"
import * as product from "../../src/product/index.js"
import { isPendingDecisionExpired, projectRail } from "../../src/rail/projection.js"
import * as service from "../../src/service/index.js"
import { createDemoManifest, createFakeCtx, makeTempSandbox, writePrivatePolicy, writeStationManifest } from "./helpers.mjs"

test("isPendingDecisionExpired handles dispatch proposals and human_decision records consistently", () => {
  const now = 10_000
  assert.equal(isPendingDecisionExpired(null, now), false)
  assert.equal(isPendingDecisionExpired("bad", now), false)

  // dispatch_order / approval proposals require a reliable future expiresAt.
  assert.equal(isPendingDecisionExpired({ status: "pending", proposal: { action: "dispatch_order", expiresAt: now - 1 } }, now), true)
  assert.equal(isPendingDecisionExpired({ status: "pending", proposal: { action: "dispatch_order", expiresAt: now } }, now), true)
  assert.equal(isPendingDecisionExpired({ status: "pending", proposal: { action: "dispatch_order" } }, now), true)
  assert.equal(isPendingDecisionExpired({ status: "pending", proposal: { action: "dispatch_order", expiresAt: now + 1 } }, now), false)

  // human_decision records carry a proposal without expiresAt; only top-level expiresAt expires them.
  assert.equal(isPendingDecisionExpired({ kind: "human_decision", status: "pending", proposal: { action: "human_decision" } }, now), false)
  assert.equal(isPendingDecisionExpired({ kind: "human_decision", status: "pending", proposal: { action: "human_decision" }, expiresAt: now - 1 }, now), true)
  assert.equal(isPendingDecisionExpired({ kind: "human_decision", status: "pending", proposal: { action: "human_decision" }, expiresAt: now }, now), true)
  assert.equal(isPendingDecisionExpired({ kind: "human_decision", status: "pending", proposal: { action: "human_decision" }, expiresAt: now + 500 }, now), false)
})

test("pass_status excludes expired dispatch_order proposals and keeps non-expired proposals and pending human_decision records matching Rail", async () => {
  const sb = makeTempSandbox("escoffier-status-decisions-")
  let pass = null
  let cleanup = null
  try {
    const repo = path.join(sb.base, "demo")
    fs.mkdirSync(repo, { recursive: true })
    writeStationManifest(repo, ".opencode/stations/demo.json", createDemoManifest("demo", repo))
    writePrivatePolicy(sb.kitchenHome, "home", {
      version: 1,
      profile: "home",
      headRoot: repo,
      mode: "observe",
      memory: false,
      locations: [{
        root: repo,
        stations: [{ id: "demo", manifest: ".opencode/stations/demo.json", forgeRepo: "example/demo", jiraSite: null, legacy: {} }],
      }],
      jobs: [],
      catalog: [],
      jiraReadTools: [],
      slack: { enabled: false, team: null, channels: [] },
    })

    const nowMs = 1_700_000_010_000
    pass = await openPass({ file: path.join(sb.kitchenHome, "escoffier", "home", "pass.sqlite"), profile: "home" })

    const makeOrder = (id) => ({
      id,
      nodes: [{ id: "n1", station: "demo", source: `direct:${id}:n1`, after: [], brief: "Check" }],
    })

    await pass.apply({ type: "submit", id: "sub:ord-live", now: nowMs - 5_000, order: makeOrder("ord-live") })

    await pass.apply({
      type: "put",
      id: "dec:expired",
      now: nowMs - 5_000,
      space: "decision",
      key: "prop-expired",
      version: 0,
      data: {
        status: "pending",
        proposal: {
          proposalId: "prop-expired",
          action: "dispatch_order",
          actor: "head-chef",
          createdAt: nowMs - 5_000,
          expiresAt: nowMs - 1,
          payload: { order: makeOrder("ord-expired") },
        },
      },
    })
    await pass.apply({
      type: "put",
      id: "dec:missing-exp",
      now: nowMs - 5_000,
      space: "decision",
      key: "prop-missing-exp",
      version: 0,
      data: {
        status: "pending",
        proposal: {
          proposalId: "prop-missing-exp",
          action: "dispatch_order",
          actor: "head-chef",
          createdAt: nowMs - 5_000,
          payload: { order: makeOrder("ord-missing-exp") },
        },
      },
    })
    await pass.apply({
      type: "put",
      id: "dec:active",
      now: nowMs - 5_000,
      space: "decision",
      key: "prop-active",
      version: 0,
      data: {
        status: "pending",
        proposal: {
          proposalId: "prop-active",
          action: "dispatch_order",
          actor: "head-chef",
          createdAt: nowMs - 4_000,
          expiresAt: nowMs + 60_000,
          payload: { order: makeOrder("ord-active") },
        },
      },
    })
    await pass.apply({
      type: "put",
      id: "dec:human",
      now: nowMs - 3_000,
      space: "decision",
      key: "esc-human",
      version: 0,
      data: {
        kind: "human_decision",
        status: "pending",
        profile: "home",
        stationId: "demo",
        orderId: "ord-live",
        question: "Proceed with option A or B?",
        createdAt: nowMs - 3_000,
        proposal: {
          proposalId: "esc-human",
          action: "human_decision",
          actor: "chef-de-partie",
          createdAt: nowMs - 3_000,
          payload: { orderId: "ord-live", stationId: "demo" },
        },
      },
    })
    await pass.apply({
      type: "put",
      id: "dec:human-exp",
      now: nowMs - 3_000,
      space: "decision",
      key: "esc-human-expired",
      version: 0,
      data: {
        kind: "human_decision",
        status: "pending",
        profile: "home",
        stationId: "demo",
        question: "Old escalation",
        createdAt: nowMs - 3_000,
        expiresAt: nowMs,
      },
    })

    const ctx = createFakeCtx({ directory: repo, options: { profile: "home", stations: [".opencode/stations/demo.json"] } })
    cleanup = await start(ctx, { pass, service, product, now: () => nowMs, kitchenHome: sb.kitchenHome, disableTimer: true, disableEventLoop: true })

    const status = await ctx.__test.invokeTool("pass_status", {}, { agent: "head-chef", sessionID: "head-1" })
    assert.deepEqual(
      status.pendingDecisions.map((d) => d.id).sort(),
      ["esc-human", "prop-active"],
    )

    const rail = await projectRail({
      pass,
      now: nowMs,
      profile: "home",
      stations: [{ id: "demo", capacity: 1 }],
    })
    assert.deepEqual(rail.decisions.map((d) => d.id), ["esc-human"])
    assert.equal(rail.cards.some((c) => c.id === "ord-active" && c.needsApproval), true)
    assert.equal(rail.cards.some((c) => c.id === "ord-expired"), false)
    assert.equal(rail.cards.some((c) => c.id === "ord-missing-exp"), false)
    // A human_decision escalation must not masquerade as an approval proposal on its order.
    assert.equal(rail.cards.find((c) => c.id === "ord-live").needsApproval, false)
  } finally {
    await cleanup?.()
    await pass?.close()
    sb.cleanup()
  }
})
