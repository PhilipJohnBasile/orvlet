# Orvlet Engine: diffusion LoRA selection

## Goal

Let the user choose and blend local image diffusion LoRA weights for the image model already chosen in the Model library, then generate images with the same seed, step and guidance controls supported by that model. This extends `specs/orvlet-engine-images.md`; it does not add another model runtime or a remote provider.

## Ownership and flow

- The Images panel owns the current prompt, seed, steps, guidance value, selected LoRA paths and per-LoRA scales as ephemeral form state. Nothing in this feature is written to settings, model folders, image metadata or another service.
- The user chooses one or more files through the existing native multi-file picker. The UI passes the selected paths and scales through the existing GenerateEngineImage command and strict shared contract. No model catalog, download, library lookup or hidden network request is added.
- Main forwards that command to the existing Orvlet Engine media service. The local Engine validates the request, owns its image-model lease and serial image-generation admission, and loads a pipeline variant for the selected LoRA set.
- At image-pipeline load, the Engine validates and merges every supported LoRA delta into the selected Diffusers denoiser weights. The merged variant is cached only while that exact model, adapter-file identity and scale list remains selected for a request. A changed LoRA set drops the old pipeline before the next load. Adapter tensors are transient after merge.
- The Engine continues to own the model/adapter file identities, memory reservations, generation, output writes and cancellation. A generation never changes chat-model or embedding-model state.

## Supported inputs

- Up to four local `.safetensors` files, each no larger than 256 MiB and together no larger than 512 MiB. The selected model must be an Orvlet-supported Diffusers FLUX.1, FLUX.2 Klein or Stable Diffusion 1.x/2.x image pipeline (Klein since row 1559; its LoRA pairs target the transformer and merge into the bfloat16 weights).
- Each adapter has its own finite scale from -4 through 4; default 1. Scales combine additively with the base denoiser weights. Selection order is retained for deterministic merge order.
- Supported tensors are ordinary LoRA A/B pairs in Diffusers PEFT names (`lora_A`/`lora_B`) or common Kohya names (`lora_down`/`lora_up`) for the selected pipeline's transformer or UNet. Kohya per-layer alpha is applied as alpha/rank; missing alpha uses 1. Each pair must map to a real compatible denoiser weight and match its rank and dimensions. Unsupported, incomplete, unmatched or mismatched tensors are rejected with a path-safe message; the Engine never silently ignores an adapter.
- LyCORIS LoKr, DoRA magnitude vectors, text-encoder-only adapters, pickled formats and non-safetensors files are not accepted. The Engine reads tensor data only from safetensors; it never executes model or adapter code.
- Seed remains an optional integer in the Engine's existing UInt32 range; blank uses an Engine-generated seed. Steps remain bounded by the selected family. CFG/guidance uses the existing 0–30 request range and is available only for Stable Diffusion and FLUX variants whose configuration supports guidance; FLUX.1-schnell refuses it.

## Request and failure behavior

- Existing `/v1/images/generations` safety rules, bounded request-body cap, token, loopback Host and Origin checks remain unchanged. The Main UI sends absolute adapter paths only after the native user picker returns them; LoRA tensor bytes are never sent over HTTP, and the Engine does not download or copy adapters.
- The strict UI request carries `loras: [{path, scale}]`. The native request parser applies count, path length, extension, scale, file size and aggregate-size limits before loading. A missing file, changed file, unsupported tensor layout or incompatible base model fails the request before an image is written.
- A missing or unsupported guidance capability is reported before denoising. Invalid values, unsupported families, incomplete adapter pairs and tensor shape mismatches return an actionable invalid-request response; no generation result is represented as successful.
- Image and adapter file size, inode and modification time are part of the loaded pipeline identity and are checked before generation. If any change, the pipeline is released and the request fails with the existing provider-changed error.
- Adapter bytes are included in loading-time memory admission. The loaded variant continues to share the selected image model's resident lease; switching adapters releases the previous image pipeline before loading the next.

## Verification

- Native focused tests cover request limits, supported key normalization, per-file and aggregate size refusal, A/B pair validation, shape checks, weighted single and multi-adapter merges, zero-scale identity and deterministic selection identity.
- Service and desktop behavior tests cover slider/request values, picker-selected multi-file path/scale propagation, strict request rejection and unchanged no-LoRA generation requests.
- Existing image generation, diffusion parity, EngineImageHost memory/admission, image-editing and IPC tests remain required. Real model generation with user-provided adapters remains a separate acceptance gate and must use explicitly selected local weights; tests with tiny synthetic tensors qualify math and routing only.

## Admission and variant ordering

The shared UI contract accepts only absolute, NUL-free safetensors paths (at most 4096 UTF-8
bytes), at most four unique paths, finite scales in -4…4 and optional guidance in 0…30.
The agent request continues to exclude both adapter selections and guidance. The public media
client revalidates these UI-only additions before dispatch; no adapter bytes cross the wire.
Native parsing validates the selection shape without loading tensors; resolution and file-size
checks run within the existing serial image turn, before allocation or pipeline loading.

The Images panel uses the existing `selectFiles` platform operation. Cancel preserves the
previous selection, invalid or failed picker results preserve the draft and report an error,
and new selections start at scale 1. Each scale and guidance value is editable before the next
Generate; controls are disabled during a generation. Paths/scales remain ephemeral, with no
settings migration. Late picker results after unmount are ignored; duplicate generation
admission is fenced by the existing request owner before awaiting a platform operation.

The Engine cache records the ordered canonical adapter path and exact Float scale bit pattern
separately from file identities. A different selection releases the previous variant before
reserving/loading the next. Reusing the same selection checks every model and adapter file:
a changed/missing adapter releases the variant and returns provider_changed, without silently
reloading within that request. Files are checked again after load and after generation, before
an output is written. No-adapter requests retain the original pipeline and loading estimate.
Denoiser weights are normalized to the existing MLX layout before the existing merger runs;
text encoders and VAE weights are never adapted. Cancellation is checked around tensor merge
and evaluation. The merger materializes each final-dtype replacement before advancing to the next target;
scalar or unsupported-rank A/B tensors are refused before alpha reads a dimension. Cancellation
is checked between adapters and target layers and after evaluation. Loading reservation keeps
the original model-loading estimate and adds four times adapter bytes plus eight times the
largest denoiser weight projected to float32. This is a conservative estimate, not a measured
peak or a promise that every selected model fits. The Engine derives the largest weight from
bounded safetensors headers of the existing inspected denoiser files, without reading tensor
payloads. Header length is at most 8 MiB, matching the existing native decoder inspector's bound;
floating dtype, positive dimensions, exact contiguous offsets/payload length and file identity
are checked, with checked arithmetic. Invalid, oversized or unsupported metadata refuses
visibly; no smaller fallback estimate is used. The existing governor reserves 128 MiB of
metadata-inspection scratch before this scan and releases it before loading admission.
Overflow refuses via the same governor and the 56 GiB cap remains unchanged.

Source controls do not qualify real local adapter generation, native picker interaction,
model parity or measured peak memory. Those remain original runtime acceptance gates.

### Metal dtype refusal

Before MLX reads any selected adapter or image component safetensors, bounded metadata validation
requires F16, BF16 or F32 tensor storage. F64 and non-floating tensors are refused before array
construction or Metal evaluation; casting after loading cannot safely admit unsupported GPU dtypes.
Handwritten F64 safetensors controls exercise the real merger and component loader refusal.

Legacy Diffusers attention adapters using `.lora.down.weight` / `.lora.up.weight`
are accepted through the same exact layer matching and all-tensor consumption rules.
Original Diffusers `to_out.0` names map to the existing normalized denoiser key.
Ambiguous pairs and wrong tensor dimensions remain refusals.
