# Nemotron 3.5 Super-VL C-RADIO vision (row 2148)

See also [`specs/orvlet-engine-nemotron-super-vl-row2148.md`](./orvlet-engine-nemotron-super-vl-row2148.md) for the full Nemotron 3.5 Super-VL 120B-A12B (`nemotron_h_omni`), C-RADIO ViT-H/16 vision encoder + projector, dynamic image tiling, ModelOpt NVFP4 + FP8 support, and library fit verdicts specification (Rows #2148, #2669, #2914).

## Problem

Super-VL pairs a `nemotron_h_omni` text tower with a C-RADIO ViT-H/16 tower: patch 16, no positional
embeddings, one `<img>` token per patch, about 1.4 M pixels per image. Requests arrive as an OpenAI
`image_url` part or an Anthropic base64 `image` block. The engine had no tower admission and no
shared normalisation point, so the row's "describe a test image through both wire forms" could not
be attempted.

## Behaviour

`NativeSuperVLVision` is Foundation-only:

- `CRadioConfiguration.parse` accepts only a C-RADIO/ViT-H/16 geometry: patch 16, hidden 1280,
  32 layers, 16 heads, `image_size` a whole number of patches, an MLP wider than the hidden size.
  Anything else (ViT-L, patch 14, a non-RADIO tower) is refused with the difference named.
- `admit` joins the text tower and the tower: `model_type == nemotron_h_omni`, a `vision_config`,
  and a projector whose input is the tower's output and whose output is the text tower's width.
  A text-only Nemotron is refused as Super-VL.
- `image(from:)` normalises both wire forms. OpenAI `image_url` must be a base64 data URI (a remote
  URL is refused rather than fetched); Anthropic accepts `source.type == base64` with a
  `media_type`. The declared media type must agree with the bytes (PNG signature, JPEG marker
  walk), the payload is capped at 32 MB, and both forms produce the same `Image`.
- `geometry` caps the image at the budget (default 1.4 M pixels), keeps the aspect ratio, drops to
  whole 16-pixel patches and returns the patch grid and token count.

## Admission test (synthetic)

`NativeSuperVLVisionRow2148Tests` builds PNG and JPEG headers in memory and proves: the
ViT-H/16 config admits; a non-RADIO tower, patch 14, a ViT-L geometry and a mismatched projector
are refused; OpenAI and Anthropic forms are byte-identical; JPEG dimensions are read; a media type
that disagrees with the bytes, a remote URL and a text-only tower are refused; geometry drops
partial patches and caps a 12 MP screenshot under 1.4 M pixels.

## Limits (not run)

- No Super-VL checkpoint (`nvidia/NVIDIA-Nemotron-3.5-Super-VL-120B-A12B-NVFP4`, 75.1 GB) and no
  C-RADIO weights, so no tower forward and no image description.
- Pixel decode (ImageIO/PNG/JPEG raster) is not part of this module: only the header geometry and
  the wire normalisation. The tower's preprocessing and `<img>` injection are the real-weight step.
- The 1.4 M pixel budget and patch grid are the stated admission, not a measured quality result.

## Executed

Standalone `swiftc` typecheck plus harness (see
`docs/parity-workstreams/receipts/w10-20261030/2148/README.md`). Package tests not built: no
`.build` and the disk floor was not met.

## Verification (2026-10-30)

The merged tree builds and `NativeSuperVLVisionRow2148Tests` runs to **12/12 passing** under
`swift test --skip-build` (C-RADIO admission, both image wire forms, refusals). Gates: `pnpm
typecheck`, `pnpm lint`, `pnpm architecture:check`, `pnpm check:english`, runtime identity — pass.
Still absent: the tower forward, the checkpoint and any image description.
