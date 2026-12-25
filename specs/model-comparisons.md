# Model comparisons and the blind arena

## Goal

The user sends one prompt to several models they chose and reads the answers side by side, keeps
talking to all of them with the same input (each model keeps its own history), and can run a blind
arena: two models answer, their names are hidden, the user votes, and only then sees which was
which. Votes build a local leaderboard with Elo ratings. Everything is stored on this Mac; nothing
is uploaded, and only the models the user picked are called.

Design references: Open WebUI's multi-model chats and arena, Msty's split chats, Jan's dual-model
view. No code was copied.

Supersedes the planned designs in `specs/multi-model-comparison-chat.md`,
`specs/blinded-pairwise-evaluation.md` and `specs/blind-model-arena.md`.

## Ownership and storage

- `IModelComparisonService` on the window's Local Host owns comparisons. It is the only writer of
  `~/.orvlet/v2/model-comparisons/<id>.json` (one file per comparison) and
  `~/.orvlet/v2/model-comparisons/presets.json`. Files are written atomically (temporary file and
  rename), one change at a time per comparison. Every change re-reads the file and applies itself
  to that copy (append a turn, fill one answer, set a vote, rename), so what another window wrote
  meanwhile is kept, never overwritten; `revision` counts the writes. An answer whose turn no longer
  exists (the comparison was deleted elsewhere) is dropped.
- Models are called through the workspace agent (`IOrvletAgentService.generateWorkspaceText`,
  query source `model_comparison`) of the local workspace the comparison is sent from, so provider
  credentials, privacy filters and usage recording are the normal ones. Remote workspaces answer
  that comparisons run on this Mac only.
- The UI reads and sends through the service; it keeps no second copy of a comparison.
- Every request is validated at runtime (mode, models, reasoning levels, title, prompt, verdict,
  note) and every comparison is checked against the stored schema before it is written, so an
  invalid value is refused with a message instead of being saved and then skipped as an invalid
  file on the next read. A file that is not valid JSON is skipped with a warning, like an invalid
  one; it never fails the listing.

## Comparison

- `mode`: `side-by-side` (2–4 models) or `blind` (exactly 2 different models).
- `models`: `provider/model` ids chosen by the user from the enabled models of configured
  providers (the Evaluations list). A model that is no longer configured makes its response an
  error ("Model not configured"); nothing is substituted.
- `title`: the first prompt's first line (up to 80 characters) until the user renames it.
- A **turn** is one prompt sent to every model of the comparison. Each model receives its own
  history: every earlier prompt of the comparison and that model's own earlier answers (failed
  answers are left out), then the new prompt. Models never see each other's answers.
- One turn at a time per comparison: Send is refused while a turn is running (the check and the
  claim are one step, so two sends at the same moment cannot both start a turn). Models on this Mac or
  the local network run one after another (they would compete for the same memory); cloud models
  run in parallel. Each answer is saved as soon as it arrives.
- Per answer: text, status (`pending`, `done`, `error`), error message, duration (wall time of the
  request as measured by the Host), input and output tokens as reported by the provider, and
  tokens per second = output tokens ÷ duration. A count the provider reports that is not a
  non-negative whole number (after rounding) is dropped and the answer is kept; if an answer still
  cannot be saved, it becomes an error "The answer could not be saved." (never an internal
  validation message). The speed is end-to-end (it includes the time to
  the first token); the view says so. Nothing is estimated when the provider reports no usage.
- `maxOutputTokens` 4,096 and a 180-second timeout per request. **Stop** cancels the running
  requests of the turn; unfinished answers become `error` ("Stopped").
- **Presets**: a named list of models and a mode, saved by the user and offered when starting a
  new comparison. Deleting a preset never changes existing comparisons.

## Blind arena

- Each turn of a blind comparison gets a random order: which model is **Response A** and which is
  **Response B** (`order`, chosen with `crypto.randomInt`, stored with the turn), so position does
  not reveal the model.
- Until the turn has a vote, the service never gives the renderer the model identity or the
  numbers that could reveal it: each answer is returned as its slot (`A`/`B`) with text and status
  only. The comparison's model list is also withheld until the first vote.
- Progress must not reveal the model either. When the two models run one after another (both on
  this Mac or the local network), the order they run in is drawn again at random for every turn
  (independently of the A/B order), so "the answer that finished first" is not always the same
  model. Until neither answer is `pending`, both slots are reported as `pending` with no text; the
  answers appear together.
- Before the vote, a failed answer shows only "This response could not be completed."; the
  provider's error message can name the model and is shown after the vote.
- A blind turn that was stopped shows "This turn was stopped." on both slots, with no text, until
  the vote: with one cloud and one local model, which slot finished and which was stopped would
  tell them apart.
- Votes: `a`, `b`, `tie`, `both_bad`, with an optional note (up to 500 characters). A vote is
  final; once a turn has one, both answers are revealed with their numbers. A turn can be voted
  only after both answers are `done`.
- Continuing a blind comparison keeps each model's own history as in side-by-side mode.

## Leaderboard

Computed by the service from all votes in all blind comparisons, in vote order:

- Per model: comparisons (votes), wins, losses, ties (a `tie` and `both_bad` count as a tie for
  both), win rate (wins ÷ votes, ties counted as half a win), and an Elo rating: start 1000,
  K = 32, expected score `1 / (1 + 10^((Rb − Ra) / 400))`, score 1 / 0 / 0.5 (both bad scores 0.5
  for both). Sorted by rating.
- **History**: the votes, newest first, with the time, the two models, the verdict and the
  comparison it belongs to. Prompt text is not shown in the leaderboard or history; opening the
  comparison shows it.
- Rebuilding from the same votes always gives the same numbers (reproducible).

## Desktop

Settings → Agent capabilities → **Compare models** (`modelComparisons`), next to Evaluations:

- Left: **New comparison** (mode, model checkboxes, optional preset, **Save as preset**), the
  comparison list (title, mode, models or "Hidden until you vote", updated time), and
  **Leaderboard**.
- Right: the open comparison: its turns, each with the prompt and one column per model (side by
  side; A and B in blind mode) showing the answer text as plain wrapped text with its status, and
  under it duration, tokens in/out and end-to-end tokens per second. In blind mode each unvoted
  turn has **A is better**, **B is better**, **Tie**, **Both are bad** and a note field; after the
  vote, the model names and numbers appear.
- A composer at the bottom sends the same prompt to every model of the comparison (Enter or
  Send), with **Stop** while a turn runs. Rename and Delete (with confirmation naming the exact
  comparison title) are in the header.
- Selection and request-generation guards ensure late `refreshOpen` or mutation responses for an
  earlier comparison id can never overwrite a newly selected comparison, and `ComparisonPane` only
  renders when `comparison.id === openId`.
- Without a local project, the section says comparisons need an open local project.

## Verification

- `tests/model-comparisons.test.ts` (shared logic and the service over a temporary directory):
  per-model histories, the local-sequential / cloud-parallel plan, blind redaction before a vote
  and reveal after, both slots pending until both answers settle, a run order that varies between
  turns for two local models, errors without the model's message before the vote, invalid requests
  refused without writing, an unreadable file skipped, two simultaneous sends admitting one turn, vote rules (both done, final), the leaderboard (wins, ties, both bad, win rate,
  Elo), presets, rename and delete, and a turn another window wrote being kept.
- `tests/model-comparisons-agent.test.ts`: the service against the real protocol agent and a
  scripted OpenAI-compatible server on 127.0.0.1 serving two models that answer differently: a
  side-by-side turn gets both answers with the reported tokens, a second turn sends each model
  only its own history, and a blind turn hides identities until the vote.
- `packages/ui/test/modelComparisonsView.test.ts`: the turn view in both modes (hidden names
  before a vote, numbers after), the metrics line and the leaderboard table.

## External text-only answers (row 3229)

The conversation bridge may choose an installed, enforced text-only agent as a comparison answer
or Council chair. The existing external-agent transport identity is routed by the Host through
the ordinary task facade; it never reaches a model provider's generation API. The comparison
service remains the only snapshot/result writer. It retains origin, history input and bring-back.
Missing external token usage remains unknown. Stop, deletion and Host disposal abort the exact
participant task, including a Council chair, through the task owner.
