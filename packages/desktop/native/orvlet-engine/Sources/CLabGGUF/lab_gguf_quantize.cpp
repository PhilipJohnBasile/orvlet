// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// GGUF quantization through llama.cpp's public `llama_model_quantize` (specs/train-and-export.md).

#include "lab_gguf_quantize.h"
#include "llama.h"
#include "ggml.h"
#include "gguf.h"
#include <cmath>
#include <cstdio>
#include <cstring>
#include <exception>
#include <fstream>
#include <map>
#include <mutex>
#include <string>
#include <strings.h>
#include <vector>

static std::once_flag quantize_initialization;

namespace {
using ImatrixMap = std::map<std::string, std::vector<float>>;

// llama.cpp's legacy imatrix.dat: entries of (name, ncall, values); the values are sums, divided by ncall.
bool load_legacy_imatrix(const char *path, ImatrixMap &out, std::string &why) {
  std::ifstream in(path, std::ios::binary);
  int32_t entries = 0;
  in.read(reinterpret_cast<char *>(&entries), sizeof(entries));
  if (in.fail() || entries < 1 || entries > 1000000) { why = "The importance matrix file has no entries."; return false; }
  for (int32_t i = 0; i < entries; ++i) {
    int32_t length = 0;
    in.read(reinterpret_cast<char *>(&length), sizeof(length));
    if (in.fail() || length < 1 || length > 4096) { why = "The importance matrix file is damaged."; return false; }
    std::string name(static_cast<size_t>(length), '\0');
    in.read(name.data(), length);
    int32_t ncall = 0, nval = 0;
    in.read(reinterpret_cast<char *>(&ncall), sizeof(ncall));
    in.read(reinterpret_cast<char *>(&nval), sizeof(nval));
    if (in.fail() || nval < 1 || nval > (1 << 28)) { why = "The importance matrix file is damaged."; return false; }
    std::vector<float> values(static_cast<size_t>(nval));
    in.read(reinterpret_cast<char *>(values.data()), static_cast<std::streamsize>(nval) * static_cast<std::streamsize>(sizeof(float)));
    if (in.fail()) { why = "The importance matrix file ends early."; return false; }
    if (ncall > 0) for (float &v : values) v /= static_cast<float>(ncall);
    out[name] = std::move(values);
  }
  return true;
}

// GGUF imatrix: per weight `<name>.in_sum2` and `<name>.counts`; each count normalizes its expert's slice (no count = weight 1).
bool load_gguf_imatrix(const char *path, ImatrixMap &out, std::string &why) {
  ggml_context *context = nullptr;
  gguf_init_params params = {false, &context};
  gguf_context *file = gguf_init_from_file(path, params);
  if (!file) return false;
  struct Pair { ggml_tensor *sums = nullptr; ggml_tensor *counts = nullptr; };
  std::map<std::string, Pair> pairs;
  const std::string sums_suffix = ".in_sum2", counts_suffix = ".counts";
  auto ends_with = [](const std::string &text, const std::string &suffix) {
    return text.size() > suffix.size() && text.compare(text.size() - suffix.size(), suffix.size(), suffix) == 0;
  };
  for (ggml_tensor *tensor = ggml_get_first_tensor(context); tensor; tensor = ggml_get_next_tensor(context, tensor)) {
    std::string name = tensor->name;
    if (ends_with(name, sums_suffix)) pairs[name.substr(0, name.size() - sums_suffix.size())].sums = tensor;
    else if (ends_with(name, counts_suffix)) pairs[name.substr(0, name.size() - counts_suffix.size())].counts = tensor;
  }
  bool ok = !pairs.empty();
  if (!ok) why = "The importance matrix file has no entries.";
  for (const auto &entry : pairs) {
    const Pair &pair = entry.second;
    if (!pair.sums || !pair.counts || pair.sums->type != GGML_TYPE_F32 || pair.counts->type != GGML_TYPE_F32) {
      why = "The importance matrix file is damaged."; ok = false; break;
    }
    const int64_t values = ggml_nelements(pair.sums), counts = ggml_nelements(pair.counts);
    if (counts < 1 || values % counts != 0) { why = "The importance matrix file is damaged."; ok = false; break; }
    const int64_t width = values / counts;
    std::vector<float> data(static_cast<size_t>(values));
    for (int64_t j = 0; j < counts; ++j) {
      const float count = static_cast<const float *>(pair.counts->data)[j];
      for (int64_t i = 0; i < width; ++i) {
        data[static_cast<size_t>(j * width + i)] = count > 0.0f ? static_cast<const float *>(pair.sums->data)[j * width + i] / count : 1.0f;
      }
    }
    out[entry.first] = std::move(data);
  }
  gguf_free(file);
  ggml_free(context);
  return ok;
}

bool parse_type(const char *name, ggml_type &out) {
  for (int i = 0; i < GGML_TYPE_COUNT; ++i) {
    const char *candidate = ggml_type_name(static_cast<ggml_type>(i));
    if (candidate && strcasecmp(candidate, name) == 0) { out = static_cast<ggml_type>(i); return true; }
  }
  return false;
}
}  // namespace

int32_t lab_gguf_quantize(const char *input, const char *output, int32_t type, int32_t threads,
  char *error, size_t error_size) {
  return lab_gguf_quantize_ex(input, output, type, threads, nullptr, nullptr, 0, error, error_size);
}

static int32_t quantize_impl(const char *input, const char *output, int32_t type, int32_t threads, const char *imatrix_path,
  const lab_gguf_tensor_override *overrides, size_t override_count, bool allow_requantize, char *error, size_t error_size) {
  auto fail = [&](const char *message) {
    if (error && error_size) std::snprintf(error, error_size, "%s", message);
    return -1;
  };
  if (!input || !output || !*input || !*output) return fail("An input and an output file are required.");
  if (std::strcmp(input, output) == 0) return fail("The output must be another file than the input.");
  llama_ftype ftype;
  switch (type) {
  case LAB_GGUF_QUANTIZE_Q8_0: ftype = LLAMA_FTYPE_MOSTLY_Q8_0; break;
  case LAB_GGUF_QUANTIZE_Q4_K_M: ftype = LLAMA_FTYPE_MOSTLY_Q4_K_M; break;
  case LAB_GGUF_QUANTIZE_Q2_K: ftype = LLAMA_FTYPE_MOSTLY_Q2_K; break;
  case LAB_GGUF_QUANTIZE_Q3_K_M: ftype = LLAMA_FTYPE_MOSTLY_Q3_K_M; break;
  case LAB_GGUF_QUANTIZE_Q5_K_M: ftype = LLAMA_FTYPE_MOSTLY_Q5_K_M; break;
  case LAB_GGUF_QUANTIZE_Q6_K: ftype = LLAMA_FTYPE_MOSTLY_Q6_K; break;
  default: return fail("Unsupported quantization type.");
  }
  std::call_once(quantize_initialization, [] { llama_backend_init(); });
  llama_model_quantize_params params = llama_model_quantize_default_params();
  params.nthread = threads > 0 ? threads : 0;
  params.ftype = ftype;
  params.allow_requantize = allow_requantize;
  ImatrixMap matrix;
  std::vector<llama_model_imatrix_data> imatrix_entries;
  std::vector<llama_model_tensor_override> tensor_overrides;
  if (imatrix_path && *imatrix_path) {
    std::string why;
    if (!load_gguf_imatrix(imatrix_path, matrix, why)) {
      matrix.clear();
      why.clear();
      if (!load_legacy_imatrix(imatrix_path, matrix, why)) return fail(why.empty() ? "The importance matrix file could not be read." : why.c_str());
    }
    for (const auto &entry : matrix) imatrix_entries.push_back({entry.first.c_str(), entry.second.data(), entry.second.size()});
    imatrix_entries.push_back({nullptr, nullptr, 0});
    params.imatrix = imatrix_entries.data();
  }
  if (overrides && override_count > 0) {
    for (size_t i = 0; i < override_count; ++i) {
      ggml_type parsed;
      if (!overrides[i].pattern || !*overrides[i].pattern || !overrides[i].type || !parse_type(overrides[i].type, parsed)) {
        return fail("A tensor type override needs a pattern and a known type name.");
      }
      tensor_overrides.push_back({overrides[i].pattern, parsed});
    }
    tensor_overrides.push_back({nullptr, GGML_TYPE_F32});
    params.tt_overrides = tensor_overrides.data();
  }
  try {
    if (llama_model_quantize(input, output, &params) != 0) return fail("llama.cpp could not quantize this GGUF file.");
  } catch (const std::exception &failure) {
    std::string message = std::string("llama.cpp could not quantize this GGUF file: ") + failure.what();
    return fail(message.c_str());
  } catch (...) {
    return fail("llama.cpp could not quantize this GGUF file.");
  }
  return 0;
}

int32_t lab_gguf_quantize_ex(const char *input, const char *output, int32_t type, int32_t threads, const char *imatrix_path,
  const lab_gguf_tensor_override *overrides, size_t override_count, char *error, size_t error_size) {
  return quantize_impl(input, output, type, threads, imatrix_path, overrides, override_count, false, error, error_size);
}

int32_t lab_gguf_quantize_requantize(const char *input, const char *output, int32_t type, int32_t threads, const char *imatrix_path,
  const lab_gguf_tensor_override *overrides, size_t override_count, int32_t allow_requantize, char *error, size_t error_size) {
  return quantize_impl(input, output, type, threads, imatrix_path, overrides, override_count, allow_requantize != 0, error, error_size);
}
