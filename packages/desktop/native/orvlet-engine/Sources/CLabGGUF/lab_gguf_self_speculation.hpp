// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Draft-model-free self-speculation for one-at-a-time GGUF generation
// (specs/orvlet-engine-self-speculative-decoding-v153-row-1224.md), target-native MTP
// (specs/orvlet-engine-mtp-speculation.md, "GGUF target-native MTP") and a separate GGUF draft model
// (specs/orvlet-engine-gguf-speculative-decoding-v153-row-653.md). Internal to CLabGGUF.
//
// This file owns only the proposer: the pinned llama.cpp `common_speculative` state and, for MTP or a
// draft model, the proposing model's own context. lab_gguf.cpp keeps the target context, the request's
// sampler, every callback and the decision about which proposals are kept: a proposal is kept only
// when the target's own sampler chose the same token at that position.

#pragma once

#include "common.h"
#include "llama.h"
#include "speculative.h"
#include <algorithm>
#include <cstdint>
#include <functional>
#include <memory>
#include <stdexcept>
#include <string>
#include <vector>

// llama.cpp b11860 removed the free common_batch_clear/common_batch_add helpers (upstream's own
// batches became common_batch, decoded through llama_process); the engine still decodes plain
// llama_batch through llama_decode, so the same two operations are kept here with their exact
// former semantics.
inline void lab_common_batch_clear(struct llama_batch &batch) { batch.n_tokens = 0; }
inline void lab_common_batch_add(struct llama_batch &batch, llama_token id, llama_pos pos,
    const std::vector<llama_seq_id> &seq_ids, bool logits) {
  if (!batch.seq_id || !batch.seq_id[batch.n_tokens]) throw std::runtime_error("llama batch capacity exceeded");
  batch.token[batch.n_tokens] = id;
  batch.pos[batch.n_tokens] = pos;
  batch.n_seq_id[batch.n_tokens] = static_cast<int32_t>(seq_ids.size());
  for (size_t i = 0; i < seq_ids.size(); ++i) batch.seq_id[batch.n_tokens][i] = seq_ids[i];
  batch.logits[batch.n_tokens] = logits;
  batch.n_tokens++;
}

namespace lab_gguf_self_spec {

// The strategy a request ran with (lab_gguf_usage.spec_type).
constexpr int32_t kNone = 0, kNgramSimple = 1, kNgramMapK = 2, kNgramMod = 3, kDraftMTP = 4, kDraftModel = 5;
// Whether a strategy ran (lab_gguf_usage.spec_fallback): none was requested (the zeroed default), it
// ran, the request's shape decodes one token at a time (audio, cache warming, context shift), or the
// draft model's vocabulary tokenizes this prompt differently from the target's.
constexpr int32_t kNotRequested = 0, kUsed = 1, kRequestShape = 2, kTokenizer = 3;
// Recurrent and hybrid targets keep one state snapshot per candidate for rollback; this bounds them.
constexpr int32_t kMaximumRecurrentRollback = 8;

struct config {
  int32_t kind = kNone;
  // Candidates proposed per verification round (the MTP depth for draft-mtp).
  int32_t max_tokens = 0;
  // ngram-simple / ngram-map-k: lookup n-gram, proposed m-gram and minimum hits.
  int32_t size_n = 0, size_m = 0, min_hits = 1;
  // ngram-mod: lookup length and minimum proposal.
  int32_t n_match = 0, n_min = 0;
  bool requested() const { return kind != kNone; }
};

inline int32_t integer(const common_json &object, const char *key, int32_t fallback, int32_t lowest, int32_t highest) {
  if (!object.contains(key)) return fallback;
  const auto &value = object.at(key);
  if (!value.is_number_integer()) throw std::runtime_error(std::string("self_speculative.") + key + " must be an integer.");
  const auto number = value.get<long long>();
  if (number < lowest || number > highest)
    throw std::runtime_error(std::string("self_speculative.") + key + " must be from " + std::to_string(lowest) + " to "
      + std::to_string(highest) + ".");
  return static_cast<int32_t>(number);
}

// Reads `self_speculative` from a request's sampling options. Absent: nothing requested. A malformed
// object, an unknown key or an unsupported strategy throws an error that names the field.
inline config parse(const common_json *options) {
  config result;
  if (!options || !options->is_object() || !options->contains("self_speculative")) return result;
  const auto &value = options->at("self_speculative");
  if (!value.is_object() || !value.contains("type") || !value.at("type").is_string())
    throw std::runtime_error("self_speculative.type must name a strategy: ngram-simple, ngram-map-k, ngram-mod, draft-mtp or draft-model.");
  for (const auto &entry : value.items()) {
    static const char *allowed[] = {"type", "max_tokens", "size_n", "size_m", "min_hits", "n_match", "min_draft_tokens"};
    if (std::none_of(std::begin(allowed), std::end(allowed), [&](const char *key) { return entry.key() == key; }))
      throw std::runtime_error("self_speculative has an unsupported field.");
  }
  const auto type = value.at("type").get<std::string>();
  if (type == "ngram-simple") result.kind = kNgramSimple;
  else if (type == "ngram-map-k") result.kind = kNgramMapK;
  else if (type == "ngram-mod") result.kind = kNgramMod;
  else if (type == "draft-mtp") result.kind = kDraftMTP;
  else if (type == "draft-model") result.kind = kDraftModel;
  else throw std::runtime_error("Unsupported self_speculative.type: use ngram-simple, ngram-map-k, ngram-mod, draft-mtp or draft-model.");
  switch (result.kind) {
  case kDraftMTP:
    result.max_tokens = integer(value, "max_tokens", 1, 1, 3);
    break;
  case kDraftModel:
    // draftTokens (specs/orvlet-engine-gguf-speculative-decoding-v153-row-653.md): 1-8, default 3.
    result.max_tokens = integer(value, "max_tokens", 3, 1, 8);
    break;
  case kNgramMod:
    result.max_tokens = integer(value, "max_tokens", 16, 1, 64);
    result.n_match = integer(value, "n_match", 24, 4, 64);
    result.n_min = integer(value, "min_draft_tokens", 0, 0, result.max_tokens);
    break;
  default:
    result.max_tokens = integer(value, "max_tokens", 8, 1, 64);
    result.size_n = integer(value, "size_n", 4, 1, 32);
    result.size_m = integer(value, "size_m", result.max_tokens, 1, 64);
    result.min_hits = integer(value, "min_hits", 1, 1, 16);
    break;
  }
  return result;
}

// One request's proposer. Construct after the target context exists and before its prompt is read;
// destroy before the target context (it frees the MTP head's or the draft model's context it created).
class proposer {
public:
  // `draft_model` (with its flash-attention mode and worker threads) is the attached GGUF draft; it is
  // used only by kDraftModel. `stop` reports cancellation while the draft context catches up.
  proposer(const config &settings, llama_model *model, llama_context *target, llama_flash_attn_type flash, int32_t threads,
    llama_model *draft_model = nullptr, llama_flash_attn_type draft_flash = LLAMA_FLASH_ATTN_TYPE_AUTO,
    int32_t draft_threads = 0, std::function<bool()> stop = {})
    : settings_(settings), target_(target), stop_(std::move(stop)) {
    params_.types = {type(settings.kind)};
    switch (settings.kind) {
    case kNgramSimple: params_.ngram_simple = map(settings); break;
    case kNgramMapK: params_.ngram_map_k = map(settings); break;
    case kNgramMod:
      params_.ngram_mod.n_match = settings.n_match;
      params_.ngram_mod.n_max = settings.max_tokens;
      params_.ngram_mod.n_min = settings.n_min;
      break;
    case kDraftMTP: {
      auto head = llama_context_default_params();
      head.ctx_type = LLAMA_CONTEXT_TYPE_MTP;
      head.ctx_other = target;
      head.n_ctx = llama_n_ctx(target);
      head.n_batch = llama_n_batch(target);
      head.n_ubatch = llama_n_ubatch(target);
      head.n_seq_max = 1;
      head.n_rs_seq = 0;
      head.n_outputs_max = 1;
      head.n_outputs_max_per_seq = 1;
      head.type_k = GGML_TYPE_F16; head.type_v = GGML_TYPE_F16;
      head.n_threads = head.n_threads_batch = threads;
      head.offload_kqv = true; head.op_offload = true;
      head.flash_attn_type = flash;
      head_.reset(llama_init_from_model(model, head));
      if (!head_) throw std::runtime_error("The Metal runtime could not allocate the GGUF MTP head's context.");
      params_.draft.n_max = settings.max_tokens;
      params_.draft.n_min = 0;
      params_.draft.p_min = 0.0f;
      params_.draft.ctx_tgt = target;
      params_.draft.ctx_dft = head_.get();
      break;
    }
    case kDraftModel: {
      // The draft's own context for this request: the target's loaded context and batch, one sequence,
      // a 16-bit cache (specs/orvlet-engine-gguf-speculative-decoding-v153-row-653.md). llama.cpp's
      // draft-simple checks the pair's vocabularies again when it initializes below.
      if (!draft_model) throw std::runtime_error("self_speculative.type draft-model needs a GGUF target loaded with a draft model.");
      auto context = llama_context_default_params();
      context.n_ctx = llama_n_ctx(target);
      context.n_batch = llama_n_batch(target);
      context.n_ubatch = llama_n_ubatch(target);
      context.n_seq_max = 1;
      context.type_k = GGML_TYPE_F16; context.type_v = GGML_TYPE_F16;
      context.n_threads = context.n_threads_batch = draft_threads > 0 ? draft_threads : threads;
      context.offload_kqv = true; context.op_offload = true;
      context.flash_attn_type = draft_flash;
      head_.reset(llama_init_from_model(draft_model, context));
      if (!head_) throw std::runtime_error("The Metal runtime could not allocate the GGUF draft model's context.");
      params_.draft.n_max = settings.max_tokens;
      params_.draft.n_min = 0;
      params_.draft.p_min = 0.0f;
      params_.draft.ctx_tgt = target;
      params_.draft.ctx_dft = head_.get();
      break;
    }
    default: throw std::runtime_error("Unsupported self_speculative.type.");
    }
    try {
      state_ = common_speculative_init(params_, 1);
    } catch (const std::exception &error) {
      throw std::runtime_error(std::string("llama.cpp refused this GGUF speculation pairing: ") + error.what());
    }
    if (!state_) throw std::runtime_error("llama.cpp could not initialize this GGUF self-speculation strategy.");
  }

  ~proposer() {
    // The MTP implementation detaches its sampler from the head's context while it is destroyed.
    common_speculative_free(state_);
    state_ = nullptr;
    if (head_) {
      llama_synchronize(head_.get());
      llama_memory_clear(llama_get_memory(head_.get()), true);
      llama_synchronize(head_.get());
    }
  }

  proposer(const proposer &) = delete;
  proposer &operator=(const proposer &) = delete;

  bool mtp() const { return settings_.kind == kDraftMTP; }
  bool draft_model() const { return settings_.kind == kDraftModel; }
  // Proposal calls of the MTP head or the draft model.
  int32_t head_calls() const { return head_calls_; }

  // Every target batch the MTP head must see (prompt chunks and verification batches), in order.
  // llama.cpp b11860 made common_speculative_process read a common_batch's token mirror; the
  // engine decodes plain llama_batch, so the mirror is rebuilt entry by entry (the upstream
  // implementations read only tokens[k] and never the extended batch behind it).
  void process(const llama_batch &batch) {
    if (batch.n_tokens > 0 && batch.embd)
      throw std::runtime_error("Self-speculation cannot mirror embedding batches on llama.cpp b11860.");
    common_batch mirror;
    mirror.tokens.reserve(batch.n_tokens > 0 ? static_cast<size_t>(batch.n_tokens) : 0);
    for (int32_t k = 0; k < batch.n_tokens; ++k) {
      common_batch::token entry{};
      if (batch.token) entry.id = batch.token[k];
      else entry.id = LLAMA_TOKEN_NULL;
      if (batch.pos) entry.pos[0] = batch.pos[k];
      entry.seq_id = (batch.n_seq_id && batch.seq_id && batch.seq_id[k] && batch.n_seq_id[k] > 0)
        ? batch.seq_id[k][0] : 0;
      if (batch.logits) entry.output = batch.logits[k] != 0;
      mirror.tokens.push_back(std::move(entry));
    }
    if (!common_speculative_process(state_, mirror)) throw std::runtime_error("The GGUF MTP head could not read the target's batch.");
  }

  void begin(const std::vector<llama_token> &prompt) { common_speculative_begin(state_, 0, prompt); }

  // At most `limit` candidates for the position after `last`, which sits at `position`, following the
  // tokens the target context holds (`history`). Empty when the strategy has no proposal.
  const std::vector<llama_token> &draft(const std::vector<llama_token> &history, llama_token last, llama_pos position, int32_t limit) {
    result_.clear();
    if (limit <= 0) return result_;
    // The draft model first holds exactly the target's accepted history; a cancelled catch-up proposes
    // nothing (the target's next step ends the request).
    if (draft_model() && !mirror(history)) return result_;
    auto &request = common_speculative_get_draft_params(state_, 0);
    request.drafting = true;
    request.n_max = limit;
    request.pos0 = position;
    request.id_last = last;
    request.prompt = &history;
    request.result = &result_;
    common_speculative_draft(state_);
    // Only a round that asked for a proposal reports its acceptance: the n-gram implementations keep
    // statistics about their last proposal, which a round without one must not overwrite.
    proposed_ = true;
    if (mtp()) {
      ++head_calls_;
      // The head wrote its own guesses for the draft region; the verification batch rewrites those
      // positions from the target's hidden states.
      if (!llama_memory_seq_rm(llama_get_memory(head_.get()), 0, position, -1))
        throw std::runtime_error("The GGUF MTP head could not clear its draft region.");
    }
    if (draft_model()) {
      ++head_calls_;
      // draft-simple evaluated `last` at `position` and then each proposal it extended from; the
      // final proposal is not evaluated. Record exactly what the draft context now holds.
      const auto top = llama_memory_seq_pos_max(llama_get_memory(head_.get()), 0);
      if (top >= position) {
        const auto extra = static_cast<size_t>(top - position);
        if (extra > result_.size()) throw std::runtime_error("The GGUF draft model's context holds more than its proposals.");
        held_.push_back(last);
        held_.insert(held_.end(), result_.begin(), result_.begin() + static_cast<std::ptrdiff_t>(extra));
      }
    }
    if (static_cast<int32_t>(result_.size()) > limit) result_.resize(static_cast<size_t>(limit));
    return result_;
  }

  // `accepted` proposals of the last round were kept; the target holds `kept` positions.
  void accept(int32_t accepted, llama_pos kept) {
    if (proposed_) common_speculative_accept(state_, 0, static_cast<uint16_t>(std::max(0, accepted)));
    proposed_ = false;
    if (mtp() && !llama_memory_seq_rm(llama_get_memory(head_.get()), 0, kept, -1))
      throw std::runtime_error("The GGUF MTP head could not remove rejected positions.");
    // A draft model's rejected cells are removed when the next round mirrors the target's history.
  }

private:
  // Makes the draft model's context hold exactly `history`: keeps the longest common prefix of what it
  // holds, removes every later cell, and evaluates the missing tokens in batches of the context's size.
  // False when the request was cancelled meanwhile.
  bool mirror(const std::vector<llama_token> &history) {
    auto *memory = llama_get_memory(head_.get());
    size_t common = 0;
    while (common < held_.size() && common < history.size() && held_[common] == history[common]) ++common;
    if (common < held_.size()) {
      if (!llama_memory_seq_rm(memory, 0, static_cast<llama_pos>(common), -1))
        throw std::runtime_error("The GGUF draft model could not remove rejected proposals from its context.");
      held_.resize(common);
    }
    if (common == history.size()) return true;
    const auto capacity = static_cast<size_t>(std::max<uint32_t>(1, llama_n_batch(head_.get())));
    if (!catch_up_ || catch_up_capacity_ < capacity) {
      catch_up_ = std::make_unique<catch_up_batch>(static_cast<int32_t>(capacity));
      catch_up_capacity_ = capacity;
    }
    auto &batch = catch_up_->value;
    for (size_t start = common; start < history.size(); start += capacity) {
      if (stop_ && stop_()) return false;
      const auto count = std::min(capacity, history.size() - start);
      lab_common_batch_clear(batch);
      for (size_t k = 0; k < count; ++k)
        lab_common_batch_add(batch, history[start + k], static_cast<llama_pos>(start + k), {0}, start + k + 1 == history.size());
      if (llama_decode(head_.get(), batch) != 0) throw std::runtime_error("Metal GGUF draft model evaluation failed.");
      held_.insert(held_.end(), history.begin() + static_cast<std::ptrdiff_t>(start),
        history.begin() + static_cast<std::ptrdiff_t>(start + count));
    }
    return true;
  }

  static common_speculative_type type(int32_t kind) {
    switch (kind) {
    case kNgramSimple: return COMMON_SPECULATIVE_TYPE_NGRAM_SIMPLE;
    case kNgramMapK: return COMMON_SPECULATIVE_TYPE_NGRAM_MAP_K;
    case kNgramMod: return COMMON_SPECULATIVE_TYPE_NGRAM_MOD;
    case kDraftMTP: return COMMON_SPECULATIVE_TYPE_DRAFT_MTP;
    case kDraftModel: return COMMON_SPECULATIVE_TYPE_DRAFT_SIMPLE;
    default: return COMMON_SPECULATIVE_TYPE_NONE;
    }
  }

  static common_params_speculative_ngram_map map(const config &settings) {
    common_params_speculative_ngram_map value;
    value.size_n = static_cast<uint16_t>(settings.size_n);
    value.size_m = static_cast<uint16_t>(settings.size_m);
    value.min_hits = static_cast<uint16_t>(settings.min_hits);
    return value;
  }

  // A one-sequence batch for the draft model's catch-up, freed with the proposer.
  struct catch_up_batch {
    llama_batch value;
    explicit catch_up_batch(int32_t capacity) : value(llama_batch_init(capacity, 0, 1)) {}
    ~catch_up_batch() { llama_batch_free(value); }
    catch_up_batch(const catch_up_batch &) = delete;
    catch_up_batch &operator=(const catch_up_batch &) = delete;
  };

  config settings_;
  llama_context *target_;
  std::function<bool()> stop_;
  common_params_speculative params_;
  std::unique_ptr<llama_context, decltype(&llama_free)> head_{nullptr, llama_free};
  common_speculative *state_ = nullptr;
  std::vector<llama_token> result_;
  // The tokens the draft model's context holds, position by position (draft model only).
  std::vector<llama_token> held_;
  std::unique_ptr<catch_up_batch> catch_up_;
  size_t catch_up_capacity_ = 0;
  int32_t head_calls_ = 0;
  bool proposed_ = false;
};

// A one-sequence batch with explicit positions and outputs, freed with its owner.
struct batch {
  llama_batch value;
  explicit batch(int32_t capacity) : value(llama_batch_init(capacity, 0, 1)) {}
  ~batch() { llama_batch_free(value); }
  batch(const batch &) = delete;
  batch &operator=(const batch &) = delete;
};

} // namespace lab_gguf_self_spec
