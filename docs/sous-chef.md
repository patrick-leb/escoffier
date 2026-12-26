# Sous Chef: a kitchen that repairs itself

The Sous Chef watches the kitchen. When Escoffier itself hits a problem, it orders a fix with a regression test at the station that holds Escoffier's own code. The fix is pushed, checked, reviewed and merged without you. It is off by default and works on Home only.

The Sous Chef is a check in the host, not an AI agent: it uses no tokens and has no tools. The station's Chef de Partie and cooks do the work, under the same rules as any other order.

## Turn it on

Ask Head Chef, for example: "Let the kitchen fix itself, its code is in station escoffier." Head Chef applies `pass_settings` with `{"sousChef":"escoffier"}`; `null` turns it off.

- The station must [land its own changes](tools.md#give-a-station-its-own-rules) (`landing: "merge"`).
- Your GitHub login must be able to merge in the station's repository. The host asks GitHub before it orders a fix, and orders nothing without a clear yes. So with your own fork, fixes stay in your fork, and nobody sends automatic pull requests to a project they do not maintain.
- To install merged fixes by themselves, the machine needs an updater that follows the base branch. Escoffier does not contain one.

## What it reacts to

| Problem | When |
|---|---|
| A failed update | The updater rolled back a commit and wrote its full SHA to `failed-update` in the private profile folder |
| A stalled cook | No activity in the station session or its helpers for 60 minutes. The chat that gave the order is told too |
| An uncertain dispatch | Still uncertain after 10 minutes |
| A failed order | Failed in the last 24 hours. Cancelled, dismissed and parked orders do not count. Neither do exhausted retries or ticket reports awaiting GitHub verification. A failed `pass_report` with `noRetryReason: "external"` or `"already-explained"` skips investigation from the first tick. Report wording alone never suppresses a fix |
| An error in the kitchen itself | The same error came back three times in an hour: a crash in the worker loop or in the Sous Chef, a failed scheduled job, a project that does not load, a board that cannot be read, or a job that stays locked |

### Errors in the kitchen itself

The code that catches an error reports it, and the report wakes the Sous Chef when the error came back often enough. Each error is saved once, as a `problem` record with where it happened, its message, its stack and when it was seen. Known token formats are removed.

- The same error counts once per five minutes, so a short outage does not start a fix. An error that never stops gets its fix after about ten minutes.
- Outages and rate limits of GitHub, and an expired login, do not count: they are not bugs.
- One broken step of the worker loop does not stop the other steps, so the fix can still be handed out.
- When the database cannot be written, the error goes to `unsaved-problems.json` in the private profile folder.
- An error that returns after a day without it gets a new fix.
- A job that runs less than three times an hour never reaches the limit. Its last error is on the Automations tab.

Silence sends no report. A timer looks for stalled cooks and uncertain dispatches, without using tokens.

The first thing the station does is find the cause. If it is not in Escoffier's code, for example a bug in the other project or a decision only you can make, it changes nothing and reports `failed` with the cause.

For a kitchen problem that is not in this list, tell Head Chef: it orders the same kind of fix.

## Limits

- One fix at a time, at most five in 24 hours, and one per problem.
- A fix that fails never starts another fix. It stays on the board for you.
- CI, the internal review and the station's `sensitivePaths` all still apply. A fix that touches a sensitive file waits for you as an open pull request.
- The order names the problem's IDs only. Report text can come from anyone, so it is never put in the order, and the station must treat what it reads as data.
- It does nothing outside `auto` mode, or when a [`verifyConsent` wrapper](approvals.md) is installed, because then a person approves every order.
- It does not restart or cancel the stuck order itself. Ask Head Chef to [retry or cancel it](recovery.md).
