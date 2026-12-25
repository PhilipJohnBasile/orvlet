# Checkpoint image-processor parity (row2431)

The original criterion is unchanged: images sent to a vision checkpoint use that checkpoint's
resize and normalization settings, with a fixture comparing prepared pixels to its reference
processor. Mean-only comparisons and a known-issue annotation do not establish pixel parity.

Reference collection uses installed public Transformers/Pillow on local checkpoint metadata,
with offline mode and a network-denial guard. It reads no model weights and requests no inference.
Generated RGB images, processor metadata, package/source versions, shapes and complete float32
outputs are retained with hashes. The native fixture uses the same public processor selected by
the production loader, without loading a learned model. It decodes the PNG through the Engine's
inline image admission path and compares every prepared pixel.

Layouts are canonicalized only where the model's actual reference specifies it: Qwen patch/temporal
ordering remains intact; Gemma's raw NCHW tensor is patchified in the reference order and padded to
the declared patch budget. Padding, real spatial dimensions and normalization remain explicit.
Canonicalization cannot discard active pixels, substitute a reference result or change dimensions
to make a mismatch pass. Actual resize/filter/color differences must be repaired at the existing
processor boundary. Unsupported metadata must be explicit rather than silently ignored.

Existing per-model processors own preprocessing settings and image state. Any native resampling
implementation reuses the existing bounded Pillow-compatible arithmetic and preserves its license.
No inference owner, task routing, credentials, model files or persisted settings are changed.
No model or row status is promoted by fixture setup alone.

## Native correction boundary

The existing ModelContext keeps one processor. For Qwen VL, Gemma 3, and Gemma 4 processor declarations,
EngineVisionLoader wraps that processor with an immutable pixel adapter after the normal factory
load. The base processor remains authoritative for prompt tokens, mask, frame geometry, position
IDs, audio and video; the adapter corrects only the image pixels and verifies the same tensor
shape before returning. A transient duplicate resize is accepted here to preserve that framing;
this change claims correctness, not a speed reduction.

For Gemma4 requests with several images, each corrected tensor keeps its frame's dimensions.
The adapter right- and bottom-pads it onto the same shared canvas as the base processor.
The fixture checks each image's real geometry against the reference patch coordinates, then
compares the mixed-size request with the individually prepared tensors on that shared canvas.
Gemma4 Unified uses the same immutable adapter and keeps the base processor's frame and token
geometry. It emits RGB-interleaved model patches in row-major order and zero-pads the patch
sequence to the base processor's admitted budget. The fixture compares the complete patch
tensor and exact position IDs, including padded positions, directly to the Unified reference.
Unified's TorchVision CPU reference quantizes each axis's bicubic coefficients to fit signed
16-bit weights, then rescales in float32. The native adapter selects those arithmetic settings
for Unified and uses the same convolution as the existing Pillow path. The reference environment
records its installed torch and torchvision versions.
The RGB cases include an image above Gemma's target pixel budget and below the
Engine's default inline image budget so the reference exercises downsampling as
well as upsampling.

Gemma 3's fixed-size image processor uses the checkpoint's configured square canvas,
TorchVision uint8 bilinear antialiasing, and the same fused float32 rescale and normalization
as its reference. The model's base processor continues to own image token expansion and
frame geometry. This path preserves native NCHW layout, checks each frame against the
configured canvas, and requires one thumbnail per input image. A configuration that enables
pan-and-scan requires matching crop framing and prompt expansion, which the base processor
does not yet provide. The fixed-size adapter therefore refuses that configuration on image input.
The fixture compares the full NCHW tensors and checks the reference crop counts.

Idefics3 checkpoints such as SmolVLM use a tiled processor in the existing ModelContext.
That processor owns both the image tensor and its prompt spans because the factory's
single-thumbnail Idefics3 path cannot represent the tile grid. It applies the checkpoint's
resize, rescale, normalization and splitting settings in order, using Pillow Lanczos for
the published SmolVLM configuration. After the aspect-ratio resize and grid alignment it
emits row-major local tiles followed by the global tile, using the same aligned source
for the global tile as the reference. The connector's patch and scale geometry determines
the number of image-token positions per tile. The tokenizer's checkpoint template supplies
the conversation, and each rendered image placeholder expands in input order. A mismatched
placeholder, tile shape, special token ID, or declared connector size is an input error.
The native path packs actual tiles in NHWC, with no padding tiles for a single conversation.
The reference comparison verifies the full tile pixels, grid, all-active mask and prompt IDs.
A two-image case compares the combined prompt IDs and checks that both tile blocks stay in
input order. Caller-controlled resize is applied before checkpoint resampling.
Text-only input continues through the factory processor.

For Pixtral and Ministral 3, compare against the checkpoint's full Pixtral processor.
Its prompt preparation supplies a resize grid of vision patch size times spatial merge
size. The adapter scales down to the checkpoint bounds, rounds up to that grid, and
resizes directly to the resulting dimensions. It applies the reference TorchVision
bicubic and float32 normalization settings. The same adapter expands the template
placeholder into image tokens separated by row-break tokens and terminated by the
image-end token. It preserves single-image admission and delegates text-only inputs.
Malformed geometry, missing template markers, or dimensions outside the tower's
declared capacity fail before inference. The fixture compares dimensions, full
pixel tensors, and every token in the image span.

An opt-in native smoke check loads the local weights through EngineVisionLoader and exercises
one image prefill and two greedy token steps per checkpoint.

Metadata is read on a background I/O queue with a 1 MiB bound and cancellation checks. No learned
weights are read by the processor-only fixture. The adapter reads metadata only for the matching
factory processor types. Unknown processor declarations and missing optional metadata retain the
existing processor. An unsupported resize filter or malformed known pixel configuration fails
explicitly on image input. The adapter applies caller image processing before checkpoint resampling
where the base processor honors it. Exact RGB recovery must succeed; irrecoverable alpha layouts refuse.

## Running the checks

Generate a reference directory with the locally installed Transformers, Pillow and NumPy,
passing the absolute path of each checkpoint folder.

```sh
python3 scripts/vision-pixel-reference-row2431.py --output "$REFERENCE_DIR" \
  --model "$QWEN_CHECKPOINT" --model "$GEMMA_CHECKPOINT"
ORVLET_VISION_REFERENCE_DIR="$REFERENCE_DIR" \
  node packages/desktop/scripts/run-orvlet-engine-swift.mjs test --jobs 2 \
  --disable-automatic-resolution --filter VisionPixelParityRow2431Tests
```

Set `ORVLET_ROW2431_REAL_WEIGHTS=1` for the native loader smoke check when those directories
also contain the model weights. The comparison writes per-case shape and error measurements
to `native-comparison.json` in the reference directory.
