---
name: starting-a-new-project
description: "Use when the workspace is empty, has no code, and the user brings a raw project idea. Normally reached through the choosing-a-workflow router; not for an existing project."
---

<!--
SPDX-License-Identifier: Apache-2.0
Copyright 2026 JetBrains s.r.o.
Modified by Orvlet contributors, 2026: adapted from the ThinkRail starting-a-new-project skill (JetBrains/thinkrail at
ebf5b9611c02aafb43cca936fe4e8d05d7f8997f, Apache-2.0). Tool names (AskUserQuestion, WebSearch, WebFetch, SpecCreate, Write, Edit, SpecEditFrontmatter) were rewritten for Orvlet and the references to ThinkRail's onboarding router and ticket hand-off were removed. See specs/starting-a-new-project.md and
third-party/copied-components.json.
Modified by Orvlet: corrected save arguments, preserved frontmatter and existing drafts, and retained core personal sections.
-->

# Starting a new project

The workspace is empty: no code, no decisions. Turn the user's idea into one clear, living product
document — `goal-and-requirements.md`. Later features, behavior changes, and bug fixes go through
`brainstorming`.

## Start the interview now

For a raw idea, perform these actions in order:
1. Call `Skill` with `{"skill":"orvlet-guide:asking-user-questions"}`.
2. Call `AskUserQuestion` with your concrete Overview inference as the question, a "Looks right"
   confirmation option and a genuine rejection option. Wait for the tool's answer. A prose question
   or a complete proposed document is not this step. Do not write or draft the other sections yet.
3. Incorporate the user's confirmation or correction. Call `Skill` with
   `{"skill":"orvlet-guide:writing-specs"}` before the first save, then follow Saving below.
4. Continue the Flow below: infer, ask, save each settled section, then review the complete draft.

A one-sentence idea is not a pre-filled brief. Loading this skill is the start of the interview,
not permission to invent a complete document or choose the technology. The writing-specs skill
carries the short / honest / on-rails quality bar; it does not replace these question rounds.

## Method

1. **Build on what's already said.** Never re-ask what the request already told you.
2. **Infer, then confirm** — propose a concrete draft and let the user correct it; a suggestion beats an
   open question. Compose `AskUserQuestion` rounds per the **asking-user-questions** skill
   (read it before the first round — it carries the round, option, confirmation, and degradation norms).
3. **Smallest useful first build.** It is smaller than the user expects; every capability in it must
   justify itself. Ideas cut from it are handed back to the user, not saved (see writing-specs).
4. **Save incrementally.** Create the file as soon as the first section is settled, then add each
   confirmed section in template order, before asking the next round. Don't batch; don't invent unconfirmed content.
5. A skipped question is not a blocker — proceed on the current model and note real gaps inline.

## Working model (infer from the request; never ask these directly)

```
audience:   personal | public | both        domain: what space this is in
tech:       stack mentioned, or null         scope:  small | large
depth:      light | standard | full          creator_is_user: does the maker use it?
```

`depth` scales the document: `light` = a one-liner idea → a few lines; `full` = named competitors /
multiple user types → a full PRD. It can only grow during the conversation, never shrink.

## Fast path — pre-filled brief

If the request already reads like a spec (several headings or a multi-section brief), parse it, treat those
sections as **confirmed**, save them immediately, and only pursue what's genuinely missing and required by
`depth`. Don't ask the user to confirm what they already wrote. Save in the goal-doc shape, not the
brief's: a version or roadmap split (`MVP` / `v1` / `v2` / later) becomes Capabilities for what is in
scope and Non-Goals only for what the brief rules out by decision; the rest goes back to the user
unsaved (writing-specs). The one always-offered extra is alternatives research (below).

## Flow

1. **Orient** — one line: "Let's nail the goal and scope, then I'll save it as `goal-and-requirements.md`."
2. **Overview** — infer it (`depth`-sized: a sentence → a paragraph naming what it replaces) and confirm.
3. **Problem** — one tailored question referencing the domain (never generic); turn the answer into a
   statement (who / what they do today / the specific breakdown) and confirm. Skip if the Overview already
   implies it; save that implied problem alongside the confirmed Overview rather than dropping it.
4. **Route** from the model — don't ask "who's this for" unless genuinely ambiguous:
   personal / first-person pain / `depth=light` → **Personal spec**; public / named users / `depth=full`
   → **PRD**.
5. **Elicit the branch's sections** (below), inferring and confirming each, saving as you go.
6. **Research alternatives** (always offered, never forced): `WebSearch` and `WebFetch` for the
   closest open-source projects / products, then offer to add an **Alternatives Considered** section
   (name, one-line gap, URL). On a pre-filled brief, ask permission first.
7. **Resolve corrections before review.** Incorporate each correction into its affected core sections
   and remove conflicting exclusions. Quoting it in User Corrections is only an audit trail. When the
   runtime requests the Corrections round, present a concrete Proposed resolution, any remaining
   conflict and the entire saved draft. Obtain Accept correction resolution (without notes) or revise.
   This decision is separate from final activation approval; do not claim automated semantic proof.
8. **Review** the full draft in plain markdown and confirm, then finalize.

### Personal spec (sections)

`# Title` + one-line tagline · **Overview** · **Problem** · **Users** (one line for a personal tool) ·
**Capabilities** (only what the tool is useless without) · **Non-Goals** (confirmed exclusions only) ·
**Tech Notes** (the stack, once chosen).

### PRD (sections)

`# Title` + tagline · **Overview** · **Problem Statement** · **Target Users** (roles, not demographics) ·
**Jobs to Be Done** ("When [situation], I want [motivation], so I can [outcome]") · **Key User Story**
(one concrete scenario) · **Goals** (verb-first, measurable) · **Non-Goals** · **Success Metrics** /
**Success Conditions** · **Capabilities** (each justified against a Goal or success condition) ·
**Non-Functional Requirements** (only if they exist) · **Technology** (Aspect | Choice |
Rationale).

Skip questions the request already answers, but save those answers in their sections. Keep Overview,
Problem, Users, Capabilities and confirmed Non-Goals even at light depth; a sentence each can suffice.
Skip optional sections that `depth` doesn't warrant (`light` → skip Goals/NFRs,
binary Success Conditions instead of metrics). Reject vague goals inline: "'Better UX' isn't a goal —
'first result in under 30s' is."

## Saving

All project output paths below are relative to the actual task workspace, not this skill's base directory. Never invent an absolute project path.

Example `SpecCreate` arguments (choose the title and ID for the user's idea):

```json
{"file_path":"goal-and-requirements.md","id":"project-goal","type":"goal-and-requirements","title":"Project goal","status":"draft"}
```

- `SpecCreate` once, `file_path: "goal-and-requirements.md"`, a slug `id`, `type: "goal-and-requirements"`,
  `title`, `status: "draft"`. Only after it succeeds, `Read` the generated file, then replace the scaffold body with the chosen template
  and settled sections (`Write`), preserving the generated YAML frontmatter including `status: draft`.
- If creation fails or the file already exists, do not overwrite it with `Write`. Read it, preserve the
  user's content, and resolve any conflicting ID or content with the user. On resume, read the existing
  draft first. If a save is denied or fails, say what remains unsaved; never claim it succeeded.
- `Edit` to add each confirmed section in template order. The file is saved after the first settled section
  and after each confirmed one, so a stopped interview leaves a usable draft.
- Keep the frontmatter on every edit. `SpecEditFrontmatter` `status: draft → active`, using
  `file_path: "goal-and-requirements.md"` and `set: { status: "active" }`, once the user approves the reviewed draft.

## Next

State plainly that the spec is saved and evolves with the project. Suggest the natural next step —
sketch `architecture.md`, then build each feature through `brainstorming`. Say it and stop: **this
workflow ends here**.
