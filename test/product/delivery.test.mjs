import test from "node:test";
import assert from "node:assert/strict";
import {
  inspect,
  reconcile,
  evaluateCleanup,
  auditExternalMerge,
} from "../../src/product/index.js";

const WORK_STATION = {
  stationId: "core",
  profile: "work",
  repoRoot: "/srv/orchard/core",
  sharedPaths: ["packages/**", "package.json"],
  sensitivePaths: ["**/migrations/**", "**/auth/**", ".gitlab-ci.yml"],
  forge: { type: "gitlab", baseBranch: "main", mergeMethod: "squash" },
  approvalGate: {
    requireInternalReviewer: true,
    requireExternalApproval: true,
    minExternalApprovals: 1,
    requireAllThreadsResolved: true,
    requireCiGreen: true,
  },
  circuitBreakers: {
    maxInternalReviewRounds: 3,
    maxCiFixRounds: 5,
    maxExternalReviewCycles: 4,
    repeatFailureThreshold: 2,
  },
};

const HOME_STATION = {
  stationId: "demo",
  profile: "home",
  repoRoot: "/srv/home/demo",
  sharedPaths: [],
  sensitivePaths: ["**/auth/**"],
  forge: { type: "github", baseBranch: "main", mergeMethod: "squash" },
  approvalGate: {
    requireInternalReviewer: true,
    requireExternalApproval: false,
    minExternalApprovals: 0,
    requireAllThreadsResolved: false,
    requireCiGreen: true,
  },
  circuitBreakers: {
    maxInternalReviewRounds: 3,
    maxCiFixRounds: 5,
    maxExternalReviewCycles: 3,
    repeatFailureThreshold: 2,
  },
};

const EXPECTED_WORK = {
  forge: "gitlab",
  repo: "orchard/core",
  number: 42,
  base: "main",
  head: "abc1234deadbeef",
};

const EXPECTED_HOME = {
  forge: "github",
  repo: "example/demo",
  number: 7,
  base: "main",
  head: "fedcba987654321",
};

function makeObserved(overrides = {}) {
  return {
    forge: "gitlab",
    repo: "orchard/core",
    number: 42,
    base: "main",
    head: "abc1234deadbeef",
    state: "open",
    mergeSha: null,
    files: ["src/cart.js"],
    ci: "passed",
    approvals: 1,
    unresolved: 0,
    mergeable: true,
    complete: true,
    ...overrides,
  };
}

function makeReview(overrides = {}) {
  return {
    boardEntry: {
      ticket: "ORCH-101",
      state: "MERGE_CHECK",
      headSha: "abc1234deadbeef",
      internalReviewVerdict: "PASS",
      counters: { internalReviewRounds: 0, ciFixRounds: 0, externalReviewCycles: 0 },
      errorSignatures: {},
    },
    head: "abc1234deadbeef",
    sharedAudited: false,
    humanApproved: false,
    ...overrides,
  };
}

// --- inspect() tests ---

test("inspect: returns validated copy for exact normalized shape and null on unavailable/malformed", async () => {
  const valid = makeObserved();
  const res = await inspect(EXPECTED_WORK, async () => valid);
  assert.deepEqual(res, valid);
  assert.notEqual(res, valid);
  assert.notEqual(res.files, valid.files);

  // Extra key rejected ("exactly {...}").
  assert.equal(
    await inspect(EXPECTED_WORK, async () => ({ ...valid, extra: true })),
    null
  );
  // Missing key rejected.
  const { complete: _drop, ...missingKey } = valid;
  assert.equal(await inspect(EXPECTED_WORK, async () => missingKey), null);
  // Invalid state / CI / negative counts rejected.
  assert.equal(await inspect(EXPECTED_WORK, async () => ({ ...valid, state: "draft" })), null);
  assert.equal(await inspect(EXPECTED_WORK, async () => ({ ...valid, ci: "green" })), null);
  assert.equal(await inspect(EXPECTED_WORK, async () => ({ ...valid, approvals: -1 })), null);
  assert.equal(await inspect(EXPECTED_WORK, async () => ({ ...valid, unresolved: 1.5 })), null);
  // Provider throw or null returns null cleanly.
  assert.equal(await inspect(EXPECTED_WORK, async () => null), null);
  assert.equal(
    await inspect(EXPECTED_WORK, async () => {
      throw new Error("network down");
    }),
    null
  );
  // Invalid ref returns null without calling read.
  let called = false;
  assert.equal(
    await inspect({ ...EXPECTED_WORK, number: 0 }, async () => {
      called = true;
      return valid;
    }),
    null
  );
  assert.equal(called, false);
});

// --- reconcile() precedence & gate matrix ---

test("reconcile: missing or incomplete evidence waits for open/closed and asks for merged", () => {
  const missing = reconcile({
    station: WORK_STATION,
    expected: EXPECTED_WORK,
    observed: null,
    review: makeReview(),
  });
  assert.equal(missing.action, "wait");
  assert.ok(missing.reasons.includes("missing-evidence"));

  const incompleteOpen = reconcile({
    station: WORK_STATION,
    expected: EXPECTED_WORK,
    observed: makeObserved({ complete: false }),
    review: makeReview(),
  });
  assert.equal(incompleteOpen.action, "wait");
  assert.ok(incompleteOpen.reasons.includes("incomplete-evidence"));

  const incompleteMerged = reconcile({
    station: WORK_STATION,
    expected: EXPECTED_WORK,
    observed: makeObserved({ state: "merged", mergeSha: "9999aaa", complete: false }),
    review: makeReview(),
  });
  assert.equal(incompleteMerged.action, "ask");
  assert.ok(incompleteMerged.reasons.includes("incomplete-merged-evidence"));
});

test("reconcile: identity mismatch always escalates to ask", () => {
  for (const patch of [
    { forge: "github" },
    { repo: "other/repo" },
    { number: 99 },
    { base: "develop" },
    { head: "different999" },
  ]) {
    const res = reconcile({
      station: WORK_STATION,
      expected: EXPECTED_WORK,
      observed: makeObserved(patch),
      review: makeReview(),
    });
    assert.equal(res.action, "ask");
    assert.ok(res.reasons.length > 0);
  }
});

test("reconcile: closed unmerged PR returns closed and never delivers", () => {
  const res = reconcile({
    station: WORK_STATION,
    expected: EXPECTED_WORK,
    observed: makeObserved({ state: "closed", mergeSha: null }),
    review: makeReview(),
  });
  assert.equal(res.action, "closed");
  assert.deepEqual(res.reasons, ["closed-unmerged"]);
});

test("reconcile: open Work PR all clear -> eligible; Home PR needs only internal PASS + green CI", () => {
  const workOk = reconcile({
    station: WORK_STATION,
    expected: EXPECTED_WORK,
    observed: makeObserved(),
    review: makeReview(),
  });
  assert.equal(workOk.action, "eligible");
  assert.deepEqual(workOk.reasons, []);

  const homeOk = reconcile({
    station: HOME_STATION,
    expected: EXPECTED_HOME,
    observed: makeObserved({
      forge: "github",
      repo: "example/demo",
      number: 7,
      head: EXPECTED_HOME.head,
      approvals: 0,
      unresolved: 2,
    }),
    review: makeReview({
      head: EXPECTED_HOME.head,
      boardEntry: {
        ticket: "7",
        state: "MERGE_CHECK",
        headSha: EXPECTED_HOME.head,
        internalReviewVerdict: "PASS",
        counters: { internalReviewRounds: 0, ciFixRounds: 0, externalReviewCycles: 0 },
        errorSignatures: {},
      },
    }),
  });
  assert.equal(homeOk.action, "eligible");
});

test("reconcile: blocks open merge on stale SHA, red CI, unresolved thread, breaker, sensitive, or unaudited shared diff", () => {
  // Stale review SHA -> wait
  const stale = reconcile({
    station: WORK_STATION,
    expected: EXPECTED_WORK,
    observed: makeObserved(),
    review: makeReview({ head: "oldsha000" }),
  });
  assert.equal(stale.action, "wait");
  assert.ok(stale.reasons.includes("stale-review-head"));

  // Red CI -> fix
  const redCi = reconcile({
    station: WORK_STATION,
    expected: EXPECTED_WORK,
    observed: makeObserved({ ci: "failed" }),
    review: makeReview(),
  });
  assert.equal(redCi.action, "fix");
  assert.ok(redCi.reasons.includes("ci-failed"));

  // Unresolved discussion -> fix
  const unresolved = reconcile({
    station: WORK_STATION,
    expected: EXPECTED_WORK,
    observed: makeObserved({ unresolved: 2 }),
    review: makeReview(),
  });
  assert.equal(unresolved.action, "fix");
  assert.ok(unresolved.reasons.some((r) => r.startsWith("unresolved-threads:2")));

  // Circuit breaker tripped -> ask (precedes fix!)
  const breakerReview = makeReview();
  breakerReview.boardEntry.counters.ciFixRounds = 5;
  const breaker = reconcile({
    station: WORK_STATION,
    expected: EXPECTED_WORK,
    observed: makeObserved({ ci: "failed" }),
    review: breakerReview,
  });
  assert.equal(breaker.action, "ask");
  assert.ok(breaker.reasons.some((r) => r.startsWith("circuit-breaker:ci-fix-rounds")));

  // Sensitive path without human approval -> ask (even with ./ prefix normalization!)
  const sensitive = reconcile({
    station: WORK_STATION,
    expected: EXPECTED_WORK,
    observed: makeObserved({ files: ["./src/auth/token.js"] }),
    review: makeReview({ humanApproved: false }),
  });
  assert.equal(sensitive.action, "ask");
  assert.ok(sensitive.reasons.some((r) => r.startsWith("sensitive-paths-approval-required")));

  // Sensitive path with human approval bound to current SHA + green gates -> eligible
  const sensitiveApproved = reconcile({
    station: WORK_STATION,
    expected: EXPECTED_WORK,
    observed: makeObserved({ files: ["src/auth/token.js"] }),
    review: makeReview({ humanApproved: true }),
  });
  assert.equal(sensitiveApproved.action, "eligible");

  // Sensitive path with human approval bound to current SHA CANNOT override failed CI!
  const sensitiveRedCi = reconcile({
    station: WORK_STATION,
    expected: EXPECTED_WORK,
    observed: makeObserved({ files: ["src/auth/token.js"], ci: "failed" }),
    review: makeReview({ humanApproved: true }),
  });
  assert.equal(sensitiveRedCi.action, "fix");

  // Sensitive path with stale human approval -> ask
  const sensitiveStale = reconcile({
    station: WORK_STATION,
    expected: EXPECTED_WORK,
    observed: makeObserved({ files: ["src/auth/token.js"] }),
    review: makeReview({ humanApproved: true, head: "olderhead123" }),
  });
  assert.equal(sensitiveStale.action, "ask");
  assert.ok(sensitiveStale.reasons.some((r) => r.startsWith("sensitive-paths-approval-stale")));

  // Unaudited shared diff -> wait (not eligible)
  const unauditedShared = reconcile({
    station: WORK_STATION,
    expected: EXPECTED_WORK,
    observed: makeObserved({ files: ["packages/sdk/index.js"] }),
    review: makeReview({ sharedAudited: false }),
  });
  assert.equal(unauditedShared.action, "wait");
  assert.ok(unauditedShared.reasons.some((r) => r.startsWith("shared-paths-audit-pending")));

  // Audited shared diff -> eligible
  const auditedShared = reconcile({
    station: WORK_STATION,
    expected: EXPECTED_WORK,
    observed: makeObserved({ files: ["packages/sdk/index.js"] }),
    review: makeReview({ sharedAudited: true }),
  });
  assert.equal(auditedShared.action, "eligible");

  // Non-mergeable -> wait
  const conflict = reconcile({
    station: WORK_STATION,
    expected: EXPECTED_WORK,
    observed: makeObserved({ mergeable: false }),
    review: makeReview(),
  });
  assert.equal(conflict.action, "wait");
  assert.ok(conflict.reasons.includes("not-mergeable"));
});

test("reconcile: merged PR ignores current mergeability; verified squash -> external-merge; bypassed gate -> ask", () => {
  // Verified external squash merge (mergeSha != head, mergeable: false ignored after merge).
  const verifiedMerged = reconcile({
    station: WORK_STATION,
    expected: EXPECTED_WORK,
    observed: makeObserved({
      state: "merged",
      mergeSha: "squash987654",
      mergeable: false,
    }),
    review: makeReview(),
  });
  assert.equal(verifiedMerged.action, "external-merge");

  // Missing merge receipt -> ask.
  const noReceipt = reconcile({
    station: WORK_STATION,
    expected: EXPECTED_WORK,
    observed: makeObserved({ state: "merged", mergeSha: null }),
    review: makeReview(),
  });
  assert.equal(noReceipt.action, "ask");
  assert.ok(noReceipt.reasons.includes("missing-merge-receipt"));

  // Bypassed approval or sensitive gate -> ask (never silently certify compliance).
  const bypassedApproval = reconcile({
    station: WORK_STATION,
    expected: EXPECTED_WORK,
    observed: makeObserved({ state: "merged", mergeSha: "squash987654", approvals: 0 }),
    review: makeReview(),
  });
  assert.equal(bypassedApproval.action, "ask");
  assert.ok(bypassedApproval.reasons.some((r) => r.startsWith("insufficient-approvals")));

  const bypassedSensitive = reconcile({
    station: WORK_STATION,
    expected: EXPECTED_WORK,
    observed: makeObserved({
      state: "merged",
      mergeSha: "squash987654",
      files: ["db/migrations/001.sql"],
    }),
    review: makeReview({ humanApproved: false }),
  });
  assert.equal(bypassedSensitive.action, "ask");
  assert.ok(bypassedSensitive.reasons.some((r) => r.startsWith("sensitive-paths-unapproved")));
});

// --- auditExternalMerge() tests ---

test("auditExternalMerge: verified external squash twice -> no merge call, one closure, dirty tree preserved", () => {
  const mergedObserved = makeObserved({
    state: "merged",
    mergeSha: "squash987654",
    mergeable: false,
  });
  const dirtyCleanup = {
    expected: {
      worktreePath: "/home/user/.opencode-kitchen/worktrees/core/orch-101",
      registeredRoot: "/home/user/.opencode-kitchen/worktrees",
      branch: "chef/core/orch-101",
      head: EXPECTED_WORK.head,
    },
    observed: {
      verified: true,
      exists: true,
      canonicalPath: "/home/user/.opencode-kitchen/worktrees/core/orch-101",
      isSymlinkEscape: false,
      branch: "chef/core/orch-101",
      head: EXPECTED_WORK.head,
      trackedDirty: true,
      stagedDirty: false,
      untrackedFiles: [],
      ignoredFiles: [],
      activeCooks: 0,
    },
  };

  // First observation: records closure, refuses dirty cleanup, never merges.
  const first = auditExternalMerge({
    station: WORK_STATION,
    expected: EXPECTED_WORK,
    observed: mergedObserved,
    review: makeReview(),
    cleanup: dirtyCleanup,
  });
  assert.equal(first.action, "external-merge");
  assert.equal(first.attribution, "external");
  assert.equal(first.mergeKind, "merge-or-squash");
  assert.equal(first.shouldMerge, false);
  assert.equal(first.shouldRecordClosure, true);
  assert.equal(first.alreadyClosed, false);
  assert.equal(first.cleanup.action, "refuse");
  assert.equal(first.cleanup.canDeleteTree, false);
  assert.equal(first.cleanup.canReleaseSlot, false);
  assert.equal(first.cleanup.allowForcedCleanup, false);
  assert.deepEqual(first.cleanup.preserve, {
    branch: true,
    board: true,
    tree: true,
    slot: true,
  });

  // Second observation with recorded closure -> idempotent, zero duplicate closure, tree still preserved.
  const second = auditExternalMerge({
    station: WORK_STATION,
    expected: EXPECTED_WORK,
    observed: mergedObserved,
    review: makeReview(),
    priorClosure: {
      forge: EXPECTED_WORK.forge,
      repo: EXPECTED_WORK.repo,
      number: EXPECTED_WORK.number,
      head: EXPECTED_WORK.head,
      mergeSha: "squash987654",
      effects: { boardReconciled: true, ticketDone: true },
    },
    cleanup: dirtyCleanup,
  });
  assert.equal(second.action, "external-merge");
  assert.equal(second.shouldMerge, false);
  assert.equal(second.shouldRecordClosure, false);
  assert.equal(second.alreadyClosed, true);
  assert.deepEqual(second.pendingSteps, ["preserve-dirty-worktree-and-ask"]);

  // Discrepancy with Escoffier's own merge receipt -> ask.
  const mismatch = auditExternalMerge({
    station: WORK_STATION,
    expected: EXPECTED_WORK,
    observed: mergedObserved,
    review: makeReview(),
    ownReceipt: { mergeSha: "different000" },
  });
  assert.equal(mismatch.action, "ask");
  assert.equal(mismatch.attribution, "discrepancy");
  assert.equal(mismatch.shouldMerge, false);

  // Matching Escoffier's own merge receipt -> attributed to escoffier.
  const own = auditExternalMerge({
    station: WORK_STATION,
    expected: EXPECTED_WORK,
    observed: mergedObserved,
    review: makeReview(),
    ownReceipt: { mergeSha: "squash987654" },
  });
  assert.equal(own.action, "external-merge");
  assert.equal(own.attribution, "escoffier");
  assert.equal(own.shouldMerge, false);

  // Conflicting priorClosure receipt -> ask.
  const conflictClosure = auditExternalMerge({
    station: WORK_STATION,
    expected: EXPECTED_WORK,
    observed: mergedObserved,
    review: makeReview(),
    priorClosure: {
      forge: EXPECTED_WORK.forge,
      repo: EXPECTED_WORK.repo,
      number: EXPECTED_WORK.number,
      head: EXPECTED_WORK.head,
      mergeSha: "earlier-other-sha",
    },
  });
  assert.equal(conflictClosure.action, "ask");
  assert.ok(conflictClosure.reasons.includes("closure-receipt-conflict"));
});

// --- evaluateCleanup() (B+D cleanup matrix) ---

test("evaluateCleanup: refuses dirty, ignored, untracked, mismatched branch/head/path, symlink escape, active cooks, or unverifiable tree", () => {
  const baseExpected = {
    worktreePath: "/home/user/.opencode-kitchen/worktrees/core/orch-101",
    registeredRoot: "/home/user/.opencode-kitchen/worktrees",
    branch: "chef/core/orch-101",
    head: "abc1234deadbeef",
    delivered: true,
  };
  const baseObserved = {
    verified: true,
    exists: true,
    canonicalPath: "/home/user/.opencode-kitchen/worktrees/core/orch-101",
    isSymlinkEscape: false,
    branch: "chef/core/orch-101",
    head: "abc1234deadbeef",
    trackedDirty: false,
    stagedDirty: false,
    untrackedFiles: [],
    ignoredFiles: [],
    activeCooks: 0,
  };

  const cases = [
    ["tracked dirty", { trackedDirty: true }, /dirty-tracked-files/],
    ["staged dirty", { stagedDirty: true }, /dirty-staged-files/],
    ["untracked files", { untrackedFiles: ["scratch.txt"] }, /dirty-untracked-files/],
    ["ignored files", { ignoredFiles: [".env.local"] }, /dirty-ignored-files/],
    ["mismatched branch", { branch: "chef/core/other" }, /branch-mismatch/],
    ["protected branch", { branch: "main" }, /protected-branch/],
    ["mismatched head", { head: "0000000" }, /head-mismatch/],
    ["mismatched path", { canonicalPath: "/tmp/other" }, /path-mismatch/],
    ["symlink escape", { isSymlinkEscape: true }, /symlink-escape/],
    ["active cooks", { activeCooks: 1 }, /active-cooks/],
    ["unverifiable", { verified: false }, /unverifiable-worktree/],
    ["unknown cleanliness", { ignoredFiles: null }, /unknown-cleanliness/],
  ];

  for (const [label, patch, pattern] of cases) {
    const res = evaluateCleanup({
      station: WORK_STATION,
      expected: baseExpected,
      observed: { ...baseObserved, ...patch },
      capabilities: { nonForcingCleanupSupported: true },
    });
    assert.equal(res.action, "refuse", label);
    assert.equal(res.canDeleteTree, false, label);
    assert.equal(res.canReleaseSlot, false, label);
    assert.equal(res.allowForcedCleanup, false, label);
    assert.deepEqual(res.preserve, { branch: true, board: true, tree: true, slot: true }, label);
    assert.ok(res.reasons.some((r) => pattern.test(r)), `${label}: ${res.reasons.join(",")}`);
  }

  // Clean tree but unsupported non-forcing cleanup -> supervised handoff (never forced cleanup).
  const supervised = evaluateCleanup({
    station: WORK_STATION,
    expected: baseExpected,
    observed: baseObserved,
  });
  assert.equal(supervised.action, "supervised-cleanup");
  assert.equal(supervised.canDeleteTree, false);
  assert.equal(supervised.canReleaseSlot, false);
  assert.equal(supervised.allowForcedCleanup, false);

  // Clean tree with non-forcing cleanup supported -> cleanup (slot waits for verified absence).
  const cleanReady = evaluateCleanup({
    station: WORK_STATION,
    expected: baseExpected,
    observed: baseObserved,
    capabilities: { nonForcingCleanupSupported: true },
  });
  assert.equal(cleanReady.action, "cleanup");
  assert.equal(cleanReady.canDeleteTree, true);
  assert.equal(cleanReady.canReleaseSlot, false);
  assert.equal(cleanReady.allowForcedCleanup, false);

  // Verified absent after delivery -> release slot.
  const absent = evaluateCleanup({
    station: WORK_STATION,
    expected: baseExpected,
    observed: { verified: true, exists: false, activeCooks: 0 },
  });
  assert.equal(absent.action, "release");
  assert.equal(absent.canDeleteTree, false);
  assert.equal(absent.canReleaseSlot, true);
  assert.equal(absent.allowForcedCleanup, false);

  // Unverified delivery -> refused even if tree is absent or clean.
  const undelivered = evaluateCleanup({
    station: WORK_STATION,
    expected: { ...baseExpected, delivered: false },
    observed: { verified: true, exists: false, activeCooks: 0 },
  });
  assert.equal(undelivered.action, "refuse");
  assert.equal(undelivered.canReleaseSlot, false);
  assert.ok(undelivered.reasons.includes("delivery-unverified"));

  // Path outside registered root -> refused.
  const outsideRoot = evaluateCleanup({
    station: WORK_STATION,
    expected: {
      ...baseExpected,
      worktreePath: "/tmp/outside/orch-101",
      registeredRoot: "/home/user/.opencode-kitchen/worktrees",
    },
    observed: {
      ...baseObserved,
      canonicalPath: "/tmp/outside/orch-101",
    },
    capabilities: { nonForcingCleanupSupported: true },
  });
  assert.equal(outsideRoot.action, "refuse");
  assert.ok(outsideRoot.reasons.includes("outside-registered-root"));
});

test("reconcile: a Home station may turn the CI gate off, Work may not, and review stays required", () => {
  const off = (station) => ({ ...station, approvalGate: { ...station.approvalGate, requireCiGreen: false } });
  const home = (ci, verdict = "PASS") => reconcile({
    station: off(HOME_STATION),
    expected: EXPECTED_HOME,
    observed: makeObserved({ forge: "github", repo: "example/demo", number: 7, head: EXPECTED_HOME.head, ci }),
    review: makeReview({
      head: EXPECTED_HOME.head,
      boardEntry: { ticket: "7", state: "MERGE_CHECK", headSha: EXPECTED_HOME.head, internalReviewVerdict: verdict, counters: {}, errorSignatures: {} },
    }),
  }).action;
  assert.equal(home("unknown"), "eligible");
  assert.equal(home("unknown", "PENDING"), "wait");
  const work = reconcile({ station: off(WORK_STATION), expected: EXPECTED_WORK, observed: makeObserved({ ci: "unknown" }), review: makeReview() });
  assert.deepEqual(work, { action: "wait", reasons: ["ci-unknown"] });
});
