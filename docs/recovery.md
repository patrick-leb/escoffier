# Troubleshooting and recovery

[Handbook](../README.md) · Preview runbook

**Using the offline tutorial?** Start [your first order](first-order.md) and the [two module labs](offline.md) from the repository root. Compare `node --version` with the [runtime requirements](../README.md#requirements). No token or OpenCode service is needed. The ledger states and clock decisions below are implemented locally; host and provider procedures are rollout guidance.

## Pass will not open

The local driver requires a canonical absolute file path, an owner-only `0700` parent directory and `0600` regular files, including SQLite sidecars. Avoid links and shared storage. The current check accepts local disk-backed macOS volumes and recognized Linux filesystems (ext, XFS, Btrfs, tmpfs or overlay). Windows, network and unknown filesystems are not supported. For the lab, pick a private, local temporary volume rather than relaxing permissions.

Schema version 1 is initialized only in an empty database. A profile mismatch, unknown schema or failed integrity check is a stop signal. Do not swap profile names, remove sidecars, change the schema version or create a blank database over existing work. A storage fault can close the handle; stop writes and preserve the database before diagnosis.

## Plugin active but Head Chef missing

Activation alone does not mean policy loading succeeded. Compare the actual server environment and location with the [sandbox layout](install.md#3-register-one-home-station) and [policy settings](configuration.md#operator-environment).

| Diagnostic | Check |
|---|---|
| `installed_profile_mismatch` | `ESCOFFIER_PROFILE` and project `options.profile` must match. |
| `missing_dir`, `missing_file`, `insecure_file_permissions` | Check the selected kitchen home, profile directory, file ownership and modes. |
| `missing_manifest`, `manifest_repo_root_mismatch` | Check every registered root, not just the active project. |
| `options_widens_mode`, `options_widens_jobs` | Reduce the request to the private ceiling. Job objects must match exactly. |
| `head_not_enabled_here` | Open the registered Head root and check effective agent isolation. |
| `trusted_consent_unavailable` | The call was aborted, or the installed [consent verifier](approvals.md) was unavailable. A default installation does not need a verifier. Check the order state, then make a new plan if needed. |
| `unverified_consent_provenance` | Check the signer, full digest filename, form/session binding and deposit timing. A denied decision cannot be reused. |
| `jira_scope_unverified` | Recheck [the actual Work MCP restrictions](providers.md#verify-one-work-jira-scope). A tool name or successful login does not prove isolation. |
| `claim_ownership_unverified` | The issue does not show the station's claim, or `gh` could not read it. Compare it with [the GitHub claim rules](providers.md#check-a-github-claim), then report again. |
| `claim_verifier_unavailable`, `delivery_evidence_unavailable` | The trusted host adapter is missing. Jira orders always need one; use a `direct:` or, on Home, a `build:` source instead. Do not substitute a model assertion or grant more permissions. |

## Read a dispatch record

In the [DAG lab](offline.md#lab-1-release-two-branches-of-an-order), `cart` is an order, `api` a node and `dispatch:cart:api` its one station task. `direct:cart:api` identifies the source of work. `core` is a station, not a worker lease. In a snapshot from `pass.read()`, inspect both the node and task:

| Task state | Node state | Interpretation |
|---|---|---|
| No task yet | `waiting` | Check the result of admission: `blocked` means unfinished predecessors, `full` means capacity, `conflict` can mean an existing owner. |
| `pending` | `reserved` | A slot is held. A worker can lease the task once `due` arrives. |
| `leased` | `reserved` | Compare `worker`, `until`, `attempt` and `fence`. A stale fence or expired lease cannot settle this task. |
| `sent` | `reserved` | Prompt receipt recorded. Check for a terminal report awaiting reconciliation. |
| `uncertain` | `reserved` | The effect may have happened. Inspect evidence, then [cancel or retry](#cancel-or-retry-a-stuck-order). |
| `superseded` | Any | An old attempt of a retried node. The current task is `dispatch:<order>:<node>#<attempt>`. |
| `done`, `parked` or `failed` | Same terminal state | The slot remains occupied until `held` becomes `false`. Only `done` unblocks dependents. |

**Crash after the report:** The station recorded `done`, `parked` or `failed` in `delivery` but the worker stopped before finishing the `sent` task. On the next tick at the active local station, the worker automatically finishes the task from that record if the task ID, station ID and source all match. It does not prompt the station again. A missing, nonterminal or mismatched record cannot finish the task. Check a fresh snapshot after the tick; [slot release](#no-free-slots) is a separate check.

An issue report marked `verification-pending` waits for GitHub. The station retries the read automatically after restart. A mismatch goes back to the cook for correction. Verified `resolved-without-change` counts as `done`; `parked` does not. Start a new order with `replaces` only when explicitly asked to revisit a parked issue.

**Crash before the receipt:** A worker sends `dispatch:cart:api` but stops before recording the receipt. On `recover`, an expired `leased` task becomes `uncertain`, not `pending`. The worker can resolve a matching terminal delivery directly. Otherwise it requires a valid bound root and exact `escoffierDispatchId` in session message metadata to recover `sent`. Any accompanying station, order and node IDs must also agree. A prompt containing the ID, a similar ID (`n1` versus `n10`), a missing binding or compacted history is not proof. With insufficient evidence the hold remains and the worker never automatically requeues the dispatch. Preserve the records for operator review; do not create a replacement order.

Replaying an identical successful operation ID returns the saved receipt, **not** the current task state. Read a fresh snapshot. Never reuse an operation ID with changed inputs. An expired lease does not release a ticket, and a failed delivery is not evidence that cleanup is safe.

## Queued but silent

1. Note the profile, order ID, station, dispatch ID and last confirmed checkpoint. Do not submit another order.
2. Check `opencode service status` if you run an OpenCode background service. Is the registered target location loaded? Is its bound root still using the station agent? Look for a pending permission request.
3. Compare the session history with The Pass and the board. “Queued” is not a station report. A missing receipt after a crash means the prompt **may** have been sent.
4. Hold the slot until the effect is known. Never adopt another session because its title looks right.
5. Ask Head Chef to [cancel or retry the node](#cancel-or-retry-a-stuck-order).

## Cancel or retry a stuck order

Some faults repair themselves. If a worker stops while it creates a station session, another attempt takes over the half-made binding after two minutes. If a dispatch fails **before** the prompt is sent, its task returns to `pending` and tries again after 30, 120 and then every 480 seconds. An ambiguous send is never repeated automatically.

With station supervisors enabled, the host nudges an idle cook up to twice, then notifies the station supervisor. In `auto` mode without a custom `verifyConsent`, it tries up to three guarded retries. **At the limit it parks the failed attempt, not a question for you.** It must prove a live cook has stopped first. Outside `auto` or with `verifyConsent`, the host does not stop or retry a cook automatically. A failed report marked `noRetryReason` skips recovery and Sous Chef investigation immediately.

The Rail and briefing show the reason and a report excerpt. `pass_status` keeps the full report. Head Chef gets one quiet parking notice per attempt. Parking survives restarts, preserves work and releases the slot only after the usual checks. Unrelated orders can continue. Ask Head Chef to retry explicitly to start a new attempt. On upgrade, the host retires matching open supervisor recovery-limit questions without answering them. It leaves other current questions open.

Host-owned worktree cleanup checks cleanliness via `evaluateCleanup`, allows deleting pure disposable ignored directories such as `node_modules`, holds on `.env*` or sensitive paths, and never invokes `git worktree remove --force`.

Dismissal stops supervisor follow-through for the failed attempts it records. If you retry one node, the supervisor can follow up on that new attempt while the other dismissed failures stay quiet.

For the rest, ask Head Chef to cancel or retry the node, with a reason. It calls [`pass_recover`](tools.md#cancel-or-retry-a-stuck-node). If it cannot prove that this is safe, it refuses:

| Reason | What to do |
|---|---|
| `dispatch_in_progress` | The prompt is being sent now. Ask again after `retryAt`, at most a minute later. |
| `report_already_received` | Wait for the station's next tick. If its project is not loaded, open it. |
| `station_session_shared` | Another step of the same order uses the same session, so it cannot be interrupted. Wait until it is idle, or stop or delete that session in OpenCode. |
| `station_session_in_use`, `cook_still_running` | Stop the session in OpenCode, then ask again. |
| `supervised_cleanup_required`, `orphan_worktree_exists` or another [release check](#no-free-slots) | Earlier work may still exist. Save it and clean up its worktree under supervision, then retry. |
| `station_evidence_unreadable`, `kitchen_changed` | Check `pass_status`, then ask again. |

A refused retry may already have stopped the old cook. Then the node is `failed` and keeps its slot until its worktree is cleaned up.

**Limit:** OpenCode reports only the sessions that run in the same server process. Do not run two OpenCode servers on one kitchen: a cook in the other server looks idle. Background shell commands that a cook started are not checked either.

## Admin orders

An admin order that stopped keeps its receipts. Ask Head Chef to [retry it](#cancel-or-retry-a-stuck-order): finished items are recognised, and only the rest is done. See the items and their reasons in `pass_status` with the order's ID, or in [The Rail](rail.md#progress-checklist).

| Reason | What to do |
|---|---|
| `admin_orders_home_only`, `admin_needs_github_station` | Admin orders need the Home profile and a station with a registered GitHub repository. |
| `admin_needs_one_station` | Name areas of one station, or send one node per station with its own brief. |
| `update_not_allowed`, `close_not_allowed` | The order may not change existing items, or close them. If you want that, ask Head Chef for a new order that allows it. |
| `admin_not_verified:nothing_changed` | The station reported done without any receipt. Nothing is accepted from the text alone. |
| `admin_not_verified:unfinished_items` | Some items failed or were not reached. The station sends those again, or withdraws a receipt that was a mistake. |
| `admin_not_verified:items_not_verified` | GitHub no longer shows an item as requested, for example because someone edited it. `changed_since:` names the fields. |
| `not_applied:` with field names | GitHub accepted the request but did not apply it, often because the account has no write access or an assignee is not a collaborator. |
| `github_401`, `github_403`, `github_404` | Check that the server's `gh` account can write issues in this repository. `github_403` and `github_429` can also mean a rate limit; wait, then retry. |
| `github_unreachable` | `gh` is missing, timed out or had no network. |
| `github_422` with field names | GitHub refused that field. |
| `still_on_github` | A receipt cannot be withdrawn, because the item exists and the order changed it. The station corrects the item. |
| `station_repository_changed` | The station now points to another repository. Cancel this order and send a new one. |
| `milestone_not_found` | Create the milestone first, or correct its exact title. |
| `outside_station_repository`, `is_a_pull_request` | The number belongs to something this order may not touch. |

## No free slots

Each tick, including the first after restart, reconciles `sent` and `uncertain` tasks, checks terminal holds at active local stations, then considers new admissions. Terminal nodes can release a slot after verified absence. A direct report-only order has no bypass. Both issue outcomes without a PR use the same non-deleting retirement checks as failed attempts.

1. Check the kitchen home, station, source and [ticket mappings](recipes.md#reconcile-a-legacy-ticket). For a failed node without a PR, the worker can retire an owned Pass worktree or an `ESCALATED`/`FAILED` legacy entry once cooks stop. The checkout must be absent or clean, with any local branch tip reachable from a cached `origin` ref. A local bundle alone does not qualify. Only failed attempts may retain ignored disposable directories such as `node_modules` after a sensitive-file check. Under the manager's `board.json.lock` directory lock, the worker archives the exact entry in `history` so it no longer counts toward `active`. It never deletes the checkout or branch.
2. A missing board or archived ticket alone proves nothing. The worker checks source mappings, board history, candidate paths, the station worktree directory and Git worktree registrations. A matching orphan, unsafe symlink or unverifiable inspection can keep the slot occupied. A pure direct order can release without a board **after** the absence checks pass.
3. For verified unsaved work or an outstanding PR, the worker sends the path and reason to the station Chef de Partie. Busy cooks, uncertain ownership and unsafe paths block release without authorizing a save. The worker rechecks local failed holds within a minute and sends up to two reminders five minutes apart for an unchanged delivered assignment. Check `pass_status` for the hold reason and assignment status. A retained hold still counts against station capacity. Retry refuses a retained checkout or branch until the station reconciles it. Never delete board entries to make space.

Waiting steps downstream of a parked prerequisite appear as parked with the prerequisite's ID. They cannot run unless their prerequisites succeed. A manual retry of a failed prerequisite resets this derived status. A replacement order leaves the old order inactive.

**Interrupted board archive:** Pass records `board-retire` as `preparing` before the worker takes the manager lock. The release transaction changes it to `pending`; confirmed publication changes it to `done`. HQ wakes unloaded stations for either unfinished state on startup and at one-minute intervals. The worker checks for the matching history entry or rechecks the original ticket and checkout before publishing. Only a matching plugin lock from a confirmed dead process on this host can be reclaimed. A changed ticket or an unknown lock keeps manager capacity occupied; have the station verify ownership rather than removing the lock.

## Missed briefing

Check the location, time zone, paused state, last successful run, next due time, skipped slots and age of the oldest active run. A pending agent report prevents overlap. An unloaded location cannot guarantee an on-time run.

The local `retryDue` helper returns the next eligible time for confirmed transient **read** failures after 30, 120 and 480 seconds, respecting longer provider backoff. It returns `null` while paused, after the third retry or for any other reason. It never performs the retry. Stop on authorization failure or an ambiguous write. For Jira, check `opencode mcp list` and use `/mcps` for interactive sign-in. Do not paste credentials into chat. For memory retrieval errors, continue from local evidence with memory disabled.

## Merge confirmed but worktree remains

Was the change merged outside the kitchen? First [audit the receipt and check downstream impact](orchard.md#when-evidence-is-incomplete). A Website follow-up can remain open even after the upstream ticket is closed.

Check for uncommitted, untracked or ignored files, active cooks, unexpected paths, a different branch or head, or incomplete tracker updates. Preserve anything uncertain. **Do not force-delete worktrees as a recovery shortcut.** Keep the slot held until supervised, non-forcing cleanup and board reconciliation are verified.

### Reconcile an externally merged PR stuck behind `ESCALATED`

If a pull request (including a squash merge where `mergeSha !== head`) was merged outside the station while its board entry is `ESCALATED`:

1. Confirm the worktree is clean (no uncommitted, untracked, or ignored work you need to keep) and confirm on the forge that the exact reviewed PR commit is merged with a `mergeSha`.
2. Clear `ESCALATED` on the station's `board.json` **before** running cleanup so the entry retains `internalReviewVerdict: "PASS"` and `headSha` (cleanup archives the entry and removes the live record).
3. From the bound `chef-de-partie` session, call `pass_report` with `outcome: "done"` and the exact `{ forge, repo, number, base, head }` ref. An exact repeat of an already-accepted checkpoint or terminal report returns `{ ok: true, idempotent: true }`; any mismatched field is refused with `conflict`.
4. After `pass_report` accepts `done`, run `worktree.mjs cleanup --final-state MERGED` (set `OPENCODE_KITCHEN_HOME` if using a non-default kitchen home). The next worker tick releases the slot once positive absence checks pass.

If cleanup already archived the ticket, retry step 3 without recreating the active entry. The host checks [archived review evidence](tools.md#let-a-station-land-its-own-changes) only after the forge confirms the merge. Missing or ambiguous evidence still blocks delivery.

Do not fabricate approvals or bypass verification: missing review, stale `headSha`, red CI (when required), unapproved sensitive paths, truncated forge evidence (`complete: false`), missing `mergeSha`, or `ESCALATED`/`CANCELLED` board state still refuse with `delivery_not_verified` and keep downstream `after` nodes waiting.

Orders dispatched before write-once landing binding (`space: "landing"`) have no bound record and fail closed to `pull-request`, so `pass_report(done)` never returns `ready_to_land` for them.

## Pause or roll back

Pause new work and overlapping watchers. Record outstanding provider effects and preserve local changes. Remove only the Escoffier plugin entry from trusted configuration at each location. OpenCode watches configuration; `/reload` forces a refresh. Confirm workers have stopped before restoring or moving state.

Keep a consistent private backup of the stopped ledger and sidecars, boards and worktrees. Restore only with a matching package and schema, then reconcile external effects before resuming one station. Never edit OpenCode's database or restore stale tracker state over a human change. Re-enable legacy watchers only after ownership is clear.

When requesting help, share redacted versions, timestamps, IDs, state and error codes. Exclude ticket bodies, Slack content, prompts, tokens and private repository data.

**Return to:** [Handbook](../README.md) · [The Rail refresh, stale and error states](rail.md#refresh-stale-indicator-and-errors) · [Safety boundaries](safety.md)
