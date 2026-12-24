export function createSignal() {
  let version = 0
  const listeners = new Set()

  return {
    Connect(cb) {
      listeners.add(cb)
      let connected = true
      return {
        get Connected() {
          return connected
        },
        Disconnect() {
          connected = false
          listeners.delete(cb)
        },
      }
    },
    Once(cb) {
      const conn = this.Connect((...args) => {
        conn.Disconnect()
        cb(...args)
      })
      return conn
    },
    Fire(...args) {
      version += 1
      for (const cb of [...listeners]) {
        cb(...args)
      }
    },
    Version() {
      return version
    },
    listenerCount() {
      return listeners.size
    },
  }
}

export function createMockEditor(initial = "") {
  let text = initial
  let version = 0
  const Changed = createSignal()
  const Submitted = createSignal()
  const FocusChanged = createSignal()
  const KeyPressed = createSignal()

  return {
    Text() {
      return text
    },
    SetText(next) {
      text = String(next)
      version += 1
      Changed.Fire(text)
    },
    type(next) {
      text = String(next)
      version += 1
      Changed.Fire(text)
    },
    submit(next = text) {
      text = String(next)
      version += 1
      Submitted.Fire(text)
    },
    Version() {
      return version
    },
    Changed,
    Submitted,
    FocusChanged,
    KeyPressed,
  }
}

export function createMockScheduler() {
  let nowSec = 0
  let nextId = 1
  const timers = new Map()
  const deferred = []

  return {
    delay(seconds, callback) {
      const id = nextId++
      timers.set(id, { at: nowSec + seconds, callback })
      return id
    },
    defer(callback) {
      const entry = { cancelled: false, callback }
      deferred.push(entry)
      return entry
    },
    cancel(handle) {
      if (typeof handle === "number") {
        timers.delete(handle)
      } else if (handle && typeof handle === "object") {
        handle.cancelled = true
      }
    },
    flushDeferred() {
      while (deferred.length > 0) {
        const entry = deferred.shift()
        if (!entry.cancelled) entry.callback()
      }
    },
    advanceSeconds(seconds) {
      nowSec += seconds
      const due = [...timers.entries()]
        .filter(([, t]) => t.at <= nowSec)
        .sort((a, b) => a[1].at - b[1].at)
      for (const [id, t] of due) {
        if (!timers.has(id)) continue
        timers.delete(id)
        t.callback()
      }
      this.flushDeferred()
    },
    pendingTimerCount() {
      return timers.size
    },
  }
}

// Read from OpenCode Desktop, which stops drawing the whole panel on a bad weight or colour.
const WEIGHTS = ["regular", "medium", "semibold", "bold"]
const COLOR = /^(bg-(base|weak|strong)|surface-([1-4]|hover|press|selected|inverse)|text-(strong|base|weak|weaker|muted|faint|chrome|on-accent|interactive)|icon-(strong|base|weak|weaker|on-accent)|border-(strong|base|weak|focus)|accent(-hover|-subtle)?|status-(success|warning|danger|info)(-bg)?|status-danger-strong)$/
const ICONS = ["archive", "checklist", "chevron-down", "chevron-left", "chevron-right", "circle-check", "circle-exclamation", "circle-x",
  "clock", "layout-right", "magnifying-glass", "outline-arrow-up-right", "refresh", "warning"]

function checkStyle({ weight, icon, ...props }) {
  if (weight !== undefined && !WEIGHTS.includes(weight)) throw new Error(`unknown weight ${weight}`)
  if (icon !== undefined && !ICONS.includes(icon)) throw new Error(`unknown icon ${icon}`)
  for (const name of ["color", "bg", "border", "fill"]) {
    if (typeof props[name] === "string" && !props[name].startsWith("#") && !COLOR.test(props[name])) {
      throw new Error(`unknown ${name} ${props[name]}`)
    }
  }
}

export function createMockUi() {
  function node(type, props = {}, children = []) {
    checkStyle(type === "icon" ? { ...props, icon: props.name } : props)
    return {
      type,
      props,
      children: (Array.isArray(children) ? children : [children]).filter(
        (c) => c !== null && c !== undefined && c !== false,
      ),
    }
  }

  return {
    box(props, children) {
      return node("box", props, children)
    },
    row(props, children) {
      return node("row", props, children)
    },
    col(props, children) {
      return node("col", props, children)
    },
    frame(props, children) {
      return node("frame", props, children)
    },
    spacer(props = {}) {
      return node("spacer", props)
    },
    divider(props = {}) {
      return node("divider", props)
    },
    text(content, props = {}) {
      return node("text", { ...props, content: String(content) })
    },
    icon(name, props = {}) {
      return node("icon", { ...props, name })
    },
    badge(props) {
      return node("badge", props)
    },
    button(props) {
      return node("button", props)
    },
    iconButton(props) {
      return node("iconButton", props)
    },
    field(props) {
      return node("field", props)
    },
    segmented(props) {
      return node("segmented", props)
    },
    loader(props = {}) {
      return node("loader", props)
    },
    collapsible(props, children) {
      return node("collapsible", props, children)
    },
  }
}

export function createMockView({ dark = true, reducedMotion = false } = {}) {
  const memoCache = new Map()
  return {
    dark,
    reducedMotion,
    Memo(key, version, build) {
      const cached = memoCache.get(key)
      if (cached && cached.version === version) return cached.node
      const built = build()
      memoCache.set(key, { version, node: built })
      return built
    },
    Handler(cb) {
      return cb
    },
  }
}

export function createMockGuiHost(opts = {}) {
  let live = opts.live ?? true
  let routedSession = opts.routedSession ?? null
  let currentServer = opts.currentServer ?? "local"
  const rpcCalls = []
  const openedPanels = []
  const toggledPanels = []
  const openedUrls = []
  const storeValues = new Map()

  const rpcHandler =
    opts.rpcHandler ??
    (async () => ({
      ok: true,
      status: 200,
      json: {
        asOf: 1_700_000_000_000,
        settings: {
          servedRetentionHours: 24,
          autoRefreshSeconds: 15,
          showAgent: true,
          showElapsedTime: true,
          highlightApprovals: true,
        },
        counts: { orders: 0, cooking: 0, served: 0 },
        total: 0,
        cards: [],
      },
    }))

  const ServerConnected = createSignal()
  const RoutedChanged = createSignal()
  const ServersChanged = createSignal()
  const Disposing = createSignal()
  const FocusChanged = createSignal()

  const contributions = {
    slots: new Map(),
    panels: new Map(),
    commands: new Map(),
  }

  const services = {
    Server: {
      async RpcAsync(rpcId, method, input, options) {
        rpcCalls.push({ rpcId, method, input, options })
        return rpcHandler(rpcId, method, input, options)
      },
      IsLive() {
        return live
      },
      Connected: ServerConnected,
    },
    Sessions: {
      Routed() {
        return routedSession
      },
      RoutedChanged,
    },
    Servers: {
      Current() {
        return currentServer
      },
      Changed: ServersChanged,
    },
    System: {
      OpenExternal(url) {
        openedUrls.push(url)
      },
    },
    Layout: {
      OpenPanel(id) {
        openedPanels.push(id)
      },
      TogglePanel(id) {
        toggledPanels.push(id)
      },
    },
    Store: {
      Value(name, defaultValue) {
        if (!storeValues.has(name)) {
          storeValues.set(name, { value: defaultValue, changed: createSignal() })
        }
        const entry = storeValues.get(name)
        return {
          Get() {
            return entry.value
          },
          Set(next) {
            entry.value = next
            entry.changed.Fire(next)
          },
          Changed: entry.changed,
        }
      },
    },
  }

  const ctx = {
    id: "escoffier-rail",
    half: "window",
    contract: "1.23",
    options: Object.freeze({}),
    GetService(name) {
      if (!(name in services)) {
        throw new Error(`Unexpected service requested: ${name}`)
      }
      return services[name]
    },
    CreateSignal: createSignal,
    CreateEditor: createMockEditor,
    AddSlot(spec) {
      contributions.slots.set(spec.id, spec)
      return { Withdraw: () => contributions.slots.delete(spec.id), Refresh: () => {} }
    },
    AddPanel(spec) {
      contributions.panels.set(spec.id, spec)
      return { Withdraw: () => contributions.panels.delete(spec.id), Refresh: () => {} }
    },
    AddCommand(spec) {
      contributions.commands.set(spec.id, spec)
      return { Withdraw: () => contributions.commands.delete(spec.id), Refresh: () => {} }
    },
    Disposing,
    FocusChanged,
  }

  return {
    ctx,
    ui: createMockUi(),
    scheduler: createMockScheduler(),
    contributions,
    rpcCalls,
    openedPanels,
    toggledPanels,
    openedUrls,
    setLive(next) {
      live = next
      ServerConnected.Fire(next)
    },
    setRoutedSession(next) {
      routedSession = next
      RoutedChanged.Fire(next)
    },
    setCurrentServer(next) {
      currentServer = next
      ServersChanged.Fire()
    },
    setFocused(next) {
      FocusChanged.Fire(next)
    },
    dispose(reason = "window-close") {
      Disposing.Fire(reason)
    },
    signalCounts() {
      return {
        serverConnected: ServerConnected.listenerCount(),
        routedChanged: RoutedChanged.listenerCount(),
        serversChanged: ServersChanged.listenerCount(),
        focusChanged: FocusChanged.listenerCount(),
      }
    },
  }
}

export function findAll(root, predicate, out = []) {
  if (!root || typeof root !== "object") return out
  if (predicate(root)) out.push(root)
  if (Array.isArray(root.children)) {
    for (const child of root.children) {
      findAll(child, predicate, out)
    }
  }
  return out
}

export function findByKey(root, key) {
  return findAll(root, (n) => n.props?.key === key)[0] ?? null
}

export function collectText(root) {
  const parts = []
  findAll(root, (n) => {
    if (n.type === "text" && typeof n.props?.content === "string") {
      parts.push(n.props.content)
    } else if (n.type === "badge" && typeof n.props?.text === "string") {
      parts.push(n.props.text)
    } else if (n.type === "button" && typeof n.props?.text === "string") {
      parts.push(n.props.text)
    } else if (n.type === "collapsible" && typeof n.props?.title === "string") {
      parts.push(n.props.title)
      if (typeof n.props?.badge === "string") parts.push(n.props.badge)
    }
    return false
  })
  return parts
}

export async function flushMicrotasks(turns = 6) {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve()
  }
}
