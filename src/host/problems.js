import fs from "node:fs"
import path from "node:path"
import { clampString, isPlainObject, sha256Hex } from "./constants.js"
import { getPrivateProfileDir } from "./policy.js"

export const PROBLEM_SPACE = "problem"
/** Problems land here when the Pass itself cannot be written. */
export const UNSAVED_PROBLEMS_FILE = "unsaved-problems.json"
export const PROBLEM_WINDOW_MS = 60 * 60_000
export const PROBLEM_TIMES = 3
// The loop runs every few seconds, so a short outage must not count three times.
export const PROBLEM_COUNT_EVERY_MS = 5 * 60_000
const FORGET_MS = 24 * 60 * 60_000
const MAX_UNSAVED = 20
const SECRET_RE = /\b(?:gh[a-z]_|github_pat_|sk-|xox[a-z]-|Bearer\s+)[\w.-]+/gi

const text = (value, max) => clampString(String(value ?? "").replace(SECRET_RE, "[secret]"), max)

export function unsavedProblemsPath(policy, kitchenHome) {
  return path.join(getPrivateProfileDir(policy.profile, kitchenHome), UNSAVED_PROBLEMS_FILE)
}

export function readUnsavedProblems(policy, kitchenHome) {
  try {
    const all = JSON.parse(fs.readFileSync(unsavedProblemsPath(policy, kitchenHome), "utf8"))
    return isPlainObject(all) ? all : {}
  } catch {
    return {}
  }
}

/** The same bug gives the same key, wherever it was caught and whatever ids its message holds. */
function problemKey(where, error) {
  const frame = /^\s+at (.+?) \(?(?:file:\/\/)?.*\/src\/(.+?):\d+:\d+\)?$/m.exec(error?.stack ?? "")
  const message = String(error?.message ?? error).replace(/[0-9a-f]{8,}|\d+/gi, "#")
  return sha256Hex(JSON.stringify([frame ? frame.slice(1, 3) : where, message])).slice(0, 16)
}

/** The record after one more sighting, or null when it was counted a moment ago. */
function sighted(old, { where, error, at }) {
  const known = isPlainObject(old) && Array.isArray(old.times) && at - old.times.at(-1) < FORGET_MS ? old : null
  if (known && at - known.times.at(-1) < PROBLEM_COUNT_EVERY_MS) return null
  const times = [...(known?.times ?? []).filter((t) => at - t < PROBLEM_WINDOW_MS), at].slice(-PROBLEM_TIMES)
  return {
    where,
    message: text(error?.message ?? error, 500),
    stack: text(error?.stack, 3000),
    since: known?.since ?? at,
    times,
    repeated: known?.repeated === true || times.length === PROBLEM_TIMES,
  }
}

/** Saves an error of the kitchen itself. Never throws. True when it now came back often enough for a fix. */
export async function reportProblem({ pass, policy, kitchenHome, now, where, error }) {
  if (!policy?.ok) return false
  const at = now()
  const key = problemKey(where, error)
  try {
    const old = (await pass.read()).records.find((r) => r.space === PROBLEM_SPACE && r.key === key)
    const data = sighted(old?.data, { where, error, at })
    if (!data) return false
    const saved = await pass.apply({
      type: "put", id: `problem:${key}:${at}`, now: at, space: PROBLEM_SPACE, key, version: old?.version ?? 0, data,
    })
    return saved.ok && data.repeated
  } catch {
    // The Pass is what broke.
  }
  try {
    const all = readUnsavedProblems(policy, kitchenHome)
    const data = sighted(all[key], { where, error, at })
    if (!data) return false
    const { [key]: _, ...rest } = all
    const kept = Object.fromEntries([...Object.entries(rest), [key, data]].slice(-MAX_UNSAVED))
    const file = unsavedProblemsPath(policy, kitchenHome)
    const draft = `${file}.${process.pid}.${sha256Hex(where).slice(0, 8)}`
    fs.writeFileSync(draft, JSON.stringify(kept), { mode: 0o600 })
    fs.renameSync(draft, file)
    return data.repeated
  } catch {
    return false
  }
}

/** Problems that kept coming back and were last seen less than a day ago. */
export function repeatedProblems({ snap, policy, kitchenHome, at }) {
  const saved = snap.records.filter((r) => r.space === PROBLEM_SPACE).map((r) => [r.key, r.data, false])
  const unsaved = Object.entries(readUnsavedProblems(policy, kitchenHome)).map(([key, data]) => [key, data, true])
  return [...saved, ...unsaved]
    .filter(([key, data]) => /^[0-9a-f]{16}$/.test(key) && data?.repeated === true && Number.isSafeInteger(data.since) && at - data.times?.at?.(-1) < FORGET_MS)
    .map(([key, data, inFile]) => ({ key, since: data.since, inFile }))
}
