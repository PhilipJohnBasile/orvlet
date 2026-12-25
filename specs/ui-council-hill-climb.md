# UI council hill climb

Status: adopted 2026-11-03. Source study: Theo (t3.gg), "Agents Sucked At UI
(Until Today)", https://www.youtube.com/watch?v=xq0eB8vxeqk (uploaded
2026-11-03; full auto-caption transcript reviewed). This spec adapts that
method to Orvlet's local-first, spec-first rules. Originally it did not copy
T3 Code's design or code; see "Owner-approved T3 Code pattern adoption" below.

## What the video actually did

1. A **council skill**: three read-only delegates, one strong model from each
   of three different providers (his local version names them: Opus via
   Claude Code, Muse, Codex GPT). Each gets the same brief and context,
   independently returns findings plus a score out of 10. The parent
   summarizes agreements, disagreements, and next steps. Each full review
   pass is one **round**; a fresh review after fixes starts a new round.
2. A **hill climb**: the implementing agent iterates on the UI until the
   whole council scores a fixed set of app screenshots at least 9/10 for
   design quality. Scores are recorded per delegate per round in the PR.
3. **Reference panel**: in the second climb, screenshots of competitor apps
   (Claude Code, Codex) were scored in the same panel; the goal became
   "score higher than these apps, consistently, in all rankings". Relative
   scores were more stable and more demanding than absolute ones.
4. **Per-category scores** in later climbs (hierarchy, typography,
   iconography, color and contrast, and others), with the bar raised to
   9.5 in every category, then 10.
5. **Staged judging** to save cost: run the fastest/cheapest delegate alone
   until its score clears the bar, then add the slower delegates.
6. A non-voting **jester** delegate (Gemini) whose score is ignored and
   never recorded as evidence; only its amusing failures are logged.
7. Reported results: roughly 18 hours across five models and 30+ review
   rounds, about $250-$400 of subscription-equivalent usage; concrete wins
   were small and consistent: fallback font, title/label hierarchy, keeping
   the meaningful end of a truncated branch name, card radius, softer
   inline code without pointless borders, calmer sidebar hierarchy,
   consistent labels/radii/fonts/indicators, light-mode body and syntax
   contrast, restoring color after an over-grayscale pass, clearer primary
   button and focus states. Shipped behind a beta toggle.
8. Known weaknesses, stated in the video: the same screenshot can score
   differently three times; scores inflate when the target is visible in
   the prompt and when context accumulates; programmatic evals ("turn it
   into a program that gives a score") are better than vibe scores and
   should be preferred where they exist.

## Orvlet adaptation

### Council composition

- At least three voting delegates, read-only, fresh context per round.
- Prefer provider-diverse models when the harness offers them. When only
  one model family is available (as in a Muse session), diversity
  comes from distinct lenses and isolated contexts; say so in the report
  and never claim provider diversity that did not happen.
- Default lenses: (a) hierarchy and typography, (b) color, contrast and
  accessibility, (c) consistency, density and calm against `DESIGN.md`.
- One optional non-voting dissenter whose job is to argue the harshest
  user case. Its score never gates and is never averaged in; its concrete
  findings are still listed, marked non-voting.

### Scoring

- Fixed screenshot set per surface, captured from the real app (source
  Electron build or fixture output), light and dark app themes.
- Each delegate scores every rubric category 1-10 and gives concrete,
  located findings. Rubric: hierarchy; typography (`text-ui-*` discipline);
  color and contrast; spacing, radius and surface consistency;
  iconography and indicators; clarity of labels; density and calm
  (product character in `DESIGN.md`); focus and interaction states.
- Delegates are blind: they do not see the target score, prior rounds, or
  each other's scores. (This fixes the inflation the video observed.)
- The gate is **every voting delegate at or above the bar in every
  category**, never an average. Bar: **9.5** for every new design and
  layout (owner-set 2026-11-03; climb 1 ran at the earlier default of 9).
  Do not raise the bar mid-round. A climb whose budget ends below the
  bar is reported as unmet with its score table — the bar is never
  lowered to fit a result.
- Programmatic gates outrank council scores: `pnpm typecheck`,
  `pnpm lint`, `pnpm architecture:check`, targeted UI tests, and the
  contrast checks already in the codebase must pass regardless of scores.
  A council score is never evidence for a parity-ledger Have by itself;
  ledger flips still need the receipts the ledger requires.

### Climb loop

1. Capture the fixed screenshot set; run round 1 blind.
2. Implement only findings that at least two voting delegates converge on,
   or a single delegate's finding that is a `DESIGN.md` defect. Keep each
   round's change set small and located (file and token level).
3. Rebuild, recapture the same screenshots, start a new round with fresh
   delegates. Record the per-round score table in the workstream receipt.
4. Stage judging under cost pressure: fastest delegate first; add the
   rest only once it clears the bar.
5. Stop when the gate passes, or after a predeclared round budget. Report
   the final table either way; an unmet gate is a finding, not a failure
   to hide.
6. Reference panel (optional, later climbs): include competitor
   screenshots in the same blind panel. Never copy their assets or layout;
   the panel is for relative scoring only.

### Guardrails

- No new network calls, telemetry, or hosted judging. Delegates run in the
  local harness on local screenshots; screenshots may contain fixture data
  only, never private user data.
- `DESIGN.md` wins over delegate taste: semantic tokens, `text-ui-*`
  typography, light/dark app themes, reduced-motion and contrast hooks.
- UI changes follow existing architecture: services via hooks, platform
  via `IPlatformService`, no repository imports in UI, `.tsx` for hooks
  with JSX, logger conventions. English UI text only.
- Each climb states its surface, screenshot set, bar, and round budget
  before round 1. Expanding the surface mid-climb starts a new climb.

## Owner-approved T3 Code pattern adoption (2026-11-09)

The owner (2026-11-08/09) pointed at the T3 Code source (MIT, Copyright (c) 2026 T3 Tools Inc.) and
allowed Orvlet to borrow features and looks that make it better and more professional ("clean pro"
climb, `specs/clean-pro-ui.md`). This supersedes the earlier "does not copy T3 Code's design or code"
statement as follows:

- Patterns (token values, spacing, radii, colour relationships, layout and interaction ideas) may be
  adopted freely and are written as Orvlet's own tokens.
- Adapted or copied code is allowed under its licence: record it in
  `third-party/copied-components.json`, regenerate `THIRD-PARTY-NOTICES.md`
  (`node scripts/licenses.mjs notices && node scripts/licenses.mjs check`) and add the one-line header
  comment in each adapted file.
- Still forbidden: T3 Code's name, logo, icon artwork as brand identity, wording as product copy, and
  anything account, cloud or telemetry related.
- The council method itself (blind delegates, per-category bar, programmatic gates first) is unchanged;
  `DESIGN.md` still wins over delegate taste, and the owner's direction wins over an old `DESIGN.md`
  taste rule only through an explicit `DESIGN.md` change (done first: "Clean pro direction").

## Feature reachability requirement

Every major feature must be installed on the UI: reachable from a
visible, labeled entry without knowing a hidden menu, gesture or
shortcut in advance (owner requirement, 2026-11-03;
`specs/feature-discoverability.md`). A climb's surface census records
the entry path and click count for each major destination (tasks,
Studio, Compare models and the council, Rooms, Work chat, Automations,
Agents, Plugins, Models pages, Settings and every settings
section). A destination with no labeled entry, or reachable only
through an unlabeled control, is a defect finding at the same weight as
a DESIGN.md violation, regardless of screenshot scores.

## First climb (declared 2026-11-03)

- Surface: main conversation window (sidebar, task header, transcript,
  composer, status bar) in the light app theme, from real-app fixture
  screenshots `/tmp/h2-row2565e/row2565-simple-routed.png` and
  `/tmp/h2-row2024/01-guards-settings-defaults.png` (settings surface as
  secondary evidence).
- Bar: 9. Round budget: 3. Voting delegates: 3 lenses above, plus one
  non-voting dissenter. Provider diversity unavailable in this harness;
  role/context diversity only.

## Second climb (declared 2026-11-03)

- Surface: the full-app tour set (tests/fixtures/ui-council-tour.mjs)
  in three clusters — workspace (draft, conversation, code, terminal,
  command palette), settings (six pages + the All settings index), and
  Studio/Rooms/Work chat/Compare — light app theme, recaptured after
  the discoverability build.
- Bar: 9.5 in every category from every voting delegate, plus the
  feature-reachability census above with zero unlabeled destinations.
- Round budget: 4 per cluster. Delegates: the three design lenses plus
  a fresh-eyes findability delegate per cluster. Known drags entering
  the climb (from climb 1 and the deep dive deferred lists) are fixed
  first where they are convergent findings, then scored.
