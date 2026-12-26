import assert from "node:assert/strict";
import {
  mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { loadAndIntersectPolicy } from "../../src/host/policy.js";
import { registerTools, validateOrderAgainstPolicy } from "../../src/host/tools.js";
import { homeIssues, validateJob } from "../../src/service/index.js";

const root = resolve(import.meta.dirname, "../..");
const read = (name) => readFileSync(join(root, name), "utf8").replaceAll("\r\n", "\n");
const blocks = (text) => Array.from(text.matchAll(/^```json\n([\s\S]*?)^```/gm),
  ([, json]) => JSON.parse(json));

for (const profile of ["home", "work"]) {
  test(`${profile} sandbox files pass the host policy loader without granting provider access`, async (t) => {
    const dir = mkdtempSync(join(realpathSync(tmpdir()), "escoffier-policy-docs-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const locationDirectory = join(dir, "project");
    const kitchenHome = join(dir, "operator");
    const privateDir = join(kitchenHome, "escoffier", profile);
    mkdirSync(privateDir, { recursive: true, mode: 0o700 });

    const policy = JSON.parse(read(`examples/${profile}.policy.json`));
    const title = profile === "home" ? "Home" : "Work";
    const guide = read("docs/install.md");
    const [manifest] = blocks(guide.split(`### ${title} manifest`)[1]);
    const [config] = blocks(guide.split(`### ${title} configuration`)[1]);
    assert.equal(config.$schema, "https://opencode.ai/config.json");
    const [{ package: packagePath, options }] = config.plugins;
    assert.equal(packagePath, "/opt/escoffier");
    const [location] = policy.locations;
    const [station] = location.stations;
    assert.equal(location.root, policy.headRoot);
    assert.equal(manifest.repoRoot, location.root);
    assert.deepEqual(options.stations, [station.manifest]);

    // Substitute only the sandbox root. All option values come from the guide.
    policy.headRoot = location.root = manifest.repoRoot = locationDirectory;
    writeFileSync(join(privateDir, "policy.json"), JSON.stringify(policy), { mode: 0o600 });
    const file = join(locationDirectory, station.manifest);
    assert.equal(file, join(locationDirectory, ".opencode", "stations", `${station.id}.json`));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(manifest));

    const load = (options) => loadAndIntersectPolicy({
      options, locationDirectory, kitchenHome, installedProfile: profile,
    });
    const effective = load(options);
    assert.equal(effective.ok, true, effective.reason);
    assert.equal(effective.isHeadLocation, true);
    assert.equal(effective.dbPath, join(privateDir, "pass.sqlite"));
    assert.deepEqual([...effective.activeLocalStationIds], [station.id]);
    assert.equal(effective.manifestsById.get(station.id).maxConcurrentWorktrees, 1);
    assert.equal(effective.mode, "observe");
    assert.equal(effective.memory, false);
    assert.equal(effective.slack.enabled, false);
    assert.deepEqual(effective.jiraReadTools, []);
    assert.deepEqual(effective.jobs, []);
    assert.equal(effective.compaction, null);
    const autoMode = load({ ...options, mode: "auto" });
    assert.equal(autoMode.ok, true, autoMode.reason);
    assert.equal(autoMode.mode, "auto");
    const compacted = load({ ...options, compaction: { autoCompactTokens: 276000 } });
    assert.equal(compacted.ok, true, compacted.reason);
    assert.deepEqual(compacted.compaction, { autoCompactTokens: 276000, windowCapTokens: 324705 });
    if (profile === "home") {
      const [{ order }] = blocks(read("docs/tools.md"));
      assert.deepEqual(order, JSON.parse(read("examples/order.json")));
      assert.deepEqual(validateOrderAgainstPolicy(order, effective), { ok: true, order });

      // Only parse the example's data. Never evaluate provider code from Markdown.
      const [intake, jobs] = blocks(read("docs/providers.md"));
      assert.equal(jobs[0].root, "/srv/demo");
      jobs[0].root = locationDirectory;
      policy.jobs = jobs;
      writeFileSync(join(privateDir, "policy.json"), JSON.stringify(policy));
      writeFileSync(file, JSON.stringify({ ...manifest, intake }));
      const scoped = load({ ...options, jobs: [jobs[0].job] });
      assert.equal(scoped.ok, true, scoped.reason);
      assert.equal(scoped.localJobs[0].job.id, "issues");
      assert.equal(scoped.localJobs[0].job.paused, true);
      assert.ok(validateJob(scoped.localJobs[0].job));
      const items = await homeIssues({ profile, station: { ...station, intake } }, {
        gh(argv) {
          assert.ok(argv.includes(`q=repo:${station.forgeRepo} ${intake.query}`));
          return { incomplete_results: false, total_count: 0, items: [] };
        },
      });
      assert.deepEqual(items, []);
    }
  });
}

test("the tool reference covers the registered closed input objects", async () => {
  const tools = new Map();
  await registerTools({
    ctx: { tool: { transform: (register) => register({ add: (tool) => tools.set(tool.name, tool) }) } },
  });
  const reference = read("docs/tools.md");
  assert.equal(tools.size, 15);
  for (const [name, { input }] of tools) {
    assert.ok(reference.includes(`\`${name}\``), `Missing tool ${name}`);
    assert.equal(input.additionalProperties, false);
    for (const field of Object.keys(input.properties)) {
      assert.ok(reference.includes(field), `Missing ${name}.${field}`);
    }
  }
  const [, , , recover, report, parked, intake] = blocks(reference);
  assert.deepEqual([...tools.get("pass_recover").input.required], ["action"]);
  assert.deepEqual(Object.keys(recover).sort(), ["action", "nodeId", "orderId", "reason"]);
  assert.deepEqual(Object.keys(report).sort(), [...tools.get("pass_report").input.required].sort());
  assert.deepEqual(Object.keys(parked).sort(), [...tools.get("pass_report").input.required, "work"].sort());
  assert.equal(parked.outcome, "parked");
  assert.deepEqual(Object.keys(intake).sort(), [...tools.get("pass_intake_report").input.required].sort());
});
