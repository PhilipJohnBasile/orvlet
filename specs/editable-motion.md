# Editable motion (code-authored animated explainers and MP4 export)

## Goal

A task can hold an **editable motion document**: timed scenes of text, charts, shapes and
contained images, authored by code or by a model, revised in scoped steps, previewed with
playback controls and exported to a real MP4. This implements row 1574 of
`specs/dashboard-motion-parity.md`. It is an animation document, not a video-generation model,
and no code was copied from any product. Everything is local; nothing is fetched.

## Ownership

The workspace's Local Host owns motion documents (`withMotion`,
`packages/services/src/motion/motionService.ts`), added to the artifact service of the host that
owns the workspace. Every call carries `taskId`, `workspacePath` and the optional
`workspaceIdentity`; the Host refuses a task that does not belong to that workspace, at admission
and again immediately before a change is committed. Main has no role: the encoder runs inside
the Host process, asynchronously, and the save destination is chosen by the renderer through
`IPlatformService`. All file I/O is asynchronous. A document is identified by
`workspaceIdentity?.trim() || workspacePath`, task and `docId`; equal paths never merge remote
state.

## Document (`@orvlet/shared/motion`, validated at runtime)

- `schema: 1`, `title`, `width` x `height` (even, at most 1280 x 720), `fps` (10, 12, 15, 24, 25
  or 30), `background` colour, `inputs` (named values, retained), `assets` (id to sha-256, media
  type, size), `scenes` (1 to 32), optional `source` (a frozen chart snapshot), `audio: null`.
- A scene has a stable `id`, `name`, `durationMs` (100 to 60,000) and up to 64 elements. Scene
  start times are derived: the sum of earlier durations. Total at most 120 s and 3,600 frames.
- An element has a stable `id`, `type` (`text`, `shape`, `chart`, `image`), a box, `opacity`,
  optional `fromMs`/`toMs` visibility inside its scene, and up to 8 **animations**
  (`property` one of `opacity`, `x`, `y`, `scale`, `progress`; `startMs`, `endMs`, `from`, `to`,
  `easing` linear or ease-in-out). `progress` reveals text left to right and grows chart bars.
- Text may use `{{name}}` tokens; a chart point may name an input. Inputs are named, typed
  (`text` or `number`) and kept in the document, so a number changes everywhere it is used.
- Frame values are a pure function of (document, time in ms): `evaluateMotionFrame`. Preview and
  export both draw that value, so they cannot disagree. Time is clamped to `[0, duration]`.

## Authoring and edits

- `createMotion` takes a validated document or a **chart snapshot** (`motionFromChartSnapshot`).
  A snapshot carries chart id, source hash, query hash, result hash and the rows; the result
  hash is recomputed from the rows and a mismatch is refused, so new data is never silently
  substituted. The animation cites those hashes in `source`; a later refresh does not rewrite it.
  Creation is idempotent per `requestId`: repeating it returns the first document, it never
  generates a second one.
- A local route makes no network request. Model-authored changes enter only as **operations**
  validated against the selected version: `setText`, `setInput`, `setChartPoint`,
  `setElementStyle`, `setElementBox`, `setSceneDuration`, `addElement`, `removeElement`,
  `setAnimations`, `addAsset`. An operation names its target ids; every other scene, element,
  input and asset is byte-identical afterwards (tests compare canonical JSON).
- Every change records an immutable version (sha-256 of the canonical document). `undo` and
  `redo` move the head along the version chain and never rewrite history; a new edit clears redo.

## Agent tools

A model creates and revises motion documents of its own task through three built-in agent tools
(`apps/orvlet-cli/packages/core/src/tool/handlers/motion.ts`), registered only for main tasks of a
runtime whose Host answers them (`includeMotion`), with the Full prompt profile (not Compact or
Minimal, whose token budgets they would exceed):

- **CreateMotion** takes an **outline** (`motionOutlineSchema`, `@orvlet/shared/motion`): a
  `title` and 1 to 12 scenes, each a `name`, optional `durationMs` (1,000 to 20,000, default
  3,000), and at least one of `heading`, `text` and `chart` (`bar` or `line`, 1 to 24 labelled
  values). The pure builder `motionFromOutline` lays it out deterministically: scene ids
  `scene-N`, element ids `sN-heading`, `sN-text`, `sN-chart`; headings fade in, text reveals with
  `progress`, charts grow. The model cannot set coordinates or animations at creation; the result
  is always a valid document.
- **EditMotion** takes `docId`, `baseVersionHash` and scoped operations (the ones listed above,
  validated by `motionOperationsSchema` in the tool and again by the store). A stale base is
  refused with the current `headHash` so the model must read and redo the edit; nothing is
  overwritten.
- **ReadMotion** lists the task's documents, or reads one with its version, scenes, element ids,
  texts and chart values.

Wire path: the tool calls the session's `MotionPort`
(`bootstrap/src/orvlet-protocol/motion-port.ts`), which sends `interaction/motion`
(`orvletMotionRequestParamsSchema`, `packages/shared/src/motion-agent.ts`) to the Host. The Host
(`orvletAgentService`) refuses a workspace other than the runtime's own binding, then
`createMotionAgentHost` (`packages/services/src/motion/motionAgentHost.ts`) calls the same
artifact motion service the design canvas uses with `taskId` = the agent session id, so the
service's task-belongs-to-workspace admission applies at admission and before commit. A create's
store `requestId` is derived from the session id and the tool call id, so a retried tool call
returns the first document instead of making a second. Errors map to `invalid`, `stale`,
`conflict`, `not_found`, `unavailable` or `failed`. Permissions: `motion.write` (CreateMotion,
EditMotion; side-effect scope `session`, no approval: they change only the task's own editable
animations, never workspace files, and nothing is exported) and `motion.read`. Export stays a
user action in the design canvas (native save dialog).

**Selection entry:** the bundled Orvlet Guide plugin's `/motion <content>` command
(`orvlet-guide-plugin/commands/motion.md`) asks the agent to build an explainer of the selected or
pasted content with CreateMotion, using only its words and numbers, and to point the user to
`/design` → Animations. The design canvas lists documents when it opens and on **Refresh**; a
document changed by the agent while the canvas is open shows as stale on the next user edit, which
offers **Reload latest**.

## Stale protection

`editMotion` carries `baseVersionHash`. If it is not the head the edit is refused with a
`stale` error, nothing is written and the unapplied operations are returned to the caller, so
the user's draft and the head stay intact. With `rebase: true` the Host performs a three-way
check: the edit applies only if every target (element, scene, input, asset) is identical in the
base and in the head; otherwise it is refused as a `conflict` listing the targets. Changes are
serialized per document, and a stale asynchronous result cannot overwrite a newer head.

## Playback (`createMotionPlayback`, `MotionPlayer`)

A pure state machine: `play`, `pause`, `restart`, `seek`, `selectScene`, `tick(deltaMs)`.
Time advances only by `tick`; at the end it clamps and pauses (no runaway). Space toggles play,
Left/Right step one frame, Home restarts, and the seek slider and scene list are focusable
controls. A mute/volume control appears only when `audio` is non-null; documents here are
silent, so it is never shown. Nothing autoplays: playback starts only when the user presses Play, so reduced-motion preferences are respected.

## MP4 export

`exportMotion({ docId, versionHash, destinationPath })` exports exactly that stored version.

- Frame `i` is evaluated at `i * 1000 / fps` ms; frame count is `ceil(duration * fps / 1000)`.
- A deterministic software rasterizer draws each frame (RGBA, no OS fonts). Text uses a built-in
  5 x 7 bitmap font: printable ASCII only. Non-ASCII text, and unsupported image formats, are
  **disclosed** in a preflight list and the export is refused until the caller passes
  `acceptDisclosures: true`, which substitutes `?` and records the elementIds. Nothing is
  silently flattened.
- The encoder is a bounded in-process H.264 Baseline encoder that writes every frame as an
  intra (IDR) picture of I_PCM macroblocks, muxed into an ISO BMFF MP4 (`avc1`, `avcC`,
  `stts`, `stsc`, `stsz`, `stco`). It is lossless and large (about 1.5 bytes per pixel per
  frame); it is not hardware encoding and no claim of VideoToolbox use is made. Output is limited
  to 256 MiB.
- Writing: frames go to an owned `<destination>.<job>.part` file in the destination folder; the
  finished file is renamed into place with a no-replace link, so an unrelated existing
  destination is never overwritten (`destination exists` error). Abort (`AbortSignal`) stops the
  encoder at the next frame, removes only that `.part`, and writes nothing else. A cancelled
  native save dialog never reaches the Host, so nothing is written.
- The export is a derived output: the result and `exports.json` record `sourceVersionHash`, the
  MP4 sha-256 and size. Editable source, timeline, assets and versions stay in the store.

## Provenance and limits

No Motion Canvas, FFmpeg or other third-party dependency is adopted. The reviewed exporter
licensing concern in `dashboard-motion-parity.md` does not apply because none is used. Audio
generation, hardware encoding, rich typography and non-ASCII export are not provided.

## Verification

Executed checks are listed in `docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1574/README.md`
and, for the agent tools, `docs/parity-workstreams/receipts/ledger-close-20261017/row1574.md`.
Agent tools: `packages/shared/test/motion-outline.row1574.test.ts`,
`packages/services/test/motionAgentProtocol.row1574.test.ts`,
`apps/orvlet-cli/packages/core/test/motion-tools.row1574.test.ts`.
Unit tests: `packages/shared/test/motion.test.ts`, `packages/services/test/motion.test.ts`
(decodes the MP4 with `ffprobe`/`ffmpeg` when installed, and `mdls` on macOS).

## Interface

The design canvas (`/design`) shows an **Animations** section (`MotionBar`): a document picker,
**New animation** (a labelled starter with sample values), the player (an SVG drawn from
`evaluateMotionFrame`), transport controls (Play/Pause, Restart, a time slider, one button per
scene), a text and chart-value editor that submits scoped operations against the displayed
version, Undo/Redo, and **Export MP4**. The player draws typography with the system font while
the exporter uses its built-in bitmap font, so letter shapes differ; positions, values and timing
are the same. **Export MP4** opens the native save dialog through
`IPlatformService.artifacts.chooseSavePath`; cancelling it never reaches the Host. A running
export shows **Cancel export**. A refusal for a stale edit names the cause and offers
**Reload latest**; a disclosure refusal lists the elements and offers **Export with '?'
substitution**.

Encryption: motion documents are stored in plaintext under the Host data folder and are not
covered by the opt-in artifact encryption (row 1576).
