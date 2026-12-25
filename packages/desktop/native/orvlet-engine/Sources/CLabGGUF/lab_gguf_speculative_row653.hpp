// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Small, allocation-free helpers for the GGUF draft verification boundary. Kept separate from
// lab_gguf.cpp so the row's accepted-prefix invariant is reviewable without touching the engine.

#pragma once

#include "llama.h"
#include <cstddef>
#include <limits>

namespace lab_gguf_speculative_row653 {

/// `accepted_result_count` includes the target correction/bonus token returned by
/// common_sampler_sample_and_accept_n. Only the preceding entries are accepted draft proposals.
/// The verifier batch starts at `proposal_start` with the already sampled target token, so the
/// exclusive rollback point retains that token plus each accepted proposal. The correction/bonus
/// token is emitted now and decoded as the next input after rollback.
constexpr bool rollback_boundary(
  llama_pos proposal_start,
  std::size_t proposed_count,
  std::size_t accepted_result_count,
  llama_pos *truncate_from
) noexcept {
  if (!truncate_from || accepted_result_count == 0 || accepted_result_count - 1 > proposed_count
      || proposal_start < 0) return false;
  const auto accepted_proposals = accepted_result_count - 1;
  const auto offset = accepted_proposals + 1; // sampled target token + accepted proposals
  if (offset > static_cast<std::size_t>(std::numeric_limits<llama_pos>::max() - proposal_start)) return false;
  *truncate_from = proposal_start + static_cast<llama_pos>(offset);
  return true;
}

} // namespace lab_gguf_speculative_row653

static_assert([] {
  llama_pos from = -1;
  return lab_gguf_speculative_row653::rollback_boundary(12, 3, 1, &from) && from == 13;
}(), "a first-token rejection must keep the sampled target token only");
static_assert([] {
  llama_pos from = -1;
  return lab_gguf_speculative_row653::rollback_boundary(12, 3, 4, &from) && from == 16;
}(), "full draft acceptance must keep the sampled token and every proposal");
