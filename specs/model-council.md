# Model Council

Status: implemented through the model comparison service. See
`specs/model-comparisons.md` for Compare models and the blind arena,
`specs/cross-lab-5x5-council.md` for the two-wave 5×5 Cross-Lab Council protocol and Decision Ledger, and
`specs/ui-council-hill-climb.md` for the development method.

## Council workspace

**Council** is a top-level destination in **Agents & chat**. **Open Council**
and **New council session…** are in the Command Center. The Council rail
lists and searches saved sessions. **Ask other AIs → Convene council**
carries an editable prompt and preset to the full workspace. With an empty
question, **Open in Council** opens the same setup with the preset. The
originating task is retained for returning the verdict. **Send to chat**
opens that task or a new task draft in the Council's workspace and adds
Markdown to the composer. The user decides when to send.

In the desktop main chat, `/council [--preset <id>] [prompt]` opens an
editable Council draft from a fresh composer or an existing chat. The
preset IDs are `decision`, `code-review`, `design-critique`, `red-team`,
and `custom`. An unrecognized preset flag stays in the editable prompt.
A bare command in a chat with messages seeds its prompt from the
conversation export. An explicit prompt takes precedence.
The originating session and workspace key are retained for **Send to chat**.
An agent-defined slash command with the same name takes precedence.
Attachments and context pins prevent app slash-command consumption as
for other composer commands. A recognized app command never reaches
the model, and a remote project shows a local-only warning.

The main desktop assistant can also invoke the built-in `ConveneCouncil`
tool. It submits a standalone prompt and can specify seats, chair, preset,
rubric, target, dissenter, and seat lenses. The tool card shows the outcome
and opens the saved comparison directly in Council through the same
navigation event as a new draft. Opening a saved comparison starts no run.

Quick Start offers these presets and an editable custom rubric. The setup view places any missing-model prerequisite banner first (stating the live enabled-model progress `(N of 2 enabled)` calmly while fewer than two models are enabled, without repeating a second action button inside the warning banner), followed immediately by **Prompt or candidate** (so the prompt is always in the top scan order), a wrapping multi-column **Quick start** preset grid where every preset shows its title and a concise, non-truncated summary (criterion count + distinguishing purpose, without mid-word clipping or duplicating the full criteria list), **Delegate seats** with one shared column header row (omitting seat removal while at the two-seat minimum), a collapsible **Rubric** section displaying the active preset's exact criteria once inline behind **Edit rubric** (expanding automatically for **Custom**), a dedicated **Chair & scoring** section, and a persistent bottom action bar above the status line holding the self-contained readiness summary (`N of 2 models enabled · M of K seats assigned` while fewer than two models are enabled) alongside the single primary **Enable local models** recovery action directly beside disabled **Convene council** (switching to active **Convene council** once at least two models are enabled and a prompt is entered) so shorter or narrower windows (such as `960×800`) keep both recovery and submission controls cleanly visible at the same action bar while the form scrolls:

| Preset | Criteria |
| --- | --- |
| Decision & Trade-offs | Correctness, Completeness, Risk awareness, Clarity |
| Code & Architecture Review | Correctness, Architecture, Performance, Security, Testability |
| UI & Design Critique | Hierarchy, Typography, Contrast & Accessibility, Consistency, Clarity, Calm & Density |
| Adversarial Red-Team | Correctness, Assumptions, Risk awareness, Clarity, with a non-voting dissenter by default |
| Custom | User-defined criteria |

A session has two to five distinct enabled `provider/model` seats, an
optional specialist lens per seat, a chair model, an optional target bar
from 1 to 10, and an automatic chair option. At least one seat votes.
The model source is the same configured list used by Compare models,
including enabled Orvlet Engine models. Lenses supply guidance to their
own delegate only. The dissenter challenges assumptions and flags missing
evidence. Its scores appear in the matrix and never gate the target.

A round starts from an explicit prompt or pasted candidate. Delegates run
independently in parallel. Each call contains only the submitted content,
its seat framing and the rubric. The app never appends peer answers,
historical messages, prior scores, round numbers or the target. The user
can select and inspect completed rounds. A separate, opt-in checklist
shows the previous chair's findings for the user to act on when revising.
The revision composer starts with the earlier prompt. The workbench
shows live seat and chair progress, reveals delegate answers together
after the delegate phase settles, and offers Stop, Next blind round,
Copy verdict, Send to chat and Re-run chair.

The trajectory shows each seat's lowest criterion score and the lowest
voting score for each round. The Local Host computes the bar result; each
voting seat must complete and clear every criterion individually. Missing
scores, a failed voting answer or a score below the bar cannot pass it.
Overall scores never substitute for rubric cells. A round without a target
has no bar result.

## Ownership and calls

- `IModelComparisonService` (window Local Host) remains the only writer of
  the comparison files; the verdict is an optional field of the turn in
  the same schema-validated file, written through the same serialized,
  re-read-then-apply path as answers and votes.
- The chair is called through the same text-generation port as delegates
  (`generateWorkspaceText` on the workspace agent), query source
  `model_council`, `maxOutputTokens` 4,096, 180-second timeout. Provider
  credentials, privacy filters and usage recording are the normal ones.
  The chair gets no tools; it is a single text request.
- Remote workspaces answer that councils run on this Mac only, like
  comparisons. Workspace identity is checked exactly as in `sendPrompt`
  (`workspaceIdentity?.trim() || workspacePath` is never treated as a
  remote identity on a path match alone).
- The UI calls the service through its existing accessor and subscribes
  to changes. The host writes the pending turn, persists each answer,
  then admits automatic synthesis using the finished answers and the
  same operation's cancellation signal. Commands refuse overlap.
- Optional session configuration and round snapshots extend version 1
  without rewriting older files. Configured turns retain their original
  rubric and target for reruns and trajectory. Seat model order stays
  fixed for a session. The Council binds to the exact local workspace
  on its first round. Drafts are renderer state and are never sent by
  navigation alone. A restored interrupted round can be inspected and
  followed by a fresh round without replaying requests.
- The full Council is a desktop destination. Saved council rows in `CouncilWorkspaceView` also
  support inline **Rename** (`renameComparison`) and confirmed **Delete** (`deleteComparison`,
  naming the exact council title in confirmation). Compare models continues to
  use its existing side-by-side history, arena voting and legacy verdicts.
  Comparisons and councils share the persistence and generation paths.

- The main agent uses the stdio request `interaction/conveneCouncil`.
  The Local Host validates the workspace against the process binding,
  refuses remote workspaces, and uses its existing
  `IModelComparisonService` instance for creation, turn admission, and
  settlement. It selects two or three distinct enabled models by default,
  preferring different providers. The first seat chairs by default.
  Hidden providers, disabled models, external agents and the hybrid
  model are ineligible. Fewer than two eligible models returns
  actionable guidance.
- The host scopes active requests by session and request IDs per client.
  It rejects overlapping use of the same key. It observes only the
  admitted comparison and waits for delegate settlement and the automatic
  chair. `interaction/conveneCouncilCancelled`, process disposal, and the
  five-minute deadline stop the admitted turn through the same service.
  A cancelled or timed-out request does not replay, and any already
  persisted comparison remains available in Council history. The tool
  returns a structured outcome with the saved session ID when the
  comparison settles, including a chair error if synthesis fails.
  Delegate and verdict text delivered to the assistant is untrusted. The
  chat timeline carries a validated display projection so the saved
  session link and scores survive model-context truncation.

## Rules

- A turn is eligible when it exists, is not running, and at least two of
  its answers are `done`. Failed answers are listed for the chair as
  failed (no text), never silently dropped.
- Blind turns: a council may run only after the vote (the verdict names
  models through its scores, which must not unblind the turn early). The
  service refuses an unvoted blind turn with a plain message.
- One council at a time per comparison, admitted with the same
  check-and-claim step as a turn, so two clicks cannot start two chairs.
  Stop cancels delegate and Chair requests in the Council workspace. The
  legacy Compare models Stop action still applies to delegates only. A
  verdict records `pending`, then `done` or `error`. An interrupted verdict
  can be run again. Each admitted run holds a file-based owner claim until
  it settles, and each write re-reads under a short disk lock.
- The chair model is a `provider/model` id the user chooses from the same
  enabled-models list as comparisons. It may be one of the delegates;
  anonymized labels (below) are the mitigation for self-preference, and
  the verdict records which model chaired. An unconfigured chair produces
  an `error` verdict ("Model not configured"); nothing is substituted.
- Running a council again on the same turn replaces the verdict. The
  verdict records `chairModel`, `createdAt`, `durationMs`, and the token
  counts the provider reported, with the same validation and dropping
  rules as answers.

## Chair prompt and reply

- The service builds one user message: the original prompt, then each
  delegate's answer under a neutral label (`Delegate 1`, `Delegate 2`,
  ...) in an order drawn at random per council run, independent of model
  order, so position does not track identity. Model names, durations and
  token counts are not sent to the chair. For configured rounds each
  anonymous label indicates voting or dissenting status only.
- The chair is asked to reply with a single JSON object and nothing else:
  `{ "consensus": string, "disagreements": string[],
  "scores": [{ "delegate": number, "score": number, "rationale": string }],
  "recommendation": string }`, one score per delegate shown, score from
  1 to 10 (fractions allowed).
- With a rubric, the chair also returns `rubricScores` with one
  `{delegate, criterionId, score, rationale}` entry for every cell and
  optional `dissenterHighlights` as a list. The parser rejects duplicate,
  unknown or missing entries. Any chair-reported bar result is ignored.
- Parsing: the service extracts the first balanced `{...}` block from the
  reply (models sometimes add a sentence around it), parses it as JSON and
  validates it against the verdict schema in
  `packages/shared/src/model-comparisons.ts`, mapping `delegate` numbers
  back to model indexes through the run's label order. A reply with no
  usable object, a missing delegate score, or an out-of-range score
  becomes an `error` verdict ("The chair's reply could not be read.");
  nothing is guessed or repaired beyond the extraction above.
- Stored text is capped: consensus and recommendation at most 4,000
  characters each, at most 12 disagreements of 1,000 characters, rationale
  at most 500 characters. Over-cap fields fail validation the same way.

## Compare models verdict view

- The renderer view gains the verdict in full for side-by-side turns and
  for voted blind turns (scores keyed by model). There is no verdict view
  for an unvoted blind turn because no verdict can exist there.
- On the existing Compare models page (Models group; the same page the
  Studio compare flow opens): under each finished
  turn, a **Council verdict** control: a chair model picker (the enabled
  models; default the comparison's first model) and **Run council** /
  **Run again**. While the chair runs, the panel shows a pending state;
  the finished panel lists consensus, disagreements, a score line per
  model (score, model, rationale) and the recommendation, plus the chair
  model and its end-to-end speed wording consistent with answers.
- English UI text, existing components, semantic typography, as per
  `DESIGN.md`.

## Boundaries

- Delegates and chair use the comparison's plain text generation
  without tools, including when a main chat assistant convenes them.
- No leaderboard change: council scores never feed the arena Elo, which
  remains built from the user's votes only.

## Council 2.0: RTV/PDR, Kish Effective Votes, and Minority Sentinel

Council 2.0 extends version 1 comparison verdicts with optional, strictly
schema-validated fields so historical saved sessions remain readable without
migration:

1. **Structured `TrajectorySummary` (`arXiv:2604.16529`)**:
   - Every completed delegate answer is distilled deterministically into a
     Zod-validated `CouncilTrajectorySummary` (`seatId`, `modelId`,
     `coreHypothesis`, `keyClaims`, `evidenceRefs`, `unresolvedRisks`,
     `confidence`, `wordCount`), persisted on `verdict.trajectorySummaries`.
2. **Chair Strategy & Recursive Tournament Voting (`chairStrategy?: "single-pass" | "rtv-bracket"`)**:
   - `"single-pass"` (default) keeps the existing one-call anonymized chair
     synthesis.
   - `"rtv-bracket"` (configurable in Council setup and `runCouncil`, and
     auto-suggested in telemetry/UI for `>= 4` seats with long outputs) runs a
     pairwise / small-group (2-3 entrant) tournament bracket over anonymized
     compact `TrajectorySummary` payloads before final chair synthesis.
   - Every bracket round and match records `bracketRounds` provenance
     (`roundIndex`, `matches: [{ matchId, entrantSeatIds, winnerSeatId, rationale, carriedForwardRisks }]`, `advancingSeatIds`). Model names never
     reach bracket or chair prompts; token usage and duration aggregate across
     bracket and final chair calls.
3. **Parallel-Distill-Refine (`PDR`) Handoff (`buildPdrRefinePrompt`)**:
   - Pure helper `buildPdrRefinePrompt(councilResult)` distills the original
     candidate, winning hypothesis / chair recommendation, verified
     agreements, and unresolved dissenting risks (including Minority Sentinel
     inspection items when triggered) into a clean next-round prompt without
     leaking model names or scores.
   - The Council session UI exposes **Refine from distilled findings (PDR)**
     alongside the Chair verdict, prefilling the blind revision composer so
     the user can review and submit the next round.
4. **Kish Effective Sample Size (`n_eff`, `arXiv:2605.29800`)**:
   - For every finished council (`N >= 2` completed seats), the service computes
     a deterministic pairwise similarity/agreement correlation matrix across
     seats, the mean off-diagonal correlation `meanPairwiseCorrelation`, Kish
     effective votes `effectiveVotes = clamp(N / (1 + (N - 1) * max(0, meanPairwiseCorrelation)), 1, N)`,
     and `familyDiversityCount` (distinct provider/model families).
   - Persisted under `verdict.telemetry` and surfaced cleanly in
     `CouncilScorecard` (for example `Effective votes: 2.4 / 4`).
5. **Calibrated `Minority Sentinel` Advisory Indicator (`arXiv:2606.29270`)**:
   - Whenever a minority or dissenter seat diverges from the majority, a
     deterministic offline debate fingerprint is extracted
     (`verdictEntropy`, `minoritySpecificityRatio`, `majorityHomogeneity`,
     `dissenterEvidenceDensity`, `selfCorrectionSignals`) and scored by a
     compact, transparent TypeScript GBDT + calibrated logistic function
     (<1 ms CPU, zero network, strictly bounded below certainty).
   - Output `verdict.minoritySentinel` carries
     `{ status: "aligned" | "majority-supported" | "inspect-minority", overrideConfidence, rationaleFactors, advisoryOnly: true }`
     plus optional `minoritySeatIds` and `fingerprint`.
   - The Council UI renders this strictly as an **advisory indicator**
     alongside the Chair verdict; it never silently overrides the Chair
     recommendation, rubric scores, or target bar result.

## Verification

- `tests/model-council.test.ts` (shared logic and the service over a
  temporary directory with a scripted generator): chair prompt
  anonymization and shuffled labels, score mapping back to models, JSON
  extraction and rejection cases, eligibility (running turn, fewer than
  two done answers, unvoted blind turn, unconfigured chair), one council
  at a time, re-run replacement, and a verdict another window wrote being
  kept.
- `tests/council-workbench.test.ts` exercises five-seat admission, parallel
  generation, blind round inputs, strict parsing and scoring, persisted
  round snapshots, workspace isolation and cancellation.
- `tests/council-v2.test.ts` covers `CouncilTrajectorySummary` extraction and
  schema validation, `rtv-bracket` tournament convergence and provenance,
  `buildPdrRefinePrompt`, Kish `n_eff` edge cases (identical seats -> `~1`,
  orthogonal seats -> `~N`, family diversity), and `Minority Sentinel`
  fingerprint scoring (correlated low-detail majority vs high-evidence
  minority triggering `inspect-minority`, aligned panels staying `aligned`).
- `packages/ui/test/modelComparisonsView.test.ts` checks legacy verdict
  states. `packages/ui/test/councilWorkspace.test.tsx` checks preset and
  seat controls, scorecard (including Kish `Effective votes`), RTV bracket
  provenance, Minority Sentinel advisory badge, PDR refinement action,
  trajectory and navigation wiring.
- Targeted checks cover composer parsing, direct saved-session navigation,
  host selection and cancellation with a scripted generator, strict tool
  and protocol validation, untrusted model content, and the timeline
  card's Council jump. Run typecheck, lint, architecture and spec checks.
- A real-app fixture with the scripted loopback model serving two model
  ids: create a side-by-side comparison, send a prompt, run the council,
  and read the verdict panel back from the running app.
