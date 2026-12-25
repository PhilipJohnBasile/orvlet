// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Importance-matrix collection and imatrix-guided GGUF quantization (specs/orvlet-engine-imatrix-quantization-row-2805.md).
// The collector follows the method of llama.cpp's tools/imatrix (MIT): the sum of squares of each weight matrix's input
// activations, per expert for mixture-of-experts matrices, written in llama.cpp's GGUF imatrix layout so the files are
// interchangeable. Nothing here sends data anywhere.

#include "lab_gguf_quantize.h"
#include "llama.h"
#include "gguf.h"
#include "imatrix-loader.h"
#include <algorithm>
#include <cctype>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <fstream>
#include <map>
#include <mutex>
#include <sstream>
#include <string>
#include <vector>

namespace {
std::once_flag backend_once;

struct Stats {
  std::vector<float> sums;      // sum of squared activations, ne0 values per matrix
  std::vector<int64_t> counts;  // rows seen, one per matrix (expert)
};

struct Collector {
  std::map<std::string, Stats> stats;
  std::vector<uint8_t> src1_data;
  std::vector<uint8_t> ids_data;
  std::mutex mutex;
  bool failed = false;
  std::string failure;

  static std::string weight_name(const char *name) {
    const char *p = std::strchr(name, '#');
    if (!p) return name;
    ++p;
    const char *q = std::strchr(p, '#');
    return q ? std::string(p, q - p) : std::string(p);
  }

  bool callback(struct ggml_tensor *t, bool ask) {
    const struct ggml_tensor *src0 = t->src[0];
    const struct ggml_tensor *src1 = t->src[1];
    if (!src0 || !src1) return false;
    const std::string wname = weight_name(src0->name);
    if (ask) {
      if (t->op == GGML_OP_MUL_MAT_ID) return true;
      if (t->op != GGML_OP_MUL_MAT) return false;
      if (src1->ne[1] < 16 || src1->type != GGML_TYPE_F32) return false;
      return wname.compare(0, 4, "blk.") == 0;
    }
    std::lock_guard<std::mutex> lock(mutex);
    const bool is_host = ggml_backend_buffer_is_host(src1->buffer);
    if (!is_host) {
      src1_data.resize(ggml_nbytes(src1));
      ggml_backend_tensor_get(src1, src1_data.data(), 0, ggml_nbytes(src1));
    }
    const char *data = is_host ? (const char *)src1->data : (const char *)src1_data.data();
    if (src1->nb[0] != ggml_element_size(src1) || src1->type != GGML_TYPE_F32) return true;
    auto &e = stats[wname];
    const int64_t ne0 = src1->ne[0];
    if (t->op == GGML_OP_MUL_MAT_ID) {
      const struct ggml_tensor *ids = t->src[2];
      const int64_t n_as = src0->ne[2], n_ids = ids->ne[0], n_tokens = src1->ne[2];
      if (ids->ne[1] != src1->ne[2] || ggml_nrows(src1) != src1->ne[1] * src1->ne[2]) { fail("unexpected routed-matrix shape for " + wname); return true; }
      ids_data.resize(ggml_nbytes(ids));
      ggml_backend_tensor_get(ids, ids_data.data(), 0, ggml_nbytes(ids));
      if (e.sums.empty()) { e.sums.assign((size_t)(ne0 * n_as), 0.0f); e.counts.assign((size_t)n_as, 0); }
      else if (e.sums.size() != (size_t)(ne0 * n_as)) { fail("inconsistent size for " + wname); return true; }
      for (int64_t idx = 0; idx < n_ids; ++idx) {
        for (int64_t row = 0; row < n_tokens; ++row) {
          const int32_t ex = *(const int32_t *)(ids_data.data() + row * ids->nb[1] + idx * ids->nb[0]);
          if (ex < 0 || ex >= n_as) { fail("expert id out of range for " + wname); return true; }
          const float *x = (const float *)(data + (idx % src1->ne[1]) * src1->nb[1] + row * src1->nb[2]);
          float *acc = e.sums.data() + ex * ne0;
          e.counts[ex]++;
          for (int64_t j = 0; j < ne0; ++j) acc[j] += x[j] * x[j];
        }
      }
    } else {
      const int64_t n_mat = src0->ne[2] * src0->ne[3];
      if (e.sums.empty()) { e.sums.assign((size_t)(ne0 * n_mat), 0.0f); e.counts.assign(1, 0); }
      else if (e.sums.size() != (size_t)(ne0 * n_mat)) { fail("inconsistent size for " + wname); return true; }
      for (int64_t i3 = 0; i3 < src1->ne[3]; ++i3) {
        for (int64_t i2 = 0; i2 < src1->ne[2]; ++i2) {
          const int64_t mat = (i3 * src1->ne[2] + i2) % n_mat;
          float *acc = e.sums.data() + mat * ne0;
          for (int64_t row = 0; row < src1->ne[1]; ++row) {
            const float *x = (const float *)(data + row * src1->nb[1] + i2 * src1->nb[2] + i3 * src1->nb[3]);
            for (int64_t j = 0; j < ne0; ++j) acc[j] += x[j] * x[j];
          }
        }
      }
      e.counts[0] += ggml_nrows(src1) / n_mat;
    }
    return true;
  }

  void fail(const std::string &message) { if (!failed) { failed = true; failure = message; } }
};

bool eval_callback(struct ggml_tensor *t, bool ask, void *user) { return static_cast<Collector *>(user)->callback(t, ask); }

int32_t set_error(char *error, size_t size, const std::string &message) {
  if (error && size) std::snprintf(error, size, "%s", message.c_str());
  return -1;
}

}  // namespace

int32_t lab_gguf_imatrix(const char *model_path, const char *text_path, const char *output_path, int32_t context,
  int32_t max_chunks, int32_t threads, char *error, size_t error_size) {
  if (!model_path || !text_path || !output_path || !*model_path || !*text_path || !*output_path)
    return set_error(error, error_size, "A model, a calibration text and an output file are required.");
  if (std::strcmp(model_path, output_path) == 0 || std::strcmp(text_path, output_path) == 0)
    return set_error(error, error_size, "The output must be another file than the model and the text.");
  if (context < 32 || context > 32768) return set_error(error, error_size, "The context must be from 32 to 32768 tokens.");
  std::string text;
  {
    std::ifstream in(text_path, std::ios::binary);
    if (!in) return set_error(error, error_size, "The calibration text could not be read.");
    std::ostringstream buffer;
    buffer << in.rdbuf();
    text = buffer.str();
  }
  if (text.empty()) return set_error(error, error_size, "The calibration text is empty.");
  std::call_once(backend_once, [] { llama_backend_init(); });
  llama_model_params mparams = llama_model_default_params();
  llama_model *model = llama_model_load_from_file(model_path, mparams);
  if (!model) return set_error(error, error_size, "llama.cpp could not load this model.");
  Collector collector;
  llama_context_params cparams = llama_context_default_params();
  cparams.n_ctx = (uint32_t)context;
  cparams.n_batch = (uint32_t)context;
  cparams.n_ubatch = (uint32_t)context;
  cparams.n_threads = threads > 0 ? threads : cparams.n_threads;
  cparams.n_threads_batch = cparams.n_threads;
  cparams.cb_eval = eval_callback;
  cparams.cb_eval_user_data = &collector;
  llama_context *ctx = llama_init_from_model(model, cparams);
  if (!ctx) { llama_model_free(model); return set_error(error, error_size, "llama.cpp could not create a context for this model."); }
  const llama_vocab *vocab = llama_model_get_vocab(model);
  const bool add_bos = llama_vocab_get_add_bos(vocab);
  std::vector<llama_token> tokens((size_t)text.size() + 8);
  int32_t count = llama_tokenize(vocab, text.c_str(), (int32_t)text.size(), tokens.data(), (int32_t)tokens.size(), add_bos, false);
  if (count < 0) { tokens.resize((size_t)-count); count = llama_tokenize(vocab, text.c_str(), (int32_t)text.size(), tokens.data(), (int32_t)tokens.size(), add_bos, false); }
  if (count < context * 2) {
    llama_free(ctx); llama_model_free(model);
    return set_error(error, error_size, "The calibration text is too short: it needs at least two full context windows of tokens.");
  }
  tokens.resize((size_t)count);
  const int32_t chunks_available = count / context;
  const int32_t chunks = max_chunks > 0 ? std::min(max_chunks, chunks_available) : chunks_available;
  const llama_token bos = llama_vocab_bos(vocab);
  int32_t done = 0;
  for (int32_t chunk = 0; chunk < chunks; ++chunk) {
    llama_memory_clear(llama_get_memory(ctx), true);
    std::vector<llama_token> window(tokens.begin() + (size_t)chunk * context, tokens.begin() + (size_t)(chunk + 1) * context);
    if (add_bos && bos != LLAMA_TOKEN_NULL) window[0] = bos;
    llama_batch batch = llama_batch_get_one(window.data(), (int32_t)window.size());
    if (llama_decode(ctx, batch) != 0) { llama_free(ctx); llama_model_free(model); return set_error(error, error_size, "llama.cpp failed while evaluating the calibration text."); }
    if (collector.failed) { llama_free(ctx); llama_model_free(model); return set_error(error, error_size, collector.failure); }
    ++done;
  }
  llama_free(ctx);
  llama_model_free(model);
  if (collector.stats.empty()) return set_error(error, error_size, "No weight matrix was observed; nothing to write.");

  gguf_context *out = gguf_init_empty();
  ggml_init_params params = { /*.mem_size =*/ 16 * 1024 * 1024 + collector.stats.size() * 4096, /*.mem_buffer =*/ nullptr, /*.no_alloc =*/ false };
  size_t bytes = params.mem_size;
  for (const auto &kv : collector.stats) bytes += (kv.second.sums.size() + kv.second.counts.size()) * sizeof(float) + 1024;
  params.mem_size = bytes;
  ggml_context *tensors = ggml_init(params);
  if (!out || !tensors) { if (out) gguf_free(out); return set_error(error, error_size, "Memory for the importance matrix could not be reserved."); }
  gguf_set_val_str(out, "general.type", "imatrix");
  const char *dataset = text_path;
  gguf_set_arr_str(out, LLM_KV_IMATRIX_DATASETS, &dataset, 1);
  gguf_set_val_u32(out, LLM_KV_IMATRIX_CHUNK_COUNT, (uint32_t)done);
  gguf_set_val_u32(out, LLM_KV_IMATRIX_CHUNK_SIZE, (uint32_t)context);
  for (const auto &kv : collector.stats) {
    const auto &s = kv.second;
    const int64_t n_mat = (int64_t)s.counts.size();
    ggml_tensor *sum2 = ggml_new_tensor_2d(tensors, GGML_TYPE_F32, (int64_t)s.sums.size() / n_mat, n_mat);
    ggml_tensor *cnt = ggml_new_tensor_2d(tensors, GGML_TYPE_F32, 1, n_mat);
    ggml_format_name(sum2, "%s.in_sum2", kv.first.c_str());
    ggml_format_name(cnt, "%s.counts", kv.first.c_str());
    std::memcpy(sum2->data, s.sums.data(), s.sums.size() * sizeof(float));
    for (int64_t i = 0; i < n_mat; ++i) ((float *)cnt->data)[i] = (float)s.counts[(size_t)i];
    gguf_add_tensor(out, sum2);
    gguf_add_tensor(out, cnt);
  }
  const bool wrote = gguf_write_to_file(out, output_path, false);
  gguf_free(out);
  ggml_free(tensors);
  return wrote ? 0 : set_error(error, error_size, "The importance matrix could not be written.");
}

// Mean negative log-likelihood over the windows of `text_path`, scored on the second half of each window as llama.cpp's
// perplexity tool does; `*perplexity` is exp of it.
int32_t lab_gguf_perplexity(const char *model_path, const char *text_path, int32_t context, int32_t max_chunks, int32_t threads,
  double *perplexity, int32_t *chunks_used, char *error, size_t error_size) {
  if (!model_path || !text_path || !perplexity || !*model_path || !*text_path) return set_error(error, error_size, "A model and a text are required.");
  if (context < 32 || context > 32768) return set_error(error, error_size, "The context must be from 32 to 32768 tokens.");
  std::string text;
  {
    std::ifstream in(text_path, std::ios::binary);
    if (!in) return set_error(error, error_size, "The text could not be read.");
    std::ostringstream buffer;
    buffer << in.rdbuf();
    text = buffer.str();
  }
  std::call_once(backend_once, [] { llama_backend_init(); });
  llama_model *model = llama_model_load_from_file(model_path, llama_model_default_params());
  if (!model) return set_error(error, error_size, "llama.cpp could not load this model.");
  llama_context_params cparams = llama_context_default_params();
  cparams.n_ctx = (uint32_t)context;
  cparams.n_batch = (uint32_t)context;
  cparams.n_ubatch = (uint32_t)context;
  cparams.n_threads = threads > 0 ? threads : cparams.n_threads;
  cparams.n_threads_batch = cparams.n_threads;
  llama_context *ctx = llama_init_from_model(model, cparams);
  if (!ctx) { llama_model_free(model); return set_error(error, error_size, "llama.cpp could not create a context for this model."); }
  const llama_vocab *vocab = llama_model_get_vocab(model);
  const bool add_bos = llama_vocab_get_add_bos(vocab);
  std::vector<llama_token> tokens(text.size() + 8);
  int32_t count = llama_tokenize(vocab, text.c_str(), (int32_t)text.size(), tokens.data(), (int32_t)tokens.size(), add_bos, false);
  if (count < 0) { tokens.resize((size_t)-count); count = llama_tokenize(vocab, text.c_str(), (int32_t)text.size(), tokens.data(), (int32_t)tokens.size(), add_bos, false); }
  if (count < context * 2) { llama_free(ctx); llama_model_free(model); return set_error(error, error_size, "The text is too short: it needs at least two full context windows of tokens."); }
  tokens.resize((size_t)count);
  const int32_t available = count / context;
  const int32_t chunks = max_chunks > 0 ? std::min(max_chunks, available) : available;
  const int32_t n_vocab = llama_vocab_n_tokens(vocab);
  const llama_token bos = llama_vocab_bos(vocab);
  double nll = 0.0;
  int64_t scored = 0;
  for (int32_t chunk = 0; chunk < chunks; ++chunk) {
    llama_memory_clear(llama_get_memory(ctx), true);
    std::vector<llama_token> window(tokens.begin() + (size_t)chunk * context, tokens.begin() + (size_t)(chunk + 1) * context);
    if (add_bos && bos != LLAMA_TOKEN_NULL) window[0] = bos;
    llama_batch batch = llama_batch_init(context, 0, 1);
    batch.n_tokens = context;
    for (int32_t i = 0; i < context; ++i) {
      batch.token[i] = window[(size_t)i]; batch.pos[i] = i; batch.n_seq_id[i] = 1; batch.seq_id[i][0] = 0; batch.logits[i] = i >= context / 2 - 1 && i < context - 1;
    }
    const int rc = llama_decode(ctx, batch);
    llama_batch_free(batch);
    if (rc != 0) { llama_free(ctx); llama_model_free(model); return set_error(error, error_size, "llama.cpp failed while evaluating the text."); }
    for (int32_t i = context / 2 - 1; i < context - 1; ++i) {
      const float *logits = llama_get_logits_ith(ctx, i);
      if (!logits) { llama_free(ctx); llama_model_free(model); return set_error(error, error_size, "llama.cpp returned no logits."); }
      float maxv = logits[0];
      for (int32_t v = 1; v < n_vocab; ++v) maxv = std::max(maxv, logits[v]);
      double sum = 0.0;
      for (int32_t v = 0; v < n_vocab; ++v) sum += std::exp((double)logits[v] - (double)maxv);
      nll += -((double)logits[window[(size_t)i + 1]] - (double)maxv - std::log(sum));
      ++scored;
    }
  }
  llama_free(ctx);
  llama_model_free(model);
  *perplexity = std::exp(nll / (double)scored);
  if (chunks_used) *chunks_used = chunks;
  return 0;
}

// The model's default chat template text (vocabulary-only load: no weights are read). Returns 0 and writes it to `buffer`
// (empty when the model carries none), or -1 with a message.
int32_t lab_gguf_chat_template(const char *model_path, char *buffer, size_t buffer_size, char *error, size_t error_size) {
  if (!model_path || !*model_path || !buffer || buffer_size == 0) return set_error(error, error_size, "A model and a buffer are required.");
  std::call_once(backend_once, [] { llama_backend_init(); });
  llama_model_params params = llama_model_default_params();
  params.vocab_only = true;
  llama_model *model = llama_model_load_from_file(model_path, params);
  if (!model) return set_error(error, error_size, "llama.cpp could not read this model.");
  const char *tmpl = llama_model_chat_template(model, nullptr);
  std::snprintf(buffer, buffer_size, "%s", tmpl ? tmpl : "");
  const bool fits = !tmpl || std::strlen(tmpl) < buffer_size;
  llama_model_free(model);
  return fits ? 0 : set_error(error, error_size, "The chat template is larger than the buffer.");
}

// Renders one conversation with a template llama.cpp knows. Returns the byte count, 0 when the template is not one of
// llama.cpp's built-in formats or the chat is empty, or a negative number when `capacity` is too small (its magnitude is the size).
int32_t lab_gguf_apply_template(const char *tmpl, const char *const *roles, const char *const *contents, int32_t count,
  char *out, int32_t capacity) {
  if (!tmpl || !*tmpl || count < 1 || !out || capacity < 1) return 0;
  std::vector<llama_chat_message> chat((size_t)count);
  for (int32_t i = 0; i < count; ++i) chat[(size_t)i] = {roles[i], contents[i]};
  const int32_t written = llama_chat_apply_template(tmpl, chat.data(), chat.size(), false, out, capacity);
  if (written < 0) return 0;
  if (written > capacity) return -written;
  return written;
}
