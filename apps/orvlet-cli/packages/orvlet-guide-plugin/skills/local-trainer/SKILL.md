---
name: local-trainer
description: "Guide local Apple Silicon MLX LoRA, QLoRA, SFT, DPO/RLVR, vision/audio multimodal tuning, and LiteRT-LM / GGUF export workflows inside Orvlet without leaking credentials or overfitting holdouts."
when_to_use: "Load when designing, validating, or running local model fine-tuning, adapter merging, distillation, or mobile/edge export recipes on Apple Silicon."
---

# Local Trainer Skill (Clean-Room Orvlet Workflow)

Use this skill to plan and validate local Apple Silicon model adaptation workflows against Orvlet's built-in pure-CPU preflight contracts before spending GPU time.

## Workflow

1. **Read `RECIPES.md` in this folder** to pick the verified recipe family (Gemma 4 MoE frozen-router 3D expert LoRA, Qwen3.5/3.8 hybrid Attn+GDN+`shared_expert` QLoRA, reserved-slot `<unused*>` token adaptation, vision/audio multimodal LoRA, or teacher-to-student distillation).
2. **Enforce pre-training invariants on CPU first:**
   - **Frozen router & PLE:** On MoE checkpoints (`gemma4-26b-a4b`, `qwen3_5_moe`), verify the router (`router`, `moe_router`, `top_k_gate`) and E2B/E4B Per-Layer Embeddings remain strictly frozen (`planGemma4MoeExpertLora`).
   - **ChatML supervision & tail preservation:** Audit pretokenized multi-turn trajectories with `packages/desktop/native/train-worker/orvlet_chatml_input_audit.py` so loss masks cover only assistant spans + EOS (`-100` on `<|tool_response|>` / tool turns) and context compaction trims only older tool payloads while preserving the final edit/test/submit tail verbatim.
   - **Data & license hygiene:** Reject noncommercial / incompatible teacher weights (SPDX fence), deduplicate held-out `(prefix, suffix)` pairs, and verify zero credential leakage via bounded-quantifier secret scanning before writing datasets or harvested traces.
3. **Require a zero-step baseline & sealed holdout:**
   - Record the zero-step base/PTQ score before training.
   - Bind final `n=60` McNemar certification runs to an immutable `O_CREAT | O_EXCL` holdout seal (`@orvlet/shared/node/holdout-seal-store`) so sealed holdouts are scored once and cannot be overwritten.
4. **Export & verify:**
   - When targeting mobile/edge `.litertlm`, verify `--externalize_embedder` / PLE externalization constraints (`validateLiteRtLmExport`).
   - Never promote a candidate checkpoint without post-merge parity checks (RMSNorm weight-offset guard, top-8 routing overlap, and multi-token stop verification).

License: Apache-2.0 (clean-room Orvlet contributor skill inspired by open local-training workflows; no upstream vendor code copied).
