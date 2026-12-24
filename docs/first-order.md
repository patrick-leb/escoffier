# Your first order

[Handbook](../README.md) · Offline tutorial · About five minutes

Start with a small request: **“Investigate the empty cart in the demo app. Report only.”** You want a finding, not a patch, a branch or a change to a ticket.

## 1. Inspect the example

From the repository root, run this read-only exercise with a [supported Node.js version](../README.md#runtime-decision):

```sh
node --input-type=module <<'JS'
import { readFileSync } from "node:fs"
const load = name => JSON.parse(readFileSync(`examples/${name}.json`, "utf8"))
const policy = load("home.policy")
const order = load("order")
for (const node of order.nodes) {
  const location = policy.locations.find(loc => loc.stations.some(s => s.id === node.station))
  if (!location) throw new Error(`Unregistered station: ${node.station}`)
  console.log(`${order.id}/${node.id} → ${node.station} at ${location.root}`)
  console.log(node.brief)
}
JS
```

Expected output:

```text
o1/n1 → demo at /srv/demo
Investigate the empty cart in the demo app. Report only.
```

`/srv/demo` is a fictional label in the fixture. Nothing creates or opens that directory. The exercise matches the [order](../examples/order.json) to a [Home registration](../examples/home.policy.json); it does **not** submit work.

## 2. Read it like an operator

`o1` identifies the whole order. `n1` is one piece of work, called a node. Its `after: []` means it waits on no other node. `direct:o1:n1` identifies the request independently of any scheduled poll or ticket. The station ID is `demo`, not a path supplied by the conversation.

Consider what changes if you replace `demo` with `unknown` in your own copy: the lookup must fail. A missing registration is not permission to use the current checkout.

## 3. Rehearse the handoff

The following is a rehearsal, not a transcript or slash-command syntax. For the verified load test, use [the sandbox](install.md). Real dispatch depends on an existing station agent, which the smoke test does not establish.

> **You:** Investigate the empty cart in the demo app. Report only.
>
> **Head Chef:** One investigation at `demo`. No edits or tracker changes. Ready for your review.

By default, Head Chef can dispatch this proposal without a separate approval prompt. With [independent consent](approvals.md) installed, you must also review the entire frozen request, supply the required attestation and answer the form; a chat message saying “approved” is then insufficient. After dispatch, the intended progress is:

| What you see | What it proves |
|---|---|
| Waiting | The order exists. No slot has been promised. |
| Reserved | The station owns a slot and a dispatch exists. |
| Queued | OpenCode accepted the prompt. No finding has arrived yet. |
| Done | The bound station reported a finding. The slot may still await release. |

Ask “Show `pass_status` for `o1`” rather than submitting a second order. Status shows progress and, once the station has reported, the full report. Reopening the same handoff after a reload should not create another investigation. If submission is uncertain, [inspect before retrying](recovery.md#queued-but-silent).

**Next:** [Follow the order through the brigade](flow.md) or [compare the two profiles](configuration.md#choose-a-profile).
