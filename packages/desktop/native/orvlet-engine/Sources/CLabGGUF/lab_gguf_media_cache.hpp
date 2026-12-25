// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Multimodal (`mtmd`) KV prefix cache metadata, SHA-256 RGB24 content digests, context dimension
// compatibility, and strictly atomic media-chunk prefix matching for rolling GGUF vision turns
// (specs/orvlet-engine-context-shift.md).
#pragma once

#include "llama.h"
#include <algorithm>
#include <cstdint>
#include <cstdio>
#include <string>
#include <vector>

#ifdef __APPLE__
#include <CommonCrypto/CommonDigest.h>
#endif

struct lab_media_span {
  size_t token_offset = 0;   // start index in the flattened token timeline
  size_t token_count = 0;    // mtmd_input_chunk_get_n_tokens(chunk), must be > 0
  llama_pos pos_start = 0;   // exact decoder n_past where this chunk starts
  llama_pos pos_count = 0;   // mtmd_input_chunk_get_n_pos(chunk), must be > 0 (may differ from token_count under M-RoPE)
  int32_t chunk_type = 0;    // MTMD_INPUT_CHUNK_TYPE_IMAGE (1) or MTMD_INPUT_CHUNK_TYPE_AUDIO (2)
  bool non_causal = false;   // mtmd_decode_use_non_causal(ctx, chunk)
  bool mrope = false;        // mtmd_decode_use_mrope(ctx)
  std::string digest;        // non-empty SHA-256 content digest (plus tile ordinal when tiled)
};

struct lab_kept_sequence {
  // Flattened timeline: ordinary text tokens (>= 0) and LLAMA_TOKEN_NULL placeholders for media spans.
  std::vector<llama_token> tokens;
  // Sorted, non-overlapping media spans covering every LLAMA_TOKEN_NULL run in `tokens`.
  std::vector<lab_media_span> media_spans;
  // Total decoder positions occupied by `tokens` (text tokens contribute 1; media spans contribute pos_count).
  llama_pos total_pos = 0;

  void clear() {
    tokens.clear();
    media_spans.clear();
    total_pos = 0;
  }

  // Validates internal consistency between `tokens`, `media_spans`, and `total_pos`.
  // Any corruption, overlapping span, missing digest, or position mismatch fails closed.
  bool validate() const {
    if (total_pos < 0) return false;
    size_t cursor = 0;
    llama_pos pos = 0;
    for (const auto &span : media_spans) {
      if (span.token_count == 0 || span.pos_count <= 0) return false;
      if (span.digest.empty()) return false;
      if (span.token_offset < cursor) return false;
      if (span.token_offset > tokens.size() || span.token_count > tokens.size() - span.token_offset) return false;
      for (size_t i = cursor; i < span.token_offset; ++i) {
        if (tokens[i] == LLAMA_TOKEN_NULL) return false;
      }
      pos += static_cast<llama_pos>(span.token_offset - cursor);
      if (span.pos_start != pos) return false;
      for (size_t i = span.token_offset; i < span.token_offset + span.token_count; ++i) {
        if (tokens[i] != LLAMA_TOKEN_NULL) return false;
      }
      cursor = span.token_offset + span.token_count;
      pos += span.pos_count;
    }
    for (size_t i = cursor; i < tokens.size(); ++i) {
      if (tokens[i] == LLAMA_TOKEN_NULL) return false;
    }
    pos += static_cast<llama_pos>(tokens.size() - cursor);
    return pos == total_pos;
  }
};

struct lab_media_prefix_result {
  size_t reused_tokens = 0;
  llama_pos reused_pos = 0;
  bool valid = true;
};

// Returns whether a kept llama_context with dimensions `(kept_*)` can be safely reused by a turn
// requiring `(req_*)`. Non-causal vision chunks may require a larger `n_ubatch`; a kept context
// whose `n_ubatch >= req_n_ubatch` can serve smaller-ubatch turns without recreation, whereas a
// larger required `n_ubatch` forces a fresh context allocation.
inline bool lab_context_dims_compatible(
  uint32_t kept_n_ctx, int32_t kept_n_batch, uint32_t kept_n_ubatch, uint32_t kept_n_rs_seq,
  uint32_t req_n_ctx, int32_t req_n_batch, uint32_t req_n_ubatch, uint32_t req_n_rs_seq
) {
  return kept_n_ctx == req_n_ctx
    && kept_n_batch == req_n_batch
    && kept_n_ubatch >= req_n_ubatch
    && kept_n_rs_seq == req_n_rs_seq;
}

// Computes the longest safe reusable prefix between `cached` and `incoming`.
// Invariants:
// - Both sequences must pass `validate()`; otherwise returns 0 (fail-closed fresh prefill).
// - Strictly fewer than `incoming.tokens.size()` tokens are reused so at least one trailing
//   token/chunk is evaluated to produce logits for sampling.
// - Media chunks are strictly atomic: a media span is reused only when token_offset, token_count,
//   pos_start, pos_count, chunk_type, non_causal, mrope, and non-empty digest all match identically
//   AND at least one token follows the span in `incoming` (a trailing media chunk is never split).
inline lab_media_prefix_result lab_media_prefix_match(
  const lab_kept_sequence &cached,
  const lab_kept_sequence &incoming
) {
  lab_media_prefix_result result;
  if (cached.tokens.empty() || incoming.tokens.size() < 2) return result;
  if (!cached.validate() || !incoming.validate()) {
    result.valid = false;
    return result;
  }

  const size_t limit = std::min(cached.tokens.size(), incoming.tokens.size() - 1);
  size_t i = 0;
  llama_pos pos = 0;
  size_t ci = 0;
  size_t ii = 0;

  while (i < limit) {
    const llama_token ct = cached.tokens[i];
    const llama_token it = incoming.tokens[i];
    if (ct == LLAMA_TOKEN_NULL || it == LLAMA_TOKEN_NULL) {
      if (ct != LLAMA_TOKEN_NULL || it != LLAMA_TOKEN_NULL) break;
      while (ci < cached.media_spans.size() && cached.media_spans[ci].token_offset < i) ++ci;
      while (ii < incoming.media_spans.size() && incoming.media_spans[ii].token_offset < i) ++ii;
      if (ci >= cached.media_spans.size() || ii >= incoming.media_spans.size()) break;
      const auto &cs = cached.media_spans[ci];
      const auto &is = incoming.media_spans[ii];
      if (cs.token_offset != i || is.token_offset != i) break;
      if (cs.token_count != is.token_count
          || cs.pos_start != pos || is.pos_start != pos
          || cs.pos_count != is.pos_count
          || cs.chunk_type != is.chunk_type
          || cs.non_causal != is.non_causal
          || cs.mrope != is.mrope
          || cs.digest.empty() || cs.digest != is.digest) {
        break;
      }
      // Keep media chunks atomic and leave at least one trailing token to decode for logits.
      if (i + is.token_count >= incoming.tokens.size()) break;
      if (i + cs.token_count > cached.tokens.size()) break;
      i += is.token_count;
      pos += is.pos_count;
      ++ci;
      ++ii;
      continue;
    }
    if (ct != it) break;
    ++i;
    ++pos;
  }

  result.reused_tokens = i;
  result.reused_pos = pos;
  return result;
}

// Lowercase hex SHA-256 content digest over `"rgb24|<width>x<height>|"` + raw RGB24 bytes.
// Binding dimensions into the hash prevents aliasing buffers with identical bytes but different shapes.
inline std::string lab_sha256_rgb24_hex(uint32_t width, uint32_t height, const uint8_t *rgb) {
  if (!rgb || width == 0 || height == 0) return {};
  const uint64_t pixels = static_cast<uint64_t>(width) * static_cast<uint64_t>(height);
  if (pixels > UINT64_MAX / 3ULL) return {};
  const uint64_t total_bytes = pixels * 3ULL;
  const std::string header = "rgb24|" + std::to_string(width) + "x" + std::to_string(height) + "|";

#ifdef __APPLE__
  CC_SHA256_CTX ctx;
  CC_SHA256_Init(&ctx);
  CC_SHA256_Update(&ctx, header.data(), static_cast<CC_LONG>(header.size()));
  uint64_t offset = 0;
  constexpr uint64_t kMaxChunk = 1ULL << 30;
  while (offset < total_bytes) {
    const uint64_t chunk = std::min(kMaxChunk, total_bytes - offset);
    CC_SHA256_Update(&ctx, rgb + offset, static_cast<CC_LONG>(chunk));
    offset += chunk;
  }
  unsigned char digest[CC_SHA256_DIGEST_LENGTH];
  CC_SHA256_Final(digest, &ctx);
  static const char kHex[] = "0123456789abcdef";
  std::string out;
  out.reserve(CC_SHA256_DIGEST_LENGTH * 2);
  for (unsigned char byte : digest) {
    out.push_back(kHex[byte >> 4]);
    out.push_back(kHex[byte & 0x0f]);
  }
  return out;
#else
  return {};
#endif
}
