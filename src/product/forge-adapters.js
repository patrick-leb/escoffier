// Strictly read-only forge evidence, drift, and worktree adapters via injected ports.
// Never performs real network/process calls directly; all I/O flows through injected `run(cmd, args)`.

import {
  isNonEmptyString,
  isPlainObject,
  isSafeSha,
  isValidBranch,
  isValidFilePath,
  isValidRepo,
  validateObserved,
  validateRef,
} from "./validation.js";

const DEFAULT_MAX_PAGES = 10;
const DEFAULT_PER_PAGE = 100;

const GITHUB_FAIL_CONCLUSIONS = new Set([
  "FAILURE",
  "ERROR",
  "TIMED_OUT",
  "ACTION_REQUIRED",
  "CANCELLED",
  "STARTUP_FAILURE",
]);

const GITHUB_PENDING_STATES = new Set([
  "QUEUED",
  "IN_PROGRESS",
  "WAITING",
  "REQUESTED",
  "PENDING",
  "EXPECTED",
]);

const GITLAB_FAIL_PIPELINES = new Set(["failed", "canceled", "cancelled"]);
const GITLAB_PENDING_PIPELINES = new Set([
  "running",
  "pending",
  "created",
  "preparing",
  "waiting_for_resource",
  "scheduled",
  "manual",
]);

const GITHUB_THREADS_QUERY =
  "query($owner:String!,$repo:String!,$num:Int!,$after:String){repository(owner:$owner,name:$repo){pullRequest(number:$num){reviewThreads(first:100,after:$after){nodes{id isResolved}pageInfo{hasNextPage endCursor}}}}}";

function getApi(endpoint) {
  return ["api", endpoint, "-X", "GET"];
}

const REST_READS = {
  gh: /^repos\/[\w.-]+\/[\w.-]+\/(?:branches\/[^\s/]+|compare\/[\w.-]+|pulls(?:\/\d+(?:\/(?:files|reviews))?)?|commits\/[\w.-]+(?:\/(?:check-runs|status|pulls))?)(?:\?[^\s]+)?$|^repos\/[\w.-]+\/[\w.-]+\/issues\/[1-9]\d*$|^user$/,
  glab: /^projects\/[\w.%~-]+\/(?:merge_requests(?:\/\d+(?:\/(?:diffs|approvals|discussions))?)?|repository\/(?:branches\/[^\s/]+|compare|commits\/[\w.-]+\/(?:merge_requests|diff)))(?:\?[^\s]+)?$/,
};

function isThreadsQuery(args) {
  return (args.length === 10 || args.length === 12) &&
    args[1] === "graphql" && args[2] === "-f" && args[3] === `query=${GITHUB_THREADS_QUERY}` &&
    args[4] === "-F" && /^owner=[\w.-]+$/.test(args[5]) &&
    args[6] === "-F" && /^repo=[\w.-]+$/.test(args[7]) &&
    args[8] === "-F" && /^num=[1-9]\d*$/.test(args[9]) &&
    (args.length === 10 || (args[10] === "-F" && /^after=[^@\s]\S*$/.test(args[11])));
}

const GIT_READS = [
  ["rev-parse", "HEAD"],
  ["rev-parse", "--abbrev-ref", "HEAD"],
  ["status", "--porcelain=v1", "--untracked-files=all", "--ignored=matching"],
];

/** Enforce exact read-only CLI shapes before calling the injected runner. */
export function assertReadOnlyCommand(cmd, args) {
  if (!Array.isArray(args) || args.some((a) => typeof a !== "string")) {
    throw new Error("Invalid command arguments");
  }
  if ((cmd === "gh" || cmd === "glab") && args[0] === "api") {
    if (cmd === "gh" && isThreadsQuery(args)) return;
    if (args.length === 4 && args[2] === "-X" && args[3] === "GET" && REST_READS[cmd].test(args[1])) return;
  }
  if (cmd === "git" && args[0] === "-C" && args[1]) {
    if (GIT_READS.some((shape) => args.length === shape.length + 2 &&
      shape.every((token, i) => args[i + 2] === token))) return;
  }
  throw new Error("Refusing command outside read-only allowlist");
}

// A rename changes both path-based policy surfaces, even when the destination is harmless.
function addPaths(files, current, previous, renamed) {
  if (!isValidFilePath(current) || ((renamed || previous !== undefined) && !isValidFilePath(previous))) {
    return false;
  }
  files.add(current);
  if (previous !== undefined) files.add(previous);
  return true;
}

function addGitHubPaths(files, file) {
  return addPaths(files, file?.filename, file?.previous_filename, file?.status === "renamed");
}

function addGitLabPaths(files, diff) {
  if (diff?.renamed_file && !diff.new_path) return false;
  return addPaths(files, diff?.new_path ?? diff?.old_path, diff?.old_path, diff?.renamed_file);
}

async function runReadOnly(run, cmd, args) {
  assertReadOnlyCommand(cmd, args);
  return await run(cmd, [...args]);
}

function decodePortResponse(raw) {
  if (raw === null || raw === undefined) {
    return { ok: false, data: null, hasNextPage: undefined, nextPage: undefined };
  }
  let hasNextPage = undefined;
  let nextPage = undefined;
  let payload = raw;

  const isEnvelope =
    isPlainObject(raw) &&
    ("stdout" in raw ||
      ("data" in raw && ("hasNextPage" in raw || "nextPage" in raw)));

  if (isEnvelope) {
    if (typeof raw.hasNextPage === "boolean") hasNextPage = raw.hasNextPage;
    if ("nextPage" in raw) nextPage = raw.nextPage;
    payload = "data" in raw ? raw.data : raw.stdout;
  }

  if (typeof payload === "string") {
    const trimmed = payload.trim();
    if (!trimmed) return { ok: false, data: null, hasNextPage, nextPage };
    try {
      return { ok: true, data: JSON.parse(trimmed), hasNextPage, nextPage };
    } catch {
      return { ok: false, data: null, hasNextPage, nextPage };
    }
  }

  if (typeof payload === "object" && payload !== null) {
    return { ok: true, data: payload, hasNextPage, nextPage };
  }

  return { ok: false, data: null, hasNextPage, nextPage };
}

async function fetchPaginatedArray({ run, cmd, makeArgs, perPage, maxPages }) {
  const items = [];
  for (let page = 1; page <= maxPages; page++) {
    let raw;
    try {
      raw = await runReadOnly(run, cmd, makeArgs(page, perPage));
    } catch {
      return { items, complete: false };
    }
    const decoded = decodePortResponse(raw);
    if (!decoded.ok || !Array.isArray(decoded.data)) {
      return { items, complete: false };
    }
    items.push(...decoded.data);

    if (decoded.hasNextPage === false || decoded.nextPage === null) {
      return { items, complete: true };
    }
    if (decoded.hasNextPage === true || Boolean(decoded.nextPage)) {
      if (page >= maxPages) {
        return { items, complete: false };
      }
      continue;
    }
    if (decoded.data.length < perPage) {
      return { items, complete: true };
    }
    if (page >= maxPages) {
      return { items, complete: false };
    }
  }
  return { items, complete: false };
}

function summarizeGitHubCi(checkRuns, commitStatuses, completeChecks) {
  if (!completeChecks && checkRuns.length === 0 && commitStatuses.length === 0) {
    return "unknown";
  }

  let hasAny = false;
  let anyFailed = false;
  let anyPending = false;

  for (const run of checkRuns) {
    if (!isPlainObject(run)) continue;
    hasAny = true;
    const status = String(run.status || "").toUpperCase();
    const conclusion = String(run.conclusion || "").toUpperCase();
    if (GITHUB_FAIL_CONCLUSIONS.has(conclusion)) {
      anyFailed = true;
    } else if (status !== "COMPLETED" || GITHUB_PENDING_STATES.has(status) || !conclusion) {
      anyPending = true;
    }
  }

  for (const st of commitStatuses) {
    if (!isPlainObject(st)) continue;
    hasAny = true;
    const state = String(st.state || "").toUpperCase();
    if (state === "FAILURE" || state === "ERROR") {
      anyFailed = true;
    } else if (state === "PENDING" || state === "EXPECTED") {
      anyPending = true;
    }
  }

  if (anyFailed) return "failed";
  if (!completeChecks) return "unknown";
  if (anyPending || !hasAny) return "pending";
  return "passed";
}

function countGitHubIndependentApprovals(reviews, authorLogin) {
  const latestByReviewer = new Map();
  const normalizedAuthor = typeof authorLogin === "string" ? authorLogin.toLowerCase() : null;

  for (const rev of reviews) {
    if (!isPlainObject(rev)) continue;
    const login = typeof rev.user?.login === "string" ? rev.user.login.toLowerCase() : null;
    if (!login) continue;
    if (normalizedAuthor && login === normalizedAuthor) continue;
    const state = String(rev.state || "").toUpperCase();
    if (state === "APPROVED" || state === "CHANGES_REQUESTED" || state === "DISMISSED") {
      latestByReviewer.set(login, state);
    }
  }

  let count = 0;
  for (const state of latestByReviewer.values()) {
    if (state === "APPROVED") count += 1;
  }
  return count;
}

function normalizeGitHubPrState(pr) {
  if (pr.merged === true || pr.merged_at != null) {
    return {
      state: "merged",
      mergeSha: isSafeSha(pr.merge_commit_sha) ? pr.merge_commit_sha : null,
    };
  }
  const raw = String(pr.state || "").toLowerCase();
  if (raw === "open") return { state: "open", mergeSha: null };
  if (raw === "closed") return { state: "closed", mergeSha: null };
  return null;
}

/**
 * Create a read-only GitHub PR evidence reader compatible with `inspect(ref, read)`.
 */
export function createGitHubEvidenceReader({
  run,
  maxPages = DEFAULT_MAX_PAGES,
  perPage = DEFAULT_PER_PAGE,
} = {}) {
  if (typeof run !== "function") {
    throw new Error("createGitHubEvidenceReader requires an injected async `run(cmd, args)` port");
  }

  return async function readGitHubEvidence(ref) {
    const validRef = validateRef(ref);
    if (!validRef || validRef.forge !== "github") return null;

    const [owner, repoName] = validRef.repo.split("/");
    let prRaw;
    try {
      prRaw = await runReadOnly(run, "gh", getApi(
        `repos/${owner}/${repoName}/pulls/${validRef.number}`
      ));
    } catch {
      return null;
    }

    const prDecoded = decodePortResponse(prRaw);
    if (!prDecoded.ok || !isPlainObject(prDecoded.data)) return null;
    const pr = prDecoded.data;

    const stateInfo = normalizeGitHubPrState(pr);
    if (!stateInfo) return null;

    const observedRepo =
      typeof pr.base?.repo?.full_name === "string" && pr.base.repo.full_name.length > 0
        ? pr.base.repo.full_name
        : validRef.repo;
    const observedNumber = Number.isSafeInteger(pr.number) ? pr.number : validRef.number;
    const observedBase = typeof pr.base?.ref === "string" ? pr.base.ref : null;
    const observedHead = typeof pr.head?.sha === "string" ? pr.head.sha : null;
    if (!observedBase || !observedHead) return null;

    let complete = true;

    // 1. Paginated changed files.
    const filesPage = await fetchPaginatedArray({
      run,
      cmd: "gh",
      perPage,
      maxPages,
      makeArgs: (page, limit) => getApi(
        `repos/${owner}/${repoName}/pulls/${validRef.number}/files?per_page=${limit}&page=${page}`
      ),
    });
    if (!filesPage.complete) complete = false;
    const files = new Set();
    for (const f of filesPage.items) {
      if (!addGitHubPaths(files, f)) complete = false;
    }

    // 2. Paginated check runs + commit status for observedHead.
    let checksComplete = true;
    const checkRuns = [];
    for (let page = 1; page <= maxPages; page++) {
      let raw;
      try {
        raw = await runReadOnly(run, "gh", getApi(
          `repos/${owner}/${repoName}/commits/${observedHead}/check-runs?per_page=${perPage}&page=${page}`
        ));
      } catch {
        checksComplete = false;
        break;
      }
      const decoded = decodePortResponse(raw);
      if (!decoded.ok || !isPlainObject(decoded.data) || !Array.isArray(decoded.data.check_runs)) {
        checksComplete = false;
        break;
      }
      const batch = decoded.data.check_runs;
      checkRuns.push(...batch);
      const total = Number.isSafeInteger(decoded.data.total_count)
        ? decoded.data.total_count
        : null;

      if (decoded.hasNextPage === false || decoded.nextPage === null) break;
      if (total !== null && checkRuns.length >= total) break;
      if (batch.length < perPage && decoded.hasNextPage !== true) break;
      if (page >= maxPages) {
        checksComplete = false;
        break;
      }
    }

    let commitStatuses = [];
    try {
      const statusRaw = await runReadOnly(run, "gh", getApi(
        `repos/${owner}/${repoName}/commits/${observedHead}/status`
      ));
      const statusDecoded = decodePortResponse(statusRaw);
      if (statusDecoded.ok && isPlainObject(statusDecoded.data) && Array.isArray(statusDecoded.data.statuses)) {
        commitStatuses = statusDecoded.data.statuses;
      } else {
        checksComplete = false;
      }
    } catch {
      checksComplete = false;
    }

    if (!checksComplete) complete = false;
    const ci = summarizeGitHubCi(checkRuns, commitStatuses, checksComplete);

    // 3. Paginated reviews -> independent approvals.
    const reviewsPage = await fetchPaginatedArray({
      run,
      cmd: "gh",
      perPage,
      maxPages,
      makeArgs: (page, limit) => getApi(
        `repos/${owner}/${repoName}/pulls/${validRef.number}/reviews?per_page=${limit}&page=${page}`
      ),
    });
    if (!reviewsPage.complete) complete = false;
    const approvals = countGitHubIndependentApprovals(reviewsPage.items, pr.user?.login);

    // 4. Paginated GraphQL review threads (missing thread data must never look resolved!).
    let unresolved = 0;
    let cursor = null;
    for (let page = 1; page <= maxPages; page++) {
      const args = [
        "api",
        "graphql",
        "-f",
        `query=${GITHUB_THREADS_QUERY}`,
        "-F",
        `owner=${owner}`,
        "-F",
        `repo=${repoName}`,
        "-F",
        `num=${validRef.number}`,
      ];
      if (cursor) {
        args.push("-F", `after=${cursor}`);
      }
      let raw;
      try {
        raw = await runReadOnly(run, "gh", args);
      } catch {
        complete = false;
        break;
      }
      const decoded = decodePortResponse(raw);
      const threads = decoded.ok
        ? decoded.data?.data?.repository?.pullRequest?.reviewThreads
        : null;
      if (!isPlainObject(threads) || !Array.isArray(threads.nodes)) {
        complete = false;
        break;
      }
      for (const node of threads.nodes) {
        if (isPlainObject(node) && node.isResolved === false) {
          unresolved += 1;
        }
      }
      const pageInfo = threads.pageInfo;
      if (pageInfo?.hasNextPage === true) {
        if (page >= maxPages || !isNonEmptyString(pageInfo.endCursor, 256)) {
          complete = false;
          break;
        }
        cursor = pageInfo.endCursor;
      } else {
        break;
      }
    }

    const mergeable =
      stateInfo.state === "open" &&
      pr.mergeable === true &&
      String(pr.mergeable_state || "").toLowerCase() !== "dirty";

    return validateObserved({
      forge: "github",
      repo: observedRepo,
      number: observedNumber,
      base: observedBase,
      head: observedHead,
      state: stateInfo.state,
      mergeSha: stateInfo.mergeSha,
      files: [...files],
      ci,
      approvals,
      unresolved,
      mergeable,
      complete,
    });
  };
}

/**
 * Create a read-only check that a station's GitHub issue claim is visible on the forge.
 * A claim adds the claim label and assigns nobody, so an unassigned issue is fine;
 * an issue assigned only to other people is not ours.
 */
export function createGitHubClaimVerifier({ run } = {}) {
  if (typeof run !== "function") {
    throw new Error("createGitHubClaimVerifier requires an injected async `run(cmd, args)` port");
  }

  return async function verifyGitHubClaim({ source, stationReg, manifest }) {
    const { claimLabel, blockedLabel } = manifest?.intake ?? {};
    if (!isNonEmptyString(claimLabel) || !isNonEmptyString(blockedLabel)) return false;
    const repo = stationReg?.forgeRepo;
    const [, name, number] = /^github:([^#]+)#([1-9]\d*)$/.exec(source) ?? [];
    if (!name || name !== repo) return false;

    const read = async (endpoint) => {
      const { ok, data } = decodePortResponse(await runReadOnly(run, "gh", getApi(endpoint)));
      return ok && isPlainObject(data) ? data : null;
    };
    try {
      const issue = await read(`repos/${repo}/issues/${number}`);
      // A transferred issue redirects to its new repository.
      if (issue?.repository_url?.toLowerCase() !== `https://api.github.com/repos/${repo}` ||
        issue.number !== Number(number) || issue.state !== "open" || Object.hasOwn(issue, "pull_request") ||
        !Array.isArray(issue.labels) || !issue.labels.every((l) => typeof l?.name === "string") ||
        !Array.isArray(issue.assignees) || !issue.assignees.every((a) => isNonEmptyString(a?.login))) return false;

      const labels = issue.labels.map((l) => l.name.toLowerCase());
      if (!labels.includes(claimLabel.toLowerCase()) || labels.includes(blockedLabel.toLowerCase())) return false;
      if (issue.assignees.length === 0) return true;
      const me = (await read("user"))?.login;
      return isNonEmptyString(me) && issue.assignees.some((a) => a.login.toLowerCase() === me.toLowerCase());
    } catch {
      return false;
    }
  };
}

function normalizeGitLabMrState(mr) {
  const raw = String(mr.state || "").toLowerCase();
  if (raw === "opened") return { state: "open", mergeSha: null };
  if (raw === "closed") return { state: "closed", mergeSha: null };
  if (raw === "merged") {
    const sha = isSafeSha(mr.squash_commit_sha)
      ? mr.squash_commit_sha
      : isSafeSha(mr.merge_commit_sha)
        ? mr.merge_commit_sha
        : null;
    return { state: "merged", mergeSha: sha };
  }
  return null;
}

function mapGitLabPipelineStatus(status) {
  const s = String(status || "").toLowerCase();
  if (s === "success") return "passed";
  if (GITLAB_FAIL_PIPELINES.has(s)) return "failed";
  if (GITLAB_PENDING_PIPELINES.has(s)) return "pending";
  return "unknown";
}

function countGitLabIndependentApprovals(approvalsData, author) {
  if (!isPlainObject(approvalsData) || !Array.isArray(approvalsData.approved_by)) {
    return null;
  }
  const authorId = author?.id ?? null;
  const authorUsername =
    typeof author?.username === "string" ? author.username.toLowerCase() : null;
  const seen = new Set();

  for (const item of approvalsData.approved_by) {
    const user = isPlainObject(item?.user) ? item.user : item;
    if (!isPlainObject(user)) continue;
    const uid = user.id ?? null;
    const uname = typeof user.username === "string" ? user.username.toLowerCase() : null;
    if (authorId !== null && uid === authorId) continue;
    if (authorUsername && uname === authorUsername) continue;
    const key = uid !== null ? `id:${uid}` : uname ? `u:${uname}` : null;
    if (key) seen.add(key);
  }
  return seen.size;
}

/**
 * Create a read-only GitLab MR evidence reader compatible with `inspect(ref, read)`.
 */
export function createGitLabEvidenceReader({
  run,
  maxPages = DEFAULT_MAX_PAGES,
  perPage = DEFAULT_PER_PAGE,
} = {}) {
  if (typeof run !== "function") {
    throw new Error("createGitLabEvidenceReader requires an injected async `run(cmd, args)` port");
  }

  return async function readGitLabEvidence(ref) {
    const validRef = validateRef(ref);
    if (!validRef || validRef.forge !== "gitlab") return null;

    const encodedRepo = encodeURIComponent(validRef.repo);
    let mrRaw;
    try {
      mrRaw = await runReadOnly(run, "glab", getApi(
        `projects/${encodedRepo}/merge_requests/${validRef.number}`
      ));
    } catch {
      return null;
    }

    const mrDecoded = decodePortResponse(mrRaw);
    if (!mrDecoded.ok || !isPlainObject(mrDecoded.data)) return null;
    const mr = mrDecoded.data;

    const stateInfo = normalizeGitLabMrState(mr);
    if (!stateInfo) return null;

    const observedRepo =
      typeof mr.references?.full === "string" && mr.references.full.includes("!")
        ? mr.references.full.split("!")[0]
        : typeof mr.project_path === "string" && mr.project_path.length > 0
          ? mr.project_path
          : validRef.repo;
    const observedNumber = Number.isSafeInteger(mr.iid) ? mr.iid : validRef.number;
    const observedBase = typeof mr.target_branch === "string" ? mr.target_branch : null;
    const observedHead =
      typeof mr.sha === "string"
        ? mr.sha
        : typeof mr.diff_refs?.head_sha === "string"
          ? mr.diff_refs.head_sha
          : null;
    if (!observedBase || !observedHead) return null;

    let complete = true;
    if (mr.overflow === true) complete = false;

    // 1. Paginated diffs -> changed file paths.
    const diffsPage = await fetchPaginatedArray({
      run,
      cmd: "glab",
      perPage,
      maxPages,
      makeArgs: (page, limit) => getApi(
        `projects/${encodedRepo}/merge_requests/${validRef.number}/diffs?per_page=${limit}&page=${page}`
      ),
    });
    if (!diffsPage.complete) complete = false;
    const fileSet = new Set();
    for (const diff of diffsPage.items) {
      if (!addGitLabPaths(fileSet, diff)) complete = false;
    }

    // 2. Approvals.
    let approvals = 0;
    try {
      const appRaw = await runReadOnly(run, "glab", getApi(
        `projects/${encodedRepo}/merge_requests/${validRef.number}/approvals`
      ));
      const appDecoded = decodePortResponse(appRaw);
      const count = appDecoded.ok
        ? countGitLabIndependentApprovals(appDecoded.data, mr.author)
        : null;
      if (count === null) {
        complete = false;
      } else {
        approvals = count;
      }
    } catch {
      complete = false;
    }

    // 3. Paginated discussions -> unresolved resolvable threads.
    const discPage = await fetchPaginatedArray({
      run,
      cmd: "glab",
      perPage,
      maxPages,
      makeArgs: (page, limit) => getApi(
        `projects/${encodedRepo}/merge_requests/${validRef.number}/discussions?per_page=${limit}&page=${page}`
      ),
    });
    if (!discPage.complete) complete = false;
    let unresolved = 0;
    for (const d of discPage.items) {
      const notes = Array.isArray(d?.notes) ? d.notes : [];
      const hasUnresolved = notes.some((n) => n?.resolvable === true && n?.resolved !== true);
      if (hasUnresolved) unresolved += 1;
    }

    // 4. Head pipeline CI status.
    let ci = "unknown";
    if (isPlainObject(mr.head_pipeline) && typeof mr.head_pipeline.status === "string") {
      ci = mapGitLabPipelineStatus(mr.head_pipeline.status);
    } else if (isPlainObject(mr.pipeline) && typeof mr.pipeline.status === "string") {
      ci = mapGitLabPipelineStatus(mr.pipeline.status);
    } else {
      ci = "unknown";
    }

    const detailedStatus = String(mr.detailed_merge_status || "").toLowerCase();
    const mergeable =
      stateInfo.state === "open" &&
      mr.has_conflicts === false &&
      mr.merge_status !== "cannot_be_merged" &&
      detailedStatus !== "conflict" &&
      detailedStatus !== "checking" &&
      detailedStatus !== "unchecked";

    return validateObserved({
      forge: "gitlab",
      repo: observedRepo,
      number: observedNumber,
      base: observedBase,
      head: observedHead,
      state: stateInfo.state,
      mergeSha: stateInfo.mergeSha,
      files: [...fileSet],
      ci,
      approvals,
      unresolved,
      mergeable,
      complete,
    });
  };
}

/**
 * Unified read-only forge evidence reader for both GitHub and GitLab.
 */
export function createForgeEvidenceReader({
  run,
  maxPages = DEFAULT_MAX_PAGES,
  perPage = DEFAULT_PER_PAGE,
} = {}) {
  const github = createGitHubEvidenceReader({ run, maxPages, perPage });
  const gitlab = createGitLabEvidenceReader({ run, maxPages, perPage });

  return async function readForgeEvidence(ref) {
    const validRef = validateRef(ref);
    if (!validRef) return null;
    if (validRef.forge === "github") return await github(validRef);
    if (validRef.forge === "gitlab") return await gitlab(validRef);
    return null;
  };
}

function parseTimestampMs(value) {
  if (Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === "string" && value.length > 0) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return Math.trunc(parsed);
  }
  return null;
}

/**
 * Read-only GitHub drift reader for periodic upstream merged-change polling.
 */
export function createGitHubDriftReader({
  run,
  maxPages = DEFAULT_MAX_PAGES,
  perPage = DEFAULT_PER_PAGE,
} = {}) {
  if (typeof run !== "function") {
    throw new Error("createGitHubDriftReader requires an injected async `run(cmd, args)` port");
  }

  return async function readGitHubDrift(target, watermark = null) {
    if (
      !isPlainObject(target) ||
      target.forge !== "github" ||
      !isValidRepo(target.repo, "github") ||
      !isValidBranch(target.base)
    ) {
      return null;
    }

    const [owner, repoName] = target.repo.split("/");
    const encodedBase = encodeURIComponent(target.base);

    let branchRaw;
    try {
      branchRaw = await runReadOnly(run, "gh", getApi(
        `repos/${owner}/${repoName}/branches/${encodedBase}`
      ));
    } catch {
      return null;
    }
    const branchDecoded = decodePortResponse(branchRaw);
    const headSha = branchDecoded.ok ? branchDecoded.data?.commit?.sha : null;
    if (!isSafeSha(headSha)) return null;

    const lastSha = isPlainObject(watermark) && isSafeSha(watermark.lastSeenMergeSha)
      ? watermark.lastSeenMergeSha
      : null;

    if (lastSha && lastSha === headSha) {
      return {
        forge: "github",
        repo: target.repo,
        base: target.base,
        headSha,
        watermarkAncestry: "same",
        changes: [],
        complete: true,
      };
    }

    let complete = true;
    const changes = [];

    if (lastSha) {
      let compareRaw;
      try {
        compareRaw = await runReadOnly(run, "gh", getApi(
          `repos/${owner}/${repoName}/compare/${lastSha}...${headSha}`
        ));
      } catch {
        return null;
      }
      const cmpDecoded = decodePortResponse(compareRaw);
      if (!cmpDecoded.ok || !isPlainObject(cmpDecoded.data)) return null;
      const cmp = cmpDecoded.data;
      const status = String(cmp.status || "").toLowerCase();

      if (status === "diverged" || status === "behind") {
        return {
          forge: "github",
          repo: target.repo,
          base: target.base,
          headSha,
          watermarkAncestry: "diverged",
          changes: [],
          complete: true,
        };
      }
      if (status === "identical") {
        return {
          forge: "github",
          repo: target.repo,
          base: target.base,
          headSha,
          watermarkAncestry: "same",
          changes: [],
          complete: true,
        };
      }
      if (status !== "ahead" || !Array.isArray(cmp.commits)) {
        return {
          forge: "github",
          repo: target.repo,
          base: target.base,
          headSha,
          watermarkAncestry: "unknown",
          changes: [],
          complete: false,
        };
      }

      if (Number.isSafeInteger(cmp.total_commits) && cmp.total_commits > cmp.commits.length) {
        complete = false;
      }

      for (const c of cmp.commits) {
        const mergeSha = c?.sha;
        if (!isSafeSha(mergeSha)) {
          complete = false;
          continue;
        }
        let changeComplete = true;
        let prNumber = null;
        let prHead = null;
        let source = "direct-commit";
        let mergedAt = parseTimestampMs(c?.commit?.committer?.date || c?.commit?.author?.date);

        // Discover associated merged PR targeting this base branch.
        try {
          const pullsRaw = await runReadOnly(run, "gh", getApi(
            `repos/${owner}/${repoName}/commits/${mergeSha}/pulls?per_page=20&page=1`
          ));
          const pullsDecoded = decodePortResponse(pullsRaw);
          if (pullsDecoded.ok && Array.isArray(pullsDecoded.data)) {
            const matchedPr = pullsDecoded.data.find(
              (p) =>
                isPlainObject(p) &&
                p.merged_at != null &&
                p.base?.ref === target.base &&
                Number.isSafeInteger(p.number)
            );
            if (matchedPr) {
              prNumber = matchedPr.number;
              prHead = isSafeSha(matchedPr.head?.sha) ? matchedPr.head.sha : null;
              source = "pr";
              mergedAt = parseTimestampMs(matchedPr.merged_at) ?? mergedAt;
            }
          } else {
            changeComplete = false;
          }
        } catch {
          changeComplete = false;
        }

        // Fetch changed files via PR files (paginated) or commit detail.
        const files = new Set();
        if (prNumber !== null) {
          const prFiles = await fetchPaginatedArray({
            run,
            cmd: "gh",
            perPage,
            maxPages,
            makeArgs: (page, limit) => getApi(
              `repos/${owner}/${repoName}/pulls/${prNumber}/files?per_page=${limit}&page=${page}`
            ),
          });
          if (!prFiles.complete) changeComplete = false;
          for (const f of prFiles.items) {
            if (!addGitHubPaths(files, f)) changeComplete = false;
          }
        } else {
          try {
            const commitRaw = await runReadOnly(run, "gh", getApi(
              `repos/${owner}/${repoName}/commits/${mergeSha}`
            ));
            const commitDecoded = decodePortResponse(commitRaw);
            if (
              commitDecoded.ok &&
              isPlainObject(commitDecoded.data) &&
              Array.isArray(commitDecoded.data.files)
            ) {
              for (const f of commitDecoded.data.files) {
                if (!addGitHubPaths(files, f)) changeComplete = false;
              }
            } else {
              changeComplete = false;
            }
          } catch {
            changeComplete = false;
          }
        }

        if (!changeComplete) complete = false;
        changes.push({
          mergeSha,
          number: prNumber,
          head: prHead,
          files: [...files],
          complete: changeComplete,
          mergedAt,
          source,
        });
      }

      return {
        forge: "github",
        repo: target.repo,
        base: target.base,
        headSha,
        watermarkAncestry: "ancestor",
        changes,
        complete,
      };
    }

    // No prior watermark: inspect recent merged PRs targeting base.
    const pullsPage = await fetchPaginatedArray({
      run,
      cmd: "gh",
      perPage,
      maxPages,
      makeArgs: (page, limit) => getApi(
        `repos/${owner}/${repoName}/pulls?state=closed&base=${encodedBase}&sort=updated&direction=desc&per_page=${limit}&page=${page}`
      ),
    });
    if (!pullsPage.complete) complete = false;

    const mergedPrs = pullsPage.items.filter(
      (p) => isPlainObject(p) && p.merged_at != null && isSafeSha(p.merge_commit_sha)
    );
    // Present oldest to newest.
    mergedPrs.reverse();

    for (const pr of mergedPrs) {
      let changeComplete = true;
      const prFiles = await fetchPaginatedArray({
        run,
        cmd: "gh",
        perPage,
        maxPages,
        makeArgs: (page, limit) => getApi(
          `repos/${owner}/${repoName}/pulls/${pr.number}/files?per_page=${limit}&page=${page}`
        ),
      });
      if (!prFiles.complete) changeComplete = false;
      const files = new Set();
      for (const f of prFiles.items) {
        if (!addGitHubPaths(files, f)) changeComplete = false;
      }
      if (!changeComplete) complete = false;
      changes.push({
        mergeSha: pr.merge_commit_sha,
        number: Number.isSafeInteger(pr.number) ? pr.number : null,
        head: isSafeSha(pr.head?.sha) ? pr.head.sha : null,
        files: [...files],
        complete: changeComplete,
        mergedAt: parseTimestampMs(pr.merged_at),
        source: "pr",
      });
    }

    return {
      forge: "github",
      repo: target.repo,
      base: target.base,
      headSha,
      watermarkAncestry: "none",
      changes,
      complete,
    };
  };
}

/**
 * Read-only GitLab drift reader for periodic upstream merged-change polling.
 */
export function createGitLabDriftReader({
  run,
  maxPages = DEFAULT_MAX_PAGES,
  perPage = DEFAULT_PER_PAGE,
} = {}) {
  if (typeof run !== "function") {
    throw new Error("createGitLabDriftReader requires an injected async `run(cmd, args)` port");
  }

  return async function readGitLabDrift(target, watermark = null) {
    if (
      !isPlainObject(target) ||
      target.forge !== "gitlab" ||
      !isValidRepo(target.repo, "gitlab") ||
      !isValidBranch(target.base)
    ) {
      return null;
    }

    const encodedRepo = encodeURIComponent(target.repo);
    const encodedBase = encodeURIComponent(target.base);

    let branchRaw;
    try {
      branchRaw = await runReadOnly(run, "glab", getApi(
        `projects/${encodedRepo}/repository/branches/${encodedBase}`
      ));
    } catch {
      return null;
    }
    const branchDecoded = decodePortResponse(branchRaw);
    const headSha = branchDecoded.ok ? branchDecoded.data?.commit?.id : null;
    if (!isSafeSha(headSha)) return null;

    const lastSha = isPlainObject(watermark) && isSafeSha(watermark.lastSeenMergeSha)
      ? watermark.lastSeenMergeSha
      : null;

    if (lastSha && lastSha === headSha) {
      return {
        forge: "gitlab",
        repo: target.repo,
        base: target.base,
        headSha,
        watermarkAncestry: "same",
        changes: [],
        complete: true,
      };
    }

    let complete = true;
    const changes = [];

    if (lastSha) {
      const uncertain = {
        forge: "gitlab", repo: target.repo, base: target.base, headSha,
        watermarkAncestry: "unknown", changes: [], complete: false,
      };
      async function compare(from, to) {
        const endpoint = `projects/${encodedRepo}/repository/compare?from=${from}&to=${to}`;
        const result = decodePortResponse(await runReadOnly(run, "glab", getApi(endpoint)));
        const data = result.data;
        if (!result.ok || result.hasNextPage || result.nextPage || !Array.isArray(data?.commits) ||
            data.compare_timeout !== false || data.truncated || data.commits_truncated ||
            data.overflow || data.compare_same_ref || data.has_more ||
            (data.total_commits !== undefined && data.total_commits !== data.commits.length)) return null;
        return data;
      }

      // GitLab compares from the merge base. Only an empty reverse range proves ancestry.
      let cmp;
      try {
        const reverse = await compare(headSha, lastSha);
        if (!reverse) return uncertain;
        if (reverse.commits.length) return { ...uncertain, watermarkAncestry: "diverged" };
        cmp = await compare(lastSha, headSha);
        if (!cmp?.commits.some((c) => c?.id === headSha)) return uncertain;
      } catch {
        return uncertain;
      }

      for (const c of cmp.commits) {
        const mergeSha = c?.id;
        if (!isSafeSha(mergeSha)) {
          complete = false;
          continue;
        }
        let changeComplete = true;
        let mrNumber = null;
        let mrHead = null;
        let source = "direct-commit";
        let mergedAt = parseTimestampMs(c?.committed_date || c?.created_at);

        try {
          const mrsRaw = await runReadOnly(run, "glab", getApi(
            `projects/${encodedRepo}/repository/commits/${mergeSha}/merge_requests`
          ));
          const mrsDecoded = decodePortResponse(mrsRaw);
          if (mrsDecoded.ok && Array.isArray(mrsDecoded.data)) {
            const matchedMr = mrsDecoded.data.find(
              (m) =>
                isPlainObject(m) &&
                String(m.state || "").toLowerCase() === "merged" &&
                m.target_branch === target.base &&
                Number.isSafeInteger(m.iid)
            );
            if (matchedMr) {
              mrNumber = matchedMr.iid;
              mrHead = isSafeSha(matchedMr.sha) ? matchedMr.sha : null;
              source = "mr";
              mergedAt = parseTimestampMs(matchedMr.merged_at) ?? mergedAt;
            }
          } else {
            changeComplete = false;
          }
        } catch {
          changeComplete = false;
        }

        const fileSet = new Set();
        if (mrNumber !== null) {
          const diffsPage = await fetchPaginatedArray({
            run,
            cmd: "glab",
            perPage,
            maxPages,
            makeArgs: (page, limit) => getApi(
              `projects/${encodedRepo}/merge_requests/${mrNumber}/diffs?per_page=${limit}&page=${page}`
            ),
          });
          if (!diffsPage.complete) changeComplete = false;
          for (const d of diffsPage.items) {
            if (!addGitLabPaths(fileSet, d)) changeComplete = false;
          }
        } else {
          const commitDiffs = await fetchPaginatedArray({
            run,
            cmd: "glab",
            perPage,
            maxPages,
            makeArgs: (page, limit) => getApi(
              `projects/${encodedRepo}/repository/commits/${mergeSha}/diff?per_page=${limit}&page=${page}`
            ),
          });
          if (!commitDiffs.complete) changeComplete = false;
          for (const d of commitDiffs.items) {
            if (!addGitLabPaths(fileSet, d)) changeComplete = false;
          }
        }

        if (!changeComplete) complete = false;
        changes.push({
          mergeSha,
          number: mrNumber,
          head: mrHead,
          files: [...fileSet],
          complete: changeComplete,
          mergedAt,
          source,
        });
      }

      return {
        forge: "gitlab",
        repo: target.repo,
        base: target.base,
        headSha,
        watermarkAncestry: "ancestor",
        changes,
        complete,
      };
    }

    // No prior watermark: list merged MRs targeting base.
    const mrsPage = await fetchPaginatedArray({
      run,
      cmd: "glab",
      perPage,
      maxPages,
      makeArgs: (page, limit) => getApi(
        `projects/${encodedRepo}/merge_requests?state=merged&target_branch=${encodedBase}&order_by=updated_at&sort=desc&per_page=${limit}&page=${page}`
      ),
    });
    if (!mrsPage.complete) complete = false;

    const mergedMrs = [...mrsPage.items].reverse();
    for (const mr of mergedMrs) {
      const mergeSha = isSafeSha(mr?.squash_commit_sha)
        ? mr.squash_commit_sha
        : isSafeSha(mr?.merge_commit_sha)
          ? mr.merge_commit_sha
          : null;
      if (!mergeSha) {
        complete = false;
        continue;
      }
      let changeComplete = true;
      const diffsPage = await fetchPaginatedArray({
        run,
        cmd: "glab",
        perPage,
        maxPages,
        makeArgs: (page, limit) => getApi(
          `projects/${encodedRepo}/merge_requests/${mr.iid}/diffs?per_page=${limit}&page=${page}`
        ),
      });
      if (!diffsPage.complete) changeComplete = false;
      const fileSet = new Set();
      for (const d of diffsPage.items) {
        if (!addGitLabPaths(fileSet, d)) changeComplete = false;
      }
      if (!changeComplete) complete = false;
      changes.push({
        mergeSha,
        number: Number.isSafeInteger(mr.iid) ? mr.iid : null,
        head: isSafeSha(mr.sha) ? mr.sha : null,
        files: [...fileSet],
        complete: changeComplete,
        mergedAt: parseTimestampMs(mr.merged_at),
        source: "mr",
      });
    }

    return {
      forge: "gitlab",
      repo: target.repo,
      base: target.base,
      headSha,
      watermarkAncestry: "none",
      changes,
      complete,
    };
  };
}

/**
 * Unified read-only forge drift reader for GitHub and GitLab.
 */
export function createForgeDriftReader({
  run,
  maxPages = DEFAULT_MAX_PAGES,
  perPage = DEFAULT_PER_PAGE,
} = {}) {
  const github = createGitHubDriftReader({ run, maxPages, perPage });
  const gitlab = createGitLabDriftReader({ run, maxPages, perPage });

  return async function readForgeDrift(target, watermark = null) {
    if (!isPlainObject(target)) return null;
    if (target.forge === "github") return await github(target, watermark);
    if (target.forge === "gitlab") return await gitlab(target, watermark);
    return null;
  };
}

/**
 * Parse `git status --porcelain=v1 --untracked-files=all --ignored=matching` output.
 */
export function parsePorcelainStatus(stdout) {
  let trackedDirty = false;
  let stagedDirty = false;
  const untrackedFiles = [];
  const ignoredFiles = [];

  if (typeof stdout !== "string") {
    return null;
  }

  const lines = stdout.split(/\r?\n/).filter((l) => l.length > 0);
  for (const line of lines) {
    if (line.length < 4) return null;
    const x = line[0];
    const y = line[1];
    const file = line.slice(3);
    if (x === "?" && y === "?") {
      untrackedFiles.push(file);
    } else if (x === "!" && y === "!") {
      ignoredFiles.push(file);
    } else {
      if (x !== " ") stagedDirty = true;
      if (y !== " ") trackedDirty = true;
    }
  }

  return { trackedDirty, stagedDirty, untrackedFiles, ignoredFiles };
}

/**
 * Create a read-only worktree inspector using injected ports (zero direct filesystem/git execution).
 * Output feeds directly into `evaluateCleanup({ station, expected, observed, capabilities })`.
 */
export function createWorktreeInspector({
  run,
  exists,
  realpath,
  countActiveCooks,
} = {}) {
  if (typeof run !== "function" || typeof exists !== "function" || typeof realpath !== "function") {
    throw new Error("createWorktreeInspector requires injected `run`, `exists`, and `realpath` ports");
  }

  return async function inspectWorktree(worktreePath) {
    if (!isNonEmptyString(worktreePath, 1024) || !worktreePath.startsWith("/")) {
      return { verified: false, exists: false };
    }

    let activeCooks = 0;
    if (typeof countActiveCooks === "function") {
      try {
        const count = await countActiveCooks(worktreePath);
        if (!Number.isSafeInteger(count) || count < 0) {
          return { verified: false, exists: true };
        }
        activeCooks = count;
      } catch {
        return { verified: false, exists: true };
      }
    }

    let doesExist;
    try {
      doesExist = Boolean(await exists(worktreePath));
    } catch {
      return { verified: false, exists: true };
    }

    if (!doesExist) {
      return {
        verified: true,
        exists: false,
        activeCooks,
      };
    }

    let canonicalPath;
    try {
      canonicalPath = await realpath(worktreePath);
    } catch {
      return { verified: false, exists: true, activeCooks };
    }
    if (typeof canonicalPath !== "string" || !canonicalPath.startsWith("/")) {
      return { verified: false, exists: true, activeCooks };
    }

    try {
      const branchRaw = await runReadOnly(run, "git", [
        "-C",
        canonicalPath,
        "rev-parse",
        "--abbrev-ref",
        "HEAD",
      ]);
      const headRaw = await runReadOnly(run, "git", ["-C", canonicalPath, "rev-parse", "HEAD"]);
      const statusRaw = await runReadOnly(run, "git", [
        "-C",
        canonicalPath,
        "status",
        "--porcelain=v1",
        "--untracked-files=all",
        "--ignored=matching",
      ]);

      const branch = typeof branchRaw === "string" ? branchRaw.trim() : "";
      const head = typeof headRaw === "string" ? headRaw.trim() : "";
      const parsed = parsePorcelainStatus(typeof statusRaw === "string" ? statusRaw : null);
      if (!branch || branch === "HEAD" || !isSafeSha(head) || !parsed) {
        return { verified: false, exists: true, canonicalPath, activeCooks };
      }

      return {
        verified: true,
        exists: true,
        canonicalPath,
        isSymlinkEscape: canonicalPath !== worktreePath.replace(/\/+$/, ""),
        branch,
        head,
        trackedDirty: parsed.trackedDirty,
        stagedDirty: parsed.stagedDirty,
        untrackedFiles: parsed.untrackedFiles,
        ignoredFiles: parsed.ignoredFiles,
        activeCooks,
      };
    } catch {
      return { verified: false, exists: true, canonicalPath, activeCooks };
    }
  };
}
