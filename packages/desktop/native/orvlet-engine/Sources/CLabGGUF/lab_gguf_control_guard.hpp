// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Control-token injection guard for GGUF chat prompts (row 1694,
// specs/orvlet-engine-deepinfer-rows-1691-1694.md). The same technique as the MLX path
// (Sources/OrvletEngine/ControlTokenGuard.swift): the prompt is rendered as before (B) and again with
// every content occurrence of a control-token spelling replaced by one control token that B does not
// contain (A). Both are single tokens, so all other text tokenizes identically; A and B must agree
// everywhere except at the sentinel positions, which are re-encoded as ordinary tokens. A template
// that transforms content keeps the unguarded prompt and reports why. Technique after DeepInfer's
// DeepSeek encoding (Apache-2.0); re-implemented, no code copied.
#pragma once

#include "chat.h"
#include "llama.h"
#include <algorithm>
#include <cctype>
#include <string>
#include <unordered_map>
#include <unordered_set>
#include <utility>
#include <vector>

struct lab_control_spellings {
  std::unordered_map<std::string, llama_token> ids;  // guarded control-token spellings
  std::unordered_map<llama_token, std::string> texts;
  std::vector<size_t> lengths;                       // distinct byte lengths, longest first
  std::unordered_set<unsigned char> first_bytes;
  // Every spelling the tokenizer matches without special parsing (user-defined tokens) or with it.
  std::unordered_map<std::string, llama_token> matched;
  std::vector<size_t> matched_lengths;
  bool empty() const { return ids.empty(); }
};

// A control token, or a pipe-delimited user-defined marker (<|...|>, <｜...｜>), which some
// conversions declare user-defined rather than control. Whitespace runs are never guarded.
static bool lab_is_control_spelling(const std::string &text, bool control) {
  if (text.size() < 2) return false;
  bool visible = false;
  for (unsigned char c : text) if (!std::isspace(c)) { visible = true; break; }
  if (!visible) return false;
  if (control) return true;
  auto starts = [&](const char *p) { return text.rfind(p, 0) == 0; };
  auto ends = [&](const char *s) { const std::string x(s); return text.size() >= x.size() && text.compare(text.size() - x.size(), x.size(), x) == 0; };
  return starts("<|") || starts("<\xEF\xBD\x9C") || ends("|>") || ends("\xEF\xBD\x9C>");
}

static lab_control_spellings lab_build_control_spellings(const llama_vocab *vocab) {
  lab_control_spellings result;
  std::unordered_set<size_t> lengths, matched_lengths;
  const int32_t count = llama_vocab_n_tokens(vocab);
  for (llama_token id = 0; id < count; ++id) {
    const auto attr = llama_vocab_get_attr(vocab, id);
    const bool control = attr & LLAMA_TOKEN_ATTR_CONTROL;
    const bool user = attr & LLAMA_TOKEN_ATTR_USER_DEFINED;
    if (!control && !user) continue;
    const char *raw = llama_vocab_get_text(vocab, id);
    if (!raw) continue;
    std::string text(raw);
    if (text.size() >= 2) { result.matched.emplace(text, id); matched_lengths.insert(text.size()); }
    if (!lab_is_control_spelling(text, control)) continue;
    result.ids.emplace(text, id);
    result.texts.emplace(id, text);
    lengths.insert(text.size());
    result.first_bytes.insert(static_cast<unsigned char>(text[0]));
  }
  result.lengths.assign(lengths.begin(), lengths.end());
  std::sort(result.lengths.rbegin(), result.lengths.rend());
  result.matched_lengths.assign(matched_lengths.begin(), matched_lengths.end());
  std::sort(result.matched_lengths.rbegin(), result.matched_lengths.rend());
  return result;
}

// Leftmost-longest, non-overlapping occurrences of a spelling in `map` (byte offsets).
static std::vector<std::pair<size_t, size_t>> lab_occurrences(const std::unordered_map<std::string, llama_token> &map,
    const std::vector<size_t> &lengths, const std::string &text, bool first_only = false) {
  std::vector<std::pair<size_t, size_t>> found;
  if (map.empty()) return found;
  size_t i = 0;
  while (i < text.size()) {
    size_t hit = 0;
    for (const auto length : lengths) {
      if (i + length <= text.size() && map.count(text.substr(i, length))) { hit = length; break; }
    }
    if (hit) {
      found.emplace_back(i, hit);
      if (first_only) return found;
      i += hit;
    } else ++i;
  }
  return found;
}

static bool lab_contains_control(const lab_control_spellings &s, const std::string &text,
    const std::string &exclude_marker = "") {
  for (size_t i = 0; i < text.size(); ++i) {
    if (!s.first_bytes.count(static_cast<unsigned char>(text[i]))) continue;
    for (const auto length : s.lengths) {
      if (i + length <= text.size()) {
        const auto slice = text.substr(i, length);
        if (!exclude_marker.empty() && slice == exclude_marker) continue;
        if (s.ids.count(slice)) return true;
      }
    }
  }
  return false;
}

static size_t lab_replace_control(const lab_control_spellings &s, std::string &text, const std::string &sentinel,
    const std::string &exclude_marker = "") {
  if (!lab_contains_control(s, text, exclude_marker)) return 0;
  const auto found = lab_occurrences(s.ids, s.lengths, text);
  std::string result;
  size_t position = 0;
  size_t replaced = 0;
  for (const auto &[start, length] : found) {
    if (!exclude_marker.empty() && length == exclude_marker.size()
        && text.compare(start, length, exclude_marker) == 0) {
      continue;
    }
    result.append(text, position, start - position);
    result += sentinel;
    position = start + length;
    ++replaced;
  }
  result.append(text, position, std::string::npos);
  text = std::move(result);
  return replaced;
}

static std::vector<llama_token> lab_tokenize(const llama_vocab *vocab, const std::string &text, bool add_special, bool parse_special) {
  if (text.empty() && !add_special) return {};
  const auto n = static_cast<int32_t>(text.size());
  const int32_t needed = -llama_tokenize(vocab, text.data(), n, nullptr, 0, add_special, parse_special);
  if (needed <= 0) return {};
  std::vector<llama_token> ids(static_cast<size_t>(needed));
  if (llama_tokenize(vocab, text.data(), n, ids.data(), needed, add_special, parse_special) != needed) return {};
  return ids;
}

static size_t lab_utf8_length(unsigned char lead) {
  return lead < 0x80 ? 1 : (lead >> 5) == 0x6 ? 2 : (lead >> 4) == 0xE ? 3 : (lead >> 3) == 0x1E ? 4 : 1;
}

// The ordinary tokens of `text`: without special parsing, and with any user-defined token spelling
// (which llama.cpp matches even then) cut one character in, so no piece becomes a dedicated token.
static void lab_ordinary_tokens(const llama_vocab *vocab, const lab_control_spellings &s, const std::string &text,
    std::vector<llama_token> &out, int depth = 0) {
  if (text.empty()) return;
  auto ids = lab_tokenize(vocab, text, false, false);
  bool dedicated = false;
  for (const auto id : ids)
    if (llama_vocab_get_attr(vocab, id) & (LLAMA_TOKEN_ATTR_CONTROL | LLAMA_TOKEN_ATTR_USER_DEFINED)) { dedicated = true; break; }
  const auto first = dedicated && depth < 64 ? lab_occurrences(s.matched, s.matched_lengths, text, true) : std::vector<std::pair<size_t, size_t>>{};
  if (first.empty()) { out.insert(out.end(), ids.begin(), ids.end()); return; }
  const size_t start = first[0].first;
  const size_t cut = start + std::min(lab_utf8_length(static_cast<unsigned char>(text[start])), first[0].second);
  if (cut >= text.size() && start == 0) { out.insert(out.end(), ids.begin(), ids.end()); return; }
  lab_ordinary_tokens(vocab, s, text.substr(0, cut), out, depth + 1);
  lab_ordinary_tokens(vocab, s, text.substr(cut), out, depth + 1);
}

// Text-piece counterpart to `lab_ordinary_tokens` for `mtmd_tokenize_from_parts`: splits `text` into
// ordered slices whose individual `parse_special = false` tokenizations emit zero CONTROL or
// USER_DEFINED tokens.
static void lab_ordinary_text_pieces(const llama_vocab *vocab, const lab_control_spellings &s, const std::string &text,
    std::vector<std::string> &out, int depth = 0) {
  if (text.empty()) return;
  auto ids = lab_tokenize(vocab, text, false, false);
  bool dedicated = false;
  for (const auto id : ids)
    if (llama_vocab_get_attr(vocab, id) & (LLAMA_TOKEN_ATTR_CONTROL | LLAMA_TOKEN_ATTR_USER_DEFINED)) { dedicated = true; break; }
  const auto first = dedicated && depth < 64 ? lab_occurrences(s.matched, s.matched_lengths, text, true) : std::vector<std::pair<size_t, size_t>>{};
  if (first.empty()) { out.push_back(text); return; }
  const size_t start = first[0].first;
  const size_t cut = start + std::min(lab_utf8_length(static_cast<unsigned char>(text[start])), first[0].second);
  if (cut >= text.size() && start == 0) { out.push_back(text); return; }
  lab_ordinary_text_pieces(vocab, s, text.substr(0, cut), out, depth + 1);
  lab_ordinary_text_pieces(vocab, s, text.substr(cut), out, depth + 1);
}

static size_t lab_substitute_message(const lab_control_spellings &s, common_chat_msg &m, const std::string &sentinel,
    const std::string &exclude_marker = "") {
  size_t count = lab_replace_control(s, m.content, sentinel, exclude_marker)
    + lab_replace_control(s, m.reasoning_content, sentinel, exclude_marker)
    + lab_replace_control(s, m.tool_name, sentinel, exclude_marker)
    + lab_replace_control(s, m.tool_call_id, sentinel, exclude_marker);
  for (auto &part : m.content_parts) if (part.type == "text") count += lab_replace_control(s, part.text, sentinel, exclude_marker);
  for (auto &call : m.tool_calls) {
    count += lab_replace_control(s, call.name, sentinel, exclude_marker)
      + lab_replace_control(s, call.arguments, sentinel, exclude_marker)
      + lab_replace_control(s, call.id, sentinel, exclude_marker);
  }
  return count;
}

static bool lab_inputs_contain_control(const lab_control_spellings &s, const common_chat_templates_inputs &inputs,
    const std::string &exclude_marker = "") {
  for (const auto &m : inputs.messages) {
    if (lab_contains_control(s, m.content, exclude_marker) || lab_contains_control(s, m.reasoning_content, exclude_marker)
        || lab_contains_control(s, m.tool_name, exclude_marker) || lab_contains_control(s, m.tool_call_id, exclude_marker)) return true;
    for (const auto &part : m.content_parts) if (part.type == "text" && lab_contains_control(s, part.text, exclude_marker)) return true;
    for (const auto &call : m.tool_calls)
      if (lab_contains_control(s, call.name, exclude_marker) || lab_contains_control(s, call.arguments, exclude_marker)
          || lab_contains_control(s, call.id, exclude_marker)) return true;
  }
  for (const auto &tool : inputs.tools)
    if (lab_contains_control(s, tool.name, exclude_marker) || lab_contains_control(s, tool.description, exclude_marker)
        || lab_contains_control(s, tool.parameters, exclude_marker)) return true;
  return false;
}

struct lab_guarded_prompt {
  // "clean": nothing to guard; "guarded": `ids` replace the unguarded tokens; "fallback": the
  // template transforms content and the unguarded prompt is used (`reason` says why).
  std::string outcome = "clean";
  std::string reason;
  size_t replaced = 0;
  std::vector<llama_token> ids;
};

struct lab_guarded_spans {
  // "clean": nothing to guard; "guarded": `spans` are exact sorted non-overlapping (offset, length)
  // byte spans in `rendered` that came from content control-token spellings and must be tokenized
  // as ordinary text; "fallback": template transformed content.
  std::string outcome = "clean";
  std::string reason;
  size_t replaced = 0;
  std::vector<std::pair<size_t, size_t>> spans;
};

// Aligns `rendered` against `marked` (where content control-token spellings were replaced by `sentinel`,
// which does not occur anywhere in `rendered`) and extracts exact byte spans `(offset, length)` in `rendered`.
static bool lab_align_guarded_spans(const lab_control_spellings &s, const std::string &rendered,
    const std::string &marked, const std::string &sentinel, size_t expected_count,
    const std::string &exclude_marker, std::vector<std::pair<size_t, size_t>> &out_spans) {
  out_spans.clear();
  if (sentinel.empty() || rendered.find(sentinel) != std::string::npos) return false;
  size_t ri = 0, mi = 0;
  while (mi < marked.size()) {
    if (mi + sentinel.size() <= marked.size() && marked.compare(mi, sentinel.size(), sentinel) == 0) {
      size_t hit = 0;
      for (const auto length : s.lengths) {
        if (ri + length <= rendered.size()) {
          const auto slice = rendered.substr(ri, length);
          if (!exclude_marker.empty() && slice == exclude_marker) continue;
          if (s.ids.count(slice)) { hit = length; break; }
        }
      }
      if (hit == 0) return false;
      out_spans.emplace_back(ri, hit);
      ri += hit;
      mi += sentinel.size();
    } else {
      if (ri >= rendered.size() || rendered[ri] != marked[mi]) return false;
      ++ri;
      ++mi;
    }
  }
  return ri == rendered.size() && mi == marked.size() && out_spans.size() == expected_count;
}

// Row 1694 control-token injection guard for GGUF vision prompts: isolates content-origin
// control-token spellings as exact byte spans in `rendered` while preserving structural template
// tokens and `exclude_marker` (e.g. `<__media__>`) intact for `mtmd_tokenize_from_parts`.
template <typename Render>
static lab_guarded_spans lab_guard_prompt_spans(const lab_control_spellings &s,
    const common_chat_templates_inputs &inputs, const std::string &rendered, Render render,
    const std::string &exclude_marker = "") {
  lab_guarded_spans result;
  if (s.empty() || !lab_inputs_contain_control(s, inputs, exclude_marker)) return result;
  const std::string *sentinel = nullptr;
  llama_token sentinel_id = -1;
  for (const auto &[id, text] : s.texts) {
    if (!exclude_marker.empty() && text == exclude_marker) continue;
    if (rendered.find(text) != std::string::npos) continue;
    if (!sentinel || text.size() > sentinel->size() || (text.size() == sentinel->size() && id < sentinel_id)) {
      sentinel = &text;
      sentinel_id = id;
    }
  }
  result.outcome = "fallback";
  if (!sentinel) { result.reason = "No unused control token is available to mark content positions."; return result; }
  result.reason = "The chat template transforms message content, so control-token spellings in it could not be isolated.";
  for (const bool include_assistant : {true, false}) {
    auto marked_inputs = inputs;
    size_t count = 0;
    for (auto &m : marked_inputs.messages)
      if (include_assistant || m.role != "assistant") count += lab_substitute_message(s, m, *sentinel, exclude_marker);
    for (auto &tool : marked_inputs.tools) {
      count += lab_replace_control(s, tool.name, *sentinel, exclude_marker)
        + lab_replace_control(s, tool.description, *sentinel, exclude_marker)
        + lab_replace_control(s, tool.parameters, *sentinel, exclude_marker);
    }
    if (count == 0) continue;
    std::string marked;
    try { marked = render(marked_inputs); }
    catch (...) { result.reason = "The chat template rejected the guarded content."; continue; }
    std::vector<std::pair<size_t, size_t>> spans;
    if (!lab_align_guarded_spans(s, rendered, marked, *sentinel, count, exclude_marker, spans)) continue;
    result.outcome = spans.empty() ? "clean" : "guarded";
    result.reason.clear();
    result.replaced = spans.size();
    result.spans = std::move(spans);
    return result;
  }
  return result;
}

// `render` renders the given inputs to a prompt string exactly as the request would.
template <typename Render>
static lab_guarded_prompt lab_guard_prompt(const llama_vocab *vocab, const lab_control_spellings &s,
    const common_chat_templates_inputs &inputs, const std::string &rendered, Render render) {
  lab_guarded_prompt result;
  if (s.empty() || !lab_inputs_contain_control(s, inputs)) return result;
  const auto unguarded = lab_tokenize(vocab, rendered, true, true);
  std::unordered_set<llama_token> present(unguarded.begin(), unguarded.end());
  const std::string *sentinel = nullptr;
  llama_token sentinel_id = -1;
  for (const auto &[id, text] : s.texts) {
    if (present.count(id)) continue;
    if (!sentinel || text.size() > sentinel->size() || (text.size() == sentinel->size() && id < sentinel_id)) { sentinel = &text; sentinel_id = id; }
  }
  result.outcome = "fallback";
  if (!sentinel) { result.reason = "No unused control token is available to mark content positions."; return result; }
  result.reason = "The chat template transforms message content, so control-token spellings in it could not be isolated.";
  for (const bool include_assistant : {true, false}) {
    auto marked_inputs = inputs;
    size_t count = 0;
    for (auto &m : marked_inputs.messages)
      if (include_assistant || m.role != "assistant") count += lab_substitute_message(s, m, *sentinel);
    for (auto &tool : marked_inputs.tools) {
      count += lab_replace_control(s, tool.name, *sentinel) + lab_replace_control(s, tool.description, *sentinel)
        + lab_replace_control(s, tool.parameters, *sentinel);
    }
    if (count == 0) continue;
    std::vector<llama_token> marked;
    try { marked = lab_tokenize(vocab, render(marked_inputs), true, true); }
    catch (...) { result.reason = "The chat template rejected the guarded content."; continue; }
    if (marked.size() != unguarded.size() || marked.empty()) continue;
    std::vector<llama_token> merged;
    merged.reserve(unguarded.size() + 8);
    size_t replaced = 0;
    bool same = true;
    for (size_t i = 0; i < unguarded.size() && same; ++i) {
      if (marked[i] == sentinel_id) {
        const auto text = s.texts.find(unguarded[i]);
        if (text == s.texts.end()) { same = false; break; }
        const size_t before = merged.size();
        lab_ordinary_tokens(vocab, s, text->second, merged);
        if (merged.size() == before) { same = false; break; }
        ++replaced;
      } else if (marked[i] == unguarded[i]) {
        merged.push_back(unguarded[i]);
      } else same = false;
    }
    if (!same) continue;
    result.outcome = replaced ? "guarded" : "clean";
    result.reason.clear();
    result.replaced = replaced;
    if (replaced) result.ids = std::move(merged);
    return result;
  }
  return result;
}
