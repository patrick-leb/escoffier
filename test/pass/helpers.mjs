import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openPass } from "../../src/pass/index.js"

export function options(t) {
  const dir = mkdtempSync(join(tmpdir(), "pass-"))
  t.after(() => rmSync(dir, {recursive: true, force: true}))
  return {file: join(dir, "pass.sqlite"), profile: "home"}
}

export async function fixture(t, config = options(t)) {
  const pass = await openPass(config)
  t.after(() => pass.close())
  let serial = 0
  const send = (type, fields = {}) => pass.apply({type, id: `op:${++serial}`, now: 10, ...fields})
  async function run(type, fields) {
    const response = await send(type, fields)
    assert.equal(response.ok, true, `${type}: ${response.code}`)
    return response.value
  }
  async function reject(code, type, fields) {
    const before = await pass.read()
    assert.deepEqual(await send(type, fields), {ok: false, code})
    assert.deepEqual(await pass.read(), before)
  }
  return {pass, config, run, reject}
}

export const node = (id, after = [], station = "demo", source = `direct:${id}`) =>
  ({id, after, station, source, brief: "report only"})
export const order = (id, ...nodes) => ({order: {id, nodes}})
export const slot = (nodeId, orderId = "o", limit = 1, occupied = []) =>
  ({orderId, nodeId, limit, occupied})
export const worker = {kind: "station", target: "demo", worker: "w", ttl: 5}
export const settle = (taskId, state, fence = 1, due = null) => ({taskId, state, fence, result: null, due})
