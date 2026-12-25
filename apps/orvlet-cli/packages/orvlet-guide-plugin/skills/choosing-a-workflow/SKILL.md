---
name: choosing-a-workflow
description: "Use before any change to what the product does — a feature, a behavior change or a bug fix — however small, and at the start of a new project in an empty folder. Not for questions, checks, explanations, or edits that change no behavior (typos, documentation, configuration, a rename)."
when_to_use: "Load first when asked to add, change or fix behavior; it loads the workflow skill to follow."
---

<!--
SPDX-License-Identifier: Apache-2.0
Copyright 2026 JetBrains s.r.o.
Modified by Orvlet contributors, 2026: adapted from the ThinkRail choosing-a-workflow skill (JetBrains/thinkrail at
ebf5b9611c02aafb43cca936fe4e8d05d7f8997f, Apache-2.0). The router was rewritten for the Orvlet skill set: only the new-project and brainstorming routes exist, the description names no ThinkRail tools, and the pull request and onboarding routes were removed. See specs/design-gate.md and
third-party/copied-components.json.
Modified by Orvlet: changes are listed in third-party/copied-components.json.
-->

# Choosing a workflow

The root router of the design-gate workflow skills. It classifies new work and loads the skill that
governs it. Work already routed resumes its active workflow instead. A routed skill's steps
live in that skill alone; read it, do not run it from memory.

## Classify

For a new piece of work, read the request and use what is already known to answer two questions:

1. **Is this the start of a new project?** An empty or effectively empty folder where the user brings a
   raw idea, with no specs yet.
2. **Does the work change what the product does?** A new feature, a change in behavior or a bug fix, however
   small and even when the request already spells out the design. A detailed request shortens the
   interview; it never skips it.

If neither applies, no workflow is needed: proceed directly without a workflow announcement. Only work
that changes no behavior belongs here: a question, explanation or check; a typo, documentation or
configuration-only edit; a mechanical refactor such as a rename.

If the route is genuinely ambiguous from the request alone, ask one short clarifying question with the
`AskUserQuestion` tool (composed per the **asking-user-questions** skill) rather than guessing.

## Route

| Classification | Route |
|---|---|
| A new project in an empty folder | Call `Skill` with `{"skill":"orvlet-guide:starting-a-new-project"}`, then follow its interview |
| A feature, behavior change or bug fix | Call `Skill` with `{"skill":"orvlet-guide:brainstorming"}`, then follow it |
| None of the above | No matching workflow; proceed directly without announcing the routing result |

One route per piece of work.

## Red flags — stop and re-route

- You started implementing a feature, behavior change or bug fix without going through **brainstorming**.
- "It's small" or "the request is already specific" — neither is a reason to skip; the workflow scales
  down, it does not switch off.
- You loaded **brainstorming** for work that changes no behavior (a rename, a typo, a question).
- You re-entered this router while continuing work already assigned to a workflow.
- You are following a routed skill's steps from memory instead of reading that skill.

## Handoff

For either workflow route, your next action is the corresponding `Skill` call above. Naming a route
in prose does not load it. Do not draft, call Write, or substitute `writing-specs` for the selected
workflow. That skill is only a quality bar used within a workflow. If the selected skill is unavailable
or loading fails, report the problem and ask how to proceed; do not improvise a complete spec.
For **no matching workflow**, proceed directly. Resume an already loaded workflow without reloading it.
