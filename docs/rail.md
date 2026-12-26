# The Rail

[Handbook](../README.md) · Version 0.4.0 · Read-only board

**The Rail** is a read-only board and live **Stations** view over The Pass (`escoffier.rail` RPC). In **OpenCode Desktop (experimental GUI)** it renders a calm master-detail triage list + Order Inspector (alongside **Stations** and **Automations** tabs); in **OpenCode Terminal** (`/rail` plus sidebar) it renders a 3-column Kanban board (`orders`, `cooking`, `served`) plus **Stations** and **Automations**. Viewing The Rail never approves proposals, dispatches work, changes schedules or edits ledger state.

## Where it runs

- **OpenCode Desktop 2.6.7 (experimental GUI):** Exported via `./gui-experimental` (`src/gui/plugin.toml`, contract `1.22`, plugin ID `escoffier-rail`). Connected OpenCode Desktop 2.6.7 fetches the GUI bundle from the active OpenCode 2.6.7 server via `/api/plugin/gui?id=escoffier&include=files` with the workspace `location` (not bare `include=files`). **Do not add the whole Escoffier server plugin to global `~/.config/opencode/opencode.json(c)`.** Keep the server plugin scoped to your registered standalone project on your trusted server.
  1. Start your trusted OpenCode 2.6.7 server with the Escoffier server plugin configured in your registered project's `opencode.json` (see [Local setup](install.md#3-register-one-home-station)).
  2. Connect OpenCode Desktop 2.6.7 to that trusted server and open the registered project root.
  3. When Desktop prompts to enable **Escoffier Rail**, verify the trust prompt requests **`server-rpc` only** (never `server-write` or other privileged capabilities) and matches the expected plugin source.
  4. Click **Open Rail** or **Stations** in the sidebar summary, or run **Escoffier: Toggle Rail** (`/rail`) or **Escoffier: Open Stations**. When the Desktop panel is filtered or in history mode, the sidebar labels it accordingly (`Escoffier Rail (Filtered)` / `Escoffier Rail (History)`).
- **OpenCode Terminal (TUI):** Exported via `./tui` (`escoffier.tui`). Run `/rail` (aliases `/board`, `/orders`)—with an optional query such as `/rail *`, `/rail <text>` or `/rail stations`—or `/stations` to open the full read-only board or Stations view. A collapsible **sidebar** summary (`sidebar.content`) shows live Rail counts and Pass station status independently from the `/rail` board's search, history or pagination state. Palette commands also include **Open Escoffier Rail**, **Toggle Escoffier Rail sidebar** and **Refresh Escoffier Rail**.
- **No mobile support promised:** No mobile Rail support is promised (the Desktop panel also returns empty for `mobile` placement). From a paired mobile client, ask Head Chef for [`pass_status` or `pass_briefing`](tools.md#read-status) instead.

### Static, native smoke vs live Desktop verification

- **Verified statically and with simulated harnesses:** Package metadata, `./tui` and `./gui-experimental` exports, `src/gui/plugin.toml` (`contract = "1.22"`, `capabilities = ["server-rpc"]`, version `0.4.0`), deterministic Rail projection (orders and live Stations), fail-closed `escoffier.rail` RPC checks, and simulated Desktop GUI and Terminal TUI test suites.
- **Verified with native OpenCode 2.6.7 smoke:** Packaged `escoffier.rail` RPC execution and server GUI bundle delivery via `/api/plugin/gui?id=escoffier&include=files` with `location`.
- **Not exercised end to end:** Live OpenCode Desktop app rendering and live Desktop trust-prompt approval have not been exercised.

### Trusted server boundary

Both Desktop and Terminal views are thin read-only clients of the **Escoffier server plugin running on your trusted server**, where `policy.json`, station manifests and `pass.sqlite` live. The Rail never opens `pass.sqlite` directly, never bypasses server policy and never grants permissions. Every `escoffier.rail` `snapshot` call rechecks profile, location, server identity and policy revision on the server and fails closed on mismatch.

## Read-only by design

**The Rail has no approvals and no actions.** It cannot approve or reject proposals, dispatch orders, pause or resume schedules, claim tickets, cancel work or clean up worktrees.

When `highlightApprovals` is `true`, The Rail highlights cards where `needsApproval` is `true` (backed by pending proposals with a reliable future `expiresAt`) so you know where your attention is needed. To act on a proposal, switch to the Head Chef conversation and dispatch it there, completing the [independent consent flow](approvals.md) if a verifier is installed. Viewing or focusing a card or station on The Rail is never approval. See [safety boundaries](safety.md#an-order-is-not-an-approval).

## Columns, stages and privacy contract

The Rail groups cards into three columns—`orders`, `cooking` and `served`—with these stages:

| Column | Stages |
|---|---|
| `orders` | `awaiting-approval`, `waiting for a cook`, `queued`, `failed`, `cancelled` (when later nodes were still waiting for the cancelled one) |
| `cooking` | `failed`, `uncertain`, `awaiting-approval`, `held`, `running`, `leased`, `waiting for a cook`, `waiting`, `cancelled` (while its slot is still held) |
| `served` | `parked`, `resolved without change`, `dismissed` (History only), `cancelled`, `served`, or `report delivered` when every node was report-only and no code changed (only when every node is `done` with no hold, no pending approval and no failure/uncertainty) |

**Waiting for a cook.** An order whose slot is held but which no cook has picked up stays in `orders`, without a chef's name. It moves to `cooking` as soon as any of its nodes has really started. If a later node then waits for a cook, the order stays in `cooking`.

**Failed or parked.** Once the slot is free, parked attempts (including exhausted retries) and issues resolved without change appear in **Served** and **History** with the reason and linked issue when available. Only resolution counts as done. Neither asks for a decision. Pending GitHub verification and retained work keep the slot visible in **Cooking**. A failed order stays in `cooking` only while it holds a slot or other nodes are active. After that it moves to `orders`, which is not subject to served retention, and stays there until Head Chef retries it or you ask Head Chef to [dismiss it](tools.md#cancel-or-retry-a-stuck-node). A dismissed order leaves the live board and reads `dismissed` in **History**. A cancelled order was ended on purpose, so it reads `cancelled` and leaves the live board like served work.

**Running, no news.** After two hours without news, `running` becomes, for example, `running, no news for 3h`. News is a change to the order, a report or checklist update from its cook, a change on the station board, or agent activity. This is a hint only: it does not prove that the cook stopped, it changes no stored state, and the order never moves to `failed` because of it. In an order with several running nodes, the card shows it only when all of them are quiet; each node shows its own silence. An order without timestamps is never marked.

Selecting a card opens a read-only detail view limited strictly to the Rail privacy contract:

- **Card fields:** `id`, `column`, `stage`, `stations`, `agent` (nullable), `createdAt`, `startedAt` (when a cook started, optional), `updatedAt`, `needsApproval`, `blocked` and `nodes`.
- **Node fields:** `{id, station, state}`, plus an optional `progress` checklist and optional per-node task-lane fields (`lane`, `phase`, `nodeStage`, `dependsOn`, `waitingOn`, `dismissed`), described below.
- **Omitted by privacy contract:** The Rail exposes **no sources, no task records, no slot holds and no agent or session bindings** (and no raw briefs, full reports or local paths of its own). Order node IDs listed in `dependsOn` / `waitingOn` describe task ordering within the same order without exposing raw internal ledger fields. Text written by agents is shown as they wrote it, so do not let cooks put secrets in it.

Display options only control presentation of those fields: `showAgent` toggles the card's nullable `agent` value, `showElapsedTime` toggles elapsed duration from card timestamps, and `highlightApprovals` highlights cards with `needsApproval`. Detail views provide no mutation controls.

**Per-node task lanes and order grouping.** Each order node renders once in its own lane (`orders`, `cooking` or `served`) based strictly on its own state and evidence—never a sibling's state. A `sent` node without verified active session activity or CI/review/merge evidence stays in `orders` as `awaiting pickup` rather than claiming to cook. Each task card carries a deterministic, collision-free order badge (non-color symbol + label) and shared order progress (`done/total done`, adding `· N blocked` when blocked). Click an order badge (Desktop) or press `o` (Terminal) to isolate that order across lanes; clear the filter with **Clear filter** (Desktop) or `c` / `Esc` (Terminal).

**Admin orders.** A node that changes [issues and milestones](tools.md#manage-issues-and-milestones) reads `admin · updating GitHub` while it works and `admin done` at the end. It shows three steps, **Picked up by a cook**, **Updating GitHub** and **Checked on GitHub**, never pull request or merge steps. Below them are the counts (created, updated, skipped, failed, withdrawn), a summary of failed updates, and links to the first 30 items. It does not count toward the station's active worktrees.

## Progress checklist

Each started or stopped node shows its steps. Done steps are ticked, the current step stands out, and later steps are dimmed. Live active, blocked, and awaiting-pickup cards show the list at once; completed (`served`) nodes collapse recorded cook checklists by default and label them **Recorded cook checklist (not updated after completion)**. In the Terminal, active cards show the current step and the detail view shows the list.

**Where the steps come from.** The cook posts its own plan with [`pass_progress`](tools.md#report-to-the-station-or-head) and updates it as it works. Its ticks are claims, so The Rail always adds a last step of its own (**Ready for you to merge**, **Ready to land**, **Merged**, **PR closed**, **Delivered** or **Report delivered**) and ticks it only when The Pass or read-only PR status reconciliation has the evidence. Without a plan, The Rail shows fixed steps, based on The Pass and the station board: workspace, code, pull request, checks and review. The pull request number, reconciled PR state (`prState`: `open`, `merged`, `closed`, or `unknown` with stale cache fallback via bounded read-only `gh api repos/<owner>/<repo>/pulls/<number>`), review verdict and check status are shown apart from the cook's steps.

**Who is working.** While an agent really works on the order, the icon of the current step spins, with the number of agents and each agent's role and session title. This is read from OpenCode's session activity at each refresh, not from the stored state. Otherwise the icon is still, with **No agent working right now** or **Activity unknown**. It is unknown when the snapshot is stale, when OpenCode does not answer in time, or when several running orders share the station's session. Only the station's session and its direct helpers are counted. The Cooking header counts only **verified active** agents (`N working`) and never counts `sent` tasks without verified active activity. With reduced motion, the icon stays still and the step says “working”.

**Why it stopped.** Rail explains outcomes, held workspaces and paused prerequisites in one or two sentences based on recorded events, not report excerpts. Ask Head Chef for the technical report. Desktop groups failures under **Head Chef handling**. **Needs You** is for a pending security or product-purpose decision or an approval reserved for you. If an older server cannot distinguish a question from a report, Rail shows the decision category and available options instead. Answer in Head Chef.

**Select and copy on Desktop.** Drag across card or inspector text and use the normal Copy shortcut. Click a card to inspect it. **Copy for Head Chef** copies `[Card: Readable title - order-id]` to the clipboard. Paste it into the conversation you choose. Rail never changes a draft or sends a message.

**Text from agents that is now shown:** checklist steps, and the titles of board entries and helper sessions. It appears as plain text, without control characters and shortened. Ask Head Chef for a full report. `showAgent: false` hides the roles and session titles, but not the count. Pull request links are built from the station's registered repository, never copied from agent text. A self-managed GitLab shows the number without a link.

## Live Stations

The `escoffier.rail` snapshot also projects a read-only `stations` inventory seeded from validated policy and manifests (including idle stations). In **OpenCode Desktop (GUI)**, open it via the **Stations** tab (`Stations (N)` or `Stations (256+)`), the sidebar **Stations** button, or the **Escoffier: Open Stations** command, and filter by **All**, **In Pass** or **Pass idle**. In **OpenCode Terminal (TUI)**, run `/stations` or `/rail stations`, press `Tab` or `s` inside `/rail` to switch between **Orders** and **Stations**, and filter with `f` or `1` / `2` / `3` (`All`, `In Pass`, `Pass idle`).

- **Station statuses:** `blocked`, `cooking`, `held`, `queued`, `idle` (sorted by urgency, then station ID).
- **Queued semantics (`in Pass`):** Stations with queued Pass work, or with slots held only for work no cook has picked up, report status `queued`. Held slots still count in `activeCount`, and that work reads **Waiting for a cook**. They appear under **In Pass** and are summarized in the sidebar as **`in Pass`** (not `reserved`). Occupancy and `Pass idle` status reflect Pass ledger reservations and queued work only, not board-wide availability.
- **256-station cap:** Snapshots return at most **256 stations** (`RAIL_MAX_STATIONS = 256`). When 256 stations are returned, both Desktop GUI and Terminal TUI display bounded counts (`256+`, `first 256` / `shown`) and an explicit cap notice (`Showing first 256 stations; more may exist`) across the sidebar, Stations tab label, summary counts, filter controls and empty-filter messages so bounded inventory is never presented as an exact total.
- **Station fields:** `id`, `status`, `agent` (nullable), `capacity` (nullable), `activeCount`, `queuedCount`, `needsApproval`, `blocked`, optional `supervisor` (`status`, `lastSeenAt`, `lastEventAt`, `estimatedTokens`, `compactions`, `lastError`, `knowledgePending`), and `active` assignments (`{orderId, nodeId, status, agent, updatedAt, needsApproval, blocked}`).
- **Open decisions & hold reasons:** Snapshots may include `decisions` with a question or a short explanation instead of a technical report, and `holdReason` codes on held or blocked cards and nodes. Desktop marks program gates and pauses between stages as yours to answer in Head Chef. Both Desktop and TUI are read-only.
- **Event-driven refresh:** `escoffier.rail` emits an optional `changed` event (`{ profile, rev }`) on Pass writes so connected clients coalesce refreshes immediately alongside focus, reconnect, and configured `autoRefreshSeconds` fallback polling.
- **Home Head Chef observe-only registrations:** Projects added through Home Head Chef conversational onboarding (see [Register a project](tools.md#register-a-project)) appear in **Stations** on the next live refresh without a restart, with `capacity` left `null`. They remain persistent local observe-only metadata under the same privacy and read-only contract—no permissions granted, no automatic dispatch, and no edits to the target repository.
- **Same privacy and read-only contract:** Stations expose no sources, task records, dependency links, session bindings, raw briefs or mutation controls.

## Automations tab

Both OpenCode Desktop (**Automations** tab, sidebar **Automations** button when jobs exist, and **Escoffier: Open Automations**) and OpenCode Terminal (`/rail automations`, or `a` / `Tab` inside `/rail`) display the optional, redacted `automations` array returned by `escoffier.rail`.

At Home HQ (the registered Head root), the count includes all jobs allowed by the effective policy across stations, including paused and dry-run jobs. At other Home locations and throughout Work, it includes only jobs registered at the current root.

- **Measured vs unknown data:** Cards show scoped `jobId`, kind (`Deterministic` / `Agent`), status (`Active`, `Paused`, `Running`, `Error`, or `Unknown`), scoped station(s), repo (when all scoped stations share one repository), cadence (`cron`, `zone`, and `catchupMs` policy), next run, last attempt, last success, redacted error/lock reasons, active GitHub issue and order links, measured run/agent/skip counts, and expandable history (up to 20 entries with precheck skip breakdowns). When a server snapshot omits `automations`, the UI shows **Automation inventory unknown** rather than `No automations configured` (`[]`). Nullable counts (`counts.runs`, `counts.agents`, `counts.skips`) display **Unknown** rather than coercing missing data to `0`, and missing timestamps display **Unknown** when no schedule record exists (or **Never** when a schedule record exists with no attempt/success yet).
- **Safe links:** Issue links are rendered as clickable external links only when they strictly match `https://github.com/<owner>/<repo>/issues/<N>`; malformed or non-HTTPS URLs are rejected. Order links jump to the **Board** tab and isolate the linked `orderId`.
- **Consent-gated controls (zero idle AI calls):** Rendering, polling, switching tabs, and clicking refresh never prompt a model or mutate schedules. Clicking **Run now**, **Pause**, or **Resume** never mutates state directly and never bypasses `pass_schedule` or consent verification: when `controls.available` is `true` (Head location with `head-chef` enabled), it displays an explicit consent-required banner with the exact `pass_schedule({ jobId, action })` command to run in Head Chef; when `controls.available` is `false` or unknown on an older server snapshot, the buttons are disabled with safe guidance. Desktop GUI keeps `capabilities = ["server-rpc"]` only.

## Live board, searchable history and pagination

- **Live board (empty query):** Displays active tasks, **failures** (which stay visible in `orders` once unheld and no sibling nodes remain active; otherwise `cooking`), and recently **served** cards within `servedRetentionHours`, using balanced column ordering across `orders`, `cooking` and `served`.
- **Served includes parked tickets; failures stay visible.** Parking is neutral. Unparked failures stay outside `served` and are never hidden by `servedRetentionHours`.
- **Legacy retention (`updatedAt: null`):** Legacy served cards without a reliable `updatedAt` timestamp stay visible on the live board rather than being hidden by `servedRetentionHours`.
- **Served retention only hides—it never purges.** `servedRetentionHours` is a display filter on the live board only. When a served card ages past the retention window, The Rail hides it from the live view; **no records are deleted, purged or compacted from `pass.sqlite`**. Older served cards remain durable in The Pass and accessible through history.
- **Searchable history:** Enter `*` for full history across all columns regardless of `servedRetentionHours`, or enter a query (up to 256 characters) for case-insensitive substring matching on card `id`, `column`, `stage`, `agent`, `stations` and node `id`, `station`, `state`, `phase`, `nodeStage`, `progress.title` or PR number (`#6` / `pr #6`). **There is no source search**, because sources are not exposed by The Rail.
- **Page size and page-local indicators:** Both live and history snapshots return at most **60 cards per page** (`offset` pagination). When results span multiple pages, approval and blocked indicator badges in both Desktop GUI and Terminal TUI reflect **page-local** counts for the currently loaded page.

## Terminal keyboard shortcuts (`/rail`)

| Keys | Action |
|---|---|
| `Tab` | Cycle between `Board`, `Stations` and `Automations` views |
| `s` / `a` | Toggle `Stations` or `Automations` view |
| `x` | Dismiss the schedule control guidance notice (`Automations` view) |
| `f` | Cycle `Stations` filter (`All` / `In Pass` / `Pass idle`) in `Stations` view |
| `left` / `h`, `right` / `l` | Previous / next column (board view) |
| `1`, `2`, `3` | Jump to `Orders`, `Cooking` or `Served` column (board view), or filter `All`, `In Pass` or `Pass idle` (`Stations` view) |
| `down` / `j`, `up` / `k` | Next / previous card or station (scrolls viewport to keep the selected item visible) |
| `g` / `Home`, `Shift+G` / `End` | First / last card in the current column, or first / last station in `Stations` view |
| `Enter` / `Space` | Open or close the selected task detail view (board view) |
| `o` | Toggle order isolation filter for the selected task's order across all lanes |
| `/` | Open search prompt (switches to board view if in `Stations`) |
| `Shift+H` | Toggle full history (`*`) vs live board (switches to board view if in `Stations`) |
| `c` | Clear order isolation filter or search and return to the live board, or reset the `Stations` filter to `All` |
| `[` / `PageUp`, `]` / `PageDown` | Previous / next page (60 cards per page, board view) |
| `r` | Manual refresh |
| `Esc` / `q` | Close detail view, clear order isolation filter, or exit the Rail board |

## Refresh, stale indicator and errors

- **Auto-refresh:** Controlled by `autoRefreshSeconds` (integers `5..300`, default `10`). A `0` interval is not accepted by configuration.
- **Desktop GUI:** Tracks snapshot freshness against `asOf` and marks the board stale when `now - asOf` exceeds `max(autoRefreshSeconds * 2, 30)` seconds, shows offline state when the server disconnects, and displays explicit RPC errors.
- **Terminal TUI:** Shows `Syncing…` during refreshes and marks the board `STALE` with the last successful refresh timestamp (`last ok …`) when refreshes are delayed or fail, while keeping the last snapshot visible alongside the error message. The live sidebar tracks live counts independently of the `/rail` board's search or history view.
- **Server errors:** When the Escoffier server plugin is unloaded, denied by policy (`policy_denied`), unavailable (`unavailable`), or rejects bad input (`invalid_input`), The Rail shows the error rather than silently presenting an empty board.

Stale and error states never mutate The Pass, never retry side effects and never prove that an order succeeded or stopped. Check your OpenCode server status and [troubleshooting and recovery](recovery.md).

## Configure The Rail

The `rail` object is **optional** in standalone plugin configuration (`opencode.json` under `plugins[].options.rail`). Omitting `rail` uses all five defaults below.

| Key | Type and range | Default | Meaning |
|---|---|---|---|
| `servedRetentionHours` | integer `1..8760` | `24` | Hours successfully completed (served) cards with a reliable `updatedAt` stay visible on the live board before hiding into history only (no purge; failures and legacy `updatedAt: null` cards stay visible). |
| `autoRefreshSeconds` | integer `5..300` | `10` | Automatic live-board refresh interval in seconds. |
| `showAgent` | boolean | `true` | Show the card's nullable `agent` field when present (never session or station bindings). |
| `showElapsedTime` | boolean | `true` | Show elapsed duration for active and recent cards. |
| `highlightApprovals` | boolean | `true` | Visually highlight cards where `needsApproval` is `true` (read-only indicator). |

### Standalone plugin `options.rail` (`opencode.json`)

Place the optional `rail` object inside the Escoffier plugin's `options`:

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
      "slack": { "enabled": false, "team": null, "channels": [] },
      "rail": {
        "servedRetentionHours": 24,
        "autoRefreshSeconds": 10,
        "showAgent": true,
        "showElapsedTime": true,
        "highlightApprovals": true
      }
    }
  }]
}
```

`servedRetentionHours` accepts integers `1` through `8760` (one hour to one year); `autoRefreshSeconds` accepts integers `5` through `300` (five seconds to five minutes). Non-integers, out-of-range values and unknown keys are rejected. These settings control display only; they never widen permissions, intake mode or approval authority.

OpenCode watches `opencode.json(c)` and reloads configuration on save (use `/reload` to force a refresh). In Desktop, updating plugin files triggers a capability re-approval prompt.

## Set up The Rail

1. Clone a reviewed **0.4.0** checkout of `patrick-leb/escoffier` and run `npm ci --ignore-scripts`.
2. Optionally add `options.rail` to the Escoffier plugin entry in your registered project's `opencode.json` (see [Local setup](install.md#3-register-one-home-station)). Do not add the server plugin to global `~/.config/opencode/opencode.json(c)`.
3. Run `/reload` (or launch `opencode --standalone` in the registered project). Open `/rail` in Terminal, or connect OpenCode Desktop 2.6.7 to that server, verify the `server-rpc`-only trust prompt, and click **Open Rail** or **Stations**.

## Upgrade and rollback

Policy version remains `1` and Pass schema remains `1`. Because `rail` is optional, an existing `opencode.json` continues to work with default Rail settings after upgrading to 0.4.0.

1. Finish or pause active work and reconcile any outstanding orders, worktrees or pending approvals.
2. Back up your private profile state (`$OPENCODE_KITCHEN_HOME/escoffier/<profile>`, including `policy.json`, `pass.sqlite` and SQLite sidecars) and your separate station boards (`$OPENCODE_KITCHEN_HOME/state/<station>/board.json`).
3. Update the checkout to a reviewed **0.4.0** commit, run `npm ci --ignore-scripts`, optionally add `options.rail` to `opencode.json`, and run `/reload`.
4. To roll back, restore the previous reviewed checkout and `opencode.json` (removing `options.rail` if added) and run `/reload`. Because Pass schema remains `1` and The Rail is read-only, rolling back does not require modifying `pass.sqlite`.

**Next:** [Configuration reference](configuration.md) · [Conversation tools](tools.md#read-status) · [Safety boundaries](safety.md#an-order-is-not-an-approval)
