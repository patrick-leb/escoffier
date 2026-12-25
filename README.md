# Escoffier for OpenCode V2

**0.4.0 · The Rail · Standalone public plugin.** [Project website](https://patrick-leb.github.io/escoffier/) · Start with [the sandbox](docs/install.md) or [an offline order](docs/first-order.md). Neither exercise needs a provider account.

Escoffier is designed to answer three questions across projects: **Who owns this work? What can start now? What needs my decision?** You give an order in OpenCode. Each project keeps its own lead, worktrees and review process. A shared local ledger called **The Pass** records the handoffs.

**Dispatch works by default.** Once Head Chef calls `pass_dispatch`, `pass_schedule`, `pass_settings` or `pass_recover`, a valid proposal goes ahead without a separate approval prompt. To require one, install a [`verifyConsent` wrapper](docs/approvals.md). Work Jira requires a separate site-specific scope check. These gates do not cancel previously admitted work.

## Start here

| I want to… | Read |
|---|---|
| Watch active orders, live Stations and history on the read-only board | [The Rail](docs/rail.md) |
| Install from source, check the native host or uninstall | [Local setup and sandbox](docs/install.md) |
| Try an example without changing my setup | [Your first order](docs/first-order.md) |
| Run a real dependency graph and simulate waking a scheduler | [Offline labs](docs/offline.md) |
| Trace a missed merge from Core or Market to Website | [Orchard product walkthrough](docs/orchard.md) |
| Understand who can approve or change work | [Roles, decisions and handoffs](docs/flow.md) |
| Compare Home and Work, review defaults or enable optional compaction | [Configuration reference](docs/configuration.md) |
| Check tool inputs and interpret an order's status | [Conversation tools](docs/tools.md) |
| See how finished, failed or blocked orders wake Head Chef | [Automatic notifications](docs/notifications.md) |
| Approve one proposal from a separate signing device | [Offline approval cookbook](docs/approvals.md) |
| Attach trusted read-only jobs or review the Slack boundary | [Provider wrappers](docs/providers.md) |
| Let the kitchen repair itself, with a regression test each time | [Sous Chef](docs/sous-chef.md) |
| Run opt-in deterministic GitHub backlog intake with atomic Pass handoff | [Backlog scheduler](docs/backlog-scheduler.md) |
| Generate a read-only weekly Kitchen Scorecard digest | [Telemetry digest](docs/telemetry.md) |
| Add a station, route a feature or plan a briefing | [Customization recipes](docs/recipes.md) |
| Register a local repo from Home Head Chef | [Conversational onboarding](docs/tools.md#register-a-project) |
| Review provider access and merge gates | [Safety boundaries](docs/safety.md) |
| Diagnose a stalled order or undo a rollout | [Troubleshooting and recovery](docs/recovery.md) |

## What you can rely on

The evidence below covers the standalone plugin and its individual components. It does not certify unattended live provider deployments.

| Status | Scope |
|---|---|
| Verified offline | The Pass: SQLite reservations, dependencies, task leases, atomic `batch`, `onWrite` / cross-process watch, reload handoff and recovery. |
| Verified with local data and fakes | Service: clock calculations, intake decisions, briefings and guarded Slack logic. |
| Verified with simulated evidence | Product: routing, merge audits, cleanup decisions, read-only adapters and downstream impact detection. |
| Native smoke test | OpenCode 2.5.1 activation, Head permission checks and SQLite initialization; OpenCode 2.6.7 packaged `escoffier.rail` RPC and `/api/plugin/gui?id=escoffier&include=files` (with `location`) delivery. |
| Tested with a simulated host | Signed approval, Jira scope checks, station handoff, persistent `supervisor:<stationId>` sessions, autonomous follow-through, pre-compaction `knowledge` consolidation, Pass `worktree` safe cleanup, scheduling, uncertain delivery, hold release, durable drift candidates, Slack teardown, opt-in compaction (`autoCompactTokens: 276000`), and event-driven Rail (`changed` invalidation, master-detail Desktop GUI, Automations tab, live Stations, `escoffier.rail` RPC, TUI). |
| Not verified end to end | Live OpenCode Desktop app rendering and trust-prompt approval, mobile pairing and remote access, live model and cook execution, unattended external jobs, Slack delivery and forge or tracker mutations. |
| Not activated | GitHub, GitLab, Jira, Slack and optional Kitchen Memory. |
| Outside the design | Rail approvals or actions, mobile Rail UI, Slack DMs or group DMs, unattended sensitive merges, automatic elevation of permissions. |

The [offline labs](docs/offline.md) run implementation code. The handbook tests load both example policies through the host parser. The [operating model](docs/flow.md) describes the full intended workflow. Review [what loading connects](docs/install.md#what-loading-does-not-connect) and [who can answer an approval](docs/safety.md#an-order-is-not-an-approval) before planning a rollout.

## Runtime decision

`opencode-escoffier` targets Node.js `^22.15.0 || >=24` (22.15 or newer within 22, or 24 and later) and pins `@opencode/plugin@2.5.1`.

The SQLite driver was probed on Node 24.1.0 and in OpenCode 2.5.1 with embedded Bun 1.4.4. Full assembled-plugin activation passed the native load test on OpenCode 2.5.1; OpenCode 2.6.7 passed native smoke tests for packaged `escoffier.rail` RPC and `/api/plugin/gui?id=escoffier&include=files` (with `location`) delivery only. Full activation on other host versions has not been verified. See [storage requirements](docs/recovery.md#pass-will-not-open).

From the repository root, with a supported Node.js version:

```sh
npm ci --ignore-scripts
node --test test/docs/*.test.mjs
```

This checks navigation and runs reviewed examples with disposable state. It does not load OpenCode, contact a provider or write operator state.
