import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  realpathSync, rmSync, statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { route } from "../../src/product/index.js";
import { intake, validateJob } from "../../src/service/index.js";

const root = resolve(import.meta.dirname, "../..");
const read = (file) => readFileSync(file, "utf8");
const example = (name) => JSON.parse(read(join(root, "examples", `${name}.json`)));
const readme = join(root, "README.md");

function pages(directory) {
  return readdirSync(directory, { recursive: true })
    .filter((name) => name.endsWith(".md"))
    .map((name) => join(directory, name));
}

// The handbook uses inline links and ATX headings, not generated HTML anchors.
function prose(file) {
  return read(file).replace(/^```[^\n]*\n[\s\S]*?^```[ \t]*$/gm, "");
}

function anchors(file) {
  return Array.from(prose(file).matchAll(/^#{1,6} +(.+)$/gm), ([, title]) =>
    title.trim().toLowerCase().replace(/[^\p{L}\p{N}_ -]/gu, "").replaceAll(" ", "-")
  );
}

test("local links and section anchors resolve, and every handbook page is indexed", () => {
  const handbook = pages(join(root, "docs"));
  const files = [readme, ...handbook];
  const indexed = new Set();
  for (const file of files) {
    for (const [, href] of prose(file).matchAll(/\[[^\]\n]*\]\(([^)\n]+)\)/g)) {
      if (/^https?:\/\//.test(href)) continue;
      const [path, fragment] = href.split("#");
      const target = path ? resolve(dirname(file), decodeURIComponent(path)) : file;
      const message = `${file} → ${href}`;
      assert.ok(existsSync(target) && statSync(target).isFile(), message);
      if (fragment) assert.ok(anchors(target).includes(decodeURIComponent(fragment)), message);
      if (file === readme) indexed.add(target);
    }
  }
  for (const file of handbook) assert.ok(indexed.has(file), `Missing from handbook: ${file}`);
});

test("handbook JSON snippets parse and example policies grant no live integrations", () => {
  for (const file of pages(join(root, "docs"))) {
    for (const [, snippet] of read(file).matchAll(/^```json\n([\s\S]*?)^```/gm)) {
      assert.doesNotThrow(() => JSON.parse(snippet), file);
    }
  }
  for (const profile of ["home", "work"]) {
    const policy = example(`${profile}.policy`);
    assert.equal(policy.version, 1);
    assert.equal(policy.profile, profile);
    assert.equal(policy.mode, "observe");
    assert.equal(policy.memory, false);
    assert.deepEqual(policy.jobs, []);
    assert.deepEqual(policy.jiraReadTools, []);
    assert.deepEqual(policy.slack, { enabled: false, team: null, channels: [] });
    assert.equal(policy.locations.length, 1);
    assert.equal(policy.locations[0].root, policy.headRoot);
    const [station] = policy.locations[0].stations;
    assert.equal(station.manifest, `.opencode/stations/${station.id}.json`);
    assert.equal(station.jiraSite, profile === "work" ? "jira.example.invalid" : null);
  }
});

test("the report-only order resolves to one Home station", () => {
  const order = example("order");
  const policy = example("home.policy");
  assert.equal(order.nodes.length, 1);
  const [node] = order.nodes;
  assert.deepEqual(node.after, []);
  assert.equal(node.source, `direct:${order.id}:${node.id}`);
  assert.match(node.brief, /Report only\.$/);
  const matches = policy.locations.filter((loc) => loc.stations.some((s) => s.id === node.station));
  assert.equal(matches.length, 1);
});

function exercises(page, digests) {
  const text = read(join(root, "docs", page)).replaceAll("\r\n", "\n");
  const pairs = [...text.matchAll(/^```sh\nnode --input-type=module <<'JS'\n([\s\S]*?)\nJS\n```\n\nExpected output:\n\n```text\n([\s\S]*?)\n```$/gm)];
  assert.equal(pairs.length, digests.length, `Missing Node exercise or output in ${page}`);
  // Markdown is not trusted code. Review the exact JS before changing this allowlist.
  return pairs.map(([, input, expected], index) => {
    assert.equal(createHash("sha256").update(input).digest("hex"), digests[index],
      `Refusing unreviewed tutorial code in ${page}, exercise ${index + 1}`);
    return { input, expected: `${expected}\n` };
  });
}

test("the reviewed first-order Node snippet prints the documented output offline", (t) => {
  const [{ input, expected }] = exercises("first-order.md", [
    "35a4e7f43ba5a627095537bd9634bbcaa969a7c42ca19913d3252f8a022cd161",
  ]);

  const cwd = mkdtempSync(join(realpathSync(tmpdir()), "escoffier-handbook-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const fixtures = join(cwd, "examples");
  mkdirSync(fixtures, { recursive: true });
  for (const name of ["home.policy.json", "order.json"]) {
    copyFileSync(join(root, "examples", name), join(fixtures, name));
  }
  const output = execFileSync(process.execPath, [
    "--permission", `--allow-fs-read=${fixtures}`, "--input-type=module",
  ], {
    cwd, env: {}, input, encoding: "utf8", timeout: 5000, maxBuffer: 16384,
  });
  assert.equal(output, expected);
});

test("offline labs run against the real ledger and clock and leave no database", (t) => {
  const labs = exercises("offline.md", [
    "dd09ed2b6d2a4f8f88021d8c1b05df3b88b530e8ba412260c3d0090cc921d24e",
    "e0513d00ca9c2ece81232b36f62c24eea343d80ad186b1cae2048adb7c5a8566",
  ]);
  const tmp = mkdtempSync(join(realpathSync(tmpdir()), "escoffier-docs-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  for (const { input, expected } of labs) {
    const output = execFileSync(process.execPath, ["--input-type=module"], {
      cwd: root, env: { TMPDIR: tmp }, input, encoding: "utf8", timeout: 10000, maxBuffer: 16384,
    });
    assert.equal(output, expected);
  }
  assert.deepEqual(readdirSync(tmp), []);
});

test("Orchard routes both producers and audits a missed merge without live adapters", () => {
  const labs = exercises("orchard.md", [
    "f16beead642e8f0c9bb521b3ba8858ce17f9157f9b71153609ce735f00b83547",
    "5bc14edc08df3341ea2059aa4996498e6d474c2bcff82a25891e1bb6da835186",
  ]);
  const run = (input) => execFileSync(process.execPath, ["--input-type=module"], {
    cwd: root, env: {}, input, encoding: "utf8", timeout: 5000, maxBuffer: 16384,
  });
  for (const { input, expected } of labs) assert.equal(run(input), expected);
  const { input, expected } = labs[1];
  assert.match(run(input.replace("api/cart.json", "api/cart.test.js")), /Follow up: none/);
  const market = input.replaceAll('station === "core"', 'station === "market"')
    .replace("api/cart.json", "public/cart.json").replaceAll("example/core", "example/market");
  assert.equal(run(market), expected.replace("impact:core-web:", "impact:market-web:"));

  const recipe = read(join(root, "docs/recipes.md")).split("## Split a feature across stations")[1];
  const catalog = JSON.parse(recipe.match(/```json\n([\s\S]*?)\n```/)[1]);
  const plan = route({ product: "Orchard", areas: ["Website", "Core", "Market"] }, catalog);
  assert.deepEqual(plan.edges, [["core", "web"], ["market", "web"]]);
});

test("the recipe uses a valid paused clock and the documented intake decisions", () => {
  const recipes = read(join(root, "docs/recipes.md"));
  const schedule = recipes.split("## Plan a morning briefing")[1].match(/```json\n([\s\S]*?)\n```/);
  const job = JSON.parse(schedule[1]);
  assert.ok(validateJob(job));
  assert.equal(job.paused, true);
  const item = { source: "github:example/demo#42", provider: "github", revision: "v3", eligible: true };
  for (const [mode, ready, free] of [["triage", true, 1], ["auto", false, 1], ["auto", true, 0], ["auto", true, 1]]) {
    const { action, reason } = intake(item, { profile: "home", mode, ready, free });
    assert.ok(recipes.includes(`\`${action} / ${reason}\``));
  }
});
