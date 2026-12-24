// Evidence-backed delivery reconciliation, external-merge auditing, and safe cleanup refusal for Unit D.
// Zero side effects, zero provider calls; all external evidence enters via validated inputs or injected ports.

import {
  evaluateCircuitBreakers,
  isNonEmptyString,
  isPlainObject,
  isSafeSha,
  isValidBranch,
  matchPaths,
  validateObserved,
  validateRef,
} from "./validation.js";

const PROTECTED_BRANCHES = new Set(["main", "master"]);

function resolveEffectiveGate(station) {
  const rawGate = isPlainObject(station.approvalGate) ? station.approvalGate : {};
  const isWork = station.profile === "work";
  const rawMin = Number.isSafeInteger(rawGate.minExternalApprovals)
    ? rawGate.minExternalApprovals
    : null;

  const requireExternalApproval = isWork ? true : Boolean(rawGate.requireExternalApproval);
  const minExternalApprovals = isWork
    ? Math.max(1, rawMin !== null ? rawMin : 1)
    : requireExternalApproval
      ? Math.max(1, rawMin !== null ? rawMin : 1)
      : 0;

  return {
    // Station rules can tighten these gates. The one they may drop is CI, on Home, for a project that has none.
    requireInternalReviewer: true,
    requireCiGreen: isWork || rawGate.requireCiGreen !== false,
    requireExternalApproval,
    minExternalApprovals,
    requireAllThreadsResolved: isWork ? true : Boolean(rawGate.requireAllThreadsResolved),
  };
}

function checkIdentityMismatch(expected, observed) {
  const reasons = [];
  if (observed.forge !== expected.forge) {
    reasons.push(`forge-mismatch:${observed.forge}!=${expected.forge}`);
  }
  if (observed.repo !== expected.repo) {
    reasons.push(`repo-mismatch:${observed.repo}!=${expected.repo}`);
  }
  if (observed.number !== expected.number) {
    reasons.push(`number-mismatch:${observed.number}!=${expected.number}`);
  }
  if (observed.base !== expected.base) {
    reasons.push(`base-mismatch:${observed.base}!=${expected.base}`);
  }
  if (observed.head !== expected.head) {
    reasons.push(`head-mismatch:${observed.head}!=${expected.head}`);
  }
  return reasons;
}

function reviewMatchesHead(review, observedHead) {
  if (!isPlainObject(review)) return false;
  if (review.head !== observedHead) return false;
  const boardEntry = isPlainObject(review.boardEntry) ? review.boardEntry : null;
  if (boardEntry && boardEntry.headSha != null && boardEntry.headSha !== observedHead) {
    return false;
  }
  return true;
}

function normalizePosixPath(p) {
  if (typeof p !== "string" || p.length === 0) return "";
  const replaced = p.replace(/\\/g, "/");
  // Trim trailing slash except root "/"
  return replaced.length > 1 ? replaced.replace(/\/+$/, "") : replaced;
}

function isStrictlyInsideRoot(candidatePath, rootPath) {
  const normCandidate = normalizePosixPath(candidatePath);
  const normRoot = normalizePosixPath(rootPath);
  if (!normCandidate.startsWith("/") || !normRoot.startsWith("/")) return false;
  if (normCandidate === normRoot) return false;
  if (normCandidate.split("/").includes("..")) return false;
  const prefix = normRoot === "/" ? "/" : `${normRoot}/`;
  return normCandidate.startsWith(prefix);
}

/**
 * Validate `ref` and read normalized forge evidence via injected `read(ref)` port.
 * Returns validated defensive copy of observed evidence, or `null` on unavailable/malformed data.
 */
export async function inspect(ref, read) {
  const validRef = validateRef(ref);
  if (!validRef || typeof read !== "function") {
    return null;
  }
  let raw;
  try {
    raw = await read({ ...validRef });
  } catch {
    return null;
  }
  if (raw === null || raw === undefined) {
    return null;
  }
  return validateObserved(raw);
}

/**
 * Pure delivery gate reconciliation.
 * Never commands a merge; returns `{ action, reasons }` where action is one of:
 * `wait` | `ask` | `fix` | `eligible` | `closed` | `external-merge`.
 */
export function reconcile({ station, expected, observed, review } = {}) {
  if (!isPlainObject(station)) {
    return { action: "ask", reasons: ["invalid-station"] };
  }
  const validExpected = validateRef(expected);
  if (!validExpected) {
    return { action: "ask", reasons: ["invalid-expected-ref"] };
  }
  if (
    isPlainObject(station.forge) &&
    typeof station.forge.type === "string" &&
    station.forge.type !== "auto" &&
    station.forge.type !== validExpected.forge
  ) {
    return {
      action: "ask",
      reasons: [`station-forge-mismatch:${station.forge.type}!=${validExpected.forge}`],
    };
  }

  // 1. Missing, malformed, or incomplete evidence.
  if (observed === null || observed === undefined) {
    return { action: "wait", reasons: ["missing-evidence"] };
  }

  const validObserved = validateObserved(observed);
  if (!validObserved) {
    if (isPlainObject(observed) && observed.state === "merged") {
      return { action: "ask", reasons: ["malformed-merged-evidence"] };
    }
    return { action: "wait", reasons: ["malformed-evidence"] };
  }

  if (!validObserved.complete) {
    if (validObserved.state === "merged") {
      const mismatches = checkIdentityMismatch(validExpected, validObserved);
      return {
        action: "ask",
        reasons: ["incomplete-merged-evidence", ...mismatches],
      };
    }
    return { action: "wait", reasons: ["incomplete-evidence"] };
  }

  // 2. Identity mismatch.
  const identityMismatches = checkIdentityMismatch(validExpected, validObserved);
  if (identityMismatches.length > 0) {
    return { action: "ask", reasons: identityMismatches };
  }

  // 3. Matching closed unmerged.
  if (validObserved.state === "closed") {
    return { action: "closed", reasons: ["closed-unmerged"] };
  }

  const gate = resolveEffectiveGate(station);
  const sensitiveMatches = matchPaths(validObserved.files, station.sensitivePaths || []);
  const sharedMatches = matchPaths(validObserved.files, station.sharedPaths || []);
  const validReview = isPlainObject(review) ? review : null;
  const boardEntry = validReview && isPlainObject(validReview.boardEntry) ? validReview.boardEntry : null;
  const headMatchedReview = reviewMatchesHead(validReview, validObserved.head);
  const breaker = evaluateCircuitBreakers(boardEntry, station.circuitBreakers);

  // 4. Matching merged (ignore current mergeability after merge).
  if (validObserved.state === "merged") {
    const failed = [];

    if (!validObserved.mergeSha) {
      failed.push("missing-merge-receipt");
    }

    if (boardEntry?.state === "ESCALATED") {
      failed.push("board-state-escalated");
    } else if (boardEntry?.state === "CANCELLED") {
      failed.push("board-state-cancelled");
    }

    if (breaker.tripped) {
      failed.push(...breaker.reasons);
    }

    if (gate.requireInternalReviewer) {
      if (!validReview || !boardEntry) {
        failed.push("missing-review-evidence");
      } else {
        if (!headMatchedReview) {
          failed.push("stale-review-head");
        }
        if (boardEntry.internalReviewVerdict !== "PASS") {
          failed.push(
            `internal-review-not-passed:${boardEntry.internalReviewVerdict || "none"}`
          );
        }
      }
    }

    if (gate.requireCiGreen && validObserved.ci !== "passed") {
      failed.push(`ci-not-passed:${validObserved.ci}`);
    }

    if (gate.requireExternalApproval && validObserved.approvals < gate.minExternalApprovals) {
      failed.push(
        `insufficient-approvals:${validObserved.approvals}/${gate.minExternalApprovals}`
      );
    }

    if (gate.requireAllThreadsResolved && validObserved.unresolved > 0) {
      failed.push(`unresolved-threads:${validObserved.unresolved}`);
    }

    if (sharedMatches.length > 0 && !(validReview?.sharedAudited === true && headMatchedReview)) {
      failed.push(`shared-paths-unaudited:${sharedMatches.map((m) => m.file).join(",")}`);
    }

    if (
      sensitiveMatches.length > 0 &&
      !(validReview?.humanApproved === true && headMatchedReview)
    ) {
      failed.push(
        `sensitive-paths-unapproved:${sensitiveMatches.map((m) => m.file).join(",")}`
      );
    }

    if (failed.length > 0) {
      return { action: "ask", reasons: failed };
    }
    return { action: "external-merge", reasons: ["verified-external-merge"] };
  }

  // 5. Open changes:
  //    a) breaker or missing mandatory human decision -> ask
  //    b) actionable CI/review failure -> fix
  //    c) pending gates, stale review, or nonmergeable -> wait
  //    d) only all clear -> eligible
  const askReasons = [];
  if (boardEntry?.state === "ESCALATED") {
    askReasons.push("board-state-escalated");
  } else if (boardEntry?.state === "CANCELLED") {
    askReasons.push("board-state-cancelled");
  }
  if (breaker.tripped) {
    askReasons.push(...breaker.reasons);
  }
  if (sensitiveMatches.length > 0) {
    if (!validReview || validReview.humanApproved !== true) {
      askReasons.push(
        `sensitive-paths-approval-required:${sensitiveMatches.map((m) => m.file).join(",")}`
      );
    } else if (!headMatchedReview) {
      askReasons.push(
        `sensitive-paths-approval-stale:${sensitiveMatches.map((m) => m.file).join(",")}`
      );
    }
  }
  if (askReasons.length > 0) {
    return { action: "ask", reasons: askReasons };
  }

  const fixReasons = [];
  if (gate.requireCiGreen && validObserved.ci === "failed") {
    fixReasons.push("ci-failed");
  }
  if (gate.requireAllThreadsResolved && validObserved.unresolved > 0) {
    fixReasons.push(`unresolved-threads:${validObserved.unresolved}`);
  }
  if (
    gate.requireInternalReviewer &&
    headMatchedReview &&
    boardEntry?.internalReviewVerdict === "CHANGES_REQUESTED"
  ) {
    fixReasons.push("internal-review-changes-requested");
  }
  if (fixReasons.length > 0) {
    return { action: "fix", reasons: fixReasons };
  }

  const waitReasons = [];
  if (!validObserved.mergeable) {
    waitReasons.push("not-mergeable");
  }
  if (gate.requireCiGreen && validObserved.ci !== "passed") {
    waitReasons.push(`ci-${validObserved.ci}`);
  }
  if (gate.requireExternalApproval && validObserved.approvals < gate.minExternalApprovals) {
    waitReasons.push(
      `external-approval-pending:${validObserved.approvals}/${gate.minExternalApprovals}`
    );
  }
  if (gate.requireInternalReviewer) {
    if (!validReview || !boardEntry) {
      waitReasons.push("missing-review-evidence");
    } else if (!headMatchedReview) {
      waitReasons.push("stale-review-head");
    } else if (boardEntry.internalReviewVerdict !== "PASS") {
      waitReasons.push(
        `internal-review-pending:${boardEntry.internalReviewVerdict || "none"}`
      );
    }
  }
  if (sharedMatches.length > 0) {
    if (!validReview || validReview.sharedAudited !== true) {
      waitReasons.push(
        `shared-paths-audit-pending:${sharedMatches.map((m) => m.file).join(",")}`
      );
    } else if (!headMatchedReview) {
      waitReasons.push(
        `shared-paths-audit-stale:${sharedMatches.map((m) => m.file).join(",")}`
      );
    }
  }
  if (waitReasons.length > 0) {
    return { action: "wait", reasons: waitReasons };
  }

  return { action: "eligible", reasons: [] };
}

/**
 * Pure worktree cleanup safety gate.
 * Enforces dirty-tree refusal (tracked, staged, untracked, ignored), branch/head/path verification,
 * active-cook refusal, and supervised handoff when non-forcing cleanup is unsupported.
 * NEVER permits forced removal (`allowForcedCleanup` is always `false`).
 */
export function evaluateCleanup({ station, expected, observed, capabilities } = {}) {
  const refuse = (reasons) => ({
    action: "refuse",
    canDeleteTree: false,
    canReleaseSlot: false,
    allowForcedCleanup: false,
    preserve: { branch: true, board: true, tree: true, slot: true },
    reasons,
  });

  if (!isPlainObject(station) || !isPlainObject(expected)) {
    return refuse(["invalid-cleanup-input"]);
  }

  if (expected.delivered !== true) {
    return refuse(["delivery-unverified"]);
  }

  if (!isPlainObject(observed) || observed.verified !== true) {
    return refuse(["unverifiable-worktree"]);
  }

  const activeCooks =
    typeof observed.activeCooks === "boolean"
      ? observed.activeCooks
        ? 1
        : 0
      : Number.isSafeInteger(observed.activeCooks) && observed.activeCooks >= 0
        ? observed.activeCooks
        : null;

  if (activeCooks === null) {
    return refuse(["unknown-active-cooks"]);
  }
  if (activeCooks > 0) {
    return refuse([`active-cooks:${activeCooks}`]);
  }

  // Verified absence of the worktree allows slot release after verified delivery.
  if (observed.exists === false) {
    return {
      action: "release",
      canDeleteTree: false,
      canReleaseSlot: true,
      allowForcedCleanup: false,
      preserve: { branch: false, board: false, tree: false, slot: false },
      reasons: ["worktree-verified-absent"],
    };
  }

  if (observed.exists !== true) {
    return refuse(["unknown-worktree-existence"]);
  }

  const reasons = [];

  // Canonical path & registered root checks.
  const expectedPath = normalizePosixPath(expected.worktreePath);
  const canonicalPath = normalizePosixPath(observed.canonicalPath);
  if (!expectedPath || !expectedPath.startsWith("/") || !canonicalPath || !canonicalPath.startsWith("/")) {
    reasons.push("invalid-worktree-path");
  } else {
    if (observed.isSymlinkEscape === true) {
      reasons.push("symlink-escape");
    }
    if (canonicalPath !== expectedPath) {
      reasons.push(`path-mismatch:${canonicalPath}!=${expectedPath}`);
    }
    if (expected.registeredRoot != null) {
      if (!isStrictlyInsideRoot(canonicalPath, expected.registeredRoot)) {
        reasons.push("outside-registered-root");
      }
    }
  }

  // Branch & head checks.
  if (!isValidBranch(expected.branch) || !isValidBranch(observed.branch)) {
    reasons.push("invalid-branch");
  } else {
    if (PROTECTED_BRANCHES.has(observed.branch)) {
      reasons.push(`protected-branch:${observed.branch}`);
    }
    if (observed.branch !== expected.branch) {
      reasons.push(`branch-mismatch:${observed.branch}!=${expected.branch}`);
    }
  }

  if (!isSafeSha(expected.head) || !isSafeSha(observed.head)) {
    reasons.push("invalid-head");
  } else if (observed.head !== expected.head) {
    reasons.push(`head-mismatch:${observed.head}!=${expected.head}`);
  }

  // Cleanliness checks: tracked, staged, untracked, AND ignored files must all be verified clean.
  const hasTrackedDirty = observed.trackedDirty;
  const hasStagedDirty = observed.stagedDirty;
  const untrackedCount = Array.isArray(observed.untrackedFiles)
    ? observed.untrackedFiles.length
    : typeof observed.untrackedFiles === "number" && Number.isSafeInteger(observed.untrackedFiles) && observed.untrackedFiles >= 0
      ? observed.untrackedFiles
      : typeof observed.untrackedFiles === "boolean"
        ? observed.untrackedFiles ? 1 : 0
        : null;
  const ignoredCount = Array.isArray(observed.ignoredFiles)
    ? observed.ignoredFiles.length
    : typeof observed.ignoredFiles === "number" && Number.isSafeInteger(observed.ignoredFiles) && observed.ignoredFiles >= 0
      ? observed.ignoredFiles
      : typeof observed.ignoredFiles === "boolean"
        ? observed.ignoredFiles ? 1 : 0
        : null;

  if (
    typeof hasTrackedDirty !== "boolean" ||
    typeof hasStagedDirty !== "boolean" ||
    untrackedCount === null ||
    ignoredCount === null
  ) {
    reasons.push("unknown-cleanliness");
  } else {
    if (hasTrackedDirty) reasons.push("dirty-tracked-files");
    if (hasStagedDirty) reasons.push("dirty-staged-files");
    if (untrackedCount > 0) reasons.push(`dirty-untracked-files:${untrackedCount}`);
    if (ignoredCount > 0) reasons.push(`dirty-ignored-files:${ignoredCount}`);
  }

  if (reasons.length > 0) {
    return refuse(reasons);
  }

  const nonForcingSupported =
    isPlainObject(capabilities) && capabilities.nonForcingCleanupSupported === true;

  if (!nonForcingSupported) {
    return {
      action: "supervised-cleanup",
      canDeleteTree: false,
      canReleaseSlot: false,
      allowForcedCleanup: false,
      preserve: { branch: true, board: true, tree: true, slot: true },
      reasons: ["non-forcing-cleanup-unsupported"],
    };
  }

  return {
    action: "cleanup",
    canDeleteTree: true,
    // Slot release still waits until post-removal absence is verified.
    canReleaseSlot: false,
    allowForcedCleanup: false,
    preserve: { branch: false, board: false, tree: false, slot: true },
    reasons: ["verified-clean-ready-for-non-forcing-cleanup"],
  };
}

/**
 * Audited external-merge reconciliation & idempotent post-merge closure planner.
 * Never commands a merge; deduplicates repeated observations of the same verified merge receipt,
 * compares Escoffier's own merge receipt before attributing authorship, and enforces cleanup safety.
 */
export function auditExternalMerge({
  station,
  expected,
  observed,
  review,
  ownReceipt = null,
  priorClosure = null,
  cleanup = null,
} = {}) {
  const verdict = reconcile({ station, expected, observed, review });

  if (verdict.action !== "external-merge") {
    return {
      action: verdict.action,
      attribution: "none",
      mergeKind: null,
      mergeSha: isPlainObject(observed) && isSafeSha(observed.mergeSha) ? observed.mergeSha : null,
      shouldMerge: false,
      shouldRecordClosure: false,
      alreadyClosed: false,
      pendingSteps: [],
      cleanup: null,
      reasons: verdict.reasons,
    };
  }

  const mergeSha = observed.mergeSha;
  const mergeKind = mergeSha === observed.head ? "fast-forward" : "merge-or-squash";
  const reasons = [...verdict.reasons];

  // Compare Escoffier's own merge receipt before attributing authorship.
  let attribution = "external";
  if (isPlainObject(ownReceipt) && ownReceipt.mergeSha != null) {
    if (!isSafeSha(ownReceipt.mergeSha)) {
      return {
        action: "ask",
        attribution: "discrepancy",
        mergeKind,
        mergeSha,
        shouldMerge: false,
        shouldRecordClosure: false,
        alreadyClosed: false,
        pendingSteps: [],
        cleanup: null,
        reasons: ["invalid-own-receipt"],
      };
    }
    if (ownReceipt.mergeSha === mergeSha) {
      attribution = "escoffier";
      reasons.push("matched-own-merge-receipt");
    } else {
      return {
        action: "ask",
        attribution: "discrepancy",
        mergeKind,
        mergeSha,
        shouldMerge: false,
        shouldRecordClosure: false,
        alreadyClosed: false,
        pendingSteps: [],
        cleanup: null,
        reasons: [`receipt-mismatch:${ownReceipt.mergeSha}!=${mergeSha}`],
      };
    }
  } else {
    reasons.push("external-merge-attribution");
  }

  // Idempotent closure check on repeated observations.
  let alreadyClosed = false;
  const completedEffects = isPlainObject(priorClosure?.effects) ? priorClosure.effects : {};

  if (isPlainObject(priorClosure) && priorClosure.mergeSha != null) {
    const sameIdentity =
      priorClosure.forge === observed.forge &&
      priorClosure.repo === observed.repo &&
      priorClosure.number === observed.number &&
      priorClosure.head === observed.head &&
      priorClosure.mergeSha === mergeSha;

    if (!sameIdentity) {
      return {
        action: "ask",
        attribution,
        mergeKind,
        mergeSha,
        shouldMerge: false,
        shouldRecordClosure: false,
        alreadyClosed: false,
        pendingSteps: [],
        cleanup: null,
        reasons: ["closure-receipt-conflict"],
      };
    }
    alreadyClosed = true;
    reasons.push("closure-already-recorded");
  }

  // Evaluate worktree cleanup safety if cleanup context is provided.
  let cleanupDecision = null;
  if (isPlainObject(cleanup)) {
    cleanupDecision = evaluateCleanup({
      station,
      expected: {
        ...(isPlainObject(cleanup.expected) ? cleanup.expected : {}),
        head: cleanup.expected?.head ?? observed.head,
        delivered: true,
      },
      observed: cleanup.observed,
      capabilities: cleanup.capabilities,
    });
  }

  // Compute only missing confirmed-safe post-merge steps.
  const pendingSteps = [];
  if (completedEffects.boardReconciled !== true) {
    pendingSteps.push("board-reconcile");
  }
  if (completedEffects.ticketDone !== true) {
    pendingSteps.push("ticket-done");
  }
  if (cleanupDecision) {
    if (cleanupDecision.action === "cleanup" && completedEffects.worktreeRemoved !== true) {
      pendingSteps.push("non-forcing-worktree-cleanup");
    } else if (cleanupDecision.action === "supervised-cleanup") {
      pendingSteps.push("supervised-worktree-cleanup");
    } else if (cleanupDecision.action === "refuse") {
      pendingSteps.push("preserve-dirty-worktree-and-ask");
    } else if (cleanupDecision.action === "release" && completedEffects.slotReleased !== true) {
      pendingSteps.push("release-slot");
    }
  }

  return {
    action: "external-merge",
    attribution,
    mergeKind,
    mergeSha,
    shouldMerge: false,
    shouldRecordClosure: !alreadyClosed,
    alreadyClosed,
    pendingSteps,
    cleanup: cleanupDecision,
    reasons,
  };
}
