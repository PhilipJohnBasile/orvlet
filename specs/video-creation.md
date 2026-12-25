# Multi-shot video and audio creation

Ledger row 1518 ("Multi-shot video and audio creation with consented references"). A local,
editable multi-shot video project: timed shots, synchronized sound cues, a revision and remix
history, and explicit reusable-reference consent, rendered and exported through an explicitly
selected provider.

It is a local-first project facility (`specs/standalone-desktop.md`). It makes no network request,
uses no account and uploads nothing. Nothing here advertises a hosted video service: availability
comes only from the provider registry below, and a service that no longer exists, or that the user
has not configured, is simply not in it.

## What the built provider is, and is not

`orvlet-local-synthetic` is an independent, deterministic **synthetic scene renderer** built on the
user's own `ffmpeg`. It renders each shot as a solid-colour scene, composites any consented
reference still image onto it, and synthesizes the project's sound cues as sine tones. It is **not
a generative video model**: prompts are stored with each shot and shown, but the renderer does not
interpret them. Generative text-to-video and image-to-video come from a local video model the user
declared (see "Generative providers"), for example LTX-Video; until one is configured, generation
requests that name it fail visibly rather than falling back.

## Ownership

- Pure rules live in `packages/shared` and do no I/O:
  - `video-project.ts`: the runtime-validated project schema, whole-frame timeline arithmetic and
    validation issues.
  - `video-project-edit.ts`: the operation set (shots, cues, references, provider, visibility), the
    revision log with snapshots, restore and remix.
  - `video-providers.ts`: the provider descriptor, resolver and capability checks, the consent
    evaluator.
- The single owner of project state on disk is the CLI command `orvlet video`
  (`apps/orvlet-cli/packages/cli/src/video-command.ts`, `video-command-render.ts`, `video-store.ts`,
  `video-render.ts`): it loads/saves `<project>/video-project.json`
  with a file lock and atomic private writes, runs `ffmpeg`/`ffprobe` through argument arrays
  (never a shell), writes drafts to `<project>/renders/` and publishes exports atomically.
- The desktop app's **Video projects** tab (Settings → Media) edits and renders the same project
  files by running this command through the Local Host (see "Desktop"); it keeps no second copy.

## Project model

- `fps` is one of 24, 25, 30, 48, 50, 60 (each divides the 48 kHz audio rate, so audio length is an
  exact integer number of samples). Width and height are even, 16 to 3840.
- Durations are stored as whole **frames**. The command accepts seconds and rejects a value that is
  not a whole number of frames. Total length is the exact sum of shot frames; nothing is rounded.
- A shot has an id, a prompt (kept, never interpreted by the synthetic renderer), a `#rrggbb`
  colour, a duration in frames and the ids of references it uses.
- A sound cue belongs to one shot: offset frames from the shot start, duration frames, frequency,
  gain, label. A cue that runs past its shot is a validation error, not silently clipped.
- A reference has a label, kind, the SHA-256 and name of a local still image, a **required**
  licence statement, and a consent record: `granted` or `revoked`, the provider ids it may be used
  with, whether drafts using it may be marked shared, whether the project may be remixed, and the
  grant and revocation times.
- Every change appends a revision (id, parent, time, operation, summary, timeline fingerprint and a
  snapshot of shots and cues). Restoring a revision appends a new revision; history is never
  rewritten. The fingerprint is an identifier of the timeline, not a security hash.
- Draft visibility is `private` or `shared`. `shared` is refused while any referenced still lacks
  shared-draft consent. Revoking a reference forces visibility back to `private`.
- Remix creates a new project from the head or any earlier revision. It records `remixOf` (source
  project and revision) and starts its own revision log. A remix is refused when a referenced still
  does not allow remix.

Related: `specs/media-creation-jobs.md` (row 1565) defines the provider-neutral job contract for
external image, audio, music and video routes. `specs/video-storyboards-row2643.md` (row 2643)
defines story-to-shot planning, last-frame continuity conditioning, shot reordering, and bounded
final clip joining (up to 2 minutes) in Settings → Media → **Storyboard**. This feature does not use
it and sends nothing to any route; a future external video provider would implement both contracts.

## Providers and failure behavior

The registry lists providers with `available`, `unavailable` or `retired` status and capabilities
(max shots, max shot seconds, max total seconds, audio, references, generative). Selection never
substitutes silently:

- Unknown provider id: `unknown-provider`, project data stays editable.
- `retired`: `provider-retired` with the registry's notice; saved projects open and remain editable,
  generation is unavailable, nothing is uploaded elsewhere and no other provider is chosen.
- `unavailable` (for example `ffmpeg` not found): `provider-unavailable` naming what is missing.
- A project exceeding provider limits, or using audio or references the provider does not support:
  `provider-limit` / `provider-no-audio` / `provider-no-references`, listing each issue.

## Generative providers (local video models)

A local video model the user installed and declared as a movie command route
(`specs/movie-projects.md`, "Command routes"; `~/.orvlet/movie-routes/v1/routes.json`, or
`--routes <file>`) with `kind: "local"` and `traits.videoModel: true` is offered as a provider whose
id is the route id. `commandVideoProvider` (`packages/shared/src/video-providers.ts`) describes it
only from what the route declares: generative, at most 16 shots of at most the route's
`maxClipSeconds`, references when the route takes images, and sound (the project's cue mix, made by
Orvlet over the clips). A route naming `Lightricks/LTX-Video*` as its model is labelled the
**LTX-Video provider**. External command routes are never video providers. The provider is
`unavailable` while the route's executable is missing.

Render with a generative provider:

- Every shot needs a prompt; a project with an unprompted shot is refused (`shot-prompt-missing`)
  before any clip is made.
- Each shot is one clip from the route's tool: the shot's prompt, a seed derived from the project and
  shot ids (stable), the project size and frame rate, the shot's length, and, when the provider takes
  references, the shot's first consented reference as the clip's first frame. Consent, provider
  limits and reference hashes are admitted exactly as for the synthetic renderer.
- Clips live in `renders/clips/<key>.mp4`, keyed by route, model, prompt, seed, size, rate, length and
  reference hash, so an edit regenerates only the shots it changed. The render record lists each
  shot's clip, its SHA-256 and whether it was reused.
- The draft conforms each clip to the project size (letterboxed), frame rate and **exact frame count**
  (held on its last frame or cut), concatenates them, mixes the cues and stores the timeline
  fingerprint, so timing, cue onsets and stale-draft defences are the same as the synthetic path.
- `verify` checks a generative draft against its clips instead of shot colours: each shot's first and
  last frame matches its clip (thumbnail PSNR at least 24 dB) at the timeline's frame positions, and
  the frame after each cut matches the next clip. Cue onsets, frame count, size, audio length and
  fingerprint are checked as before.
- The tool runs in its own process group with only `PATH`, `HOME`, `TMPDIR`, `LANG`, `LC_ALL`,
  `USER`, the route's `env` and `passEnv`; cancellation or the route's timeout stops the group and
  keeps no clip or draft.

## Desktop

Settings → Media → **Video projects** (`packages/ui/src/settings/media/MediaVideoTab.tsx`) edits a
project folder inside the active project (default `video/`): the timeline (shots as blocks
proportional to their frames with prompts and references, cues on their shots), adding and editing
shots and cues, references with their licence and consent (providers, shared drafts, remix) and a
Revoke action, the explicit provider choice (the list shows each provider's status and notice; no
provider is chosen automatically), draft visibility, the revision history with Restore, Render,
Export and Verify with each check.

The Local Host owns the calls (`IVideoProjectService`, channel `videoProjects`,
`packages/services/src/video-projects/videoProjectHost.ts`): each call runs this same `orvlet video`
command (the agent CLI the Host already runs, resolved the same way) with an argument array, the
project folder confined to the workspace (after symlinks), `--routes` set to the Host's
`<data>/movie-routes/v1/routes.json` and `--json`, and returns its JSON. The Host's `NODE_OPTIONS` is not passed
to the command (it runs in the project folder, where a loader the Host names would not resolve). The command remains the
single owner of the project file and its lock. A render is a job the window polls; Cancel sends
SIGTERM to the command, which stops the renderer or video tool and keeps nothing. A reference file is
chosen as a project-relative path and copied by the command as before. A remote project is refused on
the Local Host; the remote workspace's own Host (`ownsRemoteWorkspaces`) admits it.

## Consent and revocation

- Rendering and exporting require, for every reference used by a shot: consent `granted`, the
  selected provider id in its provider list, and the file bytes still matching the recorded SHA-256.
- Consent is checked before the renderer starts, again immediately before a finished render is
  committed, and again at export. If it was revoked in between, the partial or finished output is
  deleted, the command exits non-zero and says `stale output discarded`.
- A render record binds the draft file to a revision, timeline fingerprint, provider and the
  references used with their hashes. Export refuses a draft whose revision is no longer the head
  (`stale-render`) and publishes by writing a temporary file beside the destination and renaming it.
- Cancellation (SIGINT/SIGTERM or abort) kills `ffmpeg`, removes partial files and leaves no draft.
- Reference files are read in place and never copied, uploaded or logged. Consent records contain no
  file contents.

## Commands

`orvlet video init|show|providers|shot|cue|ref|visibility|history|restore|remix|render|export|verify`
(`orvlet video --help` is authoritative). `--json` gives machine-readable output.

## Acceptance (gates)

1. A licensed synthetic scene (colour shots, tones, a generated still) keeps exact shot timing and
   audio onset through at least three revisions, a restore, reopen, render and atomic export, verified
   by `ffprobe` frame counts, decoded PCM onset detection and decoded frame colours.
2. Reference revocation (before render, between render and export, and during render) fails visibly and
   leaves no output; an unsupported or retired provider and a project beyond provider limits fail
   visibly with no substitute.
3. No provider id or label that names a discontinued hosted product is available; a saved project
   that names a retired provider opens read/edit-only.
4. Remix history and draft visibility follow the selected consent.

## Executed / Not run

See `docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1518/README.md` for the exact
commands and results of the executed checks and the list of checks not run.

## Not built

- Any provider that uses a hosted service (an owner account is needed; none ships).
- Audio generated by a video model; the sound of a generative render is the cue mix.
- Lip-sync or speech synthesis; sound cues are tones. Translated or dubbed speech tracks.
- Tracking, colour correction and effect editing on existing footage.


## Staged in-context LoRA recipe and alpha mode (row 2641)

`scripts/movie-routes/ltx-video-diffusers.py --two-stage [--ic-lora <file>]` runs stage 1 at half resolution with the
adapter loaded, unloads the adapter, upscales the stage-1 clip and refines it at full resolution (video-to-video,
`--stage2-strength` of the noise schedule). `--alpha-lora <file> --alpha-out <clip.mov>` is the one-stage alpha mode: the
adapter makes a side-by-side clip (colour left, matte right) that is split into a ProRes 4444 clip with a real alpha
channel. The two modes cannot be combined. Verified on LTX-Video 0.9.1 without an adapter; the LTX-2.x adapters are
gated or need the 22B base and have not been run here.
