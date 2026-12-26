import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { FROZEN_HEADS, checkPullRequest, isValidSubject } from "../../.github/scripts/check-commit-titles.mjs"

const script = fileURLToPath(new URL("../../.github/scripts/check-commit-titles.mjs", import.meta.url))
const workflow = fs.readFileSync(new URL("../../.github/workflows/validate.yml", import.meta.url), "utf8")

function repo(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "escoffier-titles-"))
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }))
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" }).trim()
  const commit = (subject) => {
    git("commit", "--allow-empty", "-m", subject)
    return git("rev-parse", "HEAD")
  }
  git("init", "-b", "main")
  return { cwd, git, commit }
}

test("subjects need an allowed type, a real scope and a summary", () => {
  for (const good of ["feat(host): enforce conventional commits and pull request titles", "chore(merge): merge main into the branch", "revert(pass): undo the lease change", "chore(wip): save failed worktree order-1"]) {
    assert.equal(isValidSubject(good), true, good)
  }
  for (const bad of ["Add a check", "fix: no scope", "feat(nope): x", "feature(host): x", "fix(host):x", "fix(host): ", "fixup! fix(host): x", 'Revert "fix(host): x"', "Merge pull request #1 from a/b", "fix(host): x\nmore", undefined]) {
    assert.equal(isValidSubject(bad), false, String(bad))
  }
})

test("every non-merge subject in base..head and the title are checked", (t) => {
  const { cwd, git, commit } = repo(t)
  commit("Old history is outside the range")
  const base = git("rev-parse", "HEAD")
  git("checkout", "-b", "feature")
  commit("fix(host): good")
  git("checkout", "main")
  const moved = commit("fix(host): main moved")
  git("checkout", "feature")
  git("merge", "--no-ff", "-m", "Merge branch 'main' into feature", "main")
  let head = git("rev-parse", "HEAD")
  assert.deepEqual(checkPullRequest({ title: "fix(host): good", base: moved, head, number: "1", cwd }), [])
  assert.equal(checkPullRequest({ title: "Good things", base: moved, head, number: "1", cwd }).length, 1)
  head = commit("$(touch pwned) ::error::x")
  commit("docs(site): later")
  head = git("rev-parse", "HEAD")
  const problems = checkPullRequest({ title: "fix(host): good", base, head, number: "1", cwd })
  assert.equal(problems.length, 1)
  assert.match(problems[0], /^Commit [0-9a-f]{12}: /)
  assert.doesNotMatch(problems[0], /pwned|::/)
  assert.equal(fs.existsSync(path.join(cwd, "pwned")), false)
})

test("a frozen head exempts only its ancestors, only for its own pull request", (t) => {
  const { cwd, git, commit } = repo(t)
  const base = commit("chore(host): base")
  git("checkout", "-b", "feature")
  const frozen = commit("Old subject before the rule")
  const frozenHeads = { 42: frozen }
  const title = "fix(host): x"
  const check = (number, head = git("rev-parse", "HEAD")) => checkPullRequest({ title, base, head, number, cwd, frozenHeads })
  assert.deepEqual(check("42"), [])
  assert.equal(check("43").length, 1)
  assert.equal(check("toString").length, 1)
  assert.equal(checkPullRequest({ title: "Old title", base, head: frozen, number: "42", cwd, frozenHeads }).length, 1)
  commit("Backdated subject after the freeze")
  assert.equal(check("42").length, 1)
  assert.equal(checkPullRequest({ title, base, head: frozen, number: "42", cwd, frozenHeads: { 42: "0".repeat(40) } }).length, 1)
  assert.deepEqual(Object.keys(FROZEN_HEADS), ["42", "45", "66", "67"])
})

test("the command fails closed without printing untrusted text", (t) => {
  const { cwd, commit } = repo(t)
  const base = commit("chore(host): base")
  const head = commit("fix(host): x")
  const run = (env) => spawnSync(process.execPath, [script], { cwd, encoding: "utf8", env: { PATH: process.env.PATH, BASE_SHA: base, HEAD_SHA: head, PR_NUMBER: "1", ...env } })
  assert.equal(run({ PR_TITLE: "fix(host): x" }).status, 0)
  const bad = run({ PR_TITLE: "::set-env name=A::b; rm -rf /" })
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /Expected: type\(scope\): summary/)
  assert.doesNotMatch(bad.stderr + bad.stdout, /set-env|rm -rf/)
  assert.equal(run({ PR_TITLE: "fix(host): x", BASE_SHA: "--all" }).status, 1)
  assert.equal(run({ PR_TITLE: "fix(host): x", HEAD_SHA: "f".repeat(40) }).status, 1)
})

test("the workflow checks titles on edits and passes untrusted values through env", () => {
  assert.match(workflow, /types: \[opened, synchronize, reopened, edited\]/)
  assert.match(workflow, /fetch-depth: 0/)
  assert.match(workflow, /PR_TITLE: \$\{\{ github\.event\.pull_request\.title \}\}/)
  assert.match(workflow, /run: node \.github\/scripts\/check-commit-titles\.mjs\n/)
  assert.equal([...workflow.matchAll(/^\s*run:.*\$\{\{/gm)].length, 0)
})
