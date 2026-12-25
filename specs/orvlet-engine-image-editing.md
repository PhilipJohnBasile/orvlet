# Orvlet Engine: local image editing

This specification extends [local image generation](orvlet-engine-images.md) with image-to-image
and masked edits through the existing `GenerateImage` tool. The selected model and every inference
step remain on this Mac; there is no provider upload or model download.

## Request behavior

- `path` remains a new `.png` destination in the workspace. Existing files are refused before
  inference and the final write stays exclusive.
- With no `source_path`, `GenerateImage` keeps its current text-to-image behavior.
- With `source_path`, the tool reads a PNG through the workspace `FileSystemPort`. The path as
  written and its resolved real path must both remain inside the active workspace; a path outside it
  or a symbolic link that resolves outside is refused. It first obtains the existing Read-category
  permission for that path; private-state paths remain hard-denied, secret-file prompts remain in
  force, and path rules apply to the source. The source is never modified.
- `mask_path` is optional and requires `source_path`. A mask is a PNG with the same decoded
  dimensions as the source. White pixels may change; black pixels preserve the decoded source RGB
  pixels exactly in the output. Intermediate gray values blend between the generated and source
  pixels. The engine composites the source again after VAE decoding because latent preservation alone
  cannot guarantee pixel identity. When `size` is explicit, this guarantee applies to the resized
  source and mask at output dimensions.
- Each source and mask is limited to 24 MiB, sides from 256 to 2048 pixels, and at most 2048×2048
  pixels. The existing image endpoint accepts a combined JSON body up to 68 MiB so both bounded
  base64 PNGs fit; the engine independently checks the PNG signature and decoded dimensions before
  admission.
- `strength` is optional, in `(0, 1]`, and defaults to `0.75`. `size` omitted preserves the source
  dimensions; an explicit size resizes the source and mask to that output size. Existing step and
  seed bounds continue to apply.
- Source, mask, decoded pixels, and request payloads are bounded before model admission. Unsupported
  image formats, dimensions, payload sizes, masks, or model families fail with an actionable error
  and no output file.

## Images panel canvas

The Images panel's canvas (`orvlet-engine-images.md`, "Images panel") reaches the same engine
request without a workspace: `generateEngineImage` accepts optional `sourcePng`, `maskPng` and
`strength` with the same bounds as the agent request (`maskPng` and `strength` require
`sourcePng`). Main checks the PNG signatures and the 24 MiB bound before forwarding them unchanged
as `image`, `mask` and `strength`, with `response_format: url`. The renderer composes both PNGs from
the gallery image it already reads through `readEngineImage`; Main receives no file path from it.

## Ownership and ordering

The tool reads source and mask bytes only after its normal Write-category permission for the new
destination and separate Read-category permissions for each input have been admitted. It verifies
workspace containment against the filesystem's real paths before reading bytes and reads the
canonical in-workspace paths so a changed symbolic link cannot redirect the binary read. Read
approval does not grant Write and destination Write approval does not grant Read. The existing
task/session owner, workspace identity check, request ID, image-generation command ordering,
cancellation path, and engine token boundary are retained. Image model choice and model residency
remain owned by `EngineImageHost`; memory admission remains owned by `EngineGovernor`. Image editing
does not load, replace, or evict a chat model.

PNG inputs travel as bounded transient payloads over the existing typed Host request and loopback
engine API. They are not copied into engine storage, the gallery, task history, or other persistence.
Only the new destination PNG is written to the workspace.

On the Host, `agentImageRequestFromParams` (services `agentImageGeneration.ts`) is the one mapping
from validated `interaction/generateImage` params to the Host generator, and the generator forwards
`sourcePng`, `maskPng` and `strength` unchanged to the engine media client as `image`, `mask` and
`strength`. Dropping them would silently turn an edit into an unrelated text-to-image request; the
generator also refuses a mask or strength without a source instead of generating.

## Transcript

The GenerateImage card labels an edit as "Editing image" while it runs, "Edited image" when it
succeeded and "Image edit" when it failed or was refused. It names the source, the mask with "(white
areas change)" or "whole image" without one, and the strength when given. A successful edit shows
the source ("Before") next to the result ("After"), both read back from the workspace files. A
refusal, such as a FLUX model's, shows the engine's message.

The current Stable Diffusion pipeline supports image-to-image and masked latent edits when the VAE
has `use_quant_conv` enabled. A selected family or VAE without an image encoder, including the
current FLUX pipeline and decode-only Stable Diffusion VAEs, must reject edit requests before
loading or generating; ordinary text-to-image requests remain available.

## Image workspace (row 1489)

The Images panel canvas is also a small workspace: marked regions with comments, a sketch layer,
reference pictures, an edit history with Undo and Redo, and reusable designs. It adds no provider,
model, download or upload; every pixel step runs in the renderer and the engine request is the same
masked edit as above.

- **Regions.** The user marks up to eight regions, each with its own strokes, a comment and an
  optional reference picture. They are filled in order: region *n* is the engine edit of the result
  of region *n - 1* (the first uses the gallery image and any outpaint margins), with the prompt
  "shared prompt. region comment". Pixels outside each region's mask are therefore the previous
  step's pixels exactly. A failure on region *n* reports that regions 1 to *n - 1* were applied and
  stay in the gallery.
- **Sketch.** Sketch strokes (a color and a thin brush) are painted into the source before the
  request, only where the region's mask is white. Sketch pixels outside the mask are dropped
  (the engine keeps unmasked pixels exactly, so they would otherwise become permanent), and a sketch
  with no pixel inside the mask is reported as unused. The engine sees the sketched source and
  the strength the user chose.
- **Reference.** A gallery image chosen for a region is scaled to fit, centered in the bounding box
  of the region's mask and written only where the mask is white, then the region is filled as above
  (a collage the diffusion step harmonizes). Nothing is uploaded; a reference that is no longer in
  the gallery stops the fill with a visible message. The panel does not claim
  identity-preserving multi-reference conditioning, which the local engine does not implement.
- **History.** Each canvas edit carries `edit` (`parentImageId`, optional `designId`, `regionNote`,
  `referenceIds`, `sketch`) in the Images panel request. Main validates it (engine image file names
  only; `edit` requires `sourcePng`), forwards nothing of it to the engine and, once the result
  files exist, appends an edit record to `{dataRoot}/engine/image-workspace.json` (500 most recent;
  atomic replace; an invalid file is reported and never overwritten). A record holds file names,
  prompt, region comment, model and seed, never pixels. The editor shows the lineage of the open image
  (this image, its sources, the original), with Open for versions still in the gallery.
- **Undo and Redo.** Undo marks the edit that made the open image as undone and reopens its source;
  the result stays in the gallery and the record stays in the history. Redo on the source restores
  the record and reopens the result. Undo is refused with a visible message when the source file
  is no longer in the gallery; a lineage step whose file is gone is labeled "No longer in the gallery".
- **Designs.** "Save design" stores a named design (at most 100): prompt, strength, steps, seed,
  invert, margins, regions (comment, strokes, reference) and sketch, with strokes normalized to
  fractions of the source size so a design applies to an image of another size. Applying a design
  sets the editor; a reference no longer in the gallery is dropped from that region with a visible
  notice. Designs hold no image bytes and are never shared or synced.
- **Unsupported providers.** A chosen image family without an image encoder (FLUX) refuses the edit
  before loading, as above; the editor shows the engine's message, records nothing and leaves the
  history unchanged.

### Verification (row 1489)

- `tests/engine-image-workspace-row1489.test.ts`: lineage, cycles, undone edits, persistence across
  instances, undo/redo, lost source refusal, design overwrite/delete, invalid file, request schemas.
- `packages/ui/test/imageCanvasWorkspace.row1489.test.ts`: sketch clipped to the mask, reference
  placement and masking, design stroke scaling.
- `packages/ui/test/imageCanvasWorkspace.row1489.test.tsx`: mounted editor: history, Undo, Redo,
  lost source and design application messages.
- `tests/fixtures/image-workspace-desktop-acceptance.row1489.mjs`: the source-built desktop app with
  its real engine and a local Stable Diffusion model (see the receipt for exact results).

## Verification

- Tool tests cover input bounds, path confinement (including symlinks), source and mask preservation,
  approval on the destination, mask dependency and dimensions, exclusive output, cancellation, and
  failure before writing.
- Engine tests cover request bounds, model-family and decode-only-VAE preflight refusals,
  deterministic img2img noise and strength,
  white/gray/black mask behavior, exact source-pixel compositing outside the mask, memory admission,
  and the loopback route's existing Host, token,
  Origin, and request-order rules.
- The existing `ImageParityTests.swift` fixture covers text-to-image and VAE decode. Its diffusers
  fixture still needs VAE-encoder, seeded img2img, and masked-latent references before numerical
  edit parity can be claimed.
- `ImageMaskInpaintingRow1283ReviewerTests.swift` includes an opt-in local Stable Diffusion fill
  smoke when `ORVLET_ENGINE_TEST_TINY_SD` already points to a local model. It checks changed pixels
  inside the white region, byte-identical decoded RGB pixels outside it, and unchanged inputs; it
  does not download weights.
- A real local-model edit smoke is separate from unit and parity tests. It must show a changed output
  in the edited region, exact source pixels outside the mask, and no change to the source or unrelated
  workspace files.
- `apps/orvlet-cli/packages/core/test/generate-image-edit-host-routing.test.ts`: the real tool,
  permission flow, file system, protocol port, params schema, Host mapping, Host generator and media
  client against a loopback engine: the exact source, mask and strength reach `image`, `mask` and
  `strength`; an unmasked edit leaves strength to the engine default; a FLUX refusal reaches the
  tool result with no file written while text-to-image still works; a mask without a source is
  refused before any Read approval, read or engine request.
- `packages/ui/test/generateImageEditCard.test.tsx`: the transcript card for masked, unmasked and
  refused edits and for text-to-image.
- `ImageEditingRouteTests.swift`: the loopback route delivers source, mask and strength to the Stable
  Diffusion pipeline and sizes the output from the source; FLUX, decode-only VAEs and pickled weights
  are refused with HTTP 400 before anything loads, and FLUX still generates afterwards; the real
  `StableDiffusionImagePipeline` edit path (VAE encode, masked latent denoising, decode,
  compositing) runs with tiny random-weight components and keeps black-mask pixels exact. With
  `ORVLET_ENGINE_TEST_IMAGE_EDIT_HOME` and `ORVLET_ENGINE_TEST_IMAGE_EDIT_MODEL` naming a local
  safetensors Stable Diffusion pipeline with a VAE encoder, a real model edits through the route
  (masked and unmasked) and the outputs are checked pixel by pixel.

## Automatic Object Masking and Content-Addressed Step Cache (row 2629)

Alongside the native Swift `ImageMaskCompositor`, the TypeScript/Python image service layer (`packages/services/src/image/`)
provides automatic object-mask extraction and bounded content-addressed step/latent caching for iterative edits:

- **Automatic Object Mask Generator** (`autoObjectMask.ts`, `orvlet_auto_mask_worker.py`):
  - Enforces `realpath` symlink containment on the source image and destination mask PNG, and runs under `python -I`
    with `install_offline_guard()` and `local_files_only=True`.
  - When a local open-vocabulary / RF-DETR detector checkpoint path and runtime are available, detects the requested
    object label offline (`method: "rfdetr-local"` or `"open-vocab-local"`).
  - When detector weights or optional detector packages are absent offline, deterministically extracts a clean foreground
    subject mask using border-background contrast estimation, center-weighted saliency, morphological refinement, and
    largest-component selection, writing an 8-bit grayscale binary mask PNG (`0` / `255`) at source resolution and
    reporting `boundingBox`, `foregroundRatio`, honest `method: "deterministic-saliency-fallback"`, and `fallbackReason`.
- **Bounded Content-Addressed Step / Latent Cache** (`stepCache.ts`, `ImageEditStepCache`):
  - Computes a deterministic SHA-256 cache key from normalized prompt, seed, source image digest, reference image
    digests, mask digest, model identity/revision, `steps`, `guidance`, `strength`, dimensions, and step index.
  - Enforces configurable `maxEntries` and `maxBytes` caps using strict LRU eviction (deleting evicted artifacts)
    and verifies stored SHA-256 digests on read so corrupted entries count as misses instead of returning stale bytes.
- **FLUX.2 Klein Offline Masked Edit & Post-Decode Compositing** (`flux2KleinEdit.ts`, `orvlet_flux2_klein_edit.py`):
  - Accepts an explicit mask PNG or an automatic object mask from `AutoObjectMaskService`, `strength` in `(0, 1]`,
    and `stepCacheDir`/`stepCacheKey` (storing mid-step latents on pass 1 and restoring them onto the target device
    on pass 2 with `cacheHit: true`).
  - After diffusion decoding, composites the edited image with the reference source through the mask (scaling
    non-zero mask weights by `strength` when the pipeline does not expose a native `strength` argument) so every
    outside-mask pixel (`mask == 0`) stays byte-identical (`maxAbsDiff === 0`) to the source image.
