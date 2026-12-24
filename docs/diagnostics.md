# Diagnostics and operating manual

[Handbook](../README.md) · Version 0.4.0 · Read-only, redacted, bounded

Escoffier gives **Head Chef** eight read-only self-diagnostic and operating-manual tools. None of them execute shell commands, write files, mutate `pass.sqlite`, alter authorization, or call external providers.

## All eight tools

| Tool | Reachable when policy fails? | Purpose |
|---|---|---|
| `pass_version` | Yes | Package version, schema/policy/GUI contract versions, `docsDigest`, host compatibility, and capability flags. |
| `pass_doctor` | Yes | Structured health checks across policy, Pass ledger, settings, agents, consent mode, memory, Jira intake, Slack, stations/bindings, orders/pickup, and schedules. |
| `pass_logs` | Yes | Bounded, redacted entries from the in-memory diagnostic ring buffer (no disk reads, zero ledger writes). |
| `pass_memory_status` | Yes | Inspect or refresh optional Kitchen Memory status (`disabled \| enabled \| degraded \| unavailable \| unknown`). |
| `pass_memory_search` | No | Policy-scoped, read-only keyword search through an injected `deps.searchMemory` adapter (never raw Cypher or mutations). |
| `pass_explain` | No | Evidence, plain-language diagnosis, recovery steps, and verified manual anchor for an `order`, `station`, `decision`, `memory`, `consent`, `binding`, or `job`. |
| `pass_trace` | No | Bounded, redacted read-only timeline of Pass events, tasks, deliveries, decisions, and health records. |
| `pass_docs` | Yes | List, search, or read sections from the allowlisted bundled manual matching the loaded package version. |

All eight tools use closed JSON input schemas (`additionalProperties: false`), `codemode: false`, and reject non-`head-chef` callers (`sous-chef`, `aboyeur-jira`, `chef-de-partie`, `build`).

## State taxonomy

Diagnostic checks and memory status use five distinct states:

| State | Meaning |
|---|---|
| `enabled` | Feature is configured and responded cleanly. |
| `disabled` | Feature is intentionally turned off by policy or profile (for example, `memory: false`, Work-only Jira on Home, or permissive default without a `verifyConsent` wrapper). |
| `degraded` | Feature is configured or required but returned errors, failed validation, lost a native hook, or reported HTTP 401/403/5xx. |
| `unavailable` | Backend, ledger, adapter, or project could not be reached or timed out. |
| `unknown` | State could not be determined (for example, policy failed to load before probing). |

For backward compatibility, `state.memoryHealth` keeps the legacy three-state mapping (`disabled` → `disabled`, `enabled` → `enabled`, everything else → `degraded`).

## Dispatch lifecycle and pickup

Use `pass_doctor` (`orders_and_pickup`), `pass_explain({ subject: "order", orderId })`, and `pass_trace({ orderId })` to distinguish queued work from running work:

- **`waiting`**: Waiting for incomplete `after` predecessors or free station capacity.
- **`reserved` + task `pending` with `attempt === 0`**: Admitted and queued, **not yet picked up by the station worker**. Check `project:<hash>` wake health, station bindings, and whether the station project is loaded in OpenCode.
- **`reserved` + task `pending` with `attempt > 0`**: Pending retry after a prior attempt.
- **`leased` / `sent` (`attempt > 0`)**: In flight on the station worker or awaiting `pass_report`.
- **`uncertain`**: Ambiguous delivery after timeout or failure. Do **not** auto-requeue; reconcile before retrying.
- **`done` / `failed` with `held: true`**: Terminal node still occupying a slot until verified cleanup/absence releases it.

See [Read a dispatch record](recovery.md#read-a-dispatch-record) and [Queued but silent](recovery.md#queued-but-silent).

## Report vs build vs tracker

Node `source` determines execution mode and completion evidence:

- **`direct:<orderId>:<nodeId>` (`report`)**: Report-only. No file edits or worktree. Finished nodes render as `"report delivered"`.
- **`build:<orderId>:<nodeId>` (`build`)**: Code changes in an isolated worktree (Home only). Finished when host evidence verifies the open PR via `gh`.
- **`github:owner/repo#N` / `jira:site:KEY` (`tracker`)**: External tracker workflow requiring separate ownership and delivery evidence.

## Consent defaults vs strict verifiers

`pass_doctor` (`consent`) and `pass_explain({ subject: "consent" })` distinguish:

- **Permissive default (`verifyConsent` absent)**: Valid `pass_dispatch`, `pass_schedule`, and `pass_settings` proposals proceed without a separate approval prompt (`status: "disabled"` for the strict verifier, note `default_permissive_dispatch_enabled`).
- **Strict verifier installed (`verifyConsent` present)**: Requires native forced-ask permission (`ctx.permission.hook("evaluate")`), matching form digest, and literal `true` from `verifyConsent` (`status: "enabled"` when the hook is installed, `"degraded"` when missing).

## Bindings and project wake health

Stations only run while OpenCode has their project loaded. From HQ, `wakeStations()` calls `ctx.agent.list({ location: { directory: root } })` for stations holding slots and wakes live workers. If loading a station root fails, the host records `health` under `project:<first-12-sha256-hex-of-root>` with status `unavailable`.

`pass_doctor` (`stations_and_bindings`) and `pass_explain({ subject: "station", id })` automatically match each station's root hash to its `project:<hash>` health record and surface `unbound`, stuck `binding`, or `ready` states alongside read-only occupancy counts.

## Memory status and scoped search

- `pass_memory_status` probes only the host-configured endpoint (`deps.memoryUrl` or `KITCHEN_MEMORY_URL`, defaulting to `http://127.0.0.1:8765/mcp`) or `deps.probeMemory` with `redirect: "manual"` (HTTP 3xx reports `degraded` / `http_redirect` without following redirects). Tool inputs can never supply arbitrary URLs.
- Returned `endpoint` strips userinfo, query parameters, and fragments (`origin + pathname` only).
- `pass_memory_search` pins `profile` from host policy, validates optional `stationId` against `policy.stationsById` and optional `product` against `policy.catalog`, fails closed by dropping items without an exact matching `profile` (or requested `stationId`/`product`), caps adapter scanning at 500 items, clamps `limit` to `1..20`, and redacts every field.
- If no read-only `deps.searchMemory` adapter is wired, `pass_memory_search` returns `code: "unavailable"` (`memory_search_adapter_unavailable`) instead of pretending there were zero matches.

## Redaction and bounds

- `src/host/redact.js` strips control characters, masks `Authorization`/`Bearer`/`Basic` tokens, `ghp_`/`gho_`/`github_pat_`/`glpat-`/`xox*`/`sk-`/`AKIA*` tokens, URL userinfo, query-string secrets, PEM blocks, common secret assignments, stack-trace frames, and optional `homeDir` prefixes.
- `src/host/diag-log.js` stores up to 500 entries in memory only (clamped `10..5000`), dropping oldest entries and reporting `droppedCount` and `truncated`. Zero disk writes.
- `pass_logs` and `pass_trace` clamp `limit` to `1..100` (default `50`). `pass_docs` clamps `limit` to `1..20` (default `10`) and `maxChars` to `200..8000` (default `4000`).
- `src/host/docs-index.js` reads only a static allowlist of 15 bundled Markdown files (`README.md` + 14 `docs/*.md`), rejecting path traversal, unknown IDs, symlinks, and escapes outside the package root.

## Remaining known gaps

- When `policy.memory === true`, `KITCHEN_MEMORY_TOOLS` still grants legacy `kitchen-memory_*` MCP tools (including `kitchen-memory_graph_query`) for backward compatibility.
- No built-in live Neo4j or local Markdown search adapter is bundled; `pass_memory_search` requires an injected read-only `deps.searchMemory` adapter.
- If `policy.json` fails before OpenCode finishes registering `head-chef`, the conversational agent itself may be unreachable even though `pass_version`, `pass_doctor`, `pass_logs`, `pass_memory_status`, and `pass_docs` permit `head-chef` calls on failed policy.
- `pass_trace` reads `pass.read()` which omits raw `digest` and `receipt` blobs from `events`; detailed payload inspection is intentionally excluded.

## Update, reload, and smoke test

After upgrading or reloading the plugin:

1. Call `pass_version({})` and verify `version === docsVersion` (`0.4.0`), `passSchemaVersion: 1`, `policyVersion: 1`, and `guiContract: "1.22"`.
2. Call `pass_doctor({})` and inspect `overall` and any `degraded`/`unavailable` checks.
3. Call `pass_docs({ action: "search", query: "queued", limit: 5 })` to confirm the version-matched operating manual resolves cleanly.
4. Call `pass_logs({ limit: 20 })` to inspect redacted startup, settings, memory probe, and worker events.
