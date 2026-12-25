# Long movie projects

Parity ledger row 1570 ("Long movie projects with editable shots and continuity"). A movie project
is an editable script, scenes, an ordered list of bounded shots, continuity references, per-shot
captions and an optional soundtrack, stored as plain files in the task's project folder. Shots come
from imported clips or from a selected generator route. A shot can be regenerated or replaced
alone; every other shot, the timeline, the references, the captions and the soundtrack stay as they
were. The movie is exported by the local `ffmpeg` into one reproducible file.

A movie is a **composition of bounded clips**. Its total length may exceed what any one generator
route can make in one clip. Orvlet never states or implies that a model generated an uninterrupted
film, that it understood unsampled content, or that continuity was achieved: continuity features
are explicit references, checks and warnings (see "Continuity").

## Owners and boundaries

- Pure model, limits, validation, timeline, captions, continuity warnings and the export plan:
  `@orvlet/shared/movie-project` (`packages/shared/src/movie-project.ts`). No I/O.
- Files, `ffprobe`/`ffmpeg`, generator routes and export:
  `packages/services/src/movie-projects/`. It runs on the Local Host that owns the workspace and is
  added to `IArtifactService` by `withMovieProjects` (optional methods, like design systems). A task
  must belong to the workspace; the task-window read-only lease allowlist is not widened, so every
  movie call stays refused in task windows.
- Interface: the design canvas "Movie" row (`packages/ui/src/design-canvas/MovieProjectBar.tsx`).
- No telemetry, no network. Importing and exporting never contact a service. Generation only runs on
  routes the user selects; the only route shipped is local.

## Files

Everything is inside `<project>/movies/<movieId>/`:

- `movie.json`: the project (schema 1, validated with zod on every read; a file that fails
  validation is reported and never rewritten).
- `references/<id>.<ext>`: copies of imported reference images/text (the source is only read).
- `shots/<shotId>/<revisionId>.mp4`: one file per revision. Revisions are never edited or deleted.
- `soundtrack/<sha256-12>.<ext>`: copy of the imported soundtrack.
- `exports/<movieId>-<timelineHash12>.mp4`, `.srt` and `.report.json`.

Writes are atomic (temp file then rename). `movie.json` carries a `rev` counter that increments on
every change; an edit that names a stale `expectedRev` is refused so a second window cannot silently
overwrite the first.

## Model

- `output`: `width`, `height` (even, 64..3840), `fps` (1..120) of the exported movie.
- `script`: free text, at most 100,000 characters.
- `scenes`: at most 50, each with `title`, `summary` and an ordered list of shots (at most 40 per
  scene, 400 per movie).
- A **shot** has `title`, `prompt`, `durationSeconds` (0.5..60), `caption` (optional, at most 300
  characters), `referenceIds`, `revisions` and `activeRevisionId`. Creating a shot may include its
  caption; it follows the same validation as a later caption update (blank is omitted, more than 300
  characters is refused). A shot without a ready active revision is a **gap**.
- A **revision** is either `imported` (original file name and SHA-256 recorded) or `generated`
  (route id and label, prompt, seed, reference ids with the SHA-256 each had, parameters). Both
  record the `ffprobe` result of the stored file: width, height, fps, duration, whether it has audio.
  A failed attempt is stored on the shot as `lastFailure` (reason, route, time); the previous active
  revision stays active.
- A **reference** has an id, a name, a kind (`character`, `place`, `style`, `other`), the stored
  file (image or UTF-8 text note), its SHA-256 and a short note.
- `soundtrack`: optional stored audio file with its SHA-256 and duration.

## Timeline

Shots play in scene order, back to back. Each shot's slot is its planned `durationSeconds` rounded to whole output frames (the export total
is the sum of the rounded slots over the frame rate, within half a frame per shot of the planned
total): the active clip is **trimmed** to the slot when longer and **held on its last frame** when shorter
(reported as `padded`). A clip whose frame rate differs from the output is **conformed** with the
`fps` filter and a clip whose size differs is scaled to fit and padded with black bars; both are
named in the export plan per shot. The audio of a shot is its clip's audio (resampled to 48 kHz
stereo), or silence when the clip has none, and is mixed under the soundtrack at the soundtrack's
chosen gain. The soundtrack is trimmed to the movie length and never changes the stored file.

The derived timeline gives each shot its start and end seconds and each scene its range, the total
duration, whether the movie exceeds the longest clip any available route can generate
(`exceedsSingleClip`), the counts of ready shots and gaps, and a SHA-256 **timeline hash** over the
ordered ready clips' hashes, slots, caption text, output settings and soundtrack hash.

## Generator routes

A route declares `id`, `label`, `kind` (`local` or `external`), `maxClipSeconds`, and `available()`
with a reason when it is not. A shot longer than the route's limit is refused with the limit and the
advice to split it into shots; the movie itself has no such limit.
The limit also binds the result: a route that returns a clip more than 0.5 s longer than its
`maxClipSeconds` (a tool that ignored the requested length) records a failure and keeps no revision.

Shipped routes: **`procedural-slate`** and **`engine-image-stills`** (a desktop Local Host with an
Orvlet Engine only). `engine-image-stills` is a real local generative route: it asks the engine, over
its loopback endpoint and token, for `ceil(duration/2)` stills (1 to 4, seeds `seed`, `seed+1`, ...)
from the image model chosen in Settings, Model library, Use for images (specs/orvlet-engine-images.md);
stills are made at about 512 px on the long side (multiples of 16) and ffmpeg gives each a slow,
deterministic push-in, concatenated to the movie's size and frame rate. Maximum clip 8 s. Limits it
states: it is image generation with camera motion, not a video model (no object motion, no audio),
and reference images do not condition it (the chosen family may not edit), so reference continuity for
it is the hash staleness and drift advice only. With no image model chosen, or no engine, it is
unavailable with that reason. Nothing is downloaded and no request leaves the Mac.

**`procedural-slate`**, local: it renders a deterministic synthetic clip
with `ffmpeg` (a colour field derived from the prompt and seed, the first reference image overlaid
when the shot has one, and a seed-derived tone). It is a stand-in that exercises the whole authoring,
revision and export path. It is **not a generative model**, and the interface says so. A reference
that is missing or changed since a revision was generated is a failure or a warning (see below),
never silently ignored.

### Command routes (video models and external tools)

Orvlet ships no video model and no provider client. A **command route** lets the user select one
they installed: `<data>/movie-routes/v1/routes.json` (read on every call; a bad file is reported in
the Movie row as `routeConfigProblem`, offers no custom routes and is never rewritten):

```json
{ "schema": 1, "routes": [{
  "id": "ltx-video-local", "label": "LTX-Video 2B (local)", "kind": "local",
  "executable": "/abs/path/to/venv/bin/python",
  "args": ["/abs/path/ltx-video-diffusers.py", "--model=/abs/model", "--prompt={prompt}", "--seed={seed}",
           "--duration={duration}", "--width={width}", "--height={height}", "--fps={fps}", "--out={out}",
           { "when": "reference", "args": ["--image={reference}"] }],
  "maxClipSeconds": 4, "timeoutSeconds": 1800, "model": "Lightricks/LTX-Video-0.9.1",
  "traits": { "videoModel": true, "referenceImages": true, "audio": false },
  "env": { "HF_HUB_OFFLINE": "1" }, "passEnv": []
}]}
```

- `kind` is `local` (the tool stays on this Mac) or `external` (the tool may contact a service; the
  interface says so). The kind and `traits` are what the user declares, not something Orvlet measures.
- Each argument is one argv element (no shell). Placeholders: `{prompt}`, `{seed}`, `{duration}`,
  `{width}`, `{height}`, `{fps}`, `{out}` (an absolute `.mp4` path Orvlet then verifies) and, only in a
  `when: "reference"` group, `{reference}` (the first image reference of the shot, absolute). A
  `when: "second-reference"` group fills `{reference}` with the second image reference and is left
  out when there is none; a tool may treat it as the clip's last frame (the example tool's
  `--last-image`). The schema and argument rules live in `packages/shared/src/movie-command-routes.ts`,
  shared by movie projects, media creation jobs and `orvlet video`.
  Unknown keys, relative executables, repeated or built-in ids are refused. The prompt is free text, so
  any argument that **starts with** `{prompt}` (alone or followed by other text such as `{prompt}{seed}` or `{prompt}.txt`) is refused unless it follows a literal `--`
  element: a prompt beginning with `-` could otherwise be read as an option by the tool. Bind it inside
  one element (`--prompt={prompt}`) instead. Every other placeholder is a number or an absolute path.
- The tool runs in its own process group in an empty temporary folder with only `PATH`, `HOME`,
  `TMPDIR`, `LANG`, `LC_ALL`, `USER`, the file's `env` values and the variables named in `passEnv`
  (names only; values come from Orvlet's own environment, are never stored or logged). A provider key
  is therefore the owner's to export and name; none is shipped.
- Orvlet accepts the file only if `ffprobe` finds a video stream with a duration; anything else
  (non-zero exit, no file, garbage, timeout) is a shot failure with the tool's last stderr lines, the
  temporary file is removed and the earlier revision stays active. The route's clip is conformed on
  export like any imported clip (trim, hold, fps, scale).
- Running a command route executes a program the user configured, on the user's own Generate click.
  The agent has no movie method and task windows stay read-only, so no model request can start it.
- `scripts/movie-routes/ltx-video-diffusers.py` is an example tool (Lightricks LTX-Video through
  `diffusers` on the Mac's GPU, text-to-video, or image-to-video when a reference is attached). It is
  not part of Orvlet's runtime; Orvlet installs no package and downloads no model.

### Media tool routes (this Mac or a runner the user owns)

Every route of the media route file (`specs/media-tool-routes.md`) that declares `video` is also a
movie generator route, read on every call: `tool-<id>` (a tool on this Mac, kind `local`) and
`runner-<id>` (a tool on a runner the user owns, kind `external`; its note names the runner identity
and what is uploaded). `maxClipSeconds` is the route's `maxDurationSeconds`; traits are
`videoModel: true`, `referenceImages` from `acceptsInputAssets`, `audio: false`.

- A shot request becomes `orvlet.media-tool/1` with the shot's prompt, duration, size, fps and seed;
  when the route accepts input assets, the shot's first two image references are its inputs (the
  example tool uses the first as the clip's starting image).
- A runner shot starts the job over SSH, reads its status every 3 s, downloads the clip with its size
  and SHA-256 checked and writes it to the shot's revision path; ffprobe then verifies it like any
  command route. A runner failure (tool exit, wrong output, removed folder, changed identity) is the
  shot's `lastFailure`; the earlier revision stays active.
- Cancel (the shot's job) cancels the job on the runner (TERM, then KILL) before the shot reports
  `cancelled: true`; when the runner does not confirm, the shot fails with that reason. A shot whose
  app quits mid-run leaves the runner job running; it is not adopted on restart.
- Availability reads only the runner environment file and identity (no connection).

## Cancellation

Generation, narration and export take an optional `jobId` (letters, digits, `.`, `_`, `-`, at most 64;
a repeat of a running id is refused). `cancelMovieOperation({ movieId, jobId? })` aborts that job, or
every running job of the movie, and reports how many it stopped. Effects: `ffmpeg` and command-route
processes receive SIGTERM (then SIGKILL after 5 s, to the whole process group for command routes);
the engine image request is aborted; the temporary file is deleted. A cancelled generation or
narration is **not** a failure: no `lastFailure`, the earlier revision (or narration) stays, and the
outcome carries `cancelled: true`. A cancelled export rejects with "Cancelled." and keeps neither a
partial video nor a report; a cancelled or failed export also removes the `.srt` it wrote (an SRT that
existed before the export is kept). The Movie row shows **Cancel** while a job runs.

## Narration (generated speech)

A shot can carry one spoken line: `narrate { shotId, text (1..1000 chars), voice?, model? }`. On a
desktop Local Host the Orvlet Engine renders the text (Apple voice by default, the best-quality
English voice when none is named, or the neural voice the user installed; specs/neural-voice-synthesis.md)
to a WAV stored as `shots/<shotId>/<id>.wav`, recorded on the shot with text, voice, model, SHA-256 and
duration. Export mixes it over the clip's own audio at the start of the shot's slot, cut at the slot
end (`narration-overrun` warns when it is longer); the narration hash is part of the timeline hash.
`clearNarration` removes it from the shot (the file stays). Without an engine the control is disabled.
It is generated speech laid over a shot, **not lip-synced** to any picture.

## Continuity

- A shot's revision records the reference hashes it was generated from. If a reference file's hash
  differs, the shot shows a **stale reference** warning and the export report lists it.
- A reference used by an earlier shot of a scene but absent from a later shot of the same scene
  produces a **possible drift** warning naming both shots. It is advice, not an error.
- Imported clips cannot be conditioned, so a reference attached to an imported shot is only
  metadata and the interface says so.

## Failure handling

- Import: a file that `ffprobe` cannot read as video, a file larger than 2 GiB, a clip longer than
  10 minutes, or one without a video stream is refused with the reason; nothing is stored.
- Generation: a missing reference, a route that is unavailable, a shot over the route limit, a route
  that wrote no playable video, or an `ffmpeg` or tool error becomes `lastFailure` on that shot; the earlier revision stays active; other shots
  are untouched.
- Export refuses when a shot is a gap or failed and no `gapPolicy: "black"` was requested; the
  refusal lists each such shot. With `black`, the slot is black and silent and the report names it.
- Export verifies its own output with `ffprobe`: video stream present, frame size and rate equal the
  settings, and duration within one frame of the timeline total. A mismatch fails the export and
  deletes the partial file.
- `ffmpeg` or `ffprobe` missing is reported as a setup error naming the executable; nothing else is
  affected.

## Reproducible export

The export command is fully derived from the timeline: fixed encoder (`libx264`, `veryfast`, CRF 20,
`yuv420p`, single thread), AAC 48 kHz stereo, `-bitexact`, no metadata, no threads-dependent options.
The same project state therefore produces the same SHA-256 on the same `ffmpeg` build. The report
records the `ffmpeg` version line, the full argument list (paths relative to the movie folder), per
shot conform actions, the timeline hash, the output SHA-256 and the verification result. Exporting
an unchanged timeline again reuses the existing file without re-encoding (`reused: true`).

## Interface

Design canvas, **Movie** row: choose or create a movie; edit the script; add scenes and shots; set
each shot's prompt, duration, caption and references; **Import clip…**, **Generate** with a route
selector (with the route's declared traits), revision picker and **Regenerate**, **Cancel** while a job runs, a narration line
with **Speak**; reference and soundtrack import; a timeline summary
with gaps, conform actions, warnings and failures; **Export movie**. It states the route is a
procedural stand-in when that route is selected.

## Acceptance

Executed results are in the row 1570 receipt
(`docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1570/README.md`).

## Limits

- No video model ships with Orvlet. A real video model runs only through a command route or a media
  tool route the user sets up; receipts record LTX-Video 2B (local command route) and CogVideoX-2b
  (Apache-2.0) on a runner over SSH. Hosted providers are out of scope (re-scoped 2026-10-18: the
  external tool is the user's own machine).
- No lip-sync, and no audio from a video model. Generated audio is the narration above.
- No automatic character consistency: a reference conditions a command route only as the tool uses
  it (the example tool uses it as the first frame). The receipt measures, with an independent image
  model (CLIP) on every sampled frame of several shots, how far a reference-conditioned route keeps a
  character across different prompts compared with the same prompts without the reference; that
  is a measurement of one model, not a guarantee.
- Captions are shot-level text exported as soft `mov_text` subtitles and an `.srt` file; they are not
  burned into the picture.
- Export needs a local `ffmpeg` 7.1 or newer (soundtrack mixing uses `amix normalize=0`) with
  `libx264` and `aac`; Orvlet does not bundle one.
- Reproducibility is per `ffmpeg` build: the report records the version line; a different build may
  encode different bytes for the same timeline.
