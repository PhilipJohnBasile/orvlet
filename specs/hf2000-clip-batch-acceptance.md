# Original CLIP checkpoint admission and pooling

## Scope and ownership

This bounded engine change covers the existing native MLX CLIP dual encoder. The
frozen HF2000 candidates are rank 13 `openai/clip-vit-base-patch32` at
`3d74acf9a28c67741b2f4f2ea7635f0aaf6f0268`, rank 290
`openai/clip-vit-base-patch16` at `57c216476eefef5ab752ec549e440a49ae4ae5f3`,
and rank 36 `openai/clip-vit-large-patch14` at
`32bd64288804d66eefd0ccbe215aa642df71cc41`.

`EngineModelHost` retains selection, request admission, cancellation and memory
ownership. Checkpoint admission introduces no provider, network request, remote
code execution, model download, Core ML conversion, dependency or selection state.
The local classification route below reuses this owner and authenticated engine.
The renderer and Main do not acquire model ownership.

## Original checkpoint contract

The CLIP text and vision geometry must contain finite, integral, bounded numeric
fields before the shared transformer constructor is called. Boolean, fractional,
zero-head and malformed geometry must fail with a local input error rather than
reach a division or allocation precondition. Both towers use their declared
activation and layer-normalization epsilon. The vision patch projection is
bias-free, as in the original CLIP graph; no missing parameter is initialized as a
substitute for trained weights.

Before any MLX model allocation, a bounded safetensors header review must prove the
complete text tower, vision tower, both trained projection heads and scalar trained
`logit_scale`, with exact shapes, floating data types, byte lengths and nonoverlapping
contiguous payload ranges. The original OIHW patch kernel and its explicit MLX OHWI
layout are supported; the selected layout is shape-checked before transposition.
Only the two known absolute `position_ids` buffers may be ignored by the module
loader, after their integer contents are proved to be the complete `0..<positions`
sequence. An unexpected tensor, missing head, extra patch bias, integer parameter,
unvalidated byte range or malformed buffer is refused. Existing file identities
are checked before and after admission and again around load/inference.

The original base checkpoints at the frozen revisions contain PyTorch files rather
than safetensors. They still need a separately recorded, lossless, data-only
conversion of the exact original tensors to the admitted format. The engine does
not deserialize Python pickles or substitute another repository's checkpoint.
The large checkpoint's original safetensors format can use this admission path.

## Original text pooling

All three frozen configurations preserve legacy BOS 0 / EOS 2 / PAD 1 metadata,
although their tokenizer's actual BOS/EOS/PAD are 49406 / 49407 / 49407. Accept this
specific legacy contract only with the complete 49,408-token vocabulary and those
actual tokenizer IDs. Preserve the original Transformers compatibility behavior:
pool at the **first maximum token ID** for EOS-2 configurations. Do not rewrite
configuration or tokenizer files to make their IDs appear equal.

For a modern configuration, declared BOS and EOS must match the tokenizer, and
pooling selects the **first** EOS. In particular, a literal EOS in the input or EOS
padding must not move pooling to the final token. Malformed IDs, nonstandard legacy
vocabulary and sequences lacking a valid modern EOS are refused. Existing complete
text windows remain an explicitly defined Orvlet embedding extension; they are not
the original checkpoint's truncation-based zero-shot classification task.

The trained `logit_scale` is loaded and retained as a real module parameter. The
existing multimodal rerank route continues its documented cosine score contract;
this patch does not expose original CLIP logits or softmax classification through
that route or claim zero-shot classification parity.

## Scoped CLIP initialization and admitted multimodal work

CLIP module construction must use the pinned public synchronous
`withRandomState(MLXRandom.RandomState(seed: 0))` scope around the complete dual
encoder constructor. The scope covers both towers and projection initializers.
All trained weights must still replace the temporary initializer values through
the existing strict parameter update, with the original file, tensor, tokenizer,
processor, geometry and layout checks unchanged. No global seed, global random
state reset, cache bypass or replacement checkpoint is permitted. The scoped
random state is constructor-local; it is not a new persisted inference setting.
The expected reduction in retained random-state allocation is a source-grounded
hypothesis until a fresh helper proves the existing strict unload criterion.
Existing global random state from another model must never be reset to force zero.

`EngineModelHost` remains the single active-work and turn owner. After the existing
exclusive multimodal gate admits the request, increment its existing `activeWork`
counter. One defer decrements that counter before returning the same turn through
`release()`, on success, failed selection/admission/load/inference and cancellation.
Requests cancelled while queued must never increment it. Admission revision and
generation checks, arrival/priority ordering, model signature checks, model locks,
governor leases, request identity, offline policy and stale-result rejection remain
unchanged. Live status reads must report admitted image work as busy even when no
chat slot is loaded; resident selection alone and resource sizes are not admission
proof. This adds no request registry, status broadcast, ownership layer or endpoint.

Qualification keeps exact original vectors, complete inputs and fixed bounds. Use
a deterministic fake dual encoder to observe busy while one admitted request is
blocked, non-busy after success/error/cancellation, queued cancellation without
active-work credit, and a successful repeat using the same owner. Source tests must
bind the constructor-local public API and strict trained parameter replacement.
Then run the original 203 component comparisons and the unchanged packaged-helper
37 vector/six-refusal gate in a fresh process. Actual cancellation requires positive
admission observation before disconnect and the exact cancelled HTTP 502 route
record/structured log; completed HTTP 200 or a sleep is insufficient. Both explicit
unloads must retain the existing zero active/cache/reserved/waiter criterion. All
failed attempts and original tolerances remain retained. These two repairs alone
establish no zero-shot classification, app, task-quality or GPU-attribution gate.

## Qualification and remaining gates

CPU/data-only tests must exercise legacy and modern pooling, original geometry,
full synthetic tensor inventories, absent/malformed heads, patch layout, both
position buffers, overlapping/gapped/trailing payloads and malformed numeric input.
They must execute the production admission/pooling helper without creating MLX
arrays or running a model. A source assertion additionally checks the actual
module's bias-free patch projection and strict parameter update.

The opt-in original runtime test binds one lossless private conversion of the
original PyTorch checkpoint, complete CPU projections and processor pixels, and
all frozen fixture/source hashes. It uses the existing model loader, governor and
lock; internal graph types are visible to the test target without a new endpoint.
Eleven text cases and twelve image fixtures compare raw trained projections,
normalization, original trained-scale logits and probabilities at absolute 0.001.
Pixel comparisons require exact equality. Failed cases retain their actual arrays.
`MLX_ENABLE_TF32=0` is required at launch, matching the engine's existing default.
These component diagnostics do not claim a product classification route or app
acceptance, and missing private fixtures cause an explicit skip.

Final acceptance requires the exact original checkpoint tensors and tokenizer to
run through the selected app, comparisons against the full original CPU graph and
task, actual hardware execution attribution, allocator/performance records,
offline repeat, cancellation, unload and restart persistence. None is inferred
from successful source checks. The repaired native bicubic processor has exact
CPU pixel equality for ten frozen PNG cases; JPEG decoding and fresh native
vectors still need retained comparison before acceptance. The
shared image input's bounded downscaling and CLIP tokenizer's cleaning also need
task-specific comparison. An ONNX or Core ML path remains an alternative only if it
preserves the complete original graph and materially resolves a measured gap;
anticipated Core ML placement is not actual accelerator execution evidence.

Primary configuration references:
[base patch 32](https://huggingface.co/openai/clip-vit-base-patch32/blob/3d74acf9a28c67741b2f4f2ea7635f0aaf6f0268/config.json),
[base patch 16](https://huggingface.co/openai/clip-vit-base-patch16/blob/57c216476eefef5ab752ec549e440a49ae4ae5f3/config.json),
[large patch 14](https://huggingface.co/openai/clip-vit-large-patch14/blob/32bd64288804d66eefd0ccbe215aa642df71cc41/config.json).

## Original image processor repair

Saved original/native component evidence isolates the image processor: all original
pixel neural comparisons and tokenizer cases pass, while CoreGraphics processing
flips row order, composites transparent RGB on white, and uses a different resize
kernel. CLIP image preparation will preserve original top-to-bottom RGB byte order,
drop alpha without compositing, and use Pillow's separable bicubic convolution with
its original 22-bit signed coefficient rounding and per-pass UInt8 clipping. Resize
uses the original shortest-edge size and truncated long edge before center cropping.
Rescaling first uses Float64 multiplication by 1/255 followed by Float32 conversion,
then the configured Float32 normalization. The native implementation retains Pillow's
MIT-CMU attribution and full permission/disclaimer; it adds no Python dependency.

Only the final crop's horizontal columns and needed source rows are materialized,
so an extreme aspect ratio does not allocate the full enlarged intermediate image.
Malformed geometry, short pixel data, unsupported bit depth/layout and irreversible
premultiplied transparent pixels fail locally rather than fabricate original RGB.
The retained v312 comparisons isolated JPEG differences in ImageIO decoding before
resampling. JPEG decoding now uses the public libjpeg API from pinned libjpeg-turbo
3.1.4.1, built from its verified official source archive as a static native library.
No Python runtime, wheel binary or private Apple decoder API is linked. PNG keeps
the existing ImageIO path. Original decoded RGB and model-output criteria remain
unchanged: zero pixel difference and absolute 0.001 neural error.

`NativeCLIPImagePreprocessor` remains the only CLIP preprocessing owner. Its
per-call C decoder performs full-scale, eight-bit RGB/grayscale decoding with the
original accurate integer DCT, fancy upsampling and block smoothing defaults. It
applies no EXIF orientation or ICC conversion. Unsupported color layouts/precision,
truncation and invalid geometry fail explicitly. The existing ten-MiB input limit,
16,384-pixel side limit, 40-million-pixel total limit and admitted source dimensions
are checked before output allocation. The existing governor reserves conservative
decoder and resampling scratch before the model lock; libjpeg's virtual-array
budget is additional protection, not a claim of an absolute total heap limit.

Cancellation is checked during decode progress and between scanlines; C callbacks
unwind inside C and release all decoder state, with cancellation propagated through
the existing Swift error path. The processor identity changes for the new JPEG
behavior, preventing reuse of old vectors without deleting user data. Host, lease,
selection and admission ownership remain unchanged. Build-time download is explicit,
hash-verified and cacheable; runtime adds no network requests. The shipped native
notices include the complete libjpeg-turbo LICENSE.md and README.ijg. This software
is based in part on the work of the Independent JPEG Group.

The CLIP adapter uses the request's already validated encoded bytes rather than the
shared chat thumbnail, which has already applied EXIF orientation and white alpha
compositing. First-frame raw ImageIO decoding retains the original selected processor
scope: no explicit EXIF transposition and no prior thumbnail downscale. Existing
encoded-byte, source-pixel and dimension admission limits remain; the request's
source dimensions are rechecked at CLIP decode. A bounded extra governor scratch
reservation covers raw decode/RGB/preprocessing buffers before the CLIP model lock
is entered. Main, Host selection, request admission, leases and cancellations keep
their existing owners.

The selection digest receives a versioned CLIP image-processing prefix. Therefore
cached/indexed vectors from the previous flipped/composited processor cannot share
an identity with repaired vectors. No existing cache or user image is deleted.
Original task logits/classification routing remains an open product capability even
when the corrected component graph passes. Exact pixel and absolute 0.001 neural
criteria remain unchanged, with fresh retained failure receipts.

The opt-in original-component runtime test also sends each of the 12 frozen encoded
image fixtures through the real `EngineImageInput` admission and the loaded adapter's
`multimodalVector` path. It releases the component-comparison model lock first, so the
adapter retains its normal lock and governor ownership. These comparisons cover the
actual raw-byte alpha/orientation path; component projections from original reference
pixels alone do not establish that path's acceptance. JPEG failures remain explicit.

### Pillow algorithm attribution

The native resampler derives from Pillow 12.3.0 `src/libImaging/Resample.c`.
The full original copyright and permission notice is retained below.

```text
The Python Imaging Library (PIL) is

    Copyright © 1997-2011 by Secret Labs AB
    Copyright © 1995-2011 by Fredrik Lundh and contributors

Pillow is the friendly PIL fork. It is

    Copyright © 2010 by Jeffrey 'Alex' Clark and contributors

Like PIL, Pillow is licensed under the open source MIT-CMU License:

By obtaining, using, and/or copying this software and/or its associated
documentation, you agree that you have read, understood, and will comply
with the following terms and conditions:

Permission to use, copy, modify and distribute this software and its
documentation for any purpose and without fee is hereby granted,
provided that the above copyright notice appears in all copies, and that
both that copyright notice and this permission notice appear in supporting
documentation, and that the name of Secret Labs AB or the author not be
used in advertising or publicity pertaining to distribution of the software
without specific, written prior permission.

SECRET LABS AB AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH REGARD TO THIS
SOFTWARE, INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS.
IN NO EVENT SHALL SECRET LABS AB OR THE AUTHOR BE LIABLE FOR ANY SPECIAL,
INDIRECT OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM
LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE
OR OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR
PERFORMANCE OF THIS SOFTWARE.
```


## Original image classification product path

The image classification route is `POST /v1/multimodal/classify`, authenticated
with the existing inference scope. It uses only the saved Library embedding
choice and the existing `EngineModelHost` embedding cache, signature admission,
turn gate, selection revision, generation fencing, active-work accounting and
memory governor. An API request cannot select or replace that model. Text-only
encoders refuse classification. The existing multimodal embedding and cosine
reranking contracts remain unchanged.

The request contains `model`, one typed inline `image`, and 2–64 `labels` strings.
Each label is a complete caller-supplied prompt. No template, trim, translation,
deduplication, truncation or window averaging is added. Duplicate prompts are
allowed as distinct candidates. Each prompt has at most 4 KiB of UTF-8 text;
combined prompts have at most 128 KiB. Classification accepts at most 4 MiB of
original image bytes within the existing 8 MiB JSON body, image dimension, media
type, decoded-byte and original processor checks. URLs are refused. Every prompt
must fit the original checkpoint's complete 77-position window including BOS/EOS;
oversized prompts fail rather than lose tokens. The original compatibility pooling
rule applies to literal EOS and legacy metadata.

The model runs its original F32 image and text projections, normalizes them with
F32 MLX operations, computes image/text matrix multiplication multiplied by the
trained `exp(logit_scale)`, and applies softmax across the complete candidate list.
Each text projection is evaluated before the next prompt, retaining only its
projected vector. Scratch admission therefore covers one tower execution plus the
bounded candidate vectors, rather than retaining up to 64 unevaluated text graphs.
Cancellation is checked between evaluated prompts and before image execution.
All neural operations and the original scoring graph use the existing GPU stream.
Tokenization, image decoding and response validation remain CPU work. Responses
contain all candidates in input order with index, exact label, original token IDs,
raw trained logit and probability; `best_index` selects the first equal maximum.
No candidate is removed before softmax. These probabilities compare this candidate
list and are not calibrated likelihoods that a statement is true. Runtime validation
requires finite arrays, exact dimensions/identity/order, normalized probabilities
and agreement with a stable softmax of the returned logits within 1e-5. This
arithmetic validity bound is distinct from original neural parity's fixed 0.001.

Classification registers the existing native request ID and cancellation handle
used by encoder prediction. Stop acknowledges that exact owner request; a
cancelled response is terminal HTTP 499 and cannot race into a credited completion.
The Host returns the native cancellation acknowledgement's boolean. If no active
request remains, the view reports that its response was suppressed without claiming
that native work was cancelled. Cancellation before transport remains a successful
local stop because no native work was sent.
Existing embedding connection-cancellation HTTP 502 behavior is not changed.

Settings → Model library → Image analysis calls the existing local Host service
through a transient hook. It reuses `orvletEmbeddingModel`; no new persisted model
choice or settings migration is introduced. The Library remains the choice owner.
The native file picker and local file service return original image bytes without
reencoding. The renderer shows the selected image, exact editable prompt list,
Classify/Stop, input-order probabilities and expandable raw logits. It clears stale
results on image, labels or model changes; unmount, owner changes and Stop reject
late responses. A bounded image is sent only after Classify, never to an external
provider. Work Offline does not prevent this explicit local inference request.

Qualification reuses the frozen original rank-13 F32 checkpoint and twelve
existing five-prompt task references, preserving fixed 0.001 logit/probability
bounds, original token IDs, complete candidate order and top-index semantics.
API guards cover input bounds, unknown fields, nonimages, unsupported encoders,
selection changes, missing/nonfinite/incorrect output, candidate softmax and ties.
Host/service/hook guards cover admission, success/failure/cancellation, release,
repeat, restart generation and stale owner. Actual packaged UI must display an
original-image classification, Stop/repeat, offline behavior and cold saved-choice
restart; ordinary native image/model picking must be observed separately. A trace
must attribute actual Compute/Active intervals and allocation samples to completed
classification requests on the same package, then prove strict zero-memory unload.
Existing 37 embedding comparisons, six refusals, two unloads, admitted cancellation
and 203 original component checks remain separately scoped reusable evidence.

The twelve frozen images are synthetic processor and classification diagnostics.
They do not establish a natural-image benchmark. Any meaningful natural-image
quality slice must retain owned/licensed image provenance, independently frozen
human labels, exact prompts and original model mistakes; no arbitrary accuracy
floor or changed numerical tolerance is permitted. Rank 13 can be assessed only
after applicable product, task-quality and real-app/GPU gates are actually recorded.
Ranks 290 and 36 require their own original weights and executions.
