#!/usr/bin/env node
import { collectScorecard, formatJson, formatMarkdown } from "./scorecard.js"

const USAGE = `Usage: node src/telemetry/cli.js [options]

Read-only Kitchen Scorecard telemetry digest.

Options:
  --pass-db <path>         Path to pass.sqlite
  --opencode-db <path>     Path to OpenCode V2 opencode.db
  --state-dir <path>       Path to station state dir (for optional board.json)
  --profile <home|work>    Kitchen profile (default: OPENCODE_KITCHEN_PROFILE or "home")
  --window-days <n>        Recent digest window in days (default: 7)
  --baseline-days <n>      Prior non-overlapping baseline window in days (default: 28)
  --stale-pr-hours <n>     Open PR age threshold in hours (default: 48)
  --repo <owner/repo>      GitHub repo to inspect (repeatable or comma-separated)
  --no-gh                  Skip GitHub PR checks
  --format <markdown|json> Output format (default: markdown)
  --now <iso|ms>           Override reference timestamp
  -h, --help               Show this help text
`

function requireValue(argv, index, flag) {
  const value = argv[index + 1]
  if (value === undefined || value.startsWith("-")) {
    throw new Error(`Missing value for ${flag}`)
  }
  return value
}

function parsePositiveNumber(raw, flag) {
  const value = Number(raw)
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`Invalid numeric value for ${flag}: ${raw}`)
  }
  return value
}

function parseArgs(argv) {
  const options = {
    repos: [],
    format: "markdown",
    noGh: false,
    help: false,
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    switch (arg) {
      case "-h":
      case "--help":
        options.help = true
        break
      case "--pass-db":
        options.passDbPath = requireValue(argv, i, arg)
        i += 1
        break
      case "--opencode-db":
        options.opencodeDbPath = requireValue(argv, i, arg)
        i += 1
        break
      case "--state-dir":
        options.stateDir = requireValue(argv, i, arg)
        i += 1
        break
      case "--profile": {
        const profile = requireValue(argv, i, arg)
        if (!profile) throw new Error("Invalid value for --profile")
        options.profile = profile
        i += 1
        break
      }
      case "--window-days":
        options.windowDays = parsePositiveNumber(requireValue(argv, i, arg), arg)
        i += 1
        break
      case "--baseline-days":
        options.baselineDays = parsePositiveNumber(requireValue(argv, i, arg), arg)
        i += 1
        break
      case "--stale-pr-hours":
        options.stalePrHours = parsePositiveNumber(requireValue(argv, i, arg), arg)
        i += 1
        break
      case "--repo": {
        const raw = requireValue(argv, i, arg)
        for (const part of raw.split(",")) {
          const trimmed = part.trim()
          if (trimmed) options.repos.push(trimmed)
        }
        i += 1
        break
      }
      case "--no-gh":
        options.noGh = true
        break
      case "--format": {
        const fmt = requireValue(argv, i, arg)
        if (fmt !== "markdown" && fmt !== "json") {
          throw new Error(`Invalid value for --format: ${fmt} (expected markdown or json)`)
        }
        options.format = fmt
        i += 1
        break
      }
      case "--now":
        options.now = requireValue(argv, i, arg)
        i += 1
        break
      default:
        throw new Error(`Unknown option: ${arg}`)
    }
  }

  return options
}

function main() {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`Error: ${error.message}\n\n${USAGE}`)
    process.exit(1)
  }

  if (options.help) {
    process.stdout.write(USAGE)
    return
  }

  try {
    const scorecard = collectScorecard(options)
    const output = options.format === "json" ? formatJson(scorecard) : formatMarkdown(scorecard)
    process.stdout.write(`${output}\n`)
  } catch (error) {
    process.stderr.write(`Error: ${error?.message ?? String(error)}\n`)
    process.exit(1)
  }
}

main()
