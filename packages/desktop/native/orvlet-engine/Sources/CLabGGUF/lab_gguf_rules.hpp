// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Per-request rules of the GGUF generation loop (see include/lab_gguf_rules.h). Internal to CLabGGUF.

#pragma once
#include "chat.h"
#include "llama.h"
#include <chrono>
#include <optional>
#include <string>
#include <utility>
#include <vector>

class lab_gguf_rules {
public:
  // Reads `logit_bias` ([[id, value], ...]), `banned_strings`, `first_token_ban` ([[bytes], ...]) and
  // `first_token_prefix` ([bytes]) from the request's sampling options. The Swift owner validated them;
  // an id outside the vocabulary still throws here rather than reading past the logits.
  lab_gguf_rules(const common_json *options, const llama_vocab *vocab);

  // Before sampling the token at `step` (0 is the first of this call): waits for the power policy's duty
  // cycle, adds the bias and, at step 0, applies the first-token ban and the token-healing constraint.
  void before_sample(llama_context *ctx, int32_t idx, int32_t step);

  // After a token's piece was appended to `output`. True when the answer now contains a banned string;
  // `result` is then the rollback JSON for the Swift owner (include/lab_gguf_rules.h).
  bool after_token(const std::string &output, std::string &result);

  // How many bytes of `output` may be shown now: a tail that could still become a banned string is
  // withheld from the start of its token.
  size_t publishable(const std::string &output) const;

  bool has_banned_strings() const { return !banned_.empty(); }

private:
  const llama_vocab *vocab_;
  std::vector<std::pair<llama_token, float>> bias_;
  std::vector<std::string> banned_;
  std::vector<std::string> first_ban_;
  std::optional<std::string> first_prefix_;
  std::string retained_;
  std::vector<size_t> token_ends_;
  std::optional<std::chrono::steady_clock::time_point> last_step_;
  // Time slept beyond what the duty cycle asked for (timer slack), repaid from the next waits.
  double oversleep_ = 0;
};
