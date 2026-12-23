// Pure Product DAG routing for Unit D.
// Returns unique stations and direct [before, after] station edges only among requested areas.
// Never expands scope automatically; rejects unknown, ambiguous, unregistered, or cyclic routes.

import { isNonEmptyString, isPlainObject, isSafeId } from "./validation.js";

function fail(reason) {
  return { stations: [], edges: [], reason };
}

function detectAreaCycle(byArea) {
  // 0 = unvisited, 1 = visiting, 2 = visited
  const color = new Map();

  function dfs(area) {
    color.set(area, 1);
    const entry = byArea.get(area);
    for (const req of entry.requires) {
      const state = color.get(req) || 0;
      if (state === 1) return req;
      if (state === 0) {
        const cyc = dfs(req);
        if (cyc) return cyc;
      }
    }
    color.set(area, 2);
    return null;
  }

  for (const area of byArea.keys()) {
    if ((color.get(area) || 0) === 0) {
      const cyc = dfs(area);
      if (cyc) return cyc;
    }
  }
  return null;
}

export function route(request, catalog) {
  if (!isPlainObject(request)) {
    return fail("invalid-request");
  }
  const { product, areas, registeredStations } = request;
  if (!isNonEmptyString(product, 128)) {
    return fail("invalid-product");
  }
  if (!Array.isArray(areas) || areas.length === 0) {
    return fail("invalid-areas");
  }

  const requestedAreas = [];
  const requestedAreaSet = new Set();
  for (const area of areas) {
    if (!isNonEmptyString(area, 128)) {
      return fail("invalid-area-entry");
    }
    if (!requestedAreaSet.has(area)) {
      requestedAreaSet.add(area);
      requestedAreas.push(area);
    }
  }

  if (!Array.isArray(catalog)) {
    return fail("invalid-catalog");
  }

  let registeredSet = null;
  if (registeredStations !== undefined && registeredStations !== null) {
    if (registeredStations instanceof Set) {
      registeredSet = registeredStations;
    } else if (Array.isArray(registeredStations)) {
      registeredSet = new Set(registeredStations);
    } else {
      return fail("invalid-registered-stations");
    }
  }

  const byArea = new Map();
  for (const entry of catalog) {
    if (!isPlainObject(entry) || !isNonEmptyString(entry.product, 128)) {
      return fail("invalid-catalog-entry");
    }
    if (entry.product !== product) continue;

    if (!isNonEmptyString(entry.area, 128)) {
      return fail("invalid-catalog-area");
    }
    if (!isSafeId(entry.station)) {
      return fail(`invalid-station:${String(entry.station)}`);
    }
    if (!Array.isArray(entry.requires)) {
      return fail(`invalid-requires:${entry.area}`);
    }
    const reqs = [];
    for (const req of entry.requires) {
      if (!isNonEmptyString(req, 128)) {
        return fail(`invalid-requires-entry:${entry.area}`);
      }
      if (!reqs.includes(req)) {
        reqs.push(req);
      }
    }
    if (byArea.has(entry.area)) {
      return fail(`ambiguous-area:${entry.area}`);
    }
    byArea.set(entry.area, {
      product: entry.product,
      area: entry.area,
      station: entry.station,
      requires: reqs,
    });
  }

  if (byArea.size === 0) {
    return fail(`unknown-product:${product}`);
  }

  // Validate product catalog integrity (missing prerequisite areas & self/cyclic area edges).
  for (const entry of byArea.values()) {
    for (const req of entry.requires) {
      if (req === entry.area) {
        return fail(`cyclic-area-dependency:${entry.area}`);
      }
      if (!byArea.has(req)) {
        return fail(`unknown-requirement:${entry.area}->${req}`);
      }
    }
  }

  const areaCycle = detectAreaCycle(byArea);
  if (areaCycle) {
    return fail(`cyclic-area-dependency:${areaCycle}`);
  }

  // Validate every requested area exists and its station is registered (if registry supplied).
  const stationOrder = [];
  const stationIndex = new Map();
  for (const area of requestedAreas) {
    const entry = byArea.get(area);
    if (!entry) {
      return fail(`unknown-area:${area}`);
    }
    if (registeredSet && !registeredSet.has(entry.station)) {
      return fail(`unregistered-station:${entry.station}`);
    }
    if (!stationIndex.has(entry.station)) {
      stationIndex.set(entry.station, stationOrder.length);
      stationOrder.push(entry.station);
    }
  }

  // Build direct [before, after] station pairs ONLY among requested areas (no scope expansion).
  const edgeKeys = new Set();
  const edges = [];
  const adjacency = new Map(stationOrder.map((s) => [s, []]));
  const inDegree = new Map(stationOrder.map((s) => [s, 0]));

  for (const area of requestedAreas) {
    const afterEntry = byArea.get(area);
    const afterStation = afterEntry.station;
    for (const req of afterEntry.requires) {
      if (!requestedAreaSet.has(req)) {
        // Prerequisite area was not requested: do NOT expand scope.
        continue;
      }
      const beforeStation = byArea.get(req).station;
      if (beforeStation === afterStation) {
        return fail(`cyclic-station-dependency:${afterStation}`);
      }
      const key = `${beforeStation}\0${afterStation}`;
      if (!edgeKeys.has(key)) {
        edgeKeys.add(key);
        edges.push([beforeStation, afterStation]);
        adjacency.get(beforeStation).push(afterStation);
        inDegree.set(afterStation, (inDegree.get(afterStation) || 0) + 1);
      }
    }
  }

  // Topological sort (Kahn's algorithm) with deterministic request-order tie-breaking.
  const ready = stationOrder.filter((s) => inDegree.get(s) === 0);
  const topoStations = [];

  while (ready.length > 0) {
    ready.sort((a, b) => stationIndex.get(a) - stationIndex.get(b));
    const current = ready.shift();
    topoStations.push(current);
    for (const next of adjacency.get(current)) {
      const deg = inDegree.get(next) - 1;
      inDegree.set(next, deg);
      if (deg === 0) {
        ready.push(next);
      }
    }
  }

  if (topoStations.length !== stationOrder.length) {
    return fail("cyclic-station-dependency");
  }

  // Deterministic edge ordering by topological order of (before, after).
  const topoPos = new Map(topoStations.map((s, idx) => [s, idx]));
  edges.sort((a, b) => {
    const diff = topoPos.get(a[0]) - topoPos.get(b[0]);
    return diff !== 0 ? diff : topoPos.get(a[1]) - topoPos.get(b[1]);
  });

  return {
    stations: topoStations,
    edges,
    reason: null,
  };
}
