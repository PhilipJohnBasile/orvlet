# Orvlet Engine: local image generation

## Goal

The Orvlet Engine (`specs/orvlet-engine.md`) generates images from text on this Mac, with MLX on
Metal, from diffusers-format models already on disk. Orvlet uses it in three places: an **Images**
panel, a `GenerateImage` agent tool, and the Model library, which marks image models and lets the
user choose the one the engine serves. Nothing is downloaded, uploaded or sent anywhere; the engine
keeps its loopback, token and `Origin` rules unchanged.

## Families

| Family | Pipeline (`model_index.json` `_class_name`) | Components the engine implements |
| --- | --- | --- |
| FLUX.1 [schnell] and [dev] | `FluxPipeline` | T5 v1.1 encoder, CLIP text encoder (pooled), the rectified-flow transformer (dual- and single-stream blocks, 3-axis rotary positions, [dev]'s guidance embedding), `AutoencoderKL` decoder, flow-matching Euler sampler (fixed shift, and [dev]'s resolution-dependent shift) |
| Stable Diffusion 1.x/2.x (epsilon prediction), including distilled UNets such as `segmind/tiny-sd` | `StableDiffusionPipeline` | CLIP text encoder, configuration-driven `UNet2DConditionModel` (cross-attention and plain blocks, optional mid block), `AutoencoderKL` decoder, declared PNDM or DPM-Solver++ (2M) with classifier-free guidance |

- Weights are loaded only from safetensors (single files or sharded with an index). PyTorch pickles
  (`.bin`, `.ckpt`, `.pt`) are never loaded, because reading them can run code; such a folder is
  listed as unsupported with that reason. Parameter names are diffusers' and transformers'
  (transformers 5's unprefixed CLIP names are accepted too).
- Precision: FLUX runs in bfloat16 as it ships (transformer, both text encoders and, as diffusers
  does, the VAE). Stable Diffusion runs its UNet and text encoder in float16 and its VAE in float32
  (diffusers' `force_upcast`).
- Stable Diffusion honors recognized scheduler declarations: skip-PRK PNDM with epsilon
  prediction and leading timesteps, or the existing DPM-Solver++ (2M) alternative, from the
  checkpoint's own noise schedule. Unknown declarations and unsupported PNDM variants are
  refused. Component fixtures without a declaration retain DPM, and an internal initializer
  can explicitly choose DPM for a recognized configuration. `v_prediction` checkpoints
  (SD 2.x 768) and SDXL remain refused. See `hf2000-diffusion-batch-acceptance.md` for bounds
  and the separate original-checkpoint acceptance gates.
- Tokenizers: CLIP's byte-level BPE is implemented in the engine (`vocab.json` and `merges.txt`, or
  `tokenizer.json`); T5 uses swift-transformers with `tokenizer_2/tokenizer.json`.

### FLUX.1-schnell on this Mac (2026-09-26)

The Hugging Face cache on the development Mac has `models--black-forest-labs--FLUX.1-schnell` with
only `refs/main` (commit `741f7c3ce8b383c54771c7003378a50191e9efe9`) and no `snapshots` or `blobs`:
every file is missing (`model_index.json`, `scheduler/`, `text_encoder/` (CLIP-L, about 246 MB),
`text_encoder_2/` (T5-XXL, two shards, about 9.5 GB), `tokenizer/`, `tokenizer_2/`,
`transformer/` (three shards, about 23.8 GB), `vae/` (about 168 MB)). No other copy of FLUX weights
exists on the Mac, and nothing was downloaded. A real FLUX.1-schnell generation was therefore not
run; the FLUX implementation is verified against diffusers on a random-weight model of the same
architecture (below). The engine does not list an entry that has no snapshot.

## Provenance and license

- New Orvlet code (Apache-2.0) in `packages/desktop/native/orvlet-engine/Sources/OrvletEngine/Images/`.
  The layer structure, parameter names and order of operations follow Hugging Face diffusers
  (`FluxTransformer2DModel`, `UNet2DConditionModel`, `AutoencoderKL`, `FluxPipeline`,
  `StableDiffusionPipeline`, `FlowMatchEulerDiscreteScheduler`, `DPMSolverMultistepScheduler`, `PNDMScheduler`) and
  transformers (`CLIPTextModel`, `CLIPTokenizer`, `T5EncoderModel`), both Apache-2.0. No source file
  was copied from them; they are credited, with their license texts, in
  `third-party/orvlet-engine/sources.json` because the engine's files are written against them.
  mflux (MIT) is installed in a separate Python environment on the development Mac and was not used.
- The earlier project's Python image generation (`generate_image_worker.py`, `generate_image_mflux_worker.py`,
  `ImageJobPlanning.swift`, `MediaStudio*.swift`) is not used in Orvlet; none of it is copied.
- Not used: mlx-swift-examples' Stable Diffusion (it covers SD 2.1/SDXL-Turbo only, and it is not
  on this Mac).
- Models keep their own licenses (FLUX.1 [schnell] Apache-2.0, FLUX.1 [dev] non-commercial,
  Stable Diffusion checkpoints CreativeML OpenRAIL-M and others); the Library shows the license of
  the model card next to the weights, as for chat models. Orvlet ships no weights.

## Models on this Mac

- Discovery (`ImageModelFiles.discover`, read-only): diffusers folders in the Hugging Face cache
  (`refs/main` snapshot, else the newest snapshot that has a `model_index.json`) and in Orvlet's
  models folder. Catalog entries have `format: "diffusers"` and `kind: "image"` with
  `capabilities: ["image"]` when the folder holds every component of a supported family in
  safetensors, else `kind: "unsupported"` with the reason (missing component, pickle weights,
  another pipeline class).
- Chat listings (`/v1/models` chat entries, **Fetch models**) never include image models.

## Choosing the image model

- The image model is a **setting**, like the embedding encoder: Settings → Model library → Library
  → **Use for images** on an image row stores `orvletImageModel`; **Stop using for images** clears
  it. Main passes it to the engine as `options.imageModel` in `hello` and `configure`.
- An API request cannot choose or swap it. `model` may be omitted or must equal the chosen id (else
  404 naming the chosen one). Without a choice the answer is 400 "No image model is chosen. Choose
  one in Orvlet: Settings → Model library → Use for images." A chosen id that is not on this Mac is
  404; one that is not loadable is 400 with the reason.
- `/v1/models` lists the chosen model (when it is on this Mac and loadable) with
  `capabilities: ["images"]`, `family` and `loaded`.

## Options of the chosen model

Row 1501 (v295 case "image controls by provider surface"). The only image endpoint Orvlet has is
this engine on this Mac, so "the selected endpoint" is the chosen image model on the engine.

- Every image catalog entry carries `imageOptions`, read from the model's own configuration files
  before it is loaded (`ImageModelOptions.read`, `ImageModelOptionsRow1501.swift`), never from its
  name: `family`, `familyName`, `nativeWidth`/`nativeHeight` (what `auto` makes), `sizeMultiple`,
  `minSide` 256, `maxSide` 4096, `maxPixels` 4096×4096, `maxImages` 4, `defaultSteps`, `maxSteps`,
  `guidance`, `negativePrompt`, `editing` (with `editingReason` when false) and `control`
  (ControlNet). Stable Diffusion: multiple `8·2^(UNet down-samplings)`, native side
  `max(multiple, 8·sample_size)`, guidance, negative prompt and ControlNet, editing when its VAE has
  `use_quant_conv`. FLUX.1: multiple 16, native 1024, guidance only with `guidance_embeds` ([dev]),
  no edits, no ControlNet. FLUX.2 Klein: multiple 16, native 1024, guidance and negative prompt only
  when not distilled, no edits, no ControlNet. A configuration the engine cannot read gives no
  options; the entry stays listed and the route reports the problem at load.
- The options read from files must equal the loaded pipeline's own limits
  (`ImageModelOptions.of(pipeline)`); an env-gated test compares them on real folders.
- The Images panel offers only those: the size presets the family accepts (side range, multiple,
  pixel count; `auto` is labeled with the native size), an **Images** count from 1 to `maxImages`
  (sent as `n`), steps up to `maxSteps` (placeholder "Default (N)"), the guidance field disabled
  ("Not used") when the model takes none, the control image section replaced by a sentence when the
  model takes no ControlNet, and **Edit…** on gallery cards only when the model can edit (otherwise
  "Edit… is not offered with this model." and the reason). It shows one line: "<family> on this Mac:
  sides 256–4096 pixels in multiples of N, 1–4 images per request, Edit… / no edits, guidance / no
  guidance, up to N steps." and says nothing in it describes a cloud image service. A choice that
  the newly chosen model does not accept falls back to its default rather than being sent. An
  engine without `imageOptions` keeps the earlier controls (every preset, no count); the engine
  still checks every request.

## Output check

Orvlet checks every answer against what was asked before it reports success
(`engineImageOutputProblem`): the number of images equals the requested count, the reported size
equals the requested size (or the source's size for an edit without a size), and each PNG's own
IHDR width and height equal it. The media client checks inline (`b64_json`) PNGs; Main's Images
panel handler reads the first 24 bytes of each saved file. A mismatch is an `output_mismatch`
failure ("Output does not match the request: Image 2 is 768×768, not the 1024×768 asked for."),
never a success; files the engine already saved stay in the gallery.

## Failures

The engine's non-streamed image errors carry `code` as well as `message` (streamed errors already
did). The family refusals of a loaded pipeline (an edit, guidance, a negative prompt or ControlNet a
family does not take, a side that is not a multiple of the family's multiple, more steps than its
maximum) are `unavailable_capability` (still 400), while a malformed request stays
`invalid_input`. Orvlet labels a failure from status and code only (`classifyEngineImageFailure`):
"Not supported by this image model" (`unavailable_capability`), "No image model chosen", "Invalid
request", "Image model not on this Mac" (404), "Orvlet Engine access check" (401/403: the engine's
own token, loopback and `Origin` rules), "Orvlet Engine busy or short of memory" (503), "Model
files changed" and "Output does not match the request". The local engine has no account, plan,
entitlement, preview program or provider retirement, so none of its answers is ever labeled as one,
and nothing is inferred from a model or family name; a missing model is "not on this Mac", not
retired. Each request is sent once: no retry, no other model, endpoint or provider. Provider
lifecycle records (`specs/model-capability-lifecycle.md`) belong to chat providers and are not
applied to engine image models.

## Loading rules

- The chosen model loads on the first image request, as the embedding encoder does; that is the only
  load an image request can cause. An image request never loads, replaces or unloads a chat model or
  the embedding encoder.
- Loading checks each weight file's size, inode and modification time before and after the load and
  before every generation; a model whose files changed is released and the request fails with 503
  (`provider_changed`). (Chat models also hash their files; multi-gigabyte image pipelines are not
  hashed at load.)
- The image model stays loaded until `idleUnloadSeconds` pass without an image request, `unload`
  (which releases every model), a `configure` that chooses another image model or none, a chat model
  load (below), or shutdown.
- Status (`status`, `GET /v1/models/status`) reports `imageModel` (the loaded image model's id);
  `loadingModel` names it while it loads, and `state` is `busy` while it generates.

## Memory

Decided 2026-09-26:

- The image model is admitted by the same `EngineGovernor`: while loading, its weights plus 512 MiB
  resident and its weights again as transient loading memory; during a generation, working memory of
  1 GiB plus 12 KiB (Stable Diffusion) or 8 KiB (FLUX) per output pixel. The Stable Diffusion figure
  is measured (below); the FLUX figure is an estimate.
- **An image request never evicts the chat model.** When the image model would fit only if the
  loaded chat model were unloaded, the request is refused with 503 `resource_pressure` and a message
  naming both sizes and the chat model, and saying how to unload it (Settings → Local models →
  Unload). When it can never fit the engine's budget the refusal is 400 ("Choose a smaller image
  model"). Critical memory pressure refuses as for chat.
- **A chat model load releases an idle image model** (loading is exclusive with generation, so the
  image model is never in use then). The next image request loads it again.
- The engine bounds MLX's buffer cache to 256 MiB when an image model loads (as for chat models) and
  clears it after every image; the VAE decoder is evaluated layer by layer so that full-resolution
  intermediates do not all stay alive.

## Media work and chat (row 2648)

An image generation holds the engine turn while it loads and computes, so MLX never overlaps chat.
At every denoising step boundary it checks whether another request is already waiting; if one is,
it gives the turn away, lets that request finish, then takes the media turn back and continues. A
chat or agent request therefore starts while an image job runs instead of after it, and the job's
own progress is unchanged. The hand-off is bounded by one denoising step (plus the waiting
request's own prefill); it never leaves the image model without its turn on cancellation, and a
chat model load during a running generation no longer drops the image model.

Apple speech synthesis and on-device transcription run in the speech host's own queue, not the model
turn, so they do not block chat at all. Whisper and neural speech still take the model turn.

Acceptance: `MediaYieldRow2648Tests` proves a queued request is admitted from a denoising step and
that an unwaited yield keeps the turn. Real run (`docs/parity-workstreams/receipts/w65-20261030/2648/run.json`):
Qwen3-0.6B-4bit at 1024 tokens and Stable Diffusion 1.5 in one release engine; chat's first token
was 25 ms and 21 ms idle, **46 ms** while a 256x256, 30-step image job ran (1.58 s), and 21 ms while
a 4,800-character Apple speech synthesis ran (0.92 s).

## API: `POST /v1/images/generations`

Same listener, token, loopback `Host` and `Origin` refusal as every route; body at most 64 KiB.

| Field | Meaning |
| --- | --- |
| `prompt` | 1–4,000 characters, not blank |
| `model` | optional; must be the chosen image model |
| `n` | 1–4 images (generated one after another; seeds `seed`, `seed+1`, …); the Images panel's **Images** count |
| `size` | `WIDTHxHEIGHT`, each side 256–4096 and a multiple of 8, at most 16,777,216 pixels (4096×4096; row 2601). With `image` or `mask`, at most 2048×2048 pixels (4,194,304). `auto` or absent = the family's native size (FLUX 1024, Stable Diffusion its `sample_size`×8); with `image` and no `size`, the output matches the first reference image's dimensions. Families narrow the multiple: FLUX 16, Stable Diffusion 8·2^(UNet down-samplings) (32 for tiny-sd, 64 for SD 1.5) |
| `steps` | 1–100; default FLUX [schnell] 4, [dev] 28, Stable Diffusion 25; family maximum FLUX 50, Stable Diffusion 100 |
| `seed` | 0–4294967295; absent = random, always reported per image |
| `guidance_scale` | 0–30; Stable Diffusion (default 7.5) and FLUX [dev] (default 3.5). Refused for FLUX [schnell] |
| `negative_prompt` | Stable Diffusion only |
| `response_format` | `b64_json` (default; nothing is written) or `url` (below) |
| `stream` | `true`: server-sent events (below) |
| `output_format` | only `png`; `quality` only `auto`/`standard`; `style` refused |

Any other field is refused with 400 naming it. The answer:
`{created, model, data: [{b64_json | url + path, seed}], size, steps, guidance_scale?, output_format: "png", timings: {generation_seconds, load_seconds}}`.
Status codes follow the engine's rules (400, 401, 403, 404, 503 with `Retry-After`, 502).

**Streaming** (`stream: true`): after the checks that need no model (the choice, the name), the
answer is `text/event-stream` with `image_generation.loading` `{model}` when the model loads,
`image_generation.progress` `{phase: encoding|denoising|decoding, step, steps, image_index, images}`
for each phase and every denoising step, then `image_generation.completed` with the answer above,
or `error` `{error: {message, code, status}}`. A client that hangs up cancels the generation between
steps.

## Outputs

- `b64_json` returns the PNG inline and writes nothing.
- `url` writes each PNG only to the engine's own folder `{stateDirectory}/images`
  (`{dataRoot}/engine/images`, folder 0700, files 0600), under a name the engine chooses
  (`image-<UTC yyyyMMdd-HHmmss>-<8 hex>.png`), created exclusively without following links; the
  answer carries its `file://` URL and path. No request field names a path. The folder is refused
  (nothing written) when it is a link or resolves outside the state directory. The newest 200
  images are kept; older ones are deleted. Without a state directory `url` is refused.
- The Images panel uses `url` (its gallery is that folder); the agent tool uses `b64_json` and writes
  the file itself, into the workspace, under its Write permission (below).

## Orvlet features

### Model library

- Library rows of image models show an **Image** badge (and the family); **Use for images** /
  **Stop using for images** set `orvletImageModel`. Image rows have no Load in Engine.
- The Library sorts chat models first, then image and embedding models.

### Images panel (Settings → Model library → Images)

- Prompt, size (square and common aspect presets the chosen model accepts), **Images** (1 to the
  model's maximum), steps, seed (blank = random),
  guidance (blank = model default), and user-selected local diffusion LoRAs with individual scales
  (`orvlet-engine-image-diffusion-loras.md`); **Generate**, with progress (loading, step n of m, decoding) and **Cancel**. Without a chosen
  image model the panel says so and links to the Library.
- Gallery: the images in the engine's images folder, newest first, with **Save…** (a save dialog;
  the copy is written where the user chooses), **Copy** (the image to the clipboard) and **Show in
  Finder**. Seeds, size and steps of images made in this window are shown with them.
  Content Credentials (`specs/media-content-credentials.md`): each card shows whether the PNG carries
  C2PA credentials and can verify them locally; **Save…** compares the credentials of the original and
  the copy and reports the outcome; **Copy** says when the clipboard drops the original's credentials.
- **Edit…** on a gallery card opens the image canvas (row 1283): a brush paints the area to
  regenerate over the image (brush size, **Erase**, **Undo**, **Clear**, **Invert**), and optional
  **Extend** margins (0, 64, 128 or 256 pixels per side) enlarge the canvas for outpainting. A new
  margin is always part of the mask and is seeded by repeating the nearest edge pixels. The edited
  side lengths stay multiples of 8 from 256 to 2048 and at most 2048×2048 pixels; a choice outside
  that is refused before anything is sent. **Fill** sends the composed source PNG, a black-and-white
  mask PNG of the same size (white changes, black is kept), the prompt, strength (default 0.75),
  steps and seed through `generateEngineImage`; the engine writes the result into its images folder
  like any generated image, so it appears in the gallery and survives a restart. Nothing is painted
  outside the canvas, and the source image file is never changed. The result is shown beside the
  source with **Save…** (the same save dialog) and **Edit result** (reopens the canvas on the new
  image for another pass); any gallery image can be reopened in the canvas later. **Edit…** is offered only
  when the chosen model's options say it can edit; a model that cannot (FLUX.1, FLUX.2 Klein, a
  decode-only VAE) still answers a direct request with the engine's refusal and nothing is written.
- Everything runs through Main (`generateEngineImage`, `cancelEngineImage`, `listEngineImages`,
  `readEngineImage`, `saveEngineImage`, `copyEngineImage`, `revealEngineImage` platform operations);
  the renderer never sees the engine's token. Main accepts only file names of the engine's own
  pattern and resolves them inside `{dataRoot}/engine/images`.

### `GenerateImage` agent tool

- Offered in local desktop sessions only when an image model is chosen (`orvletImageModel`), through
  the session runtime preference `imageGeneration: {enabled, model}`; never on remote hosts (their
  Host has no engine).
- Input: `prompt`, `path` (a new `.png` file in the workspace), optional `size`, `steps`, `seed`,
  `source_path` (a PNG image to edit), `mask_path` (a PNG edit mask; requires `source_path`), and
  `strength` in `(0, 1]` (requires `source_path`, default `0.75`). Without a source this remains
  text-to-image. With a source and no explicit size, the output keeps the source dimensions; an
  explicit size resizes the source and mask together. White mask pixels may change; black pixels
  preserve the decoded source RGB pixels exactly in the output, and gray pixels blend between the
  generated and source pixels. The engine composites the source again after VAE decoding because
  latent preservation alone cannot guarantee pixel identity. The source and mask are never overwritten.
- Permission: the output path uses Write's category (`edit`, pattern source `path`) and the same
  approval as Write for that path, including plan and read-only modes refusing it. Each supplied
  source and mask path separately passes through Read's permission flow before any input bytes are
  read: Read deny/ask rules, secret-file approval, and private-state refusal continue to apply. The
  path as written and its resolved real path must both remain inside the active workspace; a path
  outside it or a symbolic link that resolves outside is refused. A Write approval does not grant
  Read access, and a Read approval does not grant permission to write the output. The output remains
  confined to the workspace and is created exclusively.
- It is in the Compact prompt profile (used for local models), like KnowledgeSearch: it is
  registered only when the user chose an image model, a capability they set up.
- The Host generates through the local engine (`b64_json`), validates the PNG, and the agent writes it
  with the file-system port (`writeBinaryFile`, parents created, created exclusively). Source and
  mask bytes are transient bounded inputs to the existing loopback request; they are not persisted or
  sent to a cloud image provider. Stable Diffusion 1.x/2.x with VAE `use_quant_conv` enabled performs
  img2img and masked inpainting through its local VAE encoder and denoiser. FLUX and decode-only VAE
  configurations reject edits before model loading with an explicit unsupported-capability error.
  The result text names the path, size, model, seed, steps and
  time; the transcript card parses it and shows the image read from the workspace file
  (`fileService.readMediaPreview`). Successful `GenerateImage` tool rows stay pinned outside the
  collapsed "Worked for…" work history (and stay visible in "Hide tool calls" reading mode) so
  generated and edited images remain immediately visible in the transcript. The transcript card
  recognizes both direct and namespaced (`mcp__*__generate_image`) calls, displays transparent
  cut-out results (`background: "transparent"`) over the shared checkerboard backdrop, surfaces
  `source_artifact` and ControlNet inputs, opens Before/After edits as a single 2-item gallery in
  `ImagePreviewDialog`, and provides quick **Copy image**, **Save image…**, and **Show in Finder**
  actions (through `IPlatformService`). Completed `Read` tool rows targeting workspace image files
  also offer a workspace-confined (`withinRoot`) inline thumbnail preview opening the lightbox. In
  chat Markdown, lone wide or tall images render aspect-preserving (`object-contain`, bounded width
  and height) with hover quick actions and message-wide lightbox gallery navigation, and local
  workspace-confined audio/video embeds render inline players. See `specs/orvlet-engine-image-editing.md`
  for request limits, image validation, model capability and failure behavior.

## Verification

- `swift test` (`ImageGenerationTests.swift`, `ImageEditingTests.swift`): request validation and size limits; family limits and
  defaults; the memory policy (fits, critical pressure, larger than the budget, blocked by a chat
  model with the chat model named, crowded); output confinement (folder and file modes, a link or a
  file in place of the folder refused with nothing written, pruning to 200); schedules against
  diffusers values; discovery (a FLUX folder, pickle weights, a missing tokenizer, a cache entry with
  only `refs/main`); the HTTP route with a stand-in pipeline (401 without the token, 403 with an
  `Origin`, a PNG of the requested size, another model refused with the loaded one kept, `url` files
  confined to the folder, streamed progress, `/v1/models`); no model chosen (400); the choice
  changing releases the model.
- `swift test` (`ImageParityTests.swift`, with `ORVLET_ENGINE_TEST_IMAGE_REFERENCE` and
  `ORVLET_ENGINE_TEST_TINY_SD`): the Swift pipelines against diffusers 0.40 / transformers 5.17
  (PyTorch, CPU, float32) on the same weights and inputs, on MLX's CPU and GPU.

- `apps/orvlet-cli/packages/core/test/generate-image-tool.test.ts` and
  `apps/orvlet-cli/packages/core/test/generate-image-input-read-permission.test.ts`: registration
  only with the Host's port; Write's permission category (GenerateImage decides exactly like Write
  for the destination in plan, build, edit, auto and yolo, with Edit deny, allow and ask rules); each
  source/mask path receives an independent Read-category decision; input bounds; a new PNG written
  through the real file-system adapter; an existing file never replaced (and refused before
  generating); a path outside the workspace refused; no port → unavailable.
- Row 1501 (v295): `ImageModelOptionsRow1501Tests.swift` (options of SD, decode-only SD, FLUX
  [schnell]/[dev] and unreadable folders in the catalog JSON; family refusals are
  `unavailable_capability`; env-gated `ORVLET_ENGINE_TEST_IMAGE_OPTIONS_FOLDERS` compares options
  with loaded pipelines), `tests/engine-image-options-row1501.test.ts` (options parsing, sizes and
  counts, `n`, the output check, failure kinds with one request each),
  `packages/ui/test/imageModelOptions.row1501.test.tsx` (the mounted panel per model) and the
  real-engine run `tests/fixtures/image-controls-real-engine.row1501.ts`.
- `tests/orvlet-engine-images.test.ts`: the service client against a loopback fake engine (request
  shape, streamed progress, refusals, a non-PNG answer), the Host generator, schemas, Main's
  images-folder confinement (links, traversal and foreign names refused), the engine options, the
  Images panel's helpers.

### Measured (2026-09-26, Apple M5 Max, 128 GB, macOS 27.0)

- Parity with diffusers 0.40 / transformers 5.17 (float32, same inputs). MLX CPU: FLUX T5 prompt
  embedding 2.2e-6, CLIP pooled 3.3e-7, transformer 2.0e-6, [dev] transformer 4.1e-6, final latents
  after 4 steps 5.8e-7, image 9.5e-7 (max abs difference relative to the largest value); T5 and CLIP
  token ids identical for three prompts (including punctuation, accents, an emoji and a literal
  `<|endoftext|>`); T5 position buckets identical; flow-matching sigmas within 1e-6. Stable Diffusion
  (segmind/tiny-sd real weights): text encoder 4.7e-7, UNet 2.3e-6, VAE 4.8e-6, final latents after
  4 DPM-Solver++ steps with guidance 7.5: 4.0e-4, image 7.4e-4; DPM timesteps identical and sigmas
  within 1e-4 for 4 and 20 steps. MLX GPU: components within 2.2e-3; the guided SD pipeline's image
  differs by a mean of 0.0096 (of 1.0) because guidance multiplies the GPU's float32 rounding.
  FLUX in bfloat16 against the float32 reference: mean image error 0.002.
- Real generation, segmind/tiny-sd (converted offline to safetensors in a scratch cache), release
  engine through `POST /v1/images/generations`: 512×512, 4 steps: first request 2.98 s
  (0.22 s load, Metal shader compilation included), second 0.70 s; engine process peak footprint
  3.94 GB, MLX peak 4.21 GB. 768×768, 20 steps with Qwen3-8B-4bit loaded as the chat model: 6.2 s
  each, both models resident, peak footprint 12.2 GB. Debug build (swift test): 512×512, 20 steps:
  1.94 s.
- Real desktop (one isolated instance, `--use-mock-keychain`, release engine, a scratch home whose
  Hugging Face cache held the converted tiny-sd and a read-only link to mlx-community/Qwen3-8B-4bit):
  Model library → Library listed tiny-sd with the Diffusers and Image generation badges and
  Use for images; Add as provider listed only the chat model. Images: prompt, native size, 20 steps,
  seed 42 → progress (step n of m, Decoding…), "Generated with segmind/tiny-sd in 2.5 s, model loaded
  in 0.2 s", and a gallery card with the image, prompt, size, steps and seed. An agent task on
  Qwen3-8B-4bit ("Ask before changes") called GenerateImage for `images/lighthouse.png`, the approval
  prompt appeared, and after Allow the PNG was written to the workspace (420 KB) and the card showed
  the image with its size, model, seed, steps and time. Not exercised in the app: Save…, Copy and
  Show in Finder (they open a dialog, write the clipboard or open Finder; Main's confinement is
  unit-tested), Cancel, a refusal because of the chat model (unit-tested), FLUX (no weights).
- Re-run 2026-10-06 on the current source (`ImageGenerationTests/generatesWithARealModel` with
  `ORVLET_ENGINE_TEST_IMAGE_HOME`/`MODEL`): segmind/tiny-sd converted to safetensors by a restricted unpickler
  that resolves only state-dict globals (no checkpoint code runs), through `POST /v1/images/generations`:
  512×512, 20 steps, 2.02 s first request (0.22 s load), 1.88 s second; MLX peak 4.34 GB. The opt-in masked
  inpainting test (`ImageMaskInpaintingRow1283ReviewerTests`) passed on the same weights.
- Repeatable real-chat-model desktop check (row 329):
  `tests/fixtures/generate-image-real-chat-model-desktop-acceptance.row329.mjs` serves a local GGUF
  through llama.cpp's `llama-server` (own loopback port, `--jinja`, `--offline`) as the fixture
  provider, selects a local image model from a cloned Orvlet models folder, asks for a picture in
  the composer, answers the approval once, and requires the PNG in the workspace, a finished turn,
  the "Generated image" kind label and a loaded inline preview whose facts name the image model.
  Isolated HOME and profile, `--use-mock-keychain`, one Electron, llama-server killed by process group.
- Before the buffer-cache bound and the layered VAE decode, one 512×512 image left 15 GB in MLX's
  cache (footprint 16.3 GB); after, 2.3 GB.

## Transparent backgrounds and conversation images (row 1882, extends row 880)

- `GenerateImage` takes `background: "transparent"`. The image model draws opaque pixels, so the prompt
  is extended to ask for the subject on a plain solid white background and the protocol port
  (`image-generation-port.ts`) then runs `removeUniformBackground` (`adapters/src/image/background-removal.ts`):
  the dominant border colour (at least 60% of the border) is found, every pixel connected to the border
  within a small colour tolerance becomes transparent, and the edge is softened so no halo remains.
  Areas of the same colour enclosed by the subject stay opaque. A border that is not mostly one colour
  fails with advice to generate on a solid background; the file is not written. The result reports a
  transparent background, and the saved PNG has an alpha channel. This is a cut-out of a plain background,
  not subject segmentation: a subject that touches the border or shares the background colour loses
  those parts.
- An image already in the conversation can be edited. A pasted or attached image kept as a conversation
  artifact is shown to the model as `[Image: source: <path>; artifact: orvlet-artifact://...]`; passing that
  address as `source_artifact` (instead of `source_path`) reads the PNG through the session's artifact store.
  No file permission is involved because the user already gave the image to this conversation; it must be
  a PNG of at most 20 MB, otherwise the tool says to convert it. `mask_path` and `strength` work with it,
  and a control image cannot be combined with it. An image on disk uses `source_path` as before, and an
  image the tool generated earlier is edited through the exact path its result names (row 1875).
- Tests: `apps/orvlet-cli/packages/core/test/generate-image-transparent-artifact.row1882.test.ts`.

## Transparent PNG output, JSON captions and planned families (rows 2652, 2653, 2654)

Added 2026-10-31 (sub-lane q1-app-sub-b). All three are UI, schema and listing work in the Images
panel; none needs a new Swift pipeline, and none claims one exists.

### Transparent PNG output (row 2652)

- `imageOptions.transparency` (optional boolean) is what the engine reports when a model draws a real
  alpha channel. It is never inferred from a model name; absent means "not reported".
- `pngAlphaInfo` (`engine-image-alpha.ts`) reads the PNG header and chunks before `IDAT`: colour type
  4 or 6 is an alpha channel, a `tRNS` chunk is a colour key or palette alpha. The renderer then decodes
  the image on a canvas (`imageAlphaMeasure.ts`) and counts pixels with alpha below 255.
- A gallery card whose PNG can be see-through is drawn over the same checkerboard as the preview pane
  (`components/transparencyCheckerboard.ts`) and says "Has an alpha channel" (header only) or
  "Transparent: N% of pixels see-through" / "Alpha channel, fully opaque" (measured), followed by
  "Save… keeps it." An RGB PNG gets the normal backdrop and no statement.
- **Save…** copies the engine's file with `copyFile` (`orvletEngineImages.ts`), so the exported PNG is
  byte-for-byte the original and keeps its alpha channel; nothing re-encodes it. **Copy** puts pixels on
  the clipboard through Electron's `nativeImage`, which is not the file.
- Not claimed: the Orvlet Engine implements FLUX.1, FLUX.2 Klein and Stable Diffusion 1.x/2.x, none of
  which draws an alpha channel, so no engine model reports `transparency: true` on this Mac. The
  `GenerateImage` tool's cut-out (row 1882) is a separate, post-processing path.

### Structured JSON captions (row 2653)

- A model whose catalog entry reports `imageOptions.structuredCaption = { format: "json", schema,
  maxCharacters? }` is driven from a form. `schema` is a bounded JSON-Schema subset (`object`, `array`,
  `string`, `number`, `integer`, `boolean`; `properties`, `required`, `items`, `minItems`, `maxItems`,
  `enum`, `minLength`, `maxLength`, `minimum`, `maximum`; depth 6, 48 properties per object). A
  description that does not parse drops only the form; the model's other options remain.
- The form (`ImageStructuredCaptionForm.tsx`) is drawn from the schema: nested objects as groups,
  arrays as add/remove rows (limited by `maxItems`), enums as selects, booleans as checkboxes. A button
  switches to the plain text prompt and back.
- **Generate** runs `buildCaptionPrompt` (`engine-image-structured-caption.ts`): empty optional fields,
  empty rows and empty objects are pruned, strings are trimmed, the value is validated against the
  schema (unknown fields, missing required fields, enums, lengths, ranges, list sizes) and the JSON text
  (compact `JSON.stringify`) must fit `maxCharacters` (at most the 4000-character prompt limit). Problems
  are shown beside the fields and nothing is sent; otherwise the JSON text is the request's `prompt`.
- **The engine's report (row 2653, 2026-11-02).** FLUX.2 was trained on structured JSON prompts, and
  the Klein pipeline encodes the prompt text unchanged, so the engine's catalog reports
  `imageOptions.structuredCaption` for the `flux2-klein` family only (`ImageCaptionSchemasRow2653`):
  `scene` (sentence), `objects[]` (`name`, `description`, `position`), `layout`
  (`framing`, `composition`) and `style` (`medium`, `lighting`, `mood`, `color_palette`), with
  `maxCharacters: 3800`. FLUX.1 and Stable Diffusion are not trained on JSON prompts and report no
  schema, so they keep the plain text prompt. The schema itself is not validated by the engine: an
  invalid caption is the form's job to refuse, and any prompt under 4000 characters is accepted as text.
- Not claimed: the engine does not parse or check the JSON caption, and a family whose prompt is free
  text never gets the form.

### Kandinsky 6 and SANA-WM listing (row 2654)

- The Images panel lists "Other image families": Kandinsky 6 and SANA-WM (`engine-image-families.ts`).
  A family is listed with or without a checkpoint. A checkpoint placed in the models folder or a Library
  folder is recognised from the pipeline class the engine reports for an unsupported folder (the
  readiness sentence "<Class> is not an image pipeline the Orvlet Engine implements …") or from its Hub
  repository, sized from its files (`sizeBytes`) and given the shared fit verdict
  (`estimateModelFit` with the engine's overhead against this Mac's memory).
- The class patterns (`Kandinsky6…`, `SanaWM…`) are assumptions about names the engine has not yet
  met on a real checkpoint; a checkpoint whose class does not match is still an "unsupported" Library row.
- **Make a test image** is enabled only when the engine reports an `image` model whose
  `imageOptions.family` is the family id. Today the Orvlet Engine has no Kandinsky 6 or SANA-WM
  pipeline, so the row says exactly that and the button stays disabled; Orvlet never labels an
  unsupported folder as runnable.

### Verification (rows 2652-2654)

- Executed: `packages/shared/test/engine-image-rows2652-2654.test.ts` (real RGBA and RGB PNGs built with
  zlib, header reading, byte-identical copy with the decoded alpha plane checked, caption building and
  validation, schema parsing, family listing and fit verdicts) and
  `packages/ui/test/imageRows2652to2654.test.tsx` (the mounted panel: checkerboard and statement for an
  alpha PNG, the caption form end to end with the request's prompt, text-mode fallback, the family
  listing with and without checkpoints).
- Not run: a real engine image with an alpha channel, a real model that takes a JSON caption, a real
  Kandinsky 6 or SANA-WM checkpoint (none exists under `$ORVLET_LOCAL_MODELS_DIR`; the engine has no
  such pipeline), and a packaged Electron run of the panel.

## Follow-ups (not done)

- A real FLUX.1 generation (needs the weights; see above), and FLUX memory figures measured rather
  than estimated.
- Quantizing FLUX at load (4/8-bit) for Macs with less memory; tiled VAE decoding for large sizes.
- LoRA, SDXL, SD 3, FLUX.2.
- Embedding generation settings in the PNG metadata.

User-added Library folders use the same image pipeline inspection and remain read-only (see `specs/model-library-folders.md`). A queued image request resolves its root again after taking its turn; removed or redirected roots cannot reuse an old resident pipeline.
