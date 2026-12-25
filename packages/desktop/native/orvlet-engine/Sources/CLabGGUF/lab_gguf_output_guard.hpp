// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Output-side marker guard for GGUF chat answers (row 1694, specs/orvlet-engine-deepinfer-rows-1691-1694.md,
// "Output markers"). llama.cpp's chat parser reads the decoded answer as text, so an end-of-reasoning,
// tool-call or channel marker would be recognised even when the model spelled it with ordinary tokens.
// This guard records the byte spans that dedicated marker tokens (llama.cpp CONTROL or USER_DEFINED
// added tokens) produced. Before parsing, every other occurrence of an added-token spelling gets an
// unforgeable sentinel (U+E000) inserted after its first character, so the parser cannot match it;
// sentinels the model wrote itself are escaped by doubling. After parsing, the sentinels are removed
// from every parsed field, which restores the original text exactly.
#pragma once

#include "chat.h"
#include "lab_gguf_control_guard.hpp"
#include "llama.h"
#include <cctype>
#include <string>
#include <utility>
#include <vector>

// U+E000 (private use) in UTF-8.
static const char kLabOutputSentinel[] = "\xEE\x80\x80";
static constexpr size_t kLabOutputSentinelSize = 3;

struct lab_output_marker_guard {
  const lab_control_spellings *spellings = nullptr;
  // [start, length) of each marker a dedicated token produced, in output order.
  std::vector<std::pair<size_t, size_t>> dedicated;

  // Call after a sampled token's piece was appended: `previous` is the output size before it.
  void appended(const llama_vocab *vocab, llama_token token, size_t previous, size_t now) {
    trim(previous);
    if (now > previous && (llama_vocab_get_attr(vocab, token) & (LLAMA_TOKEN_ATTR_CONTROL | LLAMA_TOKEN_ATTR_USER_DEFINED)))
      dedicated.emplace_back(previous, now - previous);
  }
  // Drops spans past `size` (the output was cut by a stop suffix or a banned-string rollback).
  void trim(size_t size) {
    while (!dedicated.empty() && dedicated.back().first + dedicated.back().second > size) dedicated.pop_back();
  }

  bool is_dedicated(size_t start, size_t length) const {
    size_t lo = 0, hi = dedicated.size();
    while (lo < hi) {
      const size_t mid = (lo + hi) / 2;
      if (dedicated[mid].first < start) lo = mid + 1; else hi = mid;
    }
    return lo < dedicated.size() && dedicated[lo].first == start && dedicated[lo].second == length;
  }

  // The text the chat parser reads. `neutralized` receives the number of marker spellings that came
  // from ordinary tokens.
  std::string guarded(const std::string &output, size_t *neutralized = nullptr) const {
    if (neutralized) *neutralized = 0;
    std::vector<size_t> inserts;  // byte offsets after which a sentinel is inserted
    if (spellings && !spellings->matched.empty()) {
      for (const auto &[start, length] : lab_occurrences(spellings->matched, spellings->matched_lengths, output)) {
        bool visible = false;
        for (size_t i = start; i < start + length; ++i)
          if (!std::isspace(static_cast<unsigned char>(output[i]))) { visible = true; break; }
        if (!visible || is_dedicated(start, length)) continue;
        // After the first whole UTF-8 character, so the result stays valid UTF-8.
        const auto lead = static_cast<unsigned char>(output[start]);
        size_t width = lead < 0x80 ? 1 : (lead >> 5) == 0x6 ? 2 : (lead >> 4) == 0xE ? 3 : (lead >> 3) == 0x1E ? 4 : 1;
        if (width >= length) continue;
        inserts.push_back(start + width);
      }
    }
    if (neutralized) *neutralized = inserts.size();
    const bool has_sentinel = output.find(kLabOutputSentinel) != std::string::npos;
    if (inserts.empty() && !has_sentinel) return output;
    std::string text;
    text.reserve(output.size() + (inserts.size() + 4) * kLabOutputSentinelSize);
    size_t next = 0;
    for (size_t i = 0; i < output.size();) {
      if (next < inserts.size() && inserts[next] == i) { text.append(kLabOutputSentinel, kLabOutputSentinelSize); ++next; continue; }
      if (output.compare(i, kLabOutputSentinelSize, kLabOutputSentinel) == 0) {
        text.append(kLabOutputSentinel, kLabOutputSentinelSize);
        text.append(kLabOutputSentinel, kLabOutputSentinelSize);
        i += kLabOutputSentinelSize;
        continue;
      }
      text.push_back(output[i]);
      ++i;
    }
    return text;
  }

  // Undoes `guarded` on one parsed string: a doubled sentinel is one the model wrote; a single one
  // was inserted and is removed.
  static void restore(std::string &text) {
    if (text.find(kLabOutputSentinel) == std::string::npos) return;
    std::string out;
    out.reserve(text.size());
    for (size_t i = 0; i < text.size();) {
      if (text.compare(i, kLabOutputSentinelSize, kLabOutputSentinel) == 0) {
        if (text.compare(i + kLabOutputSentinelSize, kLabOutputSentinelSize, kLabOutputSentinel) == 0) {
          out.append(kLabOutputSentinel, kLabOutputSentinelSize);
          i += 2 * kLabOutputSentinelSize;
        } else i += kLabOutputSentinelSize;
        continue;
      }
      out.push_back(text[i]);
      ++i;
    }
    text.swap(out);
  }

  static void restore(common_chat_msg &message) {
    restore(message.content);
    restore(message.reasoning_content);
    restore(message.tool_name);
    restore(message.tool_call_id);
    for (auto &part : message.content_parts) restore(part.text);
    for (auto &call : message.tool_calls) { restore(call.name); restore(call.arguments); restore(call.id); }
  }
};
