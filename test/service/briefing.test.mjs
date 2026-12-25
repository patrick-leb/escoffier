import test from "node:test"
import assert from "node:assert/strict"
import { briefing } from "../../src/service/index.js"

const NOW = 1_700_000_000_000

test("briefing includes concise Programs line when running or waiting_human programs exist", () => {
  const snapshot = {
    stations: [{ id: "web", product: "Demo", free: 1 }],
    orders: [],
    tasks: [],
    records: [
      {
        space: "program",
        key: "prg-alpha",
        data: {
          id: "prg-alpha",
          title: "SECRET_TITLE_SHOULD_NOT_APPEAR",
          status: "running",
          currentStageIndex: 1,
          stages: [{ id: "plan" }, { id: "build" }, { id: "verify" }],
        },
      },
      {
        space: "program",
        key: "prg-beta",
        data: {
          id: "prg-beta",
          title: "Gate",
          status: "waiting_human",
          currentStageIndex: 0,
          stages: [{ id: "approve" }, { id: "ship" }],
        },
      },
      {
        space: "program",
        key: "prg-done",
        data: {
          id: "prg-done",
          status: "completed",
          currentStageIndex: 2,
          stages: [{ id: "s1" }, { id: "s2" }],
        },
      },
      {
        space: "health",
        key: "monitor",
        data: { lastSuccess: NOW - 1000 },
      },
    ],
  }

  const text = briefing(snapshot, NOW)
  const programsLine = text.split("\n").find((line) => line.startsWith("Programs:"))
  assert.ok(programsLine, `expected Programs: line in briefing:\n${text}`)
  assert.match(programsLine, /prg-alpha \(running 2\/3\)/)
  assert.match(programsLine, /prg-beta \(waiting_human 1\/2\)/)
  assert.doesNotMatch(programsLine, /prg-done/)
  assert.doesNotMatch(text, /SECRET_TITLE_SHOULD_NOT_APPEAR/)
})

test("briefing omits Programs line when no running or waiting_human programs exist", () => {
  const snapshot = {
    stations: [{ id: "web", product: "Demo", free: 1 }],
    orders: [],
    tasks: [],
    records: [
      {
        space: "program",
        key: "prg-done",
        data: {
          id: "prg-done",
          status: "completed",
          currentStageIndex: 2,
          stages: [{ id: "s1" }, { id: "s2" }],
        },
      },
      {
        space: "program",
        key: "prg-failed",
        data: {
          id: "prg-failed",
          status: "failed",
          currentStageIndex: 0,
          stages: [{ id: "s1" }],
        },
      },
      {
        space: "health",
        key: "monitor",
        data: { lastSuccess: NOW - 1000 },
      },
    ],
  }

  const text = briefing(snapshot, NOW)
  assert.equal(
    text.split("\n").some((line) => line.startsWith("Programs:")),
    false,
    `expected no Programs: line when only terminal programs exist:\n${text}`,
  )
})
