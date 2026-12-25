# Non-destructive audio editing and source separation

Status: feature contract for parity row 1568 (`specs/training-and-creation-capabilities.md`,
"non-destructive audio editing/separation"). Everything stays on this Mac; no telemetry, no cloud
fallback, no hidden retry. An external or cloud route is never used unless the user names it, and
this contract ships only local routes.

## Goal

Edit a licensed local audio file with reversible cuts, fades, gain and silence, separate it into a
target stem and an exact residual through a qualified local model, restore (denoise) speech, and
export the result, while the original bytes, every produced stem and a timed edit history stay in
the project and can be reopened. A generated stem is never presented as the original.

## Ownership

- Pure rules live in `@orvlet/shared/audio-edit`: WAV decode/encode (PCM 16/24/32-bit and 32-bit
  float), a windowed-sinc resampler, the edit list (`editOperationSchema`, `renderEditList`,
  `timelineFramesAfter`), level/clipping and alignment analysis. No file or process I/O.
- The CLI (`apps/orvlet-cli/packages/cli/src/audio/`) owns the project directory, history,
  jobs, the helper process and the exit code: `orvlet audio <subcommand>`. One command is one
  process; nothing runs in the background.
- The desktop surfaces these projects through the audio studio (`specs/audio-studio.md`), which runs
  this command for every action.

## Project directory

`orvlet audio init <dir> --name <text>` creates `project.json` (format `orvlet.audio-project`,
version 1), `history.jsonl`, `sources/`, `renders/`, `jobs/`.

- **Sources** are immutable. `import` copies the WAV byte-for-byte to `sources/<id>.wav` and records
  its SHA-256, rate, channels, frames, the user-stated license (required: `--license-name`) and its
  origin. Every later read verifies the hash and refuses a changed file.
- **Edit list** per source: ordered operations with ids, parameters and state `active`/`undone`.
  Operations: `cut` (ripple delete with a 2 ms declick by default), `silence`, `fade-in`,
  `fade-out` (linear or cosine), `gain` (dB). Times are seconds on the timeline after the preceding
  active operations; ranges are validated against that timeline (past the end, reversed or empty
  ranges are refused and nothing is written). `undo` marks the last active operation undone, `redo`
  restores the last undone one (adding a new operation discards the redo stack), both recorded.
- **History** is append-only JSON lines: sequence, ISO time, action (`import`, `edit-add`,
  `edit-undo`, `edit-redo`, `separate`, `restore`, `render`, `job-cancelled`, `job-failed`), source,
  operation and details. The project file's edit lists are derived state; history is the audit trail.
- **Render/export** (`orvlet audio render <dir> --source <id> --out <name.wav>`) applies the active
  operations to the source, reports peak, RMS and clipped samples, and writes 16-bit, 24-bit or
  32-bit-float WAV (`--bit-depth`, default 16). Output exceeding full scale follows `--clip-policy`:
  `error` (default for integer depths: exit 1, nothing written), `clamp` (hard clip, count reported)
  or `normalize` (scaled to -1 dBFS peak, factor reported). 32-bit float is never altered.

## Separation and restoration routes

| Route id | Task | Model | Input handled |
| --- | --- | --- | --- |
| `mlx-mel-roformer` | music stem separation: `vocals` target, `instrumental` residual | Mel-Band RoFormer "Kim Vocal 2", `mlx-community/mel-roformer-kim-vocal-2-mlx` (MIT, 44.1 kHz stereo) | any rate/channels (resampled) |
| `mlx-deepfilternet` | speech restoration (denoise); target = enhanced speech, residual = removed noise | DeepFilterNet v3, `mlx-community/DeepFilterNet-mlx` (MIT, 48 kHz mono) | any rate/channels (resampled) |

| `torch-htdemucs` | musical stems: `drums`, `bass`, `other` or `vocals` target, exact residual | Meta HTDemucs v4 checkpoint `955717e8-8726e21a.th` with `htdemucs.yaml` (MIT), `demucs` on PyTorch, CPU | any rate/channels (resampled to 44.1 kHz stereo) |
| `mlx-sam-audio` | text-guided: `--query "TEXT"` names the target | `mlx-community/sam-audio-base` (SAM License) with `t5-base` in the Hugging Face cache; resynthesized mono 48 kHz, `synthetic: true` | any rate/channels |

- `--query` is accepted only by a text-guided route (one line, at most 200 characters, recorded in
  the source origin and job); other routes refuse it with `unsupported-text-query` and name the
  text-guided routes. A stem a route does not have is refused with the supported list and the
  routes that have it, before any process runs.
- The model runs in a separate local Python process (`mlx_audio`) that the user supplies with
  `--python` or `ORVLET_AUDIO_PYTHON` and a local model directory (`--model-dir`); the CLI never
  downloads weights and starts the helper with `HF_HUB_OFFLINE=1`. The helper source is embedded
  in the CLI, written into the job directory and hashed into the job record. It receives raw float32
  PCM and returns raw float32 PCM (no audio decoding in the helper).
- The helper chunks 8 s windows at 50% overlap with squared-sine overlap-add (full weight at the
  file's ends), and reports the plan and each chunk; the job records chunk boundaries and the
  model's weights SHA-256.
- **Exact residual**: the CLI converts the model output back to the source's rate/channels and frame
  count and computes `residual = source - target` sample by sample, so `target + residual`
  reconstructs the source to float rounding. Target and residual are retained as new sources with
  origin `separation-target`/`separation-residual` (or `restoration`), their parent, the job and
  the route/model identity, in 32-bit float WAV, with the stated limits below.
- **Cancellation**: SIGINT/SIGTERM to the CLI stops the helper's process group, records
  `job-cancelled`, promotes no output and leaves the source and edit lists untouched. The helper's
  raw output stays in the job directory; stems are written into `sources/` and the project file
  updated only after the helper finished and its result length was verified.
- **Limits stated in every result**: a separated stem is a model estimate, not the recorded part;
  residual contains whatever the model left out; restoration is synthetic enhancement that can
  change timbre and cannot recover content that was masked or removed. Restoration results carry
  `synthetic: true`.

## Comparison

`orvlet audio compare <dir> --reference <id> --candidate <id>`: frame and duration delta, best
lag within +/-4096 frames, max error and SNR at zero lag. Sources of different rates are refused.
`orvlet audio verify-sum <dir> --job <id>`: reconstruction error of target + residual vs. source.

## Failure behavior

Unsupported WAV encodings, missing license, unknown source or operation ids, missing helper or
model directory, a helper that exits non-zero or returns the wrong length, and hash mismatches all
exit 1 (usage errors 2) with a message and leave the project unchanged except a `job-failed`
history entry.

## Acceptance

Targeted tests: `packages/shared/test/audio-edit.row1568.test.ts` (pure rules) and
`apps/orvlet-cli/packages/cli/test/audio-command.row1568.test.ts` (built-CLI project lifecycle
with a stub route, plus the real-model run when `ORVLET_AUDIO_PYTHON` and the model directories are
set). The receipt `docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1568/`
records the real-model run, measurements against a synthetic ground truth and what remains open.

## Executed and not run

Executed (2026-10-13, branch `wf/row1568`): the two targeted test files above (6 + 4 tests), the
real-model script (`scripts/verify-audio-separation-real-model.mjs`, results in the row receipt),
`pnpm typecheck`, `pnpm lint`, `pnpm architecture:check`.

Not run: text-guided (SAM-Audio) separation, stems other than vocals/instrumental, an external or
hosted route, a commercially licensed mixture with listening review, a real Electron run, and any
desktop UI (none exists for this workspace).
