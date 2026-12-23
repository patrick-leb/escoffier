import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, verify } from "node:crypto";
import {
  copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { consentMessage, createSignedConsentVerifier } from "opencode-escoffier/host";
import { freezeProposal } from "../../src/host/consent.js";
import { openPass } from "../../src/pass/index.js";

test("reviewed offline cookbook signs one bound Pass request, not a different form", async (t) => {
  const text = readFileSync(new URL("../../docs/approvals.md", import.meta.url), "utf8").replaceAll("\r\n", "\n");
  const blocks = Array.from(text.matchAll(/^```js\n([\s\S]*?)\n```$/gm), ([, js]) => js);
  // Review all changes before pinning new digests. Never execute shell from Markdown.
  assert.deepEqual(blocks.map(js => createHash("sha256").update(js).digest("hex")), [
    "ffcc2e466e9ad8efc10b34a7e9e140b6f40cfc1bd1be6e1572b80686d938c176",
    "b69a7f80a6378a5c2dab83bdfa3184fce60b5e743f6a3db4636af42c2aad685d",
    "24a87be7817474791123466cd663041ea1f5242f218cad64c68ae31b52730f53",
    "e0192ae8dbc4b6b096debd1e31bc7823cba0485fcd2a73d9c9d861a18b0152dd",
  ]);
  const [provision, , extract, approve] = blocks;
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "escoffier-signing-test-"));
  const signer = join(dir, "signer");
  const host = join(dir, "host");
  let pass;
  t.after(async () => {
    await pass?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  for (const cwd of [signer, host]) mkdirSync(cwd, { mode: 0o700 });
  function run(cwd, js, args = [], input = "") {
    const result = spawnSync(process.execPath, [
      "--permission", `--allow-fs-read=${cwd}`, `--allow-fs-write=${cwd}`,
      "--input-type=module", "--eval", js, "example.mjs", ...args,
    ], { cwd, env: {}, input, timeout: 5000, maxBuffer: 16384 });
    return result.status;
  }
  assert.equal(run(signer, provision), 0);
  const publicKey = readFileSync(join(signer, "approval.pub"), "utf8");
  const verifier = createSignedConsentVerifier({ directory: host, publicKey });
  const file = join(host, "pass.sqlite");
  pass = await openPass({ file, profile: "home" });
  const sessionID = "session-demo", formID = "form-demo", proposalId = "prop-demo";
  const { proposal, digest, record } = await freezeProposal({
    pass, now: Date.now, proposalId, profile: "home", actor: "head-chef", sessionID,
    action: "schedule_pause", targets: ["morning"], payload: { jobId: "morning", action: "pause" },
    policyRev: "demo", summary: "Pause morning",
  });
  assert.equal(run(host, extract, [file, proposalId]), 1, "must wait for the form binding");
  const bound = await pass.apply({
    type: "put", space: "decision", key: proposalId, id: "bind", now: Date.now(),
    version: record.version, data: { ...record.data, formId: formID },
  });
  assert.ok(bound.ok);
  assert.equal(run(host, extract, [file, proposalId]), 0);
  const request = JSON.parse(readFileSync(join(host, "request.json"), "utf8"));
  assert.deepEqual(request, { proposal, digest, proposalId, sessionID, formID });
  copyFileSync(join(host, "request.json"), join(signer, "request.json"));
  assert.equal(run(signer, approve, [], "DECLINE\n"), 1);
  assert.equal(run(signer, approve, [], `APPROVE ${digest}\n`), 0);
  const name = `${digest}.sig`;
  assert.ok(verify(null, consentMessage(request), publicKey, readFileSync(join(signer, name))));
  assert.equal(await verifier(request), false);
  copyFileSync(join(signer, name), join(host, name));
  assert.equal(await verifier(request), true);
  assert.equal(await verifier({ ...request, formID: "other" }), false);
  assert.equal(await verifier({ ...request, sessionID: "other" }), false);
});
