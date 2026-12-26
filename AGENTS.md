# Agent guide

## Commit and pull request titles

Every commit subject is `type(scope): summary`. This includes fixups, reverts, recovery commits and merges of `main` into a branch. Pass this rule to every agent you delegate to.

- Types: `feat`, `fix`, `docs`, `chore`, `perf`, `revert`, `test`, `refactor`, `ci`, `build`, `style`.
- Scopes: `host`, `pass`, `rail`, `gui`, `service`, `admin`, `backlog`, `program`, `telemetry`, `briefing`, `site`, `merge`, `wip`, `recovery`. Use `rail` for `src/tui`, `host` for `src/product`, `site` for `docs/`.
- Good: `feat(host): enforce conventional commits and pull request titles`
- Good: `chore(merge): merge main into the feature branch`
- Bad: `Fixed stuff`

Pull request titles use the same form. Before opening a pull request, and again before landing it, check the title and every commit, and correct what is wrong:

```sh
git fetch origin main
PR_TITLE='feat(host): your title' BASE_SHA=$(git rev-parse origin/main) HEAD_SHA=$(git rev-parse HEAD) node .github/scripts/check-commit-titles.mjs
```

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

A change to these is never merged by an agent; leave the merge to a person:

- `sensitivePaths` in [the station manifest](.opencode/stations/escoffier.json): `.github/workflows/**`, `src/host/consent.js`, `src/host/agents.js`, `src/host/policy.js`, `**/.env*`.
- `src/host/sous-chef.js`, also reserved by the active guard.

## More

[README](README.md) · [Setup](docs/install.md) · [Safety boundaries](docs/safety.md) · [Tools and landing](docs/tools.md) · [Recovery](docs/recovery.md) · [Verification status](docs/status.md)
