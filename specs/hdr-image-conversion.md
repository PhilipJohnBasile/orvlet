# HDR image conversion (row 2691)

The image tool can convert an 8-bit SDR sRGB PNG to an HDR PNG, and a generation or edit request can carry several reference images.

- Conversion (`packages/shared/src/hdr-convert.ts`, pure, Node zlib): sRGB EOTF to linear light, SDR reference white at 203 nits, inverse tone mapping that leaves values up to 0.75 of white untouched and expands brighter highlights smoothly toward a chosen peak (default 1000 nits, 203 to 4000), BT.709 to BT.2020 primaries, PQ (SMPTE ST 2084) encoding, 16-bit RGB(A) PNG with a `cICP` chunk (BT.2020 primaries, PQ transfer, full range). Alpha is kept. Grayscale input is treated as RGB.
- References: the Images panel offers up to four reference images (platform file picker; Main keeps the
  bytes for that window). The engine route `POST /v1/images/generations` takes
  `references: [{ "image": <base64 PNG ≤8 MiB>, "weight": 0–2 }]` (one to four, distinct). Each reference
  is resized to the output size, encoded by the model's VAE and blended into the starting latent by
  weight; the `strength` then sets how many denoising steps start from it. This is latent blending, not
  identity-preserving conditioning, and the panel says so. A family whose VAE cannot encode (FLUX.1,
  FLUX.2 Klein) refuses with `unavailable_capability` and the panel offers no picker. References cannot
  be combined with `image`, `mask` or `control`.
- Metadata: the image's run metadata records `references` (name, width, height, weight, in request
  order) and `hdr` (`peakNits`) when HDR output was chosen. HDR conversion runs in Main on the engine's
  8-bit file, atomically replacing it, so the gallery, viewer, Save… and Copy see one 16-bit file.
- Not supported: interlaced or non-8-bit sources; they are refused with a sentence. Before converting in `orvletEngineImages.ts`, Main queries display EDR headroom capability (including XDR displays supporting up to `16.0x` / 1600 nits) and validates/guards the requested `peakNits` against an optional headroom clamp policy while preserving offline HDR PNG export when no HDR display is attached; the panel does not claim the screen shows it as HDR.

## Executed

- `packages/shared/test/hdr-convert.row2691.test.ts` (conversion and PQ reference points).
- `packages/shared/test/engine-image-references-hdr.row2691.test.ts` (reference and HDR request rules,
  run-metadata schema).
- `packages/ui/test/imageReferencesHdr.row2691.test.tsx` (mounted panel: picker, weights, HDR toggle and
  peak; the text-only model's refusal).
- Real image run: `docs/parity-workstreams/receipts/w169-20261102/2691/` (source-built Electron app,
  real Orvlet Engine, local Stable Diffusion 1.5, two references + HDR; the saved PNG is read back and
  its cICP/PQ chunks checked).

## Not run

- An HDR display check (the run checks the file's 16-bit PQ/cICP bytes, not the panel's rendering).
- Identity-preserving conditioning (IP-Adapter-style); the engine blends latents only.

