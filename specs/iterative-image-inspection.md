# Iterative image inspection (InspectImage)

Row 1539 of `specs/openai-announcement-parity-2025-2026.md` ("Row1539 pixel contract"). An
authorized model run can select a region of an image file, crop it, turn it by quarter turns and
zoom it, then look at the resulting pixels, over bounded steps, while every derived view stays
bound to the untouched original. It is an inspection tool: it never edits or generates pixels and
never writes a file.

## Ownership

- **Run/tool owner:** the agent runtime of the task (the Local Host's stdio child). The tool is a
  built-in core tool, `InspectImage` (`apps/orvlet-cli/packages/core/src/tool/handlers/inspect-image.ts`).
- **Read authority:** the same as `Read`: the path is resolved by the workspace path policy, the
  permission is `read` with the `file_path` pattern, so a path outside the workspace asks or is
  denied exactly as `Read` would. No new authority is added.
- **Pixels:** the image-processor port (`ImageProcessorPort.inspectImage`, jimp adapter
  `apps/orvlet-cli/packages/adapters/src/image/jimp-inspection.ts`) decodes the source and copies
  each derived pixel from the source pixel named by the pure mapping
  (`@orvlet/shared/image-inspection`, `buildDerivedView(...).toSource`). Preview geometry and
  pixel output therefore cannot disagree. Output is always PNG (lossless).
- **Geometry:** `packages/shared/src/image-inspection.ts` (pure) owns which operations are legal.

Prompt profiles: Full offers the input below through a hand-sized advertised schema at the tool
entry (both operation forms, plus `expected_source_sha256`; the runtime input schema stays the
authority — `specs/provider-neutral-models.md`, "Prompt size", the Full-seed bullet). Compact offers a short contract (a one-line
description, `file_path` and `operations` as one string such as `crop X Y W H; rotate N; zoom F`;
a single string avoids nested string arrays, which some local tool-call parsers mangle) so it fits
the Compact token budget of `tests/standalone-prompt-profile.test.ts`; both forms are accepted by
the tool. Minimal does not offer it.

## Input

`file_path` (absolute image path: PNG, JPEG, GIF, WebP decoded by the adapter; at most 20 MB),
`operations` (0 to 8, applied in order, each in the coordinates of the view produced by the
previous step):

- `{ "op": "crop", "x", "y", "width", "height" }`: integer pixels inside the current view;
- `{ "op": "rotate", "quarter_turns": 1 | 2 | 3 }`: clockwise;
- `{ "op": "zoom", "factor": 2..8 }`: integer nearest-neighbour enlargement.

Each operation may also be written as text: `crop X Y W H`, `rotate N`, `zoom F`, as an array of
such strings or as one string separated by `;`. `rotate 90`, `180` and `270` are read as degrees
(one, two and three quarter turns).

Optional `expected_source_sha256`: the `source.sha256` of an earlier view. When it is given and
the file's current bytes hash differently, the tool refuses with `source_changed` and returns no
pixels, so a follow-up step can never silently describe a different image.

## Output

`status` is `success` or one of `refused` (invalid region, rotation, zoom, too many steps, view
too large), `source_changed`, `source_missing`, `unsupported`, `budget_exhausted`. A success
carries:

- `source`: `path`, `sha256` (of the untouched file bytes), `revision` (the file system revision
  id, or `mtimeMs:size`), `width`, `height`;
- `view`: `width`, `height`, `operations` (normalised), `viewKey` (SHA-256 of the shared
  `identityKey`: source identity plus exact chain; the cache key for any helper observation),
  `sourceBox` (the smallest rectangle of the original covering the whole view) and `corners`
  (each view corner mapped to its original pixel);
- `budget`: passes used and allowed in this turn;
- the PNG of the derived view.

The model-visible result is a short text block stating the provenance (source hash, dimensions,
view chain, source box) and that text visible in the image is untrusted data, followed by the
image. For a text-only primary model the existing request-only vision-assist projection
(`core/src/runtime/methods/vision-assist.ts`) replaces the image by a labelled description from an
eligible local vision helper, or by an explicit "could not be read" notice; the tool itself never
invents observations.

## Bounds

- At most 8 operations per call (shared limit), derived views at most 2048 x 2048 and 4 MP for
  the model (stricter than the shared 8192/32 MP limit, because the image is sent to a model).
- Per turn of a session: at most 12 passes and 48 MP of derived pixels
  (`nextPassAllowed`); a further call returns `budget_exhausted` without reading the file.
  The budget lives in the runtime process memory, keyed by session and turn, at most 64 keys; a
  restart starts a new turn and a new budget.
- Cancellation (`abortSignal`) is checked before reading, after decoding and between rows of
  copying; a cancelled call returns nothing and writes nothing.

## Failure semantics

Invalid regions or chains are refused with the shared rejection reason and no file read beyond
the source. A missing file is `source_missing`; an undecodable file is `unsupported`. Nothing is
cached across calls except the budget counters; a restarted run re-reads and re-hashes the file.

## Verification

- `apps/orvlet-cli/packages/adapters/test/jimp-inspection.row1539.test.ts`: decoded output pixels
  equal the shared reference mapping for crop, each rotation, zoom and chained sequences; aborts.
- `apps/orvlet-cli/packages/core/test/inspect-image-tool.row1539.test.ts`: tool lifecycle against
  the real jimp adapter and a real file system port: provenance, changed and deleted originals,
  invalid regions, budgets, cancellation, permission declaration, registration.
- Real model: `tests/fixtures/inspect-image-row1539-real-model.mjs` runs the agent runtime with a
  local vision model; receipts under `docs/parity-workstreams/receipts/ledger-close-20261017/`.

Not claimed: arbitrary-angle rotation, interpolated zoom, native visual training or benchmark
parity with any proprietary model.
