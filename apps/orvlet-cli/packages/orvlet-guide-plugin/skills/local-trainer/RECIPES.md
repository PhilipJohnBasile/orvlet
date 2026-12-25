# Local Trainer Recipes & Pure-CPU Preflight Contracts

## 1. Gemma 4 MoE & Multimodal LoRA (`@orvlet/shared/train-and-export`)
- **MoE 3D Expert LoRA (`planGemma4MoeExpertLora`):** Target `experts.gate_up_proj`, `experts.down_proj`, and `shared_expert` while asserting `freezeRouter: true` (`trainableRouterParams === 0`) and `freezePerLayerEmbeddings: true` on E2B/E4B.
- **Vision LoRA:** Use canonical soft-token budgets `[70, 140, 280, 560, 1120]`, align screenshot crops to `32px` ViT multiples (`IMAGE_MAX_UPSCALE = 8`), freeze `vision_tower` by default, and mask image placeholder tokens with `-100`.
- **Audio LoRA:** Enforce `bf16` precision, `16 kHz` mono PCM, clip duration `<= 30 s`, and `-100` masking on audio control tokens.

## 2. Reserved-Slot Adaptation, CPT & Preference Tuning
- **Reserved-slot token adaptation:** Adapt `<unused0>..<unused6226>` via `trainable_token_indices` without resizing the fixed vocabulary (`262,144`).
- **Continued Pre-Training (CPT):** Start from base (non-instruct) weights with at least a `10%` replay buffer to prevent catastrophic forgetting.
- **DPO / RLVR:** Run SFT before DPO (`ld_alpha = 0.1` length-desensitized objective); enforce terminal-EOS KL anchoring, zero-step `W8` PTQ control, and hard dev-look budgets.

## 3. Qwen3.5 / Qwen3.8 Local Coding Adaptation
- **Hybrid layers:** Freeze the MoE router; target full-attention projections, Gated DeltaNet blocks, and `shared_expert` with uniform `shared_expert.{gate,up,down}` quantization (`Q4` routed x `Q8-g64` shared admitted; never `Q4 x BF16`).
- **Distillation traces:** Harvest strictly visible-only (`visibility === "agent"`) teacher trajectories scrubbed by bounded-quantifier secret redaction (`bench-repo-recorder.ts`) with student-lineage cap `<= 50%`.

## 4. Verification Commands (Pure CPU)
- Pretokenized ChatML & grouped tool-template audit: `python3 packages/desktop/native/train-worker/orvlet_chatml_input_audit.py --help`
- Safe CLI preflight across all 14 `train-worker` argparse entrypoints: `python3 -m unittest packages/desktop/native/train-worker/tests/test_train_worker_argparse_help_row3429.py`
- Immutable holdout seal verification: `@orvlet/shared/node/holdout-seal-store`
