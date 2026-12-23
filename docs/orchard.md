# Orchard: two upstream teams, one Website

[Handbook](../README.md) · Offline product walkthrough · No credentials or network

Imagine a release that changes a response field in **Core** and the public wording in **Market**. **Website** needs the new field and the approved wording. Now imagine someone merges Core while the kitchen is offline. The team has two different questions:

| Question | Decision |
|---|---|
| What can start in the order we approved? | **Routing** connects only requested areas. Core and Market can start independently. Website waits for both when all three are requested. |
| What might have fallen behind since then? | **Impact detection** checks merged changes against path rules. It can flag Website even if nobody requested Website work. A flag is a review obligation, not an assignment. |

Orchard is fictional. Everything below runs against the local product module with simulated GitLab evidence. No watcher, ticket mutation, merge, approval or persistent record is created.

## Plan the release

Run each example from the repository root with a [supported Node version](../README.md#runtime-decision). These are internal module APIs, not supported package subpath exports.

```sh
node --input-type=module <<'JS'
import { route } from "./src/product/index.js"
const product = "Orchard"
const catalog = [
  { product, area: "Core", station: "core", requires: [] },
  { product, area: "Market", station: "market", requires: [] },
  { product, area: "Website", station: "web", requires: ["Core", "Market"] }
]
const registeredStations = ["core", "market", "web"]
for (const areas of [["Website", "Core", "Market"], ["Website"]]) {
  const plan = route({ product, areas, registeredStations }, catalog)
  if (plan.reason) throw new Error(plan.reason)
  console.log("Requested:", areas.join(", "))
  for (const id of plan.stations) {
    const after = plan.edges.filter(([, to]) => to === id).map(([from]) => from)
    console.log(id, "waits for:", after.join(", ") || "nothing in this order")
  }
}
JS
```

Expected output:

```text
Requested: Website, Core, Market
core waits for: nothing in this order
market waits for: nothing in this order
web waits for: core, market
Requested: Website
web waits for: nothing in this order
```

`stations` is a valid processing order, **not** a command to serialize the teams. Each `[before, after]` pair in `edges` represents an actual dependency. If each node ID matches its station, the Website node in [The Pass](offline.md#lab-1-release-two-branches-of-an-order) would have `after: ["core","market"]`. Otherwise translate station IDs to node IDs first.

The Website-only result is not evidence that the upstream changes shipped. Confirm compatibility or propose a larger order. The optional `registeredStations` array or set lets `route` reject a requested destination not in that registry. Always supply a trusted registry outside this lab. Missing areas, ambiguous ownership or cycles return empty lists and a `reason`; do not dispatch an empty plan.

## Find the missed merge

The previous check missed Core MR 42. Market has no new changes. We'll run the same poll twice and then audit Core's merge separately. The timestamps and repeated hexadecimal characters below are invented test evidence.

```sh
node --input-type=module <<'JS'
import { auditExternalMerge, detectDrift, inspect, validateImpactPolicies } from "./src/product/index.js"

const product = "Orchard"
const targets = ["Core", "Market"].map(area => ({
  product, area, station: area.toLowerCase(), forge: "gitlab",
  repo: `example/${area.toLowerCase()}`, base: "main"
}))
const rules = targets.map(({ area, station }) => ({
  id: `${station}-web`, product, upstreamArea: area, upstreamStation: station,
  downstreamArea: "Website", downstreamStation: "web",
  matchPaths: area === "Core" ? ["api/**"] : ["public/**"],
  ignorePaths: ["**/*.test.*"], severity: "required", requireHumanWaiver: true
}))
const checked = validateImpactPolicies(rules)
if (!checked.ok) throw new Error(checked.reasons.join(", "))
const head = "a".repeat(40), mergeSha = "b".repeat(40)
const change = {
  source: "mr", number: 42, head, mergeSha, files: ["api/cart.json"],
  mergedAt: 1000, complete: true
}
async function readMergedChanges({ forge, repo, base, station }, previous) {
  return {
    forge, repo, base, headSha: station === "core" ? mergeSha : "c".repeat(40),
    watermarkAncestry: previous ? "same" : "none", complete: true,
    changes: station === "core" ? [change] : []
  }
}
let state = {}
for (const now of [2000, 3000]) {
  const result = await detectDrift({ targets, policies: checked.policies, state, readMergedChanges, now })
  console.log(result.status, "new misses:", result.missedExternalMerges.length,
    "still open:", result.summary.openCount)
  state = { ...state, ...result.nextState }
}
console.log("Follow up:", state.obligations[0]?.id ?? "none")

const expected = { forge: "gitlab", repo: "example/core", number: 42, base: "main", head }
const observed = await inspect(expected, async () => ({
  forge: "gitlab", repo: "example/core", number: 42, base: "main", head,
  state: "merged", mergeSha, files: change.files, ci: "passed", approvals: 1,
  unresolved: 0, mergeable: false, complete: true
}))
const station = { profile: "work", forge: { type: "gitlab" } }
const review = { head, boardEntry: { headSha: head, internalReviewVerdict: "PASS" } }
const audit = auditExternalMerge({ station, expected, observed, review })
console.log(audit.action, "merge again:", audit.shouldMerge)
console.log("Outstanding:", audit.pendingSteps.join(", "))
const partial = auditExternalMerge({ station, expected, observed: { ...observed, complete: false }, review })
console.log("Partial evidence:", partial.action, partial.reasons[0])
JS
```

Expected output:

```text
drift-detected new misses: 1 still open: 1
drift-detected new misses: 0 still open: 1
Follow up: impact:core-web:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
external-merge merge again: false
Outstanding: board-reconcile, ticket-done
Partial evidence: ask incomplete-merged-evidence
```

The second poll did not forget Website. `missedExternalMerges` lists newly noticed receipts, while `openObligations` includes unresolved work from earlier polls. The stable ID combines the rule ID and upstream merge SHA. `nextState` contains watermarks and obligations; the example keeps them only in memory. A caller must also retain trusted `trackedMergeShas` and `dispositions` when present. Without tracked receipts, even a kitchen merge can appear external.

**Try it:** Change `api/cart.json` to `api/cart.test.js`. The ignore rule removes the only match. Expect one missed merge but no obligation. To test Market instead, change both `station === "core"` comparisons to `station === "market"`, use `public/cart.json` and replace both `example/core` references with `example/market`.

## Customize the rules

These inputs configure the **module**, not OpenCode project options. Keep the [routing catalog](recipes.md#split-a-feature-across-stations) and impact policies separate. Use `validateImpactPolicies(rules, catalog)` to cross-check both area-to-station mappings before use.

| Policy input | Practical choice |
|---|---|
| `id`, `product` | Give every rule a unique safe ID. Keep it stable across polls. Match the product name exactly. |
| `upstreamArea`, `upstreamStation` | The change producer, such as `Market` and `market`. |
| `downstreamArea`, `downstreamStation` | The consumer, here `Website` and `web`. Self-links and cycles are invalid. |
| `matchPaths`, `ignorePaths` | Nonempty list of upstream repo-relative glob patterns; ignore list defaults to `[]` and removes matches. Prefer public contract paths over `**`. |
| `severity` | `required` by default or `advisory`. Both can produce open obligations; severity is not dispatch or merge permission. |
| `requireHumanWaiver` | Defaults to `true`. Keep it on. A model recommendation is not verified human approval. |

Use `evaluateImpact({change,policies,existingObligations,dispositions})` for one known change. Use `detectDrift` for a set of registered upstream targets and an injected read-only history reader. Use `summarizeImpactObligations({obligations,degradedTargets})` for counts by consumer without copying file lists into a briefing. `allClear` covers only the supplied evidence. Verify that all intended targets were actually checked.

## Close the right work

1. **Verify upstream delivery.** `inspect(ref, read)` validates normalized evidence, not the trustworthiness of the reader. `reconcile` compares forge, repo, number, base and head against the expected change. Require the real station manifest, a merge receipt and historical [review gates](safety.md#before-a-merge). A closed, unmerged request is not delivery.
2. **Compare receipts.** `auditExternalMerge` never orders a merge. Supply `ownReceipt` if available: a matching `mergeSha` attributes the merge to Escoffier; conflicting evidence needs review. A SHA different from the reviewed head can indicate a merge commit or squash, not proof of who merged.
3. **Record only confirmed effects.** A matching `priorClosure` with `forge`, `repo`, `number`, `head`, `mergeSha` and `effects` avoids a second closure record. Mark `boardReconciled`, `ticketDone`, `worktreeRemoved` and `slotReleased` separately only after verifying each effect. The example provides no cleanup evidence; the missing cleanup step is **not** permission to release a slot. `evaluateCleanup` never permits forced removal. [Preserve uncertain trees](recovery.md#merge-confirmed-but-worktree-remains).
4. **Resolve Website separately.** Review the matched files with the Website owner. For actual delivery, supply a verified disposition tied to `obligationId` and the exact upstream `mergeSha`, with `status: "delivered"` and the verified Website `downstreamRef.mergeSha`. A documented waiver uses `status: "waived"` with verified human approval. The module consumes trusted evidence; it does not authenticate an approver. A different upstream SHA needs a new decision.

## When evidence is incomplete

| Signal | What to do |
|---|---|
| `wait` or `inspect` returns `null` | Restore the read-only source and collect all pages. Do not interpret missing evidence as “not merged.” |
| `ask`, stale review, identity mismatch or bypassed gates | Hold closure. Compare receipts and the exact revision with the operator. Never invent a missing review or rerun the merge. |
| `degraded` or incomplete poll | Inspect `degradedTargets` and per-target reasons. Keep the last verified position, preserve open items and repeat a complete read. A missing upstream cannot justify an all-clear briefing. |
| `escalate`, direct base commit or diverged history | Stop automatic follow-up. Verify branch identity and ancestry before agreeing on a new baseline. Do not discard unresolved obligations. |

The poll tracks a position per `station:base` and retains at most 200 known SHAs per target. Do not reuse that key across repositories. A replay outside this window may be reported again. These helpers do not guarantee full historical coverage, schedule a job, persist results or edit a tracker. A complete poll is not the same as a verified delivery audit.

**Next:** [Review safety boundaries](safety.md) · [Inspect a held station slot](recovery.md#read-a-dispatch-record)
