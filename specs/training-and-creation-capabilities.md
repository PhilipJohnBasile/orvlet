# Training and creation capabilities: local and external routes

Status: research intake and future implementation contract,2026-10-08. This specification adds no current runtime behavior, except the bounded local small-model and tokenizer pretraining experiment (row 1564), which is specified and implemented in [small-model-pretraining-row1564.md](small-model-pretraining-row1564.md). The audit receipt (`docs/parity-workstreams/receipts/training-and-creation-audit-2026-10-08/README.md`) maps candidate references, distinct requirements, current source gaps and future tests. Both local Mac execution and explicitly selected external services are in scope, including qualified hybrid workflows.

## Capability and job contracts

Each supported route declares provider/backend, exact model/revision, modality, objective/control support, hardware/resource admission, limits, required assets and licensing. Inference, training, editing and model export are independent capabilities. Unavailable/experimental/discontinued sources remain useful research; a supported replacement must preserve the required behavior and its own acceptance gates.

Training keeps Main's existing TrainingSupervisor as process/job owner. Local Host keeps local workspace/task state, including remote identity and leases. UI reaches services through hooks and platform operations through IPlatformService; agents retain stdio and CommandInbox admission/approval order. Extend public runtime-validated schemas before adding a reachable mode. Preserve older jobs, user files and the existing one-job/runtime governance contract unless a separately specified change qualifies concurrency.

External execution requires an explicitly selected provider, real account/credentials, environment, data upload scope and budget. Local failure must not silently upload or switch services. Submit/status/cancel/recover uses durable provider job identity and stale-run defenses; do not add hidden retries or duplicate charge risks. Distinguish queued, running, canceled, failed and artifact-ready states. Imported outputs retain provider/model/settings/source consent and workspace identity; expiration of remote URLs must not erase an already retained local artifact. Row 1562's submit/monitor/cancel/recover contract for an `openai-fine-tuning` provider is specified in `specs/external-training-jobs-row-1562.md`; its hosted-provider acceptance remains open until a real account job runs.

The reusable local/external job contract for row 1565 is specified in [media-creation-jobs.md](media-creation-jobs.md); it covers routes, consent/upload scope, job states, cancellation, recovery and artifact import, not UI or vendor adapters.

## Training, transformation and evaluation

Support separately qualified sequence, probability/logit and on-policy distillation. Bind teacher and student, tokenizer alignment, objective, masks/temperature, data terms and teacher costs. Never call top-k probabilities complete distributions. Reviewed curricula preserve actually executed domain judgments; absent/skipped/failed verification stays explicit. Training success requires held-out evaluation of the reloaded artifact against its original base, including regressions and absent measurements.

DoRA/full training and optimizer choices must reach the real worker from the strict public request, rather than existing as worker defaults. (Row 1555 implements this for the local worker: see [train-training-modes-row1555.md](train-training-modes-row1555.md).) Exact resume saves optimizer/scheduler/RNG/data cursor and revision identity; existing adapter-only resume stays labeled optimizer restart. Exact resume is implemented for every local method (standard and packed SFT, DPO, GRPO, gradient accumulation above 1; specs/train-and-export.md, "Exact resume"); external/remote routes remain unbuilt and need an owner-selected provider. Distributed primitives require separate rank/job/lease/checkpoint orchestration acceptance. Text, vision-language, speech/music, image/edit and video/audiovisual training each admit exact supported targets, processors/codecs and resource limits. Image/text vision-language adapter training on the local Mac route is specified in `specs/train-vision-language-adapters-row1557.md`; video/text and external routes remain unqualified. Small pretraining/tokenizer and structured pruning/recovery remain bounded experiments with licensed data and quality floors; the local pretraining/tokenizer experiment (frozen splits, leakage and tokenizer-drift rejection, hash-bound checkpoints, reload and an ABC-notation validity metric) is implemented per [small-model-pretraining-row1564.md](small-model-pretraining-row1564.md), while the explicitly selected external route (provider selection, exact upload scope, budget consent, refusal without selection) is implemented and tested against a stub provider only, no provider ships and real external execution is unverified. Structured pruning and recovery are specified in [structured-pruning-row1561.md](structured-pruning-row1561.md).

Ordinary gradient checkpointing recomputes activations. It does not qualify activation quantization, arbitrary14B-on16GB feasibility, full-state resume or distributed orchestration. Preserve row1227's original criterion and historic ordinary-checkpoint evidence; its corrected assessment is Partial until the remaining requirements actually pass.

### Row 1553: tokenizer-aligned logit and probability distillation (pure objective contract)

Status: the pure objective contract is implemented in `packages/shared/src/train-and-export/distillationObjectiveV153Row1553.ts`. The local worker, TrainingSupervisor job, export, reload and held-out comparison for rows 1552 (reviewed sequence distillation), 1553 (logit distillation) and 1554 (on-policy distillation) are specified in [teacher-distillation-v153.md](teacher-distillation-v153.md); external teacher routes remain unbuilt.

- Binding: teacher and student tokenizers each declare a file SHA-256 and vocabulary size. `identical` alignment requires equal hashes and sizes. `explicit-map` must be a bijection onto the student vocabulary; partial or many-to-one maps are refused.
- Targets: `full-logits` (complete distribution), `topk-logits` (declared k, unique aligned tokens), and `sequence-only` (token ids, no probabilities). Missing teacher probabilities on a masked position, and mixed payload kinds in one objective, are refused.
- Loss: masked positions only, `T^2 * KL(teacher_T || student_T)` averaged over masked positions. Top-k renormalizes both distributions over the kept tokens and is labeled `top-k-approximate-kl` with k. Sequence-only targets return `sequence-only` with no loss value and are never reported as full-vocabulary KL.
- The worker executes `identical` alignment only; `explicit-map` stays a contract-level check (teacher-distillation-v153.md).

Executed: `pnpm exec tsx --test packages/shared/test/distillation-objective.row1553.test.ts` (11 pass); `pnpm exec tsc --noEmit -p packages/shared/tsconfig.json` (exit 0).
Not run: `pnpm typecheck`, `pnpm lint`, `pnpm architecture:check`, any real model or GPU run, Electron.

## Creation and editing

Existing image, speech and bounded multi-shot requirements retain their original criteria. Add model-specific conditioning, transparent/reference editing and durable generation/edit history there. New project capabilities cover music structure/lyrics/notation/stems, sound effects/ambience, non-destructive audio editing/separation, timed multi-speaker voiceover/dubbing, longer movies built from editable bounded shots, beat/lyric-aligned music videos and restoration/upscale/interpolation/finishing.

Retain source assets and reversible edits. Show supported constraints and exact provider/model controls; do not claim lip-sync, synchronized joint generation, frame compliance or restored factual detail without measurement. A composed movie can exceed a single model's clip duration without falsely claiming one uninterrupted model generation. Video transcription and sampled visual understanding remain independent from creation. Custom media workflow nodes execute code and must retain ordinary installation/tool/network approvals.

Row 1572 contract, validator, retained assets and compliance measurement: [media-conditioning-row1572.md](media-conditioning-row1572.md).

## Verification

The22 new rows and44 cases in the receipt are unrun. Implementation needs appropriate contract/worker tests and real selected model/provider jobs. Check artifact reload, held-out quality, UI controls, restart/reconnect, cancellation, source/voice/reference consent, cost/upload scope and supported export. Compare exact hardware/backend and quality before claiming speed gains; CUDA/NATTEN figures do not establish Mac performance. A document, checkpoint download, configuration success or generated preview is not full feature acceptance.
- Media finishing slice (row 1573): `specs/media-finishing.md`.

Distributed gradient orchestration (row 1563) is specified in `specs/train-distributed-orchestration-row-1563.md`; it is wired into the Train tab and TrainingSupervisor IPC and runs a real small MLX model with LoRA; only the true second-Mac (ssh) run remains an owner-only gate.

Beat/lyric-aligned music videos (row 1571) have their own contract: `specs/music-video-assembly.md`.

Temporal video/audio adapter admission, the Orvlet reference route and the pinned public LTX-Video 0.9.1 route (PyTorch on Metal, mp4 clips, A/V alignment records, held-out evaluation and independent reload) are specified in `specs/train-temporal-adapters-v153-row-1560.md` (row 1560). Other public checkpoints are refused, and CUDA routes are described as external compute, never run.

Image diffusion and paired-edit adapter training (row 1559) is specified in
`specs/diffusion-adapter-training-row-1559.md`: Stable Diffusion 1.x/2.x attention LoRA from licensed
captions or paired edits, reloaded-artifact evaluation on held-out references, strict refusal of other
bases and formats.
