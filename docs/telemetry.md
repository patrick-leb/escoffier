# Telemetry Digest & Kitchen Scorecard

`src/telemetry/cli.js` is a zero-LLM, strictly read-only collector that produces a weekly Kitchen Scorecard comparing the recent digest window against a prior non-overlapping baseline window. It is designed to feed downstream `weekly-retro` triage on the `kitchen` station.

## Usage

```bash
npm run telemetry:digest -- --format markdown
node src/telemetry/cli.js --format json --no-gh
```

### Flags

| Flag | Default | Description |
| --- | --- | --- |
| `--pass-db <path>` | `${OPENCODE_KITCHEN_HOME:-~/.opencode-kitchen}/escoffier/<profile>/pass.sqlite` | Path to Escoffier Pass database |
| `--opencode-db <path>` | `${XDG_DATA_HOME:-~/.local/share}/opencode/opencode.db` | Path to OpenCode V2 database |
| `--state-dir <path>` | `${OPENCODE_KITCHEN_HOME:-~/.opencode-kitchen}/state` | Directory containing optional `<stationId>/board.json` files |
| `--profile <home\|work>` | `OPENCODE_KITCHEN_PROFILE` or `"home"` | Kitchen profile used for default `pass.sqlite` path |
| `--window-days <n>` | `7` | Recent window length in days (`[now - windowDays, now]`) |
| `--baseline-days <n>` | `28` | Prior non-overlapping baseline length in days (`[windowStart - baselineDays, windowStart)`) |
| `--stale-pr-hours <n>` | `48` | Age threshold for open non-draft GitHub PRs |
| `--repo <owner/repo>` | Auto-discovered from `pass.sqlite` | GitHub repository to check (repeatable or comma-separated) |
| `--no-gh` | `false` | Skip read-only `gh pr list` checks |
| `--format <markdown\|json>` | `markdown` | Output format |
| `--now <iso\|ms>` | `Date.now()` | Override reference timestamp for reproducible runs |
| `-h`, `--help` | — | Print usage and exit |

## Read-Only & Privacy Guarantees

- Opens SQLite databases with `new DatabaseSync(filePath, { readOnly: true })` and sets `PRAGMA busy_timeout = 2000` (best-effort). Never uses `connect()` from `src/pass/storage.js` and never mutates DBs or files.
- Never queries `credential`, `account`, `control_account`, `env_secret`, message `text`/`content`, or tool `input`/`content`/error messages. SQLite `json_extract` selects only metadata IDs, token/cache counts, timestamps, agent/tool names, statuses, numeric exit codes, and bounded error types.
- Missing DBs, empty/incomplete schemas, malformed `board.json`, or failing `gh` invocations degrade gracefully with structured `warnings` rather than crashing.

## Join & Metric Formulas

- **Session tree join:** Root sessions come from `session_message` rows where `type = 'user'` and `data.metadata.orderId` matches the order (supplemented by `task.result.sessionID` when present in `session_v2`). Child sessions are expanded recursively via `session_v2.parent_id`.
- **Comparability:** Before #38, parallel nodes at the same station shared one session per order. They now use separate sessions, so changes in turns and token use across that boundary may reflect session isolation. If one root names multiple orders, each gets the full tree; those totals overlap.
- **Tokens:** Sum valid `assistant` and `compaction` messages across the tree. Each session without such rows contributes its own `session_v2.tokens_*` totals instead. Malformed OpenCode JSON rows are skipped.
  - `totalTokens = input + output + reasoning + cacheRead + cacheWrite`
  - `promptTokens = input + cacheRead + cacheWrite`
  - `cacheHitPct = promptTokens > 0 ? round((cacheRead / promptTokens) * 100, 1) : null`
- **Orchestrator & context:**
  - `orchestratorTurns`: count of `assistant` messages where `agent === 'chef-de-partie'`.
  - `peakContext`: max single-turn `input + cacheRead + cacheWrite` across `assistant` messages (`null` if none).
  - `chefDirectReads`, `chefDirectGreps`, `chefDirectReadGrep`: `session_part` tool rows where `data.name` is `'read'` or `'grep'` inside `chef-de-partie` sessions.
- **Duration & outcome:**
  - `startedAt`: `order.createdAt` (fallback: earliest `session_v2.time_created`).
  - `endedAt`: max of `order.updatedAt`, delivery `reportedAt`, and (for terminal orders) latest `session_v2.time_idle`/`time_updated`.
  - `durationMs`: `endedAt - startedAt`, or `null` if missing or negative.
  - `outcome`: `done | failed | partial | in_progress | waiting | unknown`.
  - Orders are bucketed by `endedAt ?? startedAt`. Orders with no timestamp are skipped from window medians.
- **Quality & churn:**
  - `reviewRounds`: sum of distinct matching `board.json` `counters.internalReviewRounds` entries (`reviewRoundsSource: "board"`), else distinct `cook-reviewer` child sessions in the order tree (`"sessions"`), else `null` (`"none"`).
  - `escalations`: count of `decision` records matching the order, or `1` if any `followthrough` record has `escalated: true` and no decision record exists.
  - `retries`: `max(nodeAttemptRetries, retryEvents) + extraTaskAttempts`, avoiding double-counting a node retry alongside its `retry` event.

## Flagging Thresholds

Evaluated over orders in the recent window:

1. **Efficiency Outliers**
   - `totalTokens > max(2 * baselineMedian, 200_000)` (fallback `> 2_000_000` when baseline is sparse)
   - `peakContext > max(1.5 * baselineMedian, 80_000)` (fallback `> 200_000`)
   - `durationMs > max(2 * baselineMedian, 1_800_000)` (30m floor; fallback `> 14_400_000` / 4h)
   - `chefDirectReadGrep >= 3`
   - `cacheHitPct < 40` with `promptTokens >= 10_000`
2. **Review Churn**
   - `reviewRounds >= 3`, `escalations >= 2`, or `retries >= 2`
3. **Silent Failures**
   - Tool errors (`state.status === 'error'` or non-zero numeric `state.metadata.exit`) or failed child sessions (`idle_outcome === 'failed'`) on an order whose `outcome === 'done'` or `escalations === 0`
4. **Stale PRs**
   - Non-draft open PRs aged `>= stalePrHours` (default `48h`) since `updatedAt ?? createdAt` that have pending review requests, a `needs-human` label, or no `APPROVED` review.

## Output Shape

- **Markdown (`--format markdown`):** Heading summary, optional warnings, rolling median table (`Recent`, `Baseline`, `Delta`, `n`), categorized flags, and recent per-order metrics table.
- **JSON (`--format json`):** `{ generatedAt, nowMs, profile, sources, window, metrics, flags, recentOrders, orders, warnings }`.
