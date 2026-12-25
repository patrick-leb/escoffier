# Verification status

[Handbook](../README.md) · Version 0.4.0

This matrix covers the standalone plugin and its individual components. It does not certify unattended live provider deployments.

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

The [offline labs](offline.md) run implementation code. The handbook tests load both example policies through the host parser. The [operating model](flow.md) describes the full intended workflow. Review [what loading connects](install.md#what-loading-does-not-connect) and [who can answer an approval](safety.md#an-order-is-not-an-approval) before planning a rollout.

## Runtime probes

`opencode-escoffier` targets Node.js `^22.15.0 || >=24` (22.15 or newer within 22, or 24 and later) and pins `@opencode/plugin@2.5.1`.

The SQLite driver was probed on Node 24.1.0 and in OpenCode 2.5.1 with embedded Bun 1.4.4. Full assembled-plugin activation passed the native load test on OpenCode 2.5.1; OpenCode 2.6.7 passed native smoke tests for packaged `escoffier.rail` RPC and `/api/plugin/gui?id=escoffier&include=files` (with `location`) delivery only. Full activation on other host versions has not been verified. See [storage requirements](recovery.md#pass-will-not-open).
