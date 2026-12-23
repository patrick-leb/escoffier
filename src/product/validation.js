// Pure validation, path-matching, and circuit-breaker helpers for Unit D (Product & Delivery).
// Zero external dependencies; Node 20+ ESM compatible.

export const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
export const SAFE_SHA_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const SAFE_REF_NAME_RE = /^[^\x00-\x1f\x7f\s]+$/;

export const VALID_FORGES = new Set(["github", "gitlab"]);
export const VALID_PR_STATES = new Set(["open", "closed", "merged"]);
export const VALID_CI_STATES = new Set(["passed", "failed", "pending", "unknown"]);

export const OBSERVED_KEYS = Object.freeze([
  "forge",
  "repo",
  "number",
  "base",
  "head",
  "state",
  "mergeSha",
  "files",
  "ci",
  "approvals",
  "unresolved",
  "mergeable",
  "complete",
]);

const OBSERVED_KEY_SET = new Set(OBSERVED_KEYS);

export const DEFAULT_CIRCUIT_BREAKERS = Object.freeze({
  maxInternalReviewRounds: 3,
  maxCiFixRounds: 5,
  maxExternalReviewCycles: 4,
  repeatFailureThreshold: 2,
});

export function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isNonEmptyString(value, maxLen = 256) {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= maxLen &&
    value.trim() === value &&
    !/[\x00-\x1f\x7f]/.test(value)
  );
}

export function isSafeId(value) {
  return typeof value === "string" && SAFE_ID_RE.test(value);
}

export function isSafeSha(value) {
  return typeof value === "string" && SAFE_SHA_RE.test(value);
}

export function isValidRepo(value, forge = null) {
  if (!isNonEmptyString(value, 256)) return false;
  if (!SAFE_REF_NAME_RE.test(value)) return false;
  if (value.startsWith("/") || value.endsWith("/") || value.startsWith("-")) return false;
  if (value.includes("..") || value.includes("//") || value.includes("?") || value.includes("#")) {
    return false;
  }
  const parts = value.split("/");
  if (forge === "github") {
    return parts.length === 2 && parts.every((p) => /^[A-Za-z0-9._-]+$/.test(p));
  }
  if (forge === "gitlab") {
    return parts.length >= 2 && parts.every((p) => /^[A-Za-z0-9._-]+$/.test(p));
  }
  return parts.length >= 2 && parts.every((p) => /^[A-Za-z0-9._-]+$/.test(p));
}

export function isValidBranch(value) {
  if (!isNonEmptyString(value, 256)) return false;
  if (!SAFE_REF_NAME_RE.test(value)) return false;
  if (value.startsWith("-") || value.includes("..") || value.includes("\\")) return false;
  return true;
}

export function validateRef(ref) {
  if (!isPlainObject(ref)) return null;
  const { forge, repo, number, base, head } = ref;
  if (!VALID_FORGES.has(forge)) return null;
  if (!isValidRepo(repo, forge)) return null;
  if (!Number.isSafeInteger(number) || number <= 0) return null;
  if (!isValidBranch(base)) return null;
  if (!isSafeSha(head)) return null;
  return { forge, repo, number, base, head };
}

export function normalizeRepoPath(filePath) {
  let norm = String(filePath).replace(/\\/g, "/");
  while (norm.startsWith("./")) {
    norm = norm.slice(2);
  }
  return norm;
}

export function isValidFilePath(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 1024) return false;
  if (/[\x00-\x1f\x7f]/.test(value)) return false;
  return true;
}

export function validateObserved(raw) {
  if (!isPlainObject(raw)) return null;
  const keys = Object.keys(raw);
  if (keys.length !== OBSERVED_KEYS.length) return null;
  for (const key of keys) {
    if (!OBSERVED_KEY_SET.has(key)) return null;
  }

  const {
    forge,
    repo,
    number,
    base,
    head,
    state,
    mergeSha,
    files,
    ci,
    approvals,
    unresolved,
    mergeable,
    complete,
  } = raw;

  if (!VALID_FORGES.has(forge)) return null;
  if (!isValidRepo(repo, forge)) return null;
  if (!Number.isSafeInteger(number) || number <= 0) return null;
  if (!isValidBranch(base)) return null;
  if (!isSafeSha(head)) return null;
  if (!VALID_PR_STATES.has(state)) return null;
  if (mergeSha !== null && !isSafeSha(mergeSha)) return null;
  if (!Array.isArray(files)) return null;
  const normalizedFiles = [];
  for (const file of files) {
    if (!isValidFilePath(file)) return null;
    normalizedFiles.push(file);
  }
  if (!VALID_CI_STATES.has(ci)) return null;
  if (!Number.isSafeInteger(approvals) || approvals < 0) return null;
  if (!Number.isSafeInteger(unresolved) || unresolved < 0) return null;
  if (typeof mergeable !== "boolean") return null;
  if (typeof complete !== "boolean") return null;

  return {
    forge,
    repo,
    number,
    base,
    head,
    state,
    mergeSha,
    files: normalizedFiles,
    ci,
    approvals,
    unresolved,
    mergeable,
    complete,
  };
}

export function globToRegExp(pattern) {
  const normalized = normalizeRepoPath(pattern);
  let re = "^";
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        if (normalized[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else {
        re += "[^/]*";
      }
    } else if (ch === "?") {
      re += "[^/]";
    } else if ("+.^$|()[]{}".includes(ch)) {
      re += "\\" + ch;
    } else {
      re += ch;
    }
  }
  re += "$";
  return new RegExp(re);
}

export function matchPaths(files, patterns = []) {
  if (!Array.isArray(files) || !Array.isArray(patterns) || patterns.length === 0) {
    return [];
  }
  const compiled = patterns
    .filter((p) => typeof p === "string" && p.length > 0)
    .map((pattern) => ({ pattern, regex: globToRegExp(pattern) }));
  const matches = [];
  for (const file of files) {
    if (typeof file !== "string" || file.length === 0) continue;
    const norm = normalizeRepoPath(file);
    for (const { pattern, regex } of compiled) {
      if (regex.test(norm)) {
        matches.push({ file: norm, pattern });
        break;
      }
    }
  }
  return matches;
}

export function evaluateCircuitBreakers(boardEntry, configuredBreakers = {}) {
  if (!isPlainObject(boardEntry)) {
    return { tripped: false, reasons: [] };
  }
  const breakers = {
    ...DEFAULT_CIRCUIT_BREAKERS,
    ...(isPlainObject(configuredBreakers) ? configuredBreakers : {}),
  };
  const counters = isPlainObject(boardEntry.counters) ? boardEntry.counters : {};
  const errorSignatures = isPlainObject(boardEntry.errorSignatures)
    ? boardEntry.errorSignatures
    : {};
  const reasons = [];

  if (
    Number.isSafeInteger(breakers.maxInternalReviewRounds) &&
    breakers.maxInternalReviewRounds > 0 &&
    Number(counters.internalReviewRounds || 0) >= breakers.maxInternalReviewRounds
  ) {
    reasons.push(
      `circuit-breaker:internal-review-rounds:${counters.internalReviewRounds}/${breakers.maxInternalReviewRounds}`
    );
  }
  if (
    Number.isSafeInteger(breakers.maxCiFixRounds) &&
    breakers.maxCiFixRounds > 0 &&
    Number(counters.ciFixRounds || 0) >= breakers.maxCiFixRounds
  ) {
    reasons.push(
      `circuit-breaker:ci-fix-rounds:${counters.ciFixRounds}/${breakers.maxCiFixRounds}`
    );
  }
  if (
    Number.isSafeInteger(breakers.maxExternalReviewCycles) &&
    breakers.maxExternalReviewCycles > 0 &&
    Number(counters.externalReviewCycles || 0) >= breakers.maxExternalReviewCycles
  ) {
    reasons.push(
      `circuit-breaker:external-review-cycles:${counters.externalReviewCycles}/${breakers.maxExternalReviewCycles}`
    );
  }
  if (
    Number.isSafeInteger(breakers.repeatFailureThreshold) &&
    breakers.repeatFailureThreshold > 0
  ) {
    for (const [sig, count] of Object.entries(errorSignatures)) {
      if (Number(count || 0) >= breakers.repeatFailureThreshold) {
        reasons.push(
          `circuit-breaker:repeat-failure:${sig}:${count}/${breakers.repeatFailureThreshold}`
        );
      }
    }
  }

  return { tripped: reasons.length > 0, reasons };
}
