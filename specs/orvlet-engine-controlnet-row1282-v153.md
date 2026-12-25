# Local ControlNet image conditioning

## Goal

Add image-structure conditioning to the Orvlet Engine's existing local image generation workflow.
The user can condition generation with a Canny edge map, line art, a depth map, or an OpenPose skeleton (added 2026-10-17, row 1572). Model execution
stays in the native MLX engine on the user's Mac. The feature adds no model download, hosted provider,
background network request, or Python runtime dependency.

## Ownership and model selection

- The selected local image pipeline remains the single owner of the generation turn, its request
  ordering, cancellation, seed, and progress.
- The user chooses compatible ControlNet weights already present in a local model library. The
  engine resolves a model identifier through its read-only model catalog; requests never supply a
  filesystem path or cause a model download.
- The model configuration declares the supported base-family and condition type. A selected
  ControlNet model must match both before model loading or image generation. Supported conditions
  are Canny, line art, and depth. The model's own weights define how its condition input is trained;
  the UI must label the selected local model and the chosen condition so the user can check them.
- ControlNet resident and loading bytes count in the existing EngineGovernor admission. Image
  requests may not evict chat or embedding models. A model change invalidates only the relevant
  ControlNet runtime and the next request resolves the selected model again.

### Catalog and compatibility (implemented)

- A standalone diffusers `ControlNetModel` folder (`config.json` with that `_class_name` and
  safetensors weights, including the diffusers `.fp16.safetensors` variant name) in the Hugging Face
  cache, Orvlet's models folder or a library folder is listed with kind `image-control` and the
  capabilities `image-control` and `image-control-<condition>`. PyTorch pickles are never loaded.
- diffusers configurations do not record the trained condition. The condition comes from an explicit
  `orvlet_condition` configuration key, otherwise from the published model name (`canny`, `depth`,
  `lineart`/`line-art`/`line_art`, `openpose`/`pose` tokens). A name that names no condition or several is listed as
  unsupported rather than guessed.
- Compatibility is structural: the ControlNet's block channels, layers per block, down block types,
  mid block, attention heads, projection type and cross-attention width must equal the configured
  base UNet's, so every residual lines up with a skip connection (Stable Diffusion 1.x ControlNets do
  not fit distilled UNets such as `segmind/tiny-sd`, and do not fit Stable Diffusion 2.x).
- `control.model` is optional. Without it the engine uses the one compatible local ControlNet for the
  requested condition and refuses when there are none or several, listing their ids.

## Request and image input

- A conditioned generation names the control model, condition type, conditioning image, and a
  bounded conditioning scale. It continues to use the configured base image model; a request cannot
  switch the base model.
- The conditioning image is a PNG supplied as bounded bytes to the native engine. It is decoded,
  dimension-checked, resized to the generation dimensions, and normalized in memory. Its bytes are
  transient and are not written to the engine gallery or workspace.
- The Images panel obtains the bytes only after the user chooses an image with the platform file
  picker. The GenerateImage tool obtains bytes only after the path passes the existing Read
  permission flow, including independent secret-file and outside-the-project checks. Reading a
  control image never grants output Write permission.
- Canny mode derives edges from the chosen reference image before inference. Line-art, depth and
  pose modes accept user-provided line-art, depth-map and OpenPose skeleton images (coloured limbs
  on black, passed through with their colours, as `control_v11p_sd15_openpose` was trained); no learned preprocessor
  model is implied by this feature.
- An unconditioned request follows the current text-to-image path. Unknown fields, unsupported
  image families, incompatible model IDs, mismatched condition types, invalid PNGs, oversized data,
  invalid strength values, and memory pressure fail with an explicit error. No condition is silently
  dropped.

### Implemented request shape

`POST /v1/images/generations` accepts
`"control": {"type": "canny" | "lineart" | "depth" | "pose", "image": <base64 PNG ≤ 24 MiB>, "model": <id, optional>, "scale": 0…2 (default 1)}`.
Unknown control keys, an unknown type, a scale outside 0…2, an empty model id, and a control combined
with `image`/`mask`/`strength` are refused with 400. A FLUX image model refuses `control`. A named
model that is not on this Mac is 404; a model whose condition differs from `type`, or whose layout
does not fit the base UNet, is refused before loading. The response adds
`"control": {"model", "type", "scale"}` naming what conditioned the images. Line-art input is used as
supplied and should be white lines on black, as the ControlNet 1.1 line-art model was trained; depth
input is a grayscale map with near = white.

## Runtime behavior

- For every denoising step, the selected compatible ControlNet processes the control image and the
  current timestep/text context; its learned residuals and the explicit strength are applied to the
  corresponding base-model blocks before the prediction is evaluated.
- Control inputs, model weights, and outputs remain local. The control image does not appear in
  logs, telemetry, generated PNG metadata, or request error text.
- Cancellation is checked between preprocessing and denoising steps. The request holds its admitted
  base and ControlNet memory through completion or cancellation; cleanup releases temporary MLX
  buffers using the existing image-generation lifecycle.
- HTTP requests retain the loopback token, Origin refusal, configured base model, and existing
  response/streaming semantics. Image-panel and tool requests use their existing Main/Host routes.

### Implemented runtime, memory and app paths

- `StableDiffusionControlNet` reuses the UNet's down and mid blocks with diffusers parameter names,
  adds the conditioning embedding and zero-convolution outputs, and runs on every UNet evaluation,
  including both classifier-free guidance halves, for the DPM-Solver++ and PNDM samplers.
- The loaded ControlNet is cached next to the image model (one at a time) with its own resident
  reservation of its weight bytes, plus a loading reservation of the same size while it loads. It is
  released with the image model. Generation working memory adds half the Stable Diffusion
  per-pixel rate, the prepared condition buffers and the largest accepted control decode.
- Images panel: Main opens the platform picker for a PNG, keeps its bytes in memory for that window
  (the latest four choices) and returns an id and a 256-pixel preview; the request names only the id.
  The panel shows the chosen file, condition, ControlNet (automatic or a Library model of that
  condition) and strength; the result note names the ControlNet used.
- GenerateImage tool: `control_path` with `control_type` (and optional `control_model`,
  `control_scale`). The path gets the same independent Read permission flow as `source_path`;
  output Write permission is separate.

### Estimated depth from a photo (row 2630)

- `POST /v1/images/generations` keeps accepting a ready-made depth map. The Images panel additionally
  offers **Estimate from this photo** for the `depth` condition: the chosen PNG is an ordinary photo
  and the panel estimates the map on this Mac before the engine call. The engine request shape is
  unchanged (`control.type: "depth"` with a PNG), and the response adds
  `"estimated": true` in `control` so the result note says the map was estimated from the photo.
- The estimator (`packages/shared/src/image-depth-hint.ts`) is a local cue-fusion estimator, not a
  learned monocular depth network: it combines a ground-plane prior, local focus (sharpness), a
  centred-subject prior and a bright, unsaturated sky/expanse prior, normalizes the result to 0…1
  (near = white) and smooths it guided by luminance so edges are kept. It is deterministic, performs
  no I/O, downloads nothing and holds no weights. `packages/desktop/src/main/engineImageDepthHint.ts`
  decodes the chosen photo with `nativeImage`, runs the estimator and encodes the map; the photo and
  the map stay in Main's memory for that window and are never saved. Both are dropped with the
  window like any other control image.
- The map is resized to the generation size and normalized by the existing engine path. The engine
  still refuses a non-PNG, an oversized control, a scale outside 0…2, or a model whose condition is
  not depth, exactly as for a supplied map. `estimate` is refused for any condition other than
  depth, and refused with an edit.
- The GenerateImage tool keeps `control_path` + `control_type: depth` for a ready-made map; it does
  not estimate (an agent that has a photo can ask for a depth map through its own tools first).
- Limits: the estimator is a scene prior, not a metric depth sensor. It has no learned notion of
  object depth; on a flat, textureless image it produces a smooth gradient, and on a photo with no
  ground plane or horizon its prior is weak. A learned depth model would be a separate, larger
  feature and needs weights that are not on this Mac.

### Executed (2026-11-02, row 2630)

- Unit tests, `packages/shared/test/image-depth-hint.test.ts`: 4/4 — ground plane nearer at the
  bottom, a sharp subject nearer than a bright sky, deterministic output, bounded flat-image output,
  dimension and pixel-count checks.
- `scripts/estimate-depth-hint.mjs` estimated a 256×256 map from the row-1282 reference photo
  (`mean 0.4241`, range 0…1); the map visibly places the ring and the tall rectangle nearer than the
  background.
- Real engine acceptance with local weights (Stable Diffusion 1.5 fp16, `control_v11f1p_sd15_depth`,
  512×512, 20 steps, seed 2630) through the production `POST /v1/images/generations` route, MLX on
  the M5 Max GPU (`conditionsRealStableDiffusionOnAMapEstimatedFromAPhoto`, 36.8 s including load):
  - `control` reported `orvlet/lllyasviel--control_v11f1p_sd15_depth`, type `depth`, scale 1.
  - Edge F of the generated image against the estimated map's edges: **0.531** (precision 0.419,
    recall 0.726), against **0.246** (0.172 / 0.432) for the unconditioned image with the same seed
    and prompt. Generation took 4.99 s.
  - Evidence: `docs/parity-workstreams/receipts/w69-20261030/2630/` (estimated map, output,
    unconditioned output, log).



Focused native tests must cover strict request validation, all three condition types, scale and
dimension limits, compatible and mismatched model configurations, residual injection through the
real pipeline call, refusal before generation, cancellation, and unchanged text-to-image behavior.
The app and agent paths must verify file-read approval separately from output-write approval, bounded
transient byte transport, and visible progress/errors. Tests with synthetic or random weights are
source-path evidence only. Real ControlNet generation on Apple Silicon remains a separate acceptance
gate when compatible weights are already available locally; verification must not download them.

### Executed (2026-10-10)

- Swift, Metal: 33/33 in the ControlNet, image-editing and image-generation suites, including
  tiny-random-weight tests that run the real pipeline path (scale 0 reproduces the unconditioned
  output byte for byte; residuals change it; refusals; cancellation between steps).
- Real weights (Stable Diffusion 1.5 fp16 with lllyasviel ControlNet v1.1 canny, line-art and
  depth, all already local) through `POST /v1/images/generations` at 512×512, 20 steps:
  - Each condition's Canny-edge recall of its control input was 0.92–1.00, against 0.34–0.42 for
    the unconditioned image with the same seed.
  - Measured MLX working memory was 3.1 GB against a 5.95 GB allowance.
  - Refusals returned 400/404 as specified.
  - Cancellation stopped at step 3 of 50.
  - Evidence: `docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1282/`.
- TypeScript: typecheck of shared, services, ui, desktop and the CLI packages; the media, Host,
  schema, panel and CLI tool tests (31 tests).

### Executed (2026-10-11, lint repair and app paths)

- The control section, gallery card, request body and Library note moved out of `ImagesTab.tsx`,
  `orvletEngineMedia.ts` and `LibraryTab.tsx` with behavior unchanged. Before the split, oxlint
  reported 3 `max-lines` errors (506, 434 and 402 counted lines). After it, `pnpm lint` reported
  0 errors. `pnpm typecheck` and `pnpm architecture:check` (0 violations) pass.
- The real acceptance test was rerun with the same numbers: edge F/recall for canny 0.256/1.000,
  line art 0.403/0.971 and depth 0.133/0.923, against 0.088/0.418, 0.123/0.368 and 0.063/0.340
  unconditioned. Peak memory was 3.12–3.84 GB against a 5.95 GB allowance, and cancellation
  stopped at step 3 of 50.
- Real Electron app, isolated home with mock keychain, release engine, local weights. The fixture
  `tests/fixtures/controlnet-panel-desktop-acceptance.mjs` passed:
  - The Images panel lists 3 ControlNets.
  - Control images are chosen through Main's picker ("Choose Control Image", PNG filter).
  - It generates canny (automatic model), depth (explicit model) and line art at strength 0.5,
    and the notes name the ControlNet and strength.
  - Strength 5 is refused in the panel.
- Real agent turn with a scripted provider in the same app. The fixture
  `tests/fixtures/generate-image-control-desktop-acceptance.mjs` passed:
  - GenerateImage ran without control and then with `control_path`/`control_type: canny`, and
    each call was approved once in the UI. The approval lists `control_path`. In the default
    permission mode no separate Read prompt appeared for the workspace file.
  - The agent received "canny ControlNet orvlet/lllyasviel--control_v11p_sd15_canny at scale 1".
  - The saved 512×512 PNG reproduces the reference's edges: Sobel recall 1.00, against 0.38
    unconditioned.

### Not run

- A language model choosing GenerateImage with `control_path` on its own. The agent turn above
  is scripted, and it exercises the real runtime, approvals, Host and engine.
- Stable Diffusion 2.x ControlNets with real weights. The official
  `stabilityai/stable-diffusion-2-1-base` repository no longer serves files (the Hugging Face API
  answers with an authentication error). The thibaud SD 2.1 canny, depth and line-art ControlNets
  are published only as PyTorch pickles (`diffusion_pytorch_model.bin`), and the engine never loads
  pickles. A conversion, or a third-party mirror of the base model, needs an owner decision.
- The packaged or installed app.
