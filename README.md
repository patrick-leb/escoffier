# Escoffier

Coordinate AI coding agents across projects in OpenCode V2 using isolated git worktrees, a local SQLite ledger, and a live read-only order board.

`v0.4.0` · MIT · [Website](https://patrick-leb.github.io/escoffier/) · [Local setup](docs/install.md) · [5-minute offline walkthrough](docs/first-order.md)

You give one order in OpenCode. Each repository keeps its own supervisor, concurrency limits, and review rules, while Escoffier tracks dependencies and handoffs so stations do not step on each other.

## How it works

```text
You ──▶ Head Chef (plan & dispatch)
             │
             ▼
         The Pass (local SQLite ledger) ──▶ The Rail (read-only TUI / Desktop board)
          ↙      ↘
  Station A      Station B   (one repo each, persistent supervisor, isolated git worktrees)
      │              │
   Cooks          Cooks
```

- **Head Chef** — the primary OpenCode agent you talk to. Plans and dispatches orders; never edits project code directly.
- **Stations** — one per repository, each with a persistent `chef-de-partie` supervisor, concurrency limits, and isolated git worktrees for line cooks.
- **The Pass** — a shared local SQLite ledger (`pass.sqlite`) that tracks orders, dependencies, slot reservations, leases, and handoffs.
- **[The Rail](docs/rail.md)** — a read-only live board (`/rail` in OpenCode Terminal and experimental Desktop GUI) showing active orders, live Stations, and automations.

## Quickstart

Escoffier is installed from source (there is no public npm release yet). Clone the repo and verify the offline docs and modules without any provider accounts or live tokens:

```sh
git clone https://github.com/patrick-leb/escoffier.git
cd escoffier
npm ci --ignore-scripts
node --test test/docs/*.test.mjs
```

To run the native OpenCode smoke test (requires OpenCode 2.5.1 and an available loopback port):

```sh
ESCOFFIER_PROFILE=home node --test test/integration/native-host.test.mjs
```

To wire the plugin into a project's `opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [{
    "package": "/opt/escoffier",
    "options": {
      "profile": "home",
      "stations": [".opencode/stations/demo.json"],
      "mode": "observe",
      "jobs": [],
      "catalog": [],
      "memory": false,
      "slack": { "enabled": false, "team": null, "channels": [] }
    }
  }]
}
```

See [Local setup and sandbox](docs/install.md) for the full policy and station manifest setup, or run [Your first order](docs/first-order.md) to trace an order offline without changing your environment.

## Documentation

### Getting started

- [Local setup and sandbox](docs/install.md) — install from source, verify OpenCode, register a station, or uninstall.
- [Your first order](docs/first-order.md) — trace a report-only order offline in five minutes.
- [Roles, decisions and handoffs](docs/flow.md) — how Head Chef, Stations, The Pass, and cooks coordinate delivery.
- [The Rail](docs/rail.md) — watch active orders, live Stations, and history on the read-only board.

### Configuration and operations

- [Configuration reference](docs/configuration.md) — compare Home and Work profiles, defaults, and optional compaction.
- [Conversation tools](docs/tools.md) — tool inputs, status output, and [conversational repo onboarding](docs/tools.md#register-a-project).
- [Automatic notifications](docs/notifications.md) — how finished, failed, or blocked orders wake Head Chef.
- [Customization recipes](docs/recipes.md) — add a station, split a feature across repos, or schedule a briefing.
- [Safety boundaries](docs/safety.md) — provider access limits, approval boundaries, and merge gates.
- [Signed approvals](docs/approvals.md) — require out-of-band approval from a separate signing device (`verifyConsent`).
- [Troubleshooting and recovery](docs/recovery.md) — diagnose stalled orders, slot holds, or storage errors.

### Integrations, automation, and labs

- [Provider wrappers](docs/providers.md) — attach trusted read-only jobs, Jira scope checks, and Work Slack boundaries.
- [Backlog scheduler](docs/backlog-scheduler.md) — opt-in deterministic GitHub backlog intake with atomic Pass handoff.
- [Multi-stage programs](docs/programs.md) — conversational `pass_program` playbooks, confined stage manifests, and batched human gates.
- [Sous Chef](docs/sous-chef.md) — opt-in self-repair that orders fixes with regression tests when the kitchen hits errors.
- [Telemetry digest](docs/telemetry.md) — generate a read-only weekly Kitchen Scorecard.
- [Offline labs](docs/offline.md) — run a real dependency graph and simulate waking a scheduler locally.
- [Orchard walkthrough](docs/orchard.md) — trace cross-repo routing and missed downstream merges offline.
- [Verification status](docs/status.md) — detailed test coverage, native smoke tests, and what is not yet verified end to end.

## Requirements

- Node.js `^22.15.0 || >=24`
- `@opencode/plugin@2.5.1`
- Native smoke-tested on OpenCode `2.5.1` (full plugin activation) and `2.6.7` (`escoffier.rail` RPC and GUI bundle delivery). See [storage requirements](docs/recovery.md#pass-will-not-open) and [Verification status](docs/status.md) for SQLite and host details.

## Status

- **Default dispatch:** Valid proposals from Head Chef go ahead without a separate approval prompt; install a [`verifyConsent` wrapper](docs/approvals.md) to require out-of-band sign-off.
- **What is tested:** The SQLite ledger, service logic, product routing, and simulated host/Rail flows run under automated tests; native load smoke tests cover OpenCode 2.5.1 and 2.6.7 Rail delivery.
- **Not yet verified end to end:** Live OpenCode Desktop app rendering, mobile pairing, live model/cook execution, and external provider integrations (GitHub, GitLab, Jira, Slack). See [Verification status](docs/status.md) for the complete matrix.
