# Customization recipes

[Handbook](../README.md) · Planning examples and locally tested decisions, not active configuration

## Add a station without opening the whole repository

For an app inside a monorepo, keep the repository root distinct from the app's `projectPath`. In the station manifest, list shared package and lockfile patterns under `sharedPaths` and sensitive paths separately. Start with one slot. Record what tests cover consumers of the shared code.

Register that manifest and a unique station ID in the private policy. Select the manifest only at its registered location. A second repository gets another `locations` entry, not a path through `..`. The coordinating Head can see pending work there, but cannot substitute its own checkout if the other worker is offline.

**Check:** A change to the app alone stays within scope. A shared-package change requires affected tests and explicit review of other consumers. A sensitive change still needs your approval.

## Onboard a Home repo conversationally

To record a local repository for observation without editing policy files first, ask Home Head Chef with an explicit absolute path and product name:

> Add the repo `/path/to/demo` as a product called Harbor Lights

This uses [`pass_register_project`](tools.md#register-a-project) (`path` and `product`, optional `station` and `area` defaulting to `main`).

1. Review the product, path, station, and short digest in the native `escoffier_register_project` prompt and choose **Allow once** (saved or automatic approvals are rejected).
2. Without restarting, confirm the entry appears in [`pass_status`](tools.md#read-status) (`stations` with `bindingStatus: "observe-only"` and `products`) and the Rail [**Stations**](rail.md#live-stations) view after a live refresh.

**Limits:** Home Head Chef only (Home profile at `headRoot`). It saves persistent local observe-only metadata (`dispatchable: false`). It does not grant permissions, trigger automatic dispatch, or edit the target repository; `pass_plan` blocks dispatch for observe-only entries until they are added to private policy with a station manifest. For policy-managed stations or monorepo scoping, follow the manifest recipe above.

## Split a feature across stations

Suppose a fictional **Orchard** release updates an API in Core and a public description in Market. Website needs both. [Run this route and investigate a missed merge](orchard.md). These names and dependencies are illustrative, not a description of a real deployment.

```json
[
  {"product":"Orchard","area":"Core","station":"core","requires":[]},
  {"product":"Orchard","area":"Market","station":"market","requires":[]},
  {"product":"Orchard","area":"Website","station":"web","requires":["Core","Market"]}
]
```

```text
Core ────┐
         ├→ Website
Market ──┘
```

When all three areas are requested, Core and Market can proceed independently. Website waits for both. Requesting Website alone does not authorize work in Core or Market. Ask Sous Chef to explain any missing dependency before enlarging scope. Use `requires: []` for independent changes. Reject an unknown area or a cycle instead of guessing a route.

## Choose an intake mode

| Mode | Intended effect when a matching item appears |
|---|---|
| `observe` | Record scoped IDs, counts and timestamps. No assignment, comment or label. |
| `triage` | Add a deduplicated proposal for review. Still no claim. |
| `auto` | The service can recommend reservation under additional checks. The shipped GitHub binding caps this at triage; Jira reports record candidates only. No automatic claim or merge. |

Start with observation. Compare results to your existing queue, then try triage. Pause overlapping watchers before any future cutover. Keep automatic intake off until you can verify claim ownership and handle conflicts. Direct orders still require review independently of this setting.

### Interpret an intake decision

The local service accepts `{source,provider,revision,eligible}`. Try tracing `github:example/demo#42` with provider `github`, revision `"v3"` and `eligible: true`. The following decisions have been tested with fake inputs; no provider is running.

| If… | Result | Next check |
|---|---|---|
| Mode is `triage` | `propose / triage` | Review the candidate; an already recorded proposal can be ignored. |
| Mode is `auto` but the route is unclear | `propose / route` | Ask which station owns it. |
| Route is ready but no slots remain | `observe / capacity` | Wait for verified release. |
| Permission, dependency or board check fails | `observe / blocked` | Resolve that blocker before admission. |
| A reread finds revision `"v4"` or an owner | `observe / changed` | Do not reserve on stale evidence. |
| All checks pass and the local reservation succeeds | `reserve / eligible` | The station must still pass the separate claim checkpoint. |

Home discovery expects the exact search `is:issue is:open label:chef-ready -label:in-progress -label:needs-human` scoped to the registered GitHub repository. It excludes assigned issues and pull requests. Incomplete pages, changing totals or more than 1,000 results invalidate the scan. This is not a general search facility. For Work, use the [Jira discovery boundary](safety.md#work-discovery-is-not-a-claim).

## Plan a morning briefing

Example `job` inside a private schedule entry:

```json
{
  "id": "morning",
  "kind": "deterministic",
  "cron": "0 8 * * 1-5",
  "zone": "America/Toronto",
  "paused": true,
  "catchupMs": 3600000
}
```

This paused example describes 08:00 on weekdays in Toronto. [Run it against a simulated clock](offline.md#lab-2-wake-after-a-weekend). The local `validateJob` helper accepts these fields only:

| Field | Required? | Format |
|---|---|---|
| `id` | Yes | Unique [safe job ID](configuration.md#private-policy-fields), no colon |
| `kind` | Yes | `deterministic` or `agent`; a handler is selected separately, never by executable text |
| `cron` | Yes | Five numeric fields, up to 256 characters: minute 0–59, hour 0–23, day 1–31, month 1–12, weekday 0–7 (Sunday 0 or 7) |
| `zone` | Yes | Named time zone recognized by the runtime, such as `America/Toronto` or `UTC`; not a numeric offset |
| `paused` | Yes | Boolean; set `true` initially. The helper does not infer a default. |
| `catchupMs` | Optional in `validateJob`, required in host policy | Integer 0–86,400,000 inclusive; the helper defaults to 0, meaning the current minute only |

Use a wildcard, comma-separated values, ascending ranges or steps such as `*/15` and `8-12/2`. No seconds field or weekday names. If both day fields are restricted without leading wildcards, either may match. For a first schedule, leave one day field as `*`.

- **Deterministic** jobs apply fixed rules to evidence, such as assembling a briefing. **Agent** jobs (`kind: "agent"`) queue a bounded request, for example an approved Jira discovery read. The agent's report ends the run, not the prompt receipt.
- Once enabled, a wake at 08:35 can pick up the 08:00 slot in this example. A wake at 10:00 skips it. Only the latest eligible slot runs. A repeated local minute runs once; a nonexistent minute is skipped.
- `due` accepts UTC integer milliseconds from 0 through 253402300799999, floors them to minutes and never moves the cursor backward. `tick` requests enqueue before a version-checked cursor advance. To prevent overlap, the host must supply an atomic run lock and retain it while a report is outstanding. A manual run needs its own ID and must not shift cadence. Keep the cursor current through pauses so resume does not replay the pause.
- Ask for delivered work, blocked decisions, free capacity and the age of each source. “Jira unavailable” is different from “no matching tickets.” The briefing belongs in OpenCode, not Slack.

**What the service does not do:** The clock helpers do not register timers or provide credentials. The [provider wrapper](providers.md) binds deterministic jobs to the worker. Jira discovery uses a separate agent job. `briefing` formats scoped snapshots, not raw messages. Missing station data appears as `unknown`; without schedule or health records it prints `Source freshness unavailable`. A delivery without a verified timestamp is marked `time unknown`, not silently assigned to today.

## Reconcile a legacy ticket

A board entry `42` for the registered Home repo `example/demo` can identify `github:example/demo#42`. An older nonnumeric alias such as `CART_FIX` needs an explicit `legacy` entry if its origin cannot be inferred:

```json
{"CART_FIX":"github:example/demo#42"}
```

Check the original issue and board before recording a mapping. Work uses `jira:<lowercase-host>:<UPPERCASE-KEY>`. A report-only order uses `direct:<orderId>:<nodeId>`; a Home chat build uses `build:<orderId>:<nodeId>`, and the host records its ticket mapping at dispatch. The Pass keeps new mappings in the `ticket` record space under `stationId:ticket`. Never use a composite source string as a directory name. Conflicting evidence should stop admission, not create a second ticket.

**Next:** [Review integration safeguards](safety.md) · [Diagnose missed runs](recovery.md#missed-briefing)
