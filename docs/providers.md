# Bind a provider without giving the model credentials

[Handbook](../README.md) · Trusted installation code · Tested with fake providers

The default plugin has no external provider bindings, apart from read-only `gh` calls that check a pull request when a station reports a delivery done. To customize it, an operator can supply a **wrapper**: a small server plugin that imports `createEscoffierPlugin` from `opencode-escoffier/host` and exports its result. The factory connects specific jobs to functions you control. The model cannot install functions through configuration.

**Start with fake data.** From the repository root, after [installing local dependencies](install.md#1-prepare-the-package), run:

```sh
node --test test/integration/providers.test.mjs
```

The tests use real worker and Pass code with simulated OpenCode sessions and provider calls. They cover signed consent, scoped Jira registration, read-only jobs, briefing delivery, profile narrowing, authentication failures, paused runs and Work Slack teardown. They do not authenticate a provider or send real messages.

## A Home reader with no network

Keep the wrapper outside project-controlled directories. Use a trusted local ESM package with `"type": "module"` and `"exports": {".": "./index.js"}` in its `package.json`. Install the reviewed local Escoffier package as a dependency there, for example with `npm install --ignore-scripts --install-links /opt/escoffier` from the wrapper directory. Replace the path with your trusted checkout. Inspect the resulting lockfile. This is not a public registry installation of Escoffier.

Use this `index.js` to simulate a single Home issue. It returns fixed data and refuses requests outside the demo search. It never runs `gh`.

```js
import { createEscoffierPlugin } from "opencode-escoffier/host"

export default createEscoffierPlugin({
  profile: "home",
  jobs: {
    issues: {
      handler: "github",
      gh(argv) {
        if (!argv.includes("GET") || !argv.includes("search/issues") ||
            !argv.some(arg => arg.startsWith("q=repo:example/demo "))) {
          throw new Error("Unexpected demo request")
        }
        return {
          incomplete_results: false,
          total_count: 1,
          items: [{
            repository_url: "https://api.github.com/repos/example/demo",
            number: 7, state: "open", assignee: null, assignees: [],
            labels: [{ name: "chef-ready" }], updated_at: "v1"
          }]
        }
      }
    }
  }
})
```

To stage this example in a **disposable** [Home sandbox](install.md#home-manifest):

1. Replace the plugin's `package` path with the wrapper directory. Load only one copy: both exports use ID `escoffier`. Keep the other Home settings, including `mode: "observe"`.
2. Add the following `intake` object to the station manifest:

```json
{
  "provider": "github-issues",
  "query": "is:issue is:open label:chef-ready -label:in-progress -label:needs-human",
  "claimLabel": "in-progress",
  "blockedLabel": "needs-human"
}
```

3. Replace the private policy's empty `jobs` array with the array below, substituting the same canonical root used for the station. For project `options.jobs`, select just the **inner** job object in an array, or omit that option to inherit the approved list. An explicit `[]` still disables all jobs.

```json
[
  {
    "root": "/srv/demo",
    "stations": ["demo"],
    "job": {
      "id": "issues",
      "kind": "deterministic",
      "cron": "0 8 * * 1-5",
      "zone": "America/Toronto",
      "paused": true,
      "catchupMs": 0
    }
  }
]
```

The example starts **paused** and has no independent verifier. No calls should occur while paused, even with a queued manual task. `pass_schedule` therefore resumes a job without a separate approval prompt; add [signed consent](approvals.md) to the same wrapper to require one. A permitted run after resume should record `github:example/demo#7` as an observation without a revision or issue text. That is a `candidate` record, not an order or a field in `pass_status`. Use the automated tests above to inspect this behavior without a live approval session.

## What a binding can do

`createEscoffierPlugin({profile, jobs, headSessionID, slack, verifyConsent, verifyJiraScope})` requires a pinned `home` or `work` profile when passed a provider object. The other fields enable separate capabilities. Use own properties for the verifier callbacks. `jobs` maps exact policy job IDs to one of the bindings below. The effective profile must match, the job must be deterministic and local, and **every** station in its registration must be active at that location. The default export, a missing binding or a narrowed scope cannot lease that deterministic job.

| Binding | Operator supplies | Result and limits |
|---|---|---|
| `{handler:"github", gh}` | Home only. `gh(argv)` returns parsed search JSON for the exact registered repo and labels. Use fixed arguments, never shell interpolation. | Records eligible IDs in `observe`; `triage` and `auto` propose only. No claim, comment or assignment. |
| `{handler:"forge", forgeRead}` | `forgeRead(ref)` returns independent normalized evidence for matching `pr-open` records. | Counts recommended actions. No review attestation, task completion or merge. |
| `{handler:"drift", targets, policies, readMergedChanges}` | Scoped upstream history plus [validated impact rules](orchard.md#customize-the-rules). | Persists evidence and follow-up candidates. No automatic dispatch. |
| `{handler:"briefing"}` | Top-level `headSessionID` for an existing Head root at `headRoot`. | Queues a station-scoped briefing after checking the current session. A queue receipt is not a human acknowledgment. |
| `{handler:"weekly-retro", readEvidence}` | [Home kitchen only](#weekly-retro-report-only). Trusted read-only evidence adapter. | A passive Head Chef report in the job result. No agent prompt. |

Functions may return values or promises. A forge `ref` is `{forge,repo,number,base,head}`. Return exactly those independently observed fields plus `{state,mergeSha,files,ci,approvals,unresolved,mergeable,complete}`. Use `open`, `closed` or `merged`; CI is `passed`, `failed`, `pending` or `unknown`. Counts are nonnegative integers. Never manufacture a matching ref from untrusted input or mark partial reads complete.

Throw on transport failure, with numeric `status` or `code` where available. For read handlers, `401`, non-rate-limit `403`, or `authFailure:true` pauses the job. Confirmed GitHub primary/secondary rate limits (including `403` with `x-ratelimit-remaining: 0`, `retry-after`, or confirmed rate-limit / abuse-detection text) and confirmed transient reads (`429`, `502`, `503`, `504` or `transient:true`) can retry after 30, 120 and 480 seconds, respecting longer `retryAfterMs`, `retry-after`, or `x-ratelimit-reset` clamped to 1 hour (`MAX_RETRY_AFTER_MS`). Other failures stop the run. The wrapper suppresses raw error messages. A lower-level custom handler returning `{ok:false}` fails rather than advancing `lastSuccess`. Do not treat a missing handler, failed read or queued briefing as evidence that the source is current.

`providers` is **not** a valid project option. Claim, memory and delivery verifiers are not factory ports; the factory includes a read-only [GitHub claim check](#check-a-github-claim) for Home. When installed, independent consent authorizes new dispatches and tool-driven schedule changes, not the execution of each already enabled job. Start jobs paused; withdrawing a verifier alone does not pause existing jobs.

## Weekly retro (report only)

Leave the portable declaration paused. After review, install a trusted wrapper as above, preserving existing bindings and consent checks:

```js
import { createEscoffierPlugin } from "opencode-escoffier/host"
import { readEvidence } from "./approved-home-reader.js"

export default createEscoffierPlugin({
  profile: "home",
  jobs: { "weekly-retro": { handler: "weekly-retro", readEvidence } }
})
```

**Required local adapter, not bundled:** `readEvidence({repos,since,until})` must independently verify current permission for Home telemetry, both GitHub repositories (`patrick-leb/kitchen`, `patrick-leb/escoffier`), reviewer records and both knowledge stores. Give it only bounded, timed, read-only access. Check every open issue and PR, plus all updated in the last 35 days (UTC milliseconds), including closed and merged items. Follow pagination. Never treat gaps, stale snapshots, ambiguous matches or truncated reads as complete. Throw on failure (`status:403` for denied access), or return the following normalized object:

- `authorized:true`, `complete:true`, and `coverage` with **all** of `openIssues`, `recentIssuesIncludingClosed`, `openPRs`, `recentPRsIncludingClosed`, `cookReviewer`, `kitchenMemory`, `passKnowledge` set to `true` for that request.
- `items` (max 500 relevant records): `{repo,number,kind:"issue"|"pr",state:"open"|"closed",matches,cookReviewer}`. Map merged to closed. `matches` lists verified duplicates by scorecard flag (`silentFailures`, `reviewChurn`, `efficiencyOutliers`), finding code or knowledge fingerprint. For PRs, `cookReviewer` lists exact, authenticated `cook-reviewer` findings: `missing-regression-test`, `unchecked-permissions`, `private-log-output`. Use one code per identical finding, not fuzzy categories or claims in PR text. Both arrays allow up to ten codes; use `[]` for none.
- `knowledge` (max 50): `{source:"kitchen-memory"|"pass_knowledge",fingerprint,reason:"stale"|"contradicted"}`. Use a stable 16-character lowercase hex digest per verified pruning candidate. Supply high-impact items first. Never return private logs, prompts, note text or forge bodies.

The handler uses #41's `collectScorecard` (7 days vs preceding 28) with Home defaults. Check `OPENCODE_KITCHEN_HOME` and `XDG_DATA_HOME` point to the approved Home data. It disables ambient `gh` discovery in favor of the scoped reader. Database warnings omit paths and suppress recommendations. The report prioritizes one-line cook prompt proposals (same finding on three distinct PRs in one repo), pruning proposals, then flagged gaps. Existing matches get links instead of new drafts. Three items total, not three per category.

1. Confirm the active local `kitchen` station uses `patrick-leb/kitchen` on GitHub. Read `pass_settings` with `{"action":"get"}`. Preserve **all** existing jobs. Append this entry to the full `changes.jobs` array in `{"action":"apply","changes":{"jobs":[...]}}`, substituting the canonical registered root:

```json
{
  "root": "/absolute/kitchen/root",
  "stations": ["kitchen"],
  "job": {"id":"weekly-retro","kind":"deterministic","cron":"0 15 * * 5","zone":"America/Toronto","paused":true,"catchupMs":3600000}
}
```

2. Omit project `options.jobs` or include the exact inner job. Do not configure backlog or `dryRun`. Restart the server. Verify paused status, including any pre-existing schedule override. Only after separate operator approval, use `pass_schedule` with `{"jobId":"weekly-retro","action":"resume"}`. Use `pause` to stop. Install a signed verifier before registration if independent approval must be enforced.
3. Read the latest successful report locally for Head Chef with `sqlite3 -readonly` on the Home `pass.sqlite`. Check the latest attempt separately: a newer pending or failed run means the report may be out of date.

```sql
SELECT json_extract(body,'$.due') AS due, json_extract(body,'$.result') AS report FROM tasks
WHERE json_extract(body,'$.kind')='job' AND json_extract(body,'$.target')='weekly-retro'
  AND json_extract(body,'$.state')='done'
  AND json_type(body,'$.result.briefing')='text' AND length(trim(json_extract(body,'$.result.briefing'))) > 0
ORDER BY due DESC, rowid DESC LIMIT 1;

SELECT json_extract(body,'$.due') AS due, json_extract(body,'$.state') AS state,
       json_extract(body,'$.result.reason') AS reason FROM tasks
WHERE json_extract(body,'$.kind')='job' AND json_extract(body,'$.target')='weekly-retro'
ORDER BY due DESC, rowid DESC LIMIT 1;
```

Only normal scheduler bookkeeping and the sanitized task result persist. No session, Slack, build, order, issue, PR, merge, file, prompt or knowledge action follows. A selected issue draft needs a separate consented admin filing outside this job.

## Check a GitHub claim

A Home station claims an issue by adding its manifest's `intake.claimLabel`. When it reports `claimed`, the host reads that issue through the signed-in `gh` and accepts only if the issue:

- is open, is not a pull request and still belongs to the station's `forgeRepo`;
- carries `claimLabel` and does not carry `blockedLabel` (letter case is ignored);
- is unassigned, or is assigned to the signed-in `gh` user. Claiming does not assign anyone.

A failed or incomplete read is a refusal. The check only runs `gh api` GET requests from a fixed allowlist; it never edits the issue. It proves the label is present, **not who added it**, so keep other tools from using the same label.

A lower-level host that calls `start` with its own `verifyClaim({source, stationReg, manifest})` replaces this check for every tracker source. No Jira claim check is bundled, so Jira orders are refused at planning without one.

## Verify one Work Jira scope

**No generic Jira verifier is bundled.** Only a Work agent may read Jira through approved MCP tools. The wrapper's `verifyJiraScope` must assess your particular site's capabilities, not call Jira REST, run a shell command or trust a tool name. If independent evidence of enforcement is unavailable, leave Jira disabled.

1. Use an isolated Work installation. Register exactly one active station per local agent job. All those jobs at this location must name the **same station**: the shared `aboyeur-jira` agent must not accumulate unrelated scopes. Keep distinct sites or query boundaries in separate installations.
2. Use `intake: {provider:"jira-mcp", mcpServer:"jira", jql:"project = DEMO"}` only as an illustration. Replace the query with your approved read-only scope. Pin the station's `jiraSite`, root and repository in operator policy. Set `jiraReadTools` to exact vetted actions, for example `["jira_search_issues"]` only if that actual action passed assessment. Register a `kind:"agent"` job. Do not put it in the deterministic `jobs` handler map.
3. Have the site administrator validate server identity, authenticated account, tenant, exact tool schemas, permitted fields, read-only grants and **server-side** restrictions to the approved query. Test negative cases outside the tenant, project and JQL. A tool that accepts unrestricted JQL, arbitrary URLs or writes is not eligible. Check that changing a manifest cannot widen the independently approved scope.
4. Supply `verifyJiraScope(request)` in the trusted Work wrapper. It receives `{profile,jobId,runId,root,tools,jql,mcpServer,station,stations}`, with `station={id,root,jiraSite,forgeRepo,intake}` and a single-element `stations` array. Compare every field to trusted enrollment data and current capability evidence. Reject missing, expired or revoked evidence and any mismatch. Repeated checks must be safe and read-only.
5. Require **literal `true`** at registration (`runId: "registration"`) for each local agent job and again on every run with its assigned run ID. The worker checks before binding and again before queuing. Missing verification, exceptions, false or `{verified:true}` do not grant access. A registration failure prevents the discovery grant; a failed run check blocks the prompt. Inspect health, correct the trusted scope and reload rather than widening permissions.

The verifier is a site-specific trust decision, not an editable allowlist comparison. No candidate report, Jira scope assertion or signed schedule change authorizes claiming an issue. See [the report boundary](safety.md#work-discovery-is-not-a-claim).

## Persist a missed merge

The [Orchard example](orchard.md#find-the-missed-merge) runs a pure poll in memory. The `drift` binding takes the same `targets`, `policies` and `readMergedChanges(target, watermark)` callback. It checks each target's station, repo, forge and base against the job and manifest, and checks both ends of each rule against the catalog. Every policy needs a target and every target a policy.

Return `{forge,repo,base,headSha,watermarkAncestry,changes,complete}`. Use `none` for a first read, `same` or `ancestor` for verified continuity, `unknown` for missing evidence and `diverged` for rewritten history. Each change supplies `{source,number,mergeSha,files,complete}` with optional `head` and `mergedAt` in UTC milliseconds. Source is `pr`, `mr` or `direct-commit`; use null where a change lacks a request number or merge receipt. Never conceal a truncated page.

Include **both old and new paths** for GitHub and GitLab renames so a move out of a watched area still triggers review. For a changed GitLab tip, the reader first compares tip → prior watermark. A complete reverse comparison with no commits supports continuity; reverse commits indicate divergence. The forward comparison must also be complete and include the tip. Timeouts, truncation or missing proof mean unknown ancestry, not a clean scan.

1. The job reads the last position and outstanding obligations from The Pass. It uses known delivery receipts and verified dispositions when available.
2. It writes a version-checked `drift` record keyed by job ID and a digest of the targets and normalized rules. It preserves verified resolutions and open items across retries. Health is recorded separately. Changing the rule set or target order can start a new key: reconcile the old obligations before switching.
3. Each open item can produce a deterministic `candidate` with a `prop-drift-…` ID, `suggestedOrder`, `requiresHumanConsent: true` and `autoApproved: false`. A degraded poll can still save findings before the run fails. The last confirmed SHA can coexist with `degraded: true` and `lastErrorAt`. A successful check must be newer than the error to clear it. Recheck current obligations and source health; an old candidate is not proof that work is still needed.
4. **A candidate ID is not a dispatch credential.** Review evidence, then present the suggested report-only order to Head Chef through `pass_plan`. Only the resulting fresh proposal can be dispatched, after [independent consent](approvals.md) if a verifier is installed. There is no automatic downstream assignment, delivery, waiver or slot release.

## Work Slack enrollment

**Off by default. Never read DMs, group DMs, private channels, shared channels or unapproved public channels.** If a transport cannot enforce that boundary before content delivery and across visibility changes, do not enroll it. The factory supplies no Slack client or credentials.

Enrollment requires all of the following:

1. A Work-only wrapper with `profile: "work"` and a trusted `headSessionID`. The session must still be a `head-chef` root at the registered Head location. Use its ID, not its title.
2. Operator approval of one team and an explicit list of public channel IDs. For example, a private policy allowing fictional `T123` with `C123` and `C456` may be narrowed by project settings to `C123` alone. Never broaden a subscription to find eligible channels.
3. An independently reviewed `slack` transport with `publicOnly: true` and **all** functions below. The flag is an assertion, not enforcement. Do not subscribe to a full message stream and discard forbidden bodies later.

| Port | Contract |
|---|---|
| `subscribe({team,channels,signal}, receive)` | Subscribe only to approved metadata. Pass exactly `{team,channel,ts,threadTs,bot}` to `receive`; timestamps are Slack strings, `threadTs` may be null. Return an unsubscribe function and honor abort. |
| `metadata(team,channel)` | Return fresh `{team,id,type:"channel",private:false,shared:false}` only for a verified public destination. Called before both read and post. |
| `read(team,channel,ts)` | Retrieve only the authorized message and return `{topic}`. No ambient history, links or attachments. |
| `fact(topic)` | Return null or `{verified,public,lowRisk,approved,text,expires}` from a trusted public fact registry. All four flags must be true and expiry must be in the future. |
| `post(team,channel,threadTs,text)` | Post as the bot in the original thread only. Return `{ts}`. No top-level fallback or impersonation. |

An out-of-scope event is denied before message retrieval. Accepted events reserve an opaque ID before reading. A verified answer uses `Verified update:` and posts to `threadTs` or the original message timestamp. If the answer is uncertain, the host records a pending `slack:<opaque ID>` decision and rechecks the Head session before queuing a reason in OpenCode. No message body, channel ID or timestamp goes into that prompt. If Head switched agents, check pending decisions rather than redirecting the question. Do not replay an uncertain post.

To withdraw access, disable Slack in policy, unload the wrapper and verify subscription teardown. Cleanup aborts callbacks, requests unsubscription and waits for pending work. Revoke any provider access separately. Review [Slack safeguards](safety.md#slack-is-not-a-general-inbox) before any further test.
