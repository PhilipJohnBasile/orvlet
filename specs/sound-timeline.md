# Timed sound effects and ambience

Ledger row 1567. Extends the creation contract in `specs/training-and-creation-capabilities.md`
("Creation and editing"). This document adds the first runtime behavior for sound effects,
ambience and transitions in a timed project.

The facility is local files only. Nothing is uploaded unless the user selects an external
endpoint and explicitly accepts the upload. No account, vendor catalog, telemetry or hidden retry
exists. The facility never claims that a learned sound model ran when it did not.

## Ownership

- Pure rules live in `packages/shared/src/sound-wav.ts`, `sound-synth.ts`, `sound-routes.ts` and
  `sound-project.ts` and `sound-loudness.ts`. They do no I/O. They own the WAV codec, the procedural generator, the route
  registry, the project schema, timeline validation, the mixdown, level measurement, the manifest
  and the timeline drawing.
- The single owner of project state is the CLI command `orvlet sound`
  (`apps/orvlet-cli/packages/cli/src/sound-command.ts`, store in `sound-store.ts`, external
  adapter in `sound-external.ts`). State lives in `<project>/sound-project.json` and
  `<project>/assets/`. The command is a light command: no model runtime starts unless the user selects the learned local route, which starts one separate Python helper process for one job (`sound-model.ts`). The desktop reads the project read-only (`previewPaneSoundContent.tsx`, `file-editor/SoundProjectDraftPreview.tsx`).

## Routes and qualification

`orvlet sound routes` lists every route with its status and the reason.

| Route id | Kind | Status | What it is |
| --- | --- | --- | --- |
| `orvlet.procedural-dsp/1` | local | supported | A deterministic signal-processing generator (seeded noise, filters, envelopes, sine sweeps). It is not a learned model and makes no claim of realism beyond what the preview and levels show. |
| `external.http-sound-effects/1` | external | requires selection | The user's own endpoint that implements the HTTP contract below. No provider is bundled or verified. |
| `mlx.moss-soundeffect/1` | local | requires selection | A learned text-to-sound model, `OpenMOSS-Team/MOSS-SoundEffect` (Apache-2.0, MossTTSDelay 8B) with its codec `OpenMOSS-Team/MOSS-Audio-Tokenizer`, run through `mlx-audio` in a separate Python process. See "Learned local route". |
| `runner:<id>`, `local:tool:<id>` | external / local | requires selection | An audio media tool route from `~/.orvlet/media-routes/v1/routes.json` (`specs/media-tool-routes.md`): a tool on a runner the user owns over SSH, or on this Mac. See "Media tool routes". |
| `local-model:<anything else>` | local | rejected | Any other named local model is refused with the reason. Nothing is substituted. |

Procedural kinds. Effects: `impact`, `whoosh`, `click`, `riser`, `swell`. Ambience (loopable):
`wind`, `rain`, `hum`, `room-tone`. Duration is 0.05 to 30 seconds. `seed` is an integer
(default 1). The same route, kind, seed, duration and sample rate give identical bytes on the same
Node build.

An unknown kind, an out-of-range duration, a loop request for an effect kind, or an unsupported
control (for example `--loop` with an external endpoint whose capabilities say `loop: false`) is
refused before any file or job is created.

## Learned local route

`orvlet sound generate <dir> --route mlx.moss-soundeffect/1 --prompt <text> --duration <s>
--model-dir <dir> --codec-dir <dir> [--python <exe>] [--seed <n>] [--kind <label>] [--id <asset>]`.

- The model runs in a separate Python process supplied by `--python` or `ORVLET_SOUND_PYTHON`
  (must have `mlx-audio`), with the weight directories from `--model-dir`/`ORVLET_SOUND_MODEL_DIR` and
  `--codec-dir`/`ORVLET_SOUND_CODEC_DIR`. Orvlet never downloads weights; the helper starts with
  `HF_HUB_OFFLINE=1`. The helper source is embedded in the CLI, written to `jobs/<job>/helper.py`
  and its SHA-256 is recorded in the job request. It reuses the process-group helper runner of the
  audio command, so `SIGINT`/`SIGTERM` stops the whole group.
- Admission before any process starts: a non-empty prompt of at most 2000 characters, 1 to 20 seconds,
  no `--loop` (the model has no loop control; the route refuses instead of looping on this side),
  not combined with `--endpoint`, both directories present and identified, and the interpreter startable.
  Identity: `--model-dir` must have `config.json` (`moss_tts_delay`, `MossTTSDelayModel`, Qwen3-8B language
  model, 24 kHz) and `model.safetensors.index.json` with 8355492864 parameters; `--codec-dir` must have a
  `moss-audio-tokenizer`/`MossAudioTokenizerModel` 24 kHz `config.json`. This is a structural check of the
  qualified checkpoint, not a cryptographic revision pin: the weight SHA-256 values are still recorded.
  `--python` must be an executable file (or a name on `PATH`). A failed check records no job and writes no
  `jobs/<job>/helper.py`. A python that passes this check but then fails to run is a failed job. The duration control is the model's token
  count, 12.5 tokens per second; the produced length can differ and the asset records its real length.
- The model output (24 kHz) is converted to the project's rate with the windowed-sinc resampler. The
  conversion is recorded in `source.settings` (`modelSampleRate`, `resampledToHz`, `resampled`), together
  with the SHA-256 of the helper, the model weights and the codec weights, the seed and the token count.
  `provenance.model` names the model and its license. Non-finite samples or silence fail the job; a
  failed or canceled job writes a job record and no asset.
- The seed is passed to MLX; output is not promised to be byte-identical across machines or versions.
  A generated sound is a model estimate: preview it and listen before use. The asset is stored as a
  non-loopable asset (a clip may still loop only a loopable asset).

## Foreground learned sound session (row2645 mechanism)

The criterion remains unchanged: **A local text-to-sound-effect model produces a short clip from a
text prompt in about a second on a supported Mac and the clip is saved to the project with its
prompt and seed.** Reuse is a latency mechanism, not qualification of that criterion.

`orvlet sound session <project> --model-dir <dir> --codec-dir <dir> --python <exe>
--accept-immutable-models [--idle-s <1..3600>]` explicitly retains one Python model and its cached
`model.audio_tokenizer` in the foreground. No daemon, socket, Main integration or second project
owner exists. The existing `runModelGenerate` job/asset pipeline reloads and saves the project for
one serialized request at a time. No project migration is needed; ordinary one-shot generate stays
available. Use one writer per project as with other sound commands.

Each job retains `session-identity.json` with the full input digest manifest.

Input is UTF-8 JSONL, at most 8192 bytes per line and 32 buffered requests. Each object is exactly
`{id, prompt, duration, seed}` with optional `kind`: id matches the existing asset id pattern,
prompt is nonempty and at most 2000 characters, duration is finite 1..20 seconds, seed is a safe
nonnegative integer. Unknown fields, malformed/truncated lines, overflow or duplicate asset ids
fail and close the session; no silent defaults or replay. Wait for each `saved` before submitting
another request. Output is JSONL: `ready` (preparation time and identity), then `saved` (request id,
request-to-project-save elapsed time and cold-first-use/reused scope). Generation text goes to
stderr. Failed generation retains the existing failed/canceled job semantics and ends the session.
Preparation is full hashing and lazy model loading, not warmup: first generation remains cold and
is reported separately. A ready signal makes no one-second promise.

Identity contract: the user explicitly agrees not to modify either model directory for the session.
Before ready, snapshot bounded top-level membership (maximum 256 entries per directory), refuse
non-hidden directories/symlinks/special files, fully hash all non-hidden regular files (weights,
configuration, tokenizer and code), and compare device/inode/size/nanosecond mtime/ctime/mode/link
count before and after hashing. Hidden acquisition/cache entries are not model inputs and are not
hashed; their names and types remain membership-checked. Save the full manifest digest, weight
hashes (session aggregate uses `sha256-json-ordered-file-digests/1`, individual digests use
`sha256-basename-newline-bytes/1`), helper hash, session id and Python/MLX/mlx-audio versions in every request's provenance.
Check the same membership and file identities before each request and after inference, before
asset promotion; on any difference fail and close, never reuse the old hashes for changed files.
This is a cooperative immutable-input contract with bounded mutation detection, not a snapshot or
a guarantee against arbitrary concurrent external writes (including writes during hash/load/read).
External writers must stop before starting the session; a new session rehashes everything.

EOF drains already admitted requests then stops the helper; caller abort, SIGINT/SIGTERM, protocol
failure, helper failure, per-request deadline (five minutes), preparation deadline (five minutes),
or idle timeout (default 60 seconds, only between requests) closes admission and stops the owned
process group with TERM then KILL. The helper also watches parent death; stdout is protocol-only.
No warmup generation or hidden retry occurs. Every successful request uses the existing finite,
non-silent output checks, resampling, WAV levels, write-once asset and atomic project save.

## Media tool routes

`orvlet sound generate <dir> --route runner:<id>|local:tool:<id> --prompt <text> --duration <s>
[--loop] [--kind <k>] [--seed <n>] [--id <asset>] [--accept-upload]` runs an audio route of the media
route file (`specs/media-tool-routes.md`, contract `orvlet.media-tool/1`).

- Admission before any job or connection: the route exists and declares `audio`, a prompt of at most
  2000 characters, the duration inside the route's declared limits, not combined with `--endpoint`,
  and for a runner route `--accept-upload` (the prompt and settings leave this Mac; the error names
  the runner identity). A refusal writes no job.
- The request carries `sampleRate` (the project's), `seed`, `loop` and `kind`. The tool must return
  mono 16-bit PCM at the project rate; anything else is a failed job (no resampling or downmix here).
- A runner job is started, followed every 2 s over SSH, downloaded with its size and SHA-256 checked
  (`specs/media-tool-routes.md`, "Runner tool routes"); `SIGINT` (or the caller's abort) cancels it on
  the runner, the job is `canceled` and the command exits 130. The job's `billing` records scope
  "your own runner <identity>; Orvlet bills nothing", estimate 0.
- `loop` is honoured only when the returned audio's seam ratio is at most 3 (the same check as the
  external adapter); otherwise the asset is stored non-loopable with a warning.
- Provenance: `routeId`, `model` (the tool's generator or the route's model), `license` (the route's,
  plus the samples' licences), `runnerIdentity` for a runner route and, when the tool layered CC0
  library samples, `samples` (id, licence, source, SHA-256). `source.settings.toolKind` is the kind
  the tool chose.
- The example tool's `sound` kind is seeded procedural synthesis (rain, wind, hum, room tone, surf;
  impact, whoosh, click, riser, swell) with an optional CC0 library
  (`scripts/media-tools/make_cc0_library.py`, for example Kenney's "Impact Sounds"); ambience loops
  use a circular crossfade. It is not a learned model and says so in its report.

## Level matching on place

`orvlet sound place ... --target-lufs <n>` sets the clip gain to `target - asset integrated LUFS`, rounded to
0.1 dB, so a quiet model effect can sit at a chosen loudness without hand arithmetic. It is refused (exit 1,
nothing written) when combined with `--gain-db`, when the asset is silent or has no recorded loudness, when
the needed gain is outside -60..24 dB, or when the asset peak plus that gain would exceed -1 dBFS. The
target must be between -70 and 0. The computed gain is the clip's ordinary `gainDb`; the project stores no
separate target. This does not change generated audio and does not make a model loop: ambient loops still
come only from the procedural route.

## Loudness

Assets and the export carry BS.1770-4 integrated loudness (`integratedLufs`, K-weighting designed for
the sample rate, 400 ms blocks with 75% overlap, -70 LUFS absolute gate, -10 LU relative gate) and the
maximum momentary loudness, from `packages/shared/src/sound-loudness.ts`. A signal shorter than one
block is one ungated block; silence is `null`. `preview` prints it, `generate` records it per asset, and
`export` writes predicted and measured mix loudness into `timing.json` (`levels.loudness`); the two must
agree within 0.1 LU or the export is refused. True peak and loudness range are not measured, and the
dBFS peak/RMS fields stay.

## Desktop preview

The desktop preview pane renders a file named `sound-project.json` that parses as a sound project as a
read-only sound view (`packages/ui/src/previewPaneSoundContent.tsx`): project name and rate, one lane per
track on a common time axis with clip blocks (fades, loop badge, gain), the asset table (route, kind,
peak, RMS, LUFS, loop seam, provenance), the job list with state and billing scope, and playback. Playback
reads the project's own asset files through the existing media-preview service: each asset has a player,
and "Preview mix" decodes the assets, renders the same pure mixdown as `export` and plays it through an
audio element. The view writes nothing. Editing stays in `orvlet sound`. A file that is not a valid sound
project falls back to the ordinary JSON code view. The pane never starts a model or a network request.

## Project

`sound-project.json` (`orvlet.sound-project`, version 1):

- `sampleRate` (44100 or 48000), mono 16-bit PCM WAV assets only. A WAV at another rate or
  layout is refused; there is no silent resample or downmix.
- `assets[]`: `id`, `file` (under `assets/`), `sha256`, `bytes`, `samples`, `durationSeconds`,
  `peakDbfs`, `rmsDbfs`, `loopable`, `loop` (`seamDeltaRatio`, `crossfadeSeconds`), `source`
  (`route`, `kind`, `prompt`, `seed`, `settings`), `provenance` (route id, model or null, license,
  provider host and declared cost for external assets) and `createdAt`.
- `tracks[]`: `id`, `name`, `gainDb`, `muted`.
- `clips[]`: `id`, `assetId`, `trackId`, `startSeconds`, `durationSeconds`, `assetOffsetSeconds`,
  `loop`, `fadeInSeconds`, `fadeOutSeconds`, `gainDb`.
- `jobs[]`: `id`, `route`, `state` (`running`, `completed`, `failed`, `canceled`), `request`,
  `assetId` (completed only), `error`, `billing` (`scope`, `estimatedCostUsd`,
  `chargedCostUsd` or null, `uploadedBytes`), `requestedAt`, `finishedAt`.

A job is written as `running` before any work and is finished exactly once. A failed or canceled
job leaves no asset, no clip and no substitute clip. An external job that was canceled records
`chargedCostUsd: null` and the note that the provider may have started billing.

### Timeline rules

- A non-looping clip must fit inside its asset: `assetOffsetSeconds + durationSeconds` is at most
  the asset duration. There is no silent stretching or padding.
- `loop: true` needs a `loopable` asset. The asset is repeated from `assetOffsetSeconds`.
- `fadeInSeconds + fadeOutSeconds` is at most `durationSeconds`. Fades are linear gain ramps.
- Every user-supplied id (`--id` for assets and clips, `--track`) must match the id pattern before any file is written; a path-like id is refused. `saveProject` validates the whole project against the schema and the consistency rules before writing, so no command can leave an unloadable project. `place --at` below 0 is refused.
- `startSeconds` is at least 0. `durationSeconds` is above 0 and at most 3600.
- Clip gain, track gain and mute are applied before summing. Overlapping clips sum.

## Loops

Ambience assets are made with a circular crossfade of the tail into the head, so the last sample
continues into the first. `seamDeltaRatio` is the absolute jump between the last and the first
sample divided by the RMS of consecutive-sample differences. A loopable asset needs a ratio of at
most 3. The ratio is recorded and shown by `preview`.

## Preview, timeline and export

- `preview --asset <id>` prints duration, peak and RMS dBFS (measured from the stored file after
  re-hashing it), loop seam and a 48-column envelope.
- `timeline` prints one row per track on a common time axis with fades (`/` and `\`), loops
  (`~`) and clip names, plus the exact timing table.
- `export --out <file.wav>` renders the mix to a 16-bit WAV and writes `<file>.timing.json` and
  `<file>.timeline.svg`. The manifest holds clip timing in seconds and samples, per-clip and mix
  levels predicted from the model, the same levels measured by decoding the written WAV, the
  clipped sample count, the WAV SHA-256, the project file SHA-256 and every asset's provenance.
  Predicted and measured mix peak and RMS agree within 0.05 dB or the export is refused.
  Samples beyond full scale are clamped and counted; a clipped export is refused unless
  `--allow-clip` is given, in which case the count stays in the manifest.
- `verify` reopens the project, checks the schema and timeline rules, re-hashes every asset, and
  with `--export <file.wav>` re-renders and compares the WAV hash with the manifest.

## External contract `orvlet.sound-effects/1`

The adapter targets an endpoint the user names. It is an HTTP contract defined here, not a
vendor API. The endpoint must be `https:` or loopback `http:`.

- `GET <endpoint>/v1/capabilities` returns `{ contract: "orvlet.sound-effects/1",
  maxDurationSeconds, loop, sampleRate, costPerSecondUsd, billingScope }`.
- `POST <endpoint>/v1/generate` with `{ prompt, durationSeconds, loop, seed? }` returns
  `200` with `audio/wav` (mono 16-bit PCM at the project rate) and optional header
  `x-cost-usd`. Any other status, content type or WAV layout is a failed job.

The command requires `--endpoint`, `--prompt`, `--accept-upload` (the prompt text leaves the
machine) and `--max-cost-usd`. The declared estimate (`costPerSecondUsd * durationSeconds`) above
the budget refuses before upload. `--api-key-env NAME` names an environment variable whose value
is sent as a bearer token; the value is never written to the project, logs or manifest. One
request is made; there is no automatic retry. `SIGINT` aborts the request and records a canceled
job.

## Acceptance

Source tests: WAV round trip and rejection, determinism, loop seam, level math, timeline rules,
export predicted-versus-measured agreement, SVG, store atomicity, external adapter against a
loopback endpoint (success, capability refusal, budget refusal, failure, cancel, bad WAV).
Real path: the built `orvlet.cjs` creates a project, generates an effect and an ambient loop,
places them with fades, previews, exports, then a fresh process verifies the reopened project and
the exported file. `tests/fixtures/sound-timeline-cli-row-1567.mjs` is the script.

Learned route: the helper protocol and failure handling are tested with a stub Python helper
(success with resampling, silent output, helper crash, missing directories, loop and out-of-range
refusals, SIGINT). The real model run is `scripts/verify-sound-model-real.mjs`. Desktop: a real
Electron fixture opens a sound project in the preview pane.

Media tool routes: `apps/orvlet-cli/packages/cli/test/sound-tool-route.row1567.test.ts` (runner stand-in
whose ssh runs the local sh; the real tool with a CC0 library; refusal without `--accept-upload`;
placement, export and verify; cancel on the runner) and the `soundcli` step of
`tests/media-tool-routes-container.row1565.test.ts` (a container runner over real SSH).

Not covered: perceptual realism; playback on an output device by a listener (the owner's listening
review); any hosted provider account (re-scoped: the external route is the user's own runner);
true peak and loudness range.

## Executed

- `sound-timeline.row1567.test.ts`: 7/7. Built-CLI fixture: passed (7 steps). `pnpm architecture:check`,
  `pnpm lint` (0 errors) and `pnpm typecheck`: clean.
- Receipt: `docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1567/`.

## Not run

A real hosted provider account; listening review on an output device.
