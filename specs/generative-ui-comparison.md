# Generative-UI and agent-UI comparison (row 1944)

Owner request 2026-10-25: compare every user-facing capability of Thesys OpenUI and the other
generative-UI and agent-UI projects (Google A2UI, MCP-UI/MCP Apps, AG-UI, assistant-ui, Vercel AI
SDK, Tambo and others trending in 2026) with Orvlet's native cards and A2UI surfaces, record each
missing locally implementable capability as a ledger row, and build it clean-room.

This spec defines the comparison's method and acceptance. The comparison itself is
`docs/parity-workstreams/receipts/u4-20261029/1944/COMPARISON.md`; the child capability rows are
1946–1961 and the clean-room builds A–E are row 1962.

## Method

- Sources are the official repositories, specifications, release pages and docs recorded in
  `docs/parity-workstreams/receipts/openui-comparison-20261025/` (survey A and B) and
  `thesys-openui-review-20261020/`, plus the local specs and tests that show Orvlet's behaviour.
  No upstream source file is downloaded or opened for this row; the comparison uses public
  documentation and behaviour descriptions only.
- Each project is inventoried at the user-facing capability level (the things a person can see or
  use), not at file or API level. Where a project is a hosted product (Claude artifacts, Mistral,
  Perplexity, Gemini dynamic view, OpenUI Cloud, Tambo Cloud), only its locally reproducible
  behaviour is compared; hosted-only behaviour is an out-of-scope gap with the reason stated.
- Every capability gets exactly one disposition: **Have** (implemented and proven locally),
  **Partial** (a ledger row exists and names the remaining work), **Deliberate gap** (not locally
  implementable, conflicts with the standalone-desktop rules, has no concrete source, or needs an
  owner decision), or **Out of scope** (hosted/telemetry/vendor-cloud behaviour Orvlet must not
  reproduce). A missing capability that is locally implementable may not be left unclassified.
- Licence and clean-room rules: no Thesys code, assets, copy or `@openuidev/*` package is used. A2UI,
  MCP Apps, AG-UI and the other permissive projects are implemented from their public specs. Code is
  reused only with a notice and a `third-party/copied-components.json` entry; this row copies none.

## Acceptance

1. `COMPARISON.md` names every project required by the row (OpenUI, A2UI, MCP-UI/MCP Apps, AG-UI,
   assistant-ui, Vercel AI SDK, Tambo, plus the other 2026 projects the surveys found), and for each
   gives the source/version, the user-facing capability inventory, the Orvlet mapping with evidence,
   and a disposition.
2. Every capability classified Partial or Deliberate gap names either the ledger row that carries it
   or the reason it is not built. No capability is silently omitted.
3. The clean-room statement is explicit: no Thesys source, no `@openuidev/*` dependency, no copied
   asset; the only adopted ideas are behaviour descriptions.
4. `tests/generative-ui-comparison-row1944.test.ts` reads the document and checks the required
   project list, the gap-row register and the clean-room statement, so a later edit cannot drop a
   project or a gap without failing the test.
5. Child rows keep their own status. This row is about the comparison and the closure programme, not
   about claiming that every Partial child is finished.

## Limits

- Public documentation changes weekly; the comparison pins the dates and versions in its source
  table. It is a snapshot, not a live feed.
- "Every user-facing capability" is read at the feature level the official docs expose. A project's
  internal APIs, build tooling, devtools and telemetry are not capabilities a user of Orvlet would
  use, and are listed only where they affect a decision (for example OpenUI's install telemetry).
- Proprietary products are compared from their public help pages and announcements only. Their
  internals are not observable, so claims about them stay at the behaviour level.

## Closure refresh (2026-11-10)

The gap register in `COMPARISON.md` section 12 is refreshed from the parity
ledger: a child row's register status is its ledger status at refresh time,
never a stronger claim. Row 1944 itself is complete when the comparison and
clean-room statement stand (acceptance 1–4) and every register row
1946–1962 is terminal in the ledger (Have) or renamed to a deliberate gap
with its reason. Deliberate gaps in section 13 stay decisions, not work.
The comparison test asserts every register row reads Have, so a later
demotion of a child row must update the register and this row's verdict.
