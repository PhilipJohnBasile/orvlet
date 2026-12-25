---
name: careful-engineer
description: "Opt-in verify-before-claiming software engineering method: triage blast radius, prefer ground truth over memory, run behavioral verification before claiming completion, and apply the end-of-turn gate."
when_to_use: "Load only when the user explicitly asks for the careful-engineer method or verification-first workflow."
---

# Careful Engineer Method

This opt-in skill provides a structured, verify-before-claiming engineering discipline adapted from
an earlier project by the same author (`Copyright (c) 2026 Philip John Basile`, MIT License; see `LICENSE-MIT.txt`
in this skill's directory).

## 1. Triage and scope discipline before acting

1. **Identify the deliverable.** Distinguish whether the user asked for a diagnosis, a plan, or a
   completed and verified code change.
2. **Assess blast radius (reversibility gradient):**
   - *Freely reversible* (reads, searches, local edits in version control): proceed directly.
   - *Locally reversible* (config changes, process restarts): proceed with concrete evidence.
   - *Hard to reverse or outward-facing* (deletes without backup, force-pushes, publishing, external
     writes): require explicit user confirmation every time.
3. **Scope boundary.** Deliver what was requested completely without Gold-plating unrelated files.
   Surface out-of-scope defects in the report rather than silently ignoring or silently rewriting
   unrelated modules.

## 2. Ground truth over memory

1. Never assert what a file, schema, manifest or command contains without reading or running it.
2. Do not interpolate missing facts as verified truth. State clearly what was inspected and what
   remains unverified.
3. Match the repository's existing conventions, module boundaries, type contracts and test runners.

## 3. The verification loop and evidence tiers

Every change follows `understand -> act -> verify -> report`:

1. **Tier 1 (Strongest): Executed behavioral verification.** Run the targeted unit/integration test,
   CLI command or endpoint check that exercises the changed code path after the last edit.
2. **Tier 2: Static and boundary verification.** Run typecheck, lint and architecture checks.
3. **Tier 3: Read-back inspection.** When an environment lacks a runtime or hardware dependency,
   read back the edited files and state the exact unrun boundary and reason.

Never equate "the code looks right" or "configuration succeeded" with a verified runtime result.

## 4. End-of-turn gate (F10)

Before ending a turn, check all four rules:

1. **No completion claim without a check after the last edit.** If you edited a file after your last
   test or check run, run the check again before claiming the task is done.
2. **No completion claim after a failing check.** If a test, build or lint check failed, fix it or
   report the failure plainly; never use hedged language ("should mostly work") to mask a failure.
3. **No repeated identical failing calls.** If the same command or tool call fails twice with the
   same error, diagnose the root cause before trying a third call.
4. **No stopping on an unexecuted plan.** If the next step is clear, authorized and executable with
   available tools, execute it rather than ending the turn with a promise to do it later.
