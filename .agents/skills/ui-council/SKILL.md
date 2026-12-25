---
name: ui-council
description: Run a blind multi-delegate UI design council and hill-climb a named Orvlet surface until every voting delegate clears the score bar. Use when asked to improve, polish, or review UI design quality with screenshots and scored rounds.
---

# UI council hill climb

Authority: `specs/ui-council-hill-climb.md` (method, guardrails) and
`DESIGN.md` (visual law). Read both before round 1. If they conflict with a
delegate suggestion, the documents win.

## Before round 1

1. Declare, in the climb report: surface, fixed screenshot set (real app,
   fixture data only, light and dark app themes where applicable), score
   bar (9.5 for new designs and layouts), round budget (default 3), and delegate lenses.
   Include the feature-reachability census from the spec: entry path and click count for
   every major destination; an unlabeled or missing entry is a defect at any score.
2. Capture screenshots from the current build. Reuse real-app fixture
   output when it shows the declared surface; otherwise capture with the
   existing fixture or Electron tooling. Never stage private user data.

## Delegates

Spawn at least three voting delegates with isolated contexts plus one
optional non-voting dissenter. Prefer provider-diverse models when the
harness offers them; otherwise use distinct lenses and state that provider
diversity was unavailable — never claim it anyway.

Lenses: hierarchy and typography; color, contrast and accessibility;
consistency, density and calm against `DESIGN.md`. The dissenter argues
the harshest user case; its score never gates and is never averaged in.

Give every delegate the same brief: the screenshot paths, the rubric, and
`DESIGN.md`. Blind them: no target score, no prior rounds, no peer scores.
Each delegate is read-only and returns:

- a 1-10 score per rubric category: hierarchy; typography; color and
  contrast; spacing, radius and surface consistency; iconography and
  indicators; clarity of labels; density and calm; focus and interaction
  states;
- concrete findings, each located (screen region and, where known,
  component file or token) and marked defect-vs-preference against
  `DESIGN.md`;
- its single highest-value fix.

## Climb loop

1. Collect scores. The gate is every voting delegate at or above the bar
   in every category — never an average.
2. Implement only findings at least two voting delegates converge on, or a
   single delegate's `DESIGN.md` defect. Small, located change sets;
   spec-first if behavior changes; existing components and semantic tokens.
3. Verify programmatically first: `pnpm typecheck`, `pnpm lint`,
   `pnpm architecture:check`, targeted UI tests, existing contrast tests.
   Council scores never replace these gates or parity-ledger receipts.
4. Recapture the same screenshots and start a new round with fresh
   delegates. Record the per-round score table.
5. Under cost pressure, stage judging: fastest delegate alone until it
   clears the bar, then add the rest.
6. Stop at gate pass or round budget. Report the full table, implemented
   findings, rejected findings with reasons, and anything unverified.

## Do not

- Let delegates see the bar, prior scores, or each other (score inflation).
- Average scores, drop a low delegate, or let the dissenter gate.
- Copy competitor assets or layouts when using a reference panel.
- Send screenshots anywhere, add telemetry, or use hosted judging.
- Expand the declared surface mid-climb; start a new climb instead.
