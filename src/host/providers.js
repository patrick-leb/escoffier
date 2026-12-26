import { runDriftJob } from "../product/drift-job.js"
import { createGitHubBacklogBinding, runBacklogJob } from "./backlog.js"
import { HEAD_AGENT_ID, digestObject, sha256Hex } from "./constants.js"
import { revalidateBoundRoot } from "./sessions.js"
import { runWeeklyRetro } from "./weekly-retro.js"

function requireScope(ok) {
  if (!ok) throw new Error("Provider scope or evidence unavailable")
}

// An operator supplies an existing root ID, not a title, URL or callback.
// Recheck the live session even if it was verified when subscribing.
async function verifyHead(ctx, state, sessionID) {
  const { policy, enabledAgents } = state
  requireScope(policy.isHeadLocation && enabledAgents[HEAD_AGENT_ID] === true &&
    typeof sessionID === "string" && sessionID.length > 0)
  const { ok } = await revalidateBoundRoot({
    ctx,
    binding: { sessionID, root: policy.headRoot, agent: HEAD_AGENT_ID, profile: policy.profile },
    expectedRoot: policy.headRoot,
    expectedAgent: HEAD_AGENT_ID,
  })
  requireScope(ok)
}

async function notifyHead(ctx, state, sessionID, text) {
  await verifyHead(ctx, state, sessionID)
  await ctx.session.prompt({ sessionID, text, delivery: "queue" })
}

export function matchesRepo({ reg, manifest }, ref) {
  return ref && ref.repo.toLowerCase() === reg.forgeRepo && ref.forge === manifest.forge?.type &&
    ref.base === manifest.forge?.baseBranch
}

async function briefing({ pass, service, policy, stations, now, job }, send) {
  const snapshot = await pass.read()
  const ids = new Set(stations.map(({ reg }) => reg.id))
  const jobs = new Set(policy.localJobs.filter(entry => entry.stations.every(id => ids.has(id)))
    .map(entry => entry.job.id))
  const records = snapshot.records.filter(({ space, key, data }) =>
    (["health", "schedule"].includes(space) && jobs.has(key)) ||
    space === "dismissed" || space === "program" || (space === "delivery" && ids.has(data.stationId)))
  const scoped = {
    records,
    stations: [...ids].map(id => ({ id, product: policy.catalog.find(c => c.station === id)?.product })),
    orders: snapshot.orders.map(({ id, nodes }) => ({ id, nodes: nodes.filter(n => ids.has(n.station)) })),
    tasks: snapshot.tasks.filter(t => t.kind === "station" ? ids.has(t.target) : jobs.has(t.target)),
    lastBriefing: records.find(r => r.space === "schedule" && r.key === job.id)?.data.lastSuccess,
  }
  await send(service.briefing(scoped, now()))
  return { status: "queued" }
}

async function github({ pass, service, policy, job, runId, stations, now }, { gh }) {
  requireScope(policy.profile === "home" && typeof gh === "function")
  // Even auto mode can only propose. A poll is never authorization to claim.
  const mode = ["triage", "auto"].includes(policy.mode) ? "triage" : "observe"
  let eligible = 0
  for (const { reg, manifest } of stations) {
    const context = { profile: "home", mode, station: { ...reg, intake: manifest.intake } }
    const previous = new Map((await pass.read()).records.filter(r => r.space === "candidate")
      .map(r => [r.key, r]))
    const items = await service.homeIssues(context, { gh })
    async function record(source, item) {
      const old = previous.get(source)
      if (old && old.data.stationId !== reg.id) return false
      const observedAt = now()
      const result = await pass.apply({
        type: "put", space: "candidate", key: source, version: old?.version ?? 0,
        id: `candidate:${job.id}:${runId}:${source}`, now: observedAt,
        data: {
          source, stationId: reg.id, jobId: job.id, runId, provider: "github", observedAt,
          ...(item ? { revision: item.revision, action: "propose" } : { action: "observe" }),
        },
      })
      requireScope(result.ok || result.code === "stale")
      return result.ok
    }
    await service.handleIntake(items, context, {
      async observe({ sources }) {
        eligible += sources.length
        if (mode === "observe") for (const source of sources) await record(source)
        return true
      },
      propose: item => record(item.source, item),
    })
  }
  return { eligible, mode }
}

// Product converts unavailable evidence into null/degraded results. Preserve
// structured auth/backoff signals for the worker without persisting raw errors.
function trackRead(read) {
  requireScope(typeof read === "function")
  let failure
  return {
    async read(...args) {
      if (failure) throw failure
      try {
        return await read(...args)
      } catch (error) {
        failure = error
        throw error
      }
    },
    check() {
      if (failure) throw failure
    },
  }
}

async function forge({ pass, product, stations }, { forgeRead }) {
  const port = trackRead(forgeRead)
  const actions = {}
  for (const { space, data } of (await pass.read()).records) {
    if (space !== "delivery" || data.outcome !== "pr-open") continue
    const station = stations.find(s => s.reg.id === data.stationId)
    if (!station) continue
    const expected = data.ref
    requireScope(matchesRepo(station, expected))
    const observed = await product.inspect(expected, port.read)
    port.check()
    requireScope(observed)
    // No review attestation from a poll. Never finish a task or merge.
    const { action } = product.reconcile({ station: station.manifest, expected, observed, review: null })
    actions[action] = (actions[action] ?? 0) + 1
  }
  return { actions }
}

async function drift({ pass, product, policy, stations, now, job }, binding) {
  const { targets, policies, readMergedChanges } = binding
  const checked = product.validateImpactPolicies(policies, policy.catalog)
  requireScope(checked.ok && checked.policies.length && Array.isArray(targets) && targets.length &&
    typeof readMergedChanges === "function")
  for (const target of targets) {
    const station = stations.find(s => s.reg.id === target.station)
    requireScope(station && matchesRepo(station, target) && checked.policies.some(p =>
      p.product === target.product && p.upstreamArea === target.area && p.upstreamStation === target.station))
  }
  requireScope(checked.policies.every(p => targets.some(t => t.product === p.product &&
    t.area === p.upstreamArea && t.station === p.upstreamStation)))
  const port = trackRead(readMergedChanges)
  const result = await runDriftJob({
    pass, product, targets, policies: checked.policies, readMergedChanges: port.read, now, jobId: job.id,
    stateKey: `${job.id}:${digestObject({ targets, policies: checked.policies })}`,
  })
  requireScope(result.persisted)
  for (const proposal of result.proposals) {
    const saved = await pass.apply({
      type: "put", space: "candidate", key: proposal.proposalId, version: 0,
      id: `candidate:${job.id}:${proposal.digest}`, now: now(),
      data: { jobId: job.id, stationId: proposal.downstreamStation, action: "propose", proposal },
    })
    requireScope(saved.ok || saved.code === "stale")
  }
  port.check()
  requireScope(result.complete)
  return { status: result.status, proposals: result.proposals.length }
}

async function backlog(args, binding) {
  requireScope(args.policy.profile === "home" && typeof binding?.gh === "function")
  return runBacklogJob({ ...args, binding })
}

export function bindProviders({ ctx, state, providers, backlogGh }) {
  const handlers = Object.create(null)
  const builtins = new Map([
    ["github", github], ["github-backlog", backlog], ["forge", forge], ["drift", drift],
    ["briefing", args => briefing(args, text => notifyHead(ctx, state, providers.headSessionID, text))],
  ])
  const { policy } = state
  for (const { job, stations } of policy.localJobs) {
    if (job.kind !== "deterministic" || !stations.every(id => policy.activeLocalStationIds.has(id))) continue
    // Never let a backlog setting or a prompting handler take over this report.
    if (job.id === "weekly-retro") {
      const binding = Object.hasOwn(providers?.jobs ?? {}, job.id) && providers.jobs[job.id]
      if (policy.profile === "home" && stations.length === 1 && stations[0] === "kitchen" &&
          binding?.handler === job.id && typeof binding.readEvidence === "function") {
        handlers[job.id] = args => runWeeklyRetro(args, binding.readEvidence)
      }
      continue
    }
    if (!Object.hasOwn(providers?.jobs ?? {}, job.id)) {
      if (policy.profile !== "home" || !backlogGh || !Object.hasOwn(state.settings?.backlog ?? {}, job.id)) continue
      handlers[job.id] = async args => {
        // Read again for every run, so a job set back to a dry run stops ordering work at once.
        const setting = state.settings.backlog[job.id]
        requireScope(setting)
        const { dryRun, skipLabels, holdFolder, minAgeMs, order, priorityLabels, milestone, maxConcurrent } = setting
        return backlog(
          args,
          createGitHubBacklogBinding({
            gh: backlogGh,
            dryRun,
            excludedLabels: skipLabels,
            holdFolder,
            ...(minAgeMs !== undefined ? { minAgeMs } : {}),
            ...(order !== undefined ? { order } : {}),
            ...(priorityLabels !== undefined ? { priorityLabels } : {}),
            ...(milestone !== undefined ? { milestone } : {}),
            ...(maxConcurrent !== undefined ? { maxConcurrent } : {}),
          }),
        )
      }
      continue
    }
    const binding = providers.jobs[job.id]
    const run = builtins.get(binding?.handler)
    if (!run || ((run === github || run === backlog) && policy.profile !== "home") ||
        (run === backlog && typeof binding?.gh !== "function")) continue
    handlers[job.id] = async args => {
      try {
        return await run(args, binding)
      } catch (error) {
        // Worker persists messages. Retain retry/auth signals, never provider text.
        const safe = new Error("Provider job failed")
        if (binding.handler !== "briefing") {
          safe.status = error?.status ?? error?.code
          safe.authFailure = error?.authFailure === true
          safe.transient = error?.transient === true
          safe.retryAfterMs = error?.retryAfterMs
        }
        throw safe
      }
    }
  }
  return handlers
}

export async function subscribeSlack({ ctx, state, providers, worker, now }) {
  const { policy } = state
  const io = providers?.slack
  if (!policy.ok || policy.profile !== "work" || !policy.slack.enabled || io?.publicOnly !== true ||
      !["subscribe", "metadata", "read", "fact", "post"].every(k => typeof io[k] === "function")) return

  const controller = new AbortController()
  const { signal } = controller
  const pending = new Set()
  const transport = { publicOnly: true, now }
  for (const method of ["metadata", "read", "fact", "post"]) {
    transport[method] = (...args) => {
      requireScope(!signal.aborted && io.publicOnly === true)
      return io[method](...args)
    }
  }
  async function receive(event) {
    const result = await worker.handleSlackEvent(event, transport)
    if (result.action === "ask" && !signal.aborted) {
      const id = sha256Hex(`${event.team}:${event.channel}:${event.ts}`)
      await notifyHead(ctx, state, providers.headSessionID,
        `Review pending Slack decision slack:${id} (${result.reason}). No automatic retry.`)
    }
    return result
  }
  let unsubscribe
  try {
    await verifyHead(ctx, state, providers.headSessionID)
    const { team, channels } = policy.slack
    unsubscribe = await io.subscribe({ team, channels: [...channels], signal }, event => {
      if (signal.aborted) return
      const task = receive({ ...event }).catch(() => ({ action: "deny", reason: "unavailable" }))
      pending.add(task)
      return task.finally(() => pending.delete(task))
    })
  } catch {
    controller.abort()
  }
  return async () => {
    controller.abort()
    try {
      await unsubscribe?.()
    } catch {
      // The local callback is fenced even if the provider cannot disconnect.
    }
    await Promise.allSettled(pending)
  }
}
