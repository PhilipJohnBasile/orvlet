// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// GGUF quantization with the llama.cpp the engine links (specs/train-and-export.md, "Export").

#pragma once
#include <stddef.h>
#include <stdint.h>
#ifdef __cplusplus
extern "C" {
#endif
// Quantization types Orvlet offers.
#define LAB_GGUF_QUANTIZE_Q8_0 1
#define LAB_GGUF_QUANTIZE_Q4_K_M 2
#define LAB_GGUF_QUANTIZE_Q2_K 3
#define LAB_GGUF_QUANTIZE_Q3_K_M 4
#define LAB_GGUF_QUANTIZE_Q5_K_M 5
#define LAB_GGUF_QUANTIZE_Q6_K 6
// Reads a 16- or 32-bit GGUF at `input` and writes `output` at `type`. Returns 0 on success; on
// failure writes a message to `error`. Never overwrites `input`.
int32_t lab_gguf_quantize(const char *input, const char *output, int32_t type, int32_t threads,
  char *error, size_t error_size);
// Row 2805 (specs/orvlet-engine-gguf-imatrix-quantize-row-2805.md): the same with an importance matrix file (llama.cpp's legacy .dat or
// GGUF imatrix; NULL for none) and per-tensor type overrides. `pattern` is a regular expression matched against the tensor name and
// `type` a ggml type name such as q8_0 or q6_k. Returns 0 on success.
typedef struct {
  const char *pattern;
  const char *type;
} lab_gguf_tensor_override;
int32_t lab_gguf_quantize_ex(const char *input, const char *output, int32_t type, int32_t threads, const char *imatrix_path,
  const lab_gguf_tensor_override *overrides, size_t override_count, char *error, size_t error_size);
// Row 2803. The same as lab_gguf_quantize_ex, and `allow_requantize` lets a source that is already quantized (not F16/F32) be quantized again.
int32_t lab_gguf_quantize_requantize(const char *input, const char *output, int32_t type, int32_t threads, const char *imatrix_path,
  const lab_gguf_tensor_override *overrides, size_t override_count, int32_t allow_requantize, char *error, size_t error_size);
// Row 2805. Runs `text_path` through `model_path` in windows of `context` tokens (at most `max_chunks`, 0 = all) and
// writes the importance matrix of every block weight to `output_path` in llama.cpp's GGUF layout.
int32_t lab_gguf_imatrix(const char *model_path, const char *text_path, const char *output_path, int32_t context,
  int32_t max_chunks, int32_t threads, char *error, size_t error_size);
// Row 2805. Perplexity of `text_path` under `model_path` (second half of each window), the measure that compares quantizations.
int32_t lab_gguf_perplexity(const char *model_path, const char *text_path, int32_t context, int32_t max_chunks, int32_t threads,
  double *perplexity, int32_t *chunks_used, char *error, size_t error_size);
// Row 2803. The model's chat template text (vocabulary-only load) and one conversation rendered with it (see the .cpp).
int32_t lab_gguf_chat_template(const char *model_path, char *buffer, size_t buffer_size, char *error, size_t error_size);
int32_t lab_gguf_apply_template(const char *tmpl, const char *const *roles, const char *const *contents, int32_t count,
  char *out, int32_t capacity);
// Row 2803. Compares a candidate quantization with its reference on held-out text: mean KL(reference || candidate), the two
// mean negative log-likelihoods, the two next-token top-1 task scores, their agreement and the scored chunk count.
int32_t lab_gguf_compare(const char *reference_path, const char *candidate_path, const char *text_path, int32_t context,
  int32_t max_chunks, int32_t threads, double *kl, double *reference_nll, double *candidate_nll,
  double *reference_task_score, double *candidate_task_score, double *agreement, int32_t *chunks_used,
  char *error, size_t error_size);
// Row 2803. Ranks `blk.*.weight` matrices by the importance-weighted error an upgrade from `base_type` to `upgrade_type`
// would remove per extra byte, selects the top tensors that fit `budget_bytes` (0 = no extra bytes) and writes a JSON report
// with each tensor's errors, sizes, rank and chosen type to `output_path`. When `budget_bytes` is 0 and `budget_percent` is
// above 0, the budget is that percentage of the base quantization's bytes.
int32_t lab_gguf_tensor_rank(const char *model_path, const char *imatrix_path, const char *output_path, const char *base_type,
  const char *upgrade_type, int64_t budget_bytes, int32_t budget_percent, int32_t threads, char *error, size_t error_size);
#ifdef __cplusplus
}
#endif
