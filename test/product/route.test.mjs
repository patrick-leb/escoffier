import test from "node:test";
import assert from "node:assert/strict";
import { route } from "../../src/product/index.js";

const ORCHARD_CATALOG = [
  { product: "Orchard", area: "Core", station: "core", requires: [] },
  { product: "Orchard", area: "Market", station: "market", requires: ["Core"] },
  { product: "Orchard", area: "Website", station: "web", requires: ["Core"] },
];

test("route: Orchard all three areas orders Core before independent Market and Website", () => {
  const res = route(
    { product: "Orchard", areas: ["Website", "Market", "Core"] },
    ORCHARD_CATALOG
  );
  assert.equal(res.reason, null);
  assert.deepEqual(res.stations, ["core", "web", "market"]);
  assert.deepEqual(res.edges, [
    ["core", "web"],
    ["core", "market"],
  ]);
});

test("route: requesting Website alone never expands scope to Core", () => {
  const res = route({ product: "Orchard", areas: ["Website"] }, ORCHARD_CATALOG);
  assert.equal(res.reason, null);
  assert.deepEqual(res.stations, ["web"]);
  assert.deepEqual(res.edges, []);
});

test("route: requesting independent areas Market and Website omits unrequested Core and has no edge", () => {
  const res = route({ product: "Orchard", areas: ["Market", "Website"] }, ORCHARD_CATALOG);
  assert.equal(res.reason, null);
  assert.deepEqual(res.stations, ["market", "web"]);
  assert.deepEqual(res.edges, []);
});

test("route: emits only direct edges among requested areas (no transitive synthesis across omitted middle)", () => {
  const chainCatalog = [
    { product: "Orchard", area: "Core", station: "core", requires: [] },
    { product: "Orchard", area: "Market", station: "market", requires: ["Core"] },
    { product: "Orchard", area: "Website", station: "web", requires: ["Market"] },
  ];
  const res = route({ product: "Orchard", areas: ["Core", "Website"] }, chainCatalog);
  assert.equal(res.reason, null);
  assert.deepEqual(res.stations, ["core", "web"]);
  assert.deepEqual(res.edges, []);

  const full = route({ product: "Orchard", areas: ["Core", "Market", "Website"] }, chainCatalog);
  assert.equal(full.reason, null);
  assert.deepEqual(full.stations, ["core", "market", "web"]);
  assert.deepEqual(full.edges, [
    ["core", "market"],
    ["market", "web"],
  ]);
});

test("route: deduplicates repeated requested areas and preserves unique stations", () => {
  const res = route(
    { product: "Orchard", areas: ["Core", "Market", "Core"] },
    ORCHARD_CATALOG
  );
  assert.equal(res.reason, null);
  assert.deepEqual(res.stations, ["core", "market"]);
  assert.deepEqual(res.edges, [["core", "market"]]);
});

test("route: rejects unknown area with empty stations/edges and no automatic scope change", () => {
  const res = route(
    { product: "Orchard", areas: ["Core", "MobileApp"] },
    ORCHARD_CATALOG
  );
  assert.deepEqual(res.stations, []);
  assert.deepEqual(res.edges, []);
  assert.match(res.reason, /unknown-area:MobileApp/);
});

test("route: rejects unknown product", () => {
  const res = route({ product: "Unknown", areas: ["Core"] }, ORCHARD_CATALOG);
  assert.deepEqual(res.stations, []);
  assert.deepEqual(res.edges, []);
  assert.match(res.reason, /unknown-product:Unknown/);
});

test("route: rejects ambiguous ownership (duplicate area in catalog)", () => {
  const ambiguous = [
    ...ORCHARD_CATALOG,
    { product: "Orchard", area: "Website", station: "web-alt", requires: [] },
  ];
  const res = route({ product: "Orchard", areas: ["Website"] }, ambiguous);
  assert.deepEqual(res.stations, []);
  assert.deepEqual(res.edges, []);
  assert.match(res.reason, /ambiguous-area:Website/);
});

test("route: rejects area cycles and self-dependencies", () => {
  const selfCycle = [
    { product: "Orchard", area: "Core", station: "core", requires: ["Core"] },
  ];
  const r1 = route({ product: "Orchard", areas: ["Core"] }, selfCycle);
  assert.deepEqual(r1.stations, []);
  assert.deepEqual(r1.edges, []);
  assert.match(r1.reason, /cyclic-area-dependency/);

  const twoCycle = [
    { product: "Orchard", area: "Core", station: "core", requires: ["Website"] },
    { product: "Orchard", area: "Website", station: "web", requires: ["Core"] },
  ];
  const r2 = route({ product: "Orchard", areas: ["Core", "Website"] }, twoCycle);
  assert.deepEqual(r2.stations, []);
  assert.deepEqual(r2.edges, []);
  assert.match(r2.reason, /cyclic-area-dependency/);
});

test("route: rejects station-level cycles even when area graph is acyclic", () => {
  const stationCycle = [
    { product: "Orchard", area: "CoreApi", station: "core", requires: [] },
    { product: "Orchard", area: "WebUi", station: "web", requires: ["CoreApi"] },
    { product: "Orchard", area: "CoreDocs", station: "core", requires: ["WebUi"] },
  ];
  const res = route(
    { product: "Orchard", areas: ["CoreApi", "WebUi", "CoreDocs"] },
    stationCycle
  );
  assert.deepEqual(res.stations, []);
  assert.deepEqual(res.edges, []);
  assert.match(res.reason, /cyclic-station-dependency/);
});

test("route: rejects missing prerequisite area in catalog and unregistered stations", () => {
  const brokenCatalog = [
    { product: "Orchard", area: "Website", station: "web", requires: ["Ghost"] },
  ];
  const r1 = route({ product: "Orchard", areas: ["Website"] }, brokenCatalog);
  assert.deepEqual(r1.stations, []);
  assert.deepEqual(r1.edges, []);
  assert.match(r1.reason, /unknown-requirement/);

  const r2 = route(
    {
      product: "Orchard",
      areas: ["Core", "Website"],
      registeredStations: ["core"],
    },
    ORCHARD_CATALOG
  );
  assert.deepEqual(r2.stations, []);
  assert.deepEqual(r2.edges, []);
  assert.match(r2.reason, /unregistered-station:web/);
});

test("route: rejects malformed requests, empty areas, and unsafe station IDs", () => {
  assert.equal(route(null, ORCHARD_CATALOG).stations.length, 0);
  assert.equal(route({ product: "Orchard", areas: [] }, ORCHARD_CATALOG).stations.length, 0);
  assert.equal(route({ product: "Orchard", areas: ["Core"] }, null).stations.length, 0);
  const badStation = [
    { product: "Orchard", area: "Core", station: "bad:station", requires: [] },
  ];
  const res = route({ product: "Orchard", areas: ["Core"] }, badStation);
  assert.deepEqual(res.stations, []);
  assert.match(res.reason, /invalid-station/);
});
