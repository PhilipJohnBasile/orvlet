# Media creation jobs: local and external routes with recovery (row 1565)

Status: service contract (2026-10-13); Local Host service, desktop routes, Settings → Media panel and the GenerateMedia agent tool (2026-10-17); media tool routes on this Mac, on a runner the user owns and hybrid routes (2026-10-18, `specs/media-tool-routes.md`). Extends `specs/training-and-creation-capabilities.md`, "Capability and job contracts". No hosted provider ships; see "Not built".

## Scope

A reusable, provider-neutral job contract in `packages/services/src/media-creation/` for creating bounded images, audio, music and video artifacts. A job runs on exactly one explicitly selected route:

- **local**: a route that runs on this Mac (the Orvlet Engine image route is the shipped adapter). Local data never leaves the Mac.
- **external**: a route that sends the request to a provider the user explicitly selected. It needs an explicit consent record (below) and returns a provider job identity. The shipped external routes are **runner tool routes**: a machine the user owns, reached over SSH (`specs/media-tool-routes.md`).
- **hybrid**: stage 1 on a local route, whose kept outputs are then uploaded as the input assets of stage 2 on a runner route (`specs/media-tool-routes.md`, "Hybrid routes"). It needs the consent record with upload scope `prompt` and `generatedAssets`.

There is no automatic fallback between routes. A local failure ends the job as `failed`; it never re-submits to an external route.

## Route capabilities

Each route declares `routeId`, `kind`, `provider`, `model`, optional `revision` and `license`, and per modality (`image`, `audio`, `music`, `video`) a capability with `maxDurationSeconds` and optional `minDurationSeconds` (audio/music/video), `maxCount`, and `acceptsInputAssets`. Runner routes add `runnerIdentity`; hybrid routes add `stages` (stage 1 local, stage 2 external). External routes also declare `uploadsInputAssets` and `costUnit` (a label such as `credit`) with `estimatedCostPerRequest`. A request outside the declared modality, duration or count is refused before any submission with `unsupported-modality`, `unsupported-duration` or `unsupported-count`.

## Consent and upload scope

An external request must carry `consent` with `routeId` equal to the selected route, `uploadScope` listing exactly the inputs that leave the Mac (`prompt` and, only when present, `inputAssets`), and `maxCost` (number, route cost unit). Refused with `consent-required`, `consent-route-mismatch`, `upload-scope-mismatch` or `budget-exceeded` otherwise. A local route ignores consent and rejects a request that names provider credentials. Consent and settings are retained on the job.

## Job states

`submitting` (external, before the provider has accepted), `queued`, `running`, `canceling`, `succeeded` (artifact retained locally), `failed`, `canceled`, `timed-out` (provider job still known; the user may refresh or cancel), `interrupted` (local job lost at restart), `submission-unknown` (process ended during `submitting`; the provider may have accepted: the job is never re-submitted automatically and the user is told a duplicate charge is possible).

`succeeded` only after the artifact bytes are written to the owning workspace and the sidecar is written. A provider status of "complete" without a retrievable result is `failed` with `result-unavailable` (never a false completion); an expired result URL before import is `failed` with `result-expired`.

## Durability, identity and recovery

Jobs are one JSON file per job under the service's root directory, written atomically, validated on read; an unreadable file is set aside, never overwritten. A job records `jobId`, `workspaceIdentity` (`workspaceIdentity?.trim() || workspacePath`), `workspacePath`, route, provider job id, retained request settings, consent, state history, and artifact references. Listing is filtered by workspace identity; paths alone never merge remote workspaces.

`idempotencyKey` makes a repeated `submit` return the existing job with `duplicate: true` and no second provider call. After restart `recover()` loads jobs: external `queued`/`running`/`canceling`/`timed-out` jobs keep their provider job id and are reconciled by an explicit `refresh`; `submitting` becomes `submission-unknown`; local `queued`/`running` becomes `interrupted`. There are no hidden retries: a poll, cancel or download is attempted once per explicit call; the optional bounded poll loop only repeats status reads for a job whose provider status is non-terminal and ends in `timed-out`.

## Cancellation

Local: aborts the route's `AbortSignal`; the job becomes `canceled` only when the run settles aborted. External: calls the provider cancel once; `canceled` only when the provider confirms, otherwise the job stays `canceling` with the provider's message, and a refresh can settle it. A terminal job is not changed by cancel.

## Artifacts

The artifact is written through an `ArtifactSink` port to `.orvlet/media/<jobId>/<file>` in the owning workspace together with `<file>.provenance.json` (provider, model, revision, modality, retained settings, consent scope, workspace identity, provider job id, created time, byte length, SHA-256). Remote result URLs are fetched once at import; once retained, their later expiry does not affect the artifact or the job.

## External HTTP adapter

`createHttpJobRoute` implements the external route over a plain JSON-over-HTTP job API (`POST /jobs`, `GET /jobs/{id}`, `DELETE /jobs/{id}`, result download by URL). It sends the `Authorization` header from an injected credential provider and never logs it. Vendor-specific adapters implement the same port; none ships here.

## Local Host service (`IMediaCreationService`, channel `mediaCreation`)

Media jobs belong to workspaces, so the Local Host that owns the workspace owns the job service
(`packages/services/src/media-creation/mediaCreationHost.ts`); Main keeps no job state. The renderer
reaches it through `useWorkspaceServices(...).mediaCreationService` like every other Host service; a
remote workspace's Host answers for its own workspaces. Every call is parsed with the runtime schemas
in `packages/shared/src/media-studio.ts` and refused with a message when malformed.

- `listRoutes({ workspace })` returns each route's capabilities with `available` and, when not, the
  `reason` (for example "No image model is chosen"). Routes are rebuilt on every call, so a model
  chosen or a route file edited meanwhile applies without a restart. The job service keeps a single
  map of jobs; replacing the route list never drops a job, and a running local job keeps the route
  object it started with.
- `submit(request)`, `list({ workspace })`, `get`, `refresh`, `cancel` map onto the contract above.
  `get`/`refresh`/`cancel` take the workspace too and refuse a job whose workspace identity differs.
- Input assets come as workspace-relative paths (at most 4, each at most 25 MB). The Host resolves
  them with `realpath` and refuses any path that leaves the workspace or is not a regular file.
- A request for a workspace whose identity is a remote identity is refused on the Local Host
  (`specs/standalone-desktop.md`): its own Host owns it. That remote Host (`desktop-attached-remote`,
  `ownsRemoteWorkspaces`) admits its remote identities, and the window Host's remote connection
  collection registers its media creation, finishing and video project services.
- Jobs are stored under `<dataRoot>/media-jobs/v1/<jobId>.json`. The first call after the Host starts
  runs `recover()` once, before anything else is answered, so a local job that was running when the
  app quit is reported `interrupted` (no artifact is retained and none is invented) and an external
  job keeps its provider identity for an explicit Refresh.
- The artifact sink writes `<workspace>/.orvlet/media/<jobId>/<file>` through a temporary file and a
  rename, creating folders with mode 0700. It never writes outside `.orvlet/media` of the job's
  workspace.

## Desktop routes

Built on the desktop Local Host only (where an Orvlet Engine exists), all `local`:

| Route id | Modality | What runs | Availability |
| --- | --- | --- | --- |
| `local:orvlet-engine-image` | image (1–4) | The Orvlet Engine image model chosen in Settings → Model library | an image model is chosen and the engine lists it |
| `local:orvlet-engine-speech` | audio (speech, ≤ 120 s) | The engine's Apple speech voice: the request's `voice` setting, else the Read aloud voice (`readAloudEngineVoice`), else the first voice the engine lists | an engine exists; no voice fails the job |
| `local:tool:<id>`, `runner:<id>`, `hybrid:<id>` | as the user's media route file declares (`specs/media-tool-routes.md`) | Local tools, tools on a runner the user owns (external, consent), and hybrids | local: the program exists; runner: the environment exists and still has the declared identity (no connection is made to list) |
| `local:command:<id>` | video (1, ≤ the route's `maxClipSeconds`) | A local video tool the user declared in `<data>/movie-routes/v1/routes.json` with `traits.videoModel: true` (`specs/movie-projects.md`, "Command routes"), for example LTX-Video through `scripts/movie-routes/ltx-video-diffusers.py` | the executable exists and is executable |

- A local engine run whose connection to the engine is refused, reset or closed (the engine process
  ended, for example because the app is quitting and Main stops the engine alongside the Host) ends
  `interrupted` with that reason, like a run the app ended; nothing is retained and nothing is retried.
- The engine image route records the model id the engine lists as its image model when the job is
  submitted, not a name chosen earlier. Settings `size`, `steps` and `seed` pass through.
- A video command route takes `width`, `height`, `fps`, `seed` settings (defaults 512x320, 24 fps,
  seed 0) and the request's `durationSeconds` (default 2). Its first input asset, when the route
  declares `traits.referenceImages`, is the clip's **first frame** (image-to-video); a second input
  asset reaches a `second-reference` argument group (the clip's **last frame** for the example LTX
  tool). The output must be a non-empty file; it is retained as `video/mp4`. A command route that
  declares a `window` makes longer clips as overlapping windows with progress and Retry
  (`specs/video-long-windows.md`, "Desktop").
- Command routes with `kind: "external"` are not offered here: such a tool contacts a service Orvlet
  cannot describe with a consent record. External media routes are `ExternalMediaRoute` adapters
  only (none ships).
- Music runs on a media tool route that declares it (for example ACE-Step 1.5 through
  `scripts/media-tools/orvlet_media_tool.py`); a request for `music` on a route that does not declare
  it is refused `unsupported-modality`.

## Settings → Media (renderer)

`packages/ui/src/settings/media/MediaSection.tsx`, for the active project, with tabs **Create**,
**Finish** (`specs/media-finishing.md`) and **Video projects** (`specs/video-creation.md`). Create
lists routes with availability, lets the user pick one explicitly (there is no automatic choice),
the modality the route supports, prompt, count, duration, seed/size/steps, and for a route that
accepts input assets a workspace-relative reference path. An external route shows its provider,
upload scope and estimated cost and needs the user to confirm both before Submit is enabled. The job
list shows state, history, message, artifacts (path, size, SHA-256), and Cancel/Refresh
where they apply. The list is re-read every 1.5 s only while a job of this project is not terminal.

## GenerateMedia agent tool

`GenerateMedia` (contract `apps/orvlet-cli/packages/contracts/src/tools/generate-media.ts`) asks the
owning Host, over the `interaction/generateMedia` protocol request, to run one job on a **local**
route of this runtime's workspace and waits until it settles (30 min at most). Input: `prompt`,
`modality` (`image`, `audio`, `music`, `video`), optional `route_id` (else the one available local route for the
modality; several or none is a failure that lists them), `count`, `duration_seconds`, `size`,
`seed`, `steps`, `voice` and `reference_path` (a workspace PNG/JPEG read under Read permission and
sent as the first input asset). It writes under `.orvlet/media/<jobId>/` through the Host's sink and
returns the job id, state, route, model and artifact paths. It needs Edit approval like
GenerateImage. External routes are refused: the agent cannot give consent on the user's behalf.
Cancelling the tool cancels the job. The tool is offered only when the Host reports
`mediaGeneration.enabled` in the session runtime preferences (desktop Local Host with an engine).

Successful `GenerateMedia` tool calls stay pinned outside collapsed work history (and remain
visible in "Hide tool calls" reading mode) and render through a dedicated transcript card
(`packages/ui/src/ToolCallBlocks/renderers/generate-media.tsx`): image artifacts render as
clickable workspace-confined thumbnails opening `ImagePreviewDialog` with Copy, Save, and Reveal
actions; audio and music artifacts render inline `<audio controls>` players with Save and Reveal;
and video artifacts render inline `<video controls playsInline>` players with full-screen
`ImagePreviewDialog` playback, Save, and Reveal. All workspace artifact bytes are loaded through
`fileService.readMediaPreview` with `withinRoot` set to the active workspace.

## Verification

Executed and not-run lists are in `docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1565/README.md`
(contract), `docs/parity-workstreams/receipts/ledger-close-20261017/row1565.md` (Host, panel,
tool, real engine job and restart recovery) and
`docs/parity-workstreams/receipts/1565-media-routes-container-20261024/` (local tool routes for every
modality on this Mac, runner routes on a separate container over SSH, and the hybrid route).

## Not built

Hosted vendor adapters (re-scoped 2026-10-18: the external route is a machine the user owns), and
per-model capability discovery beyond what the engine lists and the route file declares.
