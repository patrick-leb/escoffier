# Conversation tools

[Handbook](../README.md) · Version 0.4.0 · Inputs are JSON objects, not shell commands

Head Chef is the conversational entry point at `headRoot`. You are the Executive Chef. The host registers 17 tools, each with a closed input schema: no extra keys or model-supplied approval flags. Results are JSON serialized in the tool's `content` string. Inspect `ok` and, on failure, `code` and `reason` when present. No tool exposes raw ledger commands.

## Read status

**`pass_status`** accepts `{}` or `{"orderId":"o1"}`. Ask “Which stations are waiting, and why?” before requesting new work. The response includes:

| Fields | How to interpret them |
|---|---|
| `profile`, `mode`, `canonicalLocation`, `policyRev`, `rev` | Confirm the expected root and profile. `policyRev` identifies configuration; `rev` tracks ledger changes. |
| `stations` | Each station's `id`, `root`, `limit`, `localActive`, `boundSessionId` and `bindingStatus`. `unbound` is normal before a first handoff. The limit is not the number of free slots. Home Head Chef observe-only registrations appear with `bindingStatus: "observe-only"`, `source: "registered"`, `dispatchable: false` and `limit: 0`. |
| `products` | Summary of policy catalog and Home Head Chef observe-only product entries. |
| `orders` | Each `id` and its nodes: `id`, `station`, `source`, `after`, `state`, `held`. A terminal node can still occupy a slot. |
| `tasks` | `id`, `kind`, `target`, `state`, `due`, `attempt`. A `sent` prompt is not a completed report. |
| `pendingDecisions` | `id`, `action`, `reason`, `digest`, `expiresAt`. An opaque Slack escalation can have a reason but no digest or expiry. It is not a dispatch proposal. |
| `integrations` | `memory`, `slack`, `jiraAgent`. These describe configuration or local availability, not verified provider connectivity. |

The order filter narrows orders and tasks, not the station or pending-decision lists. Status omits raw briefs and report summaries but includes local paths and identifiers. Redact before sharing. A policy failure can yield `disabled: true` if the tool is reachable; do not assume a failed registration exposes a working diagnostic agent.

**`pass_briefing`** accepts `{}`. It returns `profile`, a `briefing` string and `sources` notes. It formats current Pass data rather than polling every provider. Unknown capacity or stale source information is not evidence of a quiet queue. For a read-only visual board in OpenCode Desktop or Terminal (`/rail` and sidebar), see [The Rail](rail.md).

## Register a project

**`pass_register_project`** registers a local Git repository as persistent observe-only metadata on Home Head Chef (Home profile at `headRoot` only). Ask Home Head Chef in plain language with an explicit absolute path and product name, for example:

> Add the repo `/path/to/demo` as a product called Harbor Lights

If you omit the explicit absolute path or product name (for example, saying "add this repo"), Head Chef asks for them rather than guessing.

- **Inputs (closed object, no extra keys):** Required `path` (explicit absolute path to an existing local Git repository root, without symlinks or overlap with `headRoot`, kitchen home, policy locations, or existing registrations, and with an unambiguous `github.com` remote) and `product` (display name up to 64 characters; apostrophes and punctuation are preserved). Optional `station` (safe ID slug) and `area` (safe ID slug; defaults to `main`).
- **Confirmation:** Requires per-request native approval via the forced-ask `escoffier_register_project` permission prompt—choose **Allow once** only for the matching product, path, station, and short digest. Auto-allow and saved approvals are rejected. When permission hooks are unavailable, the host falls back to an interactive confirmation form bound to the same metadata and digest (never after a permission rejection).
- **Result and live refresh:** Returns `ok`, `registered`, `alreadyRegistered`, `mode` (`"observe"`), `dispatchable` (`false`), `digest`, `entry`, and `nextAction` (identical existing registrations return `alreadyRegistered: true` without re-prompting). Without restarting, check [`pass_status`](#read-status) (`stations` and `products`) and the **Stations** view in [The Rail](rail.md#live-stations) on the next refresh to confirm the entry appears.
- **Limits:** Home Head Chef only (rejected on Work and non-HQ locations). Stores persistent local observe-only metadata. It never grants permissions, enables automatic dispatch, creates bindings, jobs or plans, runs shell commands, or edits the target repository. `pass_plan` can preview a routed observe-only entry, but blocks dispatch (`observe_only_registration_cannot_dispatch`) until that station is added to private policy with a station manifest.

## Plan before dispatch

**`pass_plan`** accepts one of two practical forms. Use one at a time. An explicit `order` takes precedence over routing fields.

```json
{
  "order": {
    "id": "o1",
    "nodes": [{
      "id": "n1",
      "station": "demo",
      "source": "direct:o1:n1",
      "after": [],
      "brief": "Investigate the empty cart in the demo app. Report only."
    }]
  }
}
```

Each node's source sets its **mode**:

| Source | Mode | Finishes with |
|---|---|---|
| `direct:<orderId>:<nodeId>` | Report only. No file changes, no worktree. | A written summary |
| `build:<orderId>:<nodeId>` | Changes code in an isolated worktree. Home only. | An open pull request, checked by the host |

A build's source must name its own order and node, and `<orderId>-<nodeId>` must fit in 64 characters.

The order contains `id` and 1–64 nodes. Each node requires all five fields shown. Use unique [safe IDs](configuration.md#private-policy-fields), registered stations, a nonblank brief of at most 2,000 characters and unique source strings up to 200 characters. `after` lists distinct node IDs within this order. No cycles, unknown predecessors or self-links. Use short order IDs: generated proposal IDs also have a 64-character dispatch limit.

For a registered [Orchard catalog](orchard.md), the equivalent routing form is:

```json
{
  "product": "Orchard",
  "areas": ["Core", "Market", "Website"],
  "orderId": "release1",
  "brief": "Review compatibility and report findings only.",
  "mode": "report"
}
```

`product`, nonempty `areas`, `orderId` and `mode` (`build` or `report`) are needed for routing. `brief` is optional; the default uses the product and area names. The host assigns `n1`, `n2`, …, derives `after` from direct edges and creates `build:` or `direct:` sources to match `mode`. **Direct sources are report-only.** Do not use them to authorize code delivery. Tracker sources have the form `github:owner/repo#42` or `jira:site.example:CART-42` and need separate ownership and delivery evidence.

A build is `done` only when the host reads its pull request through `gh` and finds the station's repository and base branch, the reported head commit, passing CI and an internal review of that commit. The station is told never to merge; that is an instruction, not a technical block, so use branch protection if you need one. Merging stays with you, including any sensitive files. A later node starts when an earlier build's pull request is ready, **not when it is merged**. The slot is held until the station removes its worktree. The OpenCode server's environment needs a signed-in `gh`; without it, completion returns `forge_observation_unavailable`.

Planning stores a pending proposal, not a dispatch. The result includes `proposalId`, `digest`, `orderId`, `stations`, `modes`, `expiresAt` and `nextAction`. A blocked route needs clarification, not a larger order guessed by the model.

**`pass_dispatch`** requires `{"proposalId":"<returned proposal ID>"}`; substitute the exact ID in the originating Head session. The default lifetime is five minutes from proposal creation.

**By default there is no separate approval prompt.** The host checks the proposal, consumes it once and submits the order. The steps below apply only when the operator installs a `verifyConsent` wrapper:

1. Where native permission hooks are available, choose **Allow once** only for the matching `escoffier_consent` request. `--auto`, silent grants and “always allow” do not satisfy this guard.
2. Leave the form open. Review the **full proposal** independently. With the [signed verifier](approvals.md), deposit the signature for this session and form **before answering**.
3. In the matching form, explicitly set `approve` to true and enter the displayed **first 12 hexadecimal characters** of the digest or the entire 64-character digest in `digest`. No approval is preselected. Matching ignores case and surrounding whitespace, not an arbitrary prefix length. The verifier must then return literal `true`.

Reject or cancel if the scope differs. In both cases the host checks session, actor, proposal digest, loaded policy revision and expiry before consuming a decision once. A stale proposal needs a new plan. A digest identifies the proposal, **not the person responding**. See [the local client trust boundary](safety.md#an-order-is-not-an-approval).

After consuming the proposal, the host submits the order and returns `admitted` and `blocked` entries from an admission pass. Match them by order and node ID. A node waiting for prerequisites may be in neither list. Dispatch loads the station's project if needed and wakes its worker right away. The worker checks the queue asynchronously; the default tick interval is 15 seconds and lease duration is 60 seconds. Follow [the task and node states](recovery.md#read-a-dispatch-record), not the presence of a consumed proposal alone.

## Manage a schedule

**`pass_schedule`** requires `{"jobId":"morning","action":"pause"}`. Valid actions: `pause`, `resume`, `run`. The job must be registered. This tool creates its own proposal and follows the same rule: no separate prompt by default, and independent consent, even for pause, when `verifyConsent` is installed. Pause and resume return `paused` and `cursor`; a manual run returns `taskId` and `runId` without changing the regular cadence. A paused job does not execute even a queued manual task. If you cannot obtain approval and need to stop execution, [unload the plugin](install.md#uninstall). See [clock behavior](recipes.md#plan-a-morning-briefing).

## Manage kitchen settings

**`pass_settings`** accepts `{"action":"get"}` (read-only, no consent required) or `{"action":"apply","changes":{...}}` (no separate prompt by default; verified consent when `verifyConsent` is installed). Supported `changes` scopes: `models` (validated `providerID/modelID[#variant]` overrides stored in owner-only `settings.json`), `policy` (`mode`, `memory`), `rail`, `compaction`, `catalog`, `jobs`, and `station` (`{id, patch: {maxConcurrentWorktrees}}`). Writes are atomic (`0600`) and reload `state.policy` so `policyRev` stays coherent.

## Report to the station or Head

These are restricted agent tools, not buttons for the operator. The examples show format only; they cannot create a valid binding.

**`pass_report`** requires a bound `chef-de-partie` session for the target dispatch:

```json
{"taskId":"dispatch:o1:n1","outcome":"done","summary":"Investigation complete. No edits.","ref":null}
```

The station must be active locally. The host rechecks the ready binding, live root, profile, agent, session and held `reserved` node. Only `leased`, `sent` and `uncertain` tasks can report. A `pending` task, a terminal delivery or a repeated latest checkpoint is rejected. A terminal report before `sent` is recorded for reconciliation, not permission to send the prompt again.

All fields are required. `summary` is cleaned and limited to 1,000 characters. `outcome` is `claimed`, `claim-conflict`, `worktree-ready`, `pr-open`, `done` or `failed`. For tracker delivery, `pr-open` and `done` require `ref` with `forge` (`github` or `gitlab`), `repo` (1–200 characters), positive integer `number`, `base` (1–128 characters) and `head` (7–64 hexadecimal characters). Use `null` when no ref applies. Ownership and merge verification require injected evidence; a reported checkpoint alone does not prove either. `finished: false` can mean a checkpoint or an early terminal report awaiting reconciliation.

**`pass_intake_report`** requires the bound Work `aboyeur-jira` session and an active local agent run:

```json
{
  "jobId": "billing",
  "runId": "billing:1767618000000",
  "items": [{
    "source": "jira:jira.example.invalid:CART-42",
    "provider": "jira",
    "revision": "v3",
    "eligible": true
  }]
}
```

All fields are required. Use the assigned `jobId`, exact `runId` (1–160 ASCII letters, digits, colon, underscore or hyphen), at most 100 unique items from the approved site, a `revision` of 1–128 ASCII letters, digits or `_.:+-`, and boolean eligibility. A verified report records candidate decisions and releases the run lock, **not Jira claims**. Do not infer assignment from a candidate action called `reserve`.

## Diagnostics and operating manual

All eight tools below are read-only, redacted, bounded, and restricted to `head-chef`. See [Diagnostics and operating manual](diagnostics.md) for state taxonomy, lifecycle guidance, and known gaps.

| Tool | Inputs (closed object, no extra keys) | Returns |
|---|---|---|
| `pass_version` | `{}` | Package `version`, `passSchemaVersion`, `policyVersion`, `guiContract`, `nodeVersion`, `profile`, `policyRev`, `policyState`, `docsVersion`, `docsDigest`, `hostCompat`, and `capabilities`. |
| `pass_doctor` | Optional `refreshMemory` (boolean), `stationId` (safe ID validated against policy). | `overall` (`healthy \| degraded \| unavailable \| disabled`), `checks` (policy, ledger, settings, agents, consent, memory, Jira, Slack, stations/bindings, orders/pickup, schedules), `summary`, and `recoveryDocs`. |
| `pass_logs` | Optional `level` (`debug \| info \| warn \| error`), `component` (string), `sinceSeq` (integer ≥ 0), `search` (string), `limit` (integer 1–100, default 50). | Redacted in-memory ring-buffer `entries`, `totalBuffered`, `droppedCount`, `nextSeq`, and `truncated`. |
| `pass_memory_status` | Optional `refresh` (boolean). | Memory `state` (`disabled \| enabled \| degraded \| unavailable \| unknown`), `legacyHealth`, `configured`, `backend`, sanitized `endpoint`, `timeoutMs`, `latencyMs`, `httpStatus`, `checkedAt`, `reason`, `searchAdapterAvailable`, `recovery`, and `docRef`. |
| `pass_memory_search` | Required `query` (string, max 200 chars). Optional `product` (catalog name), `stationId` (registered station ID), `limit` (integer 1–20, default 10). | Policy-scoped, read-only keyword matches (or `code: "unavailable"` when no read-only `deps.searchMemory` adapter is wired). |
| `pass_explain` | Required `subject` (`order \| station \| decision \| memory \| consent \| binding \| job`). Optional `id`, `orderId`, `nodeId`. | Evidence, plain-language `explanation`, actionable `recovery`, and verified `docRef` (`docId`, `anchor`). |
| `pass_trace` | Optional `orderId`, `taskId`, `stationId`, `jobId`, `sinceRev` (integer ≥ 0), `limit` (integer 1–100, default 50). | Bounded, redacted timeline of `events`, `tasks`, `deliveries`, `decisions`, and `health`. |
| `pass_docs` | Required `action` (`list \| search \| get`). Optional `query`, `docId`, `anchor`, `limit` (1–20), `maxChars` (200–8000). | Version-matched allowlisted manual listing, search hits, or section content (`version`, `docsDigest`). |

**Next:** [Check agent isolation](safety.md) · [Review configuration defaults](configuration.md#project-options) · [Diagnostics guide](diagnostics.md)
