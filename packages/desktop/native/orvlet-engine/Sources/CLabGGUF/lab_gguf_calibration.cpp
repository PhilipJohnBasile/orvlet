// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Calibration measurements for GGUF quantization (specs/orvlet-engine-imatrix-quantization-row-2805.md, rows 2803/2805):
// a two-model comparison (KL divergence and task score on held-out text) and a per-tensor bit ranking driven by an
// importance matrix. Nothing here reads or writes the network; both functions only touch the files they are given.

#include "lab_gguf_quantize.h"
#include "llama.h"
#include "ggml.h"
#include "gguf.h"
#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <fstream>
#include <map>
#include <mutex>
#include <sstream>
#include <string>
#include <strings.h>
#include <vector>

namespace {

std::once_flag calibration_once;

int32_t set_error(char *error, size_t size, const std::string &message) {
  if (error && size) std::snprintf(error, size, "%s", message.c_str());
  return -1;
}

std::string read_text(const char *path) {
  std::ifstream in(path, std::ios::binary);
  if (!in) return {};
  std::ostringstream buffer;
  buffer << in.rdbuf();
  return buffer.str();
}

struct LoadedModel {
  llama_model *model = nullptr;
  ~LoadedModel() { if (model) llama_model_free(model); }
};

struct LoadedContext {
  llama_context *context = nullptr;
  ~LoadedContext() { if (context) llama_free(context); }
};

// Softmax over `n` logits into `out` (probabilities, double accumulators).
void softmax(const float *logits, int32_t n, std::vector<double> &out) {
  double max = logits[0];
  for (int32_t i = 1; i < n; ++i) max = std::max(max, (double)logits[i]);
  out.resize((size_t)n);
  double sum = 0.0;
  for (int32_t i = 0; i < n; ++i) { out[(size_t)i] = std::exp((double)logits[i] - max); sum += out[(size_t)i]; }
  for (int32_t i = 0; i < n; ++i) out[(size_t)i] /= sum;
}

int32_t argmax(const float *logits, int32_t n) {
  int32_t best = 0;
  for (int32_t i = 1; i < n; ++i) if (logits[i] > logits[best]) best = i;
  return best;
}

/** Tokenizes `text` with `vocab`; returns false when the tokenizer cannot produce at least `minimum` tokens. */
bool tokenize(const llama_vocab *vocab, const std::string &text, int32_t minimum, std::vector<llama_token> &tokens) {
  const bool add_bos = llama_vocab_get_add_bos(vocab);
  tokens.resize(text.size() + 8);
  int32_t count = llama_tokenize(vocab, text.c_str(), (int32_t)text.size(), tokens.data(), (int32_t)tokens.size(), add_bos, false);
  if (count < 0) {
    tokens.resize((size_t)-count);
    count = llama_tokenize(vocab, text.c_str(), (int32_t)text.size(), tokens.data(), (int32_t)tokens.size(), add_bos, false);
  }
  if (count < minimum) return false;
  tokens.resize((size_t)count);
  return true;
}

// GGUF imatrix: `<name>.in_sum2` and `<name>.counts`; each count normalizes its expert slice. Values are returned
// normalized (mean squared activation per channel), which is what both the quantizer and the ranking use.
bool load_importance(const char *path, std::map<std::string, std::vector<float>> &out, std::string &why) {
  ggml_context *context = nullptr;
  gguf_init_params params = {false, &context};
  gguf_context *file = gguf_init_from_file(path, params);
  if (!file) { why = "The importance matrix could not be read."; return false; }
  struct Pair { ggml_tensor *sums = nullptr; ggml_tensor *counts = nullptr; };
  std::map<std::string, Pair> pairs;
  const std::string sums_suffix = ".in_sum2", counts_suffix = ".counts";
  auto ends_with = [](const std::string &text, const std::string &suffix) {
    return text.size() > suffix.size() && text.compare(text.size() - suffix.size(), suffix.size(), suffix) == 0;
  };
  for (ggml_tensor *tensor = ggml_get_first_tensor(context); tensor; tensor = ggml_get_next_tensor(context, tensor)) {
    const std::string name = tensor->name;
    if (ends_with(name, sums_suffix)) pairs[name.substr(0, name.size() - sums_suffix.size())].sums = tensor;
    else if (ends_with(name, counts_suffix)) pairs[name.substr(0, name.size() - counts_suffix.size())].counts = tensor;
  }
  bool ok = !pairs.empty();
  if (!ok) why = "The importance matrix file has no entries.";
  for (const auto &entry : pairs) {
    if (!ok) break;
    const Pair &pair = entry.second;
    if (!pair.sums || !pair.counts) continue;  // A matrix may omit a tensor; ranking then treats it as uniform.
    const int64_t values = ggml_nelements(pair.sums), counts = ggml_nelements(pair.counts);
    if (pair.sums->type != GGML_TYPE_F32 || pair.counts->type != GGML_TYPE_F32 || counts < 1 || values % counts != 0) {
      why = "The importance matrix file is damaged."; ok = false; break;
    }
    const int64_t width = values / counts;
    std::vector<float> data((size_t)values, 1.0f);
    for (int64_t j = 0; j < counts; ++j) {
      const float count = static_cast<const float *>(pair.counts->data)[j];
      for (int64_t i = 0; i < width; ++i) {
        const float sum = static_cast<const float *>(pair.sums->data)[j * width + i];
        data[(size_t)(j * width + i)] = count > 0.0f ? sum / count : 1.0f;
      }
    }
    out[entry.first] = std::move(data);
  }
  gguf_free(file);
  ggml_free(context);
  return ok;
}

bool parse_type(const char *name, ggml_type &type) {
  if (!name) return false;
  for (int i = 0; i < GGML_TYPE_COUNT; ++i) {
    const char *candidate = ggml_type_name(static_cast<ggml_type>(i));
    if (candidate && strcasecmp(candidate, name) == 0) { type = static_cast<ggml_type>(i); return true; }
  }
  return false;
}

/** Regular-expression escape: a tensor name as an exact pattern. */
std::string quote_pattern(const std::string &name) {
  std::string out;
  for (char c : name) {
    if (std::strchr(".^$|()[]{}*+?\\", c)) out.push_back('\\');
    out.push_back(c);
  }
  return out;
}

/** JSON string escape for values written into a report (a regex pattern's backslashes are not valid JSON escapes). */
std::string json_escape(const std::string &value) {
  std::string out;
  for (char c : value) {
    if (c == '\\' || c == '"') out.push_back('\\');
    out.push_back(c);
  }
  return out;
}

std::string number(double value) {
  char buffer[64];
  std::snprintf(buffer, sizeof(buffer), "%.10g", value);
  return buffer;
}

}  // namespace

// Row 2803: compare a candidate quantization with its reference model on held-out text. `kl` is the mean Kullback-Leibler
// divergence KL(reference || candidate) over scored positions; the task score is next-token top-1 accuracy, and
// `agreement` is how often the candidate's top-1 token equals the reference's.
int32_t lab_gguf_compare(const char *reference_path, const char *candidate_path, const char *text_path, int32_t context,
  int32_t max_chunks, int32_t threads, double *kl, double *reference_nll, double *candidate_nll,
  double *reference_task_score, double *candidate_task_score, double *agreement, int32_t *chunks_used,
  char *error, size_t error_size) {
  if (!reference_path || !candidate_path || !text_path || !*reference_path || !*candidate_path || !*text_path)
    return set_error(error, error_size, "A reference model, a candidate model and a held-out text are required.");
  if (std::strcmp(reference_path, candidate_path) == 0)
    return set_error(error, error_size, "The candidate must be another file than the reference.");
  if (context < 32 || context > 32768) return set_error(error, error_size, "The context must be from 32 to 32768 tokens.");
  const std::string text = read_text(text_path);
  if (text.empty()) return set_error(error, error_size, "The held-out text is empty or could not be read.");
  std::call_once(calibration_once, [] { llama_backend_init(); });

  LoadedModel reference, candidate;
  reference.model = llama_model_load_from_file(reference_path, llama_model_default_params());
  candidate.model = llama_model_load_from_file(candidate_path, llama_model_default_params());
  if (!reference.model) return set_error(error, error_size, "llama.cpp could not load the reference model.");
  if (!candidate.model) return set_error(error, error_size, "llama.cpp could not load the candidate model.");
  const llama_vocab *reference_vocab = llama_model_get_vocab(reference.model);
  const llama_vocab *candidate_vocab = llama_model_get_vocab(candidate.model);
  const int32_t n_vocab = llama_vocab_n_tokens(reference_vocab);
  if (llama_vocab_n_tokens(candidate_vocab) != n_vocab)
    return set_error(error, error_size, "The two files do not share a vocabulary; their divergences are not comparable.");

  std::vector<llama_token> reference_tokens, candidate_tokens;
  if (!tokenize(reference_vocab, text, context * 2, reference_tokens) || !tokenize(candidate_vocab, text, context * 2, candidate_tokens))
    return set_error(error, error_size, "The held-out text is too short: it needs at least two full context windows of tokens.");
  if (reference_tokens.size() != candidate_tokens.size() || !std::equal(reference_tokens.begin(), reference_tokens.end(), candidate_tokens.begin()))
    return set_error(error, error_size, "The two files do not share a tokenizer; their divergences are not comparable.");

  llama_context_params cparams = llama_context_default_params();
  cparams.n_ctx = (uint32_t)context;
  cparams.n_batch = (uint32_t)context;
  cparams.n_ubatch = (uint32_t)context;
  cparams.n_threads = threads > 0 ? threads : cparams.n_threads;
  cparams.n_threads_batch = cparams.n_threads;
  LoadedContext reference_context, candidate_context;
  reference_context.context = llama_init_from_model(reference.model, cparams);
  candidate_context.context = llama_init_from_model(candidate.model, cparams);
  if (!reference_context.context || !candidate_context.context)
    return set_error(error, error_size, "llama.cpp could not create a context for a model.");

  const int32_t available = (int32_t)reference_tokens.size() / context;
  const int32_t chunks = max_chunks > 0 ? std::min(max_chunks, available) : available;
  const llama_token bos = llama_vocab_bos(reference_vocab);
  const bool add_bos = llama_vocab_get_add_bos(reference_vocab);
  double divergence = 0.0, source_nll = 0.0, candidate_nll_total = 0.0;
  int64_t source_hits = 0, candidate_hits = 0, agreements = 0, scored = 0;
  std::vector<double> source_probabilities, candidate_probabilities;
  std::vector<float> source_logits;  // scored positions of one window, row-major
  std::vector<std::vector<float>> candidate_logits;

  for (int32_t chunk = 0; chunk < chunks; ++chunk) {
    std::vector<llama_token> window(reference_tokens.begin() + (size_t)chunk * context, reference_tokens.begin() + (size_t)(chunk + 1) * context);
    if (add_bos && bos != LLAMA_TOKEN_NULL) window[0] = bos;
    auto decode = [&](llama_context *ctx, std::vector<std::vector<float>> *store, std::vector<float> *flat) {
      llama_memory_clear(llama_get_memory(ctx), true);
      llama_batch batch = llama_batch_init(context, 0, 1);
      batch.n_tokens = context;
      for (int32_t i = 0; i < context; ++i) {
        batch.token[i] = window[(size_t)i];
        batch.pos[i] = i;
        batch.n_seq_id[i] = 1;
        batch.seq_id[i][0] = 0;
        batch.logits[i] = i >= context / 2 - 1 && i < context - 1;
      }
      const int rc = llama_decode(ctx, batch);
      llama_batch_free(batch);
      if (rc != 0) return false;
      if (store) {
        store->resize((size_t)(context - 1 - (context / 2 - 1)));
        for (int32_t i = context / 2 - 1; i < context - 1; ++i) {
          const float *logits = llama_get_logits_ith(ctx, i);
          if (!logits) return false;
          (*store)[(size_t)(i - (context / 2 - 1))].assign(logits, logits + n_vocab);
        }
      } else if (flat) {
        flat->resize((size_t)(context - 1 - (context / 2 - 1)) * (size_t)n_vocab);
        for (int32_t i = context / 2 - 1; i < context - 1; ++i) {
          const float *logits = llama_get_logits_ith(ctx, i);
          if (!logits) return false;
          std::memcpy(flat->data() + (size_t)(i - (context / 2 - 1)) * (size_t)n_vocab, logits, (size_t)n_vocab * sizeof(float));
        }
      }
      return true;
    };
    if (!decode(reference_context.context, nullptr, &source_logits))
      return set_error(error, error_size, "llama.cpp failed while evaluating the reference model.");
    if (!decode(candidate_context.context, &candidate_logits, nullptr))
      return set_error(error, error_size, "llama.cpp failed while evaluating the candidate model.");
    const size_t rows = candidate_logits.size();
    for (size_t row = 0; row < rows; ++row) {
      const float *source_row = source_logits.data() + row * (size_t)n_vocab;
      const float *candidate_row = candidate_logits[row].data();
      const int32_t next = window[(size_t)(context / 2 - 1) + row + 1];
      softmax(source_row, n_vocab, source_probabilities);
      softmax(candidate_row, n_vocab, candidate_probabilities);
      for (int32_t v = 0; v < n_vocab; ++v) {
        const double p = source_probabilities[(size_t)v];
        if (p <= 0.0) continue;
        const double q = candidate_probabilities[(size_t)v];
        divergence += p * (std::log(p) - std::log(std::max(q, 1e-30)));
      }
      source_nll += -std::log(std::max(source_probabilities[(size_t)next], 1e-30));
      candidate_nll_total += -std::log(std::max(candidate_probabilities[(size_t)next], 1e-30));
      const int32_t source_best = argmax(source_row, n_vocab), candidate_best = argmax(candidate_row, n_vocab);
      if (source_best == next) ++source_hits;
      if (candidate_best == next) ++candidate_hits;
      if (source_best == candidate_best) ++agreements;
      ++scored;
    }
  }
  if (scored == 0) return set_error(error, error_size, "No token was scored.");
  if (kl) *kl = divergence / (double)scored;
  if (reference_nll) *reference_nll = source_nll / (double)scored;
  if (candidate_nll) *candidate_nll = candidate_nll_total / (double)scored;
  if (reference_task_score) *reference_task_score = (double)source_hits / (double)scored;
  if (candidate_task_score) *candidate_task_score = (double)candidate_hits / (double)scored;
  if (agreement) *agreement = (double)agreements / (double)scored;
  if (chunks_used) *chunks_used = chunks;
  return 0;
}

// Row 2803: rank the block weight matrices by how much an upgrade from `base_type` to `upgrade_type` would reduce their
// importance-weighted quantization error per extra byte, then pick the top tensors that fit `budget_bytes`. Writes a JSON
// report to `output_path` (tensor names, both errors, both sizes and the chosen type) and leaves the model untouched.
int32_t lab_gguf_tensor_rank(const char *model_path, const char *imatrix_path, const char *output_path, const char *base_type,
  const char *upgrade_type, int64_t budget_bytes, int32_t budget_percent, int32_t threads, char *error, size_t error_size) {
  (void)threads;
  if (!model_path || !imatrix_path || !output_path || !*model_path || !*imatrix_path || !*output_path)
    return set_error(error, error_size, "A model, an importance matrix and an output file are required.");
  ggml_type base = GGML_TYPE_Q4_K, upgrade = GGML_TYPE_Q6_K;
  if (!parse_type(base_type, base)) return set_error(error, error_size, "The base type is not a ggml type.");
  if (!parse_type(upgrade_type, upgrade)) return set_error(error, error_size, "The upgrade type is not a ggml type.");
  if (base == upgrade) return set_error(error, error_size, "The base and upgrade types must differ.");
  if (!ggml_get_type_traits(base) || !ggml_get_type_traits(base)->to_float || !ggml_get_type_traits(upgrade) || !ggml_get_type_traits(upgrade)->to_float)
    return set_error(error, error_size, "A chosen type cannot be dequantized for the error measurement.");
  std::map<std::string, std::vector<float>> importance;
  std::string why;
  if (!load_importance(imatrix_path, importance, why)) return set_error(error, error_size, why);

  ggml_context *context = nullptr;
  gguf_init_params params = {false, &context};
  gguf_context *file = gguf_init_from_file(model_path, params);
  if (!file) return set_error(error, error_size, "The model could not be read as a GGUF file.");

  struct Entry {
    std::string name;
    int64_t baseBytes = 0, upgradeBytes = 0;
    double errorBase = 0.0, errorUpgrade = 0.0;
    double importance = 1.0;
    double gainPerByte = 0.0;
    bool selected = false;
  };
  std::vector<Entry> entries;
  int64_t sourceBytes = 0, baseBytes = 0;
  std::string failure;
  for (int64_t id = 0; id < gguf_get_n_tensors(file) && failure.empty(); ++id) {
    const std::string name = gguf_get_tensor_name(file, id);
    if (name.compare(0, 4, "blk.") != 0) continue;
    if (name.size() < 7 || name.compare(name.size() - 7, 7, ".weight") != 0) continue;  // norms have no matrix input channels
    const int64_t *ne = gguf_get_tensor_ne(file, id);
    if (ne[2] != 1 || ne[3] != 1) continue;  // routed-expert stacks are ranked by the collector, not here
    const ggml_tensor *tensor = ggml_get_tensor(context, name.c_str());
    if (!tensor || ggml_n_dims(tensor) != 2) continue;  // 1-D `.weight` tensors are norms (incl. QK norms), not matrices
    const int64_t channels = ne[0], rows = ne[1];
    if (channels < 2 || rows < 1) continue;
    if (channels % ggml_blck_size(base) != 0 || channels % ggml_blck_size(upgrade) != 0) { failure = "A tensor width does not fit the chosen types."; break; }
    const ggml_type source_type = gguf_get_tensor_type(file, id);
    const ggml_type_traits *source_traits = ggml_get_type_traits(source_type);
    if (!source_traits || !source_traits->to_float) { failure = "A tensor's type cannot be dequantized for the ranking."; break; }
    const size_t offset = gguf_get_data_offset(file) + gguf_get_tensor_offset(file, id);
    std::FILE *handle = std::fopen(model_path, "rb");
    if (!handle) { failure = "The model could not be reopened for reading."; break; }
    std::fseek(handle, (long)offset, SEEK_SET);
    std::vector<uint8_t> raw(gguf_get_tensor_size(file, id));
    const size_t read = std::fread(raw.data(), 1, raw.size(), handle);
    std::fclose(handle);
    if (read != raw.size()) { failure = "A tensor could not be read from the model."; break; }
    std::vector<float> weights((size_t)(channels * rows));
    source_traits->to_float(raw.data(), weights.data(), channels * rows);
    sourceBytes += (int64_t)raw.size();

    std::vector<float> channelImportance((size_t)channels, 1.0f);
    const auto found = importance.find(name);
    if (found != importance.end() && (int64_t)found->second.size() == channels) channelImportance = found->second;
    double weightSum = 0.0;
    for (int64_t c = 0; c < channels; ++c) weightSum += channelImportance[(size_t)c];
    if (weightSum <= 0.0) { for (int64_t c = 0; c < channels; ++c) channelImportance[(size_t)c] = 1.0f; weightSum = (double)channels; }

    auto errorAt = [&](ggml_type type, int64_t *bytes) {
      const size_t rowSize = ggml_row_size(type, channels);
      std::vector<uint8_t> quantized(rowSize * (size_t)rows);
      ggml_quantize_chunk(type, weights.data(), quantized.data(), 0, rows, channels, channelImportance.data());
      std::vector<float> dequantized((size_t)(channels * rows), 0.0f);
      ggml_get_type_traits(type)->to_float(quantized.data(), dequantized.data(), channels * rows);
      double weighted = 0.0;
      for (int64_t r = 0; r < rows; ++r) {
        for (int64_t c = 0; c < channels; ++c) {
          const double delta = (double)weights[(size_t)(r * channels + c)] - (double)dequantized[(size_t)(r * channels + c)];
          weighted += (double)channelImportance[(size_t)c] * delta * delta;
        }
      }
      if (bytes) *bytes = (int64_t)rowSize * rows;
      return weighted / weightSum;
    };
    Entry entry;
    entry.name = name;
    entry.importance = weightSum / (double)channels;
    entry.errorBase = errorAt(base, &entry.baseBytes);
    entry.errorUpgrade = errorAt(upgrade, &entry.upgradeBytes);
    const int64_t extra = entry.upgradeBytes - entry.baseBytes;
    entry.gainPerByte = extra > 0 ? (entry.errorBase - entry.errorUpgrade) / (double)extra : 0.0;
    baseBytes += entry.baseBytes;
    entries.push_back(std::move(entry));
  }
  gguf_free(file);
  ggml_free(context);
  if (!failure.empty()) return set_error(error, error_size, failure);
  if (entries.empty()) return set_error(error, error_size, "No block weight matrix was found in the model.");

  std::sort(entries.begin(), entries.end(), [](const Entry &a, const Entry &b) {
    if (a.gainPerByte != b.gainPerByte) return a.gainPerByte > b.gainPerByte;
    return a.name < b.name;
  });
  int64_t limit = budget_bytes > 0 ? budget_bytes : baseBytes;
  if (budget_bytes <= 0 && budget_percent > 0) limit = baseBytes + baseBytes * (int64_t)budget_percent / 100;
  int64_t selectedBytes = baseBytes;
  int64_t selectedCount = 0;
  for (Entry &entry : entries) {
    const int64_t extra = entry.upgradeBytes - entry.baseBytes;
    if (extra <= 0) continue;
    if (selectedBytes + extra > limit) continue;
    entry.selected = true;
    selectedBytes += extra;
    ++selectedCount;
  }

  std::ostringstream out;
  out << "{\"object\":\"orvlet.tensor-ranks\",\"model\":\"" << model_path << "\",\"imatrix\":\"" << imatrix_path << "\",\"baseType\":\""
      << (base_type ? base_type : "q4_k") << "\",\"upgradeType\":\"" << (upgrade_type ? upgrade_type : "q6_k")
      << "\",\"sourceBytes\":" << sourceBytes << ",\"baseBytes\":" << baseBytes << ",\"budgetBytes\":" << limit
      << ",\"budgetPercent\":" << (budget_percent > 0 ? budget_percent : 0) << ",\"selectedBytes\":" << selectedBytes << ",\"selectedCount\":" << selectedCount << ",\"tensors\":[";
  for (size_t i = 0; i < entries.size(); ++i) {
    const Entry &entry = entries[i];
    if (i) out << ",";
    out << "{\"name\":\"" << entry.name << "\",\"rank\":" << (i + 1) << ",\"selected\":" << (entry.selected ? "true" : "false") << ",\"bytesBase\":" << entry.baseBytes << ",\"bytesUpgrade\":" << entry.upgradeBytes
        << ",\"errorBase\":" << number(entry.errorBase) << ",\"errorUpgrade\":" << number(entry.errorUpgrade)
        << ",\"gainPerByte\":" << number(entry.gainPerByte) << ",\"importance\":" << number(entry.importance)
        << ",\"pattern\":\"" << json_escape(quote_pattern(entry.name)) << "\",\"type\":\"" << (entry.selected ? (upgrade_type ? upgrade_type : "q6_k") : (base_type ? base_type : "q4_k"))
        << "\"}";
  }
  out << "]}";
  std::ofstream fileOut(output_path, std::ios::binary);
  if (!fileOut) return set_error(error, error_size, "The ranking report could not be written.");
  fileOut << out.str();
  if (!fileOut) return set_error(error, error_size, "The ranking report could not be written.");
  return 0;
}
