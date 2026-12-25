import assert from "node:assert/strict"
import test from "node:test"
import { issueWarnings } from "../../src/host/issue-warnings.js"

test("local issue evidence is scoped by station and repository, not PR numbers or prose", () => {
  const station = "demo"
  const repo = "Example/Demo"
  const policy = {
    stationsById: new Map([[station, { id: station, forgeRepo: repo }]]),
    manifestsById: new Map([[station, { forge: { type: "github" } }]]),
  }
  const node = { station, id: "n", source: "build:old:n", state: "failed", held: true, brief: "github:example/demo#17" }
  const order = { id: "next", nodes: [{ station, source: "github:example/demo#17" }] }
  const ref = { forge: "github", repo, number: 17, base: "main", head: "abc1234" }
  const snap = {
    orders: [{ id: "old", nodes: [node] }], tasks: [],
    records: [{ space: "delivery", key: "dispatch:old:n", data: { ref, summary: "See #17" } }],
  }
  const check = (readBoard = () => { throw Error("missing") }) => issueWarnings({ snap, order, policy, readBoard })
  assert.deepEqual(check(), [])
  assert.equal(check(() => ({ ok: true, board: { active: { "old-n": { issueUrl: "https://github.com/example/demo/issues/17" } } } }))[0].orderId, "old")
  ref.issue = 17
  assert.equal(check()[0].orderId, "old")
  ref.repo = "example/other"
  assert.deepEqual(check(), [])
  node.source = "github:example/demo#17"
  node.station = "other"
  assert.deepEqual(check(), [])
  node.station = station
  node.source = "github:example/demo#12"
  node.issue = 17
  assert.deepEqual(check().map(w => w.issueUrl), ["https://github.com/example/demo/issues/17"])
  order.nodes[0].source = "github:example/demo#12"
  order.nodes[0].issue = 17
  assert.deepEqual(check().map(w => w.issueUrl), [
    "https://github.com/example/demo/issues/12", "https://github.com/example/demo/issues/17",
  ])
  node.source = "github:example/demo#17"
  assert.deepEqual(check().map(w => w.issueUrl), ["https://github.com/example/demo/issues/17"])
  snap.orders[0].replacedBy = "successor"
  assert.deepEqual(check(), [])
})
