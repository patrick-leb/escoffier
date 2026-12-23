# Conversation tools

[Handbook](../README.md) · Version 0.4.0 · Inputs are JSON objects, not shell commands

Head Chef is the conversational entry point at `headRoot`. You are the Executive Chef. The host registers seven tools, each with a closed input schema: no extra keys or model-supplied approval flags. Results are JSON serialized in the tool's `content` string. Inspect `ok` and, on failure, `code` and `reason` when present. No tool exposes raw ledger commands. A separate Home Head Chef onboarding tool, `pass_register_project`, is in development (see [Register a project](#register-a-project)).

## Read status

**`pass_status`** accepts `{}` or `{"orderId":"o1"}`. Ask “Which stations are waiting, and why?” before requesting new work. The response includes:

| Fields | How to interpret them |
|---|---|
| `profile`, `mode`, `canonicalLocation`, `policyRev`, `rev` | Confirm the expected root and profile. `policyRev` identifies configuration; `rev` tracks ledger changes. |
| `stations` | Each station's `id`, `root`, `limit`, `localActive`, `boundSessionId` and `bindingStatus`. `unbound` is normal before a first handoff. The limit is not the number of free slots. |
| `orders` | Each `id` and its nodes: `id`, `station`, `source`, `after`, `state`, `held`. A terminal node can still occupy a slot. |
| `tasks` | `id`, `kind`, `target`, `state`, `due`, `attempt`. A `sent` prompt is not a completed report. |
| `pendingDecisions` | `id`, `action`, `reason`, `digest`, `expiresAt`. An opaque Slack escalation can have a reason but no digest or expiry. It is not a dispatch proposal. |
| `integrations` | `memory`, `slack`, `jiraAgent`. These describe configuration or local availability, not verified provider connectivity. |

The order filter narrows orders and tasks, not the station or pending-decision lists. Status omits raw briefs and report summaries but includes local paths and identifiers. Redact before sharing. A policy failure can yield `disabled: true` if the tool is reachable; do not assume a failed registration exposes a working diagnostic agent.

**`pass_briefing`** accepts `{}`. It returns `profile`, a `briefing` string and `sources` notes. It formats current Pass data rather than polling every provider. Unknown capacity or stale source information is not evidence of a quiet queue. For a read-only visual board in OpenCode Desktop or Terminal (`/rail` and sidebar), see [The Rail](rail.md).

## Register a project

*In development.* Home Head Chef conversational onboarding uses **`pass_register_project`** to record a local repository as observe-only metadata. Exact approval prompt text and final input schema are still being developed, so this page does not pin a JSON example yet.

Ask Home Head Chef in plain language, for example:

> Add the repo `/path/to/demo` as a product called Harbor Lights

- **Inputs:** `path` and `product`, plus optional `station` and `area`.
- **Approval:** Review and approve through OpenCode's native approval prompt before the registration is saved.
- **Confirm live refresh:** Without restarting, check [`pass_status`](#read-status) and the **Stations** view in [The Rail](rail.md#live-stations) on the next refresh to confirm the entry appears.
- **Limits:** Home Head Chef only (Home profile at `headRoot`). Registrations store persistent local observe-only metadata. They do not grant permissions, enable automatic dispatch, or edit the target repository.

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

The order contains `id` and 1–64 nodes. Each node requires all five fields shown. Use unique [safe IDs](configuration.md#private-policy-fields), registered stations, a nonblank brief of at most 2,000 characters and unique source strings up to 200 characters. `after` lists distinct node IDs within this order. No cycles, unknown predecessors or self-links. Use short order IDs: generated proposal IDs also have a 64-character dispatch limit.

For a registered [Orchard catalog](orchard.md), the equivalent routing form is:

```json
{
  "product": "Orchard",
  "areas": ["Core", "Market", "Website"],
  "orderId": "release1",
  "brief": "Review compatibility and report findings only."
}
```

`product`, nonempty `areas` and `orderId` are needed for routing. `brief` is optional; the default uses the product and area names. The host assigns `n1`, `n2`, …, derives `after` from direct edges and creates `direct:<orderId>:<nodeId>` sources. **Direct sources are report-only**, including routed orders. Do not use them to authorize code delivery. Tracker sources have the form `github:owner/repo#42` or `jira:site.example:CART-42` and need separate ownership and delivery evidence.

Planning stores a pending proposal, not a dispatch. The result includes `proposalId`, `digest`, `orderId`, `stations`, `expiresAt` and `nextAction`. A blocked route needs clarification, not a larger order guessed by the model.

**`pass_dispatch`** requires `{"proposalId":"<returned proposal ID>"}`; substitute the exact ID in the originating Head session. The default plugin refuses dispatch and schedule changes with `trusted_consent_unavailable` when no independent verifier is installed. The default lifetime is five minutes from proposal creation.

1. Where native permission hooks are available, choose **Allow once** only for the matching `escoffier_consent` request. `--auto`, silent grants and “always allow” do not satisfy this guard.
2. Leave the form open. Review the **full proposal** independently. With the [signed verifier](approvals.md), deposit the signature for this session and form **before answering**.
3. In the matching form, explicitly set `approve` to true and enter the displayed **first 12 hexadecimal characters** of the digest or the entire 64-character digest in `digest`. No approval is preselected. Matching ignores case and surrounding whitespace, not an arbitrary prefix length. The verifier must then return literal `true`.

Reject or cancel if the scope differs. The host checks session, actor, form identity, proposal digest, loaded policy revision and expiry before consuming a decision once. A stale proposal needs a new plan. A digest identifies the proposal, **not the person responding**. See [the local client trust boundary](safety.md#an-order-is-not-an-approval).

After consent, the host submits the order and returns `admitted` and `blocked` entries from an admission pass. Match them by order and node ID. A node waiting for prerequisites may be in neither list. The worker checks the queue asynchronously; the default tick interval is 15 seconds and lease duration is 60 seconds. Follow [the task and node states](recovery.md#read-a-dispatch-record), not the presence of an approval alone.

## Manage a schedule

**`pass_schedule`** requires `{"jobId":"morning","action":"pause"}`. Valid actions: `pause`, `resume`, `run`. The job must be registered. This tool creates its own proposal and requires the same independent consent, even for pause. Pause and resume return `paused` and `cursor`; a manual run returns `taskId` and `runId` without changing the regular cadence. A paused job does not execute even a queued manual task. If you cannot obtain approval and need to stop execution, [unload the plugin](install.md#uninstall). See [clock behavior](recipes.md#plan-a-morning-briefing).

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

**Next:** [Check agent isolation](safety.md) · [Review configuration defaults](configuration.md#project-options)
