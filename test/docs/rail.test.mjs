import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const readPkg = (name) => readFileSync(new URL(`../../${name}`, import.meta.url), "utf8").replaceAll("\r\n", "\n");
const jsonBlocks = (text) => Array.from(text.matchAll(/^```json\n([\s\S]*?)^```/gm), ([, json]) => JSON.parse(json));

const EXPECTED_RAIL_DEFAULTS = {
  servedRetentionHours: 24,
  autoRefreshSeconds: 10,
  showAgent: true,
  showElapsedTime: true,
  highlightApprovals: true,
};

test("Rail documentation covers exact defaults, integer bounds, and standalone plugin config", () => {
  const railDoc = readPkg("docs/rail.md");
  const blocks = jsonBlocks(railDoc);
  assert.equal(blocks.length, 1, "Expected standalone opencode.json Rail example");

  const [opencodeSnippet] = blocks;
  assert.equal(opencodeSnippet.$schema, "https://opencode.ai/config.json");
  assert.equal(opencodeSnippet.plugins.length, 1);
  assert.equal(opencodeSnippet.plugins[0].package, "/opt/escoffier");
  assert.deepEqual(opencodeSnippet.plugins[0].options.rail, EXPECTED_RAIL_DEFAULTS);

  for (const [key, value] of Object.entries(EXPECTED_RAIL_DEFAULTS)) {
    assert.ok(railDoc.includes(`\`${key}\``), `Missing Rail option ${key}`);
    if (typeof value === "number") assert.ok(Number.isInteger(value));
  }
  assert.ok(
    EXPECTED_RAIL_DEFAULTS.servedRetentionHours >= 1 && EXPECTED_RAIL_DEFAULTS.servedRetentionHours <= 8760,
  );
  assert.ok(
    EXPECTED_RAIL_DEFAULTS.autoRefreshSeconds >= 5 && EXPECTED_RAIL_DEFAULTS.autoRefreshSeconds <= 300,
  );
  assert.match(railDoc, /1\.\.8760/);
  assert.match(railDoc, /5\.\.300/);
  assert.match(railDoc, /options\.rail/);

  const configDoc = readPkg("docs/configuration.md");
  assert.match(configDoc, /`rail`/);
  assert.match(configDoc, /rail\.md#configure-the-rail/);
  assert.match(configDoc, /`compaction`/);
  assert.match(configDoc, /276000/);
});

test("Rail documentation matches committed Desktop 2.6.7 GUI, live Stations, TUI, projection, and RPC behavior", () => {
  const railDoc = readPkg("docs/rail.md");
  const checks = [
    ["Desktop 2.6.7 GUI delivery via /api/plugin/gui?id=escoffier&include=files and location", /Desktop 2\.6\.7[\s\S]*\/api\/plugin\/gui\?id=escoffier&include=files[\s\S]*location/],
    ["Do not add server plugin globally", /Do not add the whole Escoffier server plugin to global/],
    ["Trust prompt server-rpc only and Open Rail / Stations", /`server-rpc` only[\s\S]*\*\*Open Rail\*\*[\s\S]*\*\*Stations\*\*/],
    ["GUI filtered/history sidebar labels", /Escoffier Rail \(Filtered\)[\s\S]*Escoffier Rail \(History\)/],
    ["Desktop experimental GUI entrypoint and manifest", /gui-experimental[\s\S]*plugin\.toml/],
    ["No server-write capability", /never `server-write`/i],
    ["Static, native smoke vs live Desktop verification", /Static, native smoke vs live Desktop verification/],
    ["Native 2.6.7 smoke covers GUI delivery", /Verified with native OpenCode 2\.6\.7 smoke[\s\S]*\/api\/plugin\/gui\?id=escoffier&include=files/],
    ["Live Desktop app rendering not exercised", /Live OpenCode Desktop app rendering[\s\S]*not been exercised/],
    ["Live Stations section and statuses", /## Live Stations[\s\S]*`blocked`, `cooking`, `held`, `queued`, `idle`/],
    ["Escoffier: Open Stations command", /Escoffier: Open Stations/],
    ["Terminal TUI entrypoint and /rail aliases", /\.\/tui[\s\S]*\/rail[\s\S]*\/board[\s\S]*\/orders/],
    ["Terminal live sidebar independent from board", /sidebar[\s\S]*independently from the `\/rail` board/],
    ["TUI keyboard shortcuts section", /Terminal keyboard shortcuts/],
    ["TUI navigation and history keys", /Shift\+H[\s\S]*PageUp[\s\S]*PageDown/],
    ["Real columns and stages", /`awaiting-approval`, `waiting for a cook`, `queued`[\s\S]*`failed`, `uncertain`, `awaiting-approval`, `held`, `running`, `leased`, `waiting for a cook`, `waiting`/],
    ["Report excerpts are shown", /report excerpts \(up to 300 characters\)/],
    ["Node privacy contract", /\{id, station, state\}/],
    ["Omitted fields privacy contract", /no sources, no task records, no dependency links, no slot holds and no agent or session bindings/i],
    ["Only successful completions served; failures stay visible", /Only successful completions are served; failures stay visible/],
    ["Legacy updatedAt null retention", /Legacy retention \(`updatedAt: null`\)/],
    ["60-card page size and page-local approval/blocked indicators", /60 cards per page[\s\S]*page-local/],
    ["No source search", /no source search/i],
    ["Served retention only hides, no purge", /only hides[\s\S]*never purges/i],
    ["No delete/purge from pass.sqlite", /no records are deleted, purged or compacted from `pass\.sqlite`/i],
    ["Desktop and TUI STALE indicators with last success", /max\(autoRefreshSeconds \* 2, 30\)[\s\S]*`STALE` with the last successful refresh timestamp/],
    ["Zero interval not accepted", /`0` interval is not accepted/],
    ["No approvals or actions", /no approvals and no actions/i],
    ["No mobile support promised", /No mobile Rail support is promised/],
    ["Trusted server boundary", /trusted server/i],
    ["Upgrade and rollback", /## Upgrade and rollback/],
  ];
  for (const [label, pattern] of checks) {
    assert.match(railDoc, pattern, `Missing documented requirement: ${label}`);
  }
  for (const field of [
    "id", "column", "stage", "stations", "agent",
    "createdAt", "updatedAt", "needsApproval", "blocked", "nodes",
  ]) {
    assert.ok(railDoc.includes(`\`${field}\``), `Missing Rail card field ${field}`);
  }
  for (const forbidden of [/`after`/, /direct:\.\.\./, /github:\.\.\./, /jira:\.\.\./, /bootstrap\.sh/, /kitchen\.json/]) {
    assert.doesNotMatch(railDoc, forbidden, `Unexpected field or kit-only reference leaked into rail.md: ${forbidden}`);
  }
});

test("0.4.0 Rail docs are indexed and package metadata matches", () => {
  const pkgReadme = readPkg("README.md");
  assert.ok(pkgReadme.includes("0.4.0"));
  assert.ok(pkgReadme.includes("https://patrick-leb.github.io/escoffier/"));
  assert.match(pkgReadme, /\[The Rail\]\(docs\/rail\.md\)/);
  assert.match(pkgReadme, /Live OpenCode Desktop app rendering/);

  const pkg = JSON.parse(readPkg("package.json"));
  const lock = JSON.parse(readPkg("package-lock.json"));
  assert.equal(pkg.version, "0.4.0");
  assert.equal(lock.version, pkg.version);
  assert.equal(lock.packages[""].version, pkg.version);
  for (const file of ["README.md", "docs/rail.md", "docs/install.md", "docs/tools.md"]) {
    assert.ok(readPkg(file).includes(pkg.version), `Version drift in ${file}`);
  }
});
