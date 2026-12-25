---
name: writing-specs
description: "Use when drafting or revising a spec: a goal-and-requirements, an architecture or a module SPEC. The shared quality bar for specs, not a workflow."
when_to_use: "Load when a task drafts or revises spec files, or when another skill (importing-a-codebase, setting-up-a-project) names it."
---

<!--
SPDX-License-Identifier: Apache-2.0
Copyright 2026 JetBrains s.r.o.
Modified by Orvlet contributors, 2026: adapted from the ThinkRail writing-specs skill (JetBrains/thinkrail at
ebf5b9611c02aafb43cca936fe4e8d05d7f8997f, Apache-2.0). Tool names rewritten for Orvlet's Spec tools; wording otherwise kept. See specs/spec-graph.md and
third-party/copied-components.json.
Modified by Orvlet: changes are listed in third-party/copied-components.json.
-->
# Writing specs

The shared bar for every spec drafted in a project: **short, honest, on-rails**. Process skills name
this one at the steps that draft or revise specs; *what* to draft and *when* stays with the referencing
skill. Graph mechanics (frontmatter, link kinds, the Spec tools) are the `spec-graph` skill's ground;
this skill carries the quality bar held on top of them.

## Short

- Small enough to read in one sitting. Target signal, not completeness.
- Explain intent, not inventory: what the thing is for, what it owns, where its boundary runs. Never a
  file listing or a restatement of the code.

## Honest

- Only settled content appears. Never pad with `[TBD]` or placeholder sections: a section that has not
  been settled simply does not exist yet.
- Anything inferred rather than confirmed is marked unconfirmed, inline, where it stands.
- New and inferred specs are `status: draft` until the user has reviewed them. The flip out of `draft`
  follows the user's review, never the drafting agent's own judgment. A reviewed durable spec goes
  `active`, never `done`: it stays in force and evolves with the project.

## On-rails

- High-signal enough that a future agent or human lands on the decisions without re-deriving them.
- The spec is the *only* home for rationale: decisions, invariants, trade-offs and bug post-mortems are
  recorded here, never as code comments. A rationale paragraph found in code is content to promote into
  the owning spec, leaving at most a one-line pointer where misediting would silently break something.
- Say each thing once: link by `id` instead of restating; the dependency edges *between* sibling
  modules live in the parent's spec, not in each leaf.
- One spec per *genuine* boundary: not per directory, not per file.

## The goal doc describes the product, not a plan

`goal-and-requirements` is the living record of what the product is and why: its goal, problem,
audience, capabilities and non-goals, plus any durable principles.

- No versions, releases, phases, MVP or v1/v2 splits, or "later" lists. Sequencing is not a spec's job:
  an idea cut from scope goes back to the user to track wherever they plan work, never into the doc.
- **Capabilities** state what the product does or, for a new project, what its smallest useful first
  build will do.
- **Non-goals** hold only what is excluded by decision. Something neither listed nor excluded is open,
  not forbidden.
- It evolves with the product: a change that adds a capability or overturns a principle updates the
  goal doc in the same change.
