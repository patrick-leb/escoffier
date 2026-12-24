// Unit D — Product DAG routing, evidence-backed delivery reconciliation,
// safe worktree cleanup refusal, read-only forge adapters, and product impact/drift detection.

export { route } from "./route.js";
export {
  inspect,
  reconcile,
  evaluateCleanup,
  auditExternalMerge,
} from "./reconcile.js";
export {
  assertReadOnlyCommand,
  createGitHubEvidenceReader,
  createGitHubClaimVerifier,
  createGitLabEvidenceReader,
  createForgeEvidenceReader,
  createGitHubDriftReader,
  createGitLabDriftReader,
  createForgeDriftReader,
  parsePorcelainStatus,
  createWorktreeInspector,
} from "./forge-adapters.js";
export {
  validateImpactPolicies,
  evaluateImpact,
  detectDrift,
  summarizeImpactObligations,
} from "./impact.js";
