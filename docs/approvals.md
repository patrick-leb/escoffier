# Approve one exact proposal offline

[Handbook](../README.md) · Operator cookbook · Local preview

**This setup is optional.** Without a `verifyConsent` function, `pass_dispatch`, `pass_schedule`, `pass_settings` and `pass_recover` go ahead with a valid proposal and no separate approval prompt. Install a verifier when you want to approve each one. Neither a chat reply nor an OpenCode form proves who approved it.

This cookbook uses the shipped Ed25519 verifier. It signs **one frozen proposal for one session and one form**. It does not authorize a future proposal, a merge, a Jira claim or a Slack reply. It does not stop previously admitted work. Start with the disposable [Home sandbox](install.md), not production state.

```text
Host: pending proposal → permission if available → form open
                         ↓ export only this request
Offline signer: inspect full request → confirm → sign
                         ↓ return only the signature
Host: deposit signature → answer form → verify → consume once
```

Keep the signing device separate from OpenCode. Transfer only the public key to configure the host, one private review request to the signer, then one detached signature back. Do not send the database, keys, briefs or approval files through a model, chat service or repository.

## 1. Provision a separate signer

On a trusted offline machine, use a private, encrypted, non-synced directory outside all checkouts. Use a different key per environment. The Node standard-library example below creates a local **unencrypted** private key file; use it only on protected storage for a rehearsal. For managed keys use an approved signing service with equivalent independent review. Never run the signer in OpenCode or put the private key in an environment variable, command line or log.

Save as `provision.mjs` there and run `node provision.mjs` once in an empty directory. Existing files are not overwritten.

```js
import { generateKeyPairSync } from "node:crypto"
import { writeFileSync } from "node:fs"

const pair = generateKeyPairSync("ed25519")
const exclusive = { flag: "wx", mode: 0o600 }
writeFileSync("signer.pem", pair.privateKey.export({ type: "pkcs8", format: "pem" }), exclusive)
writeFileSync("approval.pub", pair.publicKey.export({ type: "spki", format: "pem" }), exclusive)
```

Transfer **only `approval.pub`** to an operator-managed, integrity-protected location on the host. Verify it against the signer's public key over an independent channel. Pin that key in trusted installation code, not in a project option or proposal.

## 2. Configure the host

Follow the [wrapper layout](providers.md#a-home-reader-with-no-network). Replace the wrapper's `index.js` with the following example, changing both paths to operator-controlled absolute paths. The signature inbox must already exist, be owned by the server user, have mode `0700` and be canonical (no symlink components). Keep the wrapper and public key outside writable project and agent scope.

```js
import { readFileSync } from "node:fs"
import { createEscoffierPlugin, createSignedConsentVerifier } from "opencode-escoffier/host"

const verifyConsent = createSignedConsentVerifier({
  publicKey: readFileSync("/opt/operator/approval.pub", "utf8"),
  directory: "/srv/operator/approvals"
})
export default createEscoffierPlugin({ profile: "home", verifyConsent })
```

Load the wrapper **instead of** the default plugin. To combine this with fake jobs, pass `jobs` on the same factory object. The profile must match the server and private policy. Keep all external providers disabled during rehearsal. Registering a verifier does not install `chef-de-partie` or any cook.

## 3. Open the form and extract the request

For an order, `pass_plan` returns `proposalId` and the full digest. Request `pass_dispatch` with that ID in the same Head session. For a schedule change, `pass_schedule` creates its own proposal; read its ID from the permission request or form title. Review the scope. When the host presents `escoffier_consent`, select **Allow once** only for that request. Silent auto-allow, `--auto` and saved grants do not substitute for the interactive event when this guard is available.

**Leave the form unanswered.** The form title contains the proposal ID, not the form ID. `pass_status` is not a full proposal export. The private Pass decision record holds the frozen `proposal`, `sessionID`, `digest` and, after binding, `formId` (lowercase `d`). The verifier expects `formID` (uppercase `D`). For a custom client, the corresponding native form detail fields are `id`, `sessionID` and `metadata.proposalId`.

Use this read-only **schema 1** helper in a private operator directory on the host. Save it as `export-request.mjs`. Run `node export-request.mjs "$OPENCODE_KITCHEN_HOME/escoffier/$ESCOFFIER_PROFILE/pass.sqlite" "$PROPOSAL_ID"` with the exact ID from this pending action. Never edit the ledger or export the entire snapshot.

```js
import { DatabaseSync } from "node:sqlite"
import { writeFileSync } from "node:fs"

const [file, proposalId] = process.argv.slice(2)
if (!file || !proposalId) throw new Error("Expected Pass path and proposal ID")
const db = new DatabaseSync(file, { readOnly: true })
try {
  if (db.prepare("PRAGMA user_version").get().user_version !== 1) throw new Error("Wrong schema")
  const row = db.prepare("SELECT data FROM records WHERE space='decision' AND key=?").get(proposalId)
  const d = row && JSON.parse(row.data)
  if (d?.status !== "pending" || !d.formId || !d.sessionID ||
      d.proposal?.proposalId !== proposalId || d.proposal.expiresAt <= Date.now()) {
    throw new Error("No current bound proposal; check the form and expiry")
  }
  const request = { proposal: d.proposal, proposalId, digest: d.digest,
    sessionID: d.sessionID, formID: d.formId }
  writeFileSync("request.json", JSON.stringify(request), { flag: "wx", mode: 0o600 })
} finally {
  db.close()
}
```

Use a fresh directory for each export. Move `request.json` to the offline review directory through an approved private channel. The default lifetime is **five minutes from proposal creation**, not from export. If it expires, discard the request and plan again. Never alter the timestamp.

## 4. Review and sign offline

The supported helper `consentMessage({proposal, sessionID, formID})` from `opencode-escoffier/host` returns the exact bytes to sign. For a signer with **no package dependencies**, the following equivalent Node implementation uses the v1 format and recomputes the full digest. The handbook test compares this signature with the shipped verifier. Recheck compatibility before upgrading.

Save as `approve.mjs` on the offline signer. Run `node approve.mjs` manually, not in a pipeline or unattended job. Check the printed proposal, including profile, actor, targets, complete payload, policy revision, action, expiry and both IDs. Treat all text as untrusted data. Compare the full digest with the OpenCode form and the action you independently intended. If anything is unfamiliar, cancel without signing.

```js
import { createHash, sign } from "node:crypto"
import { readFileSync, writeFileSync } from "node:fs"
import { createInterface } from "node:readline/promises"

const request = JSON.parse(readFileSync("request.json", "utf8"))
const { proposal, proposalId, sessionID, formID } = request
const canonical = v => Array.isArray(v) ? `[${v.map(canonical).join(",")}]`
  : v !== null && typeof v === "object"
    ? `{${Object.keys(v).sort().map(k => JSON.stringify(k) + ":" + canonical(v[k])).join(",")}}`
    : JSON.stringify(v)
const digest = createHash("sha256").update(canonical(proposal)).digest("hex")
if (digest !== request.digest || proposal.proposalId !== proposalId ||
    ![proposalId, sessionID, formID].every(s => typeof s === "string" && s) ||
    !Number.isSafeInteger(proposal.expiresAt) || proposal.expiresAt <= Date.now()) {
  throw new Error("Invalid or expired request")
}
console.log(JSON.stringify(request, null, 2).replace(/[^\x20-\x7e\n]/g,
  c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")))
const ui = createInterface({ input: process.stdin, output: process.stdout })
try {
  const answer = await ui.question("After independent review, enter APPROVE and the full digest: ")
  if (answer !== `APPROVE ${digest}` || proposal.expiresAt <= Date.now()) {
    throw new Error("Not approved")
  }
} finally {
  ui.close()
}
const bytes = Buffer.from(JSON.stringify(["escoffier.approve.v1", sessionID, formID, proposalId, digest]))
const signature = sign(null, bytes, readFileSync("signer.pem"))
writeFileSync(`${digest}.sig`, signature, { mode: 0o600, flag: "wx" })
```

## 5. Deposit first, then answer

1. Return only `<full-64-character-digest>.sig` to the configured inbox. Preserve the **raw 64 bytes**, not hex or Base64. Use a regular file owned by the server user, mode `0600`, not a link. Stage privately and finish the transfer before answering.
2. In the original form, explicitly approve and enter the exact first **12 hexadecimal characters** or all **64** of the digest. The short code is only for the form; never truncate the signature filename.
3. Check the tool outcome and [status](tools.md#read-status). The host verifies the signature after the form answer, checks the bound decision again and consumes it once. A successful order submission is not a completed station report.
4. Remove the one-time signature and review copy per your retention policy after confirming settlement. The verifier reads the file; it does not delete it. Keep the key isolated. Never reuse evidence across sessions, forms or profiles.

`trusted_consent_unavailable` means the call was aborted or the installed verifier was unavailable. Removing the verifier does not block dispatch; it removes the approval step. `unverified_consent_provenance` means attestation failed: check the pinned key, ownership, directory, file mode, raw length and binding. A signature deposited after rejection cannot rescue that decision. On ambiguous outcomes, inspect state before retrying. If you cannot keep signing independent, do not treat these approvals as proof.
