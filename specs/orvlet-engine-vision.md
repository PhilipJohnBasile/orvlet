# Orvlet Engine: image input (vision)

Part of the Orvlet Engine (`specs/orvlet-engine.md`). The engine accepts images in chat requests
for MLX vision-language models and runs them on this Mac with MLX Swift's `MLXVLM`. Nothing is
fetched: an image arrives inside the request, as base64 data, or the request is refused.

## Which models accept images

- A model folder is loaded with the vision loader (`VLMModelFactory`) when its `model_type` is a
  family registered in `VLMTypeRegistry` (by pinned `mlx-swift-lm` or Orvlet's native adapters:
  Qwen2-VL, Qwen2.5-VL, Qwen3-VL and Qwen3-VL-MoE, Qwen3.5/3.6/3.8 with vision, Gemma 3, Gemma 4,
  SmolVLM/SmolVLM2, Idefics3, PaliGemma, Pixtral, Mistral 3, LFM2-VL, FastVLM, GLM-OCR, GLM-4V /
  GLM-4.6V (`glm4v`, `glm4v_moe`), DeepSeek-OCR (`deepseekocr`), DeepSeek-VL2 (`deepseek_vl_v2`),
  Muse Glimmer) and:
  - the family has no text-only implementation (`LLMTypeRegistry`), or
  - the folder has a `vision_config` in `config.json` and a `preprocessor_config.json` or
    `processor_config.json`. Text-only conversions that keep a `vision_config` without a processor
    stay on the text loader, as before.
- A GGUF model is loaded with image support via `llama.cpp` `mtmd` when a sibling `mmproj*.gguf`
  multimodal projector is discovered beside it (`GGUFVisionSupport.discoverProjector`), and is
  otherwise text-only.
- Model discovery (`listModels`, Settings → Model library, **Fetch models**) reports the capability
  `vision` for a chat model only when this engine accepts images for it (MLX vision loader or GGUF
  with a discovered sibling `mmproj*.gguf` projector), so the flag always means
  "this engine accepts images for this model". Unsupported entries keep `vision` as information when
  their files declare it. `GET /v1/models` lists `capabilities: ["chat", "vision"]` for those models.
- An Orvlet Engine provider's discovered model carries `supportsImage: true` when the engine reports
  the `vision` capability for that chat model and `supportsImage: false` for every other chat model
  (`packages/services/src/model-provider/orvletEnginePort.ts`). Orvlet then offers image attachments
  for vision models, and for text-only models the agent keeps replacing images with its text note
  ("Media omitted from provider request because the selected model does not support image input"),
  unchanged (`apps/orvlet-cli/packages/core/src/runtime/helpers/media-capability.ts`).
- The engine's image refusals are worded so the agent's image offload
  (`specs/provider-neutral-models.md`, "Images a model rejects") recognizes them ("does not support
  images", "exceeds", "Could not decode the image", "Unsupported image type"): a model that refuses
  (for example a vision model loaded with a quantized cache, or more than 16 images) gets the request
  once more with text notes instead of images.
- A quantized key/value cache (8-bit or 4-bit, `kvBits`) is a text-loader feature. A model that has
  a text implementation too is then loaded with the text loader and does not accept images while it
  is loaded that way; a vision-only family is refused at a quantized cache. A request with images is
  refused (400) with the reason. Status and `GET /v1/models` report what is loaded.

## Request shapes

- OpenAI `POST /v1/chat/completions`: a `user` message's `content` may be a list of `text` and
  `image_url` parts. `image_url` is `{"url": "data:<type>;base64,<data>", "detail"?: "auto" | "low" |
  "high"}` (a bare string URL is accepted too). Only `data:` URLs are accepted: `http`, `https`,
  `file` and every other scheme are refused with 400, never fetched.
- Anthropic `POST /v1/messages`: a `user` message may contain `{"type": "image", "source": {"type":
  "base64", "media_type": "<type>", "data": "<data>"}}` blocks. `source.type` `url` and `file` are
  refused with 400.
- Images are accepted in user messages and in tool results. An image in a system, developer or
  assistant message is refused with 400 (it would otherwise be dropped).
- Images in tool results (row 2163): an Anthropic `tool_result` whose `content` holds `image` blocks,
  or an OpenAI `tool` message whose content holds `image_url` parts, is accepted with the same data
  checks and request-wide limits as a user image. Chat templates read images in user turns, so the
  engine keeps the tool result's text (plus a note that images follow) in the tool turn and places the
  images in one user message right after the run of tool results, naming the tool call ids. Audio,
  video and files in a tool result are still refused. Acceptance: on a vision model with a tool
  template the next reply describes the returned image. State owner: `LocalAPIRequest` parsing
  (`EngineImageInput.toolResultContent`, `hoistToolResultImages`); nothing is stored.
- Responses image input (row 2263): `input_image` parts (`image_url` as a base64 data URL, optional
  `detail`) in a user message or in a `function_call_output` `output` list become the same image
  parts. A remote URL or `file_id` is refused with 400. See
  [orvlet-engine-runtime-parity.md](orvlet-engine-runtime-parity.md).
- Types: `image/png`, `image/jpeg`, `image/gif` and `image/webp`. The declared type and the type
  detected from the bytes must be the same supported type. A mismatched declaration is refused
  with 400 before image preparation, memory admission or inference. An animated GIF or WebP
  contributes its first frame.
- A message's images are placed before its text, as the models' chat templates place them; the
  order of images within a message is kept. Text parts are joined in order.
- The Ollama-compatible `/api/chat` keeps refusing `images` (`specs/orvlet-engine-structured-output.md`),
  and `POST /v1/responses` accepts `input_image` data URLs (row 2263, below).
- Images become `Chat.Message` images in `NativeChatInput` (the single chat-input conversion), so
  `POST /v1/messages/count_tokens` and `/apply-template` render the same prompt, and the model's
  processor inserts its image tokens.
- A draft model is never used for a request with images: it runs the plain generation path
  (vision models cannot have a draft; `NativeDraftModel.check` accepts text models only).

## Limits

| Limit | Value |
| --- | --- |
| Images per request (whole conversation) | 16 |
| One image, decoded bytes | 10 MiB |
| All images, decoded bytes | 24 MiB |
| One image, source pixels | 40 megapixels (each side ≤ 16,384) |
| All images, source pixels | 160 megapixels (4 × 40) |
| Chat request body with images | 40 MiB, of which everything except image data at most 8 MiB |
| Pixels given to the model | ≤ 1,048,576 by default (`detail` `auto`/`high`), ≤ 262,144 (`low`); the ceiling is user-changeable, see "Live image resolution" |

- Larger images are downscaled, keeping their aspect ratio, before the model's own processor
  resizes them (with EXIF orientation applied and transparency composited on white, in sRGB).
  A model's processor may still enlarge an image to its own tile size (SmolVLM, Idefics3).
- Every limit is checked before any model work; a violation is 400 naming the limit. The HTTP
  layer refuses a declared body above 40 MiB with 413 before reading it.
- Limits are checked before decoding, in this order: the image parts (`image_url`, `image`) of all
  messages are counted from the JSON before any image is decoded, so a 17th image refuses the
  request without decoding the first; each image's size is read from its PNG (`IHDR`), JPEG (first
  `SOF` frame header), GIF (logical screen) or extended WebP (`VP8X` canvas) header before ImageIO
  sees the bytes, and a PNG or JPEG whose header declares no valid size is refused; then ImageIO's
  size is checked too; and each image is charged against the request's byte and pixel totals
  (`EngineImageBudget`) before it is decoded, so a request stops at the first image beyond them.
- Memory admission counts 2,048 tokens per image (1,024 at `detail: low`) on top of the text when it
  reserves the turn's key/value cache; the exact prompt, image tokens included, is then checked
  against the context window (400 when it does not fit).
- A request with images never reuses or keeps a prompt cache (`specs/orvlet-engine.md`, "Prompt
  reuse"); it drops its partition's kept cache.

Live image resolution (row 2637): `GET/POST /v1/vision/settings` (master token only; not in any API-key scope) reads and sets
`max_image_pixels` (4,096 to 40,000,000; default 1,048,576). The cap applies to images decoded after the change; `detail: low`
uses the smaller of 262,144 and the cap. The change shows in `/v1/messages/count_tokens` for the next request.

The same ceiling is a desktop setting (row 2637): Settings → Local models → Orvlet Engine →
**Maximum image resolution** (0.25, 0.5, 1 (default), 2 or 4 megapixels), saved as
`orvletEngineImageMaxPixels` (65,536 to 4,194,304) and passed as the engine option
`imageMaxPixels` in `hello` and every `configure`; saving it reconfigures a running engine at once
(absent restores the default). Both paths write the one `EngineImageLimits` store — last writer
wins; the endpoint keeps its wider range. An out-of-range desktop value is dropped by
`buildOrvletEngineOptions` and refused by the schema and the engine. Acceptance: with a vision
model loaded, `count_tokens` for one image returns a lower count after the ceiling is lowered and
the original count after it is restored, without restarting the engine.

## Video input

Ledger row 586. MLX vision models whose processor reads video (SmolVLM/SmolVLM2, Qwen2-VL,
Qwen2.5-VL, Qwen3-VL, Qwen3-VL-MoE and the Qwen3.5/3.6/3.8 dense or MoE vision architectures; `model_type` `smolvlm`, `qwen2_vl`, `qwen2_5_vl`, `qwen3_vl`,
`qwen3_vl_moe`, `qwen3_5`, `qwen3_5_moe`) accept one video per request on `/v1/chat/completions`:

- A user message part `{type: "video_url", video_url: {url: "data:video/mp4;base64,…"}}` (vLLM's
  shape); `video/mp4`, `video/quicktime` and `video/x-m4v`. Only `data:` URLs: the engine never
  fetches. Anthropic Messages and Responses have no video part and refuse one.
- Limits: one video per request (the whole conversation), at most 24 MiB decoded and 10 minutes long,
  and no images in the same request (these processors take one kind of media per prompt). The video
  is written to a private temporary file (mode 0600) that is removed when the request ends; AVFoundation
  checks that it is a playable video with a video track before any model work. Each violation is 400.
- Frames are bounded before any is decoded, per model type: SmolVLM/SmolVLM2's processor samples at
  most 20 frames at its fixed 384-pixel size (admission counts 96 tokens per frame, 1,920 in all);
  Qwen2-VL, Qwen2.5-VL, Qwen3-VL and Qwen3.5-family vision models get an explicit frame count of 2 frames per second, rounded to an
  even number between 2 and 32, each downscaled to fit 448 × 448 pixels before the model's own
  resizing (admission counts 256 tokens per pair of frames, at most 4,096). The runtime's default
  (2 frames per second without a limit) is never used, so a 10-minute clip is 32 frames, not about
  1,200. AVFoundation reads the duration and the video track's size first: a track larger than
  4,096 pixels on a side is refused (400) without decoding a frame. The exact prompt is then checked
  against the context window. The same check and plan apply to every path that renders a video:
  generation and the token utilities (`/apply-template`, `/v1/messages/count_tokens`,
  `/v1/responses/input_tokens`). The one conversion into the model's input
  (`NativeChatInput.userInput`) refuses a video that has no plan, so no path can reach the runtime's
  default.
- A text model, a model whose processor does not read video, and every GGUF model refuse video with
  400 naming the reason. A request with a video never uses or keeps a prompt cache.

## GGUF vision projector download (row 2457)

A GGUF variant lists the repository's `mmproj*.gguf` in its own folder as `projector` (F16 first, then BF16, then the smallest; it must list a
SHA-256). `startDownload` with `withProjector: true` downloads it with the model, verified like every file, and the install record
(`.orvlet-model.json`) names it as `projector`; a repository that lists none refuses the request (`unavailable`). Projectors and drafters
are never models in the Library: `GGUFArtifactSet.isPrimary` skips them. The engine's own chat path still refuses images for GGUF (below);
a projector is for a llama.cpp server the user runs or launches (`--model <gguf> --mmproj <projector>`).

## Not done (follow-ups)

- GGUF vision through llama.cpp's `mtmd` (a projector `mmproj-*.gguf` beside the model): the library
  is linked for Qwen3-ASR, but the chat path (templates, tool calls, grammar, log-probabilities,
  streaming) would have to evaluate media chunks, which is not cheap to add or verify. GGUF models
  stay text-only and refuse images with 400.
- Remote image URLs (the engine never fetches), audio for models other than Gemma 4 Unified (see
  [orvlet-engine-audio-input.md](orvlet-engine-audio-input.md)), video on GGUF.

## Verification

- `swift test` (`VisionInputTests.swift`): OpenAI and Anthropic parsing, remote and non-`data:` URL
  refusal, media-type and byte checks, per-image, per-request, pixel and body limits, images outside
  user messages, the image count checked before decoding (17 undecodable images are refused for
  their number), the request-wide pixel total, header sizes refused before decoding (a PNG and a
  JPEG whose headers declare oversized frames over junk data), the downscale bound, the loader decision for vision families, and images refused
  for a text model.
- `VisionModelTests.swift` runs when `ORVLET_ENGINE_TEST_VISION_HOME` names a home whose Hugging Face
  cache holds `mlx-community/SmolVLM2-500M-Video-Instruct-mlx`: a red square with white text drawn
  with CoreGraphics is described through `/v1/chat/completions` and `/v1/messages`, and the answer
  must mention red; `/v1/models` lists `vision`. A short MP4 (solid red frames written with
  AVAssetWriter) sent as `video_url` must be described as red.
- Observed on 2026-09-29 (Apple silicon, debug `swift test`, SmolVLM2-500M-Video-Instruct-mlx): the
  red image was answered "Red." (OpenAI) and "The image is red." (Anthropic), the blue image "Blue.".
- `tests/orvlet-engine-vision.test.ts`: `supportsImage` from the engine's capabilities (MLX only),
  discovery pinning it in the model configuration, and the text note policy for text-only models.

The Qwen3.5-family video path uses the pinned Qwen3VL processor and its model-specific vision configuration. The existing 256-token allowance per pair conservatively covers its 16-pixel patches at 448-pixel maximum size. Text-only conversions and quantized-KV text fallback still refuse video. Current end-to-end qualification is recorded per downloaded checkpoint, not inferred from the family name.

## Full video analysis

See [Full video understanding](video-understanding.md) for complete-timeline attachment processing, local transcription, bounded visual sections, progress and saved reports. This is separate from the single-request short-clip input limits.
