# Image diffusion and paired-edit adapter training (ledger row 1559)

Status: specified 2026-10-13 before implementation. Extends `specs/training-and-creation-capabilities.md`
(image/edit training target), `specs/orvlet-engine-image-diffusion-loras.md` (the inference-side adapter
loader this feature must round-trip through), `specs/orvlet-engine-image-editing.md` and
`specs/train-and-export.md` (jobs, ownership, no hidden network). Every rule there still applies.

## Goal

Train a small LoRA for a supported local image pipeline from licensed captioned images or from licensed
paired source/target edits, keep the settings that make the run reproducible, show before/after
previews, and prove the exported artifact by reloading it through the same loader the Images panel uses
and comparing fixed held-out references and seeds against the base model. A loss curve or an in-memory
preview never substitutes for that reloaded evaluation.

## Supported targets and formats (everything else is refused)

| Item | Accepted | Refused with a named reason |
| --- | --- | --- |
| Base pipeline | A local Diffusers Stable Diffusion 1.x/2.x folder with an epsilon-prediction UNet, 4 input channels, one transformer layer per block, no class/addition embeddings, and a VAE that can encode | FLUX.1, FLUX.2 Klein, SDXL-style conditioning, inpainting (9-channel) UNets, v-prediction schedulers, ControlNet folders, a VAE without `quant_conv` |
| Adapter format | `orvlet-diffusion-lora` v1: Diffusers PEFT safetensors, UNet attention only (`attn1`/`attn2` `to_q`, `to_k`, `to_v`, `to_out.0`), keys `unet.<layer>.lora_A.weight`, `unet.<layer>.lora_B.weight` and `unet.<layer>.alpha`, float32 | Text-encoder, convolution, LyCORIS, DoRA, pickled or non-safetensors artifacts; a missing/unknown format or version; a tensor the engine loader cannot map |
| Modes | `caption` (image + caption, epsilon prediction) and `paired-edit` (source image + target image + instruction, img2img edit objective below) | Any other mode string, an item missing its source or target, a mask-only edit |

`rank` is 1...64, `alpha` is a finite value in 0.25...128 (scale = alpha / rank). Only the UNet attention
projections are trained; the base weights, text encoder and VAE are frozen and never written.

## Second supported base: FLUX.2 Klein (repair round, 2026-10-14)

The refusal of every non-Stable-Diffusion base left "other declared adapter formats" as one format. A
second base is now trainable: a local FLUX.2 Klein (4B or 9B, distilled or not) Diffusers folder, with the
same `orvlet-diffusion-lora` v1 container and a new metadata key `orvlet.family` (`stable-diffusion`, or
`flux2-klein`; a file without the key is a Stable Diffusion adapter, so earlier artifacts stay valid).

| Item | Klein rule |
| --- | --- |
| Targets | Attention projections of the rectified-flow transformer only: double blocks `attn.to_q/to_k/to_v/to_out/add_q_proj/add_k_proj/add_v_proj/to_add_out`, single blocks `attn.to_qkv_mlp_proj/to_out`. The Qwen3 text encoder, VAE, feed-forward, modulation and embedders stay frozen and unwritten. |
| Tensor names | `transformer.<layer>.lora_A.weight`, `lora_B.weight`, `alpha` (Diffusers PEFT; `to_out` exported as `to_out.0`), float32. A tensor outside `transformer.` or outside the list above is refused. |
| Mode | `caption` only. `paired-edit` is refused with a named reason: the engine's Klein pipeline has no source-image input, so a paired edit could not be evaluated through the shipping loader. |
| Objective | Flow matching on the packed, BatchNorm-normalised 128-channel tokens the Klein pipeline denoises: `x_sigma = (1 - sigma) x0 + sigma e`, target velocity `e - x0` (the inference loop moves `x + (sigma_next - sigma) v`). `x0` is the VAE posterior mean (the pipeline's own `argmax` encode), 2x2-patch-packed, then `(x - bn.running_mean) / sqrt(bn.running_var + eps)`. A distilled checkpoint trains on the sigmas of its own preview schedule (a step-distilled model is only valid there); a non-distilled one on `u ~ U(0.02, 0.98)` mapped through the same empirical-mu exponential shift as inference. Caption dropout uses the empty prompt through the Qwen3 encoder. |
| Size | At most 1,024 train items: every Qwen3 prompt embedding (512 x 7,680 bfloat16, 7.5 MiB) is cached before the loop so the text encoder never runs in it. |
| Precision | Training runs in float32: the frozen transformer weights are widened for the run, LoRA tensors and the optimizer are float32 (AdamW, clip 1.0, warmup, same seed rules). Measured 2026-10-14: with the shipped bfloat16 weights every learning rate from 1e-5 to 2e-4 either left the adapter inert (1e-5, 2e-5) or collapsed the loss from about step 100 (5e-5 and above), and batch 4 produced a non-finite loss at step 4 (MLX NAX GEMM defect on bfloat16, see the Klein row-1414 spec). A step whose gradient norm is non-finite is skipped (at most 5, then the job fails). Evaluation still builds fresh bfloat16 pipelines, so the reloaded adapter is judged on the shipping precision. |
| Fingerprint | SHA-256 over `transformer/config.json` and the sorted (name, size) of the transformer weight files. |
| Reload | `Flux2KleinImagePipelineRow1414(folder:loras:)` now merges adapters through `DiffusionLoRAsV153.merge` (family `flux2Klein`, component name `transformer`) the same way FLUX.1 and Stable Diffusion do. The Images panel therefore accepts a Klein LoRA; the earlier blanket refusal is removed. |
| Evaluation | Same acceptance as Stable Diffusion: fresh bfloat16 Klein pipelines for base, adapter at scale 0 (must equal the base exactly) and the adapter through the loader; held-out flow loss at fixed sigmas and noise seeds and fixed-seed generations scored by pixel MSE against the reference. Exit 3 unless both improve and identity holds. A non-distilled Klein previews at `--preview-steps` (default 28) and `--guidance` (default 4); a distilled one at 4 steps with no guidance. |

Still refused with a named reason: FLUX.1, SDXL-style conditioning, ControlNet and inpainting bases,
text-encoder adapters, convolution adapters, DoRA/LyCORIS/LoKr files, and any `paired-edit` Klein run.

## Dataset (`dataset.json` in the dataset folder)

```
{ "mode": "caption" | "paired-edit",
  "license": "<SPDX id or short statement the user is entitled to rely on>",
  "provenance": "<where the images came from>",
  "items": [ { "image": "a.png", "caption": "...", "split": "train" | "validation" },
             { "source": "s.png", "target": "t.png", "instruction": "...", "split": "validation" } ] }
```

- `license` and `provenance` are required, non-empty and at most 500 characters; training is refused
  without them. Orvlet does not judge the license; it records it in the settings and the adapter
  metadata so the artifact carries its declared data terms.
- At most 4096 items, at least one `train` and one `validation` item (the held-out references).
  `split` defaults to `train`. Image paths are relative, must stay inside the dataset folder after
  symlink resolution, and must be PNG or JPEG files of at most 24 MiB. Captions and instructions are at
  most 1000 characters. Unknown keys are refused.
- Images are center-cropped to a square and resized to the training `resolution` (a multiple of 64 from 64
  to 512 that is also a multiple of the pipeline's size multiple). Latents and prompt embeddings are encoded once up
  front (deterministic per-item VAE sample seeds), so the VAE and text encoder never run in the loop.

## Training objective and conditioning (model specific)

- `caption`: standard epsilon prediction, `x_t = sqrt(ab_t) z + sqrt(1 - ab_t) e`, loss `||eps_theta - e||^2`,
  `t` uniform in 0...(T-1) from the checkpoint's own `scheduler_config.json` beta schedule.
- `paired-edit` conditions through the img2img path the engine already ships: `x_t` is the noised
  *source* latent, the instruction is the prompt, and the regression target is the noise that leads to
  the *target* latent, `e* = (x_t - sqrt(ab_t) z_target) / sqrt(1 - ab_t)`. `t` is drawn from a band
  around the timestep the engine's img2img uses for the saved `strength` (default 0.75), so the adapter
  is trained for the same entry point it is evaluated and used through. The base UNet keeps its 4
  input channels; no extra conditioning channel or conv_in change is introduced.
- 10% caption dropout (empty prompt) by default so classifier-free guidance still works on the adapted
  model. Global gradient-norm clipping at 1.0. AdamW (betas 0.9/0.999, weight decay 0.01), linear warmup
  of min(10, steps / 10) steps, then constant learning rate. All draws (item order, timesteps, noise,
  dropout, LoRA init) come from the saved integer `seed`.
- Precision: float32 UNet and text encoder during training; the evaluation reload runs the shipping
  float16 pipeline.

## Saved, reproducible settings

Each run writes into a new, previously absent output folder (never overwrites):

- `adapter.safetensors`: the artifact, with `__metadata__`: `orvlet.format`, `orvlet.version`,
  `orvlet.mode`, `orvlet.rank`, `orvlet.alpha`, `orvlet.base_fingerprint`, `orvlet.dataset_license`,
  `orvlet.settings_sha256`.
- `settings.json`: every input that determines the run (model folder basename and base fingerprint,
  dataset file digests, mode, rank, alpha, steps, batch size, learning rate, warmup, resolution, seed,
  strength, caption dropout, guidance, preview steps, engine version string). Re-running with the same
  settings on the same machine and inputs yields identical adapter tensors (checked by a test).
- `training-log.json`: per-step loss and learning rate, wall time, peak MLX memory.
- `previews/`: fixed-seed PNGs for each validation item from the base model and from the adapter, plus
  the reference (caption mode) or source and target (paired-edit mode).
- `evaluation.json`: the reloaded-artifact comparison below.

The base fingerprint is the SHA-256 of the UNet `config.json` bytes and the sorted (file name, size)
pairs of the UNet weight files. It identifies the exact base the adapter was trained on without
reading hundreds of megabytes; a fused or re-exported model has different files and therefore a
different fingerprint.

## Reloaded-artifact evaluation (the acceptance path)

`diffusion-eval` (also run automatically at the end of `diffusion-train`) validates the artifact and
loads it through `ImagePipelineLoader`/`DiffusionLoRAsV153.merge`, the exact path the Images panel
uses, into a float16 pipeline, in a fresh pipeline instance from the base:

1. Format check: safetensors header only; metadata `orvlet.format == orvlet-diffusion-lora`, version 1,
   rank and alpha agree with the tensors, base fingerprint equals the selected base's fingerprint.
   A different base, an unknown format/version, or tensors that do not map to the base are refused
   before any pipeline load.
2. Double application: the same adapter bytes selected twice (even under two paths) are refused, and an
   artifact whose fingerprint names a base other than the selected model (including a fused copy) is
   refused. The merged variant is never merged again.
3. Fixed held-out measurements for base and adapter: denoising loss at fixed timesteps and noise seeds
   on every validation item, and a fixed-seed generation per validation item (`caption`: text-to-image
   from the caption; `paired-edit`: img2img of the held-out source at the saved strength) scored by
   pixel mean-squared error against the held-out reference or target. Scale 0 must reproduce the base
   measurements exactly (identity check).
4. `evaluation.json` records base and adapted numbers, their deltas, the seeds, the adapter SHA-256 and
   the preview digests. The command exits with status 3 unless the adapted run has a lower held-out
   denoising loss and a lower held-out pixel error than the base and the scale-0 identity holds, so a
   regression cannot be reported as a pass.

## CLI surface

```
orvlet-engine diffusion-train --model <abs folder> --dataset <abs folder> --output <abs new folder>
  [--rank N] [--alpha X] [--steps N] [--batch N] [--learning-rate X] [--resolution N] [--seed N]
  [--strength X] [--guidance X] [--caption-dropout X] [--preview-steps N]
orvlet-engine diffusion-eval --model <abs folder> --adapter <abs file> --dataset <abs folder>
  --output <abs new folder> [--seed N] [--strength X] [--guidance X] [--preview-steps N] [--resolution N]
```

Both run without the control channel and print one JSON receipt on stdout (progress on stderr),
like `quantize`. They load only the named local folders, make no network request and write only
inside their `--output` folder. SIGINT/SIGTERM stop after the current step and leave no partial
`adapter.safetensors` (it is written to `adapter.safetensors.partial` and renamed).

## Main job and Train tab

Main's `TrainingSupervisor` owns the job (`specs/train-and-export.md` ownership table): request
`trainDiffusionAdapter` (strict schema in `@orvlet/shared/train-and-export`) with two absolute folders
chosen through the native directory picker, a name and optional bounded settings. Main starts one
`orvlet-engine diffusion-train` process as a supervised step (the same single-step runner that
quantize jobs use), refuses to start while another training job is active, and writes into
`{dataRoot}/training/jobs/<id>/adapter/`. Exit 0 completes the job with that folder as its output;
exit 3 (trained but not better than the base on held-out references) fails the job with the measured
deltas; any other exit fails it with the engine's refusal in the job's `worker.log`. No Python, no
network, no automatic retry. The Train tab shows an "Image adapter" card (folders, name, rank, steps,
resolution, seed) whenever the engine is available; progress uses the existing jobs list.

## Runner route (re-scoped 2026-10-18)

The criterion's "external routes" assumed a hosted trainer account. It is re-scoped to a **runner the
user owns**, through the runner job layer of `specs/runner-training-jobs-row-1562.md` (runner
environment, pinned host key, reviewed upload, runner-side supervisor with wall-clock/CPU limits,
cancel, restart recovery, manifest-verified import, retention). The workload is `diffusion-lora`:

- **Base.** FLUX.2 Klein only (Apache-2.0; the licence-clean base this route is qualified with). The
  base is never uploaded: the runner names its own copy (`runnerModelPath`). At review Main computes the
  engine's base fingerprint (SHA-256 of `transformer/config.json`, then `\n<name>:<size>` per weight file)
  of the selected folder on this Mac and asks the runner's Python for the same fingerprint of its copy;
  a different value refuses the review ("is not the same FLUX.2 Klein … nothing was sent").
- **Upload.** `dataset.json` and every image it names (caption mode; license and provenance required;
  images inside the folder), plus `orvlet_runner_job.py` and the trainer. Same digest and approval
  rules as every runner job.
- **Trainer.** `orvlet_diffusion_lora_torch.py` (PyTorch and Diffusers on the runner's
  `ORVLET_TRAIN_PYTHON`; CPU, CUDA or Apple GPU) reproduces the engine's Klein recipe (attention
  projections only; flow matching on packed, BatchNorm-normalised posterior-mean latents; the distilled
  checkpoint's preview-schedule sigmas; caption dropout; AdamW, clip 1.0, warm-up; seeded draws) and
  writes the same `orvlet-diffusion-lora` v1 file with `orvlet.family = flux2-klein`, the base
  fingerprint, the dataset license and the settings digest, plus `settings.json` and
  `training-log.json`. A `stop` line stops it after the current step and leaves no adapter.
- **Import.** After the manifest check, the adapter header must name the format, version 1, the
  `flux2-klein` family, the requested rank and exactly the local base's fingerprint, and hold only
  `transformer.` tensors.
- **Acceptance on this Mac.** `evaluateRunnerTrainingAdapter` runs `orvlet-engine diffusion-eval` on the
  imported file against the local base and dataset: the same shipping loader, fresh bfloat16 pipelines,
  held-out flow loss at fixed sigmas and seeds, fixed-seed generations scored by pixel error, and the
  scale-0 identity check. The job records the numbers; it is "Accepted on this Mac" only when both
  improve and identity holds (engine exit 0). A runner's own loss curve never counts.
- **Train card.** Runner training jobs → "What to train": FLUX.2 Klein image adapter, with the local base
  and dataset folders (native pickers), the runner's base path, steps, rank, resolution and device; after
  import, **Evaluate on this Mac** shows the verdict.

Acceptance: `tests/runner-diffusion-training-container.row1559.test.ts` against a Linux container with
its own sshd, PyTorch CPU and a read-only copy of FLUX.2 Klein 4B (`tests/support/training-runner-image/
Dockerfile.torch`), with the engine evaluating the imported adapter on this Mac. A CPU container stands in
for the user's machine; it proves the route, not the speed of a GPU runner.

## Out of scope for this slice

Training FLUX.1 transformers, SDXL (the engine has no SDXL UNet at all), text-encoder adapters,
DoRA/LyCORIS and convolution adapters, paired-edit Klein training, multi-GPU training, hosted trainer
accounts, Stable Diffusion bases on the runner route, a fused-model export of the adapter, and a
built-in gallery of the saved previews (they are PNGs in the job folder).

## Verification

- Swift unit tests: dataset validation (license, split, traversal, unknown keys), alpha/rank
  admission, adapter export key names round-trip through `DiffusionLoRAsV153.merge`, fingerprint and
  metadata refusal, duplicate-bytes refusal, determinism of two identical runs, zero-scale identity,
  loss decrease on a tiny random-weight pipeline for both modes.
- Main/UI tests: request schema bounds and argument construction, job completion, the not-improved
  failure, engine refusal and missing folders, and the Train card request.
- Real path: built `orvlet-engine` on the local Stable Diffusion 1.5 checkout with a self-made
  CC0 synthetic caption dataset and paired-edit dataset; receipts under
  `docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1559/`.

- Dispatch: `orvlet-engine diffusion-train` and `diffusion-eval` run before the control-channel hello (they have no supervisor). Verification: `tests/engine-diffusion-train-dispatch.row1559.test.ts` against the staged engine.
