// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
#pragma once
#include "chat.h"
#include "sampling.h"
#include <stdexcept>

namespace orvlet_gguf {
inline bool has_reasoning_protocol(const common_chat_params & chat) {
  if (chat.thinking_start_tag.empty()) return false;
  for (const auto & tag : chat.thinking_end_tags) if (!tag.empty()) return true;
  return false;
}

// The validated API projection reaches the existing sampler; no second token counter lives here.
template<class Tokenize>
void configure_reasoning_budget(common_params_sampling & sampling, const common_chat_params & chat,
    const common_json * options, bool manual_control, Tokenize tokenize) {
  int32_t budget = -1;
  bool explicit_budget = false;
  if (options && options->contains("reasoning_budget_tokens")) {
    const auto & value = options->at("reasoning_budget_tokens");
    if (!value.is_number_integer()) throw std::runtime_error("Invalid GGUF reasoning token budget.");
    const auto number = value.get<int64_t>();
    if (number < 0 || number > 1048576) throw std::runtime_error("Invalid GGUF reasoning token budget.");
    budget = static_cast<int32_t>(number);
    explicit_budget = true;
  }
  const bool force_thinking_off = options && options->is_object() && options->value("force_thinking_off", false);
  if (budget < 0 && force_thinking_off && has_reasoning_protocol(chat)) {
    budget = 0;
  }
  if (explicit_budget && budget >= 0 && !has_reasoning_protocol(chat))
    throw std::runtime_error("This GGUF template exposes no enforceable reasoning delimiters.");
  if (!(manual_control || budget >= 0) || !has_reasoning_protocol(chat)) return;
  sampling.reasoning_control = manual_control;
  sampling.reasoning_budget_tokens = budget;
  sampling.reasoning_budget_start = tokenize(chat.thinking_start_tag);
  for (const auto & tag : chat.thinking_end_tags) {
    if (tag.empty()) continue;
    auto tokens = tokenize(tag);
    if (!tokens.empty()) sampling.reasoning_budget_end.push_back(std::move(tokens));
  }
  if (sampling.reasoning_budget_start.empty() || sampling.reasoning_budget_end.empty()) {
    if (explicit_budget) throw std::runtime_error("This GGUF reasoning protocol has no tokenized closing sequence.");
    sampling.reasoning_budget_tokens = -1;
    sampling.reasoning_control = false;
    return;
  }
  sampling.reasoning_budget_forced = sampling.reasoning_budget_end.front();
}
}
