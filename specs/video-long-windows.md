# Long single-shot video in overlapping windows (row 1634)

Status: built 2026-10-20 for `orvlet serve` video jobs (`specs/local-video-endpoint.md`) and, the same
day, for the desktop Local Host's media-creation job (`specs/media-creation-jobs.md`): Settings →
Media → Create and the GenerateMedia agent tool (see "Desktop").

## Goal

A local video model makes clips of a bounded length (LTX-Video 0.9.1 through the example tool: at most
97 frames per run). When the user asks for a longer single shot, Orvlet plans it as overlapping
temporal windows, makes one window at a time with the previous window's last frames conditioning the
next, and crossfades the overlap at each seam. Each window is its own model process, so peak memory is
bounded by one window, not by the clip length. A failed window can be retried without making the
earlier windows again.

## Route declaration

A command route (`specs/movie-projects.md`, "Command routes") opts in with:

- `traits.frameConditioning: true`: the tool accepts a previous clip whose last frames condition the
  start of the new clip;
- `window: { frames, step, maxOverlapFrames }`: frames per run, the frame-count rule `step * k + 1`
  (LTX-Video: `step` 8) and the largest overlap the tool takes (default 33);
- a `{frames}` argument (the exact frame count of the run) and a `when: "condition-video"` group
  using `{condition}` (absolute path of the previous window's MP4) and `{condition_frames}`. The group
  is left out for the first window. The file schema refuses a `window` without both.
- Optional `memoryBytes`: the peak memory of one run as the user declared it (see admission).

The example tool `scripts/movie-routes/ltx-video-diffusers.py` takes `--frames N` and
`--condition-video FILE --condition-frames K`: it reads the last K frames of FILE, resizes them to the
run's size and passes them to LTX-Video's frame-conditioning pipeline as one video condition at frame
index 0 with strength 1. K and N must be `8k+1`.

## Tool protocol (optional stderr lines)

- `ORVLET_PROGRESS <step> <steps>` after each denoising step: job progress and the time estimate.
- `ORVLET_STATS {"peakRssBytes":n,"peakMetalDriverBytes":n,…}` once at the end: the process's own
  peak resident memory (`ru_maxrss`) and the largest Metal driver allocation seen at a step
  (`torch.mps.driver_allocated_memory()`). They are the tool's own report, recorded per window.

## Plan (`packages/shared/src/video-window-plan.ts`, pure)

Inputs: total frames T (`round(seconds * fps)`), window frames W, overlap K, blend B, optional step.

- Refused (`invalid_window`): K ≥ W, 2K > W (only neighbouring windows may overlap), B > K, W or K
  not `step * k + 1`. More than 24 windows is `too_long`.
- Windows: n = 1 when T ≤ W, else `1 + ceil((T - W) / (W - K))`. Window i starts at output frame
  `i * (W - K)`, makes W frames (a one-window clip makes the smallest allowed count ≥ T) and, for
  i > 0, is conditioned on the last K frames of window i-1. The last window is cut at T.
- Every output frame comes from exactly one source (`frameSource`): inside the overlap of windows
  i-1 and i, the first K - B frames keep window i-1; the last B frames are crossfades
  `(1 - w) * prev + w * next` with `w = j / (B + 1)`, j = 1…B; after the overlap the frame is window
  i's own. B = 0 is a hard cut at the end of the overlap.
- Defaults on a windowed route: W = the route's `window.frames`, K = `step + 1` (9 for LTX), B = K.
  A request may set `window_frames` (≤ the route's), `overlap_frames` (≤ `maxOverlapFrames`) and
  `blend_frames`.

## Running

- Window i runs with the job's prompt, seed `seed + i`, size and frame rate, `{frames}` = W and, for
  i > 0, the previous window's file. The first window alone gets the job's reference image (first
  frame). Each window is written as `windows/w<i>.partial.mp4` and renamed to `w<i>.mp4` only when
  the tool exits 0 and wrote a non-empty file; its SHA-256, run time, attempt count and reported
  memory are recorded on the job.
- Before every window, memory is admitted (`specs/local-video-endpoint.md`, "Admission").
- Composition (`apps/orvlet-cli/packages/cli/src/video-jobs/compose-windows.ts`) decodes each window
  with FFmpeg to RGB frames in order, holds only the frames of the current overlap, writes every
  output frame per the plan to one FFmpeg H.264 encoder (CRF 12, yuv420p) and renames
  `video.mp4.partial` to `video.mp4`. It refuses windows of different sizes, a window with fewer
  frames than the plan needs and a frame count that does not match the plan. A one-window job goes
  through the same path (cut to exactly T frames).
- Retry (`POST /v1/videos/{id}/retry`, a failed job only) keeps every window whose file still has its
  recorded SHA-256 and makes only the others. A job interrupted by a server stop keeps its finished
  windows and is retried the same way. Cancel keeps finished windows too.
- There is no automatic retry: a failed window fails the job with the tool's last stderr lines.

## Desktop (Local Host media job, Settings → Media, GenerateMedia)

- A `local:command:<id>` media route whose command route declares a window (and
  `traits.frameConditioning`) always runs through the plan, also for a clip that fits one window
  (one window cut to the requested frames, so the tool always gets `{frames}`). Its video capability
  is offered up to the plan limit (24 windows of the default overlap at 24 fps, at most 120 s)
  instead of `maxClipSeconds`.
- The request's settings `windowFrames`, `overlapFrames` and `blendFrames` (Settings → Media → Create
  has a **Crossfade frames** field; 0 is a hard cut) take the same defaults and bounds as above; a
  value outside its bounds fails the job with the reason instead of being replaced.
- Windows are made one at a time exactly as in "Running" (seed `seed + i`, the reference image for
  the first window only, the previous window's file as `{condition}`), into
  `<dataRoot>/media-jobs/v1/windows/<jobId>/` (0700) with `windows.json` recording each finished
  window's SHA-256, seconds and attempt count. Composition is the same `composeWindows`
  (`@orvlet/shared/video-window-compose`, shared with `orvlet serve`); the composed MP4 is the job's
  artifact in `.orvlet/media/<jobId>/`, and its provenance records the plan and every window.
- The job record carries `progress`: percent, `estimatedSecondsRemaining` (time per window made so
  far in this attempt × windows left), the current step (the tool's `ORVLET_PROGRESS` lines) and
  `windows` (the plan and each window's status `pending|running|done|failed`, frames, start frame,
  conditioning frames, seed, attempts, seconds, SHA-256, `kept`, error). The service writes it at
  most every 500 ms, at once when a window changes state, and the final report; it never adds
  history entries or replaces the job's message.
- **Retry** (`IMediaCreationService.retry`, shown in the job list for a failed, interrupted or
  canceled job of a windowed route) runs the job again with its recorded prompt and settings: a
  window whose file still has its recorded SHA-256 is kept (`kept: true`) and only the others are
  made; the job keeps its id, gains `retries` and its history continues (`failed → queued → running
  → succeeded`). A different plan (other settings) makes every window again. The kept windows are
  removed when the job succeeds. A route that is not windowed is not retryable; nothing retries by
  itself.
- Settings → Media → Create shows, under each such job: "Plan: N windows of W frames, overlap K,
  crossfade B (T frames at F fps)" (`data-window-count`), the percent with "x of N windows done" and
  the estimate while running, a progress bar, and one line per window (frames, which window it
  continues from, seed, state, time, attempts, error). The GenerateMedia result's message ends with
  "Made as N overlapping windows of W frames (overlap K, crossfade B), T frames at F fps."

## What is shown

The job's `orvlet` object carries the plan (window frames, overlap, blend, window count), each window
(status, frames, start frame, seed, attempts, SHA-256, seconds, reported memory, error), progress
0–100 and `estimatedSecondsRemaining` (time per window made so far in this attempt × windows left).

## Not built

- A windowed plan in movie or video projects (their shots still make one clip each).
- Latent-space (pre-decode) blending: seams are crossfaded on decoded frames.
- Any measurement of perceived seam quality beyond the frame-level checks below.

## Verification

- `tests/serve-local-videos.row1630-1634.test.ts` (built CLI bundle, isolated home, a stub tool that
  writes solid-colour windows with FFmpeg): the plan arithmetic and refusals; a three-window job's
  output frame count and every frame's colour against the plan (own window, kept previous window,
  crossfade weights) for B = K and for B = 0 (hard cut); the condition argument names the previous
  window and is absent for the first; a failed middle window fails the job, and a retry makes only
  the missing windows (the first window's file is unchanged); restart recovery.
- With `ORVLET_LTX_PYTHON` and `ORVLET_LTX_MODEL` the same file runs LTX-Video 0.9.1 for a
  three-window clip (receipt `docs/parity-workstreams/receipts/1630-1634-local-videos-20261020/`).
- Desktop: `tests/media-video-windows-host.row1634.test.ts` (the Local Host media service with a stub
  tool: plan, progress, every composed frame against the plan, a failed middle window, Retry making
  only windows 2 and 3 from the kept first window, hard cut, one-window clip, refused plan,
  GenerateMedia's message) and `packages/ui/test/mediaVideoWindows.row1634.test.tsx` (the job list).
  Real app: `tests/fixtures/media-video-windows-real-app.row1634.mjs` (isolated Electron, LTX-Video
  0.9.1 under a no-network sandbox, Settings → Media → Create, an injected failure of the middle
  window, Retry; receipt `docs/parity-workstreams/receipts/1634-desktop-windows-20261020/`).
