# Agent guide

## Commit and pull request titles

Every commit subject is `type(scope): summary`. This includes fixups, reverts, recovery commits and merges of `main` into a branch. Pass this rule to every agent you delegate to.

- Types: `feat`, `fix`, `docs`, `chore`, `perf`, `revert`, `test`, `refactor`, `ci`, `build`, `style`.
- Scopes: `host`, `pass`, `rail`, `gui`, `service`, `admin`, `backlog`, `program`, `telemetry`, `briefing`, `site`, `merge`, `wip`, `recovery`. Use `rail` for `src/tui`, `host` for `src/product`, `site` for `docs/`.
- Good: `feat(host): enforce conventional commits and pull request titles`
- Good: `chore(merge): merge main into the feature branch`
- Bad: `Fixed stuff`

Pull request titles use the same form. Before opening a pull request, and again before landing it, check the title and **all** commit subjects, including merges of `main`:

```sh
git fetch origin main
git log --format='%h %s' origin/main..HEAD   # read every line, merges included
PR_TITLE='feat(host): your title' BASE_SHA=$(git rev-parse origin/main) HEAD_SHA=$(git rev-parse HEAD) node .github/scripts/check-commit-titles.mjs
```

The script is what CI runs. It checks the title and non-merge commits only, apart from frozen commits on a few older pull requests, so it cannot replace reading the log. Amend a wrong subject before pushing. If it is already pushed, do not force-push; report it.

Land by squash only, with the subject `<PR title> (#N)`. Never use a `Merge pull request` commit. Never rewrite `main`.

## Layout

- `src/host` plugin host, tools and orders; `src/pass` SQLite ledger.
- `src/rail`, `src/tui`, `src/gui` the board; `src/service` briefing and intake; `src/product` routing and drift; `src/telemetry` scorecard.
- `test/<area>` tests; `docs` handbook and website; `examples` sample policies; `.opencode/stations` station manifest.

## Checks

Use Node 24. Run tests with a clean environment and a temporary home, so they never touch a live HQ, plugin or memory:

```sh
T=$(mktemp -d)
run() { env -i PATH="$PATH" HOME="$T" TMPDIR="$T" XDG_CONFIG_HOME="$T/config" XDG_DATA_HOME="$T/data" XDG_STATE_HOME="$T/state" XDG_CACHE_HOME="$T/cache" \
  GIT_CONFIG_COUNT=3 GIT_CONFIG_KEY_0=init.defaultBranch GIT_CONFIG_VALUE_0=main \
  GIT_CONFIG_KEY_1=user.name GIT_CONFIG_VALUE_1=test GIT_CONFIG_KEY_2=user.email GIT_CONFIG_VALUE_2=test@example.invalid "$@"; }
run npm ci --ignore-scripts
run npm test
run npm pack --dry-run
```

## Reserved files

Agents must not merge a change to these; leave the merge to a person.

- `sensitivePaths` in the tracked [station manifest](.opencode/stations/escoffier.json): `.github/workflows/**`, `src/host/consent.js`, `src/host/agents.js`, `src/host/policy.js`, `**/.env*`.
- An additional human-only precaution: `src/host/sous-chef.js`. The tracked manifest does not list it. The current deployment's live manifest does, but do not assume other installations enforce it.

The host applies only the manifest an installation loads: for listed paths it withholds `ready_to_land`. It cannot block a merge made outside it.

## More

[README](README.md) · [Setup](docs/install.md) · [Safety boundaries](docs/safety.md) · [Tools and landing](docs/tools.md) · [Recovery](docs/recovery.md) · [Verification status](docs/status.md)
