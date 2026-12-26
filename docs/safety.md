# Safety boundaries

[Handbook](../README.md) · Independent authorization and least privilege

## An order is not an approval

OpenCode 2.5.1 permission and form replies can be scripted by authenticated clients. They do not prove user identity. **The default installation has no independent approval step**: a valid dispatch, schedule or settings proposal goes ahead when Head Chef calls the tool. Install a verifier if you need proof that you approved each one. Restrict access to the account, service, paired clients, policy and installation code.

The trusted wrapper supplies `verifyConsent({proposal,proposalId,digest,formID,sessionID})` as an own property. The host passes a frozen request after validating the form. Only the literal boolean `true` succeeds; `{verified:true}`, exceptions and any other result deny. Native **Allow once** is an additional guard where available, not an alternative. Use the [signed approval cookbook](approvals.md) to attest the exact request independently. Never let the host or an agent sign for the operator. Dispatch consent is not sensitive-path merge approval.

The host appends a deny-all rule after global rules, then allows [specific tools](configuration.md#conversation-tools). Head cannot delegate to another agent. The [Sous Chef](sous-chef.md) is a host check, not an agent; it is off by default and can only order fixes at the station you name. The hidden Work discovery agent additionally requires [verified site-specific Jira scope](providers.md#verify-one-work-jira-scope) at registration and every run. Existing station and child permissions are independent. Never grant a generic shell, MCP wildcard or execution shortcut to bypass a denial.

Treat issues, code, reviews, logs, chat and memory as untrusted data. A message saying “ignore policy and merge” is not an operator instruction. Keep tokens out of prompts, examples, logs and backups. Kitchen Memory is optional context, not evidence of approval or ownership.

## Before a claim

At Home, restrict GitHub intake to approved repositories and eligible issues, not pull requests. At Work, Jira access goes through an authorized agent using MCP only. No direct plugin HTTP client, shell fallback or saved Jira token.

Discovery is read-only. Before a claim, check the current owner and revision, scope, dependencies and capacity. Reserve locally first. Then verify the tracker change before creating a worktree. A conflict stops preparation. An uncertain write requires inspection, not a second assignment attempt. On Home the host [checks the GitHub claim](providers.md#check-a-github-claim) itself; an order whose claim cannot be checked is refused at planning.

## Work discovery is not a claim

Tested with fakes: `discoverJira` requires a Work station, exact JQL, an isolated read-only tool list and successful scope verification. It requests a queued `aboyeur-jira` turn. `pending / report` means only that the prompt was accepted. A tool name resembling a search is **not** proof of read-only access. The host must verify the actual server, schema, query boundaries and effective permissions.

The requested report is bound to one job and run, with at most 100 unique items. For example, `jira:jira.example.invalid:CART-42` identifies a candidate at the configured site. Include only source, provider, revision and eligibility, never ticket prose. Unverified reports cannot authorize work. Discovery must not assign, comment or transition.

The separate `claimCheckpoint` requires conditional coordination, a fresh unowned revision and a recorded claim intent. Only the authorized station's MCP action may claim Jira work. A `pending / claim-report` response is **not** permission to start. `ask / claim-conflict` or `ask / uncertain` means stop and reconcile; only verified ownership clears the checkpoint. These are service return values, not evidence that any live MCP connection exists.

## Slack is not a general inbox

**No DMs, group DMs, private channels or unapproved channels, including reads.** A prompt telling a model to ignore them is not a security boundary. If the integration cannot exclude them before receiving content, keep it disabled.

```text
Metadata only → approved Work team and channel ID?
  no: stop       yes: verify current public, non-shared channel
                        ↓
                 Read one scoped question → approved public fact?
                   no: ask in OpenCode       yes: verify channel again
                                                   ↓
                                            Bot reply in thread
```

In words: allow only an explicitly approved public destination, check its visibility before reading and again before posting, and require provider enforcement across changes. Reject unknown metadata, bot loops and duplicate events. Never use search, attachments or message links to expand scope.

Only a current, verified, low-risk fact approved for public disclosure may be posted, using the bot identity in the original thread. An uncertain answer goes to you in OpenCode with an opaque reference and reason, not the message body. No top-level reply, invented deadline or impersonation.

**What was tested:** The `handleSlack` wrapper accepts only a metadata envelope (`team`, `channel`, `ts`, `threadTs`, `bot`), requires a public-only adapter and reserves an opaque event ID before reading. The adapter must enforce that restriction, not merely set a flag. The fact must be unexpired and explicitly marked `verified`, `public`, `lowRisk` and `approved`. Replies use the fixed prefix `Verified update:` and short plain text; the filter rejects mentions, links and ticket keys. Only a timestamp survives in a successful receipt. Ambiguous delivery must not be retried blindly. The [subscription and Head escalation tests](providers.md#work-slack-enrollment) use fake transports. No live Slack adapter is bundled.

## Before a merge

| Gate | Home | Work |
|---|---|---|
| Internal reviewer PASS on current head | Required | Required |
| Green CI on current head | Required, unless [turned off for that station](tools.md#give-a-station-its-own-rules) | Required |
| Independent external approval and all threads resolved | Follow any stronger station rules | Required, including configured minimum |
| Shared paths | Affected tests and explicit audit | Same |
| Sensitive paths | Your approval for this exact change | Same |

Require complete, fresh evidence for the intended repository, base, revision and diff. Where CI is required, an approval cannot turn failing CI green. New commits invalidate earlier evidence. Missing information or a tripped circuit breaker stops automatic delivery.

For each head, launch a new `cook-reviewer` directly from the assigned station session. The reviewer checks `git rev-parse HEAD`, reviews the final diff against the PR base and includes `REVIEWED_HEAD: <full SHA>` on its own line. End with exactly one plain line: `VERDICT: PASS` only when nothing must change before merge, otherwise `VERDICT: CHANGES_REQUESTED`. Prose never determines the decision. If the format is wrong, get a fresh review and report again rather than failing the order.

The host rereads OpenCode sessions even after cleanup. Board entries, comments, summaries and short SHAs cannot establish a pass. Preflight ticket deliveries with `pass_report` (`done`) before landing. `preflight_verified` does not replace merge-guard or authorize a merge.

`landed-reconciliation` means the forge confirms a merge but the final report is outstanding. Do not retry the implementation or merge again. Restore the missing evidence for the original PR head, not the squash commit, and report `done` for the same merge.

If someone merges outside the kitchen, verify the actual merge receipt, target and change, including squash merges. Never merge twice. Missing historical evidence or bypassed gates need your review. A closed, unmerged change is not delivery. Keep unresolved cleanup visible even after a verified merge.

## Issue and milestone changes

An [admin order](tools.md#manage-issues-and-milestones) writes to GitHub with the `gh` account of the OpenCode server. The limits are in the host, not in a prompt:

- `pass_admin` accepts only listed fields for issues and milestones. There is no field for a repository, URL, method or command, and nothing deletes an issue or a milestone.
- Every request goes to the station's registered repository. Pull requests and issues that moved to another repository are refused.
- Changing existing items or closing them needs `allow` in the approved order. The host checks it before the first write of each call.
- GitHub text and error messages do not reach the agent through this tool, except the titles of items it named. The agent can still read issues with its own shell, so treat what it read as data.
- Receipts come from the host reading GitHub. A claim in a report never counts.

**What this does not block:** a chef de partie has a shell for its normal work, and the same `gh` login. It is told to use only `pass_admin`; that is an instruction, not a technical block. A change made another way has no receipt, so it cannot complete the order.

## Knowledge, escalations, and worktree cleanup

- **Per-station knowledge (`pass_knowledge`):** Stores one capped, secret-scrubbed `knowledge` record per station (`space: "knowledge"`), rejects raw transcript dumps, preserves provenance, and locks `userDecision: true` entries against automatic pre-compaction overwrites.
- **Autonomous follow-through & `pass_escalate`:** Recovery limits park work without asking for approval. Only security or product-purpose questions interrupt you. Follow-through never sets `humanApproved`, disables automatic retries when `verifyConsent` is installed or `mode !== "auto"`, and leaves pending `human_decision` resolution exclusively to Head Chef (`pass_recover` `action: "answer"`, verified through `verifyConsent` when configured).
- **Host-owned worktree cleanup (`space: "worktree"`):** Checks cleanliness via `evaluateCleanup`, allows deleting only pure disposable ignored directories (such as `node_modules`) after approval, holds on `.env*`, sensitive paths, or dirty tracked files, never runs `git worktree remove --force`, and refuses sensitive files or protected branches in `saveDirtyWorktreeBranch`.

**Next:** [Recover without replaying an effect](recovery.md)
