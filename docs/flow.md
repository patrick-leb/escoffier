# Roles, decisions and handoffs

[Handbook](../README.md) · Design preview

The diagram shows a configured deployment. By default, valid dispatch and schedule proposals go ahead without a separate approval prompt; install a [`verifyConsent` wrapper](approvals.md) to require one. Jira requires [verified MCP scope](providers.md#verify-one-work-jira-scope).

## Who does what?

```text
1  You, the Executive Chef
             ↕ proposals and verified decisions
2  Head Chef          Sous Chef (repairs the kitchen, opt-in)
             ↕ confirmed orders and status
3  The Pass ← scoped candidates ── Aboyeur
          ↙     ↘
4   Station A   Station B       independent OpenCode roots
        ↓           ↓
5   Cook team   Cook team       native child sessions
```

1. **You** own priorities, exceptions and sensitive decisions. You remain the final authority—never delegate approvals to an agent.
2. **Head Chef** is the conversation, not a code editor or approver. **[Sous Chef](sous-chef.md)** is an opt-in check that orders a fix with a regression test when the kitchen itself hits a problem.
3. **The Pass** records orders, decisions, reservations and outstanding effects. **Aboyeur** brings in candidates, not assignments. The Work-only **Maître d’Hôtel** handles narrowly scoped Slack questions separately; a message is not an order.
4. Each **Chef de Partie** runs an independent station. One busy project should not interrupt a turn in another. A station can own several tickets up to its configured limit.
5. **Cooks** explore, implement, review or fix in the assigned ticket worktree. They report to the station, not directly to you. No source edits in the primary checkout.

## What can start?

Think of a station with two slots. Its board lists ticket 31. The Pass also holds ticket 31. That is **one** occupied slot, not two. Ticket 32 may start if its prerequisites are done, its source is free and the operator permits it. A second station cannot claim ticket 31 just because it has spare capacity.

Completion and cleanup are different. A successfully delivered change can unblock another project while its worktree still occupies a slot. A failed prerequisite never counts as delivered. Ambiguous ticket mappings block admission. [Slot release](recovery.md#no-free-slots) requires verified absence or, for failed work, a verified clean, saved checkout.

## What counts as delivery?

```text
Authorized order → reservation → verified claim if needed → isolated tree
  → coding → internal review → PR or MR → CI and external review
  → merge check → verified merge → tracker and board reconciliation
```

Read this left to right. An internal review failure returns to coding. A failed check or actionable review goes to a fixer, then back through review on the new revision. Repeated failures stop at the station's configured limit. Report-only work ends with the station's answer instead of opening a change. [Admin orders](tools.md#manage-issues-and-milestones) skip all of this too: they change GitHub issues and milestones, and end when the host has read each one back.

The ledger records intent, the `worktree` space records active worktrees (with read-only fallback to legacy `board.json`), and the forge proves what merged. The worker is event-driven via Pass `onWrite` (with cross-process file watch) and a single exact-deadline timer for schedules, retries, follow-through, and external-merge checks. Each active non-observe station keeps one persistent `supervisor:<stationId>` session (zero WIP slots) alongside per-order cook sessions, and consolidates station knowledge on pre-compaction hooks into one capped `knowledge` record per station. A queued prompt, an idle session or a closed pull request alone proves none of those outcomes. [Review the delivery gates](safety.md#before-a-merge).

**Next:** [Configure the boundaries](configuration.md) · [Plan a multi-station feature](recipes.md#split-a-feature-across-stations)
