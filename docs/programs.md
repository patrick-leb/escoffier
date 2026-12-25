# Multi-Stage Programs (`pass_program`)

[Handbook](../README.md) · Version 0.4.0

Multi-stage programs coordinate long-running, cross-stage or cross-repository workflows—such as brownfield migrations or multi-repo epics—through a declarative state machine in Pass (`space: "program"`).

## Conversational drafting with Head Chef

You do not need to author program JSON by hand. Describe the goal, target repositories, and checkpoints to Head Chef in plain language—for example:

> Start a brownfield migration program for `harbor-lights` and pause for my business decisions before decomposing the work.

Head Chef inspects available templates with `pass_program(action: "blueprints")`, drafts a plan with `pass_program(action: "plan")`, summarizes the stages and target stations for you, and launches it with `pass_program(action: "start")`.

## Built-in blueprints

`pass_program` ships two built-in blueprints:

### `brownfield-migration`

A 6-stage playbook for migrating an existing codebase safely:

1. **`census`** (`order`, `direct`) — Inventories codebase modules, entrypoints, dependencies, and runtime boundaries.
2. **`domain-analysis`** (`order`, `direct`) — Maps domain boundaries, data ownership, and legacy coupling points.
3. **`coverage-verify`** (`order`, `direct`) — Assesses existing test coverage and identifies critical behavioral invariants.
4. **`business-decisions`** (`human_gate`) — Reads `.escoffier/programs/<programId>/business-decisions.json` and pauses for batched operator decisions.
5. **`decompose`** (`order`, `direct`) — Decomposes migration work into bounded fanout items at `.escoffier/programs/<programId>/execute-fanout.json`.
6. **`execute`** (`fanout`, `direct`) — Reads `.escoffier/programs/<programId>/execute-fanout.json` and dispatches the DAG of implementation nodes (or pairs with `github-backlog` / `backlog_handoff` for scheduled execution).

### `multi-repo-epic`

A 4-stage playbook for coordinating work across multiple registered stations:

1. **`design`** (`order`, `direct`) — Drafts the cross-repo interface contract and decomposes tasks into `.escoffier/programs/<programId>/fanout.json`.
2. **`decisions`** (`human_gate`) — Reads `.escoffier/programs/<programId>/decisions.json` and pauses for operator decisions.
3. **`implement`** (`fanout`, `direct`) — Dispatches the coordinated multi-station DAG from `.escoffier/programs/<programId>/fanout.json`.
4. **`handoff`** (`backlog_handoff`) — Records completion and hands off follow-up tracking to the target stations.

Custom `stages` arrays support up to 16 stages of kind `order`, `fanout`, `human_gate`, or `backlog_handoff` (with optional `pauseAfter: true` on `order` and `fanout` stages). `build` and `admin` source modes and `backlog_handoff` stages require the `home` profile.

## Stage manifests and security boundaries

`fanout` and `human_gate` stages read JSON manifests (such as `manifest.json` / `execute-fanout.json` and `decisions-needed.json` / `decisions.json`) from inside the stage station's repository root:

- **Path confinement:** Manifest paths must be relative to `stationRoot`. Absolute paths, `..` traversal, null bytes, and symlinks resolving outside `stationRoot` are rejected fail-closed.
- **Size and count bounds:** Manifests are capped at 512 KiB (`MAX_MANIFEST_BYTES`). A `fanout` manifest accepts 1–32 items (`MAX_FANOUT_ITEMS`) forming an acyclic DAG across registered stations. A `human_gate` manifest accepts up to 25 decisions (`MAX_GATE_DECISIONS`).
- **Order IDs:** Each `order` and `fanout` stage submits a deterministic Pass order `prg-<programId>-<stageId>`.

## Batched human gates and knowledge locks

When a `human_gate` stage (or a `pauseAfter` gate) is reached:

1. **Escalation:** `advancePrograms` reads the stage's decisions manifest and creates one `human_decision` record per item in Pass (`space: "decision"`, keyed `prg:<programId>:<stageId>:<decisionId>`), setting the program status to `waiting_human`.
2. **Answering:** Head Chef reads pending decisions via [`pass_status`](tools.md#read-status) and resolves each one using [`pass_recover`](tools.md#cancel-or-retry-a-stuck-node) with `action: "answer"`, `decisionId`, and `answer`.
3. **Knowledge lock:** Once every decision in the gate is consumed with a non-null answer, `advancePrograms` writes each decision into Pass (`space: "knowledge"`, `topic: "program-decision"`) with `userDecision: true` via [`pass_knowledge`](tools.md#report-to-the-station-or-head). Entries marked `userDecision: true` are locked against automatic compaction overwrites before the program advances to the next stage.
