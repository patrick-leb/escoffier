import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import { writePrivatePolicy } from "../host/helpers.mjs"
import { activeEscoffier, nativeFixture } from "../native-smoke.mjs"

test("native smoke ignores inherited HQ and rejects foreign source, profile and memory", {
  skip: process.platform === "win32",
}, (t) => {
  const parent = nativeFixture()
  t.after(() => fs.rmSync(parent.base, { recursive: true, force: true }))
  const inherited = {
    TMPDIR: parent.project,
    HOME: parent.base,
    OPENCODE_CONFIG: parent.config,
    OPENCODE_CONFIG_DIR: parent.project,
    OPENCODE_CONFIG_CONTENT: "{}",
    OPENCODE_KITCHEN_HOME: parent.kitchenHome,
    OPENCODE_DISABLE_PROJECT_CONFIG: "false",
    ESCOFFIER_PROFILE: "work",
    KITCHEN_MEMORY_URL: "http://example.invalid/mcp",
    OPENCODE_SERVER_PASSWORD: "fake",
    NODE_OPTIONS: "--trace-warnings",
  }
  const saved = process.env
  t.after(() => { process.env = saved })
  process.env = { ...saved, ...inherited }
  const { base, project, kitchenHome, launchEnv, config } = nativeFixture()
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  assert.equal(path.dirname(base), path.dirname(parent.base))
  const pkg = path.join(base, "fixture-package")
  const plugin = { package: pkg, options: { profile: "home", mode: "observe" } }
  const policy = { profile: "home", mode: "observe", headRoot: project, memory: false }
  fs.writeFileSync(config, JSON.stringify({ plugins: [plugin] }))
  writePrivatePolicy(kitchenHome, "home", policy)
  const env = launchEnv(pkg)
  for (const [key, value] of Object.entries(inherited)) assert.notEqual(env[key], value, key)
  assert.equal(env.OPENCODE_DISABLE_PROJECT_CONFIG, "true")
  assert.equal(env.OPENCODE_CONFIG, config)
  assert.equal(env.OPENCODE_KITCHEN_HOME, kitchenHome)
  assert.equal(env.ESCOFFIER_PROFILE, "home")
  assert.throws(() => launchEnv(parent.project), assert.AssertionError)
  for (const change of [{ profile: "work" }, { memory: true }, { headRoot: parent.project }]) {
    writePrivatePolicy(kitchenHome, "home", { ...policy, ...change })
    assert.throws(() => launchEnv(pkg), assert.AssertionError)
  }
  const active = { id: "escoffier", source: { type: "local", path: pkg }, state: { status: "active" } }
  const foreign = { ...active, source: { type: "local", path: parent.project } }
  assert.throws(() => activeEscoffier([foreign], pkg), assert.AssertionError)
  assert.throws(() => activeEscoffier([active, foreign], pkg), assert.AssertionError)
})
