// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Logit bias, banned strings with rollback, the token-healing first-token constraint and the power
// policy's duty cycle for the GGUF loop (specs/orvlet-engine-sampling-controls.md,
// specs/orvlet-engine-power-and-diagnostics.md).

#include "lab_gguf_rules.h"
#include "lab_gguf_rules.hpp"
#include <algorithm>
#include <atomic>
#include <cmath>
#include <stdexcept>
#include <mutex>
#include <thread>

namespace {
std::atomic<lab_gguf_duty_source> duty_source{nullptr};
std::atomic<lab_gguf_slot_limit_source> slot_limit_source{nullptr};
std::mutex duty_counters_lock;
lab_gguf_duty_counters duty_counters{};

std::string bytes_of(const common_json &value, size_t maximum = 4096) {
  if (!value.is_array() || value.size() > maximum) throw std::runtime_error("Invalid GGUF sampling bytes.");
  std::string text;
  text.reserve(value.size());
  for (size_t i = 0; i < value.size(); ++i) {
    const auto byte = value.at(i).get<int64_t>();
    if (byte < 0 || byte > 255) throw std::runtime_error("Invalid GGUF sampling bytes.");
    text.push_back(static_cast<char>(byte));
  }
  return text;
}

std::string piece_of(const llama_vocab *vocab, llama_token token, bool special) {
  char buffer[256];
  int size = llama_token_to_piece(vocab, token, buffer, sizeof(buffer), 0, special);
  if (size >= 0) return std::string(buffer, static_cast<size_t>(size));
  if (size < -65536) return std::string();
  std::string large(static_cast<size_t>(-size), '\0');
  size = llama_token_to_piece(vocab, token, large.data(), static_cast<int32_t>(large.size()), 0, special);
  return size >= 0 ? large.substr(0, static_cast<size_t>(size)) : std::string();
}

std::string json_bytes(const std::string &text) {
  std::string out = "[";
  for (size_t i = 0; i < text.size(); ++i) {
    if (i) out += ",";
    out += std::to_string(static_cast<unsigned char>(text[i]));
  }
  return out + "]";
}
}  // namespace

extern "C" void lab_gguf_set_duty_source(lab_gguf_duty_source source) { duty_source.store(source); }

extern "C" void lab_gguf_set_slot_limit_source(lab_gguf_slot_limit_source source) { slot_limit_source.store(source); }

extern "C" int32_t lab_gguf_slot_limit(void) {
  const auto source = slot_limit_source.load();
  const int32_t limit = source ? source() : 0;
  return limit > 0 ? limit : 0;
}

extern "C" void lab_gguf_duty_stats(lab_gguf_duty_counters *out) {
  if (!out) return;
  std::lock_guard<std::mutex> guard(duty_counters_lock);
  *out = duty_counters;
}

lab_gguf_rules::lab_gguf_rules(const common_json *options, const llama_vocab *vocab) : vocab_(vocab) {
  if (!options || !options->is_object()) return;
  if (options->contains("retained_output")) {
    retained_ = bytes_of(options->at("retained_output"), 4194304);
    const auto &ends = options->at("retained_token_ends");
    if (!ends.is_array() || ends.size() > 1048576) throw std::runtime_error("Invalid GGUF retained token boundaries.");
    size_t previous = 0;
    for (size_t i = 0; i < ends.size(); ++i) {
      const auto end = ends.at(i).get<int64_t>();
      if (end < 0 || static_cast<size_t>(end) < previous || static_cast<size_t>(end) > retained_.size())
        throw std::runtime_error("Invalid GGUF retained token boundaries.");
      previous = static_cast<size_t>(end);
      token_ends_.push_back(previous);
    }
    if (previous != retained_.size()) throw std::runtime_error("Incomplete GGUF retained token boundaries.");
  }
  const auto n_vocab = llama_vocab_n_tokens(vocab);
  if (options->contains("logit_bias")) {
    const auto &entries = options->at("logit_bias");
    if (!entries.is_array() || entries.size() > 1024) throw std::runtime_error("Invalid GGUF logit_bias.");
    for (size_t i = 0; i < entries.size(); ++i) {
      const auto &entry = entries.at(i);
      if (!entry.is_array() || entry.size() != 2) throw std::runtime_error("Invalid GGUF logit_bias.");
      const auto id = entry.at(static_cast<size_t>(0)).get<int64_t>();
      const auto value = entry.at(static_cast<size_t>(1)).get<double>();
      if (id < 0 || id >= n_vocab) throw std::runtime_error("A logit_bias token id is outside this model's vocabulary.");
      if (!std::isfinite(value) || value < -100 || value > 100) throw std::runtime_error("Invalid GGUF logit_bias value.");
      bias_.emplace_back(static_cast<llama_token>(id), static_cast<float>(value));
    }
  }
  if (options->contains("banned_strings")) {
    const auto &list = options->at("banned_strings");
    if (!list.is_array() || list.size() > 32) throw std::runtime_error("Invalid GGUF banned strings.");
    for (size_t i = 0; i < list.size(); ++i) {
      auto text = list.at(i).get<std::string>();
      if (text.empty() || text.size() > 256) throw std::runtime_error("Invalid GGUF banned strings.");
      banned_.push_back(std::move(text));
    }
  }
  if (options->contains("first_token_ban")) {
    const auto &list = options->at("first_token_ban");
    if (!list.is_array() || list.size() > 64) throw std::runtime_error("Invalid GGUF first-token ban.");
    for (size_t i = 0; i < list.size(); ++i) first_ban_.push_back(bytes_of(list.at(i)));
  }
  if (options->contains("first_token_prefix")) {
    auto prefix = bytes_of(options->at("first_token_prefix"));
    if (prefix.empty()) throw std::runtime_error("Invalid GGUF token-healing prefix.");
    first_prefix_ = std::move(prefix);
  }
}

void lab_gguf_rules::before_sample(llama_context *ctx, int32_t idx, int32_t step) {
  // The power policy's duty cycle: after a step of `work`, wait work × (1 − d) ÷ d, at most 1 s.
  if (const auto source = duty_source.load()) {
    const double duty = source();
    // Metal decode is asynchronous: measure completed GPU work, not only CPU enqueue time.
    if (duty > 0 && duty < 1) llama_synchronize(ctx);
    const auto now = std::chrono::steady_clock::now();
    if (last_step_ && duty > 0 && duty < 1) {
      const auto work = std::chrono::duration<double>(now - *last_step_).count();
      const auto wait = std::min(1.0, work * (1 - duty) / duty);
      // macOS timer slack makes a short sleep overshoot; repay that debt from this wait so the
      // realized busy share stays at the duty cycle instead of drifting below it.
      const auto repaid = std::min(wait, oversleep_);
      oversleep_ -= repaid;
      const auto asked = wait - repaid;
      if (asked > 0) std::this_thread::sleep_for(std::chrono::duration<double>(asked));
      last_step_ = std::chrono::steady_clock::now();
      const auto slept = std::chrono::duration<double>(*last_step_ - now).count();
      oversleep_ = std::min(1.0, oversleep_ + std::max(0.0, slept - asked));
      {
        std::lock_guard<std::mutex> guard(duty_counters_lock);
        duty_counters.steps += 1;
        duty_counters.work_seconds += work;
        duty_counters.requested_wait_seconds += wait;
        duty_counters.slept_seconds += slept;
      }
    } else {
      last_step_ = now;
    }
  }
  const bool first = step == 0 && (!first_ban_.empty() || first_prefix_);
  if (bias_.empty() && !first) return;
  llama_synchronize(ctx);
  float *logits = llama_get_logits_ith(ctx, idx);
  if (!logits) throw std::runtime_error("GGUF logits are unavailable for sampling controls.");
  for (const auto &[token, value] : bias_) logits[token] = value <= -100 ? -INFINITY : logits[token] + value;
  if (!first) return;
  const auto n_vocab = llama_vocab_n_tokens(vocab_);
  bool any = false;
  for (llama_token token = 0; token < n_vocab; ++token) {
    if (!first_ban_.empty()) {
      const auto piece = piece_of(vocab_, token, true);
      if (std::find(first_ban_.begin(), first_ban_.end(), piece) != first_ban_.end()) { logits[token] = -INFINITY; continue; }
    }
    if (first_prefix_) {
      // Token healing: the first token must begin with the removed token's text.
      const auto piece = piece_of(vocab_, token, false);
      if (piece.size() < first_prefix_->size() || piece.compare(0, first_prefix_->size(), *first_prefix_) != 0) {
        logits[token] = -INFINITY;
        continue;
      }
    }
    if (logits[token] != -INFINITY) any = true;
  }
  if (!any) throw std::runtime_error("Every token is excluded at this position (banned strings and token healing).");
}

bool lab_gguf_rules::after_token(const std::string &output, std::string &result) {
  const size_t previous = token_ends_.empty() ? 0 : token_ends_.back();
  const auto combined = retained_ + output;
  token_ends_.push_back(combined.size());
  if (banned_.empty()) return false;
  size_t match = std::string::npos;
  for (const auto &text : banned_) {
    // Only a match that ends in the new token is new.
    const size_t from = previous >= text.size() - 1 ? previous - (text.size() - 1) : 0;
    const auto at = combined.find(text, from);
    if (at != std::string::npos) match = std::min(match, at);
  }
  if (match == std::string::npos) return false;
  size_t token = 0;
  while (token < token_ends_.size() && token_ends_[token] <= match) ++token;
  const size_t keep = token == 0 ? 0 : token_ends_[token - 1];
  const size_t end = token < token_ends_.size() ? token_ends_[token] : combined.size();
  auto ends = common_json::array();
  for (size_t i = 0; i < token; ++i) ends.push_back(token_ends_[i]);
  result = "{\"rollback\":{\"keep\":" + json_bytes(combined.substr(0, keep)) + ",\"keep_tokens\":" + std::to_string(token)
    + ",\"ends\":" + ends.dump() + ",\"ban\":" + json_bytes(combined.substr(keep, end - keep)) + "}}";
  return true;
}

size_t lab_gguf_rules::publishable(const std::string &output) const {
  const auto combined = retained_ + output;
  size_t limit = combined.size();
  for (const auto &text : banned_) {
    for (size_t k = std::min(text.size() - 1, combined.size()); k >= 1; --k) {
      if (combined.compare(combined.size() - k, k, text, 0, k) == 0) { limit = std::min(limit, combined.size() - k); break; }
    }
  }
  if (limit == combined.size()) return output.size();
  // Withhold from the start of the token holding the tail.
  size_t start = 0;
  for (const auto end : token_ends_) {
    if (end > limit) break;
    start = end;
  }
  return start > retained_.size() ? start - retained_.size() : 0;
}
