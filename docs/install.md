# Install from source and verify a local load

[Handbook](../README.md) · Version 0.4.0 · OpenCode 2.5.1

This page describes installing and verifying the standalone `patrick-leb/escoffier` plugin in a separate local sandbox.

**Start with the smoke test.** It creates an isolated project, loads the actual server plugin, checks two agent permission sets and verifies a private SQLite file. It stops the test server and removes its temporary files. No model prompt or live integration is required.

## 1. Prepare the package

Clone a reviewed checkout of `patrick-leb/escoffier` with [supported Node and storage](../README.md#runtime-decision). From the repository root:

```sh
node --version
opencode --version
npm ci --ignore-scripts
node --test test/docs/*.test.mjs
```

Review the package lock first. `npm ci` installs the plugin dependencies in the repository root and may require registry access. There is **no public npm release**. Do not install a similarly named registry package.

## 2. Verify OpenCode itself

Run in a clean shell without provider secrets, custom OpenCode overrides or an inherited Work profile. The native smoke test requires an available loopback port.

```sh
ESCOFFIER_PROFILE=home node --test test/integration/native-host.test.mjs
```

Look for **one pass, zero skips**. The test skips if it cannot find OpenCode 2.5.1. It runs `opencode serve` on loopback with separate HOME, XDG and kitchen directories. It checks plugin ID `escoffier` is active, `head-chef` is a primary agent, `sous-chef` is a subagent with no tool grants, and `pass.sqlite` exists. A pass does not establish working dispatch, consent provenance or provider connectivity.

**You can stop here.** To inspect a project manually, continue with a separate disposable local account or clean sandbox. Do not reuse a production kitchen home or a directory with inherited plugins.

## 3. Register one Home station

Choose a new local sandbox. In this example the empty project is `/srv/demo` and the trusted checkout is `/opt/escoffier`. Replace those paths with real absolute paths. The project and operator state must be separate. Run the following in a fresh sandbox shell, not your regular service environment:

```sh
umask 077
export ESCOFFIER_PROFILE=home
export OPENCODE_KITCHEN_HOME="$HOME/.opencode-kitchen"
mkdir -p "$OPENCODE_KITCHEN_HOME/escoffier/$ESCOFFIER_PROFILE"
```

1. Save the complete [Home policy](../examples/home.policy.json) as `$OPENCODE_KITCHEN_HOME/escoffier/$ESCOFFIER_PROFILE/policy.json`. Replace **both** `/srv/demo` values (`headRoot` and `locations[0].root`) with the project's canonical directory. Use mode `0700` on the profile directory and `0600` on the file. Never commit this operational copy.
2. Inside the empty project, create `.opencode/stations/`. Save the Home manifest below as `.opencode/stations/demo.json`. Replace its `repoRoot` with the same directory.
3. Save the Home configuration below as `opencode.json` in the project root. Set `package` to the absolute directory containing the plugin's `package.json`. For an existing sandbox, merge only the plugin entry; preserve unrelated settings.

### Home manifest

```json
{
  "stationId": "demo",
  "profile": "home",
  "repoRoot": "/srv/demo",
  "projectPath": ".",
  "maxConcurrentWorktrees": 1,
  "forge": { "type": "github", "baseBranch": "main" }
}
```

### Home configuration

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

This is a **load-only** station. It is not a complete station manifest for development or merging. No independent verifier is installed, so a valid `pass_dispatch` goes ahead without a separate approval prompt. `observe` controls intake, not dispatch, previously admitted work or already configured jobs. Keep the sandbox free of pending orders and provider credentials. For isolated standalone setups that want an explicit automatic compaction ceiling (for example `276000` tokens), add optional [`options.compaction`](configuration.md#project-options); omitting it leaves model windows unchanged.

## 4. Inspect the sandbox

From the registered project root in that same shell, run `opencode --standalone` to avoid attaching to a shared service with a different environment. Confirm Head Chef is available. The new file `$OPENCODE_KITCHEN_HOME/escoffier/$ESCOFFIER_PROFILE/pass.sqlite` belongs beside the private policy. A loaded plugin with no Head agent or no ledger is not a successful setup.

If you already have an approved model in a test environment, ask Head Chef: “Show `pass_status` only. Do not plan or dispatch.” Expect `profile: home`, `mode: observe`, local station `demo` with limit 1, and no orders in a fresh ledger. A conversational turn may send data to the configured model. The automated smoke test avoids this. Do not dispatch from this minimal setup.

OpenCode watches its configuration. Use `/reload` to force a refresh after changing the private policy or manifests; do not assume those files are watched. Environment variables must be present in the **server process**. A new shell cannot change an existing service's environment.

## Work variant

For a separate, isolated Work sandbox, use `ESCOFFIER_PROFILE=work`, its own kitchen home, `escoffier/work/policy.json` and the [Work policy](../examples/work.policy.json). Replace both occurrences of `/srv/platform` and the manifest root together. Keep the fictional Jira site, empty tool list and disabled integrations for the exercise. Use these two files **instead of**, not alongside, the Home pair.

### Work manifest

Save as `.opencode/stations/billing.json`:

```json
{
  "stationId": "billing",
  "profile": "work",
  "repoRoot": "/srv/platform",
  "projectPath": ".",
  "maxConcurrentWorktrees": 1,
  "forge": { "type": "gitlab", "baseBranch": "main" },
  "intake": { "provider": "jira-mcp" }
}
```

### Work configuration

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [{
    "package": "/opt/escoffier",
    "options": {
      "profile": "work",
      "stations": [".opencode/stations/billing.json"],
      "mode": "observe",
      "jobs": [],
      "catalog": [],
      "memory": false,
      "slack": { "enabled": false, "team": null, "channels": [] }
    }
  }]
}
```

Both pairs are checked against the actual policy loader with temporary substituted roots. The native smoke test covers Home; parser acceptance is not a live Work test.

## What loading does not connect

- The plugin registers coordinators (`head-chef` and `sous-chef`), not `chef-de-partie` or cook definitions. Real handoffs require those agents at the target location and a separately reviewed permission model. Never grant broad permissions just to clear a failed test.
- The default entry point opens The Pass and loads service and product modules. It supplies no external provider bindings or consent verifier, so valid proposals go ahead without a separate approval prompt. The [trusted wrapper factory](providers.md) accepts `verifyConsent`, `verifyJiraScope`, scoped jobs and an optional Work Slack transport. These are code, not JSON options.
- Unbound deterministic jobs are excluded from the factory's local worker. An existing task can remain pending. A lower-level worker that encounters an unsupported handler fails the task, not a successful no-op. A requested memory probe without an implementation reports degraded.
- `pass_report` checks Home GitHub claims and pull requests through the signed-in `gh`. Jira claim checks and an optional memory probe require separate lower-level host dependencies. Binding a scheduled forge reader does **not** enable delivery verification or merge authority.
- To require your approval for dispatch, schedule and settings changes, follow [the signed approval cookbook](approvals.md). Work discovery separately requires [Jira scope verification](providers.md#verify-one-work-jira-scope). No approved Slack channel access comes with installation.

## Upgrade and rollback

There is no automatic import of external watchers, session bindings, credentials or historical approvals. Before any cutover, pause competing watchers, inventory active trees and [map legacy tickets](recipes.md#reconcile-a-legacy-ticket). The host reads station boards under the selected kitchen home. A missing board contributes no active entries to admission but does not prove [safe release](recovery.md#no-free-slots). Never use a fresh home to manage an already active station.

This baseline uses private policy version `1` and Pass schema `1`. There is no supported in-place migration from another schema. Before replacing the checkout, stop workers at every location and preserve the matching source revision, lockfile, policy, ledger and sidecars, boards and trees. Roll back the matching set offline; reconcile external activity before resuming.

## Uninstall

1. Stop new work and confirm there are no outstanding effects. Remove only the Escoffier entry from `plugins` at each location. For the disposable example you can remove the dedicated `opencode.json` if it contains nothing else.
2. Use `/reload` and verify the registration is gone, or exit the standalone sandbox. Stop any other worker using this profile before touching state.
3. Archive private state if it contains work. Remove only disposable files you created. Never delete a shared kitchen home, active tree or OpenCode database. Close the sandbox shell to discard its environment overrides.

**Next:** [Open The Rail](rail.md) · [Check the configuration](configuration.md) · [Read a status response](tools.md#read-status) · [Diagnose storage errors](recovery.md#pass-will-not-open)
