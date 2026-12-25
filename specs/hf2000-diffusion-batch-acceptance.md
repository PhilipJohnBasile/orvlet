# HF2000 original diffusion checkpoint compatibility

## Frozen scope

| Rank | Original repository | Original revision | Model license |
| --- | --- | --- | --- |
| 245 | `stable-diffusion-v1-5/stable-diffusion-v1-5` | `451f4fe16113bff5a5d2269ed5ad43b0592e9a14` | CreativeML OpenRAIL-M |
| 633 | `CompVis/stable-diffusion-v1-4` | `133a221b8aa7292a167afc5127cb63fb5005638b` | CreativeML OpenRAIL-M |
| 87 | `stabilityai/stable-diffusion-xl-base-1.0` | `462165984030d82259a11f4367a4eed129e94a7b` | OpenRAIL++ |

This batch examines original Diffusers component configurations and the original
`vae/diffusion_pytorch_model.safetensors` headers. It does not substitute converted, distilled,
quantized or fine-tuned checkpoints. Orvlet ships no model weights. The model licenses remain
distinct from the Apache-2.0 engine source license.

## Bounded loading repair

The original SD 1.4 and SD 1.5 VAE headers each contain 248 tensors, including 16 legacy
encoder/decoder attention projection parameters. Their projection weights are float32 matrices
of shape `[512, 512]`; biases have shape `[512]`. The original names are `query`, `key`, `value`
and `proj_attn`. Orvlet's VAE implements the same projections as `to_q`, `to_k`, `to_v` and
`to_out`. Loading the original names without translation fails strict parameter verification.

The VAE has its own parameter-key adapter. Only
`encoder.mid_block.attentions.<index>.<projection>.<weight|bias>` and the corresponding `decoder`
path translate the four legacy projection names. The index is a nonempty ASCII decimal string.
Modern `to_q`, `to_k`, `to_v` and `to_out` names pass through. Modern VAE `to_out.0.weight|bias`
is flattened to Orvlet's `to_out.weight|bias` at that same attention path. Unrelated names,
including UNet names, remain unchanged.

This repair changes names only. It does not change tensor shapes, learned values, attention,
precision, convolution layout conversion, scheduler, prompt processing or image editing math.
The existing full `Module.update(..., verify: [.all])` parameter and shape check remains required.
Two retained source parameters that resolve to the same canonical name must fail as an invalid
model before the second value can overwrite the first. This also applies across component shards.

The existing `EngineImageHost` continues to own the chosen pipeline, generation serialization,
cancellation and unload. The adapter has no persistent state, process, route, network access or
model cache. Both existing VAE callers use it; UNet callers retain the UNet adapter. The existing
decode-only FLUX VAE filter continues to omit encoder weights.

The legacy conversion agrees with the official Diffusers loader's
`_fix_state_dict_keys_on_load` in
[Diffusers v0.40.0](https://github.com/huggingface/diffusers/blob/v0.40.0/src/diffusers/models/modeling_utils.py).
No upstream implementation is copied. The two original SD 1.x VAE header SHA256 values are
`0ae4cfe9fb8955e682a25767b787bddf0ae404155f5d0c7ab2452d586b8f6daf`.
The SDXL VAE header SHA256 is
`11ff3c6dc0d07ceb8afd2659efeaba544fcdc4fcb07dcf0ad48642d1b159dba4` and uses modern projection names.
These are hashes of complete header bytes, not complete weight-file hashes.

## SDXL remains incomplete

Rank 87 declares `StableDiffusionXLPipeline`, two CLIP text encoders/tokenizers, pooled text and
time conditioning (`text_time`, 2816 projection inputs), cross-attention dimension 2048,
transformer depths `[1, 2, 10]`, and an Euler scheduler. The existing SD 1.x pipeline does not
implement that complete graph. Discovery continues to refuse its pipeline class. Correct VAE
key translation alone does not provide SDXL compatibility or checkpoint acceptance.

## Validation and remaining runtime gates

The focused test compiles and runs the actual Foundation-only key adapter without importing MLX
or initializing Metal. It verifies every encoder/decoder legacy projection, modern forms,
out-of-scope names, collision refusal without mutation, and order-independent collision handling.
A private data-only check additionally replays all 248 parameter names from each complete original
header and retains exact header/configuration/source hashes. Header inspection establishes names,
shapes and dtype only; no payload, neural execution, image quality or GPU claim follows from it.

The smallest subsequent SD 1.x runtime batch uses the selected original safetensors and original
configuration/tokenizer files, with complete before/after artifact hashes. First compare original
float32 CPU CLIP prompt output, UNet noise prediction and VAE decode/encode against the same
native graph and inputs. Then compare bounded guided latent and final image outputs under the original declared PNDM
scheduler. An explicitly selected DPM-Solver++ alternative remains available internally and
requires separate output evidence; it is not original PNDM output parity.
Record numerical tolerances before execution and retain failed comparisons. Real generation,
active cancellation followed by repeat, unload/memory cleanup, external-network denial, native
model selection, visible image output and actual GPU attribution remain separate observable gates.
Neither these preparatory source checks nor historical tiny-SD receipts accept ranks 245, 633 or 87.

## Opt-in original SD1.5 VAE comparison

A private, hash-bound packet supplies the exact rank245 original VAE and four
deterministic CPU fixtures. The native test uses the production weight loader and
existing encoder, quantization convolution and decoder. Twelve complete arrays
compare posterior moments, means, clamped log variance, scaled mode, raw decoder
output and public pixel output at an unchanged absolute F32 bound of 0.001. The
test requires `MLX_ENABLE_TF32=0` before launch, matching the engine default.
Stochastic samples are excluded from cross-framework RNG equality. Actual arrays
and failures are retained, and absent private fixtures produce an explicit skip.
This qualifies components only; full diffusion generation, original scheduling,
quality, hardware attribution, lifecycle and app acceptance remain separate gates.

## Original PNDM selection and state

This section supersedes the earlier DPM-only selection policy for Stable Diffusion.
A declared `PNDMScheduler` selects its original skip-PRK PLMS update; a declared
`DPMSolverMultistepScheduler` retains the existing DPM-Solver++ path. Historical
component fixtures without a scheduler class retain DPM. Unknown or malformed
scheduler classes are refused rather than silently replaced. An internal pipeline
initializer can explicitly select DPM for a recognized scheduler; no request schema,
public route or hidden preference is added. FLUX scheduling is unchanged.

PNDM supports epsilon prediction, leading integer timesteps, linear or scaled-linear
betas, a bounded integral training length and timestep offset, and `skip_prk_steps:true`.
It refuses trained-beta overrides, PRK, other prediction or spacing variants, malformed
values and out-of-range timesteps. The exact original SD1.5 configuration uses 1,000
training steps, scaled-linear betas 0.00085 through 0.012, offset 1 and
`set_alpha_to_one:false`. Twenty-five nominal steps require 26 denoiser evaluations:
`961, 921, 921, 881, …, 1`. The repeated point performs the original startup correction.
The terminal update uses the original final alpha, rather than forcing alpha to one.

The Foundation-only schedule supplies validated F32 coefficients and history actions.
The existing Stable Diffusion pipeline owns up to four MLX epsilon tensors and one
startup sample during a single denoising call. They are local, discarded on completion,
failure or cancellation, and never persisted or reused by another generation. The
pipeline keeps UNet prediction, classifier-free guidance and latent arithmetic on the
existing public MLX path. Cancellation is checked before every denoiser evaluation and
after the evaluation finishes, before publishing progress. No callback can interrupt an
already executing MLX kernel. Progress counts actual evaluations, including the repeated
startup point. Existing owner admission, generation serialization and unload stay intact.

Image editing uses the selected PNDM alpha at its starting timestep and the same sliced
schedule with fresh local history. Mask preservation uses the alpha of the next update.
These editing extensions require their own runtime evidence and do not establish parity
with a separate original inpainting pipeline. DPM editing behavior remains unchanged.

Source tests cover exact original timesteps, startup/history actions, bounded tensor-free
state reset, malformed and unsupported declarations, and cancellation boundaries. A
standalone CPU replay compares original Diffusers scheduler steps on frozen seeded
multidimensional arrays at a separately declared absolute F32 bound of 0.00001, with
relative tolerance zero. It runs no neural model, Metal or app. All failed observations
are retained. The VAE's 0.001 component bound does not qualify this scheduler. Full
original UNet, prompt processing, guided generation, image quality, actual GPU attribution,
lifecycle and installed-app acceptance remain open.

## Opt-in original SD1.5 core pipeline comparison

The next private comparison binds rank245's original text encoder, tokenizer, UNet,
scheduler and previously verified VAE to exact artifact hashes. It uses the existing
production F32 initializer with TF32 disabled, complete strict parameter verification,
and the existing CLIP, UNet, PNDM and VAE implementations. Original CPU output supplies
two small latent UNet fixtures and one 512-by-512 image sequence using four nominal
PNDM steps. Saved arrays compare text states, unconditional/conditional predictions,
guided epsilon, every latent update, raw VAE output and clamped pixels. The frozen
absolute bound is 0.001 with zero relative tolerance; token IDs and geometry must
match exactly. Each stage records its failure independently without changing inputs
or widening the criterion. No stochastic cross-framework seed equivalence is assumed;
the same original latent bytes are passed to both graphs.

An absent private packet skips the opt-in test explicitly. Actual input/source/binary
identities and output arrays remain bound before and after execution. This comparison
disables the optional original safety checker to match the currently implemented core
graph; it does not establish that checker's support, original default-pipeline parity,
general image quality, request-associated GPU execution or installed-app acceptance.

## Optional original CLIP position-buffer admission

The frozen original SD1.5 text checkpoint has 196 learned F32 tensors and one
`text_model.embeddings.position_ids` I64 buffer of shape `[1, 77]`. The buffer is
not a learned parameter. The component loader's existing CLIP filter discards it,
but the generic floating denoiser preflight previously rejected it before that
filter ran, preventing the original text checkpoint from loading.

Only loading an existing `CLIPTextEncoder` explicitly enables this optional
buffer admission, using that encoder's configured position count, bounded from
1 through 1,024. The allow-list contains exactly
`text_model.embeddings.position_ids` and the prefixless
`embeddings.position_ids`. At most one alias may occur across the component's
weight files. A present buffer must be I64 with shape `[1, configuredPositions]`,
an exact contiguous payload range, and complete little-endian signed contents
`0, 1, …, configuredPositions - 1`. Unknown integer tensor names, another dtype,
wrong shape, repeated or nonsequential positions, duplicate aliases, overlapping
or incomplete ranges and malformed metadata fail before `loadArrays` runs.

The existing bounded Safetensors header checks, full data-range validation,
file-identity checks before and after inspection, cancellation checks and strict
learned-parameter verification remain required. The public loader reads the
admitted original file on its CPU stream. The existing CLIP filter removes this
nonparameter buffer before parameter conversion or GPU graph use. No checkpoint
values are converted, substituted or initialized to replace missing parameters.
Denoiser and LoRA callers keep the strict floating-only default and do not enable
this exception. The admission has no persistent state, process, route or network
behavior; `EngineImageHost` retains lifecycle and generation ownership.

Focused Foundation-only tests cover the original optional buffer, both legitimate
aliases, absent buffers, malformed metadata and payloads, unknown integer tensors,
and unchanged strict denoiser defaults. A native original-core comparison after
this repair must use a fresh source/binary binding and retain its earlier
admission failures. The original arrays and fixed numerical bounds are unchanged.
These admission checks alone do not qualify original neural output, the default
F16 path, the original safety checker or installed-app acceptance.
