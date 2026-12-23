import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

const root = resolve(import.meta.dirname, "../..");
const docsDir = join(root, "docs");
const REPO_URL = "https://github.com/patrick-leb/escoffier";
const REPO_BLOB_PREFIX = `${REPO_URL}/blob/main/`;

const siteFiles = {
  html: join(docsDir, "index.html"),
  js: join(docsDir, "app.js"),
  css: join(docsDir, "styles.css"),
  favicon: join(docsDir, "favicon.svg"),
  nojekyll: join(docsDir, ".nojekyll"),
};

const read = (file) => readFileSync(file, "utf8");

function extractTagAttributes(tag) {
  const attrs = new Map();
  for (const [, name, value] of tag.matchAll(/([a-zA-Z0-9:-]+)="([^"]*)"/g)) {
    attrs.set(name, value);
  }
  return attrs;
}

function findTags(html, tagName) {
  return Array.from(html.matchAll(new RegExp(`<${tagName}\\b[^>]*>`, "gi")), ([tag]) => ({
    tag,
    attrs: extractTagAttributes(tag),
  }));
}

function hasClass(attrs, className) {
  return (attrs.get("class") || "").split(/\s+/).includes(className);
}

test("required GitHub Pages site assets exist and are valid static files", () => {
  for (const [label, file] of Object.entries(siteFiles)) {
    assert.ok(existsSync(file) && statSync(file).isFile(), `Missing site file (${label}): ${file}`);
  }

  const html = read(siteFiles.html);
  const css = read(siteFiles.css);
  const favicon = read(siteFiles.favicon);

  assert.match(html, /^<!DOCTYPE html>/i, "docs/index.html must start with <!DOCTYPE html>");
  assert.ok(css.trim().length > 0, "docs/styles.css must not be empty");
  assert.match(favicon, /<svg\b[^>]*\bviewBox="/, "docs/favicon.svg must be a valid SVG with viewBox");

  assert.doesNotThrow(() => {
    execFileSync(process.execPath, ["--check", siteFiles.js], {
      cwd: root,
      encoding: "utf8",
      timeout: 5000,
    });
  }, "docs/app.js must pass Node syntax check");
});

test("GitHub Pages asset paths are relative, resolve locally, and load zero third-party runtime assets", () => {
  const html = read(siteFiles.html);
  const css = read(siteFiles.css);

  const links = findTags(html, "link");
  assert.ok(
    links.some(({ attrs }) => attrs.get("rel") === "icon" && attrs.get("href") === "./favicon.svg"),
    'docs/index.html must reference ./favicon.svg with rel="icon"'
  );
  assert.ok(
    links.some(({ attrs }) => attrs.get("rel") === "stylesheet" && attrs.get("href") === "./styles.css"),
    'docs/index.html must reference ./styles.css with rel="stylesheet"'
  );
  assert.ok(
    findTags(html, "script").some(({ attrs }) => attrs.get("src") === "./app.js"),
    "docs/index.html must reference ./app.js"
  );

  // No third-party scripts or stylesheets.
  assert.ok(
    !findTags(html, "script").some(({ attrs }) => /^https?:\/\//i.test(attrs.get("src") || "")),
    "No third-party scripts allowed"
  );
  assert.ok(
    !links.some(({ attrs }) => attrs.get("rel") === "stylesheet" && /^https?:\/\//i.test(attrs.get("href") || "")),
    "No third-party stylesheets allowed"
  );
  assert.doesNotMatch(css, /url\(\s*['"]?https?:\/\//i, "No third-party CSS url() assets allowed");

  // All src= and local href= values must stay relative (not root-absolute) and resolve in docs/.
  for (const [, attr, value] of html.matchAll(/\b(href|src)="([^"]+)"/g)) {
    if (/^(?:https?:\/\/|mailto:|#)/i.test(value)) continue;
    assert.ok(!value.startsWith("/"), `Root-absolute ${attr} breaks GitHub Pages project subpaths: ${value}`);
    const [relPath] = value.split(/[?#]/);
    const target = resolve(docsDir, relPath);
    assert.ok(existsSync(target) && statSync(target).isFile(), `Missing local asset for ${attr}="${value}"`);
  }

  // Every in-page anchor link (#id) must target an existing id in docs/index.html.
  const ids = new Set(Array.from(html.matchAll(/\bid="([^"]+)"/g), ([, id]) => id));
  for (const [, targetId] of html.matchAll(/\bhref="#([^"]+)"/g)) {
    assert.ok(ids.has(targetId), `Broken in-page anchor href="#${targetId}"`);
  }
});

test("diagram and interactive controls meet accessibility requirements", () => {
  const html = read(siteFiles.html);
  const js = read(siteFiles.js);
  const css = read(siteFiles.css);

  assert.ok(
    findTags(html, "html").some(({ attrs }) => attrs.get("lang") === "en"),
    'HTML root must declare lang="en"'
  );
  assert.ok(
    findTags(html, "a").some(({ attrs }) => hasClass(attrs, "skip-link") && attrs.get("href") === "#main"),
    "Skip link to #main is required"
  );
  assert.ok(
    findTags(html, "main").some(({ attrs }) => attrs.get("id") === "main"),
    "Main landmark #main is required"
  );
  assert.match(css, /@media\s*\(\s*prefers-reduced-motion:\s*reduce\s*\)/, "CSS must honor prefers-reduced-motion");

  // Hero illustration figure + accessible SVG.
  assert.ok(
    findTags(html, "figure").some(({ attrs }) => attrs.get("aria-labelledby") === "hero-art-caption"),
    "Hero figure must reference hero-art-caption"
  );
  assert.ok(
    findTags(html, "figcaption").some(({ attrs }) => attrs.get("id") === "hero-art-caption"),
    "Hero figcaption must define id=hero-art-caption"
  );
  assert.ok(
    findTags(html, "svg").some(({ attrs }) => attrs.get("role") === "img" && (attrs.get("aria-label") || "").trim().length >= 20),
    'Hero illustration SVG must have role="img" and descriptive aria-label'
  );

  // Interactive brigade workflow diagram.
  const workflowSvg = findTags(html, "svg").find(({ attrs }) => hasClass(attrs, "workflow-svg"));
  assert.ok(workflowSvg, "Interactive workflow SVG must exist");
  assert.ok(["group", "img"].includes(workflowSvg.attrs.get("role")), "Workflow SVG must have role=group or role=img");
  assert.ok((workflowSvg.attrs.get("aria-label") || "").trim().length >= 20, "Workflow SVG must have descriptive aria-label");

  // Every interactive SVG node must be keyboard-focusable and labeled.
  const wfNodes = findTags(html, "g").filter(({ attrs }) => hasClass(attrs, "wf-node"));
  assert.ok(wfNodes.length >= 6, `Expected interactive brigade nodes, found ${wfNodes.length}`);
  const nodeRoles = new Set();
  for (const { tag, attrs } of wfNodes) {
    const role = attrs.get("data-role");
    assert.ok(role, `wf-node missing data-role: ${tag}`);
    assert.equal(attrs.get("tabindex"), "0", `wf-node ${role} must have tabindex="0"`);
    assert.equal(attrs.get("role"), "button", `wf-node ${role} must have role="button"`);
    assert.ok(["true", "false"].includes(attrs.get("aria-pressed")), `wf-node ${role} must declare aria-pressed`);
    assert.ok((attrs.get("aria-label") || "").trim().length >= 10, `wf-node ${role} must have descriptive aria-label`);
    nodeRoles.add(role);
  }

  // Role pills and app.js ROLES definitions must stay synchronized with SVG diagram nodes.
  const pillRoles = new Set(
    findTags(html, "button")
      .filter(({ attrs }) => hasClass(attrs, "role-pill"))
      .map(({ attrs }) => attrs.get("data-role"))
  );
  assert.deepEqual(pillRoles, nodeRoles, "Role toolbar pills must match workflow diagram nodes");
  for (const role of nodeRoles) {
    assert.match(js, new RegExp(`\\b${role}:\\s*\\{`), `docs/app.js ROLES must define "${role}"`);
  }

  // Live-region inspector and tablist walkthrough controls.
  assert.ok(
    findTags(html, "aside").some(
      ({ attrs }) =>
        hasClass(attrs, "inspector-card") &&
        attrs.get("aria-live") === "polite" &&
        Boolean(attrs.get("aria-labelledby"))
    ),
    "Inspector panel must be a polite live region with aria-labelledby"
  );
  assert.ok(
    findTags(html, "div").some(({ attrs }) => attrs.get("role") === "tablist" && Boolean(attrs.get("aria-label"))),
    "Order walkthrough must provide an accessible role=tablist"
  );
  assert.ok(
    findTags(html, "div").some(
      ({ attrs }) =>
        attrs.get("role") === "tabpanel" &&
        attrs.get("id") === "order-stage-panel" &&
        Boolean(attrs.get("aria-labelledby"))
    ),
    "Order walkthrough must provide an accessible role=tabpanel"
  );
});

test("repository and documentation links target patrick-leb/escoffier docs and resolve locally", () => {
  const html = read(siteFiles.html);
  const js = read(siteFiles.js);

  // Standalone repository must not reference monorepo subpackage paths.
  assert.doesNotMatch(html, /\bpackages\/escoffier\b/, "docs/index.html must not reference monorepo package paths");
  assert.doesNotMatch(js, /\bpackages\/escoffier\b/, "docs/app.js must not reference monorepo package paths");

  // Every GitHub URL across HTML and JS must point to patrick-leb/escoffier.
  const githubUrls = [
    ...Array.from(html.matchAll(/https:\/\/github\.com\/[^\s"'<>`)]+/g), ([url]) => ({ file: "docs/index.html", url })),
    ...Array.from(js.matchAll(/https:\/\/github\.com\/[^\s"'<>`)]+/g), ([url]) => ({ file: "docs/app.js", url })),
  ];
  assert.ok(githubUrls.length >= 10, `Expected repository and doc links, found ${githubUrls.length}`);

  const docsBlobPrefix = `${REPO_BLOB_PREFIX}docs/`;
  const allowedRepoPattern = /^https:\/\/github\.com\/patrick-leb\/escoffier(?:$|\.git$|\/)/;
  for (const { file, url } of githubUrls) {
    assert.match(url, allowedRepoPattern, `${file} must link only to ${REPO_URL}: found ${url}`);
    if (file === "docs/app.js" && url === docsBlobPrefix) {
      assert.ok(existsSync(docsDir) && statSync(docsDir).isDirectory(), "docs/ directory must exist for DOC_BASE");
      continue;
    }
    if (url.startsWith(REPO_BLOB_PREFIX)) {
      const relPath = decodeURIComponent(url.slice(REPO_BLOB_PREFIX.length).split("#")[0]);
      const target = join(root, relPath);
      assert.ok(existsSync(target) && statSync(target).isFile(), `${file} doc link target missing in repo: ${relPath}`);
    }
  }

  // Verify app.js DOC_BASE and every dynamic docUrl resolve to real repo docs.
  const docBaseMatch = js.match(/const DOC_BASE = "([^"]+)";/);
  assert.ok(docBaseMatch, "docs/app.js must define DOC_BASE");
  assert.equal(docBaseMatch[1], docsBlobPrefix, "docs/app.js DOC_BASE must target patrick-leb/escoffier docs/");
  const interpolatedDocs = Array.from(js.matchAll(/docUrl:\s*DOC_BASE\s*\+\s*"([^"]+)"/g), ([, docFile]) => docFile);
  assert.ok(interpolatedDocs.length > 0, "docs/app.js must define interpolated DOC_BASE docUrl entries");
  for (const docFile of interpolatedDocs) {
    const target = join(docsDir, docFile);
    assert.ok(existsSync(target) && statSync(target).isFile(), `docs/app.js docUrl missing in docs/: ${docFile}`);
  }

  // External links opening a new tab must set rel="noopener noreferrer".
  for (const [tag] of html.matchAll(/<a\b[^>]*target="_blank"[^>]*>/g)) {
    const rel = (extractTagAttributes(tag).get("rel") || "").split(/\s+/);
    assert.ok(rel.includes("noopener") && rel.includes("noreferrer"), `External link missing noopener noreferrer: ${tag}`);
  }
});

test("fresh-clone quickstart installs dependencies with npm ci --ignore-scripts before handbook tests and wires copy button", () => {
  const html = read(siteFiles.html);
  const js = read(siteFiles.js);

  const quickstartMatch = html.match(/<code\b[^>]*\bid="cmd-offline"[^>]*>([\s\S]*?)<\/code>/);
  assert.ok(quickstartMatch, "docs/index.html must include #cmd-offline quickstart block");

  const lines = quickstartMatch[1]
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const cloneIdx = lines.indexOf(`git clone ${REPO_URL}.git`);
  const cdIdx = lines.indexOf("cd escoffier");
  const installIdx = lines.indexOf("npm ci --ignore-scripts");
  const testIdx = lines.indexOf("node --test test/docs/*.test.mjs");

  assert.ok(cloneIdx >= 0, "Quickstart must clone patrick-leb/escoffier");
  assert.ok(cdIdx > cloneIdx, "Quickstart must cd into escoffier after cloning");
  assert.ok(installIdx > cdIdx, "Quickstart must run npm ci --ignore-scripts after cd escoffier");
  assert.ok(testIdx > installIdx, "Quickstart must run npm ci --ignore-scripts before node --test test/docs/*.test.mjs");

  // Copy button must target #cmd-offline and every copy button must target an existing <code> element.
  const copyButtons = findTags(html, "button").filter(({ attrs }) =>
    (attrs.get("class") || "").split(/\s+/).includes("copy-btn")
  );
  assert.ok(
    copyButtons.some(({ attrs }) => attrs.get("data-copy") === "cmd-offline"),
    "Quickstart must provide a .copy-btn wired to data-copy=\"cmd-offline\""
  );
  for (const { attrs } of copyButtons) {
    const targetId = attrs.get("data-copy");
    assert.ok(targetId, "Every .copy-btn must specify data-copy");
    assert.match(
      html,
      new RegExp(`<code\\b[^>]*\\bid="${targetId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"[^>]*>`),
      `Copy button target #${targetId} must exist as a <code> block`
    );
  }

  // Verify app.js reads data-copy and copies the target element's textContent.
  assert.match(js, /document\.querySelectorAll\("\.copy-btn"\)/);
  assert.match(js, /btn\.getAttribute\("data-copy"\)/);
  assert.match(js, /document\.getElementById\(targetId\)/);
  assert.match(js, /codeEl\.textContent/);
});
