# Dense Qwen chat on the Neural Engine (row 2523)

Goal: a dense Qwen3 checkpoint can run chat on the Apple Neural Engine, leaving the GPU free, driven by the Orvlet Engine CLI.

Design
- `scripts/ane/qwen_ane_convert.py` converts an HF-layout dense Qwen3 checkpoint (bf16/fp16 safetensors) into a stateful Core ML
  single-token decode model (fp16, macOS 15 target, one KV-cache state of shape `[2*layers, kv_heads, ctx, head_dim]`).
  Inputs: `token` int32 `[1]`, `onehot` fp16 `[1,1,ctx,1]` (the cache slot written), `mask` fp16 `[1,1,1,ctx]` (additive),
  `rcos`/`rsin` fp16 `[1,1,head_dim]` (RoPE for the position). Output: `logits` fp16. The host (Swift or Python) tokenizes,
  applies the chat template, prefills one token at a time, then decodes greedily. Two separate state tensors do not load
  on this macOS (Core ML error -14), so K and V share one state.
- `orvlet-engine ane-chat --model <mlpackage> --tokenizer <HF folder> --prompt TEXT [--max-tokens N] [--units ne|gpu|cpu]`
  (`EngineANEChatCommand.swift`) loads the model with the chosen Core ML compute units, runs greedy chat and prints one JSON
  receipt (ids, text, prefill and decode tokens per second).
- Limits: fixed context (conversion time), single-token prefill, Qwen3 dense only, greedy only. The engine's normal
  `load`/chat protocol does not serve this model yet; the CLI command is the supported path.
- Local-first: no network is used after the weights and Python packages are on disk. Weights and the conversion venv live on
  the external drive.

Proof: convert Qwen3-0.6B, run `ane-chat --units ne`, compare ids with the GPU path (mlx-lm greedy), and sample GPU
utilization while the ANE run decodes (`ioreg -r -c IOAccelerator`, PerformanceStatistics "Device Utilization %").
