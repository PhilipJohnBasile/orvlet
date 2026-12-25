// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Read-only GGUF access for the GGUF-to-MLX converter (specs/vmlx-model-conversions.md).

#include "lab_gguf_convert.h"
#include "ggml.h"
#include "gguf.h"
#include "llama.h"
#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <fcntl.h>
#include <mutex>
#include <string>
#include <unistd.h>
#include <vector>

struct lab_gguf_reader {
  gguf_context *context = nullptr;
  ggml_context *meta = nullptr;  // tensor shapes and types, no data
  int descriptor = -1;
};

static int32_t fail(char *error, size_t size, const char *message) {
  if (error && size) std::snprintf(error, size, "%s", message);
  return -1;
}

lab_gguf_reader *lab_gguf_reader_open(const char *path, char *error, size_t error_size) {
  if (!path || !*path) { fail(error, error_size, "A GGUF path is required."); return nullptr; }
  ggml_context *meta = nullptr;
  gguf_init_params params = { /* no_alloc */ true, /* ctx */ &meta };
  gguf_context *context = gguf_init_from_file(path, params);
  if (!context || !meta) {
    if (context) gguf_free(context);
    if (meta) ggml_free(meta);
    fail(error, error_size, "The file is not a readable GGUF model.");
    return nullptr;
  }
  int descriptor = open(path, O_RDONLY);
  if (descriptor < 0) {
    gguf_free(context);
    ggml_free(meta);
    fail(error, error_size, "The GGUF file could not be opened for reading.");
    return nullptr;
  }
  auto *reader = new lab_gguf_reader;
  reader->context = context;
  reader->meta = meta;
  reader->descriptor = descriptor;
  return reader;
}

void lab_gguf_reader_close(lab_gguf_reader *reader) {
  if (!reader) return;
  if (reader->context) gguf_free(reader->context);
  if (reader->meta) ggml_free(reader->meta);
  if (reader->descriptor >= 0) close(reader->descriptor);
  delete reader;
}

static void append_json_string(std::string &out, const char *text) {
  out += '"';
  for (const unsigned char *c = reinterpret_cast<const unsigned char *>(text); *c; ++c) {
    switch (*c) {
    case '"': out += "\\\""; break;
    case '\\': out += "\\\\"; break;
    case '\n': out += "\\n"; break;
    case '\r': out += "\\r"; break;
    case '\t': out += "\\t"; break;
    default:
      if (*c < 0x20) { char buffer[8]; std::snprintf(buffer, sizeof buffer, "\\u%04x", *c); out += buffer; }
      else out += static_cast<char>(*c);
    }
  }
  out += '"';
}

static void append_number(std::string &out, double value) {
  if (!std::isfinite(value)) { out += "null"; return; }
  char buffer[64];
  std::snprintf(buffer, sizeof buffer, "%.17g", value);
  out += buffer;
}

static void append_scalar(std::string &out, gguf_type type, const void *data) {
  switch (type) {
  case GGUF_TYPE_UINT8: append_number(out, *static_cast<const uint8_t *>(data)); break;
  case GGUF_TYPE_INT8: append_number(out, *static_cast<const int8_t *>(data)); break;
  case GGUF_TYPE_UINT16: append_number(out, *static_cast<const uint16_t *>(data)); break;
  case GGUF_TYPE_INT16: append_number(out, *static_cast<const int16_t *>(data)); break;
  case GGUF_TYPE_UINT32: append_number(out, *static_cast<const uint32_t *>(data)); break;
  case GGUF_TYPE_INT32: append_number(out, *static_cast<const int32_t *>(data)); break;
  case GGUF_TYPE_FLOAT32: append_number(out, *static_cast<const float *>(data)); break;
  case GGUF_TYPE_UINT64: append_number(out, static_cast<double>(*static_cast<const uint64_t *>(data))); break;
  case GGUF_TYPE_INT64: append_number(out, static_cast<double>(*static_cast<const int64_t *>(data))); break;
  case GGUF_TYPE_FLOAT64: append_number(out, *static_cast<const double *>(data)); break;
  case GGUF_TYPE_BOOL: out += *static_cast<const int8_t *>(data) ? "true" : "false"; break;
  default: out += "null";
  }
}

static size_t scalar_size(gguf_type type) {
  switch (type) {
  case GGUF_TYPE_UINT8: case GGUF_TYPE_INT8: case GGUF_TYPE_BOOL: return 1;
  case GGUF_TYPE_UINT16: case GGUF_TYPE_INT16: return 2;
  case GGUF_TYPE_UINT32: case GGUF_TYPE_INT32: case GGUF_TYPE_FLOAT32: return 4;
  case GGUF_TYPE_UINT64: case GGUF_TYPE_INT64: case GGUF_TYPE_FLOAT64: return 8;
  default: return 0;
  }
}

static size_t finish(const std::string &json, char *out, size_t size) {
  if (out && json.size() < size) {
    std::memcpy(out, json.data(), json.size());
    out[json.size()] = 0;
  }
  return json.size();
}

size_t lab_gguf_reader_metadata_json(const lab_gguf_reader *reader, char *out, size_t size) {
  if (!reader) return 0;
  const gguf_context *context = reader->context;
  std::string json = "{";
  for (int64_t key = 0; key < gguf_get_n_kv(context); ++key) {
    if (key) json += ',';
    append_json_string(json, gguf_get_key(context, key));
    json += ':';
    gguf_type type = gguf_get_kv_type(context, key);
    if (type == GGUF_TYPE_STRING) {
      append_json_string(json, gguf_get_val_str(context, key));
    } else if (type == GGUF_TYPE_ARRAY) {
      gguf_type element = gguf_get_arr_type(context, key);
      size_t count = gguf_get_arr_n(context, key);
      json += '[';
      if (element == GGUF_TYPE_STRING) {
        for (size_t i = 0; i < count; ++i) {
          if (i) json += ',';
          append_json_string(json, gguf_get_arr_str(context, key, i));
        }
      } else if (size_t width = scalar_size(element)) {
        const auto *data = static_cast<const uint8_t *>(gguf_get_arr_data(context, key));
        for (size_t i = 0; i < count; ++i) {
          if (i) json += ',';
          append_scalar(json, element, data + i * width);
        }
      }
      json += ']';
    } else {
      append_scalar(json, type, gguf_get_val_data(context, key));
    }
  }
  json += '}';
  return finish(json, out, size);
}

size_t lab_gguf_reader_tensors_json(const lab_gguf_reader *reader, char *out, size_t size) {
  if (!reader) return 0;
  std::string json = "[";
  for (int64_t index = 0; index < gguf_get_n_tensors(reader->context); ++index) {
    const char *name = gguf_get_tensor_name(reader->context, index);
    const ggml_tensor *tensor = ggml_get_tensor(reader->meta, name);
    if (index) json += ',';
    json += "{\"name\":";
    append_json_string(json, name);
    json += ",\"type\":";
    append_number(json, static_cast<double>(gguf_get_tensor_type(reader->context, index)));
    json += ",\"typeName\":";
    append_json_string(json, ggml_type_name(gguf_get_tensor_type(reader->context, index)));
    json += ",\"dimensions\":[";
    int rank = tensor ? ggml_n_dims(tensor) : 0;
    for (int d = 0; d < rank; ++d) {
      if (d) json += ',';
      append_number(json, static_cast<double>(tensor->ne[d]));
    }
    json += "],\"elements\":";
    append_number(json, tensor ? static_cast<double>(ggml_nelements(tensor)) : 0);
    json += ",\"bytes\":";
    append_number(json, static_cast<double>(gguf_get_tensor_size(reader->context, index)));
    json += '}';
  }
  json += ']';
  return finish(json, out, size);
}

int32_t lab_gguf_reader_tensor_f32(lab_gguf_reader *reader, int64_t index, float *out, uint64_t count,
  char *error, size_t error_size) {
  if (!reader || !out || index < 0 || index >= gguf_get_n_tensors(reader->context)) {
    return fail(error, error_size, "Unknown GGUF tensor.");
  }
  const char *name = gguf_get_tensor_name(reader->context, index);
  const ggml_tensor *tensor = ggml_get_tensor(reader->meta, name);
  if (!tensor || static_cast<uint64_t>(ggml_nelements(tensor)) != count) {
    return fail(error, error_size, "The GGUF tensor element count differs from the request.");
  }
  ggml_type type = gguf_get_tensor_type(reader->context, index);
  const ggml_type_traits *traits = ggml_get_type_traits(type);
  size_t bytes = gguf_get_tensor_size(reader->context, index);
  if (type != GGML_TYPE_F32 && (!traits || !traits->to_float)) {
    return fail(error, error_size, "The GGUF tensor type has no float converter in the pinned ggml.");
  }
  if (traits && traits->blck_size > 0 && count % static_cast<uint64_t>(traits->blck_size) != 0) {
    return fail(error, error_size, "The GGUF tensor is not a whole number of quantization blocks.");
  }
  std::vector<uint8_t> data(bytes);
  off_t offset = static_cast<off_t>(gguf_get_data_offset(reader->context) + gguf_get_tensor_offset(reader->context, index));
  size_t read_total = 0;
  while (read_total < bytes) {
    ssize_t got = pread(reader->descriptor, data.data() + read_total, bytes - read_total, offset + static_cast<off_t>(read_total));
    if (got <= 0) return fail(error, error_size, "The GGUF tensor data could not be read.");
    read_total += static_cast<size_t>(got);
  }
  if (type == GGML_TYPE_F32) {
    if (bytes != count * sizeof(float)) return fail(error, error_size, "The GGUF float32 tensor has the wrong size.");
    std::memcpy(out, data.data(), bytes);
    return 0;
  }
  // Row converters take whole blocks; convert in bounded slices of the contiguous data.
  const int64_t block = traits->blck_size > 0 ? traits->blck_size : 1;
  const int64_t slice = block * 65536;
  const size_t slice_bytes = static_cast<size_t>(slice / block) * traits->type_size;
  uint64_t done = 0;
  size_t byte_offset = 0;
  while (done < count) {
    int64_t n = static_cast<int64_t>(std::min<uint64_t>(static_cast<uint64_t>(slice), count - done));
    traits->to_float(data.data() + byte_offset, out + done, n);
    done += static_cast<uint64_t>(n);
    byte_offset += slice_bytes;
  }
  return 0;
}

static std::once_flag vocabulary_backend;

int32_t lab_gguf_vocab_tokenize(const char *path, const char *text, bool parse_special, int32_t *tokens,
  int32_t capacity, char *error, size_t error_size) {
  if (!path || !text || !tokens || capacity <= 0) return fail(error, error_size, "Invalid tokenization request.");
  std::call_once(vocabulary_backend, [] { llama_backend_init(); });
  llama_model_params params = llama_model_default_params();
  params.vocab_only = true;
  llama_model *model = llama_model_load_from_file(path, params);
  if (!model) return fail(error, error_size, "llama.cpp could not load the GGUF vocabulary.");
  const llama_vocab *vocabulary = llama_model_get_vocab(model);
  int32_t count = llama_tokenize(vocabulary, text, static_cast<int32_t>(std::strlen(text)), tokens, capacity,
    /* add_special */ false, parse_special);
  llama_model_free(model);
  if (count < 0) return fail(error, error_size, "The text has more tokens than the buffer holds.");
  return count;
}
