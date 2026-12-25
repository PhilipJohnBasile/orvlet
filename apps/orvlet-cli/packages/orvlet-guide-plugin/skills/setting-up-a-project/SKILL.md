---
name: setting-up-a-project
description: "Use when asked to set up, onboard, initialize or spec a project that has no spec graph. Not for ordinary work in an already-specced project."
when_to_use: "Load when the user asks to create specs for a project, or to onboard an existing codebase into the spec graph."
---

<!--
SPDX-License-Identifier: Apache-2.0
Copyright 2026 JetBrains s.r.o.
Modified by Orvlet contributors, 2026: adapted from the ThinkRail setting-up-a-project skill (JetBrains/thinkrail at
ebf5b9611c02aafb43cca936fe4e8d05d7f8997f, Apache-2.0). Routing rewritten for Orvlet: empty projects load the starting-a-new-project interview, and the spec tools are SpecGrep and SpecValidate. See specs/spec-graph.md and
third-party/copied-components.json.
Modified by Orvlet: changes are listed in third-party/copied-components.json.
-->
# Setting up a project: dispatcher

The single entry point for turning a project into a spec graph. Work out which situation you are in,
then follow the matching steps; do not improvise the flow yourself.

## 1. Detect

Look at the workspace and use `SpecGrep` and `SpecValidate`:

- Is there already a spec graph (a `goal-and-requirements.md`, any `SPEC.md`, or files with `id` and
  `type` frontmatter)? Markdown files under `specs/` without frontmatter are implicit nodes and do not
  count as a graph for a project that has none of its own.
- Is there real source code, or is the repo empty or near-empty (a README or scaffolding only)?

## 2. Route

| Situation | Follow |
|---|---|
| **Already has specs** | Do not redo it. Briefly offer to review or extend the graph (fill obvious gaps: a missing architecture spec, un-specced modules). Declined: stop. Accepted: extend it on your own judgment, holding the `writing-specs` bar. |
| **No specs, empty or near-empty repo** | Call `Skill` with `skill: "orvlet-guide:starting-a-new-project"` and follow it. It owns the infer-then-confirm `AskUserQuestion` rounds and incremental `goal-and-requirements.md` draft saves. Do not substitute a generic questionnaire or wait until the interview ends to write the file. If the skill is unavailable, report that limitation rather than claiming this workflow ran. |
| **No specs, real source code** | The `importing-a-codebase` skill: analyze the code and agent files and draft the first spec graph, asking only for intent the code cannot reveal. Read and follow its steps. |

## Handoff

End by naming which of the three situations applied and where the user should review the drafts: new
spec files appear in the Review pane (Changes) and are not committed until the user approves.
