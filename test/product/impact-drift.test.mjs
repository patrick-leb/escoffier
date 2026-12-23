import test from "node:test";
import assert from "node:assert/strict";
import {
  createForgeDriftReader,
  detectDrift,
  evaluateImpact,
  summarizeImpactObligations,
  validateImpactPolicies,
} from "../../src/product/index.js";

const ORCHARD_CATALOG = [
  { product: "Orchard", area: "Core", station: "core", requires: [] },
  { product: "Orchard", area: "Market", station: "market", requires: ["Core"] },
  { product: "Orchard", area: "Website", station: "web", requires: ["Core"] },
];

const ORCHARD_IMPACT_POLICIES = [
  {
    id: "orchard-core-to-website",
    product: "Orchard",
    upstreamArea: "Core",
    upstreamStation: "core",
    downstreamArea: "Website",
    downstreamStation: "web",
    matchPaths: ["api/**", "schema/**", "docs/**", "src/public/**"],
    ignorePaths: ["**/*.test.*", "test/**"],
    severity: "required",
    requireHumanWaiver: true,
  },
  {
    id: "orchard-market-to-website",
    product: "Orchard",
    upstreamArea: "Market",
    upstreamStation: "market",
    downstreamArea: "Website",
    downstreamStation: "web",
    matchPaths: ["**"],
    ignorePaths: ["**/*.test.*", "test/**"],
    severity: "required",
    requireHumanWaiver: true,
  },
];

const ORCHARD_DRIFT_TARGETS = [
  {
    product: "Orchard",
    area: "Core",
    station: "core",
    forge: "github",
    repo: "orchard/core",
    base: "main",
  },
  {
    product: "Orchard",
    area: "Market",
    station: "market",
    forge: "gitlab",
    repo: "orchard/market",
    base: "main",
  },
];

test("validateImpactPolicies: validates Orchard Core/Market -> Website rules and rejects invalid/cyclic/mismatched rules", () => {
  const ok = validateImpactPolicies(ORCHARD_IMPACT_POLICIES, ORCHARD_CATALOG);
  assert.equal(ok.ok, true);
  assert.equal(ok.policies.length, 2);

  // Self-impact rejected.
  const self = validateImpactPolicies([
    {
      ...ORCHARD_IMPACT_POLICIES[0],
      id: "self-loop",
      downstreamArea: "Core",
      downstreamStation: "core",
    },
  ]);
  assert.equal(self.ok, false);
  assert.ok(self.reasons.some((r) => r.startsWith("self-impact-policy")));

  // Catalog mismatch rejected.
  const mismatch = validateImpactPolicies(
    [{ ...ORCHARD_IMPACT_POLICIES[0], downstreamStation: "wrong-web" }],
    ORCHARD_CATALOG
  );
  assert.equal(mismatch.ok, false);
  assert.ok(mismatch.reasons.some((r) => r.startsWith("catalog-downstream-mismatch")));

  // Policy cycle rejected.
  const cyclic = validateImpactPolicies([
    ORCHARD_IMPACT_POLICIES[0],
    {
      id: "web-back-to-core",
      product: "Orchard",
      upstreamArea: "Website",
      upstreamStation: "web",
      downstreamArea: "Core",
      downstreamStation: "core",
      matchPaths: ["**"],
    },
  ]);
  assert.equal(cyclic.ok, false);
  assert.ok(cyclic.reasons.some((r) => r.startsWith("cyclic-impact-policy")));
});

test("evaluateImpact: Core & Market merges create Website obligations; ignored-only changes are not-applicable; incomplete escalates", () => {
  // Core API change (missed external squash merge) -> opens Website obligation.
  const coreExternal = evaluateImpact({
    change: {
      product: "Orchard",
      area: "Core",
      station: "core",
      forge: "github",
      repo: "orchard/core",
      base: "main",
      number: 101,
      head: "head101",
      mergeSha: "merge101",
      files: ["api/v2/checkout.json", "api/v2/checkout.test.mjs"],
      complete: true,
      origin: "external",
      tracked: false,
    },
    policies: ORCHARD_IMPACT_POLICIES,
  });
  assert.equal(coreExternal.obligations.length, 1);
  assert.equal(coreExternal.obligations[0].id, "impact:orchard-core-to-website:merge101");
  assert.equal(coreExternal.obligations[0].downstreamStation, "web");
  assert.equal(coreExternal.obligations[0].action, "open-obligation");
  assert.equal(coreExternal.obligations[0].missedExternalMerge, true);
  assert.deepEqual(coreExternal.obligations[0].matchedFiles, ["api/v2/checkout.json"]);
  assert.ok(coreExternal.obligations[0].reasons.includes("missed-external-merge"));

  // Re-evaluating the same merge deduplicates cleanly.
  const dup = evaluateImpact({
    change: {
      product: "Orchard",
      area: "Core",
      station: "core",
      forge: "github",
      repo: "orchard/core",
      base: "main",
      number: 101,
      mergeSha: "merge101",
      files: ["api/v2/checkout.json"],
      complete: true,
      origin: "external",
      tracked: false,
    },
    policies: ORCHARD_IMPACT_POLICIES,
    existingObligations: coreExternal.obligations,
  });
  assert.equal(dup.obligations[0].deduplicated, true);
  assert.equal(dup.summary.deduplicated, 1);
  assert.equal(dup.summary.opened, 0);

  // Test-only Market change -> not-applicable.
  const marketTestOnly = evaluateImpact({
    change: {
      product: "Orchard",
      area: "Market",
      station: "market",
      forge: "gitlab",
      repo: "orchard/market",
      base: "main",
      number: 77,
      mergeSha: "merge77",
      files: ["test/pricing.test.mjs"],
      complete: true,
      origin: "external",
      tracked: false,
    },
    policies: ORCHARD_IMPACT_POLICIES,
  });
  assert.equal(marketTestOnly.obligations[0].status, "not-applicable");
  assert.equal(marketTestOnly.obligations[0].action, "none");

  // Incomplete upstream diff -> fail-closed escalate (never falsely clean).
  const incomplete = evaluateImpact({
    change: {
      product: "Orchard",
      area: "Core",
      station: "core",
      forge: "github",
      repo: "orchard/core",
      base: "main",
      number: 102,
      mergeSha: "merge102",
      files: [],
      complete: false,
      origin: "external",
      tracked: false,
    },
    policies: ORCHARD_IMPACT_POLICIES,
  });
  assert.equal(incomplete.obligations[0].action, "escalate");
  assert.equal(incomplete.obligations[0].escalated, true);
  assert.ok(incomplete.obligations[0].reasons.includes("incomplete-upstream-evidence"));

  // Direct commit pushed straight to main -> escalates + opens Website obligation.
  const directPush = evaluateImpact({
    change: {
      product: "Orchard",
      area: "Market",
      station: "market",
      forge: "gitlab",
      repo: "orchard/market",
      base: "main",
      number: null,
      mergeSha: "direct999",
      files: ["src/plans.js"],
      complete: true,
      origin: "direct-commit",
      tracked: false,
      bypassedGates: true,
    },
    policies: ORCHARD_IMPACT_POLICIES,
  });
  assert.equal(directPush.obligations[0].action, "escalate");
  assert.equal(directPush.obligations[0].escalated, true);
  assert.ok(directPush.obligations[0].reasons.includes("direct-base-commit"));
  assert.ok(directPush.obligations[0].reasons.includes("bypassed-upstream-gates"));
});

test("evaluateImpact: disposition must bind to exact mergeSha and require human approval for waiver", () => {
  const change = {
    product: "Orchard",
    area: "Core",
    station: "core",
    forge: "github",
    repo: "orchard/core",
    base: "main",
    number: 200,
    mergeSha: "merge200",
    files: ["schema/order.json"],
    complete: true,
    origin: "escoffier",
    tracked: true,
  };

  // Stale disposition for older mergeSha does NOT satisfy merge200.
  const stale = evaluateImpact({
    change,
    policies: ORCHARD_IMPACT_POLICIES,
    dispositions: [
      {
        obligationId: "impact:orchard-core-to-website:merge199",
        policyId: "orchard-core-to-website",
        status: "delivered",
        mergeSha: "merge199",
        downstreamRef: { mergeSha: "web199" },
        verified: true,
      },
    ],
  });
  assert.equal(stale.obligations[0].status, "open");
  assert.ok(stale.obligations[0].reasons.includes("stale-disposition-sha"));

  // Waiver without humanApproved rejected when requireHumanWaiver is true.
  const unapprovedWaiver = evaluateImpact({
    change,
    policies: ORCHARD_IMPACT_POLICIES,
    dispositions: [
      {
        obligationId: "impact:orchard-core-to-website:merge200",
        policyId: "orchard-core-to-website",
        status: "waived",
        mergeSha: "merge200",
        humanApproved: false,
        verified: true,
      },
    ],
  });
  assert.equal(unapprovedWaiver.obligations[0].status, "open");
  assert.ok(unapprovedWaiver.obligations[0].reasons.includes("waiver-missing-human-approval"));

  // Verified Website delivery bound to exact merge200 satisfies obligation.
  const delivered = evaluateImpact({
    change,
    policies: ORCHARD_IMPACT_POLICIES,
    dispositions: [
      {
        obligationId: "impact:orchard-core-to-website:merge200",
        policyId: "orchard-core-to-website",
        status: "delivered",
        mergeSha: "merge200",
        downstreamRef: { mergeSha: "web200" },
        verified: true,
      },
    ],
  });
  assert.equal(delivered.obligations[0].status, "satisfied");
  assert.equal(delivered.obligations[0].action, "satisfied");
});

test("detectDrift + read-only forge drift readers: catches missed external Core & Market merges across periodic ticks and resolves on Website follow-up", async () => {
  let coreTip = "core-sha-2";
  let marketTip = "market-sha-2";

  const driftReader = createForgeDriftReader({
    run: async (cmd, args) => {
      const ep = args[1];
      if (cmd === "gh") {
        if (ep === "repos/orchard/core/branches/main") {
          return { commit: { sha: coreTip } };
        }
        if (ep === "repos/orchard/core/compare/core-sha-1...core-sha-2") {
          return {
            status: "ahead",
            total_commits: 1,
            commits: [
              {
                sha: "core-sha-2",
                commit: { committer: { date: "2026-12-22T10:00:00Z" } },
              },
            ],
          };
        }
        if (ep === "repos/orchard/core/commits/core-sha-2/pulls?per_page=20&page=1") {
          return [
            {
              number: 301,
              merged_at: "2026-12-22T10:00:00Z",
              base: { ref: "main" },
              head: { sha: "core-pr-301-head" },
            },
          ];
        }
        if (ep === "repos/orchard/core/pulls/301/files?per_page=100&page=1") {
          return [{ filename: "test/response.json", previous_filename: "api/response.json" }];
        }
      }
      if (cmd === "glab") {
        if (ep === "projects/orchard%2Fmarket/repository/branches/main") {
          return { commit: { id: marketTip } };
        }
        if (ep === "projects/orchard%2Fmarket/repository/compare?from=market-sha-2&to=market-sha-1") {
          return { compare_timeout: false, commits: [] };
        }
        if (ep === "projects/orchard%2Fmarket/repository/compare?from=market-sha-1&to=market-sha-2") {
          return {
            compare_timeout: false,
            commits: [{ id: "market-sha-2", committed_date: "2026-12-22T10:05:00Z" }],
          };
        }
        if (ep === "projects/orchard%2Fmarket/repository/commits/market-sha-2/merge_requests") {
          return [
            {
              iid: 88,
              state: "merged",
              target_branch: "main",
              sha: "market-mr-88-head",
              merged_at: "2026-12-22T10:05:00Z",
            },
          ];
        }
        if (ep === "projects/orchard%2Fmarket/merge_requests/88/diffs?per_page=100&page=1") {
          return [{ new_path: "test/tiers.js", old_path: "src/billing/tiers.js" }];
        }
      }
      throw new Error(`Unexpected ${cmd} ${args.join(" ")}`);
    },
  });

  // Tick 1: Core & Market both have missed external merges since baseline watermarks.
  const tick1 = await detectDrift({
    targets: ORCHARD_DRIFT_TARGETS,
    policies: ORCHARD_IMPACT_POLICIES,
    state: {
      watermarks: {
        "core:main": { lastSeenMergeSha: "core-sha-1", lastCheckedAt: 1000, knownMergeShas: [] },
        "market:main": { lastSeenMergeSha: "market-sha-1", lastCheckedAt: 1000, knownMergeShas: [] },
      },
      trackedMergeShas: { core: [], market: [] },
      obligations: [],
      dispositions: [],
    },
    readMergedChanges: driftReader,
    now: 2000,
  });

  assert.equal(tick1.status, "drift-detected");
  assert.equal(tick1.complete, true);
  assert.equal(tick1.missedExternalMerges.length, 2);
  assert.equal(tick1.openObligations.length, 2);
  assert.equal(tick1.nextState.watermarks["core:main"].lastSeenMergeSha, "core-sha-2");
  assert.equal(tick1.nextState.watermarks["market:main"].lastSeenMergeSha, "market-sha-2");
  assert.equal(tick1.summary.allClear, false);
  assert.equal(tick1.summary.byDownstream[0].downstreamStation, "web");
  assert.equal(tick1.summary.byDownstream[0].missedExternal, 2);

  // Tick 2: Quiet poll — no new merges, open obligations persist without duplicates.
  const tick2 = await detectDrift({
    targets: ORCHARD_DRIFT_TARGETS,
    policies: ORCHARD_IMPACT_POLICIES,
    state: {
      ...tick1.nextState,
      trackedMergeShas: { core: [], market: [] },
      dispositions: [],
    },
    readMergedChanges: driftReader,
    now: 3000,
  });
  assert.equal(tick2.status, "drift-detected");
  assert.equal(tick2.missedExternalMerges.length, 0);
  assert.equal(tick2.openObligations.length, 2);

  // Tick 3: Website delivers Core update + human approves Market waiver -> all clear!
  const tick3 = await detectDrift({
    targets: ORCHARD_DRIFT_TARGETS,
    policies: ORCHARD_IMPACT_POLICIES,
    state: {
      ...tick2.nextState,
      trackedMergeShas: { core: [], market: [] },
      dispositions: [
        {
          obligationId: "impact:orchard-core-to-website:core-sha-2",
          policyId: "orchard-core-to-website",
          status: "delivered",
          mergeSha: "core-sha-2",
          downstreamRef: { mergeSha: "web-sha-50" },
          verified: true,
        },
        {
          obligationId: "impact:orchard-market-to-website:market-sha-2",
          policyId: "orchard-market-to-website",
          status: "waived",
          mergeSha: "market-sha-2",
          humanApproved: true,
          verified: true,
        },
      ],
    },
    readMergedChanges: driftReader,
    now: 4000,
  });
  assert.equal(tick3.status, "clean");
  assert.equal(tick3.openObligations.length, 0);
  assert.equal(tick3.summary.allClear, true);
  assert.equal(tick3.summary.satisfiedCount, 1);
  assert.equal(tick3.summary.waivedCount, 1);
});

test("detectDrift: partial provider outage preserves failed target watermark and never reports allClear; divergence escalates", async () => {
  // Core fails read, Market returns diverged history.
  const res = await detectDrift({
    targets: ORCHARD_DRIFT_TARGETS,
    policies: ORCHARD_IMPACT_POLICIES,
    state: {
      watermarks: {
        "core:main": { lastSeenMergeSha: "core-old", lastCheckedAt: 1000, knownMergeShas: [] },
        "market:main": { lastSeenMergeSha: "market-old", lastCheckedAt: 1000, knownMergeShas: [] },
      },
      obligations: [],
      dispositions: [],
    },
    readMergedChanges: async (target) => {
      if (target.station === "core") {
        throw new Error("503 upstream timeout");
      }
      return {
        forge: "gitlab",
        repo: "orchard/market",
        base: "main",
        headSha: "market-force-pushed",
        watermarkAncestry: "diverged",
        changes: [],
        complete: true,
      };
    },
    now: 5000,
  });

  assert.equal(res.status, "escalate");
  assert.equal(res.complete, false);
  assert.equal(res.summary.allClear, false);
  assert.equal(res.degradedTargets.length, 2);
  // Watermarks MUST NOT advance for either degraded or diverged targets.
  assert.equal(res.nextState.watermarks["core:main"].lastSeenMergeSha, "core-old");
  assert.equal(res.nextState.watermarks["market:main"].lastSeenMergeSha, "market-old");
  assert.ok(res.escalated.some((e) => e.reasons.includes("base-history-diverged")));

  // Summary explicitly labels degraded sources and refuses allClear even with 0 open obligations.
  const sum = summarizeImpactObligations({
    obligations: [],
    degradedTargets: res.degradedTargets,
  });
  assert.equal(sum.allClear, false);
  assert.equal(sum.degradedCount, 2);
});

test("detectDrift: target identity mismatch in drift response escalates and never advances watermark", async () => {
  const res = await detectDrift({
    targets: [ORCHARD_DRIFT_TARGETS[0]],
    policies: ORCHARD_IMPACT_POLICIES,
    state: {
      watermarks: {
        "core:main": { lastSeenMergeSha: "core-1", lastCheckedAt: 1000, knownMergeShas: [] },
      },
    },
    readMergedChanges: async () => ({
      forge: "github",
      repo: "evil/spoofed-repo",
      base: "main",
      headSha: "core-2",
      watermarkAncestry: "ancestor",
      changes: [],
      complete: true,
    }),
    now: 6000,
  });

  assert.equal(res.status, "escalate");
  assert.equal(res.complete, false);
  assert.equal(res.nextState.watermarks["core:main"].lastSeenMergeSha, "core-1");
  assert.ok(res.escalated.some((e) => e.reasons.includes("drift-target-mismatch")));
});

test("detectDrift + GitHub drift reader: catches direct push to main (no PR) and tracked Escoffier Core merge without Website", async () => {
  const reader = createForgeDriftReader({
    run: async (cmd, args) => {
      assert.equal(cmd, "gh");
      const ep = args[1];
      if (ep === "repos/orchard/core/branches/main") {
        return { commit: { sha: "core-sha-direct" } };
      }
      if (ep === "repos/orchard/core/compare/core-sha-0...core-sha-direct") {
        return {
          status: "ahead",
          total_commits: 2,
          commits: [
            { sha: "core-sha-tracked", commit: { committer: { date: "2026-12-22T11:00:00Z" } } },
            { sha: "core-sha-direct", commit: { committer: { date: "2026-12-22T11:05:00Z" } } },
          ],
        };
      }
      if (ep === "repos/orchard/core/commits/core-sha-tracked/pulls?per_page=20&page=1") {
        return [
          {
            number: 400,
            merged_at: "2026-12-22T11:00:00Z",
            base: { ref: "main" },
            head: { sha: "pr-400-head" },
          },
        ];
      }
      if (ep === "repos/orchard/core/pulls/400/files?per_page=100&page=1") {
        return [{ filename: "api/orders.js" }];
      }
      if (ep === "repos/orchard/core/commits/core-sha-direct/pulls?per_page=20&page=1") {
        // No PR associated -> direct commit pushed to main!
        return [];
      }
      if (ep === "repos/orchard/core/commits/core-sha-direct") {
        return { files: [{ filename: "test/changelog.md", previous_filename: "docs/changelog.md" }] };
      }
      throw new Error(`Unexpected: ${ep}`);
    },
  });

  const res = await detectDrift({
    targets: [ORCHARD_DRIFT_TARGETS[0]],
    policies: ORCHARD_IMPACT_POLICIES,
    state: {
      watermarks: {
        "core:main": { lastSeenMergeSha: "core-sha-0", lastCheckedAt: 1000, knownMergeShas: [] },
      },
      trackedMergeShas: { core: ["core-sha-tracked"] },
      obligations: [],
      dispositions: [],
    },
    readMergedChanges: reader,
    now: 7000,
  });

  assert.equal(res.status, "escalate");
  assert.equal(res.complete, true);
  assert.equal(res.openObligations.length, 2);
  // Only the direct commit is a missed external merge; the tracked Escoffier merge still creates a Website obligation!
  assert.equal(res.missedExternalMerges.length, 1);
  assert.equal(res.missedExternalMerges[0].mergeSha, "core-sha-direct");
  assert.equal(res.missedExternalMerges[0].source, "direct-commit");

  const trackedOb = res.openObligations.find((o) => o.mergeSha === "core-sha-tracked");
  const directOb = res.openObligations.find((o) => o.mergeSha === "core-sha-direct");
  assert.equal(trackedOb.missedExternalMerge, false);
  assert.equal(trackedOb.action, "open-obligation");
  assert.equal(directOb.missedExternalMerge, true);
  assert.equal(directOb.action, "escalate");
  assert.ok(directOb.reasons.includes("direct-base-commit"));
});
