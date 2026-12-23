// Product impact obligations, missed external merge detection, and periodic drift detection.
// Generic policy-driven engine supporting cross-station obligations (e.g. Orchard Core/Market -> Website).
// Never auto-expands active order scope or mutates downstream stations; produces durable obligations and escalations.

import {
  isNonEmptyString,
  isPlainObject,
  isSafeId,
  isSafeSha,
  isValidBranch,
  isValidFilePath,
  isValidRepo,
  matchPaths,
  VALID_FORGES,
} from "./validation.js";

const VALID_SEVERITIES = new Set(["required", "advisory"]);
const VALID_ANCESTRIES = new Set(["ancestor", "same", "diverged", "unknown", "none"]);
const MAX_KNOWN_SHAS = 200;

function detectPolicyCycles(policies) {
  const byProduct = new Map();
  for (const p of policies) {
    if (!byProduct.has(p.product)) byProduct.set(p.product, new Map());
    const adj = byProduct.get(p.product);
    if (!adj.has(p.upstreamStation)) adj.set(p.upstreamStation, []);
    adj.get(p.upstreamStation).push(p.downstreamStation);
  }

  for (const [product, adj] of byProduct.entries()) {
    const color = new Map();
    const dfs = (node) => {
      color.set(node, 1);
      for (const next of adj.get(node) || []) {
        const c = color.get(next) || 0;
        if (c === 1) return `${product}:${node}->${next}`;
        if (c === 0) {
          const cyc = dfs(next);
          if (cyc) return cyc;
        }
      }
      color.set(node, 2);
      return null;
    };
    for (const node of adj.keys()) {
      if ((color.get(node) || 0) === 0) {
        const cyc = dfs(node);
        if (cyc) return cyc;
      }
    }
  }
  return null;
}

/**
 * Validate product impact obligation policies (and optionally cross-check against a product catalog).
 */
export function validateImpactPolicies(policies, catalog = null) {
  if (!Array.isArray(policies)) {
    return { ok: false, policies: [], reasons: ["invalid-impact-policies"] };
  }

  let catalogIndex = null;
  if (catalog !== null && catalog !== undefined) {
    if (!Array.isArray(catalog)) {
      return { ok: false, policies: [], reasons: ["invalid-catalog"] };
    }
    catalogIndex = new Map();
    for (const entry of catalog) {
      if (isPlainObject(entry) && isNonEmptyString(entry.product) && isNonEmptyString(entry.area)) {
        catalogIndex.set(`${entry.product}\0${entry.area}`, entry.station);
      }
    }
  }

  const reasons = [];
  const seenIds = new Set();
  const normalized = [];

  for (let i = 0; i < policies.length; i++) {
    const raw = policies[i];
    if (!isPlainObject(raw)) {
      reasons.push(`invalid-policy:${i}`);
      continue;
    }
    if (!isSafeId(raw.id)) {
      reasons.push(`invalid-policy-id:${i}`);
      continue;
    }
    if (seenIds.has(raw.id)) {
      reasons.push(`duplicate-policy-id:${raw.id}`);
      continue;
    }
    seenIds.add(raw.id);

    if (!isNonEmptyString(raw.product, 128)) {
      reasons.push(`invalid-policy-product:${raw.id}`);
      continue;
    }
    if (!isNonEmptyString(raw.upstreamArea, 128) || !isNonEmptyString(raw.downstreamArea, 128)) {
      reasons.push(`invalid-policy-areas:${raw.id}`);
      continue;
    }
    if (!isSafeId(raw.upstreamStation) || !isSafeId(raw.downstreamStation)) {
      reasons.push(`invalid-policy-stations:${raw.id}`);
      continue;
    }
    if (
      raw.upstreamArea === raw.downstreamArea ||
      raw.upstreamStation === raw.downstreamStation
    ) {
      reasons.push(`self-impact-policy:${raw.id}`);
      continue;
    }

    if (
      !Array.isArray(raw.matchPaths) ||
      raw.matchPaths.length === 0 ||
      raw.matchPaths.some((p) => !isNonEmptyString(p, 256))
    ) {
      reasons.push(`invalid-match-paths:${raw.id}`);
      continue;
    }

    const ignorePaths = raw.ignorePaths === undefined ? [] : raw.ignorePaths;
    if (!Array.isArray(ignorePaths) || ignorePaths.some((p) => !isNonEmptyString(p, 256))) {
      reasons.push(`invalid-ignore-paths:${raw.id}`);
      continue;
    }

    const severity = raw.severity === undefined ? "required" : raw.severity;
    if (!VALID_SEVERITIES.has(severity)) {
      reasons.push(`invalid-severity:${raw.id}`);
      continue;
    }

    const requireHumanWaiver =
      raw.requireHumanWaiver === undefined ? true : Boolean(raw.requireHumanWaiver);

    if (catalogIndex) {
      const upStation = catalogIndex.get(`${raw.product}\0${raw.upstreamArea}`);
      const downStation = catalogIndex.get(`${raw.product}\0${raw.downstreamArea}`);
      if (!upStation || upStation !== raw.upstreamStation) {
        reasons.push(`catalog-upstream-mismatch:${raw.id}`);
        continue;
      }
      if (!downStation || downStation !== raw.downstreamStation) {
        reasons.push(`catalog-downstream-mismatch:${raw.id}`);
        continue;
      }
    }

    normalized.push({
      id: raw.id,
      product: raw.product,
      upstreamArea: raw.upstreamArea,
      upstreamStation: raw.upstreamStation,
      downstreamArea: raw.downstreamArea,
      downstreamStation: raw.downstreamStation,
      matchPaths: [...raw.matchPaths],
      ignorePaths: [...ignorePaths],
      severity,
      requireHumanWaiver,
    });
  }

  if (reasons.length > 0) {
    return { ok: false, policies: [], reasons };
  }

  const cycle = detectPolicyCycles(normalized);
  if (cycle) {
    return { ok: false, policies: [], reasons: [`cyclic-impact-policy:${cycle}`] };
  }

  return { ok: true, policies: normalized, reasons: [] };
}

function indexObligations(list) {
  const map = new Map();
  if (!Array.isArray(list)) return map;
  for (const item of list) {
    if (isPlainObject(item) && typeof item.id === "string" && item.id.length > 0) {
      map.set(item.id, item);
    }
  }
  return map;
}

function findDisposition(dispositions, obligationId, policyId, mergeSha) {
  if (!Array.isArray(dispositions)) {
    return { match: null, staleFound: false };
  }
  let staleFound = false;
  let exactMatch = null;
  for (const d of dispositions) {
    if (!isPlainObject(d)) continue;
    const sameObligation = d.obligationId === obligationId;
    const samePolicy = d.policyId === policyId;
    if (!sameObligation && !samePolicy) continue;
    if (d.mergeSha === mergeSha) {
      exactMatch = d;
      break;
    }
    staleFound = true;
  }
  return { match: exactMatch, staleFound };
}

function resolveDispositionStatus(disposition, policy, mergeSha) {
  if (!isPlainObject(disposition) || disposition.mergeSha !== mergeSha) {
    return { resolved: false, status: null, action: null, reason: null };
  }
  if (disposition.verified !== true) {
    return { resolved: false, status: null, action: null, reason: "disposition-unverified" };
  }
  if (disposition.status === "delivered") {
    if (!isPlainObject(disposition.downstreamRef) || !isSafeSha(disposition.downstreamRef.mergeSha)) {
      return { resolved: false, status: null, action: null, reason: "downstream-receipt-missing" };
    }
    return {
      resolved: true,
      status: "satisfied",
      action: "satisfied",
      reason: "downstream-delivery-verified",
    };
  }
  if (disposition.status === "waived") {
    if (policy.requireHumanWaiver && disposition.humanApproved !== true) {
      return {
        resolved: false,
        status: null,
        action: null,
        reason: "waiver-missing-human-approval",
      };
    }
    return {
      resolved: true,
      status: "waived",
      action: "waived",
      reason: "human-waiver-verified",
    };
  }
  return { resolved: false, status: null, action: null, reason: "unknown-disposition-status" };
}

/**
 * Evaluate downstream product impact obligations for a single upstream merged change
 * (Escoffier-tracked merge, missed external merge, or direct commit on base branch).
 */
export function evaluateImpact({
  change,
  policies,
  existingObligations = [],
  dispositions = [],
} = {}) {
  const validated = validateImpactPolicies(policies);
  if (!validated.ok) {
    return {
      obligations: [],
      summary: { opened: 0, deduplicated: 0, escalated: 0, satisfied: 0, waived: 0, notApplicable: 0 },
      reasons: validated.reasons,
    };
  }

  if (!isPlainObject(change)) {
    return {
      obligations: [],
      summary: { opened: 0, deduplicated: 0, escalated: 0, satisfied: 0, waived: 0, notApplicable: 0 },
      reasons: ["invalid-change"],
    };
  }

  const matchingPolicies = validated.policies.filter(
    (p) =>
      p.product === change.product &&
      p.upstreamStation === change.station &&
      (change.area == null || p.upstreamArea === change.area)
  );

  const existingMap = indexObligations(existingObligations);
  const obligations = [];
  const summary = {
    opened: 0,
    deduplicated: 0,
    escalated: 0,
    satisfied: 0,
    waived: 0,
    notApplicable: 0,
  };

  const validMergeSha = isSafeSha(change.mergeSha) ? change.mergeSha : null;
  const origin = typeof change.origin === "string" ? change.origin : "unknown";
  const missedExternalMerge =
    change.tracked === false || origin === "external" || origin === "direct-commit";

  for (const policy of matchingPolicies) {
    const id = `impact:${policy.id}:${validMergeSha || "unknown"}`;
    const deduplicated = existingMap.has(id);

    const baseRecord = {
      id,
      policyId: policy.id,
      product: policy.product,
      upstreamArea: policy.upstreamArea,
      upstreamStation: policy.upstreamStation,
      downstreamArea: policy.downstreamArea,
      downstreamStation: policy.downstreamStation,
      severity: policy.severity,
      forge: change.forge || null,
      repo: change.repo || null,
      base: change.base || null,
      number: Number.isSafeInteger(change.number) ? change.number : null,
      head: isSafeSha(change.head) ? change.head : null,
      mergeSha: validMergeSha,
      mergedAt: Number.isSafeInteger(change.mergedAt) ? change.mergedAt : null,
      origin,
      missedExternalMerge,
      deduplicated,
    };

    // Fail closed when upstream evidence is incomplete or lacks a valid merge receipt.
    const filesValid =
      Array.isArray(change.files) && change.files.every((f) => isValidFilePath(f));
    if (change.complete !== true || !validMergeSha || !filesValid) {
      const reasons = [];
      if (change.complete !== true) reasons.push("incomplete-upstream-evidence");
      if (!validMergeSha) reasons.push("missing-upstream-merge-sha");
      if (!filesValid) reasons.push("invalid-upstream-files");
      if (missedExternalMerge) reasons.push("missed-external-merge");

      obligations.push({
        ...baseRecord,
        status: "open",
        action: "escalate",
        escalated: true,
        matchedFiles: [],
        reasons,
      });
      summary.escalated += 1;
      if (deduplicated) summary.deduplicated += 1;
      else summary.opened += 1;
      continue;
    }

    const matched = matchPaths(change.files, policy.matchPaths);
    const ignored = new Set(matchPaths(change.files, policy.ignorePaths).map((m) => m.file));
    const effectiveFiles = matched.filter((m) => !ignored.has(m.file)).map((m) => m.file);

    if (effectiveFiles.length === 0 && change.bypassedGates !== true) {
      obligations.push({
        ...baseRecord,
        status: "not-applicable",
        action: "none",
        escalated: false,
        deduplicated: false,
        matchedFiles: [],
        reasons: ["no-matching-impact-paths"],
      });
      summary.notApplicable += 1;
      continue;
    }

    // Check dispositions bound to the exact upstream mergeSha.
    const { match: disposition, staleFound } = findDisposition(
      dispositions,
      id,
      policy.id,
      validMergeSha
    );
    const dispCheck = resolveDispositionStatus(disposition, policy, validMergeSha);

    if (dispCheck.resolved) {
      obligations.push({
        ...baseRecord,
        status: dispCheck.status,
        action: dispCheck.action,
        escalated: false,
        matchedFiles: effectiveFiles,
        reasons: [dispCheck.reason],
      });
      if (dispCheck.status === "satisfied") summary.satisfied += 1;
      else if (dispCheck.status === "waived") summary.waived += 1;
      continue;
    }

    const reasons = [];
    if (effectiveFiles.length > 0) reasons.push("matched-impact-paths");
    if (missedExternalMerge) reasons.push("missed-external-merge");
    if (origin === "direct-commit") reasons.push("direct-base-commit");
    if (change.bypassedGates === true) reasons.push("bypassed-upstream-gates");
    if (staleFound) reasons.push("stale-disposition-sha");
    if (dispCheck.reason) reasons.push(dispCheck.reason);

    const escalated =
      change.bypassedGates === true || origin === "direct-commit" || origin === "unknown";

    obligations.push({
      ...baseRecord,
      status: "open",
      action: escalated ? "escalate" : "open-obligation",
      escalated,
      matchedFiles: effectiveFiles,
      reasons,
    });
    if (escalated) summary.escalated += 1;
    if (deduplicated) summary.deduplicated += 1;
    else summary.opened += 1;
  }

  return { obligations, summary, reasons: [] };
}

function validateDriftTarget(target) {
  if (!isPlainObject(target)) return null;
  if (!isNonEmptyString(target.product, 128)) return null;
  if (!isNonEmptyString(target.area, 128)) return null;
  if (!isSafeId(target.station)) return null;
  if (!VALID_FORGES.has(target.forge)) return null;
  if (!isValidRepo(target.repo, target.forge)) return null;
  if (!isValidBranch(target.base)) return null;
  return {
    product: target.product,
    area: target.area,
    station: target.station,
    forge: target.forge,
    repo: target.repo,
    base: target.base,
  };
}

function validateDriftBatch(batch) {
  if (!isPlainObject(batch)) return null;
  if (!VALID_FORGES.has(batch.forge)) return null;
  if (!isValidRepo(batch.repo, batch.forge)) return null;
  if (!isValidBranch(batch.base)) return null;
  if (!isSafeSha(batch.headSha)) return null;
  if (!VALID_ANCESTRIES.has(batch.watermarkAncestry)) return null;
  if (!Array.isArray(batch.changes)) return null;
  if (typeof batch.complete !== "boolean") return null;

  const changes = [];
  for (const c of batch.changes) {
    if (!isPlainObject(c)) return null;
    if (c.mergeSha !== null && !isSafeSha(c.mergeSha)) return null;
    if (c.number !== null && (!Number.isSafeInteger(c.number) || c.number <= 0)) return null;
    if (c.head !== null && c.head !== undefined && !isSafeSha(c.head)) return null;
    if (!Array.isArray(c.files) || c.files.some((f) => !isValidFilePath(f))) return null;
    if (typeof c.complete !== "boolean") return null;
    if (c.mergedAt !== null && c.mergedAt !== undefined && !Number.isSafeInteger(c.mergedAt)) {
      return null;
    }
    const source = c.source === "pr" || c.source === "mr" || c.source === "direct-commit"
      ? c.source
      : null;
    if (!source) return null;
    changes.push({
      mergeSha: c.mergeSha,
      number: c.number,
      head: c.head ?? null,
      files: [...c.files],
      complete: c.complete,
      mergedAt: c.mergedAt ?? null,
      source,
    });
  }

  return {
    forge: batch.forge,
    repo: batch.repo,
    base: batch.base,
    headSha: batch.headSha,
    watermarkAncestry: batch.watermarkAncestry,
    changes,
    complete: batch.complete,
  };
}

function getTrackedSet(trackedMergeShas, station) {
  const set = new Set();
  if (!trackedMergeShas) return set;
  if (trackedMergeShas instanceof Set) {
    for (const s of trackedMergeShas) set.add(s);
    return set;
  }
  if (Array.isArray(trackedMergeShas)) {
    for (const s of trackedMergeShas) set.add(s);
    return set;
  }
  if (isPlainObject(trackedMergeShas)) {
    const entry = trackedMergeShas[station];
    if (entry instanceof Set) {
      for (const s of entry) set.add(s);
    } else if (Array.isArray(entry)) {
      for (const s of entry) set.add(s);
    }
  }
  return set;
}

/**
 * Periodic drift detection across upstream stations using an injected read-only `readMergedChanges` port.
 * Catches missed external merges, direct pushes, history divergence, and degraded/truncated polls.
 * Never advances a target's watermark on degraded, incomplete, mismatched, or diverged evidence.
 */
export async function detectDrift({
  targets,
  policies,
  state = {},
  readMergedChanges,
  now,
} = {}) {
  const validatedPolicies = validateImpactPolicies(policies);
  const timestamp = Number.isSafeInteger(now) ? now : null;

  if (
    !validatedPolicies.ok ||
    !Array.isArray(targets) ||
    typeof readMergedChanges !== "function" ||
    timestamp === null
  ) {
    const reasons = [];
    if (!validatedPolicies.ok) reasons.push(...validatedPolicies.reasons);
    if (!Array.isArray(targets)) reasons.push("invalid-targets");
    if (typeof readMergedChanges !== "function") reasons.push("missing-drift-reader");
    if (timestamp === null) reasons.push("invalid-timestamp");
    return {
      status: "degraded",
      complete: false,
      checkedAt: timestamp,
      targets: [],
      obligations: [],
      openObligations: [],
      missedExternalMerges: [],
      escalated: [],
      degradedTargets: [{ key: "invalid", reasons }],
      nextState: isPlainObject(state) ? { ...state } : { watermarks: {}, obligations: [] },
      summary: summarizeImpactObligations({ obligations: [], degradedTargets: [{ key: "invalid", reasons }] }),
      reasons,
    };
  }

  const policyMap = new Map(validatedPolicies.policies.map((p) => [p.id, p]));
  const priorWatermarks = isPlainObject(state?.watermarks) ? state.watermarks : {};
  const priorObligations = Array.isArray(state?.obligations) ? state.obligations : [];
  const dispositions = Array.isArray(state?.dispositions) ? state.dispositions : [];

  const nextWatermarks = { ...priorWatermarks };
  const obligationMap = new Map();

  // Carry forward previously recorded obligations and re-check dispositions so newly delivered
  // or human-waived Website items resolve cleanly without losing unresolved obligations.
  for (const prev of priorObligations) {
    if (!isPlainObject(prev) || typeof prev.id !== "string") continue;
    const copy = { ...prev, reasons: Array.isArray(prev.reasons) ? [...prev.reasons] : [] };
    if (copy.status === "open") {
      const policy = policyMap.get(copy.policyId);
      if (policy && isSafeSha(copy.mergeSha)) {
        const { match } = findDisposition(dispositions, copy.id, policy.id, copy.mergeSha);
        const disp = resolveDispositionStatus(match, policy, copy.mergeSha);
        if (disp.resolved) {
          copy.status = disp.status;
          copy.action = disp.action;
          copy.escalated = false;
          copy.reasons = [disp.reason];
        }
      }
    }
    obligationMap.set(copy.id, copy);
  }

  const targetReports = [];
  const degradedTargets = [];
  const escalated = [];
  const missedExternalMerges = [];
  let allComplete = true;

  for (const rawTarget of targets) {
    const target = validateDriftTarget(rawTarget);
    if (!target) {
      allComplete = false;
      const report = {
        key: "invalid-target",
        status: "degraded",
        complete: false,
        reasons: ["invalid-drift-target"],
      };
      targetReports.push(report);
      degradedTargets.push(report);
      continue;
    }

    const key = `${target.station}:${target.base}`;
    const priorWm = isPlainObject(priorWatermarks[key]) ? priorWatermarks[key] : null;
    const knownShas = new Set(Array.isArray(priorWm?.knownMergeShas) ? priorWm.knownMergeShas : []);

    let rawBatch;
    try {
      rawBatch = await readMergedChanges(
        { ...target },
        priorWm ? { ...priorWm, knownMergeShas: [...knownShas] } : null
      );
    } catch {
      rawBatch = null;
    }

    const batch = validateDriftBatch(rawBatch);
    if (!batch) {
      allComplete = false;
      nextWatermarks[key] = {
        lastSeenMergeSha: priorWm?.lastSeenMergeSha ?? null,
        lastCheckedAt: priorWm?.lastCheckedAt ?? null,
        lastErrorAt: timestamp,
        degraded: true,
        knownMergeShas: [...knownShas].slice(-MAX_KNOWN_SHAS),
      };
      const report = {
        key,
        ...target,
        status: "degraded",
        complete: false,
        headSha: priorWm?.lastSeenMergeSha ?? null,
        changesObserved: 0,
        reasons: ["drift-source-unavailable"],
      };
      targetReports.push(report);
      degradedTargets.push(report);
      continue;
    }

    // Verify observed target identity matches expected target.
    if (
      batch.forge !== target.forge ||
      batch.repo !== target.repo ||
      batch.base !== target.base
    ) {
      allComplete = false;
      const report = {
        key,
        ...target,
        status: "escalate",
        complete: false,
        headSha: priorWm?.lastSeenMergeSha ?? null,
        changesObserved: 0,
        reasons: ["drift-target-mismatch"],
      };
      targetReports.push(report);
      degradedTargets.push(report);
      escalated.push({
        kind: "target",
        key,
        product: target.product,
        station: target.station,
        reasons: ["drift-target-mismatch"],
      });
      continue;
    }

    // Base history rewrite / divergence: never silently advance watermark.
    if (batch.watermarkAncestry === "diverged") {
      allComplete = false;
      const report = {
        key,
        ...target,
        status: "diverged",
        complete: false,
        headSha: batch.headSha,
        previousWatermark: priorWm?.lastSeenMergeSha ?? null,
        changesObserved: 0,
        reasons: ["base-history-diverged"],
      };
      targetReports.push(report);
      degradedTargets.push(report);
      escalated.push({
        kind: "target",
        key,
        product: target.product,
        station: target.station,
        previousWatermark: priorWm?.lastSeenMergeSha ?? null,
        observedHeadSha: batch.headSha,
        reasons: ["base-history-diverged"],
      });
      continue;
    }

    const trackedSet = getTrackedSet(state?.trackedMergeShas, target.station);
    let targetHasIncompleteChange = false;

    for (const change of batch.changes) {
      if (!change.complete) targetHasIncompleteChange = true;
      const isTracked = change.mergeSha !== null && trackedSet.has(change.mergeSha);
      const origin = isTracked
        ? "escoffier"
        : change.source === "direct-commit"
          ? "direct-commit"
          : "external";

      const evaluated = evaluateImpact({
        change: {
          product: target.product,
          area: target.area,
          station: target.station,
          forge: target.forge,
          repo: target.repo,
          base: target.base,
          mergeSha: change.mergeSha,
          number: change.number,
          head: change.head,
          files: change.files,
          complete: change.complete,
          mergedAt: change.mergedAt,
          origin,
          tracked: isTracked,
          bypassedGates: origin === "direct-commit",
        },
        policies: validatedPolicies.policies,
        existingObligations: [...obligationMap.values()],
        dispositions,
      });

      if (!isTracked && change.mergeSha) {
        const alreadyKnown = knownShas.has(change.mergeSha);
        if (!alreadyKnown) {
          missedExternalMerges.push({
            product: target.product,
            area: target.area,
            station: target.station,
            forge: target.forge,
            repo: target.repo,
            base: target.base,
            mergeSha: change.mergeSha,
            number: change.number,
            source: change.source,
            mergedAt: change.mergedAt,
            complete: change.complete,
          });
        }
      }

      for (const ob of evaluated.obligations) {
        if (ob.status === "not-applicable") continue;
        obligationMap.set(ob.id, ob);
      }

      if (change.mergeSha && change.complete) {
        knownShas.add(change.mergeSha);
      }
    }

    const targetComplete =
      batch.complete === true &&
      !targetHasIncompleteChange &&
      batch.watermarkAncestry !== "unknown";

    if (!targetComplete) {
      allComplete = false;
      nextWatermarks[key] = {
        lastSeenMergeSha: priorWm?.lastSeenMergeSha ?? null,
        lastCheckedAt: priorWm?.lastCheckedAt ?? null,
        lastErrorAt: timestamp,
        degraded: true,
        knownMergeShas: [...knownShas].slice(-MAX_KNOWN_SHAS),
      };
      const report = {
        key,
        ...target,
        status: "incomplete",
        complete: false,
        headSha: batch.headSha,
        changesObserved: batch.changes.length,
        reasons: ["incomplete-drift-evidence"],
      };
      targetReports.push(report);
      degradedTargets.push(report);
    } else {
      knownShas.add(batch.headSha);
      nextWatermarks[key] = {
        lastSeenMergeSha: batch.headSha,
        lastCheckedAt: timestamp,
        lastErrorAt: null,
        degraded: false,
        knownMergeShas: [...knownShas].slice(-MAX_KNOWN_SHAS),
      };
      targetReports.push({
        key,
        ...target,
        status: batch.changes.length > 0 ? "changes-observed" : "clean",
        complete: true,
        headSha: batch.headSha,
        changesObserved: batch.changes.length,
        reasons: [],
      });
    }
  }

  const obligations = [...obligationMap.values()];
  const openObligations = obligations.filter((o) => o.status === "open");
  for (const ob of openObligations) {
    if (ob.escalated) {
      escalated.push({
        kind: "obligation",
        id: ob.id,
        product: ob.product,
        upstreamStation: ob.upstreamStation,
        downstreamStation: ob.downstreamStation,
        mergeSha: ob.mergeSha,
        reasons: [...ob.reasons],
      });
    }
  }

  let status = "clean";
  if (escalated.length > 0) {
    status = "escalate";
  } else if (!allComplete) {
    status = "degraded";
  } else if (openObligations.length > 0) {
    status = "drift-detected";
  }

  const summary = summarizeImpactObligations({ obligations, degradedTargets });

  return {
    status,
    complete: allComplete,
    checkedAt: timestamp,
    targets: targetReports,
    obligations,
    openObligations,
    missedExternalMerges,
    escalated,
    degradedTargets,
    nextState: {
      watermarks: nextWatermarks,
      obligations,
    },
    summary,
  };
}

/**
 * Redacted briefing-safe summary of impact obligations and degraded drift sources.
 * Never reports `allClear: true` when any upstream source is degraded or any obligation is open.
 */
export function summarizeImpactObligations({ obligations = [], degradedTargets = [] } = {}) {
  const byDownstream = {};
  let openCount = 0;
  let escalatedCount = 0;
  let missedExternalCount = 0;
  let satisfiedCount = 0;
  let waivedCount = 0;

  for (const ob of Array.isArray(obligations) ? obligations : []) {
    if (!isPlainObject(ob)) continue;
    if (ob.status === "satisfied") {
      satisfiedCount += 1;
      continue;
    }
    if (ob.status === "waived") {
      waivedCount += 1;
      continue;
    }
    if (ob.status !== "open") continue;

    openCount += 1;
    if (ob.escalated) escalatedCount += 1;
    if (ob.missedExternalMerge) missedExternalCount += 1;

    const groupKey = `${ob.product}:${ob.downstreamStation}`;
    if (!byDownstream[groupKey]) {
      byDownstream[groupKey] = {
        product: ob.product,
        downstreamArea: ob.downstreamArea,
        downstreamStation: ob.downstreamStation,
        open: 0,
        escalated: 0,
        missedExternal: 0,
        obligationIds: [],
      };
    }
    const grp = byDownstream[groupKey];
    grp.open += 1;
    if (ob.escalated) grp.escalated += 1;
    if (ob.missedExternalMerge) grp.missedExternal += 1;
    grp.obligationIds.push(ob.id);
  }

  const degraded = Array.isArray(degradedTargets)
    ? degradedTargets.map((d) => ({
        key: d.key,
        product: d.product || null,
        station: d.station || null,
        status: d.status || "degraded",
        reasons: Array.isArray(d.reasons) ? [...d.reasons] : [],
      }))
    : [];

  return {
    allClear: openCount === 0 && escalatedCount === 0 && degraded.length === 0,
    openCount,
    escalatedCount,
    missedExternalCount,
    satisfiedCount,
    waivedCount,
    degradedCount: degraded.length,
    degradedSources: degraded,
    byDownstream: Object.values(byDownstream),
  };
}
