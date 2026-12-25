// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Philip John Basile. Licensed under the Apache License, Version 2.0.

#pragma once
#include <stddef.h>
#include <stdint.h>
#include <stdbool.h>
// The converter's reader API (specs/vmlx-model-conversions.md). Named here so a precompiled CLabGGUF
// module built before that header existed is invalidated by this file's change: adding a file to the
// umbrella directory alone does not invalidate a cached module.
#include "lab_gguf_convert.h"
#ifdef __cplusplus
extern "C" {
#endif
typedef struct lab_gguf_model lab_gguf_model;
typedef struct lab_gguf_control lab_gguf_control;
bool lab_gguf_supports_kv_value_mode(int32_t bits, bool turbo_quant);
// Both output pointers are required. Counts allocated sequence-memory buffers across live contexts.
void lab_gguf_kv_bytes(lab_gguf_model *model, uint64_t *resident, uint64_t *peak);
typedef struct lab_gguf_audio lab_gguf_audio;
typedef struct lab_gguf_vision lab_gguf_vision;
typedef struct { const char *role; const char *content; } lab_gguf_message;
typedef struct {
  int32_t prompt_tokens; int32_t output_tokens; bool length_limit; int32_t cached_tokens;
  // Context shift (specs/orvlet-engine-context-shift.md): shifts made, tokens discarded by them, and
  // prompt tokens dropped by truncation.
  int32_t context_shifts; int32_t discarded_tokens; int32_t truncated_tokens;
  // Rolling prompt cache (specs/orvlet-engine-context-shift.md): the context was kept after this
  // request, holding this many tokens.
  bool kept_cache; int32_t kept_tokens;
  // Self-speculation (specs/orvlet-engine-self-speculative-decoding-v153-row-1224.md) and draft-model
  // speculation (specs/orvlet-engine-gguf-speculative-decoding-v153-row-653.md): the strategy that ran
  // (0 none, 1 ngram-simple, 2 ngram-map-k, 3 ngram-mod, 4 draft-mtp, 5 draft-model), whether one ran
  // (0 none requested, 1 it ran, 2 this request's shape decodes one token at a time, 3 the draft
  // model tokenizes this prompt differently), then the counts: verification rounds that had candidates,
  // candidates proposed and accepted, target decode calls after the prompt, positions the target
  // verified, and proposal calls of the MTP head or the draft model.
  int32_t spec_type; int32_t spec_fallback; int32_t spec_rounds; int32_t spec_proposed; int32_t spec_accepted;
  int32_t spec_target_calls; int32_t spec_verified_positions; int32_t spec_head_calls;
} lab_gguf_usage;
typedef bool (*lab_gguf_snapshot)(const uint8_t *, size_t, void *);
// One generated token's log-probability and optional normalized entropy as JSON:
// {"b":[bytes],"l":logprob,"entropy":0.4,"top":[{"b":[bytes],"l":logprob}, ...]}; false cancels.
typedef bool (*lab_gguf_token_logprobs)(const char *, size_t, void *);
lab_gguf_control *lab_gguf_control_create(void);
void lab_gguf_control_cancel(lab_gguf_control *);
// Asks a running chat generation to end the model's reasoning now (thread-safe). The generation
// forces llama.cpp's reasoning-budget closing sequence once the model is inside its reasoning;
// only a request sent with "reasoning_control": true has that sampler.
void lab_gguf_control_end_reasoning(lab_gguf_control *);
void lab_gguf_control_free(lab_gguf_control *);
// Prompt progress: called from the generating thread after each prompt batch with (processed, total)
// prompt tokens and `user`; set before generation starts (added for the Orvlet Engine's
// return_progress, specs/orvlet-engine-runtime-parity.md).
// During lab_gguf_load the same callback reports model-load progress as (done, 10000)
// (specs/orvlet-engine-load-progress.md).
typedef void (*lab_gguf_progress)(int32_t, int32_t, void *);
void lab_gguf_control_set_progress(lab_gguf_control *, lab_gguf_progress, void *user);
// Zero means an invalid or unsupported tensor layout. Never abort on bad input.
uint64_t lab_gguf_tensor_bytes(uint32_t type, const uint64_t *dimensions, size_t rank);
lab_gguf_model *lab_gguf_load(const char *path, lab_gguf_control *, char *error, size_t error_size);
lab_gguf_model *lab_gguf_load_templates(const char *path, const char *chat_template, const char *tool_template,
  bool vocabulary_only, lab_gguf_control *, char *error, size_t error_size);
// GGUF performance controls (specs/orvlet-engine-gguf-performance-and-adaptive-draft.md).
// gpu_layers: repeating layers on Metal, -1 all (with the output layer), 0 none.
// cpu_threads: llama.cpp worker threads for this model's contexts, 0 the default.
// mmap: -1 automatic, 0 off, 1 on. mlock: keep the weights resident.
// cpu_layers: cpu_layer_count (0-512) zero-based decoder-layer indices whose weights use CPU buffers
// (specs/orvlet-engine-gguf-device-topology-v153-row-1275.md); NULL/0 keeps every layer on Metal.
// CPU layers require gpu_layers -1.
// Engine-owned GGUF cluster (specs/orvlet-engine-distributed-inference-v153-row1197.md, row 502):
// rpc_endpoints are rpc_endpoint_count (0-7) loopback "host:port" entrances of the leader's own TLS
// tunnels, one per paired worker; tensor_split has rpc_endpoint_count + 1 proportions, this Mac's
// Metal device first. llama.cpp then assigns contiguous layer ranges across the devices (layer split).
// A cluster load needs gpu_layers -1 and no cpu_layers.
// SSD-backed routed-expert streaming (row 1974, specs/orvlet-engine-memory-mapped-weights-v153-row-1116.md,
// "GGUF mixture-of-experts beyond the resident budget"): every routed-expert tensor keeps a host
// buffer in the mapped file, and every request context keeps a device cache of `moe_cache_bytes`
// expert bytes, so a missing expert is copied from SSD instead of failing the load. 0 disables.
// `expert_pattern` is the regular expression llama.cpp matches against tensor names; NULL uses the
// default `\.ffn_(gate|up|down|gate_up)_exps\.` (shared experts and routers stay dense).
typedef struct {
  int32_t gpu_layers; int32_t cpu_threads; int32_t mmap; bool mlock;
  const uint32_t *cpu_layers; int32_t cpu_layer_count;
  const char *const *rpc_endpoints; int32_t rpc_endpoint_count; const float *tensor_split;
  size_t moe_cache_bytes; const char *expert_pattern;
  // Layer-major prefill groups (row 2289, same spec, "Layer-major prefill groups"): 1 runs the whole
  // prefill chunk as one llama.cpp micro-batch, so every decoder layer is computed over all tokens of
  // the group in one dispatch and a streamed load reads each layer's experts once per group instead
  // of once per 128-token slice. 0 keeps the 128-token slices for a resident load and groups a
  // streamed load (the default). -1 forces the 128-token slices on a streamed load as well; it exists
  // only so the measurement can run the same streamed prompt both ways (ORVLET_ENGINE_PREFILL_GROUP=0).
  int32_t grouped_prefill;
  // The documented llama-server `-b` / `-ub` prompt batch and micro-batch sizes (row 2173 and
  // specs/vision-ocr-preset-and-gguf-batching.md): 0 keeps the engine default.
  int32_t batch_tokens;
  int32_t micro_batch_tokens;
  // KV-cache quantization for llama_context: 0 = default F16, 8 = GGML_TYPE_Q8_0, 4 = GGML_TYPE_Q4_0.
  // Zero-initialized options preserve the F16 default. Quantized V requires flash attention enabled;
  // when flash attention is explicitly OFF, type_v falls back to F16 inside context creation.
  int32_t kv_type_k; int32_t kv_type_v;
} lab_gguf_load_options;
// Where a cluster load placed the weights, as JSON {"devices": [{"device", "endpoint" (null for this
// Mac), "weightBytes", "firstLayer", "endLayerExclusive"}], "hostWeightBytes"}; layer ranges come
// from llama.cpp's own per-layer assignment report (-1 when a device received no decoder layer).
// Returns the length written (0 when the model was not loaded as a cluster or the buffer is small).
size_t lab_gguf_cluster_placement(const lab_gguf_model *, char *out, size_t size);
// This Mac's Metal device memory (free, total) as ggml reports it; false without a Metal device.
bool lab_gguf_metal_device_memory(uint64_t *free_bytes, uint64_t *total_bytes);
// Live llama.cpp ggml-metal capability probe (specs/m5-neural-accelerators.md): reports whether
// the active Metal backend supports Apple10 (M5+), Metal 4, and llama.cpp's Metal 4 tensor API
// (matching ggml-metal-device.m's admission rules). Returns false when no Metal device is present.
bool lab_gguf_metal_capabilities(bool *supports_apple10, bool *supports_metal4,
  bool *tensor_api_enabled, char *description, size_t description_size);
// A paired worker's Metal device memory through the tunnel entrance `endpoint`. The pinned llama.cpp
// aborts the process when an endpoint cannot be reached: callers verify the tunnel first.
bool lab_gguf_rpc_device_memory(const char *endpoint, uint64_t *free_bytes, uint64_t *total_bytes);
// Serves this Mac's Metal device to one leader over llama.cpp's raw RPC protocol on `endpoint`
// ("127.0.0.1:port" only: the raw protocol is unauthenticated). Blocks for the process lifetime;
// returns only when the server could not start.
int32_t lab_gguf_rpc_serve(const char *endpoint, int32_t threads);
lab_gguf_model *lab_gguf_load_with_options(const char *path, const lab_gguf_load_options *,
  lab_gguf_control *, char *error, size_t error_size);
// Repeating layers whose weights llama.cpp placed on Metal, and the model's repeating layers
// (GGUF block_count, multi-token-prediction layers included).
void lab_gguf_offload(const lab_gguf_model *, int32_t *offloaded, int32_t *layers);
// The worker threads this model's contexts use.
int32_t lab_gguf_cpu_threads(const lab_gguf_model *);
// Resolved KV-cache quantization bits (0 = F16 default, 8 = Q8_0, 4 = Q4_0).
void lab_gguf_kv_cache_types(const lab_gguf_model *, int32_t *type_k, int32_t *type_v);
// Weight buffers as llama.cpp allocated them at load (row 1275): host (CPU) and Metal bytes, from its
// per-buffer report rounded to 0.01 MiB, and the decoder layers the load placed on CPU buffers.
void lab_gguf_placement(const lab_gguf_model *, uint64_t *host_bytes, uint64_t *metal_bytes, int32_t *cpu_layers);
// Like lab_gguf_load, and also loads the checkpoint's own multi-token prediction (nextn) layers when
// its metadata declares them (specs/orvlet-engine-mtp-speculation.md, "GGUF target-native MTP").
lab_gguf_model *lab_gguf_load_mtp(const char *path, lab_gguf_control *, char *error, size_t error_size);
lab_gguf_model *lab_gguf_load_mtp_with_options(const char *path, const lab_gguf_load_options *,
  lab_gguf_control *, char *error, size_t error_size);
// MTP (nextn) layers the GGUF declares, and those loaded with this model (0 when it was loaded without
// them). Requests may use "draft-mtp" only when the loaded count is positive.
int32_t lab_gguf_declared_mtp_layers(const lab_gguf_model *);
int32_t lab_gguf_loaded_mtp_layers(const lab_gguf_model *);
// Whether the model keeps recurrent state (recurrent or hybrid), so speculative rollback needs state
// snapshots.
bool lab_gguf_is_recurrent(const lab_gguf_model *);
uint64_t lab_process_memory(int32_t pid);
int32_t lab_gguf_chat_plan(lab_gguf_model *, const char *request_json, char *output, size_t output_size,
  char *error, size_t error_size);
void lab_gguf_free(lab_gguf_model *);
uint64_t lab_gguf_weights_bytes(const lab_gguf_model *);
bool lab_gguf_supports_tools(const lab_gguf_model *);
// Whether the embedded template supports the enable_thinking switch.
bool lab_gguf_supports_thinking(const lab_gguf_model *);
// Parser diagnostics as JSON {"architecture","chatFormat","supportsTools","supportsThinking",
// "thinkingStart","thinkingEnds"}; returns the length written (0 on failure).
size_t lab_gguf_describe(const lab_gguf_model *, char *out, size_t size);
// Bounded OpenAI-shaped messages/tools, rendered and parsed by the model's own
// embedded template. Snapshots contain only display text. The final JSON result
// is published after a complete generation; incomplete calls never execute.
// Optional request fields: "response_schema" (a JSON Schema the whole answer must
// match, enforced by a grammar from the first token) and "top_logprobs" (0-20:
// report each token's log-probability and that many alternatives through
// `logprobs`, which receives the same `user`), "enable_thinking" (render with thinking on; the
// reasoning is parsed out of the answer and reported through `reasoning` as cumulative text) and
// "reasoning_control" (arm lab_gguf_control_end_reasoning). A request with "raw_prompt" (a string)
// is a raw completion instead: that text is tokenized as sent, without a template or parsing, and the
// result is {"role": "assistant", "content": text}; "messages" and "tools" are then not read
// ("top_logprobs" still reports each generated token through `logprobs`).
// "sampling.self_speculative" ({"type": "ngram-simple" | "ngram-map-k" | "ngram-mod" | "draft-mtp" |
// "draft-model", "max_tokens", ...}) verifies proposals against the target on a one-at-a-time load;
// only tokens the target's own sampler chose are emitted
// (specs/orvlet-engine-self-speculative-decoding-v153-row-1224.md; "draft-model" needs an attached
// draft, specs/orvlet-engine-gguf-speculative-decoding-v153-row-653.md).
/// Draft-model speculative decoding (specs/orvlet-engine-gguf-speculative-decoding-v153-row-653.md):
/// pairs a loaded draft GGUF with a loaded one-at-a-time target once the pinned llama.cpp `draft-simple`
/// initialization accepts the pair (vocabulary type, BOS/EOS and token texts) on two temporary
/// 256-token contexts. NULL detaches. The target never owns the draft: the caller keeps the draft
/// alive until it detaches it or frees the target, and attaches only while no request runs. Requests
/// then name it with "sampling.self_speculative" {"type": "draft-model", "max_tokens": 1-8}.
/// 0 attached (or detached), 1 an invalid pair (identical models, incompatible vocabularies), 2 an
/// unsupported pair (batched, recurrent or hybrid draft, a draft with its own draft), 3 the check's
/// contexts could not be allocated; `error` says which.
int32_t lab_gguf_attach_draft(lab_gguf_model *target, lab_gguf_model *draft, char *error, size_t error_size);
/// Live GGUF LoRA adapters (specs/orvlet-engine-lora-adapters.md): attaches up to 4 validated
/// `.gguf` LoRA adapters with scales in [-4, 4] via llama.cpp's `llama_adapter_lora_init` and
/// `llama_set_adapters_lora`. All inputs are validated and loaded before replacing active state, so
/// any failure leaves prior adapters and caches untouched. Whenever the active `(path, scale)` tuple
/// changes, the rolling kept KV cache, warm KV slots and any idle batched KV memory are wiped and
/// zeroed (`kept_epoch` advances) so unadapted or prior-adapter KV is never reused. Pass `count == 0`
/// (or call `lab_gguf_clear_lora_adapters`) to clear all adapters.
/// Returns 0 on success, 1 on invalid input, -1 on load/application failure.
int32_t lab_gguf_set_lora_adapters(lab_gguf_model *, const char *const *paths, const float *scales,
  size_t count, char *error, size_t error_size);
void lab_gguf_clear_lora_adapters(lab_gguf_model *);
int32_t lab_gguf_active_lora_count(const lab_gguf_model *);
/// Tests only: exercises active GGUF LoRA tuple comparison, `kept_epoch` bump and warm-slot/KV
/// invalidation on a weightless `lab_gguf_create_empty_for_testing()` shell model.
int32_t lab_gguf_set_lora_adapters_for_testing(lab_gguf_model *, const char *const *paths, const float *scales,
  size_t count, char *error, size_t error_size);
/// Flash attention for this model's contexts: -1 automatic, 0 off, 1 on (llama_flash_attn_type).
/// Set right after loading, before batching starts; false for an invalid mode.
bool lab_gguf_set_flash_attention(lab_gguf_model *, int32_t mode);
/// The attention kernel this model's contexts actually run (specs/metal-flash-attention-toggle.md):
/// decodes one token in a small context with the model's flash-attention setting and counts the fused
/// flash-attention nodes by the backend that computes them. llama.cpp resolves `auto` inside context
/// creation and exposes no getter, so the executed graph is the evidence. Writes JSON
/// {"fusedNodes", "metalNodes", "cpuNodes", "otherNodes", "headDim", "recurrent"}; returns its
/// length, 0 when the probe context could not be created or decoded.
size_t lab_gguf_probe_attention(lab_gguf_model *, char *out, size_t out_size);
/// Continuous batching (specs/orvlet-engine-serving.md): after this, chat and raw generation of this
/// model share one context of `slots` sequences, each limited to `context_tokens`.
/// `pool_tokens` is the key/value page pool's cells (specs/orvlet-engine-gguf-kv-pages-row-1206.md): 0
/// is `slots × context_tokens` (never pages); a smaller pool pages requests out under pressure.
/// `allocated_bytes` receives what creating the batched context added to the process footprint (its
/// cells and compute buffers), measured so the caller can reserve or refuse it.
bool lab_gguf_batching_start(lab_gguf_model *, uint32_t context_tokens, int32_t slots, uint32_t pool_tokens,
  uint64_t *allocated_bytes, char *error, size_t error_size);
/// Frees the context kept after the last one-at-a-time request (the rolling prompt cache); returns
/// the tokens it held.
int32_t lab_gguf_release_kept(lab_gguf_model *);
/// Like lab_gguf_release_kept, after llama_memory_clear(memory, true) zeroed the kept context's data
/// buffers. zeroed: -1 nothing was kept, 1 cleared with no cell left, 0 not proved.
int32_t lab_gguf_wipe_kept(lab_gguf_model *, int32_t *zeroed);
/// Releases and zeroes a single partition from both the active kept context and the in-memory
/// warm KV session pool, leaving other partitions intact.
int32_t lab_gguf_release_partition(lab_gguf_model *, const char *partition, int32_t *zeroed);
/// Trims stashed in-memory warm KV slots under memory pressure while leaving the active kept
/// context intact. Retains at most `keep_slots` most-recently-used warm slots (0 evicts all),
/// zero-filling and releasing evicted slot buffers without bumping `kept_epoch`. Returns total
/// state bytes freed and writes the evicted slot count to `evicted_slots` when non-null.
size_t lab_gguf_trim_warm_slots(lab_gguf_model *, size_t keep_slots, int32_t *evicted_slots);
/// Tests only: creates a lightweight shell model without weights to exercise warm-slot eviction
/// and zero-filling in unit tests (release with `lab_gguf_free`).
lab_gguf_model *lab_gguf_create_empty_for_testing(void);
/// Tests only: inserts a synthetic non-zero warm KV slot into `warm_slots`.
bool lab_gguf_push_warm_slot_for_testing(lab_gguf_model *, const char *partition, size_t state_bytes,
  size_t token_count);
/// Tests only: inspects current `warm_slots` count, total state bytes, and `kept_epoch`.
void lab_gguf_warm_slot_stats_for_testing(lab_gguf_model *, size_t *slot_count, size_t *total_bytes,
  uint64_t *kept_epoch);
/// Tests only: media span descriptor for verifying atomic media-digest / position-gated KV prefix reuse.
typedef struct {
  size_t token_offset;
  size_t token_count;
  int32_t pos_start;
  int32_t pos_count;
  int32_t chunk_type;
  bool non_causal;
  bool mrope;
  const char *digest;
} lab_gguf_media_span_test;
/// Tests only: computes safe atomic prefix reuse between a cached and incoming GGUF multimodal sequence.
/// Returns true when both sequences are internally consistent; writes reused token and decoder-pos counts.
bool lab_gguf_media_prefix_match_for_testing(
  const int32_t *cached_tokens, size_t cached_token_count,
  const lab_gguf_media_span_test *cached_spans, size_t cached_span_count, int32_t cached_total_pos,
  const int32_t *incoming_tokens, size_t incoming_token_count,
  const lab_gguf_media_span_test *incoming_spans, size_t incoming_span_count, int32_t incoming_total_pos,
  size_t *out_reused_tokens, int32_t *out_reused_pos);
/// Tests only: computes the canonical SHA-256 hex digest for a packed RGB24 image buffer.
size_t lab_gguf_image_digest_for_testing(const uint8_t *rgb, uint32_t width, uint32_t height,
  char *hex_out, size_t hex_size);
/// Tests only: verifies context dimension reuse compatibility (including non-causal n_ubatch floor).
bool lab_gguf_context_reuse_compatible_for_testing(
  uint32_t kept_n_ctx, int32_t kept_n_batch, uint32_t kept_n_ubatch, uint32_t kept_n_rs_seq,
  uint32_t req_n_ctx, int32_t req_n_batch, uint32_t req_n_ubatch, uint32_t req_n_rs_seq);
/// Tests only: exercises row-1694 control-token span isolation on a vision chat prompt without
/// needing model weights. Writes guarded `(offset, length)` pairs into `out_offsets`/`out_lengths`.
/// Returns 0 on clean/guarded, -1 on fallback/error.
int32_t lab_gguf_guard_vision_spans_for_testing(
  const char *const *control_spellings, size_t control_count,
  const char *template_prefix, const char *user_content, const char *template_suffix,
  const char *media_marker,
  size_t *out_offsets, size_t *out_lengths, size_t capacity, size_t *out_count,
  char *outcome, size_t outcome_size);
// Saved prompt-cache slots (specs/orvlet-engine-gguf-cache-slots.md). Sequence state is exchanged
// only for the retained one-at-a-time context. info: 0 ready, 1 no matching state, 2 batched, -1
// invalid. export: 0 ready, -1 invalid/changed. restore: 0 installed, 1 invalid state, 2 batched,
// 3 invalid request, 4 context allocation failed. A failed restore never replaces the kept context.
int32_t lab_gguf_kept_cache_info(lab_gguf_model *, const char *partition, size_t *state_bytes,
  size_t *token_count, uint32_t *context_tokens, int32_t *batch_tokens);
int32_t lab_gguf_kept_cache_export(lab_gguf_model *, const char *partition, uint8_t *state_data,
  size_t state_capacity, int32_t *tokens, size_t token_capacity);
int32_t lab_gguf_kept_cache_restore(lab_gguf_model *, const char *partition, uint32_t context_tokens,
  int32_t batch_tokens, const uint8_t *state_data, size_t state_size, const int32_t *tokens,
  size_t token_count, char *error, size_t error_size);
/// Whether this model's llama.cpp memory can shift positions (context shift needs it).
bool lab_gguf_can_context_shift(lab_gguf_model *);
/// Tests only: the next batched decode holding a request of this cache partition fails as if
/// llama.cpp had refused it (error isolation).
bool lab_gguf_batching_fail_partition(lab_gguf_model *, const char *partition);
/// Tests only: each page-in reads the restored cells back and compares them with the paged-out copy;
/// kvPool then reports pagedInVerified and pagedInMismatched.
bool lab_gguf_batching_verify_pages(lab_gguf_model *, bool on);
/// JSON: slots, running, waiting, peak, steps, sharedSteps, sharedPromptTokens, sharesPrefixes, and
/// kvPool (cell counts from llama.cpp's cell metadata after the last step) for a plain key/value cache.
size_t lab_gguf_batching_stats(lab_gguf_model *, char *out, size_t size);
// Ephemeral shared-prefix, independent-sequence next-token logits. No sampling or persistent KV.
// JSON input: prompts:[string], counts:[2..26], serial_reference:bool (native tests only).
int32_t lab_gguf_system_one(lab_gguf_model *, const char *json, uint32_t context_tokens,
  lab_gguf_control *, char *result_json, size_t result_size, char *error, size_t error_size);
// Teacher-forced next-token scoring in an ephemeral context (specs/quantization-matrix-v153-row-1097.md):
// writes losses[i] = -log p(tokens[i + 1] | tokens[0...i]) from unmodified logits for i < count - 1.
// Returns 0, 1 when cancelled, 2 for invalid input, or -1 with a message in `error`.
int32_t lab_gguf_score_tokens(lab_gguf_model *, const int32_t *tokens, size_t count, lab_gguf_control *,
  double *losses, char *error, size_t error_size);
typedef struct {
  const uint8_t *rgb;
  uint32_t width;
  uint32_t height;
} lab_gguf_image;
// Chat vision support via llama.cpp mtmd (v1.0.0): attach a sibling mmproj projector to a loaded
// chat model so multimodal chat turns can evaluate interleaved text and RGB24 image chunks.
bool lab_gguf_model_attach_vision(lab_gguf_model *model, const char *projector_path,
  bool use_gpu, int32_t threads, char *error, size_t error_size);
/// Detaches any attached mmproj vision projector (releasing mtmd_context back to 0 bytes) without
/// modifying the active kept text KV context, kept_epoch, or stashed warm KV slots.
void lab_gguf_model_detach_vision(lab_gguf_model *model);
bool lab_gguf_model_has_vision(const lab_gguf_model *model);
const char *lab_gguf_model_vision_marker(const lab_gguf_model *model);
int32_t lab_gguf_generate_chat(lab_gguf_model *, const char *request_json,
  uint32_t context_tokens, int32_t maximum_tokens, float temperature,
  lab_gguf_control *, lab_gguf_snapshot, lab_gguf_token_logprobs logprobs, lab_gguf_snapshot reasoning,
  void *user, lab_gguf_usage *, char *result_json, size_t result_size, char *error, size_t error_size);
int32_t lab_gguf_generate_chat_multimodal(lab_gguf_model *, const char *request_json,
  const lab_gguf_image *images, size_t image_count,
  uint32_t context_tokens, int32_t maximum_tokens, float temperature,
  lab_gguf_control *, lab_gguf_snapshot, lab_gguf_token_logprobs logprobs, lab_gguf_snapshot reasoning,
  void *user, lab_gguf_usage *, char *result_json, size_t result_size, char *error, size_t error_size);
// 0 = complete, 1 = cancelled, 2 = context exceeded, -1 = failure.
// Calls are serialized by the Swift owner; cancellation alone is thread-safe.
int32_t lab_gguf_generate(lab_gguf_model *, const lab_gguf_message *, size_t count,
  uint32_t context_tokens, int32_t maximum_tokens, float temperature,
  lab_gguf_control *, lab_gguf_snapshot, void *user, lab_gguf_usage *,
  char *error, size_t error_size);
// Task-specific Qwen3-ASR decoder + audio projector; no chat/tool capability.
// The Swift adapter validates both data artifacts and owns memory admission.
lab_gguf_audio *lab_gguf_audio_load(const char *model, const char *projector,
  lab_gguf_control *, char *error, size_t error_size);
void lab_gguf_audio_free(lab_gguf_audio *);
// One 0.1–30 second mono 16 kHz PCM window. 3 = incomplete, never committed.
int32_t lab_gguf_audio_transcribe(lab_gguf_audio *, const float *, size_t samples,
  const char *language, int32_t maximum_tokens, lab_gguf_control *, lab_gguf_snapshot, void *user,
  lab_gguf_usage *, char *error, size_t error_size);
// Task-specific GGUF vision model (row 2459): decoder + mmproj projector, one image question per call.
// `rgb` is width*height*3 bytes. The answer streams through `snapshot` (whole text so far). 0 = done.
lab_gguf_vision *lab_gguf_vision_load(const char *model, const char *projector,
  lab_gguf_control *, char *error, size_t error_size);
void lab_gguf_vision_free(lab_gguf_vision *);
int32_t lab_gguf_vision_answer(lab_gguf_vision *, const uint8_t *rgb, uint32_t width, uint32_t height,
  const char *question, int32_t maximum_tokens, lab_gguf_control *, lab_gguf_snapshot, void *user,
  lab_gguf_usage *, char *error, size_t error_size);
// Token utilities (specs/orvlet-engine-runtime-parity.md). render_chat takes the same request JSON as
// generate_chat and returns the exact prompt it would prefill and that prompt's token count.
// tokenize and detokenize return 2 when the output buffer is too small (the needed size is written
// to `count` / `written`), 0 on success and -1 on failure.
int32_t lab_gguf_render_chat(lab_gguf_model *, const char *request_json, char *prompt, size_t prompt_size,
  int32_t *token_count, char *error, size_t error_size);
// The exact token ids a chat request (generate_chat's messages/tools/enable_thinking/tool_choice) would
// prefill, with the control-token guard applied (row 1694). `outcome` receives "clean", "guarded" or
// "fallback: <reason>". Returns 2 when `capacity` is too small (the needed count is in `count`).
int32_t lab_gguf_chat_prompt_tokens(lab_gguf_model *, const char *request_json, int32_t *tokens, size_t capacity,
  size_t *count, char *outcome, size_t outcome_size, char *error, size_t error_size);
// Parses `tokens` as a chat request's answer exactly as generation does, with the row 1694 output marker
// guard (markers count only when their dedicated token id produced them). Writes the message JSON plus
// "_orvlet_neutralized_markers"; returns 2 when the buffer is too small. A request with
// "_orvlet_unguarded": true parses without the guard (a diagnostic comparison).
int32_t lab_gguf_parse_chat_output(lab_gguf_model *, const char *request_json, const int32_t *tokens, size_t count,
  char *result_json, size_t result_size, char *error, size_t error_size);
int32_t lab_gguf_tokenize(lab_gguf_model *, const char *text, size_t length, bool add_special, bool parse_special,
  int32_t *tokens, size_t capacity, size_t *count, char *error, size_t error_size);
int32_t lab_gguf_vocab_size(const lab_gguf_model *);
// The token's text including special tokens; the byte count, negative when the buffer is too small or
// the id is invalid.
int32_t lab_gguf_token_piece(const lab_gguf_model *, int32_t token, char *piece, size_t piece_size);
int32_t lab_gguf_detokenize(const lab_gguf_model *, const int32_t *tokens, size_t count,
  char *text, size_t text_size, size_t *written, char *error, size_t error_size);
// GGUF sentence encoders (mean, CLS or last-token pooling) and cross-encoder rerankers (rank
// pooling) for embeddings and rerank. One call encodes one window of at most
// `lab_gguf_encoder_window` tokens into `dimensions` floats (not normalized), or ranks one
// query/document pair into a single relevance logit when `lab_gguf_encoder_is_reranker` is true.
typedef struct lab_gguf_encoder lab_gguf_encoder;
lab_gguf_encoder *lab_gguf_encoder_load(const char *path, lab_gguf_control *, char *error, size_t error_size);
void lab_gguf_encoder_free(lab_gguf_encoder *);
int32_t lab_gguf_encoder_dimensions(const lab_gguf_encoder *);
int32_t lab_gguf_encoder_window(const lab_gguf_encoder *);
uint64_t lab_gguf_encoder_weights_bytes(const lab_gguf_encoder *);
bool lab_gguf_encoder_is_reranker(const lab_gguf_encoder *);
int32_t lab_gguf_encoder_tokenize(const lab_gguf_encoder *, const char *text, size_t length, bool add_special,
  int32_t *tokens, size_t capacity, size_t *count, char *error, size_t error_size);
int32_t lab_gguf_encoder_pair_tokens(const lab_gguf_encoder *, const char *query, size_t query_length,
  const char *document, size_t document_length, int32_t *tokens, size_t capacity, size_t *count,
  char *error, size_t error_size);
int32_t lab_gguf_encoder_embed(lab_gguf_encoder *, const int32_t *tokens, size_t count, float *output,
  size_t dimensions, char *error, size_t error_size);
int32_t lab_gguf_encoder_rank(lab_gguf_encoder *, const int32_t *tokens, size_t count, float *score,
  char *error, size_t error_size);
#ifdef __cplusplus
}
#endif
