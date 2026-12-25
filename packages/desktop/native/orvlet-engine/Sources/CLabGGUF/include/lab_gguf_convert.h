// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Read-only GGUF access for the offline GGUF-to-MLX converter (specs/vmlx-model-conversions.md,
// "GGUF to MLX conversion"): metadata, tensor descriptions, tensors dequantized to float32 with the
// pinned ggml's own row converters, and tokenization by the GGUF's own vocabulary.

#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#ifdef __cplusplus
extern "C" {
#endif
typedef struct lab_gguf_reader lab_gguf_reader;

// Opens `path` for reading (metadata only; tensor data is read on demand). NULL on failure.
lab_gguf_reader *lab_gguf_reader_open(const char *path, char *error, size_t error_size);
void lab_gguf_reader_close(lab_gguf_reader *);

// Every metadata key as one JSON object (strings, numbers, booleans and arrays of them). Returns
// the byte length of the JSON; when it is >= `size` the output was not written and the caller retries
// with a larger buffer.
size_t lab_gguf_reader_metadata_json(const lab_gguf_reader *, char *out, size_t size);

// Tensor descriptions as a JSON array of {"name", "type", "typeName", "dimensions" (ggml order,
// fastest first), "elements", "bytes"}. Same length convention as the metadata.
size_t lab_gguf_reader_tensors_json(const lab_gguf_reader *, char *out, size_t size);

// Reads tensor `index` and converts it to `count` float32 values (its element count). Returns 0 on
// success; -1 with a message for an unknown index, a wrong count, a type without a float converter
// or a short read.
int32_t lab_gguf_reader_tensor_f32(lab_gguf_reader *, int64_t index, float *out, uint64_t count,
  char *error, size_t error_size);

// Tokenizes `text` with the GGUF's own vocabulary (llama.cpp loads only the vocabulary). Writes up
// to `capacity` token ids and returns the count, or -1 on failure. `parse_special` parses control
// tokens written as text.
int32_t lab_gguf_vocab_tokenize(const char *path, const char *text, bool parse_special, int32_t *tokens,
  int32_t capacity, char *error, size_t error_size);
#ifdef __cplusplus
}
#endif
