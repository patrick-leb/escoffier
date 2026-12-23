# Offline labs

[Handbook](../README.md) · Tested local modules · No accounts or installation

Run these commands **from the repository root**, using a [supported Node version](../README.md#runtime-decision) and a POSIX shell. These examples import implementation files, not stable public SDK exports. Neither command starts OpenCode. The first uses a new temporary SQLite database; the second uses fixed dates and never sets a timer.

## Lab 1: release two branches of an order

Suppose `core` must document a response before two client teams can review it. This is a directed acyclic graph (DAG): `api` comes first, then `app` and `web` can proceed in either order. We'll try `web` too early, simulate the station report, reopen the ledger and retry.

Use a private local temporary directory on [supported storage](recovery.md#pass-will-not-open). Node may print a SQLite warning on stderr.

```sh
node --input-type=module <<'JS'
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openPass } from "./src/pass/index.js"

const dir = await mkdtemp(join(tmpdir(), "escoffier-lab-"))
const options = { file: join(dir, "lab.sqlite"), profile: "home" }
const node = (id, station, after) => ({
  id, station, after, source: `direct:cart:${id}`, brief: `Report only: ${id}`
})
const order = { id: "cart", nodes: [
  node("api", "core", []), node("app", "mobile", ["api"]), node("web", "site", ["api"])
] }
let pass
let now = 0
async function apply(type, id, args) {
  const reply = await pass.apply({ type, id, now: ++now, ...args })
  if (!reply.ok) throw new Error(`${id}: ${reply.code}`)
  return reply.value
}
const slot = nodeId => ({ orderId: "cart", nodeId, occupied: [], limit: 1 })
try {
  pass = await openPass(options)
  await apply("submit", "plan", { order })
  const early = await pass.apply({ type: "reserve", id: "site", now: ++now, ...slot("web") })
  console.log("Before API:", early.code)
  const api = await apply("reserve", "core", slot("api"))
  const lease = await apply("lease", "take", {
    kind: "station", target: "core", worker: "lab", ttl: 1000
  })
  await apply("settle", "receipt", {
    taskId: api.id, fence: lease.fence, state: "sent", due: null, result: null
  })
  await apply("finish", "report", { taskId: api.id, state: "done", result: null })
  await pass.close()
  pass = await openPass(options)
  await apply("reserve", "site", slot("web"))
  await apply("reserve", "mobile", slot("app"))
  await apply("reserve", "site", slot("web"))
  const snapshot = await pass.read()
  for (const task of snapshot.tasks) console.log(task.id, task.state)
  console.log("Core slot held:", snapshot.orders[0].nodes[0].held)
  await apply("release", "clear", { orderId: "cart", nodeId: "api" })
} finally {
  await pass?.close()
  await rm(dir, { recursive: true })
}
JS
```

Expected output:

```text
Before API: blocked
dispatch:cart:api done
dispatch:cart:web pending
dispatch:cart:app pending
Core slot held: true
```

**Read the result.** The first `site` request failed, so it could be retried after `api` finished. Replaying the successful `site` operation with the same inputs returned its saved receipt, not a second dispatch. The client tasks are pending, not running. `done` unblocked the clients but did not free the Core slot.

**Try a change.** Replace `node("web", "site", ["api"])` with `node("web", "core", ["api"])`. Now the second `site` request fails with `full`: the single Core slot is still held. To let it proceed, move the `release` call immediately after `finish`. That is safe only in this simulation, where no worktree exists.

The ledger does not verify an operator's consent, inspect the board or contact a station. `occupied: []`, the capacity limit, receipt and report are synthetic inputs for this lab, not shortcuts for handling real work.

## Lab 2: wake after a weekend

The cursor below is Thursday evening in Toronto. By Monday at 08:35 local time, two weekday briefings have been missed. Only Monday's is within the one-hour window. Compare that decision with the same clock while paused.

```sh
node --input-type=module <<'JS'
import { due, retryDue, validateJob } from "./src/service/index.js"

const job = {
  id: "morning", kind: "deterministic", cron: "0 8 * * 1-5",
  zone: "America/Toronto", paused: false, catchupMs: 3600000
}
if (!validateJob(job)) throw new Error("Invalid briefing schedule")
const cursor = Date.parse("2026-01-01T23:00:00Z")
const now = Date.parse("2026-01-05T13:35:20Z")
const plan = due(job, cursor, now)
console.log("Selected:", plan.run?.id, "skipped:", plan.skipped)
console.log("Next:", new Date(plan.nextDue).toISOString())
console.log("Same minute:", due(job, plan.nextCursor, now).run)
const paused = due({ ...job, paused: true }, cursor, now)
console.log("Paused:", paused.run, "skipped:", paused.skipped)
const retry = retryDue({ attempt: 1, now, paused: false, reason: "transient-read" })
console.log("Read retry:", new Date(retry).toISOString())
JS
```

Expected output:

```text
Selected: morning:1767618000000 skipped: 1
Next: 2026-01-06T13:00:00.000Z
Same minute: null
Paused: null skipped: 2
Read retry: 2026-01-05T13:35:50.000Z
```

The run ID uses the **scheduled** UTC millisecond, not the wake time. `nextCursor` remembers the last minute considered; `nextDue` forecasts the next match. Neither field proves that a briefing was delivered. Change `catchupMs` to `0` to skip both missed slots. Changing the job to `paused: true` returns no next due time; do not format a null timestamp as a date.

**Next:** [Customize the clock](recipes.md#plan-a-morning-briefing) · [Read a task after a crash](recovery.md#read-a-dispatch-record)
