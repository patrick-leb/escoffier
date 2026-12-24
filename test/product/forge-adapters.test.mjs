import test from "node:test";
import assert from "node:assert/strict";
import {
  assertReadOnlyCommand,
  createForgeEvidenceReader,
  createForgeDriftReader,
  createGitHubClaimVerifier,
  createGitHubEvidenceReader,
  createGitLabEvidenceReader,
  createGitLabDriftReader,
  createWorktreeInspector,
  evaluateCleanup,
  inspect,
  reconcile,
} from "../../src/product/index.js";

test("assertReadOnlyCommand: blocks mutating gh, glab, GraphQL mutations, and mutating git commands", () => {
  for (const [cmd, endpoint] of [["gh", "repos/a/b/pulls/1"], ["glab", "projects/a%2Fb/merge_requests/1"]]) {
    assert.doesNotThrow(() => assertReadOnlyCommand(cmd, ["api", endpoint, "-X", "GET"]));
    for (const extra of [[], ["-XPOST"], ["-XDELETE"], ["-f", "x=y"], ["-F", "x=y"],
      ["--input", "-"], ["-X", "GET", "--raw-field", "x=y"], ["-X", "GET", "-XPOST"]]) {
      assert.throws(() => assertReadOnlyCommand(cmd, ["api", endpoint, ...extra]));
    }
    for (const query of ["query{viewer{login}}", "query A{viewer{login}} mutation B{closeIssue{id}}"]) {
      assert.throws(() => assertReadOnlyCommand(cmd, ["api", "graphql", "-f", `query=${query}`]));
    }
  }
  for (const args of [["HEAD", "refs/heads/foo"], ["-d", "HEAD"]]) {
    assert.throws(() => assertReadOnlyCommand("git", ["-C", "/tmp/wt", "symbolic-ref", ...args]));
  }

  assert.throws(() => assertReadOnlyCommand("gh", ["pr", "merge", "1"]));
  assert.throws(() => assertReadOnlyCommand("gh", ["api", "-X", "POST", "repos/a/b/issues"]));
  assert.throws(() =>
    assertReadOnlyCommand("gh", ["api", "graphql", "-f", "query=mutation{closeIssue{id}}"])
  );
  assert.throws(() => assertReadOnlyCommand("glab", ["mr", "merge", "1"]));
  assert.throws(() =>
    assertReadOnlyCommand("glab", ["api", "--method=DELETE", "projects/a%2Fb/merge_requests/1"])
  );
  assert.throws(() => assertReadOnlyCommand("git", ["-C", "/tmp/wt", "worktree", "remove", "--force"]));
  assert.throws(() => assertReadOnlyCommand("git", ["-C", "/tmp/wt", "branch", "-D", "feat"]));
  assert.throws(() => assertReadOnlyCommand("rm", ["-rf", "/tmp/wt"]));
});

test("GitHub evidence adapter: paginates files, checks, reviews, and GraphQL threads; excludes self-approval", async () => {
  const calls = [];
  const reader = createGitHubEvidenceReader({
    perPage: 2,
    maxPages: 5,
    run: async (cmd, args) => {
      calls.push([cmd, ...args]);
      assert.equal(cmd, "gh");
      const endpoint = args[1];
      if (endpoint === "repos/orchard/web/pulls/12") {
        return JSON.stringify({
          number: 12,
          state: "open",
          merged: false,
          merge_commit_sha: null,
          mergeable: true,
          mergeable_state: "clean",
          user: { login: "author1" },
          base: { ref: "main", repo: { full_name: "orchard/web" } },
          head: { sha: "aaa111222" },
        });
      }
      if (endpoint === "repos/orchard/web/pulls/12/files?per_page=2&page=1") {
        return [{ filename: "src/a.js" }, { filename: "src/b.js" }];
      }
      if (endpoint === "repos/orchard/web/pulls/12/files?per_page=2&page=2") {
        return [{ filename: "src/c.js", previous_filename: "sensitive/key.js" }];
      }
      if (endpoint === "repos/orchard/web/commits/aaa111222/check-runs?per_page=2&page=1") {
        return {
          total_count: 2,
          check_runs: [
            { status: "completed", conclusion: "success" },
            { status: "completed", conclusion: "neutral" },
          ],
        };
      }
      if (endpoint === "repos/orchard/web/commits/aaa111222/status") {
        return { state: "success", statuses: [] };
      }
      if (endpoint === "repos/orchard/web/pulls/12/reviews?per_page=2&page=1") {
        return [
          { user: { login: "author1" }, state: "APPROVED" }, // self-approval ignored
          { user: { login: "reviewerA" }, state: "APPROVED" },
        ];
      }
      if (endpoint === "repos/orchard/web/pulls/12/reviews?per_page=2&page=2") {
        return [
          { user: { login: "reviewerB" }, state: "APPROVED" },
          { user: { login: "reviewerB" }, state: "CHANGES_REQUESTED" }, // revoked
        ];
      }
      if (endpoint === "repos/orchard/web/pulls/12/reviews?per_page=2&page=3") {
        return [];
      }
      if (endpoint === "graphql") {
        const afterArg = args.find((a) => a.startsWith("after="));
        if (!afterArg) {
          return {
            data: {
              repository: {
                pullRequest: {
                  reviewThreads: {
                    nodes: [{ id: "t1", isResolved: true }],
                    pageInfo: { hasNextPage: true, endCursor: "cur1" },
                  },
                },
              },
            },
          };
        }
        return {
          data: {
            repository: {
              pullRequest: {
                reviewThreads: {
                  nodes: [{ id: "t2", isResolved: false }],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            },
          },
        };
      }
      throw new Error(`Unexpected call: ${args.join(" ")}`);
    },
  });

  const ref = {
    forge: "github",
    repo: "orchard/web",
    number: 12,
    base: "main",
    head: "aaa111222",
  };
  const observed = await inspect(ref, reader);
  assert.deepEqual(observed, {
    forge: "github",
    repo: "orchard/web",
    number: 12,
    base: "main",
    head: "aaa111222",
    state: "open",
    mergeSha: null,
    files: ["src/a.js", "src/b.js", "src/c.js", "sensitive/key.js"],
    ci: "passed",
    approvals: 1,
    unresolved: 1,
    mergeable: true,
    complete: true,
  });
  const decision = reconcile({
    station: { stationId: "web", profile: "work", sensitivePaths: ["sensitive/**"] },
    expected: ref,
    observed,
  });
  assert.ok(decision.reasons.includes("sensitive-paths-approval-required:sensitive/key.js"));
  assert.ok(calls.length >= 8);
  const [, ...query] = calls.find((call) => call[2] === "graphql");
  query[3] += " mutation B{closeIssue{id}}";
  assert.throws(() => assertReadOnlyCommand("gh", query));
});

test("GitHub evidence adapter: missing thread data or truncated file pages sets complete=false", async () => {
  const reader = createGitHubEvidenceReader({
    perPage: 1,
    maxPages: 1,
    run: async (_cmd, args) => {
      const endpoint = args[1];
      if (endpoint === "repos/orchard/web/pulls/12") {
        return {
          number: 12,
          state: "open",
          merged: false,
          mergeable: true,
          base: { ref: "main", repo: { full_name: "orchard/web" } },
          head: { sha: "aaa111222" },
        };
      }
      if (endpoint.includes("/files")) {
        // Full page at maxPages=1 -> potentially truncated!
        return [{ filename: "src/a.js" }];
      }
      if (endpoint.includes("/check-runs")) {
        return { total_count: 1, check_runs: [{ status: "completed", conclusion: "success" }] };
      }
      if (endpoint.includes("/status")) {
        return { state: "success", statuses: [] };
      }
      if (endpoint.includes("/reviews")) {
        return [];
      }
      if (endpoint === "graphql") {
        throw new Error("GraphQL rate limited");
      }
      throw new Error(`Unexpected: ${endpoint}`);
    },
  });

  const ref = {
    forge: "github",
    repo: "orchard/web",
    number: 12,
    base: "main",
    head: "aaa111222",
  };
  const observed = await inspect(ref, reader);
  assert.ok(observed);
  assert.equal(observed.complete, false);

  const verdict = reconcile({
    station: { stationId: "web", profile: "work", forge: { type: "github" } },
    expected: ref,
    observed,
    review: { head: ref.head, boardEntry: { internalReviewVerdict: "PASS", headSha: ref.head } },
  });
  assert.equal(verdict.action, "wait");
  assert.ok(verdict.reasons.includes("incomplete-evidence"));
});

test("GitLab evidence adapter: handles squash merges, paginated diffs/discussions, and overflow=true", async () => {
  const run = async (cmd, args) => {
    assert.equal(cmd, "glab");
    const ep = args[1];
    if (ep === "projects/orchard%2Fcore/merge_requests/55") {
      return {
        iid: 55,
        state: "merged",
        target_branch: "main",
        sha: "head555",
        squash_commit_sha: "squash555",
        merge_commit_sha: null,
        has_conflicts: false,
        merge_status: "can_be_merged",
        author: { id: 1, username: "dev1" },
        head_pipeline: { status: "success" },
        references: { full: "orchard/core!55" },
      };
    }
    if (ep === "projects/orchard%2Fcore/merge_requests/55/diffs?per_page=100&page=1") {
      return [{ new_path: "api/orders.js" }, { new_path: "schema/v2.json", old_path: "shared/v1.json" }];
    }
    if (ep === "projects/orchard%2Fcore/merge_requests/55/approvals") {
      return {
        approved_by: [
          { user: { id: 1, username: "dev1" } }, // author excluded
          { user: { id: 2, username: "lead" } },
        ],
      };
    }
    if (ep === "projects/orchard%2Fcore/merge_requests/55/discussions?per_page=100&page=1") {
      return [
        {
          id: "d1",
          notes: [{ resolvable: true, resolved: true }],
        },
      ];
    }
    throw new Error(`Unexpected glab endpoint: ${ep}`);
  };

  const unified = createForgeEvidenceReader({ run });
  const ref = {
    forge: "gitlab",
    repo: "orchard/core",
    number: 55,
    base: "main",
    head: "head555",
  };
  const observed = await inspect(ref, unified);
  assert.deepEqual(observed, {
    forge: "gitlab",
    repo: "orchard/core",
    number: 55,
    base: "main",
    head: "head555",
    state: "merged",
    mergeSha: "squash555",
    files: ["api/orders.js", "schema/v2.json", "shared/v1.json"],
    ci: "passed",
    approvals: 1,
    unresolved: 0,
    mergeable: false,
    complete: true,
  });

  const decision = reconcile({
    station: { stationId: "core", profile: "work", sharedPaths: ["shared/**"] },
    expected: ref,
    observed,
  });
  assert.ok(decision.reasons.includes("shared-paths-unaudited:shared/v1.json"));

  // Overflow flag marks evidence incomplete -> merged incomplete escalates to ask.
  const overflowReader = createGitLabEvidenceReader({
    run: async (cmd, args) => {
      const res = await run(cmd, args);
      if (args[1] === "projects/orchard%2Fcore/merge_requests/55") {
        return { ...res, overflow: true };
      }
      return res;
    },
  });
  const incomplete = await inspect(ref, overflowReader);
  assert.equal(incomplete.complete, false);
});

test("createWorktreeInspector: inspects clean, dirty/ignored, absent, and unverifiable worktrees via injected ports", async () => {
  const wtPath = "/home/user/.opencode-kitchen/worktrees/core/orch-10";

  // Dirty with ignored file -> evaluateCleanup refuses.
  const dirtyInspector = createWorktreeInspector({
    exists: async () => true,
    realpath: async (p) => p,
    countActiveCooks: async () => 0,
    run: async (cmd, args) => {
      assert.equal(cmd, "git");
      if (args.includes("--abbrev-ref")) return "chef/core/orch-10\n";
      if (args.includes("rev-parse")) return "abc1234\n";
      if (args.includes("status")) return "!! .env.local\n";
      throw new Error(`Unexpected git args: ${args.join(" ")}`);
    },
  });

  const observedDirty = await dirtyInspector(wtPath);
  assert.equal(observedDirty.verified, true);
  assert.deepEqual(observedDirty.ignoredFiles, [".env.local"]);

  const decision = evaluateCleanup({
    station: { stationId: "core" },
    expected: {
      worktreePath: wtPath,
      registeredRoot: "/home/user/.opencode-kitchen/worktrees",
      branch: "chef/core/orch-10",
      head: "abc1234",
      delivered: true,
    },
    observed: observedDirty,
    capabilities: { nonForcingCleanupSupported: true },
  });
  assert.equal(decision.action, "refuse");
  assert.equal(decision.allowForcedCleanup, false);
  assert.ok(decision.reasons.some((r) => r.startsWith("dirty-ignored-files")));

  // Absent worktree -> verified absent -> slot release allowed.
  const absentInspector = createWorktreeInspector({
    exists: async () => false,
    realpath: async () => {
      throw new Error("should not call realpath when absent");
    },
    run: async () => {
      throw new Error("should not call git when absent");
    },
  });
  const observedAbsent = await absentInspector(wtPath);
  assert.deepEqual(observedAbsent, { verified: true, exists: false, activeCooks: 0 });
  const releaseDecision = evaluateCleanup({
    station: { stationId: "core" },
    expected: {
      worktreePath: wtPath,
      branch: "chef/core/orch-10",
      head: "abc1234",
      delivered: true,
    },
    observed: observedAbsent,
  });
  assert.equal(releaseDecision.action, "release");
  assert.equal(releaseDecision.canReleaseSlot, true);

  // Detached HEAD -> unverifiable -> refuse.
  const detachedInspector = createWorktreeInspector({
    exists: async () => true,
    realpath: async (p) => p,
    run: async (_cmd, args) => {
      if (args.includes("--abbrev-ref")) return "HEAD\n";
      if (args.includes("rev-parse")) return "abc1234\n";
      return "";
    },
  });
  const observedDetached = await detachedInspector(wtPath);
  assert.equal(observedDetached.verified, false);
});

test("GitLab drift requires complete reverse ancestry proof before accepting forward commits", async () => {
  const empty = { compare_timeout: false, commits: [] };
  const forward = { compare_timeout: false, commits: [{ id: "tip" }] };
  async function read(reverse, ahead = forward) {
    const reader = createGitLabDriftReader({
      run: async (_, [, endpoint]) => {
        if (endpoint.endsWith("/branches/main")) return { commit: { id: "tip" } };
        if (endpoint.endsWith("?from=tip&to=prior")) return reverse;
        if (endpoint.endsWith("?from=prior&to=tip")) return ahead;
        if (endpoint.endsWith("/merge_requests")) return [];
        if (endpoint.includes("/diff?")) return [{ new_path: "test/a", old_path: "api/a" }];
        throw new Error(endpoint);
      },
    });
    return reader({ forge: "gitlab", repo: "a/b", base: "main" }, { lastSeenMergeSha: "prior" });
  }
  const ok = await read(empty);
  assert.equal(ok.complete, true);
  assert.deepEqual(ok.changes[0].files, ["test/a", "api/a"]);
  const diverged = await read({ ...empty, commits: [{ id: "prior" }] });
  assert.equal(diverged.watermarkAncestry, "diverged");
  assert.equal(diverged.complete, false);
  for (const batch of [await read({}), await read({ ...empty, compare_timeout: true }),
    await read({ data: empty, hasNextPage: true }), await read(empty, { ...forward, truncated: true }),
    await read(empty, { ...forward, commits: [{ id: "partial" }] })]) {
    assert.equal(batch.watermarkAncestry, "unknown");
    assert.equal(batch.complete, false);
    assert.deepEqual(batch.changes, []);
  }
});

test("initial drift scans retain both sides of GitHub and GitLab renames", async () => {
  const reader = createForgeDriftReader({
    run: async (cmd, [, endpoint]) => {
      if (endpoint.endsWith("/branches/main")) return { commit: { sha: "tip", id: "tip" } };
      if (endpoint.includes("?state=")) {
        return [{ number: 1, iid: 1, merged_at: "2026-12-22T10:00:00Z", merge_commit_sha: "tip" }];
      }
      return cmd === "gh"
        ? [{ filename: "new", previous_filename: "old" }]
        : [{ new_path: "new", old_path: "old" }];
    },
  });
  for (const forge of ["github", "gitlab"]) {
    const batch = await reader({ forge, repo: "a/b", base: "main" });
    assert.equal(batch.complete, true);
    assert.deepEqual(batch.changes[0].files, ["new", "old"]);
  }
});

test("assertReadOnlyCommand: issue and signed-in user reads allow only a plain GET", () => {
  for (const endpoint of ["repos/a/b/issues/7", "user"]) {
    assert.doesNotThrow(() => assertReadOnlyCommand("gh", ["api", endpoint, "-X", "GET"]));
    for (const extra of [[], ["-X", "PATCH"], ["-X", "GET", "-f", "state=closed"], ["-f", "state=closed"], ["--method", "POST"]]) {
      assert.throws(() => assertReadOnlyCommand("gh", ["api", endpoint, ...extra]));
    }
  }
  for (const endpoint of ["repos/a/b/issues", "repos/a/b/issues/7/labels", "repos/a/b/issues/0", "user/repos", "users/x"]) {
    assert.throws(() => assertReadOnlyCommand("gh", ["api", endpoint, "-X", "GET"]));
  }
  assert.throws(() => assertReadOnlyCommand("glab", ["api", "user", "-X", "GET"]));
});

test("GitHub claim verifier: passes only on complete evidence of this station's claim", async () => {
  const good = {
    number: 7, state: "open", labels: [{ name: "In-Progress" }], assignees: [],
    repository_url: "https://api.github.com/repos/Example/Demo",
  };
  const verify = (issue, { user = { login: "Me" }, source = "github:example/demo#7", intake = {} } = {}) =>
    createGitHubClaimVerifier({
      run: async (_cmd, args) => {
        const answer = args[1] === "user" ? user : issue;
        if (answer instanceof Error) throw answer;
        return typeof answer === "string" ? answer : JSON.stringify(answer);
      },
    })({
      source,
      stationReg: { forgeRepo: "example/demo" },
      manifest: { intake: { claimLabel: "in-progress", blockedLabel: "needs-human", ...intake } },
    });

  assert.equal(await verify(good), true);
  assert.equal(await verify({ ...good, assignees: [{ login: "me" }] }), true);

  const { labels, assignees, repository_url, ...bare } = good;
  for (const issue of [
    { ...good, state: "closed" },
    { ...good, pull_request: {} },
    { ...good, number: 8 },
    { ...good, repository_url: "https://api.github.com/repos/example/moved" },
    { ...good, labels: [] },
    { ...good, labels: [{ name: "in-progress" }, { name: "needs-human" }] },
    { ...good, labels: [{ name: "in-progress" }, null] },
    { ...good, assignees: [{ login: "someone" }] },
    { ...good, assignees: [{}] },
    { ...bare, assignees, repository_url }, { ...bare, labels, repository_url }, { ...bare, labels, assignees },
    [], "", "not json", new Error("HTTP 502"),
  ]) assert.equal(await verify(issue), false, JSON.stringify(issue));

  const mine = { ...good, assignees: [{ login: "me" }] };
  for (const user of [new Error("offline"), {}, ""]) assert.equal(await verify(mine, { user }), false);
  for (const source of ["github:other/demo#7", "jira:jira.example.com:CART-7"]) assert.equal(await verify(good, { source }), false);
  for (const intake of [{ claimLabel: undefined }, { blockedLabel: undefined }]) assert.equal(await verify(good, { intake }), false);
});
