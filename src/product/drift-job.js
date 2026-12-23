// Reusable Pass + Product periodic drift-job integration glue.
// Stores watermarks & open obligations in Pass via CAS, handles concurrent runs, lost responses,
// duplicate merges, cleanup gating, and degraded sources without losing data.
// Returns redacted summary and deterministic downstream proposal data ONLY (never automatic consent).

import { createHash } from "node:crypto";
import { isPlainObject, isSafeId, isSafeSha } from "./validation.js";

const DEFAULT_JOB_ID = "product-drift";
const DRIFT_SPACE = "drift";
const HEALTH_SPACE = "health";
const MAX_KNOWN_SHAS = 200;
const DEFAULT_MAX_CAS_RETRIES = 4;

function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).sort();
  const parts = [];
  for (const k of keys) {
    if (value[k] === undefined) continue;
    parts.push(`${JSON.stringify(k)}:${canonicalJson(value[k])}`);
  }
  return `{${parts.join(",")}}`;
}

function sha256(text) {
  return createHash("sha256").update(String(text), "utf8").digest("hex");
}

function toJsonSafe(value) {
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (Array.isArray(value)) return value.map((v) => toJsonSafe(v === undefined ? null : v));
  if (isPlainObject(value)) {
    const out = {};
    for (const k of Object.keys(value).sort()) {
      if (value[k] !== undefined) out[k] = toJsonSafe(value[k]);
    }
    return out;
  }
  return null;
}

function findRecord(snapshot, space, key) {
  const records = Array.isArray(snapshot?.records) ? snapshot.records : [];
  return records.find((r) => r.space === space && r.key === key) ?? null;
}

function extractTrackedMergeShas(snapshot, extraTracked) {
  const byStation = {};
  const add = (station, sha) => {
    if (!isSafeSha(sha)) return;
    const key = isSafeId(station) ? station : "*";
    if (!byStation[key]) byStation[key] = new Set();
    byStation[key].add(sha);
  };

  for (const rec of Array.isArray(snapshot?.records) ? snapshot.records : []) {
    if (rec.space !== "delivery" || !isPlainObject(rec.data)) continue;
    const sha = rec.data.mergeSha ?? rec.data.ref?.mergeSha ?? null;
    const station = rec.data.station ?? rec.data.stationId ?? null;
    if (sha) add(station, sha);
  }

  if (extraTracked instanceof Set || Array.isArray(extraTracked)) {
    for (const sha of extraTracked) add("*", sha);
  } else if (isPlainObject(extraTracked)) {
    for (const [station, list] of Object.entries(extraTracked)) {
      const items = list instanceof Set ? [...list] : Array.isArray(list) ? list : [];
      for (const sha of items) add(station, sha);
    }
  }

  // Merge wildcard "*" into each known station array; expose station-keyed arrays for detectDrift.
  const globalSet = byStation["*"] || new Set();
  const out = {};
  for (const [station, set] of Object.entries(byStation)) {
    if (station === "*") continue;
    out[station] = [...new Set([...globalSet, ...set])];
  }
  return { byStation: out, global: [...globalSet] };
}

function resolveTrackedForTargets(extracted, targets) {
  const map = { ...extracted.byStation };
  if (extracted.global.length > 0 && Array.isArray(targets)) {
    for (const t of targets) {
      if (isSafeId(t?.station)) {
        map[t.station] = [...new Set([...(map[t.station] || []), ...extracted.global])];
      }
    }
  }
  return map;
}

function extractDispositions(snapshot, extraDispositions) {
  const list = [];
  for (const rec of Array.isArray(snapshot?.records) ? snapshot.records : []) {
    if (!isPlainObject(rec.data)) continue;
    if (
      rec.space === "delivery" &&
      rec.data.kind === "impact-disposition" &&
      isPlainObject(rec.data.disposition)
    ) {
      list.push(rec.data.disposition);
    }
  }
  if (Array.isArray(extraDispositions)) {
    for (const d of extraDispositions) {
      if (isPlainObject(d)) list.push(d);
    }
  }
  return list;
}

function isResolvedStatus(status) {
  return status === "satisfied" || status === "waived";
}

function mergeObligations(currentList, incomingList) {
  const map = new Map();
  for (const item of Array.isArray(currentList) ? currentList : []) {
    if (isPlainObject(item) && typeof item.id === "string") {
      map.set(item.id, toJsonSafe(item));
    }
  }
  for (const raw of Array.isArray(incomingList) ? incomingList : []) {
    if (!isPlainObject(raw) || typeof raw.id !== "string") continue;
    const item = toJsonSafe(raw);
    const prev = map.get(item.id);
    if (!prev) {
      map.set(item.id, item);
      continue;
    }
    // Preserve verified resolution monotonically; never lose escalation or missed-external flag.
    if (isResolvedStatus(prev.status) && !isResolvedStatus(item.status)) {
      continue;
    }
    if (isResolvedStatus(item.status)) {
      map.set(item.id, item);
      continue;
    }
    const reasons = [...new Set([...(prev.reasons || []), ...(item.reasons || [])])];
    const matchedFiles = [...new Set([...(prev.matchedFiles || []), ...(item.matchedFiles || [])])];
    map.set(item.id, {
      ...prev,
      ...item,
      escalated: Boolean(prev.escalated || item.escalated),
      missedExternalMerge: Boolean(prev.missedExternalMerge || item.missedExternalMerge),
      action: prev.escalated || item.escalated ? "escalate" : item.action,
      matchedFiles,
      reasons,
    });
  }
  return [...map.values()].sort((a, b) => a.id.localeCompare(b.id));
}

function mergeWatermarks(currentWms, incomingWms) {
  const keys = new Set([
    ...Object.keys(isPlainObject(currentWms) ? currentWms : {}),
    ...Object.keys(isPlainObject(incomingWms) ? incomingWms : {}),
  ]);
  const merged = {};

  for (const key of [...keys].sort()) {
    const curr = isPlainObject(currentWms?.[key]) ? currentWms[key] : null;
    const next = isPlainObject(incomingWms?.[key]) ? incomingWms[key] : null;
    if (!curr) {
      merged[key] = toJsonSafe(next);
      continue;
    }
    if (!next) {
      merged[key] = toJsonSafe(curr);
      continue;
    }

    const knownMergeShas = [
      ...new Set([
        ...(Array.isArray(curr.knownMergeShas) ? curr.knownMergeShas : []),
        ...(Array.isArray(next.knownMergeShas) ? next.knownMergeShas : []),
      ]),
    ].slice(-MAX_KNOWN_SHAS);

    const currChecked = Number.isSafeInteger(curr.lastCheckedAt) ? curr.lastCheckedAt : -1;
    const nextChecked = Number.isSafeInteger(next.lastCheckedAt) ? next.lastCheckedAt : -1;

    // Merge the last confirmed position independently from the latest failure.
    const chosen = nextChecked > currChecked || (nextChecked === currChecked && !next.degraded)
      ? next : curr;
    const lastErrorAt = Math.max(
      curr.degraded && Number.isSafeInteger(curr.lastErrorAt) ? curr.lastErrorAt : -1,
      next.degraded && Number.isSafeInteger(next.lastErrorAt) ? next.lastErrorAt : -1
    );
    const degraded = lastErrorAt >= 0 && lastErrorAt >= Math.max(currChecked, nextChecked);

    merged[key] = toJsonSafe({
      lastSeenMergeSha: chosen.lastSeenMergeSha ?? null,
      lastCheckedAt: chosen.lastCheckedAt ?? null,
      lastErrorAt: degraded ? lastErrorAt : null,
      degraded,
      knownMergeShas,
    });
  }

  return merged;
}

function buildDeterministicProposals(openObligations) {
  const sorted = [...openObligations].sort((a, b) => a.id.localeCompare(b.id));
  return sorted.map((ob) => {
    const hash = sha256(ob.id).slice(0, 16);
    const proposalId = `prop-drift-${hash}`;
    const orderId = `ord-drift-${hash}`;
    const nodeId = `impact-${ob.downstreamStation}`;
    const shortSha = typeof ob.mergeSha === "string" ? ob.mergeSha.slice(0, 12) : "unknown";

    const core = {
      proposalId,
      obligationId: ob.id,
      policyId: ob.policyId,
      product: ob.product,
      upstreamArea: ob.upstreamArea,
      upstreamStation: ob.upstreamStation,
      downstreamArea: ob.downstreamArea,
      downstreamStation: ob.downstreamStation,
      upstreamRef: {
        forge: ob.forge ?? null,
        repo: ob.repo ?? null,
        base: ob.base ?? null,
        number: ob.number ?? null,
        mergeSha: ob.mergeSha ?? null,
      },
      missedExternalMerge: Boolean(ob.missedExternalMerge),
      escalated: Boolean(ob.escalated),
      severity: ob.severity ?? "required",
      matchedFileCount: Array.isArray(ob.matchedFiles) ? ob.matchedFiles.length : 0,
      reasons: Array.isArray(ob.reasons) ? [...ob.reasons] : [],
      requiresHumanConsent: true,
      autoApproved: false,
      suggestedOrder: {
        id: orderId,
        nodes: [
          {
            id: nodeId,
            station: ob.downstreamStation,
            source: `direct:${orderId}:${nodeId}`,
            after: [],
            brief: `Assess ${ob.product} ${ob.upstreamArea} to ${ob.downstreamArea} impact for ${shortSha}`,
          },
        ],
      },
    };

    return {
      ...core,
      digest: sha256(canonicalJson(core)),
    };
  });
}

function evaluateCleanupItems(product, cleanup) {
  if (!Array.isArray(cleanup) || cleanup.length === 0) return [];
  if (typeof product?.evaluateCleanup !== "function") {
    return cleanup.map((item) => ({
      stationId: item?.station?.stationId ?? "unknown",
      action: "refuse",
      canDeleteTree: false,
      canReleaseSlot: false,
      allowForcedCleanup: false,
      preserve: { branch: true, board: true, tree: true, slot: true },
      reasons: ["cleanup-evaluator-unavailable"],
    }));
  }
  return cleanup.map((item) => {
    const decision = product.evaluateCleanup(item);
    return {
      stationId: item?.station?.stationId ?? "unknown",
      action: decision.action,
      canDeleteTree: Boolean(decision.canDeleteTree),
      canReleaseSlot: Boolean(decision.canReleaseSlot),
      allowForcedCleanup: false,
      preserve: { ...decision.preserve },
      reasons: [...(decision.reasons || [])],
    };
  });
}

function redactDegradedTargets(degradedTargets) {
  return (Array.isArray(degradedTargets) ? degradedTargets : []).map((d) => ({
    key: String(d.key ?? "unknown"),
    product: d.product ?? null,
    station: d.station ?? null,
    status: d.status ?? "degraded",
    reasons: Array.isArray(d.reasons) ? [...d.reasons] : [],
  }));
}

async function putWithCas({ pass, space, key, ts, maxRetries, buildNext }) {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    let snapshot;
    try {
      snapshot = await pass.read();
    } catch {
      return { ok: false, code: "uncertain", record: null };
    }
    const current = findRecord(snapshot, space, key);
    const version = current?.version ?? 0;
    const data = toJsonSafe(buildNext(current?.data ?? null, snapshot));
    const opHash = sha256(canonicalJson({ space, key, version, data })).slice(0, 16);
    const opId = `drift:${space}:${key}:v${version}:${opHash}`;

    let res;
    try {
      res = await pass.apply({
        type: "put",
        id: opId,
        now: ts,
        space,
        key,
        version,
        data,
      });
    } catch {
      // Lost response or storage error: do NOT claim persistence; caller may safely retry.
      return { ok: false, code: "uncertain", record: null, data };
    }

    if (res?.ok) {
      return { ok: true, code: null, record: res.value, data: res.value.data };
    }
    if (res?.code === "stale" && attempt < maxRetries) {
      continue;
    }
    return { ok: false, code: res?.code ?? "conflict", record: null, data };
  }
  return { ok: false, code: "stale", record: null, data: null };
}

/**
 * Reusable periodic drift-job runner bridging Unit A (Pass) and Unit D (product namespace).
 *
 * Signature:
 *   await runDriftJob({
 *     pass, product, targets, policies, readMergedChanges, now,
 *     jobId?, stateKey?, dispositions?, trackedMergeShas?, cleanup?, maxCasRetries?
 *   })
 *
 * Returns redacted summary and deterministic downstream proposal data ONLY (never automatic consent).
 */
export async function runDriftJob({
  pass,
  product,
  targets,
  policies,
  readMergedChanges,
  now,
  jobId = DEFAULT_JOB_ID,
  stateKey = null,
  dispositions = null,
  trackedMergeShas = null,
  cleanup = null,
  maxCasRetries = DEFAULT_MAX_CAS_RETRIES,
} = {}) {
  const ts = typeof now === "function" ? now() : now;
  const safeJobId = isSafeId(jobId) ? jobId : DEFAULT_JOB_ID;
  const key = typeof stateKey === "string" && stateKey.length > 0 ? stateKey : safeJobId;

  if (
    !pass ||
    typeof pass.read !== "function" ||
    typeof pass.apply !== "function" ||
    !product ||
    typeof product.detectDrift !== "function" ||
    typeof product.summarizeImpactObligations !== "function" ||
    !Number.isSafeInteger(ts)
  ) {
    return {
      ok: false,
      code: "invalid",
      persisted: false,
      persistedVersion: null,
      status: "degraded",
      complete: false,
      checkedAt: Number.isSafeInteger(ts) ? ts : null,
      summary: {
        allClear: false,
        openCount: 0,
        escalatedCount: 0,
        missedExternalCount: 0,
        satisfiedCount: 0,
        waivedCount: 0,
        degradedCount: 1,
        degradedSources: [{ key, product: null, station: null, status: "degraded", reasons: ["invalid-drift-job-input"] }],
        byDownstream: [],
      },
      proposals: [],
      cleanup: [],
      degradedTargets: [{ key, product: null, station: null, status: "degraded", reasons: ["invalid-drift-job-input"] }],
      requiresHumanConsent: true,
    };
  }

  // 1. Read durable baseline from Pass.
  let initialSnapshot;
  try {
    initialSnapshot = await pass.read();
  } catch {
    const degraded = [{ key, product: null, station: null, status: "degraded", reasons: ["pass-read-failed"] }];
    return {
      ok: false,
      code: "uncertain",
      persisted: false,
      persistedVersion: null,
      status: "degraded",
      complete: false,
      checkedAt: ts,
      summary: product.summarizeImpactObligations({ obligations: [], degradedTargets: degraded }),
      proposals: [],
      cleanup: evaluateCleanupItems(product, cleanup),
      degradedTargets: degraded,
      requiresHumanConsent: true,
    };
  }

  const prevRecord = findRecord(initialSnapshot, DRIFT_SPACE, key);
  const prevData = isPlainObject(prevRecord?.data) ? prevRecord.data : {};
  const extractedTracked = extractTrackedMergeShas(initialSnapshot, trackedMergeShas);
  const allDispositions = extractDispositions(initialSnapshot, dispositions);

  // 2. Run pure/injected-port drift detection via product namespace.
  const drift = await product.detectDrift({
    targets,
    policies,
    state: {
      watermarks: isPlainObject(prevData.watermarks) ? prevData.watermarks : {},
      obligations: Array.isArray(prevData.obligations) ? prevData.obligations : [],
      trackedMergeShas: resolveTrackedForTargets(extractedTracked, targets),
      dispositions: allDispositions,
    },
    readMergedChanges,
    now: ts,
  });

  // 3. Evaluate optional worktree cleanup safety (dirty-tree refusal / supervised handoff).
  const cleanupDecisions = evaluateCleanupItems(product, cleanup);
  const blockedCleanups = cleanupDecisions.filter(
    (c) => c.action === "refuse" || c.action === "supervised-cleanup"
  );

  // 4. Persist merged watermarks + obligations via Pass CAS (concurrent-safe, no data lost).
  const stateWrite = await putWithCas({
    pass,
    space: DRIFT_SPACE,
    key,
    ts,
    maxRetries: maxCasRetries,
    buildNext: (currentData) => {
      const mergedWatermarks = mergeWatermarks(currentData?.watermarks, drift.nextState?.watermarks);
      const mergedObligations = mergeObligations(currentData?.obligations, drift.nextState?.obligations);
      const prevSuccess = Number.isSafeInteger(currentData?.lastSuccessAt)
        ? currentData.lastSuccessAt
        : null;
      return {
        jobId: safeJobId,
        watermarks: mergedWatermarks,
        obligations: mergedObligations,
        lastRunAt: ts,
        lastSuccessAt: drift.complete ? ts : prevSuccess,
        status: drift.status,
        complete: Boolean(drift.complete),
      };
    },
  });

  const persistedObligations = stateWrite.data?.obligations ?? drift.obligations;
  const openObligations = persistedObligations.filter((o) => o.status === "open");
  const degradedTargets = redactDegradedTargets(drift.degradedTargets);
  const summary = product.summarizeImpactObligations({
    obligations: persistedObligations,
    degradedTargets,
  });

  // Reflect blocked dirty cleanups in allClear without mutating or releasing any slot.
  const finalSummary = {
    ...summary,
    allClear: summary.allClear && blockedCleanups.length === 0 && stateWrite.ok,
    blockedCleanupCount: blockedCleanups.length,
  };

  // 5. Best-effort CAS health record so C's briefing labels degraded/stale drift runs accurately.
  if (stateWrite.ok) {
    const healthDegraded = !drift.complete || blockedCleanups.length > 0;
    const healthStatus = !drift.complete
      ? "degraded"
      : blockedCleanups.length > 0
        ? "degraded"
        : "ok";
    await putWithCas({
      pass,
      space: HEALTH_SPACE,
      key: safeJobId,
      ts,
      maxRetries: maxCasRetries,
      buildNext: (currHealth) => {
        const prevSuccess = Number.isSafeInteger(currHealth?.lastSuccess)
          ? currHealth.lastSuccess
          : null;
        return {
          component: safeJobId,
          status: healthStatus,
          ok: !healthDegraded,
          lastAttempt: ts,
          lastSuccess: !healthDegraded ? ts : prevSuccess,
          lastError: !drift.complete
            ? `degraded_targets:${degradedTargets.length}`
            : blockedCleanups.length > 0
              ? `blocked_cleanups:${blockedCleanups.length}`
              : null,
          openObligations: openObligations.length,
          degradedCount: degradedTargets.length,
          updatedAt: ts,
        };
      },
    });
  }

  // 6. Build deterministic downstream proposal data ONLY (never automatic consent).
  const proposals = buildDeterministicProposals(openObligations);

  const effectiveStatus = !stateWrite.ok
    ? "degraded"
    : drift.status === "clean" && blockedCleanups.length > 0
      ? "escalate"
      : drift.status;

  return {
    ok: stateWrite.ok,
    code: stateWrite.code,
    persisted: stateWrite.ok,
    persistedVersion: stateWrite.record?.version ?? null,
    status: effectiveStatus,
    complete: Boolean(drift.complete && stateWrite.ok),
    checkedAt: ts,
    summary: finalSummary,
    proposals,
    cleanup: cleanupDecisions,
    degradedTargets,
    requiresHumanConsent: true,
  };
}
