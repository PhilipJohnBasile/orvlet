# Video storyboards: story-to-shot planning, last-frame continuity, reordering and clip join (row 2643)

## Goal and acceptance criterion

Ledger row 2643: *"Given a one-paragraph story the app plans a list of shots, generates each shot starting from the last frame of the previous one, and joins them into a single clip of up to two minutes that the user can reorder shots in before the final render."*

This is a local-first creation workflow (`specs/standalone-desktop.md`). It runs on the Local Host that owns the active workspace, never uploads user content to any hosted service, never fabricates neural video generation when only the deterministic FFmpeg renderer is selected, and keeps every artifact inside the owning workspace.

## Ownership and layer boundaries

1. **Pure domain, schemas and planning (`packages/shared/src/video-storyboard.ts`, exported as `@orvlet/shared/video-storyboard` and re-exported from `@orvlet/shared`)**:
   - No I/O, no timers, no child processes.
   - Constants and strict Zod schemas for storyboard records, shot definitions, continuity lineage, final joined clip metadata, and RPC request payloads.
   - Hard duration budget enforcement:
     - `VIDEO_STORYBOARD_MAX_TOTAL_SECONDS = 120` (2:00 cap across all shots).
     - `VIDEO_STORYBOARD_MIN_SHOT_SECONDS = 1`, `VIDEO_STORYBOARD_MAX_SHOT_SECONDS = 30`.
     - `VIDEO_STORYBOARD_MAX_SHOTS = 40`, `VIDEO_STORYBOARD_MAX_STORY_CHARS = 4000`.
   - Story-to-shot planning:
     - `buildStoryboardPlanMessages(story, options)`: prompt contract for an optional local chat model returning strict JSON (`{ title?, shots: [{ title, prompt, durationSeconds, cameraNote, continuityNote }] }`).
     - `parseModelStoryboardPlan(rawText, options)`: strips `<think>` blocks and markdown fences, extracts JSON, validates every field with Zod, and enforces the `<= 120 s` total duration cap. Malformed or over-budget answers return `{ ok: false, reason }` rather than silently inventing fields.
     - `planStoryDeterministic(story, options)`: deterministic local sentence/beat planner that breaks a one-paragraph story into ordered visual shots with camera and continuity notes summing to `<= min(targetDurationSeconds, 120)`. Used directly when no chat model is chosen, or explicitly recorded as fallback (`plannerSource: "deterministic"` with `plannerNote`) if a model answer cannot be validated.
   - Pure editing, reordering and continuity-alignment helpers:
     - `storyboardTotalDurationSeconds`, `formatStoryboardDuration`, `validateStoryboardShots`.
     - `reorderStoryboardShots`, `moveStoryboardShot` (preserves each shot's generated clip/last-frame metadata so users can reorder generated shots before the final clip join render).
     - `isShotContinuityAligned`, `isFinalClipStale` (truthfully reports when a shot's recorded conditioning predecessor differs from its current neighbor or when a final joined clip predates shot edits/reordering).

2. **Host service, persistence and media pipeline (`packages/services/src/video-storyboards/`)**:
   - **Single mutable state owner**: the Local Host service (`IVideoStoryboardService`, channel `ServiceChannels.VideoStoryboards = "videoStoryboards"`). Main keeps no storyboard state.
   - **Workspace ownership & confinement**: workspace identity is `workspaceIdentity?.trim() || workspacePath`. A remote workspace identity is refused by the window's Local Host and admitted only by the remote workspace's own Host (`ownsRemoteWorkspaces: true`). Every file read/write is confined via `realpath` under `<workspace>/.orvlet/storyboards/<storyboardId>/` with `0700` directories and atomic temp-file + `rename` writes (`0600`).
   - **Routes**:
     - Local video model command routes declared by the user in `<data>/movie-routes/v1/routes.json` (`kind: "local"`, `traits.videoModel: true`). Only routes that declare `traits.referenceImages: true` are marked available for storyboard generation, because last-frame conditioning requires passing the previous shot's extracted PNG as the next shot's first-frame reference (`referenceImages: [prevLastFramePath]`). Routes without `traits.referenceImages` are shown as unavailable with an explicit reason rather than silently skipping conditioning.
     - Built-in `orvlet-local-synthetic` route (`LOCAL_SYNTHETIC_STORYBOARD_ROUTE_ID`): explicitly labelled as a local FFmpeg synthetic storyboard renderer (not a generative video model). Available when `ffmpeg` and `ffprobe` are installed. For shot `i > 0`, it honestly reads the previous shot's extracted `last-frame.png` as its opening frame and transitions deterministically into the shot's scene signature so continuity handoff and shot-order join verification are end-to-end testable without requiring external weights.
   - **Sequential shot generation & last-frame extraction (`storyboardMedia.ts`, `videoStoryboardHost.ts`)**:
     - Shots generate one at a time in order (either the full storyboard or a single shot regeneration, optionally cascading downstream).
     - Shot `0` starts with no previous-shot conditioning frame (`conditionedFromShotId: null`, `conditionedFromFramePath: null`, `conditionedFromFrameSha256: null`), unless an explicit workspace-confined `initialFramePath` is given.
     - After shot `i` writes `shots/<shotId>/clip.mp4`, `extractLastFramePng` probes the exact frame count with `ffprobe` and extracts frame `N - 1` via `ffmpeg` (`select=eq(n\,<N-1>)`, `-fps_mode vfr`, `-frames:v 1`) atomically to `shots/<shotId>/last-frame.png` and records its SHA-256.
     - Shot `i + 1` verifies shot `i`'s `last-frame.png` exists and matches its recorded SHA-256, then passes that file path as `referenceImages: [prevLastFramePath]` into the selected route's `generate(...)` request. The resulting shot records exact continuity lineage: `conditionedFromShotId`, `conditionedFromFramePath`, and `conditionedFromFrameSha256`.
   - **Final clip join (`joinStoryboardClips`)**:
     - Enforces `validateStoryboardShots(storyboard.shots)` (`totalDurationSeconds <= 120`) and checks every shot has a ready clip file.
     - Conforms every clip in the **current shot order** (`storyboard.shots`) to `(width, height, fps)` and exact shot frame count (`round(durationSeconds * fps)`), concatenates them via FFmpeg (`concat=n=N:v=1:a=0`), encodes H.264 (`yuv420p`, `+faststart`) into a `.partial.mp4` file, probes the output with `ffprobe` to verify dimensions, frame count and duration `<= 120 s`, and renames atomically to `.orvlet/storyboards/<id>/renders/<renderId>.mp4`.
     - Writes a sidecar `.provenance.json` recording the story, route, joined `shotOrder`, per-shot clip hashes, and continuity lineage.
   - **Cancellation, rollback and cleanup**:
     - At most one active run (`generating` or `joining`) per storyboard at a time; concurrent starts are refused.
     - `cancel` aborts the active `AbortController`, terminates active `ffmpeg` or command-route child process groups, removes every `.partial.mp4` and `.partial.png` file, leaves previously completed shots untouched, rolls back the interrupted shot so no partial clip is marked `ready`, and sets storyboard status to `canceled`.
     - Host shutdown (`disposeAll` / `disposeAllAndWait`) aborts all active storyboard runs and awaits cleanup.

3. **UI (`packages/ui/src/settings/media/MediaStoryboardTab.tsx`, `StoryboardShotRow.tsx`)**:
   - Mounted as the **Storyboard** tab (`data-testid="media-tab-storyboard"`) in **Settings → Media** (`MediaSection.tsx`), using `useWorkspaceServices(...).videoStoryboardService`.
   - Follows `DESIGN.md` strictly: `text-ui-*` typography scale only, semantic surface/text/border tokens for light and dark themes, no uppercase/tracked chrome, existing UI primitives (`Button`, `Input`, `Textarea`, `Select`, `Progress`, `Badge`, `SettingsGroupCard`, `SettingsRow`).
   - Provides:
     - One-paragraph story composer, optional title, target duration (`<= 120 s`), explicit video route selector, optional local chat planner model selector, and **Plan shots** action.
     - Live total duration budget readout (`M:SS / 2:00`) with progress bar and over-budget validation alert.
     - Reorderable shot list supporting HTML5 drag-and-drop AND keyboard-accessible Move up / Move down buttons (plus `Alt+ArrowUp` / `Alt+ArrowDown`), inline prompt and duration editing, per-shot **Regenerate** and **Remove**, and explicit per-shot continuity lineage badges (including a clear notice if reordering changed a shot's predecessor since generation).
     - **Generate shots sequentially**, **Cancel**, and **Join final clip** controls with progress polling while active, plus final clip metadata (path, duration, frame count, resolution, SHA-256, joined shot order, and stale indicator after reordering).

## Failure semantics

- Empty or over-long story (> 4000 chars), invalid route, route without first-frame conditioning support, total duration > 120 s, shot duration outside `1..30 s` or exceeding route `maxClipSeconds`, missing shot clip on join, path traversal / symlink outside workspace, or remote workspace on local Host: refused visibly with a clear English error message and no partial artifacts written.
- Model planner failure or invalid JSON: never crashes or fabricates a fake model attribution; either reports the reason or falls back transparently with `plannerSource: "deterministic"` and `plannerNote`.

## Verification plan

- Shared unit tests (`packages/shared/test/video-storyboard.row2643.test.ts`): deterministic story-to-shot planning, strict Zod model-JSON parsing (including `<think>`/fenced JSON, invalid/over-budget rejection), `<= 120 s` budget cap enforcement, reordering, continuity alignment, and stale final clip detection.
- Service integration tests with real `ffmpeg` / `ffprobe` (`packages/services/test/videoStoryboardHost.row2643.test.ts`):
  - Story planning (both model-assisted JSON and deterministic fallback).
  - Sequential 3-shot generation verifying exact last-frame PNG extraction (`ffprobe` + pixel check) and exact conditioning handoff (shot 2 receives shot 1's last-frame PNG SHA-256; shot 3 receives shot 2's last-frame PNG SHA-256; continuity lineage recorded).
  - Reordering shots (`[s1, s2, s3]` → `[s3, s1, s2]`) BEFORE final clip join and verifying via real `ffmpeg`/`ffprobe` + decoded frame RGB checks that the joined clip plays in the new reordered sequence `[s3, s1, s2]`.
  - Refusal of duration > 120 s on plan, shot edit, and join.
  - Cancellation during generation/join killing the active process, removing `.partial` files, and rolling back cleanly.
  - Workspace path confinement and remote-identity refusal.
- UI tests (`packages/ui/test/mediaStoryboardTab.row2643.test.tsx`): story-to-shot planning flow, `2:00` duration cap indicator & validation, move up/down & keyboard reordering before final render, per-shot duration/prompt edit & regenerate, continuity badges, and cancel/join actions.
- Static & governance gates: `pnpm typecheck`, `pnpm lint`, `pnpm architecture:check`, and `node scripts/check-workspace-freshness.mjs`.
