import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import { PROGRAM_SPACE, KNOWLEDGE_SPACE } from "../../src/host/constants.js"
import { buildNotificationEvents, recordOrderOrigin } from "../../src/host/notifications.js"
import {
  MAX_FANOUT_ITEMS,
  MAX_GATE_DECISIONS,
  MAX_MANIFEST_BYTES,
  MAX_PROGRAM_STAGES,
  advancePrograms,
  expandProgramBlueprint,
  listProgramBlueprints,
  readConfinedStageManifest,
  summarizeProgramPlan,
  validateProgramSpec,
} from "../../src/host/programs.js"
import { openPass } from "../../src/pass/index.js"
import { makeTempSandbox } from "./helpers.mjs"

function makePolicy({ profile = "home", stations = [] } = {}) {
  const stationsById = new Map()
  for (const s of stations) {
    stationsById.set(s.id, { id: s.id, root: s.root })
  }
  return {
    version: 1,
    profile,
    mode: "auto",
    stationsById,
  }
}

async function createTestPass(sandbox, profile = "home") {
  const dbPath = path.join(sandbox.kitchenHome, "escoffier", profile, "pass.sqlite")
  fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 })
  return openPass({ file: dbPath, profile })
}

async function putProgram(pass, program, now = 1_000_000) {
  const res = await pass.apply({
    type: "put",
    id: `put-program:${program.id}:${now}`,
    now,
    space: PROGRAM_SPACE,
    key: program.id,
    version: 0,
    data: program,
  })
  assert.equal(res.ok, true, `expected putProgram to succeed: ${JSON.stringify(res)}`)
  return res.value
}

async function finishOrderNodes(pass, orderId, outcome = "done", now = 2_000_000) {
  for (let round = 0; round < 10; round++) {
    const snap = await pass.read()
    const order = snap.orders.find((o) => o.id === orderId)
    assert.ok(order, `expected order ${orderId} to exist`)
    const pendingNodes = order.nodes.filter((n) => n.state !== "done" && n.state !== "failed")
    if (pendingNodes.length === 0) return

    let progressed = false
    for (const node of pendingNodes) {
      const depsDone = (node.after ?? []).every((pid) => order.nodes.find((n) => n.id === pid)?.state === "done")
      if (!depsDone) continue
      if (node.state === "waiting") {
        const res = await pass.apply({
          type: "reserve",
          id: `reserve:${orderId}:${node.id}:${now}:${round}`,
          now,
          orderId,
          nodeId: node.id,
          limit: 10,
          occupied: [],
        })
        assert.equal(res.ok, true, `expected reserve to succeed: ${JSON.stringify(res)}`)
      }
      const leased = await pass.apply({
        type: "lease",
        id: `lease:${orderId}:${node.id}:${now}:${round}`,
        now,
        kind: "station",
        target: node.station,
        worker: "w1",
        ttl: 60_000,
      })
      assert.equal(leased.ok, true, `expected lease to succeed: ${JSON.stringify(leased)}`)
      const settled = await pass.apply({
        type: "settle",
        id: `settle:${orderId}:${node.id}:${now}:${round}`,
        now,
        taskId: leased.value.id,
        fence: leased.value.fence,
        state: outcome,
        due: null,
        result: { outcome },
      })
      assert.equal(settled.ok, true, `expected settle to succeed: ${JSON.stringify(settled)}`)
      progressed = true
    }
    if (!progressed) break
  }
}

async function consumeDecision(pass, key, answer, now = 3_000_000) {
  const snap = await pass.read()
  const rec = snap.records.find((r) => r.space === "decision" && r.key === key)
  assert.ok(rec, `expected decision ${key} to exist`)
  const res = await pass.apply({
    type: "put",
    id: `consume:${key}:${now}`,
    now,
    space: "decision",
    key,
    version: rec.version,
    data: {
      ...rec.data,
      status: "consumed",
      answer,
      consumedAt: now,
      settledAt: now,
    },
  })
  assert.equal(res.ok, true, `expected consumeDecision to succeed: ${JSON.stringify(res)}`)
}

test("listProgramBlueprints returns brownfield-migration and multi-repo-epic metadata", () => {
  const blueprints = listProgramBlueprints()
  assert.equal(Array.isArray(blueprints), true)
  const ids = blueprints.map((b) => b.id)
  assert.ok(ids.includes("brownfield-migration"))
  assert.ok(ids.includes("multi-repo-epic"))
  for (const bp of blueprints) {
    assert.equal(typeof bp.name, "string")
    assert.equal(typeof bp.description, "string")
    assert.ok(bp.stageCount >= 1)
  }
})

test("expandProgramBlueprint expands brownfield-migration (6 stages) and multi-repo-epic (4 stages)", () => {
  const brownfield = expandProgramBlueprint({
    blueprintId: "brownfield-migration",
    programId: "mig-1",
    stationId: "web-app",
    title: "Migrate Web App",
  })
  assert.equal(brownfield.ok, true)
  assert.equal(brownfield.spec.id, "mig-1")
  assert.equal(brownfield.spec.stages.length, 6)
  assert.deepEqual(
    brownfield.spec.stages.map((s) => s.id),
    ["census", "domain-analysis", "coverage-verify", "business-decisions", "decompose", "execute"],
  )
  assert.equal(brownfield.spec.stages[3].kind, "human_gate")

  const epic = expandProgramBlueprint({
    blueprintId: "multi-repo-epic",
    programId: "epic-1",
    stationId: "api",
    stations: ["api", "web"],
    title: "Cross-repo Epic",
  })
  assert.equal(epic.ok, true)
  assert.equal(epic.spec.id, "epic-1")
  assert.equal(epic.spec.stages.length, 4)

  const unknown = expandProgramBlueprint({ blueprintId: "nonexistent", programId: "x", stationId: "api" })
  assert.equal(unknown.ok, false)
})

test("validateProgramSpec enforces IDs, stations, stage bounds, kinds, manifest paths, and Home-only stages", () => {
  const policyHome = makePolicy({
    profile: "home",
    stations: [
      { id: "api", root: "/tmp/api" },
      { id: "web", root: "/tmp/web" },
    ],
  })
  const policyWork = makePolicy({
    profile: "work",
    stations: [
      { id: "api", root: "/tmp/api" },
      { id: "web", root: "/tmp/web" },
    ],
  })

  const validSpec = {
    id: "prog-1",
    title: "Valid Program",
    stages: [
      { id: "s1", kind: "order", station: "api", brief: "Analyze" },
      { id: "s2", kind: "human_gate", station: "api", manifestPath: ".escoffier/decisions.json" },
      { id: "s3", kind: "fanout", station: "api", manifestPath: ".escoffier/fanout.json" },
      { id: "s4", kind: "backlog_handoff", stations: ["api", "web"] },
    ],
  }
  assert.equal(validateProgramSpec({ spec: validSpec, policy: policyHome }).ok, true)

  // Unsafe program ID
  assert.equal(validateProgramSpec({ spec: { ...validSpec, id: "../bad" }, policy: policyHome }).ok, false)

  // Unregistered station
  assert.equal(
    validateProgramSpec({
      spec: { ...validSpec, stages: [{ id: "s1", kind: "order", station: "unknown", brief: "Hi" }] },
      policy: policyHome,
    }).ok,
    false,
  )

  // Bounded stage count (> MAX_PROGRAM_STAGES = 16)
  assert.equal(MAX_PROGRAM_STAGES, 16)
  const tooManyStages = Array.from({ length: MAX_PROGRAM_STAGES + 1 }, (_, i) => ({
    id: `s-${i + 1}`,
    kind: "order",
    station: "api",
    brief: "Step",
  }))
  assert.equal(
    validateProgramSpec({ spec: { id: "p-big", stages: tooManyStages }, policy: policyHome }).ok,
    false,
  )
  assert.equal(validateProgramSpec({ spec: { id: "p-empty", stages: [] }, policy: policyHome }).ok, false)

  // Invalid stage kind
  assert.equal(
    validateProgramSpec({
      spec: { id: "p-kind", stages: [{ id: "s1", kind: "shell", station: "api", brief: "x" }] },
      policy: policyHome,
    }).ok,
    false,
  )

  // Unsafe manifest paths
  for (const badPath of ["../escape.json", "/etc/passwd", "a/../../b.json", ""]) {
    assert.equal(
      validateProgramSpec({
        spec: {
          id: "p-path",
          stages: [{ id: "s1", kind: "fanout", station: "api", manifestPath: badPath }],
        },
        policy: policyHome,
      }).ok,
      false,
      `expected badPath ${JSON.stringify(badPath)} to be rejected`,
    )
  }

  // Home-only for build/admin/backlog stages
  assert.equal(
    validateProgramSpec({
      spec: { id: "p-work-build", stages: [{ id: "s1", kind: "order", station: "api", sourceMode: "build", brief: "x" }] },
      policy: policyWork,
    }).ok,
    false,
  )
  assert.equal(
    validateProgramSpec({
      spec: { id: "p-work-admin", stages: [{ id: "s1", kind: "order", station: "api", sourceMode: "admin", brief: "x" }] },
      policy: policyWork,
    }).ok,
    false,
  )
  assert.equal(
    validateProgramSpec({
      spec: { id: "p-work-backlog", stages: [{ id: "s1", kind: "backlog_handoff", stations: ["api"] }] },
      policy: policyWork,
    }).ok,
    false,
  )
})

test("summarizeProgramPlan produces a concise, control-char-free summary", () => {
  const summary = summarizeProgramPlan({
    id: "mig-1",
    title: "Migrate\u0000\u0007 Legacy\nService",
    stages: [
      { id: "census", kind: "order", station: "api", brief: "Inventory" },
      { id: "gate", kind: "human_gate", station: "api", manifestPath: "decisions.json" },
    ],
  })
  assert.equal(typeof summary, "string")
  assert.ok(summary.length > 0)
  assert.equal(/[\u0000-\u001F\u007F]/.test(summary), false)
  assert.ok(summary.includes("mig-1"))
  assert.ok(summary.includes("census"))
  assert.ok(summary.includes("gate"))
})

test("readConfinedStageManifest enforces confinement, size, JSON validity, and fanout/decisions schemas", () => {
  const sandbox = makeTempSandbox()
  try {
    const stationRoot = path.join(sandbox.base, "station-repo")
    const outsideDir = path.join(sandbox.base, "outside")
    fs.mkdirSync(stationRoot, { recursive: true })
    fs.mkdirSync(outsideDir, { recursive: true })

    // Valid fanout
    const fanoutPath = path.join(stationRoot, ".escoffier", "fanout.json")
    fs.mkdirSync(path.dirname(fanoutPath), { recursive: true })
    fs.writeFileSync(
      fanoutPath,
      JSON.stringify({
        items: [
          { id: "a", station: "api", brief: "Part A" },
          { id: "b", station: "web", brief: "Part B", after: ["a"] },
        ],
      }),
    )
    const fanoutOk = readConfinedStageManifest({
      stationRoot,
      relPath: ".escoffier/fanout.json",
      kind: "fanout",
    })
    assert.equal(fanoutOk.ok, true)
    assert.equal(fanoutOk.manifest.items.length, 2)

    // Valid decisions (0 decisions)
    const emptyDecisionsPath = path.join(stationRoot, ".escoffier", "decisions-empty.json")
    fs.writeFileSync(emptyDecisionsPath, JSON.stringify({ decisions: [] }))
    const decEmptyOk = readConfinedStageManifest({
      stationRoot,
      relPath: ".escoffier/decisions-empty.json",
      kind: "decisions",
    })
    assert.equal(decEmptyOk.ok, true)
    assert.equal(decEmptyOk.manifest.decisions.length, 0)

    // Reject .. and absolute paths
    assert.equal(
      readConfinedStageManifest({ stationRoot, relPath: "../outside/x.json", kind: "fanout" }).ok,
      false,
    )
    assert.equal(
      readConfinedStageManifest({ stationRoot, relPath: fanoutPath, kind: "fanout" }).ok,
      false,
    )

    // Reject symlink escape
    const secretFile = path.join(outsideDir, "secret.json")
    fs.writeFileSync(secretFile, JSON.stringify({ decisions: [] }))
    const symlinkPath = path.join(stationRoot, ".escoffier", "escape.json")
    fs.symlinkSync(secretFile, symlinkPath)
    assert.equal(
      readConfinedStageManifest({ stationRoot, relPath: ".escoffier/escape.json", kind: "decisions" }).ok,
      false,
    )

    // Reject > 512 KiB
    const bigPath = path.join(stationRoot, ".escoffier", "big.json")
    fs.writeFileSync(bigPath, "x".repeat(MAX_MANIFEST_BYTES + 10))
    assert.equal(
      readConfinedStageManifest({ stationRoot, relPath: ".escoffier/big.json", kind: "fanout" }).ok,
      false,
    )

    // Reject malformed JSON
    const badJsonPath = path.join(stationRoot, ".escoffier", "bad.json")
    fs.writeFileSync(badJsonPath, "{not json")
    assert.equal(
      readConfinedStageManifest({ stationRoot, relPath: ".escoffier/bad.json", kind: "fanout" }).ok,
      false,
    )

    // Reject fanout with 0 items or > MAX_FANOUT_ITEMS (32)
    const zeroFanout = path.join(stationRoot, ".escoffier", "zero-fanout.json")
    fs.writeFileSync(zeroFanout, JSON.stringify({ items: [] }))
    assert.equal(
      readConfinedStageManifest({ stationRoot, relPath: ".escoffier/zero-fanout.json", kind: "fanout" }).ok,
      false,
    )
    const overFanout = path.join(stationRoot, ".escoffier", "over-fanout.json")
    fs.writeFileSync(
      overFanout,
      JSON.stringify({
        items: Array.from({ length: MAX_FANOUT_ITEMS + 1 }, (_, i) => ({
          id: `item-${i}`,
          station: "api",
          brief: "Do work",
        })),
      }),
    )
    assert.equal(
      readConfinedStageManifest({ stationRoot, relPath: ".escoffier/over-fanout.json", kind: "fanout" }).ok,
      false,
    )

    // Reject decisions > MAX_GATE_DECISIONS (25)
    const overDecisions = path.join(stationRoot, ".escoffier", "over-decisions.json")
    fs.writeFileSync(
      overDecisions,
      JSON.stringify({
        decisions: Array.from({ length: MAX_GATE_DECISIONS + 1 }, (_, i) => ({
          id: `d-${i}`,
          question: "Approve?",
        })),
      }),
    )
    assert.equal(
      readConfinedStageManifest({ stationRoot, relPath: ".escoffier/over-decisions.json", kind: "decisions" }).ok,
      false,
    )
  } finally {
    sandbox.cleanup()
  }
})

test("restart immediately after stage submission retains the program origin", async t => {
  const sandbox = makeTempSandbox()
  let pass = await createTestPass(sandbox)
  t.after(async () => {
    await pass.close()
    sandbox.cleanup()
  })
  const policy = makePolicy({ stations: [{ id: "api", root: sandbox.base }] })
  const now = () => 1_000_000
  await putProgram(pass, {
    id: "restart", profile: "home", status: "running", currentStageIndex: 0, stageState: {},
    stages: [{ id: "first", kind: "order", station: "api", brief: "Step 1" }],
  })
  await recordOrderOrigin({ pass, now, orderId: "program:restart", profile: "home", sessionID: "original" })
  const interrupted = {
    read: pass.read,
    async apply(command) {
      const result = await pass.apply(command)
      assert.ok(result.ok)
      if ((await pass.read()).orders.length) throw new Error("crash after submit")
      return result
    },
  }
  await assert.rejects(advancePrograms({ pass: interrupted, policy, now }), /crash after submit/)
  await pass.close()
  pass = await createTestPass(sandbox)
  await finishOrderNodes(pass, "prg-restart-first")
  await advancePrograms({ pass, policy, now: () => 3_000_000 })
  const snap = await pass.read()
  assert.equal(snap.orders.length, 1)
  assert.deepEqual(buildNotificationEvents(snap, policy).map(e => [e.outcome, e.origin.sessionID]), [["done", "original"]])
})

test("advancePrograms executes order stage, handles pauseAfter, and handles failed orders", async () => {
  const sandbox = makeTempSandbox()
  try {
    const pass = await createTestPass(sandbox, "home")
    const policy = makePolicy({ profile: "home", stations: [{ id: "api", root: sandbox.base }] })
    let clock = 1_000_000
    const now = () => clock

    await putProgram(
      pass,
      {
        id: "p-order",
        title: "Order Test",
        profile: "home",
        status: "running",
        currentStageIndex: 0,
        stages: [
          { id: "s1", kind: "order", station: "api", brief: "Step 1", pauseAfter: true },
          { id: "s2", kind: "order", station: "api", brief: "Step 2" },
        ],
        stageState: {},
        createdAt: clock,
        updatedAt: clock,
      },
      clock,
    )

    // Tick 1: submits prg-p-order-s1
    clock += 100
    await advancePrograms({ pass, policy, now })
    // Idempotent re-tick while waiting
    clock += 100
    await advancePrograms({ pass, policy, now })

    let snap = await pass.read()
    assert.equal(snap.orders.filter((o) => o.id === "prg-p-order-s1").length, 1)

    // Finish s1 -> should pauseAfter and wait for human approval
    clock += 100
    await finishOrderNodes(pass, "prg-p-order-s1", "done", clock)
    await advancePrograms({ pass, policy, now })
    // Idempotent re-tick while waiting_human
    clock += 100
    await advancePrograms({ pass, policy, now })

    snap = await pass.read()
    let prog = snap.records.find((r) => r.space === PROGRAM_SPACE && r.key === "p-order")?.data
    assert.equal(prog.status, "waiting_human")
    assert.equal(prog.currentStageIndex, 0)
    const pauseDecisions = snap.records.filter(
      (r) => r.space === "decision" && r.key === "prg:p-order:s1:pause",
    )
    assert.equal(pauseDecisions.length, 1)

    // Consume pauseAfter decision -> advances to s2 and submits prg-p-order-s2
    clock += 100
    await consumeDecision(pass, "prg:p-order:s1:pause", "proceed", clock)
    await advancePrograms({ pass, policy, now })

    snap = await pass.read()
    prog = snap.records.find((r) => r.space === PROGRAM_SPACE && r.key === "p-order")?.data
    assert.equal(prog.status, "running")
    assert.equal(prog.currentStageIndex, 1)
    assert.ok(snap.orders.find((o) => o.id === "prg-p-order-s2"))

    // Fail s2 -> program becomes failed
    clock += 100
    await finishOrderNodes(pass, "prg-p-order-s2", "failed", clock)
    await advancePrograms({ pass, policy, now })

    snap = await pass.read()
    prog = snap.records.find((r) => r.space === PROGRAM_SPACE && r.key === "p-order")?.data
    assert.equal(prog.status, "failed")
  } finally {
    sandbox.cleanup()
  }
})

test("advancePrograms executes fanout, human_gate (with knowledge write), and backlog_handoff idempotently", async () => {
  const sandbox = makeTempSandbox()
  try {
    const pass = await createTestPass(sandbox, "home")
    const apiRoot = path.join(sandbox.base, "api")
    const webRoot = path.join(sandbox.base, "web")
    fs.mkdirSync(apiRoot, { recursive: true })
    fs.mkdirSync(webRoot, { recursive: true })
    const policy = makePolicy({
      profile: "home",
      stations: [
        { id: "api", root: apiRoot },
        { id: "web", root: webRoot },
      ],
    })

    let clock = 5_000_000
    const now = () => clock

    const manifests = {
      "empty-gate.json": { ok: true, manifest: { decisions: [] } },
      "gate.json": {
        ok: true,
        manifest: {
          decisions: [
            { id: "auth-mode", question: "Keep JWT or switch to cookies?", options: ["JWT", "Cookies"] },
            { id: "db-cutover", question: "Zero-downtime dual write?" },
          ],
        },
      },
      "fanout.json": {
        ok: true,
        manifest: {
          items: [
            { id: "api-task", station: "api", brief: "Update API" },
            { id: "web-task", station: "web", brief: "Update Web", after: ["api-task"] },
          ],
        },
      },
    }

    const readManifest = async ({ relPath }) => manifests[relPath] ?? { ok: false, reason: "not_found" }

    await putProgram(
      pass,
      {
        id: "p-full",
        title: "Full Flow",
        profile: "home",
        status: "running",
        currentStageIndex: 0,
        stages: [
          { id: "empty-gate", kind: "human_gate", station: "api", manifestPath: "empty-gate.json" },
          { id: "biz-gate", kind: "human_gate", station: "api", manifestPath: "gate.json" },
          { id: "exec", kind: "fanout", station: "api", manifestPath: "fanout.json" },
          { id: "handoff", kind: "backlog_handoff", stations: ["api", "web"] },
        ],
        stageState: {},
        createdAt: clock,
        updatedAt: clock,
      },
      clock,
    )

    // Tick 1: empty-gate auto-passes -> biz-gate opens 2 decisions and sets waiting_human
    clock += 100
    await advancePrograms({ pass, policy, now, readManifest })
    // Idempotent re-tick while waiting_human
    clock += 100
    await advancePrograms({ pass, policy, now, readManifest })

    let snap = await pass.read()
    let prog = snap.records.find((r) => r.space === PROGRAM_SPACE && r.key === "p-full")?.data
    assert.equal(prog.status, "waiting_human")
    assert.equal(prog.currentStageIndex, 1)

    const d1Key = "prg:p-full:biz-gate:auth-mode"
    const d2Key = "prg:p-full:biz-gate:db-cutover"
    assert.ok(snap.records.find((r) => r.space === "decision" && r.key === d1Key))
    assert.ok(snap.records.find((r) => r.space === "decision" && r.key === d2Key))

    // Answer only first decision -> still waiting_human
    clock += 100
    await consumeDecision(pass, d1Key, "Cookies", clock)
    await advancePrograms({ pass, policy, now, readManifest })
    snap = await pass.read()
    prog = snap.records.find((r) => r.space === PROGRAM_SPACE && r.key === "p-full")?.data
    assert.equal(prog.status, "waiting_human")
    assert.equal(prog.currentStageIndex, 1)

    // Answer second decision -> writes knowledge entries & advances to fanout stage (submits multi-node order)
    clock += 100
    await consumeDecision(pass, d2Key, "Yes, dual write", clock)
    await advancePrograms({ pass, policy, now, readManifest })
    // Idempotent re-tick
    clock += 100
    await advancePrograms({ pass, policy, now, readManifest })

    snap = await pass.read()
    prog = snap.records.find((r) => r.space === PROGRAM_SPACE && r.key === "p-full")?.data
    assert.equal(prog.status, "running")
    assert.equal(prog.currentStageIndex, 2)

    // Verify knowledge entries written with userDecision: true, kind: "decision", topic: "program-decision"
    const knowledgeRec = snap.records.find((r) => r.space === KNOWLEDGE_SPACE && r.key === "api")?.data
    assert.ok(knowledgeRec)
    assert.equal(knowledgeRec.entries.length, 2)
    for (const entry of knowledgeRec.entries) {
      assert.equal(entry.userDecision, true)
      assert.equal(entry.kind, "decision")
      assert.equal(entry.topic, "program-decision")
    }

    // Verify 1 multi-node Pass order submitted for fanout
    const fanoutOrders = snap.orders.filter((o) => o.id === "prg-p-full-exec")
    assert.equal(fanoutOrders.length, 1)
    assert.equal(fanoutOrders[0].nodes.length, 2)
    assert.deepEqual(fanoutOrders[0].nodes.map((n) => n.id), ["api-task", "web-task"])

    // Finish fanout order -> backlog_handoff runs and completes program
    clock += 100
    await finishOrderNodes(pass, "prg-p-full-exec", "done", clock)
    await advancePrograms({ pass, policy, now, readManifest })
    // Idempotent re-tick after completion
    clock += 100
    await advancePrograms({ pass, policy, now, readManifest })

    snap = await pass.read()
    prog = snap.records.find((r) => r.space === PROGRAM_SPACE && r.key === "p-full")?.data
    assert.equal(prog.status, "completed")
    assert.equal(prog.currentStageIndex, 4)
    assert.equal(typeof prog.stageState.handoff.handedOffAt, "number")
    assert.deepEqual(prog.stageState.handoff.targetStations, ["api", "web"])
    assert.equal(snap.records.find((r) => r.space === KNOWLEDGE_SPACE && r.key === "api")?.data?.entries.length, 2)
  } finally {
    sandbox.cleanup()
  }
})
