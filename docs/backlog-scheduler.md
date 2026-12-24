# Backlog Scheduler (`github-backlog`)

Opt-in deterministic GitHub backlog intake with scoped, atomic Pass handoff for Home stations.
This module does not modify live settings, GitHub issues, or deployments on its own.

## Verified `verify-lazysail-gh-precheck:n1` Fixes

1. **Built-in allowlisted handler (`github-backlog`)** — `src/host/providers.js` now binds `"github-backlog"` alongside `["github", "forge", "drift", "briefing"]`. It fails closed unless `policy.profile === "home"` and `binding.gh` is a function.
2. **Trusted binding & preflight helpers** — `src/host/index.js` exports `createGitHubBacklogBinding` and `preflightBacklogJob` so trusted installation wrappers bind jobs explicitly. `src/index.js` remains unbound by default.
3. **Idle station root wakeup** — `wakeStations()` in `src/host/worker.js` now wakes both stations holding a slot (`n.held`) and idle station roots with an active, unpaused job in `policy.jobs` (reusing the existing `unloadedRoots` dedup guard). Waking loads the plugin so `tickSchedules()` / `pumpJobs()` run without making any model call.
4. **Persistent one-run lock through terminal release** — When a deterministic handler returns `{ keepLock: true, orderId, nodeId, source }`, `executeJobTask()` keeps the `jobrun` lock `active: true` (`state: "awaiting_terminal_release"`). `releaseBacklogLocks()` (invoked inside `tick()` after `releaseVerifiedTerminalHolds()`) clears the lock only when the handed-off node is terminal (`done` or `failed`) **and** `!node.held`, or when the order/node no longer exists (`missing_order`).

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

`<owner/repo>` must match `FORGE_REPO_RE` and exact `station.reg.forgeRepo`. Non-`GET` methods, wrong hosts, shell strings, mismatched repos, and bad pagination are rejected.

### Selection & Exclusion Rules

- Sorted oldest-first by `created_at` ascending (tie-break by issue `number` ascending).
- Strict age gate: `createdMs < nowMs - BACKLOG_MIN_AGE_MS` (strictly more than 24h old; exact 24h boundary is excluded).
- Returns strictly the **single** oldest eligible issue (never batches).
- Excludes:
  - Pull requests (`pull_request` present) and non-open issues
  - Assigned issues (`assignee != null` or `assignees.length > 0`)
  - Default excluded labels (lowercased): `in-progress`, `needs-human`, `blocked`, `on-hold`, `hold`, `in-review`, `review`, `needs-review`, `needs-input`, `needs-info`, `pending-input`, `awaiting-input`, `question`, `waiting-for-input`, `duplicate`
  - Station manifest `intake.claimLabel` and `intake.blockedLabel` (plus any binding `excludedLabels`)
  - Active, terminal-dispatched, dismissed, or suppressed sources already tracked in Pass or board occupancy
  - Issues with linked open PR work (open PR title/body/branch references **and** issue timeline cross-references/connected events; fails closed on error or incomplete pagination). Note that GitHub's REST `/timeline` endpoint omits PR details on sidebar-only `connected` events (only GraphQL `closedByPullRequestsReferences` exposes them), so a PR with no body/title/branch mention and no `cross-referenced` event is caught at station claim verification instead.
- Skip counts are redacted to numeric buckets: `pull_request`, `assigned`, `label`, `too_new`, `already_tracked`, `suppressed`, `linked_pr`.

### Zero Model Calls on Empty / Busy / Error

Before invoking `gh`, `runBacklogJob` verifies:
- Schedule is not paused
- No active/held backlog order for `job.id`
- Profile board occupancy is readable and valid
- Station has capacity below `maxConcurrentWorktrees`

In `observe`/`triage` mode or `dryRun: true`, it returns `would_dispatch` without submitting any Pass order.

### Revalidation, Untrusted Data Brief & Suppression

- Right before handoff, re-fetches `repos/<owner/repo>/issues/<N>` and verifies repo, non-PR, open, unassigned, strict >24h age, no excluded labels, and unchanged `updated_at` revision (otherwise returns `status: "changed"`).
- Deterministic order ID: `bl-<slug>-<issueNumber>` (bounded to `SAFE_ID_RE`, <= 64 chars) with single node `n1`.
- Brief contains only `source`, `repo`, `issueNumber`, `jobId`, `runId`, and fixed instructions — never raw issue titles, bodies, or comments. Instructs the station to treat external GitHub content as untrusted data, verify claim ownership first, close only when verified obsolete/resolved, escalate ambiguity to `needs-human` with suppression, and preserve all approvals, sensitive-path gates, and CI requirements.
- `backlog` space tracks active handoff and suppression entries (`suppressed:<source>` via `suppressBacklogSource`). Failed backlog orders, `claim-conflict`, `needs-human`, and `dismissed` outcomes suppress repeat pickup.
- `backlog_history` keeps up to 20 compact redacted run entries per job.

### Redacted Fail-Closed Errors

All failures throw typed redacted errors with message equal to one of:
`auth_failure`, `rate_limited`, `timeout`, `incomplete_pagination`, `malformed_response`, `network_error`, `repo_mismatch`, `invalid_command`.
Raw stderr, tokens, headers, and issue prose are never persisted. Auth failures (`401`/`403`) pause the job; rate limits (`429`) and transient network/timeout errors back off via the worker retry path.

### Rail Observability

`RailRpc.methods.snapshot.output` exposes an optional, closed-schema, redacted `automations` array containing schedule status, lock state, active order/source link, and up to 20 compact history entries with skip counts.

## Safe Upgrade & Rollback

- This change does **not** edit live settings, policies, or GitHub issues.
- **Enable:** run `preflightBacklogJob` against `patrick-leb/lazysail`, confirm `ok: true`, bind via the installation wrapper above, and set `"paused": false` in `policy.json`.
- **Rollback:** set `"paused": true` in `policy.json` (or remove the `providers.jobs["lazysail-backlog"]` binding). Any in-flight handed-off order finishes or releases normally; its `jobrun` lock clears once terminal and released.
