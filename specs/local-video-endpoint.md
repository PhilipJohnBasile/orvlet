# OpenAI-compatible local `/v1/videos` (row 1630)

Status: built 2026-10-20 on the headless Host API server `orvlet serve` (`specs/headless-server.md`)
and, the same day, on the Orvlet Engine's own port, where a request is handed to the desktop Local
Host's media-creation job of the API key's project (see "Engine port").

## Goal

Any OpenAI-compatible client on this Mac can make short videos with the user's own local video model:
create a job, poll it, download the MP4, cancel or delete it. Jobs run through a local video-model
command route the user declared (`specs/movie-projects.md`, "Command routes"; for example LTX-Video
through `scripts/movie-routes/ltx-video-diffusers.py`). Nothing is sent to a hosted service, nothing
is downloaded, and a request with no local video model fails with a clear error.

## Ownership

- `ServeVideoJobs` (`apps/orvlet-cli/packages/cli/src/video-jobs/video-jobs.ts`) is the single owner
  of video job state in the `orvlet serve` process: one folder per job under
  `~/.orvlet/cli/serve/videos/<id>/` (0700) with `job.json` (0600, written atomically), `windows/`,
  the optional `reference.png|jpg` and, once completed, `video.mp4`.
- The routes come from `~/.orvlet/movie-routes/v1/routes.json`, re-read on every request; only
  `kind: "local"` routes with `traits.videoModel` are video models. External command routes are
  never used here (they contact a service Orvlet cannot describe).
- The HTTP routes (`video-jobs/videos-http.ts`) are served by the same loopback listener, Host/Origin
  checks and bearer tokens as the rest of the API. The model id of a request is the route id.

## Routes

| Method and path | Role (linked user permission) | Result |
| --- | --- | --- |
| `POST /v1/videos` | start (`runs.start`) | the new video object, `status: "queued"` |
| `GET /v1/videos` | view (`runs.view`) | `{object: "list", data, has_more: false, first_id, last_id}` |
| `GET /v1/videos/{id}` | view | the video object; `openai-poll-after-ms: 1000` while queued or in progress |
| `GET /v1/videos/{id}/content` | view | `video/mp4` bytes (`variant=video` only); 409 `video_not_ready` before completion |
| `DELETE /v1/videos/{id}` | start | cancels when running, removes the folder: `{id, object: "video.deleted", deleted: true}` |
| `POST /v1/videos/{id}/cancel` | start | Orvlet: stops a queued or running job |
| `POST /v1/videos/{id}/retry` | start | Orvlet: re-queues a failed job (`specs/video-long-windows.md`) |

- Create accepts `application/json` or `multipart/form-data` (OpenAI's SDKs send a form). Fields:
  `prompt` (required, at most 4,000 characters), `model` (a route id; optional when exactly one local
  video model is declared), `seconds` (number or numeric string, > 0 and ≤ 120; default 4), `size`
  (`WxH`, even sides 64–1920; default `512x320`), `input_reference` (a PNG or JPEG file part, the
  first frame; refused unless the route declares `traits.referenceImages`; a URL is never fetched)
  and Orvlet's `seed`, `fps` (8–60, default 24), `window_frames`, `overlap_frames`, `blend_frames`.
  Unknown fields are refused. The body is at most 16 MiB.
- The video object has OpenAI's fields (`id` `video_<32 hex>`, `object: "video"`, `model`, `status`
  `queued|in_progress|completed|failed`, `progress` 0–100, `created_at`, `completed_at`, `expires_at:
  null`, `prompt`, `seconds` (the exact length, frames ÷ fps), `size` as requested, `error`) and an
  `orvlet` object: route, fps, seed, total frames, the window plan and windows, memory admission,
  `estimatedSecondsRemaining`, attempt and the output's SHA-256, bytes and frames. The tool may make a
  smaller picture than `size` (LTX: long side 512, multiples of 32); the MP4 has the tool's size.
- OpenAI has no `cancelled` status: a cancelled job is `failed` with `error.code: "cancelled"`.
- Errors are `{error: {code, message, type, param: null}}`: 400 `no_local_video_model` (with the
  route-file path), `model_not_found` (listing the installed ids), `too_long` (a route without a
  window asked for more than its `maxClipSeconds`), `invalid_*`, `reference_not_supported`; 401/403
  as for the rest of the API; 404 `not_found`; 409 `video_not_ready` / `not_retryable`; 413
  `payload_too_large`; 507 `insufficient_memory`.

## Admission

- Required memory: the route's declared `memoryBytes`, else the largest peak the tool reported for
  that route so far (`peakRssBytes + peakMetalDriverBytes`, kept in `videos/route-memory.json`),
  else unknown. The job records which (`declared`, `measured`, `unknown`).
- At create, a known requirement larger than this Mac's physical memory is refused (507).
- Before every window the available memory is measured (`vm_stat`: free, inactive, speculative and
  purgeable pages) and a known requirement larger than that fails the job with 507-style
  `insufficient_memory` and both numbers. It is not queued behind other programs and not retried;
  the user may retry.

## Running

- One job runs at a time, in creation order; the others wait `queued`. Each window or clip runs the
  route's executable with an argument array in its own process group, with only `PATH`, `HOME`,
  `TMPDIR`, `LANG`, `LC_ALL`, `USER`, the route's `env` and `passEnv`, and the route's timeout. Cancel,
  delete and server shutdown stop the group (SIGTERM, then SIGKILL after 5 s).
- Progress and the estimate come from the tool's `ORVLET_PROGRESS` lines; without them progress moves
  per window. Long clips use windows (`specs/video-long-windows.md`); a route without a window makes
  one clip.
- A job that was queued or running when the server stopped is `failed` with `interrupted` at the next
  start; its finished windows are kept for a retry.

## Engine port (desktop: Engine → Main → Local Host)

In the desktop app the same OpenAI-shaped routes are on the Orvlet Engine's port (the key gateway,
`specs/orvlet-engine-api-keys.md`, and the loopback API behind it). The engine makes no video and
keeps no video state: the desktop Local Host's media-creation job (`specs/media-creation-jobs.md`) of
the key's project is the single owner, exactly as if the user had submitted it in Settings → Media →
Create, and long clips use its windows (`specs/video-long-windows.md`, "Desktop").

- **Who may ask.** Only a named API key with the new **`media`** scope ("Videos made by a project's
  media jobs (/v1/videos)" in Settings → Engine API → API keys), which must be bound to a local
  project when it is created (the same binding as `mcp`; a remote project cannot be bound). The key
  gateway checks the scope per route shape (`/v1/videos`, `/v1/videos/{id}`, `/{id}/content`,
  `/{id}/cancel`, `/{id}/retry`; ids are `video_<32 hex>`) and names the key to the loopback API with
  the in-process gateway secret (`X-Orvlet-Api-Key-Id`); a request without a verified key id (Orvlet's
  own loopback token, the LAN key, an agent key) is refused 403, so no project is ever guessed. Videos
  are not offered over the LAN gateway.
- **Relay.** The engine (`EngineAPIVideoBroker`) sends `event apiVideos {id: "av_<24 hex>", op: "http",
  keyId, method, path, contentType, body (base64, at most 4 MiB)}` and waits at most 90 s for
  `apiVideosResult {id, status, json | file, filename}`; a client that hangs up sends `op: "cancel"`
  and nothing is answered. JSON bodies are passed back as Main wrote them (Main keeps them under
  48 KiB of control line). A `file` answer must be the resolved path of a regular `.mp4` inside a
  `.orvlet/media/` folder; anything else (a symbolic link out, a missing file) is 404, and the engine
  streams it with `Content-Disposition: attachment; filename="<id>.mp4"`.
- **Main** (`orvletEngineApiVideos.ts`) checks the key (`media`, unexpired, a bound project; 403
  otherwise), at most 120 requests a minute per key (429), parses the request exactly like `orvlet
  serve` (JSON or multipart; the same fields, bounds and unknown-field refusal; `input_reference` is
  refused with `reference_not_supported` because the media job takes references only from project
  files) and asks the ready main windows in focus order (`ApiVideoRequest`), up to 60 s each. A window
  that does not have the bound project open answers `not-here` and the next is asked; when none has it
  open the answer is 503 `project_not_open` ("Open <project> in Orvlet …"); no answer in time is 504.
  Main keeps no job state.
- **Window** (`ApiVideoHost`, `runApiVideoRequest`): create picks the project's available local video
  route (the request's `model` is a route id, `local:command:<id>` or the route's model name; one
  route is chosen when `model` is absent and only one exists; otherwise 400 `no_local_video_model` or
  `model_not_found` listing them) and submits a `video` job with `durationSeconds = seconds` (default
  4), `width`/`height` from `size` (default 512x320) and `fps`, `seed`, `windowFrames`,
  `overlapFrames`, `blendFrames`. `get`, `list` (video jobs of the project), `cancel` and `retry` call
  the same service. The video id is `video_` + the job id without dashes.
- **The video object** is built from the job record: `status` `queued` (queued, submitting),
  `in_progress` (running, canceling), `completed` (succeeded) or `failed` (failed, canceled with
  `error.code: "cancelled"`, interrupted); `progress` from the job's progress (100 when completed);
  `seconds` the requested length; `size` the requested size; `orvlet` with the job id, route, state,
  estimate, step, the window plan and windows, and the artifacts (path, bytes, SHA-256). Content is
  the job's MP4 artifact (409 `video_not_ready` before it succeeded). `DELETE` is refused (400
  `not_supported`): the clip is a file of the project.

## Not built

- `input_reference` on the engine port (use a project file in Settings → Media, or `orvlet serve`).
- `DELETE` on the engine port (the clip stays a project file).
- OpenAI's remix, edits, extensions, characters and thumbnail/spritesheet variants; `expires_at`.
- Audio in the generated clip.

## Verification

- Engine port: `EngineAPIVideosRow1630Tests.swift` (route shapes and the `media` scope, the relay event
  and Main's JSON answer, refusals before Main is asked, the clip streamed only from a project's
  `.orvlet/media/` and never through a link out, late answers ignored);
  `packages/ui/test/apiVideoHost.row1630.test.tsx` (the relayed request through Main's
  `OrvletEngineApiVideos` to a window's runner on a real Local Host media service with a stub windowed
  tool: create, poll to completed with the window plan, list, content as the project file, cancel,
  retry refusal, and the 403/404/400/503/504 refusals). Real app:
  `tests/fixtures/engine-videos-real-app.row1630.mjs` (isolated Electron; an API key with the `media`
  scope created in Settings; OpenAI's Python SDK against the engine's key port; LTX-Video 0.9.1 under a
  no-network sandbox; receipt `docs/parity-workstreams/receipts/1630-engine-videos-20261020/`).

- `tests/serve-local-videos.row1630-1634.test.ts` (built CLI bundle, isolated home, stub video tool):
  no model and unknown model errors before any process starts; auth and roles; JSON and multipart
  create; poll, progress and the estimate; content download matches the recorded SHA-256 and 409
  before completion; cancel of a running and of a queued job, a second job then runs; delete removes
  the folder; restart marks a running job `interrupted`.
- With `ORVLET_LTX_PYTHON` (a Python with diffusers, torch and imageio) and `ORVLET_LTX_MODEL` (a local
  LTX-Video 0.9.1 folder), the same file runs the real model and, when that Python has the `openai`
  package, drives create/poll/download with OpenAI's Python SDK. Receipts:
  `docs/parity-workstreams/receipts/1630-1634-local-videos-20261020/`.

## Managed Offline LTX-Video Worker Wrapper (row 2922)

The media services package ships a managed offline local video worker in `packages/services/src/media/ltxVideoWorker.ts`
and `packages/services/src/media/orvlet_video_worker.py` (invoked with `python -I` and no shell):

- **Offline Isolation**: Clears proxy environment variables and `NODE_OPTIONS`, enforces `HF_HUB_OFFLINE=1`,
  `TRANSFORMERS_OFFLINE=1`, `DIFFUSERS_OFFLINE=1`, `HF_HUB_DISABLE_TELEMETRY=1`, installs a `sys.addaudithook` +
  `ipaddress` loopback-only socket guard rejecting non-loopback `socket.connect` / `socket.getaddrinfo`, and loads
  `diffusers.LTXPipeline` (or `LTXImageToVideoPipeline` with an optional reference image) strictly with `local_files_only=True`.
- **Pre-Inference Validation & Atomic Output**: Validates `width`/`height` (divisible by `32`), `numFrames` (`>= 9` and
  `(numFrames - 1) % 8 == 0`), `fps` (`[1, 60]`), `steps`, `guidanceScale`, checkpoint `model_index.json` presence, and
  `realpath` symlink containment before loading heavy PyTorch/diffusers imports. Writes MP4 output atomically via a
  staging path and removes partial artifacts on failure or cancellation.
- **Structured JSONL Progress**: Emits newline-delimited JSON progress records (`validated`, `loading`, `progress`,
  `done`, `error`) to `stdout` so the TypeScript adapter forwards step progress, respects `AbortSignal`, and verifies
  final MP4 integrity and SHA-256 metadata.
