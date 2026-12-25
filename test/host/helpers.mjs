import fs from "node:fs"
import os from "node:os"
import path from "node:path"

export async function reviewHead(ctx, parentID, head, at = Date.now()) {
  const { id } = await ctx.session.create({ parentID, agent: "cook-reviewer" })
  const child = ctx.__test.sessions.get(id)
  Object.assign(child, { outcome: "succeeded", time: { created: at, busy: at, idle: at } })
  const final = { id: `msg_${id}`, type: "assistant", agent: child.agent, finish: "stop",
    time: { created: at, completed: at }, content: [{ type: "text", text: `REVIEWED_HEAD: ${head}\nVERDICT: PASS` }] }
  ctx.__test.sessionHistory.get(id).push(final, { type: "idle", time: { created: at }, outcome: "succeeded" })
  return { child, final }
}

export function makeTempSandbox(prefix = "escoffier-test-") {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const kitchenHome = path.join(base, "kitchen-home")
  fs.mkdirSync(kitchenHome, { recursive: true, mode: 0o700 })
  return {
    base,
    kitchenHome,
    cleanup() {
      fs.rmSync(base, { recursive: true, force: true })
    },
  }
}

export function writeStationManifest(repoRoot, relPath, manifest) {
  const fullPath = path.join(repoRoot, relPath)
  fs.mkdirSync(path.dirname(fullPath), { recursive: true })
  fs.writeFileSync(fullPath, JSON.stringify(manifest, null, 2) + "\n", "utf8")
  return fullPath
}

export function writePrivatePolicy(kitchenHome, profile, policy, { dirMode = 0o700, fileMode = 0o600 } = {}) {
  const dir = path.join(kitchenHome, "escoffier", profile)
  fs.mkdirSync(dir, { recursive: true })
  fs.chmodSync(dir, dirMode)
  const file = path.join(dir, "policy.json")
  fs.writeFileSync(file, JSON.stringify(policy, null, 2) + "\n", "utf8")
  fs.chmodSync(file, fileMode)
  return { dir, file }
}

export function createDemoManifest(stationId, repoRoot, overrides = {}) {
  return {
    stationId,
    profile: "home",
    repoRoot,
    projectPath: ".",
    sharedPaths: [],
    maxConcurrentWorktrees: 1,
    intake: {
      provider: "github-issues",
      query: "is:issue is:open label:chef-ready -label:in-progress -label:needs-human",
      claimLabel: "in-progress",
      blockedLabel: "needs-human",
    },
    forge: {
      type: "github",
      baseBranch: "main",
      mergeMethod: "squash",
      deleteBranchOnMerge: true,
    },
    approvalGate: {
      requireInternalReviewer: true,
      requireExternalApproval: false,
      minExternalApprovals: 0,
      requireAllThreadsResolved: false,
      requireCiGreen: true,
    },
    sensitivePaths: ["**/auth/**"],
    circuitBreakers: {
      maxInternalReviewRounds: 3,
      maxCiFixRounds: 5,
      maxExternalReviewCycles: 3,
      repeatFailureThreshold: 2,
    },
    ...overrides,
  }
}

/**
 * Creates a recording fake OpenCode V2 plugin context matching real `@opencode/plugin@2.5.1`
 * and `@opencode/schema@2.5.1` contracts (Session.Info, Form.Detail, Form.Event, Permission.Event).
 */
export function createFakeCtx({
  directory,
  options = {},
  formBehavior = "auto-approve", // "auto-approve" | "short-digest" | "reject" | "cancel" | "wrong-digest" | "tamper-metadata" | "pending" | fn
  permissionBehavior = "once", // "once" | "always" | "auto-allow" | "reject" | "bypass-hook"
  failPrompt = false,
  failSwitchModel = false,
  disableForm = false,
  disablePermission = false,
  enableRpc = false,
  serverID,
} = {}) {
  const agents = new Map([
    [
      "build",
      {
        id: "build",
        name: "Build",
        mode: "primary",
        hidden: false,
        permissions: [{ action: "*", resource: "*", effect: "allow" }],
      },
    ],
    [
      "chef-de-partie",
      {
        id: "chef-de-partie",
        name: "Chef de Partie",
        mode: "primary",
        hidden: false,
        permissions: [{ action: "*", resource: "*", effect: "allow" }],
      },
    ],
  ])

  const tools = new Map()
  const contextHooks = []
  const toolBeforeHooks = []
  const permissionEvaluateHooks = []
  const sessions = new Map()
  const sessionHistory = new Map()
  const running = new Set()
  const interrupts = []
  const modelSwitches = []
  const prompts = []
  const forms = new Map()
  const permissionAsserts = []
  const eventSubscribers = new Set()
  const rpcRegistrations = new Map()
  let sessionSeq = 0
  let formSeq = 0
  let permSeq = 0
  let msgSeq = 0

  function emitEvent(ev) {
    for (const sub of eventSubscribers) {
      sub.push(ev)
    }
  }

  const rpcErrorTag = Symbol("rpc-handler-error")

  function buildRpcDomain() {
    const rpcFn = (definition) => {
      const entry = rpcRegistrations.get(definition.id)
      return Object.fromEntries(
        Object.keys(definition.methods).map((methodName) => [
          methodName,
          async (input, options = {}) => {
            const current = rpcRegistrations.get(definition.id)
            if (!current || typeof current.handlers[methodName] !== "function") {
              throw { type: "rpc.unavailable", message: `RPC unavailable: ${definition.id}.${methodName}` }
            }
            const context = {
              signal: options.signal ?? new AbortController().signal,
              error(type, message, data) {
                return { [rpcErrorTag]: true, type, message, data }
              },
            }
            const out = await current.handlers[methodName](input, context)
            if (out && typeof out === "object" && out[rpcErrorTag]) {
              const err = { type: out.type, message: out.message }
              if (out.data !== undefined) err.data = out.data
              throw err
            }
            return out
          },
        ]),
      )
    }
    rpcFn.register = async (definition, handlers) => {
      const rec = { definition, handlers, disposed: false }
      rpcRegistrations.set(definition.id, rec)
      return {
        events: {
          async emit() {},
        },
        async dispose() {
          rec.disposed = true
          if (rpcRegistrations.get(definition.id) === rec) {
            rpcRegistrations.delete(definition.id)
          }
        },
      }
    }
    return rpcFn
  }

  const ctx = {
    app: serverID ? { version: "2.5.1", serverID } : { version: "2.5.1" },
    location: { directory, project: { id: "proj-test", directory, canonical: directory } },
    options,
    ...(enableRpc ? { rpc: buildRpcDomain() } : {}),
    agent: {
      async list() {
        return [...agents.values()].map((a) => ({
          ...a,
          permissions: a.permissions.map((p) => ({ ...p })),
        }))
      },
      async get({ agentID }) {
        return agents.get(agentID)
      },
      async transform(cb) {
        cb({
          list: () => [...agents.values()],
          get: (id) => agents.get(id),
          default: () => {},
          update: (id, fn) => {
            let entry = agents.get(id)
            if (!entry) {
              // Simulate V2 base global allow-all policy appended before agent rules
              entry = {
                id,
                name: id,
                mode: "primary",
                hidden: false,
                permissions: [{ action: "*", resource: "*", effect: "allow" }],
              }
              agents.set(id, entry)
            }
            fn(entry)
          },
          remove: (id) => agents.delete(id),
        })
        return {
          async dispose() {},
        }
      },
      async reload() {},
    },
    permission: disablePermission
      ? undefined
      : {
          async list() {
            return []
          },
          async get() {
            return null
          },
          async reply() {
            throw new Error("Plugin must NEVER call ctx.permission.reply on the user's behalf!")
          },
          async hook(name, cb) {
            if (name === "evaluate") permissionEvaluateHooks.push(cb)
            return {
              async dispose() {
                const idx = permissionEvaluateHooks.indexOf(cb)
                if (idx >= 0) permissionEvaluateHooks.splice(idx, 1)
              },
            }
          },
          async assert(input) {
            permissionAsserts.push(input)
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
            if (permissionBehavior !== "bypass-hook") {
              for (const h of permissionEvaluateHooks) {
                await h(evalEvent)
              }
            }
            if (evalEvent.effect === "deny") {
              throw new Error("Permission denied by evaluate hook")
            }
            if (permissionBehavior === "auto-allow" || evalEvent.effect === "allow") {
              return
            }
            const reqId = `perm_${++permSeq}`
            emitEvent({
              type: "permission.asked",
              data: {
                id: reqId,
                sessionID: input.sessionID,
                action: input.action,
                resources: [...(input.resources ?? [])],
                save: input.save ?? [],
                metadata: input.metadata,
                source: input.source,
                message: evalEvent.message,
              },
            })
            if (permissionBehavior === "reject") {
              emitEvent({
                type: "permission.replied",
                data: { sessionID: input.sessionID, requestID: reqId, reply: "reject" },
              })
              throw new Error("User rejected permission")
            }
            const reply = permissionBehavior === "always" ? "always" : "once"
            emitEvent({
              type: "permission.replied",
              data: { sessionID: input.sessionID, requestID: reqId, reply },
            })
          },
        },
    tool: {
      async list() {
        return [...tools.values()]
      },
      async transform(cb) {
        const added = []
        cb({
          list: () => [...tools.values()],
          get: (id) => tools.get(id),
          namespace: () => {},
          add: (tool) => {
            const id = tool.options?.namespace ? `${tool.options.namespace}_${tool.name}` : tool.name
            tools.set(id, { ...tool, id })
            added.push(id)
          },
          update: (id, fn) => {
            const existing = tools.get(id)
            if (existing) fn(existing)
          },
          remove: (id) => tools.delete(id),
        })
        return {
          async dispose() {
            for (const id of added) tools.delete(id)
          },
        }
      },
      async hook(name, cb) {
        if (name === "execute.before") toolBeforeHooks.push(cb)
        return {
          async dispose() {
            const idx = toolBeforeHooks.indexOf(cb)
            if (idx >= 0) toolBeforeHooks.splice(idx, 1)
          },
        }
      },
      async reload() {},
    },
    session: {
      async create({ title, parentID = null, location, agent, metadata } = {}) {
        const id = `ses_${++sessionSeq}`
        const info = {
          id,
          title: title ?? "",
          parentID: parentID ?? null,
          location: { directory: location?.directory ?? directory },
          agent: agent ?? "build",
          ...(metadata !== undefined ? { metadata: { ...metadata } } : {}),
        }
        sessions.set(id, info)
        sessionHistory.set(id, [])
        return { ...info, location: { ...info.location } }
      },
      async get({ sessionID }) {
        const s = sessions.get(sessionID)
        if (!s) throw Object.assign(new Error(`Session not found: ${sessionID}`), { _tag: "SessionNotFoundError" })
        return {
          ...s,
          location: s.location ? { ...s.location } : undefined,
          metadata: s.metadata ? { ...s.metadata } : undefined,
        }
      },
      async switchAgent({ sessionID, agent }) {
        const s = sessions.get(sessionID)
        if (!s) throw new Error(`Session not found: ${sessionID}`)
        s.agent = agent
      },
      async switchModel({ sessionID, model }) {
        const s = sessions.get(sessionID)
        if (!s) throw new Error(`Session not found: ${sessionID}`)
        if (failSwitchModel || ctx.__test.failSwitchModel) {
          throw new Error("Simulated switchModel failure")
        }
        modelSwitches.push({ sessionID, model })
        s.model = model
      },
      async prompt({ sessionID, text, delivery, metadata }) {
        const s = sessions.get(sessionID)
        if (!s) throw new Error(`Session not found: ${sessionID}`)
        const entry = { id: `msg_${++msgSeq}`, sessionID, text, delivery, metadata }
        prompts.push(entry)
        if (failPrompt === "after-admit") {
          sessionHistory.get(sessionID).push(entry)
          throw new Error("Simulated timeout after admission")
        }
        if (failPrompt === true || failPrompt === "before-admit") {
          throw new Error("Simulated prompt failure before admission")
        }
        sessionHistory.get(sessionID).push(entry)
        return { id: entry.id, delivery }
      },
      async list({ parentID }) {
        return { data: [...sessions.values()].filter((s) => s.parentID === parentID), cursor: { previous: null, next: null } }
      },
      async remove({ sessionID }) {
        sessions.delete(sessionID)
      },
      // As in OpenCode 2.6.7: answers at once when idle, otherwise only when the session stops.
      async wait({ sessionID }) {
        while (running.has(sessionID)) await new Promise((r) => setTimeout(r, 20).unref())
      },
      async interrupt({ sessionID }) {
        interrupts.push(sessionID)
        return { interrupted: running.delete(sessionID) }
      },
      async context({ sessionID }) {
        return [...(sessionHistory.get(sessionID) ?? [])]
      },
      async hook(name, cb) {
        if (name === "context") contextHooks.push(cb)
        return {
          async dispose() {
            const idx = contextHooks.indexOf(cb)
            if (idx >= 0) contextHooks.splice(idx, 1)
          },
        }
      },
      form: disableForm
        ? undefined
        : {
            async create({ sessionID, title, fields, metadata }) {
              const id = `form_${++formSeq}`
              // Exact @opencode/schema Form.Detail shape (NO fictitious responder field!)
              const record = {
                id,
                sessionID,
                title,
                fields,
                metadata: { ...(metadata ?? {}) },
                state: { status: "pending" },
              }
              forms.set(id, record)

              if (typeof formBehavior === "function") {
                await formBehavior(record, { emitEvent })
              } else if (formBehavior === "auto-approve") {
                const answer = { approve: true, digest: metadata?.digest ?? "" }
                record.state = { status: "answered", answer }
                emitEvent({ type: "form.replied", data: { id, sessionID, answer } })
              } else if (formBehavior === "short-digest") {
                const answer = { approve: true, digest: String(metadata?.digest ?? "").slice(0, 12) }
                record.state = { status: "answered", answer }
                emitEvent({ type: "form.replied", data: { id, sessionID, answer } })
              } else if (formBehavior === "reject") {
                const answer = { approve: false, digest: metadata?.digest ?? "" }
                record.state = { status: "answered", answer }
                emitEvent({ type: "form.replied", data: { id, sessionID, answer } })
              } else if (formBehavior === "cancel") {
                record.state = { status: "cancelled", message: "User cancelled" }
                emitEvent({ type: "form.cancelled", data: { id, sessionID } })
              } else if (formBehavior === "wrong-digest") {
                const answer = { approve: true, digest: "000000000000" }
                record.state = { status: "answered", answer }
                emitEvent({ type: "form.replied", data: { id, sessionID, answer } })
              } else if (formBehavior === "tamper-metadata") {
                record.metadata.digest = "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"
                const answer = { approve: true, digest: metadata?.digest ?? "" }
                record.state = { status: "answered", answer }
                emitEvent({ type: "form.replied", data: { id, sessionID, answer } })
              }

              return { id, sessionID, title, fields, metadata }
            },
            async get({ sessionID, formID }) {
              const f = forms.get(formID)
              if (!f || f.sessionID !== sessionID) throw new Error("Form not found")
              return { ...f, state: { ...f.state }, metadata: { ...f.metadata } }
            },
            async list({ sessionID }) {
              return [...forms.values()].filter((f) => f.sessionID === sessionID)
            },
            async reply() {
              throw new Error("Plugin must NEVER call ctx.session.form.reply!")
            },
            async cancel() {},
          },
    },
    event: {
      subscribe({ types, signal } = {}) {
        const queue = []
        let resolveWait = null
        let closed = false

        const sub = {
          push(ev) {
            if (closed) return
            if (types && !types.includes(ev.type)) return
            if (resolveWait) {
              const r = resolveWait
              resolveWait = null
              r({ value: ev, done: false })
            } else {
              queue.push(ev)
            }
          },
          close() {
            if (closed) return
            closed = true
            eventSubscribers.delete(sub)
            if (resolveWait) {
              const r = resolveWait
              resolveWait = null
              r({ value: undefined, done: true })
            }
          },
        }

        eventSubscribers.add(sub)
        if (signal) {
          if (signal.aborted) sub.close()
          else signal.addEventListener("abort", () => sub.close(), { once: true })
        }

        return {
          [Symbol.asyncIterator]() {
            return {
              next() {
                if (queue.length > 0) return Promise.resolve({ value: queue.shift(), done: false })
                if (closed) return Promise.resolve({ value: undefined, done: true })
                return new Promise((resolve) => {
                  resolveWait = resolve
                })
              },
              return() {
                sub.close()
                return Promise.resolve({ value: undefined, done: true })
              },
            }
          },
        }
      },
    },
    __test: {
      agents,
      tools,
      sessions,
      sessionHistory,
      running,
      interrupts,
      modelSwitches,
      prompts,
      failSwitchModel,
      forms,
      permissionAsserts,
      contextHooks,
      toolBeforeHooks,
      permissionEvaluateHooks,
      eventSubscribers,
      rpcRegistrations,
      emitEvent,
      async invokeTool(toolId, input, context) {
        const beforeEv = { tool: toolId, input, ...context }
        for (const h of toolBeforeHooks) {
          await h(beforeEv)
        }
        const tool = tools.get(toolId)
        if (!tool) throw new Error(`Tool not registered: ${toolId}`)
        const res = await tool.execute(input, {
          signal: new AbortController().signal,
          progress: async () => {},
          ...context,
        })
        return JSON.parse(res.content)
      },
      runContextHooks(agent, initialTools) {
        const ev = { agent, tools: { ...initialTools } }
        for (const h of contextHooks) h(ev)
        return ev.tools
      },
    },
  }

  return ctx
}
