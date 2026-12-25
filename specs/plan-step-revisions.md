# Per-step revisions mini-timeline with unreviewed delta

Ledger row 2189 (ThinkRail gap audit, clean-room from the behaviour in `apps/web/src/review/SPEC.md`).
Extends `specs/plan-step-review.md` (the Review pane's "Plan step reviews" card).

## Behaviour

- Each review run of a plan step has records numbered `<run>:<round>` (round 0 is the finished step, the
  next rounds follow each fix request). The card builds the step's **revisions** from them, in order:
  revision 1 is the finished step and revision n+1 follows fix round n.
- A step that was revised shows, on its latest row, `Revision N of M` and a one-line timeline
  `Revisions: 1 Changes requested → 2 Approved`.
- **Delta since the last review.** For a revision after the first, the card lists the files whose patch is new or
  different from what the previous revision's review read, as
  `New since the last review (N files): a.ts (changed), b.ts (new)`. A file whose patch did not change is not
  listed, so only the delta needs another look. A step with one revision shows none of this.
- The Local Host's records are unchanged (all rounds were already kept; the Review pane now reads all of them
  for the timeline and still shows one row per step). Findings, fix rounds and the reviewer's rules are unchanged.

## Verification

Executed: see `docs/parity-workstreams/receipts/thinkrail-20261026/row2189/README.md`.
Not run: a real model reviewer.
