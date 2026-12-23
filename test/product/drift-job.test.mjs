import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openPass } from "../../src/pass/index.js";
import * as product from "../../src/product/index.js";
import { runDriftJob } from "../../src/product/drift-job.js";

const ORCHARD_TARGETS = [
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

const ORCHARD_POLICIES = [
  {
    id: "orchard-core-to-website",
    product: "Orchard",
    upstreamArea: "Core",
    upstreamStation: "core",
    downstreamArea: "Website",
    downstreamStation: "web",
    matchPaths: ["api/**", "schema/**", "docs/**"],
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

async function withTempPass(fn) {
  const dir = await mkdtemp(join(tmpdir(), "escoffier-drift-job-"));
  const file = join(dir, "pass.sqlite");
  let pass = await openPass({ file, profile: "work" });
  try {
    await fn({
      file,
      getPass: () => pass,
      reopen: async () => {
        await pass.close();
        pass = await openPass({ file, profile: "work" });
        return pass;
      },
    });
  } finally {
    await pass.close().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
}

function makeOrchardFakeForge({ core = {}, market = {} } = {}) {
  return product.createForgeDriftReader({
    run: async (cmd, args) => {
      const ep = args[1];
      if (cmd === "gh") {
        if (core.fail) throw new Error("gh 503 unavailable");
        if (ep === "repos/orchard/core/branches/main") {
          return { commit: { sha: core.tip } };
        }
        if (ep.startsWith("repos/orchard/core/compare/")) {
          return {
            status: "ahead",
            total_commits: (core.commits || []).length,
            commits: (core.commits || []).map((c) => ({
              sha: c.sha,
              commit: { committer: { date: c.date || "2026-12-22T10:00:00Z" } },
            })),
          };
        }
        const prMatch = ep.match(/^repos\/orchard\/core\/commits\/([^/]+)\/pulls/);
        if (prMatch) {
          const hit = (core.commits || []).find((c) => c.sha === prMatch[1]);
          return hit?.pr
            ? [{ number: hit.pr, merged_at: hit.date || "2026-12-22T10:00:00Z", base: { ref: "main" }, head: { sha: hit.head || hit.sha } }]
            : [];
        }
        const filesMatch = ep.match(/^repos\/orchard\/core\/pulls\/(\d+)\/files/);
        if (filesMatch) {
          const hit = (core.commits || []).find((c) => c.pr === Number(filesMatch[1]));
          return (hit?.files || []).map((filename) => ({ filename }));
        }
        if (ep.startsWith("repos/orchard/core/pulls?state=closed")) {
          return (core.commits || [])
            .filter((c) => c.pr)
            .map((c) => ({
              number: c.pr,
              merged_at: c.date || "2026-12-22T10:00:00Z",
              merge_commit_sha: c.sha,
              head: { sha: c.head || c.sha },
            }));
        }
      }
      if (cmd === "glab") {
        if (market.fail) throw new Error("glab 503 unavailable");
        if (ep === "projects/orchard%2Fmarket/repository/branches/main") {
          return { commit: { id: market.tip } };
        }
        if (ep.startsWith("projects/orchard%2Fmarket/repository/compare?")) {
          if (ep.includes(`?from=${market.tip}&`)) return { compare_timeout: false, commits: [] };
          return {
            compare_timeout: false,
            commits: (market.commits || []).map((c) => ({
              id: c.sha,
              committed_date: c.date || "2026-12-22T10:05:00Z",
            })),
          };
        }
        const mrMatch = ep.match(/^projects\/orchard%2Fmarket\/repository\/commits\/([^/]+)\/merge_requests$/);
        if (mrMatch) {
          const hit = (market.commits || []).find((c) => c.sha === mrMatch[1]);
          return hit?.mr
            ? [{ iid: hit.mr, state: "merged", target_branch: "main", sha: hit.head || hit.sha, merged_at: hit.date || "2026-12-22T10:05:00Z" }]
            : [];
        }
        const diffMatch = ep.match(/^projects\/orchard%2Fmarket\/merge_requests\/(\d+)\/diffs/);
        if (diffMatch) {
          const hit = (market.commits || []).find((c) => c.mr === Number(diffMatch[1]));
          return (hit?.files || []).map((new_path) => ({ new_path }));
        }
        if (ep.startsWith("projects/orchard%2Fmarket/merge_requests?state=merged")) {
          return (market.commits || [])
            .filter((c) => c.mr)
            .map((c) => ({
              iid: c.mr,
              squash_commit_sha: c.sha,
              sha: c.head || c.sha,
              merged_at: c.date || "2026-12-22T10:05:00Z",
            }));
        }
      }
      throw new Error(`Unexpected fake forge call: ${cmd} ${ep}`);
    },
  });
}

test("runDriftJob: real Pass + product catches missed external Orchard Core & Market merges, persists CAS watermarks/obligations, dedups across restart, never auto-consents", async () => {
  await withTempPass(async ({ getPass, reopen }) => {
    const reader = makeOrchardFakeForge({
      core: {
        tip: "core-ext-1",
        commits: [{ sha: "core-ext-1", pr: 11, files: ["api/cart.json"] }],
      },
      market: {
        tip: "market-ext-1",
        commits: [{ sha: "market-ext-1", mr: 22, files: ["src/plans.js"] }],
      },
    });

    const first = await runDriftJob({
      pass: getPass(),
      product,
      targets: ORCHARD_TARGETS,
      policies: ORCHARD_POLICIES,
      readMergedChanges: reader,
      now: () => 10_000,
    });

    assert.equal(first.ok, true);
    assert.equal(first.persisted, true);
    assert.equal(first.persistedVersion, 1);
    assert.equal(first.status, "drift-detected");
    assert.equal(first.complete, true);
    assert.equal(first.requiresHumanConsent, true);
    assert.equal(first.summary.allClear, false);
    assert.equal(first.summary.openCount, 2);
    assert.equal(first.summary.missedExternalCount, 2);
    assert.equal(first.proposals.length, 2);
    for (const prop of first.proposals) {
      assert.equal(prop.requiresHumanConsent, true);
      assert.equal(prop.autoApproved, false);
      assert.equal(prop.downstreamStation, "web");
      assert.match(prop.proposalId, /^prop-drift-[0-9a-f]{16}$/);
      assert.match(prop.digest, /^[0-9a-f]{64}$/);
    }

    // Verify Pass never submitted orders, reserved slots, or recorded auto-approved decisions!
    const snap1 = await getPass().read();
    assert.equal(snap1.orders.length, 0);
    assert.equal(snap1.tasks.length, 0);
    assert.equal(snap1.records.filter((r) => r.space === "decision").length, 0);
    const driftRec1 = snap1.records.find((r) => r.space === "drift" && r.key === "product-drift");
    assert.equal(driftRec1.data.watermarks["core:main"].lastSeenMergeSha, "core-ext-1");
    assert.equal(driftRec1.data.watermarks["market:main"].lastSeenMergeSha, "market-ext-1");

    // Restart Pass (close + reopen SQLite) and run again with same/duplicate merge observed -> deduped!
    const reopened = await reopen();
    const second = await runDriftJob({
      pass: reopened,
      product,
      targets: ORCHARD_TARGETS,
      policies: ORCHARD_POLICIES,
      readMergedChanges: async (target) => ({
        forge: target.forge,
        repo: target.repo,
        base: target.base,
        headSha: target.station === "core" ? "core-ext-1" : "market-ext-1",
        watermarkAncestry: "ancestor",
        // Deliberately replay duplicate merges on restart!
        changes: [
          {
            mergeSha: target.station === "core" ? "core-ext-1" : "market-ext-1",
            number: target.station === "core" ? 11 : 22,
            head: null,
            files: target.station === "core" ? ["api/cart.json"] : ["src/plans.js"],
            complete: true,
            mergedAt: 9_000,
            source: target.station === "core" ? "pr" : "mr",
          },
        ],
        complete: true,
      }),
      now: 20_000,
    });

    assert.equal(second.ok, true);
    assert.equal(second.summary.openCount, 2);
    assert.deepEqual(
      second.proposals.map((p) => [p.proposalId, p.digest]),
      first.proposals.map((p) => [p.proposalId, p.digest])
    );

    // Resolve both obligations with verified Website delivery + human waiver -> allClear.
    const resolved = await runDriftJob({
      pass: reopened,
      product,
      targets: ORCHARD_TARGETS,
      policies: ORCHARD_POLICIES,
      readMergedChanges: reader,
      dispositions: [
        {
          obligationId: "impact:orchard-core-to-website:core-ext-1",
          policyId: "orchard-core-to-website",
          status: "delivered",
          mergeSha: "core-ext-1",
          downstreamRef: { mergeSha: "web-100" },
          verified: true,
        },
        {
          obligationId: "impact:orchard-market-to-website:market-ext-1",
          policyId: "orchard-market-to-website",
          status: "waived",
          mergeSha: "market-ext-1",
          humanApproved: true,
          verified: true,
        },
      ],
      now: 30_000,
    });
    assert.equal(resolved.ok, true);
    assert.equal(resolved.status, "clean");
    assert.equal(resolved.summary.allClear, true);
    assert.equal(resolved.proposals.length, 0);
  });
});

test("runDriftJob: concurrent runs resolve Pass CAS conflict monotonically with zero data lost", async () => {
  await withTempPass(async ({ getPass }) => {
    const pass = getPass();

    // Two concurrent drift jobs start on the same initial empty snapshot (version 0):
    // Runner A observes Core merge; Runner B observes Market merge.
    let releaseA;
    let releaseB;
    const gateA = new Promise((r) => {
      releaseA = r;
    });
    const gateB = new Promise((r) => {
      releaseB = r;
    });
    let readsStarted = 0;

    const makeConcurrentReader = (kind) => async (target) => {
      readsStarted += 1;
      if (readsStarted >= 2) {
        releaseA();
        releaseB();
      }
      await (kind === "A" ? gateA : gateB);

      if (kind === "A" && target.station === "core") {
        return {
          forge: "github",
          repo: "orchard/core",
          base: "main",
          headSha: "core-race-1",
          watermarkAncestry: "none",
          changes: [
            {
              mergeSha: "core-race-1",
              number: 51,
              head: "h51",
              files: ["api/race.json"],
              complete: true,
              mergedAt: 1000,
              source: "pr",
            },
          ],
          complete: true,
        };
      }
      if (kind === "B" && target.station === "market") {
        return {
          forge: "gitlab",
          repo: "orchard/market",
          base: "main",
          headSha: "market-race-1",
          watermarkAncestry: "none",
          changes: [
            {
              mergeSha: "market-race-1",
              number: 61,
              head: "h61",
              files: ["src/race.js"],
              complete: true,
              mergedAt: 1005,
              source: "mr",
            },
          ],
          complete: true,
        };
      }
      return {
        forge: target.forge,
        repo: target.repo,
        base: target.base,
        headSha: target.station === "core" ? "core-base-0" : "market-base-0",
        watermarkAncestry: "same",
        changes: [],
        complete: true,
      };
    };

    const [resA, resB] = await Promise.all([
      runDriftJob({
        pass,
        product,
        targets: [ORCHARD_TARGETS[0]],
        policies: ORCHARD_POLICIES,
        readMergedChanges: makeConcurrentReader("A"),
        now: 50_000,
      }),
      runDriftJob({
        pass,
        product,
        targets: [ORCHARD_TARGETS[1]],
        policies: ORCHARD_POLICIES,
        readMergedChanges: makeConcurrentReader("B"),
        now: 50_001,
      }),
    ]);

    assert.equal(resA.ok, true);
    assert.equal(resB.ok, true);

    // Final Pass record MUST contain BOTH Core and Market obligations & watermarks (zero data lost).
    const snap = await pass.read();
    const rec = snap.records.find((r) => r.space === "drift" && r.key === "product-drift");
    assert.equal(rec.version, 2);
    assert.equal(rec.data.watermarks["core:main"].lastSeenMergeSha, "core-race-1");
    assert.equal(rec.data.watermarks["market:main"].lastSeenMergeSha, "market-race-1");
    const ids = rec.data.obligations.map((o) => o.id).sort();
    assert.deepEqual(ids, [
      "impact:orchard-core-to-website:core-race-1",
      "impact:orchard-market-to-website:market-race-1",
    ]);
  });
});

test("runDriftJob: lost Pass commit response recovers cleanly on retry without losing or duplicating obligations", async () => {
  await withTempPass(async ({ getPass }) => {
    const realPass = getPass();
    let dropFirstDriftPut = true;

    // Wrapper commits to real Pass SQLite and then simulates lost response!
    const flakyPass = {
      read: () => realPass.read(),
      apply: async (cmd) => {
        const res = await realPass.apply(cmd);
        if (dropFirstDriftPut && cmd.type === "put" && cmd.space === "drift") {
          dropFirstDriftPut = false;
          throw new Error("simulated_lost_response_after_commit");
        }
        return res;
      },
    };

    const reader = makeOrchardFakeForge({
      core: {
        tip: "core-lost-1",
        commits: [{ sha: "core-lost-1", pr: 70, files: ["schema/v3.json"] }],
      },
      market: { tip: "market-idle", commits: [] },
    });

    const lostRun = await runDriftJob({
      pass: flakyPass,
      product,
      targets: ORCHARD_TARGETS,
      policies: ORCHARD_POLICIES,
      readMergedChanges: reader,
      now: 60_000,
    });
    assert.equal(lostRun.ok, false);
    assert.equal(lostRun.code, "uncertain");
    assert.equal(lostRun.persisted, false);
    assert.equal(lostRun.summary.allClear, false);
    assert.equal(lostRun.proposals.length, 1);

    // Retry on healthy Pass handle: sees committed record, stays idempotent, zero duplicates.
    const retryRun = await runDriftJob({
      pass: realPass,
      product,
      targets: ORCHARD_TARGETS,
      policies: ORCHARD_POLICIES,
      readMergedChanges: reader,
      now: 61_000,
    });
    assert.equal(retryRun.ok, true);
    assert.equal(retryRun.persisted, true);
    assert.equal(retryRun.summary.openCount, 1);
    assert.deepEqual(
      retryRun.proposals.map((p) => p.proposalId),
      lostRun.proposals.map((p) => p.proposalId)
    );
  });
});

test("runDriftJob: degraded upstream preserves failed watermark, persists healthy target, refuses dirty cleanup, and recovers next tick", async () => {
  await withTempPass(async ({ getPass }) => {
    const pass = getPass();

    // Seed baseline watermark via clean initial tick.
    const seed = await runDriftJob({
      pass,
      product,
      targets: ORCHARD_TARGETS,
      policies: ORCHARD_POLICIES,
      readMergedChanges: makeOrchardFakeForge({
        core: { tip: "core-base", commits: [] },
        market: { tip: "market-base", commits: [] },
      }),
      now: 70_000,
    });
    assert.equal(seed.ok, true);
    assert.equal(seed.summary.allClear, true);

    // Tick 2: Core forge fails (degraded), Market has missed external merge, plus dirty worktree cleanup refused!
    const degraded = await runDriftJob({
      pass,
      product,
      targets: ORCHARD_TARGETS,
      policies: ORCHARD_POLICIES,
      readMergedChanges: makeOrchardFakeForge({
        core: { fail: true },
        market: {
          tip: "market-new-1",
          commits: [{ sha: "market-new-1", mr: 91, files: ["src/pricing.js"] }],
        },
      }),
      cleanup: [
        {
          station: { stationId: "market" },
          expected: {
            worktreePath: "/srv/wt/market/mkt-91",
            registeredRoot: "/srv/wt",
            branch: "chef/market/mkt-91",
            head: "market-new-1",
            delivered: true,
          },
          observed: {
            verified: true,
            exists: true,
            canonicalPath: "/srv/wt/market/mkt-91",
            isSymlinkEscape: false,
            branch: "chef/market/mkt-91",
            head: "market-new-1",
            trackedDirty: false,
            stagedDirty: false,
            untrackedFiles: ["temp.log"],
            ignoredFiles: [],
            activeCooks: 0,
          },
        },
      ],
      now: 71_000,
    });

    assert.equal(degraded.ok, true);
    assert.equal(degraded.complete, false);
    assert.equal(degraded.summary.allClear, false);
    assert.equal(degraded.summary.degradedCount, 1);
    assert.equal(degraded.summary.blockedCleanupCount, 1);
    assert.equal(degraded.cleanup[0].action, "refuse");
    assert.equal(degraded.cleanup[0].allowForcedCleanup, false);
    assert.equal(degraded.cleanup[0].canReleaseSlot, false);
    assert.equal(degraded.proposals.length, 1);

    // Verify Core watermark stayed at "core-base" while Market advanced to "market-new-1", and health marked degraded.
    const snap = await pass.read();
    const driftRec = snap.records.find((r) => r.space === "drift" && r.key === "product-drift");
    const healthRec = snap.records.find((r) => r.space === "health" && r.key === "product-drift");
    assert.equal(driftRec.data.watermarks["core:main"].lastSeenMergeSha, "core-base");
    assert.equal(driftRec.data.watermarks["market:main"].lastSeenMergeSha, "market-new-1");
    assert.equal(driftRec.data.watermarks["core:main"].degraded, true);
    assert.equal(driftRec.data.watermarks["core:main"].lastCheckedAt, 70_000);
    assert.equal(driftRec.data.watermarks["core:main"].lastErrorAt, 71_000);
    assert.equal(healthRec.data.status, "degraded");
    assert.equal(healthRec.data.ok, false);
    assert.equal(healthRec.data.lastSuccess, 70_000);

    // Tick 3: Core recovers and surfaces missed external merge since preserved "core-base" -> both obligations tracked!
    const recovered = await runDriftJob({
      pass,
      product,
      targets: ORCHARD_TARGETS,
      policies: ORCHARD_POLICIES,
      readMergedChanges: makeOrchardFakeForge({
        core: {
          tip: "core-new-1",
          commits: [{ sha: "core-new-1", pr: 120, files: ["docs/api.md"] }],
        },
        market: { tip: "market-new-1", commits: [] },
      }),
      now: 72_000,
    });

    assert.equal(recovered.ok, true);
    assert.equal(recovered.complete, true);
    const restored = (await pass.read()).records.find((r) => r.space === "drift" && r.key === "product-drift");
    assert.equal(restored.data.watermarks["core:main"].degraded, false);
    assert.equal(restored.data.watermarks["core:main"].lastErrorAt, null);
    assert.equal(recovered.summary.openCount, 2);
    assert.equal(recovered.proposals.length, 2);
  });
});
