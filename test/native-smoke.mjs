import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"

// Never use os.tmpdir(): the caller's TMPDIR may be inside an HQ whose
// ancestor opencode.json contributes another plugin with the same ID.
export function nativeFixture() {
  const parent = process.platform === "darwin" ? "/private/tmp/opencode" : "/tmp"
  fs.mkdirSync(parent, { recursive: true })
  assert.equal(fs.realpathSync(parent), parent, "native smoke parent must not be redirected")
  const base = fs.realpathSync(fs.mkdtempSync(path.join(parent, "escoffier-native-")))
  function dir(name) {
    const target = path.join(base, name)
    fs.mkdirSync(target, { mode: 0o700 })
    return target
  }
  const kitchenHome = dir("kitchen-home")
  const env = {
    PATH: process.env.PATH,
    USER: "smoke",
    HOME: dir("home"),
    TMPDIR: dir("tmp"),
    XDG_CONFIG_HOME: dir("config"),
    XDG_DATA_HOME: dir("data"),
    XDG_CACHE_HOME: dir("cache"),
    XDG_STATE_HOME: dir("state"),
    OPENCODE_CONFIG_DIR: dir("config-dir"),
    OPENCODE_KITCHEN_HOME: kitchenHome,
    ESCOFFIER_PROFILE: "home",
    // Never fall back to the default local MCP listener, even on a policy regression.
    KITCHEN_MEMORY_URL: "http://127.0.0.1:0/mcp",
    OPENCODE_DISABLE_PROJECT_CONFIG: "true",
    OPENCODE_DISABLE_AUTOUPDATE: "true",
    OPENCODE_DISABLE_MODELS_FETCH: "true",
    OPENCODE_DISABLE_CLAUDE_CODE: "true",
    TERM: "xterm-256color",
  }
  const config = path.join(kitchenHome, "opencode.json")
  const project = dir("project")
  function launchEnv(expectedPackage, { mock = false } = {}) {
    const read = (file) => JSON.parse(fs.readFileSync(file, "utf8"))
    const settings = read(config)
    assert.deepEqual(Object.keys(settings.mcp ?? {}), [])
    assert.equal(settings.plugins.length, 1)
    const [plugin] = settings.plugins
    assert.equal(plugin.package ?? plugin, expectedPackage)
    if (mock) {
      assert.equal(plugin, expectedPackage)
    } else {
      assert.equal(plugin.options.profile, "home")
      assert.equal(plugin.options.mode, "observe")
      const policy = read(path.join(kitchenHome, "escoffier/home/policy.json"))
      assert.equal(policy.profile, "home")
      assert.equal(policy.headRoot, project)
      assert.equal(policy.memory, false)
      assert.equal(policy.mode, "observe")
    }
    return { ...env, OPENCODE_CONFIG: config }
  }
  return { base, kitchenHome, project, config, env, launchEnv }
}

export function hasNative(version, python = false) {
  if (process.platform === "win32") return false
  const { base, project, env } = nativeFixture()
  try {
    const options = { cwd: project, env, encoding: "utf8", timeout: 10_000 }
    const oc = spawnSync("opencode", ["--version"], options)
    return (
      oc.status === 0 && version.test(oc.stdout) &&
      (!python || spawnSync("python3", ["-c", "import pty"], options).status === 0)
    )
  } finally {
    fs.rmSync(base, { recursive: true, force: true })
  }
}

export function activeEscoffier(plugins, expectedPackage) {
  const external = plugins.filter((p) => p.source?.type !== "builtin")
  if (!external.length) return null
  assert.equal(external.length, 1, "unexpected or duplicate native plugin")
  const [plugin] = external
  assert.equal(plugin.id, "escoffier")
  assert.deepEqual(plugin.source, { type: "local", path: expectedPackage })
  assert.equal(plugin.state.status, "active", plugin.state.error)
  return plugin
}
