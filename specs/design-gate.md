# Design gate (row 2047)

A request that adds or changes behavior, or fixes a bug, starts with a short interview and a written design
that the user accepts before the agent edits any source. It is on by default and can be turned off in
Settings. The skill text is adapted from JetBrains ThinkRail (Apache-2.0); the rule, the setting and the
Orvlet wiring are Orvlet's own. Everything is local: no network request, telemetry or file leaves the Mac.

## Bundled skills (`orvlet-guide` plugin)

| Skill | Role |
| --- | --- |
| `choosing-a-workflow` | Router. Feature, behavior change or bug fix goes to `brainstorming`; a new project in an empty folder goes to `starting-a-new-project` when that skill is installed (`specs/starting-a-new-project.md`); anything that changes no behavior needs no workflow. |
| `brainstorming` | The workflow: orient with the spec graph, open a temporary task design file (`SpecCreate` at `.orvlet/context/TASK-<slug>.md`), interview what the change is for (product phase) and only then the technical choices, showing each rejected alternative and why, self-review, one design review, build, then bring the durable specs in line. |
| `brainstorming/fixing-a-bug.md` | The bug branch: pin the report, reproduce when safe, locate the code and its specs, then classify the bug as **Silent** (no spec covers the behavior), **Wrong** (a spec states the buggy behavior), **Right** (the spec is right and only the code is wrong) or **Feature** (the expected behavior was never intended: it becomes a feature and continues in the product phase). |
| `asking-user-questions` | How to interview with `AskUserQuestion`: rounds that cover the open frontier (at most four questions per call), facts looked up rather than asked, options that change the outcome, confirming an inference. |

Changes against the ThinkRail text: tool names (`AskUserQuestion`, `SpecCreate`), the task file path
(`.orvlet/context`), the questions tool's limits (four questions per call, two to four options, a 12-character
header, no `recommendedReason` field), the router (only the routes Orvlet has) and the tail of the workflow
(the durable specs are updated in step 9, without a separate file). Every changed file keeps its Apache-2.0
notice and a modification notice (`third-party/copied-components.json`, `THIRD-PARTY-NOTICES.md`).

## The gate

- **Setting**: `<storage root>/design-gate.json`, `{ "version": 1, "enabled": false }` only when turned off
  (`@orvlet/shared/design-gate`). Settings → Agent behavior → General → **Design gate** reads and writes it
  through `IAgentCustomizationService.getDesignGate` and `saveDesignGate`; an unreadable file is never
  overwritten ("Fix or remove it before saving") and means the default, on. The agent reads it when a task
  starts (`loadAgentCustomization` → `designGateEnabled`), so a change applies to tasks that start afterwards.
- **System-prompt rule** (`buildDesignGateRuleSection`): when the gate is on and both official bundled skills
  (`orvlet-guide:choosing-a-workflow` and `orvlet-guide:brainstorming`) are listed, the system prompt adds
  "Design gate": before changing what the product does the agent's first action is to load the router skill and
  follow the workflow; it interviews in rounds (purpose first, then technical choices with rejected
  alternatives), writes a short design, and edits no source files until the user accepts it; a bug report is
  classified first; typo, documentation-only, configuration-only and rename requests, questions and checks
  skip the gate. Look-alike skills of a project or another plugin never trigger the rule; compact and minimal
  prompts, a turned-off skill catalog and workflow actors do not carry it.

## Limits

- The gate is instruction, like the other bundled workflow skills: the model is told not to edit source before
  acceptance; there is no runtime block on the Edit and Write tools, which still ask for approval as always.
- A model that declines to follow the skill is not stopped; the accepted design lives in the task file the
  agent writes.

## Verification

Executed: `docs/parity-workstreams/receipts/thinkrail-20261026/row2047/README.md`; the source Electron app
run in `docs/parity-workstreams/receipts/w6-20261030/2047/README.md` (rule and the five bundled skills in
the first request, the switch on by default, `design-gate.json` written on off, and a new task's request
without the rule).
Not run: a real model through the gate — question rounds, rejected alternatives, the written design note
and the four bug classifications are model behaviour and this spec's Limits above leave them unchecked at
runtime.

## New-project handoff

When the official `starting-a-new-project` skill is present, the system rule explicitly requires
loading it after the router for an empty-folder idea, then infer-confirm/correct rounds and incremental
draft saves before final review. The generic technical-design description applies to existing-product
work only. The router calls the selected skill rather than ending with its name; `writing-specs`
cannot replace a workflow. If the selected skill cannot be loaded, report the missing workflow and
ask how to proceed without silently drafting. See `specs/starting-a-new-project.md`.

The empty-folder project interview now has a narrowly scoped runtime admission path described in
`specs/starting-a-new-project.md`. Other design-gate workflows retain the advisory behavior above.
The existing offered-tool and permission checks remain authoritative; the project guard can only
restrict execution, never grant permission or change CommandInbox ordering.
