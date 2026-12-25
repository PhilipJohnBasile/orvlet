# Orvlet Engine: Apple tensor bridge (MPSGraph)

## Goal

Run a small, qualified set of operations on Engine-owned MLX tensors through Apple's Metal
Performance Shaders Graph. Validate shape, dtype, device and owner lifetime explicitly, and measure
numerical agreement and the real cost of crossing (admission, allocation, copy, compile, dispatch,
copy back) against the MLX operation it replaces. No speed-up is claimed beyond what is measured;
a caller uses the bridge only when it is turned on.

Source: `EngineAppleTensorBridge.swift`, `EngineAppleTensorBridgeExecution.swift`; measurement
command `EngineAppleTensorBridgeCommand.swift` and `EngineAppleTensorBridgeVAEBenchmark.swift`;
tests `AppleTensorBridgeRow1287Tests.swift`.

## Qualified operation set

- `matmul`: `[M, K] × [K, N]`, both rank 2.
- `conv2d`: NHWC input, MLX kernel `[O, kh, kw, I]` (transposed to HWIO inside the graph),
  optional `[O]` bias, groups 1, symmetric padding, stride and dilation of at least 1.
- dtypes: float32 or float16. Every input must have the same dtype. The output has the input dtype.
- At most 64 Mi elements per tensor, positive dimensions.

Anything else is refused before any memory is touched, with `unsupported_tensor`. This includes
bfloat16, integer dtypes, mixed dtypes, other ranks, mismatched inner or channel dimensions,
grouped convolutions and empty outputs. No conversion, layout guess or reshaping is ever made to
make a tensor fit.

## Admission, ownership and lifetime

A call runs under a `Context`:

- **owner**: the holder of the tensors (a loaded image model, or one measurement run). When the
  owner expires (the image host drops the model), calls are refused with `stale_owner` at entry,
  and after dispatch a finished result is discarded.
- **governor**: staging memory is reserved through `EngineGovernor` before any allocation. The
  reservation covers the output plus a copy of every input, the worst case when zero-copy wrapping
  is not possible. A refusal is `resource_pressure`. The staging lease ends with the call.
  Reservations the caller already holds, such as model weights, are never touched.
- **cancellation**: checked at entry, before dispatch and after dispatch (`cancelled`). MPSGraph's
  synchronous run itself is not interrupted. Work that finished after cancellation is discarded,
  never returned.
- **device**: MLX's default device must be the GPU, and a Metal device must exist
  (`unsupported_device`).

Inputs are evaluated first; that time is reported as `inputEvaluationSeconds`, the caller's own
pending work. Each input is then copied into a staging Metal buffer. Wrapping MLX's own memory
without a copy (`asMTLBuffer(noCopy:)`) was tried. In repeated float16 calls it gave intermittent
non-finite results, so it is not used. The copy cost is measured as `copyInSeconds`. Graphs
compile with `reducedPrecisionFastMath = .none`, and execution waits for the GPU to finish before
the output is read. Compiled graphs are cached by operation, dtype and shape (at most 64, oldest dropped).

## The caller

The Stable Diffusion VAE decoder's ResNet convolutions (`DiffusionResnetBlock` conv1, conv2 and
shortcut) and its upsampling convolutions call `Conv2d.bridgedWhenEnabled`. They use the bridge
only inside `EngineAppleTensorBridge.whileDecoding`, which the Stable Diffusion pipeline wraps
around `vae.decode`, and only when the host requested a context for the task. The UNet shares these
layers but never runs inside `whileDecoding`, so denoising never crosses the bridge. A refused call
(for example a bfloat16 FLUX decoder) falls back to the MLX convolution on the same inputs and is
counted by refusal code.

The image host requests the context when the engine option `appleTensorBridgeImageDecoding` is
true. The owner is the loaded pipeline, expired when the model is dropped; the governor is the
host's; cancellation follows the generation task. The option is **off by default**. The real
measurement below did not show the bridge faster than MLX, and the option stays off unless a later
measurement does. After each generation with the option on, the host logs bridged and fallback
counts and the summed bridge seconds to stderr.

## Measurement command

`orvlet-engine tensor-bridge ops [--iterations N]` runs the qualified set: float32 and float16
matmul at 256×512×384 and 1024³, and three convolutions (3×3 with bias, stride 2, dilation 2
with non-square input). For each it reports:

- float32: the maximum absolute error against MLX float32 (the engine binary runs MLX with TF32
  off), within 1e-4 of the reference magnitude;
- float16: both the bridge and MLX float16 are compared with a float32 reference. The bridge may
  be at most twice as far from it as MLX's own float16 result (floor: 1e-3 of the magnitude), so it
  adds no precision loss beyond float16's;
- first-call phases and steady-state median phases;
- bridge and MLX wall time.

It also runs every refusal (bfloat16, int32, mixed dtype, rank, inner dimension, CPU device,
expired owner, cancelled, full governor) and checks that the owner's reservation is unchanged.

`orvlet-engine tensor-bridge vae-decode --model <Stable Diffusion folder> [--size 512] [--runs 3]
[--dtype float32|float16]` loads the real VAE and admits its weights as the owner. It decodes one
seeded latent after one warm-up of each path, then alternates MLX and bridged decodes. It reports
per-run and median wall time and the maximum pixel error against the MLX decode. In float32 the
bound is 1e-3, the SD1.5 VAE reference test's frozen bound. In float16 the float16 rule above is
applied against a float32 decode of the same weights.

A download that has only the published `diffusion_pytorch_model.fp16.safetensors` is read through a
temporary link with the plain name, and the receipt names the file used. The report also gives bridged and fallback counts per decode, summed bridge
phases, and whether the owner reservation was unchanged.

## Verification

Row 1287 results on an M5 Max are in
`docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1287/`.

Executed:
- `AppleTensorBridgeRow1287Tests`: 7/7.
- `tensor-bridge ops`: all 10 cases within tolerance; every refusal returned its code; the owner
  reservation was unchanged.
- `tensor-bridge vae-decode` on SD1.5 at 512×512, 5 runs. float32: pixel error 1.9e-5; bridge
  3.12 s against MLX 0.27 s. float16: pixel error 0.0092 against float32, where MLX float16 has
  0.051; bridge 1.12 s against 0.15 s.

The bridge is slower (ops 2.0–5.2×), with copy-in the largest phase, so the option stays off.

Not run: a production `/v1/images` generation with the option on (the local SD1.5 download has only
fp16-variant files, which the production loader does not read), and the full engine suite.
