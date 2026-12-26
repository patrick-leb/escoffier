# Backlog Scheduler (`github-backlog`)

Opt-in deterministic GitHub backlog intake with scoped, atomic Pass handoff for Home stations.
This module does not modify live settings, GitHub issues, or deployments on its own.

## Turn it on

1. Add the job to `jobs` (see the policy snippet below).
2. Add the setting `backlog` for that job, through Head Chef (`pass_settings`) or in the owner-only `settings.json`:

```json
{ "backlog": { "lazysail-backlog": { "dryRun": true, "skipLabels": ["wontfix"], "holdFolder": "docs/review_queue" } } }
```

3. Restart the server. A new job starts after a restart; later changes to its setting apply to the next run.
4. Look at the runs in the Automations tab. `would_dispatch` names the ticket it would take. Set `dryRun` to `false` when you agree: from then on it closes obsolete tickets and builds the others by itself.

- `dryRun` (required): `true` only records the ticket. It never submits an order.
- `skipLabels`: tickets with these labels are left alone, on top of the default labels below.
- `holdFolder`: a folder on the repository's default branch with one file per ticket that waits for a person. The number at the start of each file name is the ticket. Those tickets count as `suppressed`. If GitHub cannot list the folder (missing, or 1,000 files or more), the run fails and takes nothing. Keep one file in the folder, because Git drops empty folders.
- `minAgeMs`: minimum issue age in milliseconds (0 disables the age gate; default is 24 hours, max 30 days).
- `order`: `"oldest"` (default), `"milestone"` (milestoned issues first by due date, then milestone number, then `priorityLabels`, then oldest), or `"priority"` (`priorityLabels` rank first, then milestone, then oldest).
- `priorityLabels`: ordered array of up to 20 label names (highest priority first) used for `"priority"` and `"milestone"` tie-breaking.
- `milestone`: optional milestone title filter (`null` clears); only open issues in that milestone are eligible.
- `maxConcurrent`: optional integer `1`–`16` (default `1`) controlling how many concurrent backlog orders this job may hold in flight, capped at runtime by the station's `maxConcurrentWorktrees`.

An installation wrapper is only needed to supply your own `gh` function; its binding wins over the setting.

## Verified `verify-lazysail-gh-precheck:n1` Fixes

1. **Built-in allowlisted handler (`github-backlog`)** — `src/host/providers.js` now binds `"github-backlog"` alongside `["github", "forge", "drift", "briefing"]`. It fails closed unless `policy.profile === "home"` and `binding.gh` is a function.
2. **Trusted binding & preflight helpers** — `src/host/index.js` exports `createGitHubBacklogBinding` and `preflightBacklogJob` so trusted installation wrappers bind jobs explicitly. `src/index.js` remains unbound by default.
3. **Idle station root wakeup** — `wakeStations()` in `src/host/worker.js` now wakes both stations holding a slot (`n.held`) and idle station roots with an active, unpaused job in `policy.jobs` (reusing the existing `unloadedRoots` dedup guard). Waking loads the plugin so `tickSchedules()` / `pumpJobs()` run without making any model call.
4. **Concurrent slot locks (`maxConcurrent`)** — `resolveEffectiveMaxConcurrent` caps `maxConcurrent` (1–16) by the station's `maxConcurrentWorktrees`. Pass tracks active handoffs in `backlog[job.id].activeOrders` alongside the persistent `jobrun` lock (`awaiting_terminal_release`). As each handed-off node reaches `done`, `parked` or `failed`, its entry leaves `activeOrders` and the `jobrun` lock clears once active handoffs drop below `effectiveMax`. Retained worktrees still count against station capacity. The worker does not retry a failed backlog issue. It reconciles `pending_submit` intents before unlocking and keeps the lock if a confirmed handoff is missing or mismatched (`lock_missing_order`).

## Target Setup: `lazysail-backlog`

- **Repository:** `patrick-leb/lazysail` -> station `wayfarers-path`
- **Schedule:** `*/10 * * * *` `UTC`, `catchupMs: 0`, one active backlog order at a time

### Policy Snippet (`policy.json`)

Matches the closed schema enforced by `src/host/policy.js`:

```json
{
  "version": 1,
  "profile": "home",
  "headRoot": "/path/to/head-root",
  "mode": "auto",
  "memory": false,
  "locations": [
    {
      "root": "/path/to/lazysail",
      "stations": [
        {
          "id": "wayfarers-path",
          "manifest": ".opencode/stations/wayfarers-path.json",
          "forgeRepo": "patrick-leb/lazysail",
          "jiraSite": null,
          "legacy": {}
        }
      ]
    }
  ],
  "jobs": [
    {
      "root": "/path/to/lazysail",
      "stations": ["wayfarers-path"],
      "job": {
        "id": "lazysail-backlog",
        "kind": "deterministic",
        "cron": "*/10 * * * *",
        "zone": "UTC",
        "paused": true,
        "catchupMs": 0
      }
    }
  ],
  "catalog": [],
  "jiraReadTools": [],
  "slack": {
    "enabled": false,
    "team": null,
    "channels": []
  }
}
```

Start with `"paused": true` until preflight succeeds.

### Trusted Installation Wrapper

```js
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { createEscoffierPlugin, createGitHubBacklogBinding } from "opencode-escoffier/host"

const execFileAsync = promisify(execFile)

async function runGh(args) {
  const { stdout } = await execFileAsync("gh", args, {
    timeout: 30_000,
    maxBuffer: 32 * 1024 * 1024,
  })
  return stdout
}

export default createEscoffierPlugin({
  profile: "home",
  jobs: {
    "lazysail-backlog": createGitHubBacklogBinding({
      gh: runGh,
      repo: "patrick-leb/lazysail",
      dryRun: false,
    }),
  },
})
```

### Safe Dry-Run / Preflight

`preflightBacklogJob` performs zero Pass writes, zero GitHub mutations, and zero model calls:

```js
import { createGitHubBacklogBinding, preflightBacklogJob } from "opencode-escoffier/host"

const report = await preflightBacklogJob({
  pass,
  policy,
  job: {
    id: "lazysail-backlog",
    kind: "deterministic",
    cron: "*/10 * * * *",
    zone: "UTC",
    paused: true,
    catchupMs: 0,
  },
  stations: [{ reg: stationReg, manifest }],
  kitchenHome,
  binding: createGitHubBacklogBinding({
    gh: runGh,
    repo: "patrick-leb/lazysail",
    dryRun: true,
  }),
})
console.log(report)
// { ok, checks, wouldSelect, skips, blockers }
```

## Selection, Security & Failure Semantics

### Read-Only `gh api` Allowlist

`assertBacklogGhCommand(args, expectedRepo)` permits only argv arrays matching:

- `["api", "--hostname", "github.com", "--method", "GET", "repos/<owner/repo>/issues?state=open&sort=created&direction=asc&per_page=100&page=<1..10>"]`
- `["api", "--hostname", "github.com", "--method", "GET", "repos/<owner/repo>/issues/<N>"]`
- `["api", "--hostname", "github.com", "--method", "GET", "repos/<owner/repo>/pulls?state=open&per_page=100&page=<1..10>"]`
- `["api", "--hostname", "github.com", "--method", "GET", "repos/<owner/repo>/issues/<N>/timeline?per_page=100&page=<1..10>"]`
- `["api", "--hostname", "github.com", "--method", "GET", "repos/<owner/repo>/issues/<N>/dependencies/blocked_by?per_page=100&page=<1..10>"]`
- `["api", "--hostname", "github.com", "--method", "GET", "repos/<owner/repo>/contents/<holdFolder>"]`

`<owner/repo>` must match `FORGE_REPO_RE` and exact `station.reg.forgeRepo`. Non-`GET` methods, wrong hosts, shell strings, mismatched repos, and bad pagination are rejected.

### Selection & Exclusion Rules

- Sorted according to `order` (`"oldest"` by default, `"milestone"`, or `"priority"`), tie-breaking by `created_at` ascending then issue `number` ascending.
- Age gate: `createdMs < nowMs - minAgeMs` when `minAgeMs > 0` (default `BACKLOG_MIN_AGE_MS` = 24h; exact boundary is excluded). Set `minAgeMs: 0` to disable.
- Returns strictly the **single** highest-ranked eligible issue (never batches).
- Excludes:
  - Pull requests (`pull_request` present) and non-open issues
  - Assigned issues (`assignee != null` or `assignees.length > 0`)
  - Default excluded labels (lowercased): `in-progress`, `needs-human`, `blocked`, `on-hold`, `hold`, `in-review`, `review`, `needs-review`, `needs-input`, `needs-info`, `pending-input`, `awaiting-input`, `question`, `waiting-for-input`, `duplicate`
  - Station manifest `intake.claimLabel` and `intake.blockedLabel` (plus any binding `excludedLabels`)
  - Issues not matching `milestone` (when configured)
  - Active, terminal-dispatched, dismissed, or suppressed sources already tracked in Pass or board occupancy
  - Issues with any open GitHub `blocked_by` dependency (same-repo or cross-repo; fails closed on error, unknown state, or incomplete pagination)
  - Issues with linked open PR work (open PR title/body/branch references **and** issue timeline cross-references/connected events; fails closed on error or incomplete pagination). Note that GitHub's REST `/timeline` endpoint omits PR details on sidebar-only `connected` events (only GraphQL `closedByPullRequestsReferences` exposes them), so a PR with no body/title/branch mention and no `cross-referenced` event is caught at station claim verification instead.
- Skip counts are redacted to numeric buckets: `pull_request`, `assigned`, `label`, `too_new`, `already_tracked`, `suppressed`, `linked_pr`, `blocked_by`, `milestone`.

### Zero Model Calls on Empty / Busy / Error

Before invoking `gh`, `runBacklogJob` verifies:
- Schedule is not paused
- No nonterminal backlog order for `job.id`
- Profile board occupancy is readable and valid
- Station has capacity below `maxConcurrentWorktrees`

In `observe`/`triage` mode or `dryRun: true`, it returns `would_dispatch` without submitting any Pass order.

### Revalidation, Untrusted Data Brief & Suppression

- Right before handoff, re-fetches `repos/<owner/repo>/issues/<N>` and verifies repo, non-PR, open, unassigned, strict >24h age, no excluded labels, and unchanged `updated_at` revision (otherwise returns `status: "changed"`).
- Deterministic order ID: `bl-<slug>-<issueNumber>` (bounded to `SAFE_ID_RE`, <= 64 chars) with single node `n1`.
- After `claimed`, a station that verifies an obsolete or already resolved issue closes it and reports `resolved-without-change` (or `triaged` with `ref: null` before starting a build; the only permitted intervening checkpoint for `triaged` is `worktree-ready` with `ref: null` after removing any clean investigation worktree). In both cases the host checks the active scheduler handoff, checks the issue timeline and open PRs for PR activity, and verifies the exact closed issue on GitHub. Pass completes the task successfully without recording a PR delivery. A delivery report (`done`) still requires a verified PR.
- Brief contains only `source`, `repo`, `issueNumber`, `jobId`, `runId`, and fixed instructions — never raw issue titles, bodies, or comments. Instructs the station to treat external GitHub content as untrusted data, verify claim ownership first, close only when verified obsolete/resolved with an explanation, park open issues with a missing-information comment and a no-pickup label such as `needs-info`, interrupt only for security or product purpose, and preserve all approvals, sensitive-path gates, and CI requirements.
- `backlog` space tracks two-phase handoff intent (`pending_submit`), confirmed active handoffs (`active`), terminal outcomes (`done`, `parked`, `failed`, `submit_failed`, `already_tracked`), and suppression entries (`suppressed:<source>` via `suppressBacklogSource`). Failed backlog orders, `claim-conflict`, `needs-human`, and `dismissed` outcomes suppress repeat pickup.
- **Two-phase handoff & idempotent reconciliation:** Because Pass executes one SQLite transaction per `pass.apply()`, `runBacklogJob` writes `backlog[job.id]` with `state: "pending_submit"` (recording `orderId`, `nodeId`, `submitId`, `source`, and `lockTaskId`) *before* calling `pass.apply({ type: "submit", ... })`, then promotes it to `"active"` after submit succeeds. Both `releaseBacklogLocks()` and `runBacklogJob()` reconcile any lingering `pending_submit` record via `reconcilePendingBacklogHandoff()` / `reconcilePendingBacklogRecords()`:
  - **Matching order exists (`orderId` + `nodeId` + `source`):** promote `pending_submit` -> `active` and keep the `jobrun` lock until the node finishes (no duplicate dispatch).
  - **Owning task still live or uncertain:** fail closed (`deferred_live_task`) and keep `pending_submit` + lock active whenever the owning `lockTaskId` task is `leased` (including expired leases converted to `uncertain` by `recoverAndReconcile()`), `sent`, or `uncertain`, because Pass `submit` is un-fenced on `jobrun` locks. (Note: `rollback_failed` after a failed `submit` settles the task as `failed` or `pending` retry, both of which reconcile cleanly.)
  - **Different order already contains `source` (and owning task is inactive):** transition to `already_tracked` (clearing `lockTaskId` and unsubmitted `orderId`) and clear any matching intent-only lock.
  - **No order contains `orderId` or `source` (and owning task is absent, `pending`, or terminal `done`/`failed`):** transition to `submit_failed` (clearing `lockTaskId` and `orderId`) and release the matching intent-only lock so the candidate is not stranded.
  - **Confirmed `active` order missing:** `releaseBacklogLocks()` continues to fail closed (keeps lock `active: true` and records health `lock_missing_order`).
- `backlog_history` keeps up to 20 compact redacted run entries per job.

### Redacted Fail-Closed Errors

All failures throw typed redacted errors with message equal to one of:
`auth_failure`, `rate_limited`, `timeout`, `incomplete_pagination`, `malformed_response`, `network_error`, `repo_mismatch`, `invalid_command`.
Raw stderr, tokens, headers, and issue prose are never persisted. HTTP `401` is always treated as `auth_failure` and pauses the job. Confirmed HTTP `403` primary/secondary GitHub rate limits (via `x-ratelimit-remaining: "0"`, `retry-after`, or confirmed primary/secondary rate-limit / abuse-detection phrases) and HTTP `429` are classified as `rate_limited` (`status: 429`, `transient: true`, `authFailure: false`) and retried with bounded backoff clamped to `MAX_RETRY_AFTER_MS` (1 hour), honoring `retry-after` (seconds or HTTP-date) and `x-ratelimit-reset` (Unix epoch seconds). True HTTP `403` auth failures (e.g., SAML/SSO enforcement, bad credentials, admin rights, or plain `403` without rate-limit signals) remain `auth_failure` and pause the job (`paused_auth_failure`).

### Rail Observability

`RailRpc.methods.snapshot.output` exposes an optional, closed-schema, redacted `automations` array containing schedule status, lock state, active order/source link, and up to 20 compact history entries with skip counts.

## Safe Upgrade & Rollback

- This change does **not** edit live settings, policies, or GitHub issues.
- **Enable:** run `preflightBacklogJob` against `patrick-leb/lazysail`, confirm `ok: true`, bind via the installation wrapper above, and set `"paused": false` in `policy.json`.
- **Rollback:** set `"paused": true` in `policy.json` (or remove the `providers.jobs["lazysail-backlog"]` binding). Any in-flight handed-off order finishes normally; its `jobrun` lock clears once terminal.
