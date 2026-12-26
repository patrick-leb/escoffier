// Checks the pull request title and every non-merge commit subject in base..head.
// Titles and subjects are untrusted: they reach this script only through the
// environment and git output, and are never printed or passed to a shell.
import { execFileSync } from "node:child_process"
import { pathToFileURL } from "node:url"

export const TYPES = ["feat", "fix", "docs", "chore", "perf", "revert", "test", "refactor", "ci", "build", "style"]
export const SCOPES = ["host", "pass", "rail", "gui", "service", "admin", "backlog", "program", "telemetry", "briefing", "site", "merge", "wip", "recovery"]

// Commits reachable from these heads predate the rule, only for their own pull request.
export const FROZEN_HEADS = {
  42: "4027ece1ca058e0011fab0dfa74b75bd234b1143",
  45: "3455c5ca3fd047fa7c3909f6cda39e0dc5ff64b1",
  66: "dba50abc18be41131a5b3f9cc16ee572ee5aeb3f",
  67: "9ce5fa5f58732a174ce7a1a4a5a6740507add59f",
}

const SUBJECT = new RegExp(`^(${TYPES.join("|")})\\((${SCOPES.join("|")})\\): \\S.*$`)
const SHA = /^[0-9a-f]{40}$/

export const isValidSubject = (subject) => typeof subject === "string" && SUBJECT.test(subject)

/** Returns one safe message per problem; an empty list means the pull request passes. */
export function checkPullRequest({ title, base, head, number, cwd = process.cwd(), frozenHeads = FROZEN_HEADS }) {
  if (!SHA.test(base ?? "") || !SHA.test(head ?? "")) return ["BASE_SHA and HEAD_SHA must be full 40-character commit SHAs."]
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 16 * 1024 * 1024 })
  const problems = isValidSubject(title) ? [] : ["The pull request title is not in the expected form."]
  const range = [`${base}..${head}`]
  const frozen = Object.hasOwn(frozenHeads, number ?? "") ? frozenHeads[number] : null
  if (frozen) {
    try {
      git("cat-file", "-e", `${frozen}^{commit}`)
      range.push(`^${frozen}`)
    } catch {
      // Not in this clone: exempt nothing.
    }
  }
  let log
  try {
    log = git("log", "--no-merges", "-z", "--format=%H %s", ...range, "--")
  } catch {
    return [...problems, "Could not read base..head. Fetch the full history and try again."]
  }
  for (const entry of log.split("\0").filter(Boolean)) {
    if (!isValidSubject(entry.slice(41))) problems.push(`Commit ${entry.slice(0, 12)}: the subject is not in the expected form.`)
  }
  return problems
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { PR_TITLE: title, BASE_SHA: base, HEAD_SHA: head, PR_NUMBER: number } = process.env
  const problems = checkPullRequest({ title, base, head, number })
  if (problems.length > 0) {
    console.error([
      ...problems,
      "Expected: type(scope): summary",
      `Types: ${TYPES.join(", ")}`,
      `Scopes: ${SCOPES.join(", ")}`,
      "See AGENTS.md.",
    ].join("\n"))
    process.exitCode = 1
  } else {
    console.log("Pull request title and commit subjects are in the expected form.")
  }
}
