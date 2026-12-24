# Configuration reference

[Handbook](../README.md) · Policy v1 · [Local setup and tested examples](install.md)

The paths and options below describe the standalone `patrick-leb/escoffier` plugin defaults.

## Choose a profile

| | [Home example](../examples/home.policy.json) | [Work example](../examples/work.policy.json) |
|---|---|---|
| Typical order | Direct request or GitHub issue | Direct request or Jira candidate |
| Forge | GitHub via `gh` | GitLab via `glab` |
| Jira | Not available | Disabled until a trusted wrapper verifies a single read-only MCP scope at registration and on each run |
| Slack | Not available | Off unless explicitly authorized and enforceable |

Keep profiles on separate machines or isolated accounts with separate OpenCode configuration, state, credentials and memory. A repository must never select a different operator identity. Both examples use fictional paths and leave integrations off. They do not create manifests or grant access.

## Which setting wins?

1. **Private policy** registers the maximum scope outside any checkout. The default path is `~/.opencode-kitchen/escoffier/<profile>/policy.json`. Require an operator-owned directory (`0700`) and file (`0600`), with no symlinks.
2. **Station manifests** describe the repository, project path, capacity, tracker, forge and review rules. They must agree with registration. A changed manifest needs review.
3. **Project options** select a subset. A project may disable a feature or lower automation, never add a channel, location or privilege.
4. **At load** the host reads every registered manifest and computes a revision from the policy, effective settings and manifest digests. A bad manifest at another root can disable this location. Reload after edits; do not rely on a per-turn file refresh.

For example, if the operator permits triage and the project chooses observe, intake observes only. If the project requests auto, the parser rejects it. `mode` controls intake only: it neither blocks nor approves a dispatch from Head Chef. `verifyConsent` and `verifyJiraScope` are independent [wrapper functions](providers.md), never configuration fields.

## Operator environment

Set `ESCOFFIER_PROFILE` to `home` or `work` in the trusted server environment. The baseline falls back to the project's `options.profile` when the variable is absent. Pin it explicitly and never make both profiles' state readable to the same project. `OPENCODE_KITCHEN_HOME` overrides the default `~/.opencode-kitchen` for both private plugin state and station boards. Do not set it to a repository path.

## Project options

| Key | Type and default | Meaning |
|---|---|---|
| `profile` | required string | `home` or `work`, matching the installation |
| `stations` | string array, all registered at this location | Unique registered manifest paths relative to the location; no path escapes |
| `mode` | string, inherits policy | May only lower [intake mode](recipes.md#choose-an-intake-mode); not a global read-only switch |
| `jobs` | array, inherits policy | Exact approved **inner job objects**, not IDs or registration wrappers. `[]` selects none. Only jobs for this root run locally. |
| `catalog` | array, inherits policy | Exact approved entries only, without duplicates. `[]` selects none. |
| `memory` | boolean, inherits policy | May disable. A requested probe with no adapter reports degraded. |
| `slack` | object, inherits policy | Work only when enabled. Keep team fixed and narrow channels, or disable explicitly. |
| `rail` | optional object | Read-only [Rail board](rail.md#configure-the-rail) display settings (`servedRetentionHours` `1..8760` default `24`, `autoRefreshSeconds` `5..300` default `10`, `showAgent`, `showElapsedTime`, `highlightApprovals` default `true`). Display only; never widens authority or purges history. |
| `compaction` | optional object | Opt-in model window cap for supported isolated standalone setups: `{ "autoCompactTokens": 276000 }` (integer `16000..10000000`). Omitted by default (disabled). When set, registers a `ctx.model.transform` that caps effective `limit.context` and `limit.input` (for `276000`, cap `324705` under OpenCode's default 15% buffer / 16k floor) without raising smaller limits, inventing missing limits or modifying `limit.output`. |

An omitted `stations` list activates every station the private policy registers at that location, so one shared plugin entry can serve several projects. List manifests to narrow this, or use `[]` to activate none; neither erases the private registry used for planning. Jobs have their own scope. A station's worker runs only while its location is loaded in OpenCode.

## Private policy fields

All fields in the example policies are required. Empty arrays and `false` make the absence of authority explicit. Do not paste credentials into either configuration.

| Field | Constraint |
|---|---|
| `version`, `profile` | Literal `1` and the installed profile |
| `headRoot` | One registered absolute root hosting the coordinating conversation |
| `locations` | Nonempty array of `{root,stations}`. Each canonical absolute root appears once. Only the worker at that location may serve its stations. |
| `mode`, `memory` | Maximum intake mode and whether memory may be used |
| `jobs` | Entries `{root,stations,job}` bind each [schedule](recipes.md#plan-a-morning-briefing) to a registered root and nonempty list of its station IDs. All six job fields, including `catchupMs`, are required here. |
| `catalog` | Entries `{product,area,station,requires}` name a registered station and required area names. Product and area names are 1–64 characters; each pair must be unique. [Impact rules](orchard.md#customize-the-rules) are separate module inputs, not additional catalog fields. |
| `jiraReadTools` | Exact approved read-only MCP action names; empty at Home. No wildcards. |
| `slack` | `{enabled,team,channels}`. Disabled examples use `false`, `null`, `[]`. Enabling requires Work, one `T` team ID and a nonempty unique list of `C` channel IDs. Prefixes alone do not prove visibility. |

Each private station entry has five fields:

- `id`: unique across the profile. Use 1–64 ASCII letters, digits, underscores or hyphens, starting with a letter or digit. No colon. Use the same format for order, node and job IDs.
- `manifest`: a relative path inside the registered root. Its station ID, profile, repository root and forge must agree with the policy.
- `forgeRepo`: exact repository namespace and name, not a URL or shell command.
- `jiraSite`: approved hostname at Work; `null` at Home.
- `legacy`: map of old board ticket strings to canonical sources. See [reconcile a legacy ticket](recipes.md#reconcile-a-legacy-ticket).

## Conversation tools

See [tool inputs, responses and consent limits](tools.md). These are not terminal commands. No tool accepts an `approved` flag.

| Caller | Tools | Boundary |
|---|---|---|
| Head Chef | `pass_status`, `pass_briefing` | Scoped reads |
| Head Chef | `pass_plan`, `pass_dispatch`, `pass_schedule`, `pass_settings`, `pass_recover` | Draft a proposal or resolve stuck nodes / pending `human_decision` escalations (`answer`); dispatch, schedule, settings, and recover require verified consent when `verifyConsent` is installed |
| Head Chef | `pass_knowledge` | Inspect, correct, or forget capped, secret-scrubbed per-station knowledge (`list`, `correct`, `forget`) |
| Head Chef (Home HQ) | `pass_register_project` | Observe-mode local repository registration requiring per-request approval (`escoffier_register_project`) |
| Bound station / supervisor | `pass_report`, `pass_progress`, `pass_escalate` | Checkpoints, results, display-only checklist, and opening pending `human_decision` escalations for its own station/task only |
| Bound station | `pass_admin` | Issues and milestones in the station's own repository, for its own admin order only |
| Work discovery agent | `pass_intake_report` | Structured candidates for one pending Jira run, not a claim |
| [Sous Chef](sous-chef.md) | None | A host check, not an agent: orders fixes for kitchen problems when turned on |

**Next:** [Customize the workflow](recipes.md) · [Check permissions](safety.md)
