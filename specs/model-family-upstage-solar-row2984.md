# Upstage Solar family (row 2984)

Public Solar weights: `upstage/Solar-Open-100B` (model_type `solar_open`: 48 layers, 64 heads, 8 KV heads, head_dim 128, 128 routed experts, 8 per token, 1 shared) and `upstage/Solar-Open2-250B`. Solar Pro 4 has only a tokenizer repository, so it is not runnable. llama.cpp stores Solar Open as architecture `glm4moe` with the `solar-open` pre-tokenizer.

- GGUF: `glm4moe` is admitted as a chat architecture (`GGUFModelMetadata.chatArchitectures`). It is grouped-query full attention, so the standard F16 key/value estimate applies and admission never undercounts memory.
- A model that does not fit this Mac gets the existing fit verdict; the 250B variant is judged by `ModelFit` against free memory, not by a hard-coded refusal.
- Acceptance (load, temperature-0 reply against llama.cpp, template and tool format, speed) is proven by `scripts/qualification/family-matrix-rows-29xx.mjs` receipts, not by this admission alone.
