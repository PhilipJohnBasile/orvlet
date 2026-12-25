# Orvlet Sovereign Model Foundry

## Purpose

Orvlet Model Foundry brings a complete, local-first, cross-OS model-making pipeline into Orvlet's
Model Studio (`packages/ui/src/settings/model-library/TrainTab.tsx`), Desktop Main IPC
(`trainAndExport`), pure-CPU services (`@orvlet/services/model-foundry`), and CLI
(`apps/orvlet-cli`). Every planning, verification, codec, cryptographic nonce, quantization math,
and GGUF v3 LoRA export operation runs deterministically on CPU without touching GPU accelerators
unless an explicit live training job is launched by the user.

## Architecture and Single Ownership

- **Shared contracts:** `packages/shared/src/train-and-export/modelFoundry.ts` (also exported as
  `@orvlet/shared/model-foundry`) defines the runtime-validated Zod request and typed response
  contracts for all nine Foundry pillars under the `op: "modelFoundry"` Train request.
- **Service authority:** `packages/services/src/model-foundry/` (`@orvlet/services/model-foundry`)
  owns all pure-CPU execution, binary codecs, mathematical kernels, and verification gates. No UI
  layer imports runtime/service implementations directly.
- **Main IPC bridge:** `packages/desktop/src/main/training/modelFoundryIpc.ts` delegates validated
  `op: "modelFoundry"` requests from `trainingSupervisor.ts` directly to
  `executeModelFoundryAction`.
- **UI surface:** `packages/ui/src/settings/model-library/TrainFoundryPanel.tsx` renders inside
  `TrainTab.tsx` under the `Model Foundry` section and invokes Main strictly via `TrainCall`
  (`platform.trainAndExport`).
- **CLI surface:** `apps/orvlet-cli/packages/core/src/foundry/modelFoundryCommand.ts` exposes
  subcommands (`overview`, `doctor`, `decon`, `pretrain`, `diloco`, `distill`, `posttrain`,
  `upcycle`, `export`, `evaluate`) backed by the same service authority.

## Nine Foundry Pillars

1. **Cross-OS Hardware Auto-Tuner & System Doctor (`doctor`):**
   Probes local host capabilities (or evaluates macOS Apple Silicon M1-M5, Windows NVIDIA
   CUDA/WDDM/Vulkan, and Linux CUDA/ROCm/Vulkan/CPU profiles) read-only and computes memory-safe
   training and serving recipes (`microBatch`, `gradCkptEvery = 0` when headroom >= 2.5 GiB,
   `softMtpEveryN`, thermal `--power-soft-w`, `--mmap-ngram on` when internal NVMe >= 50 GiB free,
   20 Gbps Thunderbolt MTU 1500 -> 4084 prescription, `OMP/OPENBLAS/VECLIB=1` oversubscription
   guard, and two- and three-node DiLoCo `H_i` budgets).

2. **Clean-Room Data & 4-Layer 10-Suite Decontamination Firewall (`decon`):**
   Runs 4-layer leak detection (normalized 13-gram word hashes, 13-gram code-token hashes,
   alpha-renamed AST/structural Jaccard >= 0.80, canonical sorted-key JSON SHA-256), monster-doc
   trimming (> 8,192 tokens), zlib compressibility entropy filtering, leading license-header
   stripping, autogen bloat rejection, 6-bucket zero-overlap dense validation partitioning
   (Code, Math, Textbook, Swift 6 / Metal 4, FIM, JSON), and deterministic 35% PSM/SPM FIM packing.

3. **Sovereign From-Scratch Pretraining Core (`pretrain`):**
   Enforces Step-0 init guard (`embedScale = 1.0`, `std = 0.02`), constructs 24-layer exact `0.0`
   cross-doc isolation masks (KDA+ per-doc in-chunk decay reset, short-conv boundary reset, and
   block-diagonal GQA attention mask), plans Cautious Muon + 7-batch stacked BF16 NS5 + WSD
   (`minLr = 0.01`) + single-pass Soft-MTP cadence (`N = 2/4`, exact `mtpScale`) + z-loss +
   permutation epoch sampler + Tail-SWA + 250-step MXFP4 STE QAT, and generates Apple Silicon
   Metal 4.0 fused kernel manifests (`kda_plus_fused`, tiled `cce_zloss_fused`,
   `gdn2_rmsnorm_silu_fused`) alongside Windows/Linux CUDA and AMD ROCm recipes.
   - **Real-hardware CUDA guards:** Mandates a 1-step FlashAttention backward parity self-test at
     startup with automatic fallback to PyTorch `2.9+cu128` + Triton `3.5.1` block-diagonal SDPA
     (catching Windows `flash-attn 2.8.3` backward NaNs on `sm_89` while keeping exact `0.0`
     24-layer cross-doc isolation). Enforces pure BF16 on `sm_89` (Ada Lovelace) rather than
     per-tensor FP8 (avoiding cross-doc scale coupling when rowwise `torch._scaled_mm` is
     unsupported) and gates rowwise FP8 strictly to `sm_90` / `sm_100`.
     The live-host guard is `scripts/foundry/attention_backward_selftest.py` (CUDA, MPS or CPU
     under PyTorch). Its pure-CPU reference twin, `evaluateFlashAttnBackwardParity` in
     `packages/services/src/model-foundry/flashAttnParity.ts`, reproduces the same three checks
     in float64 with BF16-rounded inputs and analytic softmax-Jacobian gradients: exact `0.0`
     cross-document weights under a packed causal block-diagonal mask, finite reference
     gradients, and fused-equivalent (BF16-rounded weights/output) versus math-path parity
     within `0.05`, falling back to the math path on any miss. The CPU reference is a
     development-time contract check only: it reports `device: "cpu-reference"` and
     `liveHardwareVerified: false`, and passing it never counts as `sm_89` or Metal evidence
     for ledger row 3443.

4. **20 Gbps Thunderbolt Two-Node & Fault-Tolerant 2..8-Node Cross-OS DiLoCo (`diloco`):**
   Implements `EFSubspaceSparseINT4Codec` quantization/dequantization with error feedback (61x
   wire compression, 28.32 MiB = 11.88 ms @ 20 Gbps), binary `DPKT1` and compressed `DPKT1Z`
   (zlib + CRC32) envelopes with dual-layer HMAC-SHA256 verification (`Outer signature` + inner
   packet MAC), Round-1 Midpoint Warmup (`lr = 1.0, mom = 0.0`, velocity reset) transitioning to
   Round-2+ Damped Nesterov (`lr = 0.50, mom = 0.65`), EMA dynamic `H_i` straggler scheduling,
   Byzantine NaN / 100x-norm quarantine (`HTTP 422`), quorum commit with `GET /theta_latest`
   catch-up, and Val-CE rollback gate.

5. **Sovereign Knowledge Distillation Studio (`distill`):**
   Encodes and verifies `ACKD1` binary Top-K sparse teacher logit shards (`uint16` indices,
   float16 log-probabilities, float16 residual tail log-mass, zlib compression, SHA-256 check),
   computes float64 Forward-KL, Reverse-KL, Skew-JSD(beta) with bounded gradients as `P_T -> 0`,
   confidence-gated hard/soft blends, cross-tokenizer ULD Wasserstein with exact byte-span
   alignment, and `<= 384`-token concise-CoT + 4-gram loop + verifier curriculum filtering.

6. **Nonce-Hardened Post-Training & Self-Play RLVR (`posttrain`):**
   Builds prompt-masked ChatML/FIM Stage A SFT loss masks with exact cross-doc resets; generates
   and validates Stage B 128-bit cryptographic stdout-nonce sandbox wrappers across 7 languages
   (Python, SQLite, C, C++, Rust, Swift 6, Metal 4) blocking `os._exit(0)` / `exit(0)` reward
   forgery, computes GSPO clipped importance objectives, `batch = 64` ReST-EM filtering, and
   Verifier DPO loss; plans Stage C Soft-MTP 4-head re-sync and fail-closed 316-tensor soup; and
   exposes `evaluatePosttrainFactoryGates()` backed by `@orvlet/shared/train-and-export/model-factory-gates`
   (`FM #52` anti-echo/dedup/newline clip, `FT07` massive-activation optimizer guard, `FM #59b` raw
   FIM provenance, `FM #66` cross-converter merge & top-8 routing overlap, `FM #72` hybrid MoE QLoRA
   target freeze, and `FM #76` SFT-merge-before-`ld_alpha=0.1` DPO + SpecOPD refit gate, row `#3419`).

7. **Zero-Loss Progressive Upcycler (`upcycle`):**
   Runs exactness feasibility pre-checks before GPU allocation (dense-only source, monotonic
   width/depth/head counts, integer `headDim` multiple for RoPE/KDA+, exact GQA KV-group mapping,
   FFN shared+expert capacity, vocab/MTP/conv/gate parity) and produces streaming width+depth
   HyperCloning, Llama-Pro zero-init, and Sparse MoE upcycling blueprints (`CE delta <= 1e-6`).

8. **QuaRot `R1+R4` MXFP4, 32K/128K YaRN & Cross-OS Runtime Export (`export`):**
   Executes orthogonal Fast Walsh-Hadamard Transforms (`R1+R4` invariance `< 1e-12`), group-32
   MXFP4 E2M1/UE8M0 quantization with SQNR reporting and Package A 45-tensor BF16 sensitivity
   shield sizing (`0.325 GiB` + `8.89 MiB`), exact NTK-by-parts YaRN (`4K -> 32K/128K`) and
   `Q8_0` GQA KV RAM budgeting (`0.428 GiB @ 32K`, `0.727 GiB @ 128K`), and emits cross-OS runtime
   configs for macOS SDK 27.0 Metal 4.0 CLI (`mpp::tensor_ops::matmul2d`, `OctoTree-8`, `--daemon`,
   `--auto-k`, `--json-mode`), Windows/Linux SSE Server (`CUDA`/`ROCm`/`DirectML`/`CPU`, 34-IDE
   configs), and Bare-Metal C++20 SIMD (`ARM64 NEON`/`AVX-512F`/`AVX2+FMA`/scalar).
   - **Live MixQ KL Card Metrics (`#3452`), 4-Way Isolated Safetensors Writer (`#3451`), and Factory Gates (`#3419`):**
     - `quantExportRuntime.ts` (`buildMixqExportCard`, `buildCrossOsRuntimeExport`) and `executeModelFoundryAction({ kind: "export" })`
       wire `computeMixqKlCardReceipt()` directly into live export manifests and Markdown cards, attach
       `emitFourWayIsolatedShardPlan()` layouts, and run fail-closed `FM #54` compression, `FM #75` SPDX
       provenance, and `FM #77` standalone packager self-test gates from `model-factory-gates.ts`.
     - `packages/services/src/model-foundry/fourWaySafetensorsWriter.ts` wires `emitFourWayIsolatedShardPlan()`
       into a pure-CPU atomic async safetensors writer that classifies language backbone, PLE ngram table,
       Switch-MoE MTP sidecar, and vision-tower tensors into the four isolated shard files
       (`model-00001-of-NNNNN.safetensors`, `ngram-table.safetensors`, `mtp.safetensors`,
       `model-vision.safetensors`), emits `model.safetensors.index.json` (verified readable by
       `visitSafetensors`) and `four-way-shard-plan.json` (per-shard SHA-256 digests + `mtpContract`),
       and refuses path traversal, AppleDouble `._*` names, and invalid geometry.
     - `packages/desktop/src/main/training/modelFactoryPipelineGates.ts` wires fail-closed `FM #54` / `FM #75` / `FM #66` / `FM #76`
       admission into `runMlxQuantizeJob` (`trainingExports.ts`), `runMlxRecipeQuantizeJob`
       (`trainingRecipeQuantize.ts`), and `runNativeLoraMergeJob` (`trainingNativeLoraMerge.ts`) before
       spawning `orvlet-engine`.

9. **Adaptive `Bo8` TTC + 18-Cartridge `InfLoRA` Router + `GGUF v3` Exporter + Patch Verifier (`evaluate`):**
   Scores adaptive `Bo8` candidates with mutation-hardened verification, routes prompts across 18
   orthogonal `InfLoRA` cartridges in sub-millisecond Top-2 mode (primary `1.0`, secondary `0.65`,
   min ratio `0.45`, decisive weight `3.0`), exports and reads binary `GGUF v3` LoRA and Top-2
   composite adapters on pure CPU (`F32`/`F16`/`BF16`, 32-byte alignment, `0.0` F32 parity),
   builds compact symbol graphs and atomic multi-file patch plans with rollback, and computes exact
   paired McNemar p-values and Wilson 95% confidence intervals.

## Hygiene and Safety Invariants

- Pure CPU only unless an explicit training run is triggered; never imports MLX/Torch/Metal in
  Foundry planning or verification paths.
- Never emits private/link-local IP literals, machine hostnames, personal home paths, or
  proprietary internal bridge references in generated manifests or receipts.
- Uses strict `Nonian 1.0` / `v1` product branding and ASCII hyphens.

## Verification

- `pnpm exec tsx --test packages/services/test/modelFoundry.test.ts packages/desktop/test/modelFoundryIpc.test.ts`
- `pnpm typecheck`, `pnpm lint`, `pnpm architecture:check`, `pnpm spec:lint`
