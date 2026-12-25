import assert from "node:assert/strict";
import test from "node:test";

import builderConfig from "../packages/desktop/electron-builder.config.js";

test("desktop packages the optional Python worker source without a Python runtime", () => {
  const resources = builderConfig.extraResources;
  const worker = resources.find((entry) => entry.from === "native/train-worker" && entry.to === "train-worker");
  assert.ok(worker, "the optional train/export worker must remain packaged");
  // Every module reachable from the worker entry (tests/train-worker-packaging-row1423.test.mjs
  // recomputes the set); source only, never an interpreter.
  assert.deepEqual(worker.filter, ["orvlet_mlx_vision.py", "orvlet_mlx_audio.py", "orvlet_omni_speech.py", "orvlet_streaming_asr.py", "orvlet_lco_omni_embed.py", "orvlet_train.py", "orvlet_dpo.py", "orvlet_grpo.py", "orvlet_sequence_packing.py", "orvlet_gradient_training.py", "orvlet_training_state.py", "orvlet_training_evaluation_v153_row1423.py", "orvlet_coreml_palettize.py", "orvlet_training_modes.py", "orvlet_vlm_training.py", "orvlet_vlm_grpo.py", "orvlet_vlm_rewards.py", "orvlet_learned_facts.py", "orvlet_pruning_row1561.py", "orvlet_pretrain_row1564.py", "orvlet_abc_row1564.py", "orvlet_distributed_rank_row1563.py", "orvlet_distributed_sft_row1563.py", "orvlet_temporal_adapter.py", "orvlet_ltx_adapter.py", "orvlet_audio_train_v153_row1558.py", "orvlet_distillation_v153.py", "orvlet_teacher_endpoint.py", "orvlet_teacher_relay.py", "orvlet_runner_job.py", "orvlet_diffusion_lora_torch.py", "orvlet_decision.py", "orvlet_mtp_adapter.py", "orvlet_shortlist_drafter.py", "orvlet_set_evaluation_row1614.py", "orvlet_dt_lora.py", "orvlet_depth_compression_row2000.py", "orvlet_shared_basis_merge.py", "orvlet_qat.py", "orvlet_adapter_soup.py", "orvlet_benchmark.py", "orvlet_bundle_verify_row2639.py", "orvlet_chatml_input_audit.py", "orvlet_completion_gate.py", "orvlet_direction.py", "orvlet_distill_xtok.py", "orvlet_early_stop.py", "orvlet_fused_head.py", "orvlet_judge.py", "orvlet_merge.py", "orvlet_merge_methods.py", "orvlet_merge_parity_guards.py", "orvlet_moe_upcycle.py", "orvlet_multi_lora.py", "orvlet_optimize.py", "orvlet_preference_objectives.py", "orvlet_preflight.py", "orvlet_pretrain_mix.py", "orvlet_quant_export.py", "orvlet_quant_merge.py", "orvlet_quant_recovery_row2197.py", "orvlet_rl.py"]);

  const packagedInterpreters = resources.filter((entry) => {
    const paths = `${entry.from}/${entry.to}`;
    return /(?:^|\/)Python\.framework(?:\/|$)/iu.test(paths)
      || /(?:^|\/)(?:python|python3|python3\.\d+|python-runtime|python3-runtime)(?:\/|$)/iu.test(paths)
      || /(?:^|\/)cpython(?:\/|-)/iu.test(paths);
  });
  assert.deepEqual(packagedInterpreters, []);
});
