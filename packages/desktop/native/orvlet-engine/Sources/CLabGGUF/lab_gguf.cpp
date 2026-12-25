// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Philip John Basile. Licensed under the Apache License, Version 2.0.
// Modified for the Orvlet Engine: limits sized for agent clients; the output limit is clamped to
// the context that is left instead of refused; JSON Schema response grammars and token
// log-probabilities (specs/orvlet-engine-structured-output.md); thinking with reasoning control
// and parser diagnostics (specs/orvlet-engine-cache-and-reasoning.md); token utilities and raw
// completions (specs/orvlet-engine-runtime-parity.md).

#include "lab_gguf.h"
#include "lab_gguf_rules.h"
#include "lab_gguf_rules.hpp"
#include "lab_gguf_self_speculation.hpp"
#include "lab_gguf_speculative_row653.hpp"
#include "lab_gguf_control_guard.hpp"
#include "lab_gguf_media_cache.hpp"
#include "lab_gguf_output_guard.hpp"
#include "lab_gguf_reasoning_budget.hpp"
#include "llama.h"
#include "llama-kv-cache.h"  // only in lab_kv_cells below (row 1206)
#include "ggml-metal.h"
#include "ggml-rpc.h"
#include "chat.h"
#include "chat-auto-parser.h"
#include "json-schema-to-grammar.h"
#include "sampling.h"
#include "log.h"
#include "mtmd.h"
#include "mtmd-helper.h"
#include <algorithm>
#include <atomic>
#include <cmath>
#include <chrono>
#include <condition_variable>
#include <deque>
#include <functional>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <limits>
#include <map>
#include <memory>
#include <mutex>
#include <set>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>
#include <libproc.h>
#include <unistd.h>
#ifdef __APPLE__
#include <sys/sysctl.h>
#endif

struct lab_gguf_control {
  std::atomic<bool> cancelled{false}; std::atomic<bool> end_reasoning{false};
  lab_gguf_progress progress = nullptr; void *progress_user = nullptr;
};
static int32_t default_threads() {
#ifdef __APPLE__
  int32_t perf_cores = 0;
  size_t size = sizeof(perf_cores);
  if (sysctlbyname("hw.perflevel0.physicalcpu", &perf_cores, &size, nullptr, 0) == 0 && perf_cores > 0) {
    return std::clamp(perf_cores, 1, 16);
  }
#endif
  return static_cast<int32_t>(std::max(1u, std::min(8u, std::thread::hardware_concurrency())));
}
struct lab_gguf_batcher;
struct lab_gguf_model {
  llama_model *value = nullptr; common_chat_templates_ptr templates; common_chat_templates_ptr tool_templates;
  std::mutex kv_bytes_mutex;
  std::map<llama_context *, uint64_t> context_bytes;
  uint64_t resident_kv_bytes = 0, peak_kv_bytes = 0;

  llama_context *new_context(llama_context_params params) {
    std::unique_ptr<llama_context, decltype(&llama_free)> ctx(llama_init_from_model(value, params), llama_free);
    if (!ctx) return nullptr;
    uint64_t bytes = 0;
    if (auto *memory = llama_get_memory(ctx.get())) {
      for (const auto &entry : memory->memory_breakdown()) bytes += entry.second;
    }
    std::lock_guard<std::mutex> lock(kv_bytes_mutex);
    context_bytes.emplace(ctx.get(), bytes);
    resident_kv_bytes += bytes;
    peak_kv_bytes = std::max(peak_kv_bytes, resident_kv_bytes);
    return ctx.release();
  }

  void free_context(llama_context *ctx) {
    {
      std::lock_guard<std::mutex> lock(kv_bytes_mutex);
      auto found = context_bytes.find(ctx);
      if (found != context_bytes.end()) {
        resident_kv_bytes -= found->second;
        context_bytes.erase(found);
      }
    }
    llama_free(ctx);
  }
  // Continuous batching (specs/orvlet-engine-serving.md), when the model was loaded with slots.
  lab_gguf_batcher *batcher = nullptr;
  // Flash attention for this model's contexts (specs/orvlet-engine-runtime-parity.md, "Flash
  // attention"): llama_flash_attn_type, AUTO unless the load chose on or off.
  llama_flash_attn_type flash_attn = LLAMA_FLASH_ATTN_TYPE_AUTO;
  // GGUF performance controls (specs/orvlet-engine-gguf-performance-and-adaptive-draft.md): worker
  // threads of every context, and the repeating layers the load placed on Metal.
  int32_t threads = default_threads();
  int32_t offloaded_layers = 0;
  // Device topology (specs/orvlet-engine-gguf-device-topology-v153-row-1275.md): decoder layers whose
  // weights the load placed on CPU buffers, and the host and Metal weight buffer bytes it reported.
  int32_t cpu_layers = 0;
  uint64_t host_weight_bytes = 0;
  uint64_t metal_weight_bytes = 0;
  // Cluster placement (row 502): JSON as lab_gguf_cluster_placement reports it; empty when local.
  std::string cluster_placement;
  // SSD-backed routed-expert streaming (row 1974): device-cache bytes every request context keeps for
  // the experts that stay in their host-mapped file; 0 keeps llama.cpp's default (no expert cache).
  size_t moe_cache_bytes = 0;
  // Layer-major prefill groups (row 2289): a streamed load runs its whole prefill chunk as one
  // micro-batch unless this is turned off; a resident load can ask for it too.
  bool grouped_prefill = false;
  // llama-server's `-b` / `-ub` batch and micro-batch sizes (row 2173 and
  // specs/vision-ocr-preset-and-gguf-batching.md), 0 for the engine default.
  int32_t batch_tokens = 0;
  int32_t micro_batch_tokens = 0;
  // Resolved KV-cache quantization bits (0 = F16 default, 8 = Q8_0, 4 = Q4_0).
  int32_t kv_type_k = 0;
  int32_t kv_type_v = 0;
  // The checkpoint's own MTP (nextn) layers loaded with it (specs/orvlet-engine-mtp-speculation.md).
  int32_t mtp_layers = 0;
  // The attached GGUF draft model (specs/orvlet-engine-gguf-speculative-decoding-v153-row-653.md). Not
  // owned: the Swift owner keeps it alive while it is attached and changes it only between requests.
  lab_gguf_model *draft = nullptr;
  // Attached mmproj multimodal vision projector for chat vision turns (llama.cpp v1.0.0 mtmd).
  // Freed before llama_model_free(value) because mtmd_context references text_model.
  std::unique_ptr<mtmd_context, decltype(&mtmd_free)> vision_encoder{nullptr, mtmd_free};
  // Guards non-thread-safe mtmd_encode_chunk / mtmd_helper_eval_chunk_single calls on vision_encoder.
  std::mutex media_mutex;
  // The rolling prompt cache (specs/orvlet-engine-context-shift.md): the context of the last
  // one-at-a-time request, the tokens its cells hold, its partition and size. Turns are serialized by
  // the Swift owner, but a cache clear may arrive while a turn runs: `kept_mutex` guards these fields,
  // and every clear advances `kept_epoch` so a turn that started earlier does not keep its context.
  std::mutex kept_mutex;
  uint64_t kept_epoch = 0;
  llama_context *kept = nullptr;
  std::vector<llama_token> kept_tokens;
  std::vector<lab_media_span> kept_media_spans;
  llama_pos kept_total_pos = 0;
  llama_pos kept_pos_max = -1;
  std::string kept_partition;
  // Control-token spellings for the chat prompt guard (row 1694), built on first use.
  std::once_flag control_once;
  lab_control_spellings control;
  uint32_t kept_n_ctx = 0;
  int32_t kept_n_batch = 0;
  uint32_t kept_n_ubatch = 0;
  // Recurrent-state rollback snapshots the kept context was created with (self-speculation on a
  // hybrid model); a context is reused only by a turn that creates the same kind.
  uint32_t kept_n_rs_seq = 0;
  // Bounded multi-partition in-memory warm KV session pool (specs/orvlet-engine-context-shift.md):
  // when another partition arrives (e.g. title generation, memory extraction, subagent, or a second
  // conversation), the active context's populated sequence state is stashed here instead of being
  // discarded, and restored when that partition returns. Zeroed and cleared on wipe/release.
  struct WarmSlot {
    std::string partition;
    uint32_t n_ctx = 0;
    int32_t n_batch = 0;
    uint32_t n_ubatch = 0;
    uint32_t n_rs_seq = 0;
    std::vector<llama_token> tokens;
    std::vector<lab_media_span> media_spans;
    llama_pos total_pos = 0;
    llama_pos pos_max = -1;
    std::vector<uint8_t> state;
    uint64_t last_used = 0;
  };
  static constexpr size_t kMaxWarmSlots = 4;
  static constexpr size_t kMaxWarmBytes = 256ULL * 1024 * 1024;
  std::vector<WarmSlot> warm_slots;
  size_t warm_slots_bytes = 0;
  uint64_t warm_clock = 0;
  // Whether the last release cleared a kept context's data buffers (specs/orvlet-engine-cache-and-
  // reasoning.md, "Session wipe"): -1 nothing was kept, 1 cleared and no cell remains, 0 not proved.
  int32_t last_release_zeroed = -1;
  static void zero_warm_slot(WarmSlot &slot) {
    if (!slot.state.empty()) {
      volatile uint8_t *ptr = slot.state.data();
      for (size_t i = 0; i < slot.state.size(); ++i) ptr[i] = 0;
      slot.state.clear();
    }
    slot.tokens.clear();
    slot.media_spans.clear();
    slot.total_pos = 0;
    slot.pos_max = -1;
    slot.n_ubatch = 0;
  }
  void clear_warm_slots() {
    for (auto &slot : warm_slots) zero_warm_slot(slot);
    warm_slots.clear();
    warm_slots.shrink_to_fit();
    warm_slots_bytes = 0;
  }
  size_t trim_warm_slots(size_t keep_slots, int32_t *evicted_slots) {
    if (evicted_slots) *evicted_slots = 0;
    if (warm_slots.size() <= keep_slots) return 0;
    size_t freed_bytes = 0;
    int32_t evicted = 0;
    if (keep_slots == 0) {
      for (auto &slot : warm_slots) {
        freed_bytes += slot.state.size();
        zero_warm_slot(slot);
        ++evicted;
      }
      warm_slots.clear();
      warm_slots.shrink_to_fit();
      warm_slots_bytes = 0;
    } else {
      while (warm_slots.size() > keep_slots) {
        auto oldest = std::min_element(warm_slots.begin(), warm_slots.end(),
          [](const WarmSlot &a, const WarmSlot &b) { return a.last_used < b.last_used; });
        const size_t bytes = oldest->state.size();
        freed_bytes += bytes;
        warm_slots_bytes = warm_slots_bytes >= bytes ? (warm_slots_bytes - bytes) : 0;
        zero_warm_slot(*oldest);
        warm_slots.erase(oldest);
        ++evicted;
      }
    }
    if (evicted_slots) *evicted_slots = evicted;
    return freed_bytes;
  }
  void reset_kept_metadata() {
    kept = nullptr; kept_tokens.clear(); kept_media_spans.clear(); kept_total_pos = 0; kept_pos_max = -1;
    kept_partition.clear(); kept_n_ctx = 0; kept_n_batch = 0; kept_n_ubatch = 0; kept_n_rs_seq = 0;
  }
  void release_kept_context_only() {
    last_release_zeroed = -1;
    if (kept) {
      llama_synchronize(kept);
      // Zero the key/value buffers before the context's memory goes back to the allocator.
      auto *memory = llama_get_memory(kept);
      llama_memory_clear(memory, true);
      llama_synchronize(kept);
      last_release_zeroed = llama_memory_seq_pos_max(memory, 0) < 0 ? 1 : 0;
      free_context(kept);
    }
    reset_kept_metadata();
  }
  void stash_kept_to_warm_slots() {
    if (!kept || kept_tokens.empty() || kept_partition.empty()) return;
    llama_synchronize(kept);
    const size_t state_size = llama_state_seq_get_size(kept, 0);
    if (state_size == 0 || state_size > kMaxWarmBytes) return;
    // Drop any stale slot for the same partition first.
    for (auto it = warm_slots.begin(); it != warm_slots.end();) {
      if (it->partition == kept_partition) {
        warm_slots_bytes -= it->state.size();
        zero_warm_slot(*it);
        it = warm_slots.erase(it);
      } else {
        ++it;
      }
    }
    // Evict least-recently-used warm slots to stay within the slot and byte caps.
    while (!warm_slots.empty() && (warm_slots.size() >= kMaxWarmSlots || warm_slots_bytes + state_size > kMaxWarmBytes)) {
      auto oldest = std::min_element(warm_slots.begin(), warm_slots.end(),
        [](const WarmSlot &a, const WarmSlot &b) { return a.last_used < b.last_used; });
      warm_slots_bytes -= oldest->state.size();
      zero_warm_slot(*oldest);
      warm_slots.erase(oldest);
    }
    std::vector<uint8_t> buffer;
    try { buffer.resize(state_size); } catch (...) { return; }
    const size_t written = llama_state_seq_get_data(kept, buffer.data(), buffer.size(), 0);
    if (written != state_size) {
      volatile uint8_t *ptr = buffer.data();
      for (size_t i = 0; i < buffer.size(); ++i) ptr[i] = 0;
      return;
    }
    WarmSlot slot;
    slot.partition = kept_partition;
    slot.n_ctx = kept_n_ctx;
    slot.n_batch = kept_n_batch;
    slot.n_ubatch = kept_n_ubatch;
    slot.n_rs_seq = kept_n_rs_seq;
    slot.tokens = kept_tokens;
    slot.media_spans = kept_media_spans;
    slot.total_pos = kept_total_pos > 0 ? kept_total_pos : static_cast<llama_pos>(kept_tokens.size());
    slot.pos_max = kept_pos_max;
    slot.state = std::move(buffer);
    slot.last_used = ++warm_clock;
    warm_slots_bytes += state_size;
    warm_slots.push_back(std::move(slot));
  }
  bool take_warm_slot(const std::string &partition, uint32_t n_ctx, int32_t n_batch, uint32_t n_rs_seq, WarmSlot &out) {
    for (auto it = warm_slots.begin(); it != warm_slots.end(); ++it) {
      if (it->partition != partition) continue;
      warm_slots_bytes -= it->state.size();
      const bool matches = it->n_ctx == n_ctx && it->n_batch == n_batch && it->n_rs_seq == n_rs_seq
        && !it->state.empty() && !it->tokens.empty();
      if (matches) {
        out = std::move(*it);
        warm_slots.erase(it);
        return true;
      }
      zero_warm_slot(*it);
      warm_slots.erase(it);
      return false;
    }
    return false;
  }
  int32_t release_partition(const std::string &partition, int32_t *zeroed) {
    int32_t removed_tokens = 0;
    bool removed_warm = false;
    for (auto it = warm_slots.begin(); it != warm_slots.end();) {
      if (it->partition == partition) {
        removed_tokens += static_cast<int32_t>(it->tokens.size());
        warm_slots_bytes -= it->state.size();
        zero_warm_slot(*it);
        it = warm_slots.erase(it);
        removed_warm = true;
      } else {
        ++it;
      }
    }
    int32_t ctx_zeroed = -1;
    if (kept && kept_partition == partition) {
      removed_tokens += static_cast<int32_t>(kept_tokens.size());
      release_kept_context_only();
      ctx_zeroed = last_release_zeroed;
    }
    if (zeroed) {
      if (ctx_zeroed >= 0) *zeroed = ctx_zeroed;
      else *zeroed = removed_warm ? 1 : -1;
    }
    return removed_tokens;
  }
  // Native live GGUF LoRA adapters (specs/orvlet-engine-lora-adapters.md).
  static constexpr size_t kMaxLoraAdapters = 4;
  struct LoadedLora {
    std::string path;
    llama_adapter_lora *handle = nullptr;
  };
  struct ActiveLora {
    std::string path;
    llama_adapter_lora *handle = nullptr;
    float scale = 1.0f;
  };
  std::mutex lora_mutex;
  std::vector<LoadedLora> loaded_loras;
  std::vector<ActiveLora> active_loras;

  void free_loaded_loras() {
    std::lock_guard<std::mutex> lock(lora_mutex);
    active_loras.clear();
    for (auto &entry : loaded_loras) {
      if (entry.handle) llama_adapter_lora_free(entry.handle);
    }
    loaded_loras.clear();
  }
  void release_kept() {
    const bool had_warm = !warm_slots.empty();
    release_kept_context_only();
    clear_warm_slots();
    if (last_release_zeroed < 0 && had_warm) last_release_zeroed = 1;
  }
};

struct lab_context_deleter {
  lab_gguf_model *owner;
  void operator()(llama_context *ctx) const { owner->free_context(ctx); }
};
using lab_owned_context = std::unique_ptr<llama_context, lab_context_deleter>;

bool lab_gguf_supports_kv_value_mode(int32_t bits, bool turbo_quant) {
  // TQ1_0/TQ2_0 in this ggml revision are ternary weight blocks. Its attention kernels
  // accept F16, Q8_0 and Q4_0 values and have no rotated 3/4-bit centroid cache type.
  return !turbo_quant && (bits == 16 || bits == 8 || bits == 4);
}

void lab_gguf_kv_bytes(lab_gguf_model *model, uint64_t *resident, uint64_t *peak) {
  if (!model) { *resident = 0; *peak = 0; return; }
  std::lock_guard<std::mutex> lock(model->kv_bytes_mutex);
  *resident = model->resident_kv_bytes;
  *peak = model->peak_kv_bytes;
}
static void apply_active_loras(lab_gguf_model *owner, llama_context *ctx) {
  if (!owner || !ctx) return;
  std::vector<llama_adapter_lora *> handles;
  std::vector<float> scales;
  {
    std::lock_guard<std::mutex> lock(owner->lora_mutex);
    handles.reserve(owner->active_loras.size());
    scales.reserve(owner->active_loras.size());
    for (const auto &entry : owner->active_loras) {
      if (entry.handle && entry.scale != 0.0f) {
        handles.push_back(entry.handle);
        scales.push_back(entry.scale);
      }
    }
  }
  if (handles.empty()) {
    llama_set_adapters_lora(ctx, nullptr, 0, nullptr);
  } else {
    llama_set_adapters_lora(ctx, handles.data(), handles.size(), scales.data());
  }
}
static const common_chat_templates *chat_templates(const lab_gguf_model *owner, bool tools) {
  return tools && owner->tool_templates ? owner->tool_templates.get() : owner->templates.get();
}
uint64_t lab_process_memory(int32_t pid) {
  struct rusage_info_v2 usage{};
  return proc_pid_rusage(pid, RUSAGE_INFO_V2, reinterpret_cast<rusage_info_t *>(&usage)) == 0 ? usage.ri_phys_footprint : 0;
}
struct lab_gguf_audio {
  std::unique_ptr<lab_gguf_model, decltype(&lab_gguf_free)> decoder{nullptr, lab_gguf_free};
  std::unique_ptr<mtmd_context, decltype(&mtmd_free)> encoder{nullptr, mtmd_free};
};
// Task-specific GGUF vision model (row 2459): a decoder with its mmproj projector, answering one image
// question per call. Same shape as the speech owner; no chat or tool capability.
struct lab_gguf_vision {
  std::unique_ptr<lab_gguf_model, decltype(&lab_gguf_free)> decoder{nullptr, lab_gguf_free};
  std::unique_ptr<mtmd_context, decltype(&mtmd_free)> encoder{nullptr, mtmd_free};
};
static std::once_flag initialization;
// Weight buffer bytes of the load running on this thread (row 1275). llama.cpp reports each buffer
// it allocates as "<name> model buffer size = <MiB> MiB" at info level; no other info text is kept.
struct weight_placement {
  uint64_t host = 0; uint64_t metal = 0;
  // Row 502: every buffer by name, and llama.cpp's per-layer device assignment (debug level).
  std::map<std::string, uint64_t> buffers;
  std::vector<std::pair<int32_t, std::string>> layers;
};
static thread_local weight_placement *placement_sink = nullptr;
// The pinned RPC backend names its buffer types and devices "RPC<n>[host:port]" (ggml-rpc.cpp).
static bool rpc_buffer_name(const std::string &name) {
  if (name.size() < 6 || name.rfind("RPC", 0) != 0 || name.back() != ']') return false;
  size_t index = 3;
  while (index < name.size() && name[index] >= '0' && name[index] <= '9') ++index;
  return index > 3 && index < name.size() && name[index] == '[';
}
static bool rpc_buffer_for_endpoint(const std::string &name, const std::string &endpoint) {
  const std::string suffix = "[" + endpoint + "]";
  return rpc_buffer_name(name) && name.size() > suffix.size()
    && name.compare(name.size() - suffix.size(), suffix.size(), suffix) == 0;
}
static void forward_log(ggml_log_level level, const char *text, void *) {
  if (!text) return;
  if ((level == GGML_LOG_LEVEL_WARN || level == GGML_LOG_LEVEL_ERROR)) { std::fputs(text, stderr); return; }
  // Row 2484: the routed-expert cache reports its hits, misses and hit rate when the model is freed. Keep that one
  // INFO line visible (the Engine log tail shows it) instead of dropping every INFO line the loader emits.
  if (level == GGML_LOG_LEVEL_INFO && std::strstr(text, "llama_moe_cache:") != nullptr) { std::fputs(text, stderr); return; }
  if (level == GGML_LOG_LEVEL_DEBUG && placement_sink) {
    static const char assigned[] = "load_tensors: layer ";
    if (std::strncmp(text, assigned, sizeof(assigned) - 1) == 0) {
      const char *cursor = text + sizeof(assigned) - 1;
      char *end = nullptr;
      const long layer = std::strtol(cursor, &end, 10);
      static const char device_marker[] = " assigned to device ";
      const char *device = end ? std::strstr(end, device_marker) : nullptr;
      if (device && layer >= 0 && layer < 4096) {
        const char *name = device + sizeof(device_marker) - 1;
        const char *stop = name;
        while (*stop && *stop != ',' && *stop != '\n') ++stop;
        placement_sink->layers.emplace_back(static_cast<int32_t>(layer), std::string(name, stop));
      }
    }
    return;
  }
  if (level != GGML_LOG_LEVEL_INFO || !placement_sink) return;
  static const char marker[] = " model buffer size = ";
  const char *found = std::strstr(text, marker);
  if (!found) return;
  const char *end = found;
  while (end > text && end[-1] == ' ') --end;
  const char *start = end;
  while (start > text && start[-1] != ' ') --start;
  const std::string name(start, end);
  const double mib = std::strtod(found + sizeof(marker) - 1, nullptr);
  if (!(mib >= 0) || mib > 1.0e9) return;
  const auto bytes = static_cast<uint64_t>(mib * 1024.0 * 1024.0 + 0.5);
  placement_sink->buffers[name] += bytes;
  if (rpc_buffer_name(name)) return;
  (name.rfind("MTL", 0) == 0 ? placement_sink->metal : placement_sink->host) += bytes;
}
// The backends this executable links, registered once: Metal, CPU and the RPC client. No plugin
// search paths. Shared by model loads and the cluster worker (row 502).
static void initialize_backends() {
  std::call_once(initialization, [] {
    // The common parser logs raw model output even at warning level. Errors
    // still reach the caller through the bounded C ABI; never write private
    // conversation contents into the global common-library log.
    common_log_set_verbosity_thold(-1);
    llama_log_set(forward_log, nullptr);
    mtmd_helper_log_set(forward_log, nullptr);
    llama_backend_init();
  });
}
static ggml_backend_dev_t metal_device() {
  auto backend = ggml_backend_metal_reg();
  auto device = backend && ggml_backend_reg_dev_count(backend) ? ggml_backend_reg_dev_get(backend, 0) : nullptr;
  return device && ggml_backend_dev_type(device) == GGML_BACKEND_DEVICE_TYPE_GPU ? device : nullptr;
}
static bool loopback_endpoint(const char *endpoint) {
  return endpoint && std::strncmp(endpoint, "127.0.0.1:", 10) == 0 && std::strlen(endpoint) <= 21 && std::strlen(endpoint) > 10
    && std::all_of(endpoint + 10, endpoint + std::strlen(endpoint), [](char c) { return c >= '0' && c <= '9'; });
}
bool lab_gguf_metal_device_memory(uint64_t *free_bytes, uint64_t *total_bytes) {
  initialize_backends();
  auto device = metal_device();
  if (!device) return false;
  size_t free_value = 0, total_value = 0;
  ggml_backend_dev_memory(device, &free_value, &total_value);
  if (free_bytes) *free_bytes = free_value;
  if (total_bytes) *total_bytes = total_value;
  return total_value > 0;
}
bool lab_gguf_metal_capabilities(bool *supports_apple10, bool *supports_metal4,
  bool *tensor_api_enabled, char *description, size_t description_size) {
  struct CachedMetalCaps {
    bool available = false;
    bool apple10 = false;
    bool metal4 = false;
    std::string desc;
  };
  static CachedMetalCaps cached;
  static std::once_flag probed;
  std::call_once(probed, [] {
    initialize_backends();
    auto device = metal_device();
    if (!device) return;
    if (const char *d = ggml_backend_dev_description(device)) {
      cached.desc = d;
    }
    ggml_backend_t backend = ggml_backend_metal_init();
    if (!backend) return;
    cached.available = true;
    // ggml_metal_supports_family adds (MTLGPUFamilyApple1 - 1) = 1000 to `family`:
    // family 10 -> MTLGPUFamilyApple10 (1010); family 4002 -> MTLGPUFamilyMetal4 (5002).
    cached.apple10 = ggml_backend_metal_supports_family(backend, 10);
    cached.metal4 = ggml_backend_metal_supports_family(backend, 4002);
    ggml_backend_free(backend);
  });
  if (!cached.available) {
    if (supports_apple10) *supports_apple10 = false;
    if (supports_metal4) *supports_metal4 = false;
    if (tensor_api_enabled) *tensor_api_enabled = false;
    if (description && description_size > 0) description[0] = '\0';
    return false;
  }
  const bool tensor_disabled = std::getenv("GGML_METAL_TENSOR_DISABLE") != nullptr;
  const bool tensor_forced = std::getenv("GGML_METAL_TENSOR_ENABLE") != nullptr;
  const bool tensor_chip_admitted =
      cached.desc.find("M5") != std::string::npos ||
      cached.desc.find("M6") != std::string::npos ||
      cached.desc.find("A19") != std::string::npos ||
      cached.desc.find("A20") != std::string::npos;
  const bool tensor_enabled = cached.metal4 && !tensor_disabled && (tensor_forced || tensor_chip_admitted);
  if (supports_apple10) *supports_apple10 = cached.apple10;
  if (supports_metal4) *supports_metal4 = cached.metal4;
  if (tensor_api_enabled) *tensor_api_enabled = tensor_enabled;
  if (description && description_size > 0) {
    std::snprintf(description, description_size, "%s", cached.desc.c_str());
  }
  return true;
}
bool lab_gguf_rpc_device_memory(const char *endpoint, uint64_t *free_bytes, uint64_t *total_bytes) {
  if (!loopback_endpoint(endpoint)) return false;
  initialize_backends();
  size_t free_value = 0, total_value = 0;
  ggml_backend_rpc_get_device_memory(endpoint, 0, &free_value, &total_value);
  if (free_bytes) *free_bytes = free_value;
  if (total_bytes) *total_bytes = total_value;
  return total_value > 0;
}
int32_t lab_gguf_rpc_serve(const char *endpoint, int32_t threads) {
  if (!loopback_endpoint(endpoint)) return 1;
  initialize_backends();
  auto device = metal_device();
  if (!device) return 2;
  ggml_backend_dev_t devices[] = {device};
  ggml_backend_rpc_start_server(endpoint, nullptr, threads > 0 ? static_cast<size_t>(threads) : 4, 1, devices);
  return 3;
}
static std::string json_string(const std::string &value) {
  std::string out = "\"";
  for (unsigned char c : value) {
    if (c == '"' || c == '\\') { out += '\\'; out += static_cast<char>(c); }
    else if (c < 0x20) out += ' ';
    else out += static_cast<char>(c);
  }
  return out + "\"";
}
static void fail(char *out, size_t size, const char *message) {
  if (out && size) std::snprintf(out, size, "%s", message);
}
static bool cancelled(lab_gguf_control *c) { return c && c->cancelled.load(); }
// Context shift keeps the system prompt and tools by default (specs/orvlet-engine-context-shift.md);
// when they leave no room, the request fails with this instead of dropping them.
static const char *kKeepFills = "The system prompt and tools fill this GGUF model's context, so context shift cannot keep them. Load the model with a longer context, or shorten the system prompt or tools.";
static constexpr int32_t kShiftRoom = 64;
// Continuous batching with chunked prefill for GGUF (specs/orvlet-engine-serving.md), added for the
// Orvlet Engine. One context holds every running request as its own sequence in llama.cpp's unified
// key/value cell pool. Each step is one llama_decode over one new token per generating request plus
// prompt chunks of the others (decoding tokens first, at most kBatch tokens). Sampling, stops and
// callbacks stay each request's own: the worker thread calls the request's step while the request's
// thread waits in run().
// The only use of llama.cpp internals (specs/orvlet-engine-gguf-kv-pages-row-1206.md, "Reporting"):
// llama.h has no cell metadata, so the page pool reads llama_kv_cache's cells (and, for the tests-only
// page-in check below, its sequence-state format) in this block and nowhere else.
// The two internal headers are pinned by exact SHA-256 in prepare-orvlet-engine-swift.mjs (llama.cpp
// e50c254a22c590c9d2a60db86690d48d42497e2b, 2026-11-21); the build fails when they differ.
struct lab_kv_cells {
  bool plain = false;  // the context's memory is one plain key/value cache
  uint32_t size = 0, used = 0, span = 0, holes = 0, shared = 0, pages = 0;
};
static lab_kv_cells lab_kv_cells_read(llama_context *context, bool scan, uint32_t page_tokens) {
  lab_kv_cells value;
  const auto *cache = dynamic_cast<const llama_kv_cache *>(llama_get_memory(context));
  if (!cache) return value;
  const auto &cells = cache->get_cells(0);
  value.plain = true; value.size = cells.size(); value.used = cells.get_used(); value.span = cells.used_max_p1();
  if (!scan) return value;
  for (uint32_t page = 0; page < value.span; page += page_tokens) {
    bool any = false;
    for (uint32_t i = page; i < std::min(value.span, page + page_tokens); ++i) {
      if (cells.is_empty(i)) { ++value.holes; continue; }
      any = true;
      if (cells.seq_count(i) > 1) ++value.shared;
    }
    if (any) ++value.pages;
  }
  return value;
}
// Tests only (page-in check): one request's saved cells as position -> its bytes (cell extension,
// then every layer's key row, then every layer's value row), parsed from llama.cpp's sequence state
// for one plain key/value cache. The copy also names the cell's sequence and lists cells in cell
// order; a page-in may use another slot and other cells, so those are not compared. False when the
// copy is not in the format of the pinned revision.
static bool lab_kv_cells_by_position(llama_context *context, const std::vector<uint8_t> &copy,
    std::map<llama_pos, std::string> &cells) {
  const auto *cache = dynamic_cast<const llama_kv_cache *>(llama_get_memory(context));
  if (!cache) return false;
  const size_t ext = cache->has_cell_ext() ? sizeof(llama_kv_cell_ext) : 0;
  size_t at = 0;
  auto take = [&](void *out, size_t size) {
    if (at + size > copy.size()) return false;
    if (out) std::memcpy(out, copy.data() + at, size);
    at += size;
    return true;
  };
  // llama_state_seq_get_data's header: a magic number and the sequence the copy was taken from.
  uint32_t magic = 0; int32_t source = 0;
  if (!take(&magic, 4) || magic != 0xaf143cd8 || !take(&source, 4)) return false;
  uint32_t streams = 0;
  if (!take(&streams, 4)) return false;
  for (uint32_t s = 0; s < streams; ++s) {
    uint32_t count = 0;
    if (!take(&count, 4)) return false;
    if (count == 0) continue;
    std::vector<llama_pos> positions(count);
    std::vector<std::string> rows(count);
    for (uint32_t i = 0; i < count; ++i) {
      uint32_t ids = 0;
      if (!take(&positions[i], 4) || !take(&ids, 4) || ids != 1) return false;
      if (ext) { rows[i].assign(reinterpret_cast<const char *>(copy.data() + at), std::min(ext, copy.size() - at)); if (!take(nullptr, ext)) return false; }
      if (!take(nullptr, 4 * ids)) return false;
    }
    uint32_t transposed = 0, layers = 0;
    if (!take(&transposed, 4) || !take(&layers, 4)) return false;
    auto rows_of = [&](uint64_t size) {
      for (uint32_t i = 0; i < count; ++i) {
        if (at + size > copy.size()) return false;
        rows[i].append(reinterpret_cast<const char *>(copy.data() + at), size);
        at += size;
      }
      return true;
    };
    for (uint32_t l = 0; l < layers; ++l) {
      int32_t type = 0; uint64_t row = 0;
      if (!take(&type, 4) || !take(&row, 8) || !rows_of(row)) return false;
    }
    for (uint32_t l = 0; l < layers; ++l) {
      int32_t type = 0;
      if (!take(&type, 4)) return false;
      if (!transposed) {
        uint64_t row = 0;
        if (!take(&row, 8) || !rows_of(row)) return false;
      } else {
        uint32_t element = 0, width = 0;
        if (!take(&element, 4) || !take(&width, 4)) return false;
        for (uint32_t j = 0; j < width; ++j) if (!rows_of(element)) return false;
      }
    }
    for (uint32_t i = 0; i < count; ++i) if (!cells.emplace(positions[i], std::move(rows[i])).second) return false;
  }
  return at == copy.size();
}
struct lab_gguf_batch_job {
  std::vector<llama_token> ids;
  lab_gguf_control *control = nullptr;
  std::function<int(llama_context *, int32_t, llama_token &)> step;
  // The caller's cache partition: cells are shared only between requests of the same one.
  std::string partition;
  int32_t seq = -1, written = 0, shared = 0, starved = 0;
  // Prompt tokens this request may take per step (its prefill chunk, at most kBatch).
  int32_t chunk_limit = 512;
  // Context shift (specs/orvlet-engine-context-shift.md): on for this request, the tokens never
  // discarded, and what the shifts did.
  bool shift = false, keep_guard = false;
  int32_t keep = 0, shifts = 0, discarded = 0;
  bool generating = false;
  llama_token next = 0;
  int status = 0;
  std::string error;
  bool done = false;
  // The key/value page pool (specs/orvlet-engine-gguf-kv-pages-row-1206.md): admission order (the most
  // recent is paged out first) and, while paged out, this request's own copy of its cells.
  uint64_t order = 0;
  bool paged = false;
  std::vector<uint8_t> saved;
};
struct lab_gguf_batcher {
  static constexpr int kContinue = 100, kLength = 101;
  static constexpr int32_t kBatch = 512;
  static constexpr int32_t kMinimumShared = 32;
  static constexpr int32_t kStarvedSteps = 4;
  // Tests only (lab_gguf_batching_fail_partition): the next decode holding a request of this
  // partition fails as if llama.cpp had refused it. Touched by the worker and under `mutex`.
  std::string fail_partition;
  std::string injecting;  // the worker's copy of fail_partition
  uint32_t per_seq = 0;
  int32_t slots = 0;
  bool share_prefixes = false;
  llama_context *context = nullptr;
  std::mutex mutex;
  std::condition_variable wake, finished;
  std::deque<lab_gguf_batch_job *> pending;
  std::vector<lab_gguf_batch_job *> active;
  bool stopping = false;
  std::thread worker;
  std::atomic<int32_t> peak{0};
  std::atomic<uint64_t> steps{0}, shared_steps{0}, shared_tokens{0};
  // The key/value page pool (specs/orvlet-engine-gguf-kv-pages-row-1206.md). `pool` cells hold every
  // running request's tokens; below `slots × per_seq` a request may be paged out. `plain`: the
  // context's memory is one plain key/value cache, whose cell metadata lab_kv_cells_read reports.
  static constexpr uint32_t kPageTokens = 16;
  uint32_t pool = 0;
  bool paging = false;
  bool plain = false;
  uint64_t admissions = 0;
  // Tests only (lab_gguf_batching_verify_pages): each page-in reads the restored cells back and
  // compares them with the copy byte for byte.
  std::atomic<bool> verify_pages{false};
  std::string verify_detail;  // under `mutex`: why the last page-in check failed
  std::vector<lab_gguf_batch_job *> paged_out;  // worker only; its size is mirrored under `mutex`
  struct PoolStats {
    uint32_t cells = 0, used = 0, shared = 0, span = 0, holes = 0, pages = 0, peak_used = 0, waiting = 0;
    uint64_t paged_out = 0, paged_in = 0, paged_out_bytes = 0, verified = 0, mismatched = 0;
  } pool_stats;  // under `mutex`

  lab_gguf_model *owner = nullptr;

  ~lab_gguf_batcher() {
    { std::lock_guard<std::mutex> lock(mutex); stopping = true; }
    wake.notify_all();
    if (worker.joinable()) worker.join();
    if (context) { llama_synchronize(context); owner->free_context(context); }
  }

  /// Clears batched KV memory and updates LoRA adapters while no batched jobs are running or queued.
  bool apply_loras_when_idle(const std::vector<llama_adapter_lora *> &handles, const std::vector<float> &scales) {
    std::lock_guard<std::mutex> lock(mutex);
    if (stopping || !context || !pending.empty() || pool_stats.waiting > 0) return false;
    for (auto *job : active) if (job != nullptr) return false;
    llama_synchronize(context);
    if (auto *memory = llama_get_memory(context)) llama_memory_clear(memory, true);
    llama_synchronize(context);
    if (handles.empty()) {
      llama_set_adapters_lora(context, nullptr, 0, nullptr);
    } else {
      std::vector<llama_adapter_lora *> ptrs = handles;
      std::vector<float> sc = scales;
      llama_set_adapters_lora(context, ptrs.data(), ptrs.size(), sc.data());
    }
    return true;
  }

  /// Queues a request and waits until the worker finished it; returns its status.
  int run(lab_gguf_batch_job &job) {
    std::unique_lock<std::mutex> lock(mutex);
    if (stopping) { job.error = "The GGUF model is unloading."; return -1; }
    pending.push_back(&job);
    wake.notify_all();
    finished.wait(lock, [&] { return job.done; });
    return job.status;
  }

  void progress(lab_gguf_batch_job *job) {
    if (job->control && job->control->progress)
      job->control->progress(job->written, static_cast<int32_t>(job->ids.size()), job->control->progress_user);
  }

  /// Ends a request (worker thread only): its cells are given back and its thread wakes.
  void complete(lab_gguf_batch_job *job, int status, const char *message = nullptr) {
    if (job->seq >= 0) llama_memory_seq_rm(llama_get_memory(context), job->seq, -1, -1);
    if (job->paged) {
      // A paged-out copy is private to its request and freed with it.
      job->paged = false;
      std::vector<uint8_t>().swap(job->saved);
      paged_out.erase(std::remove(paged_out.begin(), paged_out.end(), job), paged_out.end());
    }
    std::lock_guard<std::mutex> lock(mutex);
    pool_stats.waiting = static_cast<uint32_t>(paged_out.size());
    if (job->seq >= 0 && job->seq < slots && active[job->seq] == job) active[job->seq] = nullptr;
    job->status = status;
    if (message) job->error = message;
    job->done = true;
    finished.notify_all();
  }

  /// A new request's sequence: empty, or sharing the longest prompt prefix another running request
  /// has already written (pure attention models only).
  void admit(lab_gguf_batch_job *job) {
    auto *memory = llama_get_memory(context);
    job->order = ++admissions;
    llama_memory_seq_rm(memory, job->seq, -1, -1);
    job->written = 0; job->shared = 0; job->generating = false;
    if (share_prefixes) {
      int32_t best = 0, source = -1;
      const auto limit = static_cast<int32_t>(job->ids.size()) - 1;
      for (auto *other : active) {
        // Only the same caller and cache partition: shared cells (and their count in the receipt)
        // must never reveal another caller's prompt.
        if (!other || other == job || other->partition != job->partition || other->shift || job->shift) continue;
        const auto available = std::min<int32_t>({other->written, static_cast<int32_t>(other->ids.size()), limit});
        int32_t common = 0;
        while (common < available && other->ids[common] == job->ids[common]) ++common;
        if (common > best) { best = common; source = other->seq; }
      }
      if (source >= 0 && best >= kMinimumShared) {
        llama_memory_seq_cp(memory, source, job->seq, 0, best);
        job->written = best; job->shared = best;
        shared_tokens += static_cast<uint64_t>(best);
      }
    }
    progress(job);
  }

  /// Cells holding at least one sequence's token.
  uint32_t used_cells() const { return plain ? lab_kv_cells_read(context, false, kPageTokens).used : 0; }

  /// Copies exactly the cells `job` holds (keys, values and positions) into memory it owns and gives
  /// them back to the pool; cells another request shares stay with that request (worker thread only).
  bool page_out(lab_gguf_batch_job *job) {
    const auto seq = job->seq;
    if (job->written > 0) {
      const auto size = llama_state_seq_get_size(context, seq);
      job->saved.resize(size);
      if (size == 0 || llama_state_seq_get_data(context, job->saved.data(), size, seq) != size) {
        std::vector<uint8_t>().swap(job->saved);
        complete(job, -1, "The GGUF key/value pool could not page a request out.");
        return false;
      }
    }
    llama_memory_seq_rm(llama_get_memory(context), seq, -1, -1);
    job->paged = true;
    paged_out.push_back(job);
    std::lock_guard<std::mutex> lock(mutex);
    if (active[seq] == job) active[seq] = nullptr;
    job->seq = -1;
    pool_stats.paged_out += 1; pool_stats.paged_out_bytes += job->saved.size();
    pool_stats.waiting = static_cast<uint32_t>(paged_out.size());
    return true;
  }

  /// Restores a paged-out request into any free cells of sequence `seq`: the same keys, values and
  /// positions it held. Its sampler and streamed text never left it.
  bool page_in(lab_gguf_batch_job *job, int32_t seq) {
    auto *memory = llama_get_memory(context);
    llama_memory_seq_rm(memory, seq, -1, -1);
    bool restored = true;
    if (!job->saved.empty()) {
      restored = llama_state_seq_set_data(context, job->saved.data(), job->saved.size(), seq) == job->saved.size()
        && llama_memory_seq_pos_max(memory, seq) == static_cast<llama_pos>(job->written - 1);
    }
    int32_t verified = -2;  // -2 not checked
    if (restored && verify_pages.load() && !job->saved.empty()) {
      std::vector<uint8_t> again(llama_state_seq_get_size(context, seq));
      std::string detail = "unreadable";
      verified = llama_state_seq_get_data(context, again.data(), again.size(), seq) == again.size()
        ? same_cells(job->saved, again, job->written, detail) : 0;
      if (verified != 1) { std::lock_guard<std::mutex> lock(mutex); verify_detail = detail; }
    }
    job->paged = false;
    std::vector<uint8_t>().swap(job->saved);
    paged_out.erase(std::remove(paged_out.begin(), paged_out.end(), job), paged_out.end());
    {
      std::lock_guard<std::mutex> lock(mutex);
      pool_stats.waiting = static_cast<uint32_t>(paged_out.size());
      if (verified == 1) pool_stats.verified += 1;
      if (verified != 1 && verified != -2) pool_stats.mismatched += 1;
      if (restored) { job->seq = seq; active[seq] = job; pool_stats.paged_in += 1; }
    }
    if (!restored) {
      llama_memory_seq_rm(memory, seq, -1, -1);
      complete(job, -1, "The GGUF key/value pool could not page a request back in.");
    }
    return restored;
  }

  /// Whether two saved copies of one request's cells hold the same positions with the same bytes
  /// (keys and values of every layer); `cells` is how many the request held.
  /// 1 the same; 0 parsed but different (`detail` says how); -1 a copy was not in the pinned format.
  int same_cells(const std::vector<uint8_t> &a, const std::vector<uint8_t> &b, int32_t cells, std::string &detail) const {
    std::map<llama_pos, std::string> left, right;
    if (!lab_kv_cells_by_position(context, a, left) || !lab_kv_cells_by_position(context, b, right)) {
      detail = "unparsed sizes " + std::to_string(a.size()) + "/" + std::to_string(b.size());
      return -1;
    }
    if (left == right && static_cast<int32_t>(left.size()) == cells) return 1;
    size_t differing = 0, missing = 0, first_byte = 0;
    llama_pos first = -1;
    for (const auto &[position, bytes] : left) {
      const auto other = right.find(position);
      if (other == right.end()) { ++missing; continue; }
      if (other->second != bytes) {
        if (first < 0) {
          first = position;
          while (first_byte < bytes.size() && bytes[first_byte] == other->second[first_byte]) ++first_byte;
        }
        ++differing;
      }
    }
    detail = "cells " + std::to_string(left.size()) + "/" + std::to_string(right.size()) + " expected "
      + std::to_string(cells) + ", missing " + std::to_string(missing) + ", differing " + std::to_string(differing)
      + ", first position " + std::to_string(first) + " byte " + std::to_string(first_byte)
      + " of " + std::to_string(left.empty() ? 0 : left.begin()->second.size());
    return 0;
  }

  /// Reads the pool from llama.cpp's cell metadata after a step (counts only).
  void record_pool() {
    if (!plain) return;
    const auto cells = lab_kv_cells_read(context, true, kPageTokens);
    PoolStats value;
    value.cells = cells.size; value.used = cells.used; value.span = cells.span;
    value.holes = cells.holes; value.shared = cells.shared; value.pages = cells.pages;
    std::lock_guard<std::mutex> lock(mutex);
    value.peak_used = std::max(pool_stats.peak_used, value.used);
    value.paged_out = pool_stats.paged_out; value.paged_in = pool_stats.paged_in;
    value.paged_out_bytes = pool_stats.paged_out_bytes; value.waiting = pool_stats.waiting;
    value.verified = pool_stats.verified; value.mismatched = pool_stats.mismatched;
    pool_stats = value;
  }

  struct Plan { lab_gguf_batch_job *job; int32_t count; };

  /// One llama_decode over `plans` (one token for a generating request, `count` prompt tokens for a
  /// reading one), then the sampled rows. When the decode fails with several requests in it, each is
  /// decoded again on its own, so only a request whose own decode fails ends (error isolation).
  void process(llama_batch &batch, const std::vector<Plan> &plans) {
    batch.n_tokens = 0;
    struct Row { lab_gguf_batch_job *job; int32_t index; };
    std::vector<Row> rows;
    auto add = [&](llama_token token, llama_pos position, int32_t seq, bool logits) {
      const auto i = batch.n_tokens++;
      batch.token[i] = token; batch.pos[i] = position; batch.n_seq_id[i] = 1;
      batch.seq_id[i][0] = seq; batch.logits[i] = logits;
      return i;
    };
    for (const auto &plan : plans) {
      auto *job = plan.job;
      if (job->generating) { rows.push_back({job, add(job->next, job->written, job->seq, true)}); continue; }
      const auto total = static_cast<int32_t>(job->ids.size());
      for (int32_t k = 0; k < plan.count; ++k) {
        const auto position = job->written + k;
        const bool last = position == total - 1;
        const auto index = add(job->ids[position], position, job->seq, last);
        if (last) rows.push_back({job, index});
      }
    }
    if (batch.n_tokens == 0) return;
    const auto injected = injecting.empty() ? plans.end() : std::find_if(plans.begin(), plans.end(),
      [&](const Plan &plan) { return plan.job->partition == injecting; });
    const auto status = injected != plans.end() ? -1 : llama_decode(context, batch);
    ++steps;
    const auto sequences = static_cast<int32_t>(plans.size());
    if (sequences > 1) ++shared_steps;
    if (sequences > peak.load()) peak = sequences;
    if (status != 0) {
      // A failed decode may leave processed micro-batches behind: every request goes back to what it
      // had written before this step.
      for (const auto &plan : plans) llama_memory_seq_rm(llama_get_memory(context), plan.job->seq, plan.job->written, -1);
      if (plans.size() > 1) {
        for (const auto &plan : plans) process(batch, {plan});
        return;
      }
      if (injected != plans.end()) {
        std::lock_guard<std::mutex> lock(mutex);
        fail_partition.clear(); injecting.clear();
      }
      complete(plans[0].job, -1, status == 1 ? "The batched GGUF key/value pool is full." : "Metal GGUF batch evaluation failed.");
      return;
    }
    for (const auto &plan : plans) {
      auto *job = plan.job;
      if (job->generating) job->written += 1;
      else { job->written += plan.count; progress(job); }
    }
    for (const auto &row : rows) {
      auto *job = row.job;
      job->generating = true;
      llama_token token = 0;
      int result;
      try { result = job->step(context, row.index, token); }
      catch (const std::exception &e) { complete(job, -1, e.what()); continue; }
      catch (...) { complete(job, -1, "Native GGUF batched sampling failed."); continue; }
      if (result == kContinue) job->next = token;
      else complete(job, result);
    }
  }

  /// The most recently admitted running request holding cells, when at least two hold cells (the
  /// oldest is never paged out, so the pool always makes progress).
  lab_gguf_batch_job *page_victim(const std::vector<lab_gguf_batch_job *> &live) const {
    lab_gguf_batch_job *victim = nullptr;
    int32_t holders = 0;
    for (auto *job : live) {
      if (job->written <= 0) continue;
      ++holders;
      if (!victim || job->order > victim->order) victim = job;
    }
    return holders >= 2 ? victim : nullptr;
  }

  /// Pages paged-out requests back in, oldest admission first, while a slot is free and their cells
  /// plus one page for them and for every generating request fit (worker thread only).
  void page_in_waiting() {
    if (paged_out.empty()) return;
    std::stable_sort(paged_out.begin(), paged_out.end(), [](auto *a, auto *b) { return a->order < b->order; });
    while (!paged_out.empty()) {
      auto *job = paged_out.front();
      int32_t seq = -1, generating = 0;
      {
        std::lock_guard<std::mutex> lock(mutex);
        for (int32_t slot = 0; slot < slots; ++slot) {
          if (!active[slot]) { if (seq < 0) seq = slot; }
          else if (active[slot]->generating) ++generating;
        }
      }
      // The headroom never exceeds the pool: a request alone always comes back (the pool holds one
      // full request).
      const auto room = std::min<uint64_t>(pool,
        static_cast<uint64_t>(job->written) + static_cast<uint64_t>(kPageTokens) * static_cast<uint64_t>(generating + 1));
      const auto used = static_cast<uint64_t>(used_cells());
      if (seq < 0 || used >= pool || pool - used < room) return;
      page_in(job, seq);
    }
  }

  void loop() {
    llama_batch batch = llama_batch_init(kBatch, 0, 1);
    for (;;) {
      std::vector<lab_gguf_batch_job *> jobs, admitted;
      {
        std::unique_lock<std::mutex> lock(mutex);
        wake.wait(lock, [&] {
          return stopping || !pending.empty() || !paged_out.empty()
            || std::any_of(active.begin(), active.end(), [](auto *job) { return job != nullptr; });
        });
        if (stopping) break;
        injecting = fail_partition;
      }
      // A cancelled paged-out request frees its copy at once.
      for (auto *job : std::vector<lab_gguf_batch_job *>(paged_out)) if (cancelled(job->control)) complete(job, 1);
      page_in_waiting();
      {
        std::lock_guard<std::mutex> lock(mutex);
        // Paged-out requests wait ahead of every request not yet admitted. The power policy's slot
        // limit (row 1217) caps how many requests run; it only holds back new admissions.
        const int32_t power_limit = lab_gguf_slot_limit();
        int32_t running = 0;
        for (auto *job : active) if (job) ++running;
        for (int32_t slot = 0; slot < slots && !pending.empty() && paged_out.empty()
            && (power_limit <= 0 || running < power_limit); ++slot) {
          if (active[slot]) continue;
          ++running;
          auto *job = pending.front();
          pending.pop_front();
          job->seq = slot; active[slot] = job;
          admitted.push_back(job);
        }
        for (auto *job : active) if (job) jobs.push_back(job);
      }
      for (auto *job : admitted) admit(job);
      std::vector<lab_gguf_batch_job *> live;
      for (auto *job : jobs) {
        if (cancelled(job->control)) complete(job, 1);
        else live.push_back(job);
      }
      if (live.empty()) continue;
      // A completed request's thread may already have returned: it leaves `live` before anything else
      // reads it.
      auto drop = [&](lab_gguf_batch_job *job) { live.erase(std::remove(live.begin(), live.end(), job), live.end()); };
      // Generating requests first: each adds its next token, so a long prompt never stalls them.
      std::vector<Plan> plans;
      for (auto *job : std::vector<lab_gguf_batch_job *>(live)) {
        if (!job->generating) continue;
        if (job->written >= static_cast<int32_t>(per_seq)) {
          // The sequence is full. With context shift: keep `keep` tokens, drop half of the rest and
          // move the others down (llama.cpp re-rotates their keys; nothing is evaluated again).
          if (job->shift && job->keep_guard && static_cast<int32_t>(per_seq) - job->keep < kShiftRoom) {
            drop(job); complete(job, 2, kKeepFills); continue;
          }
          const auto discard = job->shift ? (job->written - job->keep) / 2 : 0;
          if (discard < 1) { drop(job); complete(job, kLength); continue; }
          auto *memory = llama_get_memory(context);
          llama_memory_seq_rm(memory, job->seq, job->keep, job->keep + discard);
          llama_memory_seq_add(memory, job->seq, job->keep + discard, job->written, -discard);
          job->written -= discard; job->shifts += 1; job->discarded += discard;
        }
        plans.push_back({job, 1});
      }
      int32_t budget = kBatch - static_cast<int32_t>(plans.size());
      if (paging) {
        // Each generating request's next token takes one free cell. When they do not all fit, the
        // most recently admitted running requests are paged out until they do.
        auto free = static_cast<int64_t>(pool) - used_cells();
        while (static_cast<int64_t>(plans.size()) > free) {
          auto *victim = page_victim(live);
          if (!victim) break;
          drop(victim);
          plans.erase(std::remove_if(plans.begin(), plans.end(), [&](const Plan &plan) { return plan.job == victim; }), plans.end());
          page_out(victim);
          free = static_cast<int64_t>(pool) - used_cells();
        }
        // Prompt chunks take only the cells left after this step's generated tokens.
        budget = static_cast<int32_t>(std::max<int64_t>(0, std::min<int64_t>(kBatch - static_cast<int64_t>(plans.size()),
          free - static_cast<int64_t>(plans.size()))));
      }
      // Prompts in chunks, shortest remaining first, except that a prompt left without tokens for
      // kStarvedSteps steps goes first (aging): a long prompt is never starved by short ones.
      std::vector<lab_gguf_batch_job *> reading;
      for (auto *job : live) if (!job->generating) reading.push_back(job);
      std::stable_sort(reading.begin(), reading.end(), [](auto *a, auto *b) {
        const bool starvedA = a->starved >= kStarvedSteps, starvedB = b->starved >= kStarvedSteps;
        if (starvedA != starvedB) return starvedA;
        if (starvedA) return a->starved > b->starved;
        return a->ids.size() - a->written < b->ids.size() - b->written;
      });
      for (auto *job : reading) {
        if (budget <= 0) { ++job->starved; continue; }
        const auto count = std::min({budget, job->chunk_limit, static_cast<int32_t>(job->ids.size()) - job->written});
        plans.push_back({job, count});
        budget -= count;
        job->starved = 0;
      }
      if (plans.empty() && paging) {
        // Every running request is still reading its prompt and the pool is full: the most recent
        // one is paged out so the older ones can finish reading.
        if (auto *victim = page_victim(live)) page_out(victim);
        continue;
      }
      if (!plans.empty()) process(batch, plans);
      record_pool();
    }
    llama_batch_free(batch);
    for (auto *job : std::vector<lab_gguf_batch_job *>(paged_out)) complete(job, -1, "The GGUF model was unloaded.");
    std::vector<lab_gguf_batch_job *> left;
    {
      std::lock_guard<std::mutex> lock(mutex);
      for (auto *job : pending) left.push_back(job);
      pending.clear();
      for (auto *job : active) if (job) left.push_back(job);
    }
    for (auto *job : left) complete(job, -1, "The GGUF model was unloaded.");
  }
};

static bool uses_bare_json_tools(const common_chat_templates *templates) {
  return common_chat_templates_source(templates).find(
    "Respond in the format {\"name\": function name, \"parameters\":") != std::string::npos;
}
static void constrain_auto_json_tools(const common_chat_templates *templates,
    const common_chat_templates_inputs &inputs, common_chat_params &chat) {
  if (inputs.tool_choice != COMMON_CHAT_TOOL_CHOICE_AUTO || inputs.tools.empty()
      || !chat.grammar.empty() || chat.format != COMMON_CHAT_FORMAT_PEG_NATIVE || chat.parser.empty()) return;
  const auto source = common_chat_templates_source(templates);
  if (!uses_bare_json_tools(templates)) return;
  // The pinned differential parser recognizes bare JSON calls but omits their
  // grammar in auto mode because there is no separate tool-start tag. Its own
  // parser treats the first '{' as the call boundary. Build a fresh typed
  // parser: the serialized output parser intentionally drops schema nodes.
  // Normal text remains optional; calls retain the original argument types.
  common_chat_template tmpl(source, "", "");
  autoparser::autoparser analysis;
  analysis.analyze_template(tmpl);
  autoparser::generation_params parameters;
  parameters.tools = common_chat_tools_to_json_oaicompat(inputs.tools);
  parameters.tool_choice = inputs.tool_choice;
  parameters.parallel_tool_calls = inputs.parallel_tool_calls;
  parameters.reasoning_format = inputs.reasoning_format;
  auto parser = analysis.build_parser(parameters, "");
  chat.grammar = build_grammar([&](const common_grammar_builder &builder) {
    parser.build_grammar(builder, true);
  });
  chat.grammar_lazy = true;
  chat.grammar_triggers = {{COMMON_GRAMMAR_TRIGGER_TYPE_WORD, "{"}};
}
// The control-token injection guard (row 1694, lab_gguf_control_guard.hpp) for a chat prompt that
// `templates` rendered from `inputs`. A fallback is reported on stderr without content.
static const lab_control_spellings &control_spellings(lab_gguf_model *owner) {
  std::call_once(owner->control_once, [owner] { owner->control = lab_build_control_spellings(llama_model_get_vocab(owner->value)); });
  return owner->control;
}
static lab_guarded_prompt guard_chat(lab_gguf_model *owner, const common_chat_templates *templates,
    const common_chat_templates_inputs &inputs, const std::string &rendered, const std::string &suffix = "") {
  // `suffix`: text appended after the template (the Onyx answer-frame header), rendered the same way.
  auto guard = lab_guard_prompt(llama_model_get_vocab(owner->value), control_spellings(owner), inputs, rendered,
    [templates, suffix](const common_chat_templates_inputs &marked) { return common_chat_templates_apply(templates, marked).prompt.str() + suffix; });
  if (guard.outcome == "fallback") std::fprintf(stderr, "[orvlet-engine] control-token guard not applied: %s\n", guard.reason.c_str());
  return guard;
}
static lab_guarded_spans guard_chat_spans(lab_gguf_model *owner, const common_chat_templates *templates,
    const common_chat_templates_inputs &inputs, const std::string &rendered,
    const std::string &exclude_marker = "", const std::string &suffix = "") {
  auto guard = lab_guard_prompt_spans(control_spellings(owner), inputs, rendered,
    [templates, suffix](const common_chat_templates_inputs &marked) { return common_chat_templates_apply(templates, marked).prompt.str() + suffix; },
    exclude_marker);
  if (guard.outcome == "fallback") std::fprintf(stderr, "[orvlet-engine] vision control-token guard not applied: %s\n", guard.reason.c_str());
  return guard;
}
static lab_guarded_spans plan_guarded_spans(const common_json &plan, size_t prompt_size) {
  lab_guarded_spans guard;
  if (!plan.contains("guarded_spans")) return guard;
  const auto &values = plan.at("guarded_spans");
  if (!values.is_array() || values.size() > 65536) throw std::runtime_error("Invalid isolated guarded spans.");
  size_t prev_end = 0;
  for (const auto &entry : values) {
    if (!entry.is_array() || entry.size() != 2 || !entry[0].is_number_integer() || !entry[1].is_number_integer())
      throw std::runtime_error("Invalid isolated guarded span entry.");
    const int64_t raw_start = entry[0].get<int64_t>();
    const int64_t raw_len = entry[1].get<int64_t>();
    if (raw_start < 0 || raw_len <= 0)
      throw std::runtime_error("Isolated guarded span is out of bounds or overlapping.");
    const size_t start = static_cast<size_t>(raw_start);
    const size_t len = static_cast<size_t>(raw_len);
    if (start < prev_end || start > prompt_size || len > prompt_size - start)
      throw std::runtime_error("Isolated guarded span is out of bounds or overlapping.");
    guard.spans.emplace_back(start, len);
    prev_end = start + len;
  }
  if (!guard.spans.empty()) {
    guard.outcome = "guarded";
    guard.replaced = guard.spans.size();
  }
  return guard;
}
static common_chat_templates_inputs plain_chat_inputs(const std::vector<common_chat_msg> &messages) {
  common_chat_templates_inputs inputs;
  inputs.messages = messages;
  inputs.use_jinja = true;
  inputs.enable_thinking = false;
  inputs.tool_choice = COMMON_CHAT_TOOL_CHOICE_NONE;
  inputs.force_pure_content = true;
  return inputs;
}
// Guarded prompt ids an isolated plan carries (lab_gguf_chat_plan), checked against this vocabulary.
static lab_guarded_prompt plan_guard(lab_gguf_model *owner, const common_json &plan) {
  lab_guarded_prompt guard;
  if (!plan.contains("prompt_ids")) return guard;
  const auto &values = plan.at("prompt_ids");
  const auto vocabulary = llama_vocab_n_tokens(llama_model_get_vocab(owner->value));
  if (!values.is_array() || values.empty() || values.size() > 4194304) throw std::runtime_error("Invalid isolated guarded prompt.");
  for (const auto &value : values) {
    if (!value.is_number_integer()) throw std::runtime_error("Invalid isolated guarded prompt.");
    const auto id = value.get<int64_t>();
    if (id < 0 || id >= vocabulary) throw std::runtime_error("The isolated guarded prompt contains an ID outside the vocabulary.");
    guard.ids.push_back(static_cast<llama_token>(id));
  }
  guard.outcome = "guarded";
  return guard;
}
// Only the private Swift adapter supplies a plan from the isolated renderer. Inference HTTP
// objects are reconstructed by NativeChatInput and cannot forward this internal field.
static common_chat_params read_chat_plan(const common_json &p) {
  common_chat_params chat;
  const int format = p.at("format").get<int>();
  if (format < 0 || format >= COMMON_CHAT_FORMAT_COUNT) throw std::runtime_error("Invalid isolated chat format.");
  chat.format = static_cast<common_chat_format>(format);
  chat.prompt = common_chat_prompt(p.at("prompt").get<std::string>()); chat.grammar = p.at("grammar");
  chat.grammar_lazy = p.at("grammar_lazy").get<bool>(); chat.generation_prompt = p.at("generation_prompt");
  chat.supports_thinking = p.at("supports_thinking").get<bool>(); chat.thinking_start_tag = p.at("thinking_start_tag");
  chat.thinking_end_tags = p.at("thinking_end_tags").get<std::vector<std::string>>();
  chat.preserved_tokens = p.at("preserved_tokens").get<std::vector<std::string>>();
  chat.additional_stops = p.at("additional_stops").get<std::vector<std::string>>();
  for (const auto &t : p.at("grammar_triggers")) {
    const int type = t.at("type").get<int>();
    if (type < 0 || type > COMMON_GRAMMAR_TRIGGER_TYPE_PATTERN_FULL) throw std::runtime_error("Invalid isolated grammar trigger.");
    chat.grammar_triggers.push_back({static_cast<common_grammar_trigger_type>(type), t.at("value").get<std::string>(), t.at("token").get<llama_token>()});
  }
  const auto plan_prompt = chat.prompt.str();
  if (plan_prompt.empty() || plan_prompt.size() > 16777216 || chat.grammar.size() > 8388608)
    throw std::runtime_error("The isolated chat plan exceeds supported limits.");
  return chat;
}
// Template variables a request names (specs/meta-open-models.md: Muse Glimmer's reasoning_strength).
// Values are JSON, as llama.cpp's server passes them.
static void apply_template_kwargs(common_chat_templates_inputs &inputs, const common_json &request) {
  if (!request.contains("chat_template_kwargs")) return;
  const auto &kwargs = request.at("chat_template_kwargs");
  if (!kwargs.is_object() || kwargs.size() > 16) throw std::runtime_error("chat_template_kwargs must be an object of at most 16 values.");
  for (const auto &item : kwargs.items()) inputs.chat_template_kwargs[item.key()] = item.value().dump();
}

// Muse Glimmer's Onyx frames around a constrained answer (specs/meta-open-models.md): the generation
// prompt ends with `<|start|>assistant`, so a grammar from the first token would forbid the
// recipient header. The answer grammar's root becomes `onyx-answer`, reached after an optional
// reasoning frame and the ` to=user<|message|>` header.
static std::string onyx_answer_grammar(const std::string &answer) {
  const std::string root = "root ::=";
  const auto at = answer.rfind("\n" + root) != std::string::npos ? answer.rfind("\n" + root) + 1
    : (answer.rfind(root, 0) == 0 ? 0 : std::string::npos);
  if (at == std::string::npos) throw std::runtime_error("The answer grammar has no root rule.");
  std::string renamed = answer;
  renamed.replace(at, root.size(), "onyx-answer ::=");
  return "root ::= onyx-reasoning? \" to=user\" <|message|> onyx-answer\n"
    "onyx-reasoning ::= \" to=self\" <|message|> !<|eom|>* <|eom|> <|start|> \"assistant\"\n" + renamed;
}

// Muse Glimmer with thinking off and no tools (specs/meta-open-models.md): generation starts in the
// answer frame, as on MLX, so a short answer is not spent on a reasoning frame. The parser reads the
// generated text after the generation prompt, which carries the header too.
static std::string onyx_header(const common_json &request) {
  return request.value("onyx_answer_prefill", false) ? std::string(" to=user<|message|>") : std::string();
}
// Forced thinking-off for always-on GGUF templates (specs/orvlet-engine-cache-and-reasoning.md):
// when the caller explicitly requested thinking off (`force_thinking_off: true`, `enable_thinking: false`)
// and the template left the prompt open inside `thinking_start_tag`, close the empty thought block
// immediately in the prompt so generation enters the answer directly.
static std::string forced_thinking_off_suffix(const common_chat_params &chat, const common_json &request) {
  if (!request.value("force_thinking_off", false) || request.value("enable_thinking", false)) return {};
  if (!orvlet_gguf::has_reasoning_protocol(chat)) return {};
  const std::string prompt = chat.prompt.str();
  const auto last_start = prompt.rfind(chat.thinking_start_tag);
  if (last_start == std::string::npos) return {};
  size_t last_end = std::string::npos;
  std::string primary_end;
  for (const auto &tag : chat.thinking_end_tags) {
    if (tag.empty()) continue;
    if (primary_end.empty()) primary_end = tag;
    const auto pos = prompt.rfind(tag);
    if (pos != std::string::npos && (last_end == std::string::npos || pos > last_end)) last_end = pos;
  }
  if (primary_end.empty()) return {};
  if (last_end != std::string::npos && last_end > last_start) return {};
  const bool has_nl = !prompt.empty() && prompt.back() == '\n';
  return (has_nl ? std::string() : std::string("\n")) + primary_end + "\n\n";
}
static std::string answer_prefill_suffix(const common_chat_params &chat, const common_json &request) {
  return onyx_header(request) + forced_thinking_off_suffix(chat, request);
}
static std::string apply_answer_prefills(common_chat_params &chat, const common_json &request) {
  const auto suffix = answer_prefill_suffix(chat, request);
  if (!suffix.empty()) {
    chat.prompt.append(suffix);
    chat.generation_prompt += suffix;
  }
  return suffix;
}

// llama.cpp b11860 removed common_peg_arena's string serialization (save()/load()), so an isolated
// plan cannot carry its output parser as text any more. The plan still carries the rendered prompt,
// grammar and format; the parser is rebuilt from the same request inputs the plan rendered with
// (same templates, messages and tools produce the same deterministic parser).
static common_peg_arena output_parser(lab_gguf_model *owner, const common_chat_templates_inputs &inputs) {
  return common_chat_templates_apply(chat_templates(owner, !inputs.tools.empty()), inputs).parser;
}

int32_t lab_gguf_chat_plan(lab_gguf_model *owner, const char *request_json, char *output, size_t output_size,
  char *error, size_t error_size) {
  try {
    if (!owner || !request_json || std::strlen(request_json) > 8388608) throw std::runtime_error("Invalid isolated chat request.");
    const auto request = common_json::parse(request_json);
    common_chat_templates_inputs inputs;
    inputs.messages = common_chat_msgs_parse_oaicompat(request.at("messages"));
    inputs.tools = common_chat_tools_parse_oaicompat(request.at("tools"));
    inputs.enable_thinking = request.value("enable_thinking", false);
    inputs.parallel_tool_calls = request.value("parallel_tool_calls", false);
    inputs.reasoning_format = COMMON_REASONING_FORMAT_AUTO;
    inputs.tool_choice = common_chat_tool_choice_parse_oaicompat(request.at("tool_choice").get<std::string>());
    apply_template_kwargs(inputs, request);
    const auto templates = chat_templates(owner, !inputs.tools.empty());
    auto chat = common_chat_templates_apply(templates, inputs);
    const auto prefill_suffix = apply_answer_prefills(chat, request);
    constrain_auto_json_tools(templates, inputs, chat);
    const auto guard = guard_chat(owner, templates, inputs, chat.prompt.str(), prefill_suffix);
    lab_guarded_spans vision_spans;
    if (!guard.ids.empty()) {
      vision_spans = guard_chat_spans(owner, templates, inputs, chat.prompt.str(), mtmd_default_marker(), prefill_suffix);
    }
    common_json triggers = common_json::array();
    for (const auto &t : chat.grammar_triggers) triggers.push_back({{"type", static_cast<int>(t.type)}, {"value", t.value}, {"token", t.token}});
    common_json plan = {{"format", static_cast<int>(chat.format)}, {"prompt", chat.prompt.str()}, {"grammar", chat.grammar},
      {"grammar_lazy", chat.grammar_lazy}, {"generation_prompt", chat.generation_prompt},
      {"supports_thinking", chat.supports_thinking}, {"thinking_start_tag", chat.thinking_start_tag},
      {"thinking_end_tags", chat.thinking_end_tags}, {"preserved_tokens", chat.preserved_tokens},
      {"additional_stops", chat.additional_stops}, {"grammar_triggers", triggers}};
    if (!guard.ids.empty()) plan["prompt_ids"] = guard.ids;
    if (!vision_spans.spans.empty()) {
      common_json spans_json = common_json::array();
      for (const auto &[start, len] : vision_spans.spans) {
        common_json pair = common_json::array();
        pair.push_back(static_cast<int64_t>(start));
        pair.push_back(static_cast<int64_t>(len));
        spans_json.push_back(std::move(pair));
      }
      plan["guarded_spans"] = std::move(spans_json);
    }
    const auto text = plan.dump();
    if (text.size() >= output_size) throw std::runtime_error("The isolated chat plan is too large.");
    std::memcpy(output, text.c_str(), text.size() + 1);
    return 0;
  } catch (const std::exception &e) { fail(error, error_size, e.what()); return -1; }
  catch (...) { fail(error, error_size, "Isolated GGUF rendering failed."); return -1; }
}
// Log-softmax of the raw logits (temperature 1, before sampling filters and grammar), the chosen
// token's value and the `top` most likely tokens, as JSON for the Swift owner. Mirrors
// TokenLogprobMath in TokenLogprobs.swift.
static std::string token_logprobs_json(const llama_vocab *vocab, const float *logits, int32_t count,
    llama_token chosen, int32_t top) {
  double maximum = -INFINITY;
  int32_t finite_count = 0;
  for (int32_t i = 0; i < count; ++i) if (std::isfinite(logits[i])) {
    maximum = std::max(maximum, (double) logits[i]);
    ++finite_count;
  }
  double sum = 0;
  for (int32_t i = 0; i < count; ++i) if (std::isfinite(logits[i])) sum += std::exp((double) logits[i] - maximum);
  const double normalizer = maximum + std::log(sum);
  double entropy = 0;
  if (finite_count > 0 && std::isfinite(normalizer)) {
    for (int32_t i = 0; i < count; ++i) if (std::isfinite(logits[i])) {
      const double log_probability = (double) logits[i] - normalizer;
      entropy -= std::exp(log_probability) * log_probability;
    }
  }
  const double entropy_denominator = count > 1 ? std::log((double) count) : 0;
  auto logprob = [&](llama_token id) {
    return id >= 0 && id < count && std::isfinite(logits[id]) ? (double) logits[id] - normalizer : -9999.0;
  };
  auto bytes = [&](llama_token id) {
    common_json list = common_json::array();
    char buffer[256];
    int size = llama_token_to_piece(vocab, id, buffer, sizeof(buffer), 0, true);
    for (int i = 0; i < size; ++i) list.push_back((int) (unsigned char) buffer[i]);
    return list;
  };
  std::vector<std::pair<float, llama_token>> best;
  for (int32_t id = 0; id < count && top > 0; ++id) {
    const float value = logits[id];
    if (!std::isfinite(value)) continue;
    if ((int32_t) best.size() == top && value <= best.back().first) continue;
    auto position = best.size();
    while (position > 0 && best[position - 1].first < value) --position;
    best.insert(best.begin() + position, {value, id});
    if ((int32_t) best.size() > top) best.pop_back();
  }
  common_json entry = {{"b", bytes(chosen)}, {"l", logprob(chosen)}, {"top", common_json::array()}};
  if (finite_count > 0 && std::isfinite(normalizer)) {
    entry["entropy"] = entropy_denominator > 0
      ? std::clamp(entropy / entropy_denominator, 0.0, 1.0)
      : 0.0;
  }
  for (const auto &item : best) entry["top"].push_back({{"b", bytes(item.second)}, {"l", logprob(item.second)}});
  return entry.dump();
}
static std::string render_chat(const common_chat_templates *templates, const std::vector<common_chat_msg> &messages) {
  common_chat_templates_inputs inputs;
  inputs.messages = messages;
  inputs.use_jinja = true;
  inputs.enable_thinking = false;
  // Plain chat keeps its existing embedded-template behavior.
  inputs.tool_choice = COMMON_CHAT_TOOL_CHOICE_NONE;
  inputs.force_pure_content = true;
  auto rendered = common_chat_templates_apply(templates, inputs).prompt.str();
  if (rendered.empty() || rendered.size() > 16777216)
    throw std::runtime_error("The GGUF chat template produced an empty or oversized prompt.");
  return rendered;
}
extern "C" {
lab_gguf_control *lab_gguf_control_create(void) { return new (std::nothrow) lab_gguf_control; }
void lab_gguf_control_cancel(lab_gguf_control *c) { if (c) c->cancelled.store(true); }
void lab_gguf_control_end_reasoning(lab_gguf_control *c) { if (c) c->end_reasoning.store(true); }
void lab_gguf_control_free(lab_gguf_control *c) { delete c; }
void lab_gguf_control_set_progress(lab_gguf_control *c, lab_gguf_progress progress, void *user) {
  if (c) { c->progress = progress; c->progress_user = user; }
}
uint64_t lab_gguf_tensor_bytes(uint32_t raw, const uint64_t *dimensions, size_t rank) {
  if (raw >= GGML_TYPE_COUNT || !dimensions || rank < 1 || rank > GGML_MAX_DIMS) return 0;
  const auto type = static_cast<ggml_type>(raw);
  const auto block = ggml_blck_size(type);
  const auto size = ggml_type_size(type);
  if (block <= 0 || size == 0 || dimensions[0] == 0 || dimensions[0] % block) return 0;
  uint64_t n = dimensions[0] / block;
  for (size_t i = 1; i < rank; ++i) {
    if (!dimensions[i] || n > UINT64_MAX / dimensions[i]) return 0;
    n *= dimensions[i];
  }
  if (n > UINT64_MAX / size) return 0;
  return n * size;
}
lab_gguf_model *lab_gguf_load(const char *path, lab_gguf_control *control, char *error, size_t error_size) {
  return lab_gguf_load_templates(path, nullptr, nullptr, false, control, error, error_size);
}
static lab_gguf_model *load_model(const char *path, const char *chat_template, const char *tool_template,
  bool vocabulary_only, bool load_mtp, const lab_gguf_load_options *options, lab_gguf_control *control, char *error, size_t error_size);
lab_gguf_model *lab_gguf_load_mtp(const char *path, lab_gguf_control *control, char *error, size_t error_size) {
  return load_model(path, nullptr, nullptr, false, true, nullptr, control, error, error_size);
}
int32_t lab_gguf_declared_mtp_layers(const lab_gguf_model *model) {
  return model ? std::max(0, static_cast<int32_t>(llama_model_n_layer_nextn(model->value))) : 0;
}
int32_t lab_gguf_loaded_mtp_layers(const lab_gguf_model *model) { return model ? model->mtp_layers : 0; }
bool lab_gguf_is_recurrent(const lab_gguf_model *model) {
  return model && (llama_model_is_recurrent(model->value) || llama_model_is_hybrid(model->value));
}
lab_gguf_model *lab_gguf_load_mtp_with_options(const char *path, const lab_gguf_load_options *options,
  lab_gguf_control *control, char *error, size_t error_size) {
  return load_model(path, nullptr, nullptr, false, true, options, control, error, error_size);
}
lab_gguf_model *lab_gguf_load_templates(const char *path, const char *chat_template, const char *tool_template,
  bool vocabulary_only, lab_gguf_control *control, char *error, size_t error_size) {
  return load_model(path, chat_template, tool_template, vocabulary_only, false, nullptr, control, error, error_size);
}
lab_gguf_model *lab_gguf_load_with_options(const char *path, const lab_gguf_load_options *options,
  lab_gguf_control *control, char *error, size_t error_size) {
  return load_model(path, nullptr, nullptr, false, false, options, control, error, error_size);
}
// Every repeating layer, multi-token-prediction layers included (GGUF block_count): the unit of
// gpu_layers, as llama.cpp places layers over all of them.
static int32_t block_count(const llama_model *model) {
  return llama_model_n_layer(model) + llama_model_n_layer_nextn(model);
}
// llama.cpp counts the output layer as one offloaded layer: N repeating layers on Metal is N + 1.
static int32_t offload_layer_count(int32_t requested) {
  if (requested < 0) return -1;
  if (requested == 0) return 0;
  return requested >= 1048576 ? -1 : requested + 1;
}
static llama_load_mode weights_load_mode(int32_t mapping, bool lock) {
  if (mapping == 0) return lock ? LLAMA_LOAD_MODE_MLOCK : LLAMA_LOAD_MODE_NONE;
  if (lock) return LLAMA_LOAD_MODE_MMAP_MLOCK;
  return mapping == 1 ? LLAMA_LOAD_MODE_MMAP : LLAMA_LOAD_MODE_AUTO;
}
// Routed experts only: a shared expert (ffn_*_shexp) and a router (ffn_gate_inp) are read by every
// token and stay on Metal (row 1974).
static const char * default_expert_pattern = "\\.ffn_(gate|up|down|gate_up)_exps\\.";
// A streaming load keeps llama.cpp's expert cache on every context that decodes a request; the
// attention and context-shift probes create tiny contexts and must not allocate it.
static void apply_moe_cache(const lab_gguf_model * owner, llama_context_params & params) {
  if (owner && owner->moe_cache_bytes > 0) params.moe_cache_size = owner->moe_cache_bytes;
}
static lab_gguf_model *load_model(const char *path, const char *chat_template, const char *tool_template,
  bool vocabulary_only, bool load_mtp, const lab_gguf_load_options *options, lab_gguf_control *control, char *error, size_t error_size) {
  try {
    if (options && (options->gpu_layers < -1 || options->cpu_threads < 0 || options->cpu_threads > 1024
      || options->mmap < -1 || options->mmap > 1 || options->cpu_layer_count < 0 || options->cpu_layer_count > 512
      || (options->cpu_layer_count > 0 && !options->cpu_layers)
      || options->rpc_endpoint_count < 0 || options->rpc_endpoint_count > 7
      || (options->rpc_endpoint_count > 0 && (!options->rpc_endpoints || !options->tensor_split))))
      throw std::runtime_error("Invalid GGUF load options.");
    // Cluster (row 502): every worker entrance is a loopback tunnel this process owns; the raw RPC
    // protocol never leaves this Mac unencrypted.
    const int32_t rpc_count = options && !vocabulary_only ? options->rpc_endpoint_count : 0;
    if (rpc_count > 0) {
      if (options->gpu_layers != -1 || options->cpu_layer_count > 0)
        throw std::runtime_error("A cluster load places every layer itself; remove gpuLayers and CPU layer maps.");
      for (int32_t i = 0; i < rpc_count; ++i) {
        if (!loopback_endpoint(options->rpc_endpoints[i])) throw std::runtime_error("A cluster worker entrance must be a loopback host:port.");
        if (!(options->tensor_split[i + 1] > 0.f)) throw std::runtime_error("Every cluster node needs a positive layer share.");
      }
      if (!(options->tensor_split[0] > 0.f)) throw std::runtime_error("Every cluster node needs a positive layer share.");
    }
    // CPU-placed decoder layers (row 1275): one anchored pattern over the listed block indices routes
    // those weights to llama.cpp's CPU buffer type; every other weight keeps its Metal placement.
    std::string cpu_pattern;
    const int32_t cpu_layer_count = options && !vocabulary_only ? options->cpu_layer_count : 0;
    if (cpu_layer_count > 0) {
      if (options->gpu_layers != -1) throw std::runtime_error("A GGUF device topology needs every other layer on Metal; remove gpuLayers.");
      cpu_pattern = "^blk\\.(";
      for (int32_t i = 0; i < cpu_layer_count; ++i) {
        if (options->cpu_layers[i] >= 4096 || (i > 0 && options->cpu_layers[i] <= options->cpu_layers[i - 1]))
          throw std::runtime_error("Invalid GGUF device topology layers.");
        if (i > 0) cpu_pattern += '|';
        cpu_pattern += std::to_string(options->cpu_layers[i]);
      }
      cpu_pattern += ")\\.";
    }
    // Host buffers for CPU-placed decoder layers and for streamed routed experts (row 1974); the
    // list lives for the whole synchronous load.
    const bool streams_experts = options && options->moe_cache_bytes > 0;
    const char * expert_pattern = streams_experts
      ? (options->expert_pattern && *options->expert_pattern ? options->expert_pattern : default_expert_pattern)
      : nullptr;
    std::vector<llama_model_tensor_buft_override> cpu_overrides;
    if (!cpu_pattern.empty()) cpu_overrides.push_back({cpu_pattern.c_str(), ggml_backend_cpu_buffer_type()});
    if (expert_pattern) cpu_overrides.push_back({expert_pattern, ggml_backend_cpu_buffer_type()});
    cpu_overrides.push_back({nullptr, nullptr});
    if (!path || cancelled(control)) { fail(error, error_size, "Model loading cancelled."); return nullptr; }
    initialize_backends();
    // Use the typed backend API; display names changed to MTL / MTL0 upstream.
    auto device = metal_device();
    if (!vocabulary_only && !device) throw std::runtime_error("The bundled Metal backend is unavailable.");
    std::vector<ggml_backend_dev_t> devices{device};
    // Cluster devices in node order after this Mac's Metal device; each endpoint's registration is
    // cached by llama.cpp, so a repeated load reuses the same tunnel entrance.
    std::vector<std::pair<std::string, std::string>> cluster_devices;  // (endpoint, ggml device name)
    for (int32_t i = 0; i < rpc_count; ++i) {
      auto reg = ggml_backend_rpc_add_server(options->rpc_endpoints[i]);
      if (!reg || ggml_backend_reg_dev_count(reg) != 1)
        throw std::runtime_error("A cluster worker did not report exactly one compute device.");
      auto remote = ggml_backend_reg_dev_get(reg, 0);
      devices.push_back(remote);
      cluster_devices.emplace_back(options->rpc_endpoints[i], ggml_backend_dev_name(remote));
    }
    devices.push_back(nullptr);
    auto params = llama_model_default_params();
    params.devices = devices.data();
    params.n_gpu_layers = vocabulary_only ? 0 : offload_layer_count(options ? options->gpu_layers : -1);
    if (rpc_count > 0) {
      params.split_mode = LLAMA_SPLIT_MODE_LAYER;
      params.tensor_split = options->tensor_split;
    }
    if (!cpu_pattern.empty() || expert_pattern) params.tensor_buft_overrides = cpu_overrides.data();
    params.load_mode = options ? weights_load_mode(options->mmap, options->mlock) : LLAMA_LOAD_MODE_AUTO;
    // AUTO only marks tensors above 4 GiB; this route requires every marked expert on demand.
    if (streams_experts) params.lazy_mode = LLAMA_LAZY_MODE_ON;
    params.vocab_only = vocabulary_only;
    // The pinned loader drains validation sequentially; every tensor still requires validation.
    params.check_tensors = true;
    params.load_mtp = load_mtp && !vocabulary_only;
    // Load progress (specs/orvlet-engine-load-progress.md): llama.cpp's 0-1 value as (done, 10000).
    params.progress_callback = [](float value, void *user) {
      auto control = static_cast<lab_gguf_control *>(user);
      if (control && control->progress) {
        const float clamped = value < 0.f ? 0.f : (value > 1.f ? 1.f : value);
        control->progress(static_cast<int32_t>(clamped * 10000.f + 0.5f), 10000, control->progress_user);
      }
      return !cancelled(control);
    };
    params.progress_callback_user_data = control;
    weight_placement placement;
    struct placement_scope {
      explicit placement_scope(weight_placement *sink) { placement_sink = sink; }
      ~placement_scope() { placement_sink = nullptr; }
    };
    std::unique_ptr<llama_model, decltype(&llama_model_free)> value(nullptr, llama_model_free);
    {
      placement_scope scope(&placement);
      value.reset(llama_model_load_from_file(path, params));
    }
    if (!value) throw std::runtime_error("llama.cpp could not load these GGUF tensors. Inspect the runtime log; the file may need a newer architecture or quantization adapter.");
    if (cancelled(control)) throw std::runtime_error("Model loading cancelled.");
    if (llama_model_has_encoder(value.get()) || !llama_model_has_decoder(value.get()))
      throw std::runtime_error("This GGUF needs a specialist encoder adapter, not the chat decoder.");
    const char *tmpl = llama_model_chat_template(value.get(), nullptr);
    if ((!tmpl || !*tmpl) && (!chat_template || !*chat_template)) throw std::runtime_error("This GGUF has no chat template.");
    auto templates = common_chat_templates_init(value.get(), chat_template ? chat_template : "");
    auto tool_templates = tool_template && *tool_template ? common_chat_templates_init(value.get(), tool_template) : nullptr;
    common_chat_msg probe; probe.role = "user"; probe.content = "Hello";
    render_chat(templates.get(), {probe});
    auto result = std::make_unique<lab_gguf_model>();
    result->mtp_layers = params.load_mtp ? std::max(0, static_cast<int32_t>(llama_model_n_layer_nextn(value.get()))) : 0;
    result->value = value.release();
    result->templates = std::move(templates);
    result->tool_templates = std::move(tool_templates);
    if (options && options->cpu_threads > 0) result->threads = options->cpu_threads;
    const auto layers = block_count(result->value);
    const auto requested = vocabulary_only ? 0 : options ? options->gpu_layers : -1;
    result->offloaded_layers = requested < 0 ? layers : std::min(requested, layers);
    result->cpu_layers = cpu_layer_count;
    result->moe_cache_bytes = streams_experts ? options->moe_cache_bytes : 0;
    // A streamed load groups by default; -1 is the measurement override that keeps its 128-token
    // slices, so row 2289 can read the same prompt with and without the groups.
    result->grouped_prefill = streams_experts ? !(options && options->grouped_prefill < 0)
      : (options && options->grouped_prefill > 0);
    result->batch_tokens = options ? std::max(0, options->batch_tokens) : 0;
    result->micro_batch_tokens = options ? std::max(0, options->micro_batch_tokens) : 0;
     if (options) {
       auto valid = [](int32_t v) { return v == 0 || v == 4 || v == 8; };
       result->kv_type_k = valid(options->kv_type_k) ? options->kv_type_k : 0;
       result->kv_type_v = valid(options->kv_type_v) ? options->kv_type_v : 0;
     } else {
       result->kv_type_k = 0;
       result->kv_type_v = 0;
     }
    result->host_weight_bytes = placement.host;
    result->metal_weight_bytes = placement.metal;
    if (rpc_count > 0) {
      // Report this Mac's Metal device first, then each worker in node order. Buffers are keyed by
      // buffer-type name ("MTL0", "RPC0[endpoint]"); layers by ggml device name ("MTL0", "RPC0[endpoint]").
      std::vector<std::pair<std::string, std::string>> report{{std::string(), ggml_backend_dev_name(device)}};
      report.insert(report.end(), cluster_devices.begin(), cluster_devices.end());
      std::string json = "{\"devices\":[";
      for (size_t i = 0; i < report.size(); ++i) {
        const auto &entry = report[i];
        uint64_t bytes = 0;
        if (entry.first.empty()) {
          for (const auto &buffer : placement.buffers) if (buffer.first.rfind("MTL", 0) == 0) bytes += buffer.second;
        } else {
          for (const auto &buffer : placement.buffers) if (rpc_buffer_for_endpoint(buffer.first, entry.first)) bytes += buffer.second;
        }
        int32_t first = -1, end = -1;
        for (const auto &layer : placement.layers) {
          // llama.cpp also logs the output layer (index == block count); only decoder layers count.
          if (layer.second != entry.second || layer.first >= layers) continue;
          if (first < 0 || layer.first < first) first = layer.first;
          if (layer.first + 1 > end) end = layer.first + 1;
        }
        if (i > 0) json += ',';
        json += "{\"device\":" + json_string(entry.second) + ",\"endpoint\":" + (entry.first.empty() ? "null" : json_string(entry.first))
          + ",\"weightBytes\":" + std::to_string(bytes) + ",\"firstLayer\":" + std::to_string(first)
          + ",\"endLayerExclusive\":" + std::to_string(end) + "}";
      }
      json += "],\"hostWeightBytes\":" + std::to_string(placement.host) + ",\"assignedLayers\":" + std::to_string(std::count_if(placement.layers.begin(), placement.layers.end(),
        [&](const std::pair<int32_t, std::string> &layer) { return layer.first < layers; })) + "}";
      result->cluster_placement = json;
    }
    return result.release();
  } catch (const std::exception &e) { fail(error, error_size, e.what()); return nullptr; }
  catch (...) { fail(error, error_size, "The native GGUF loader failed."); return nullptr; }
}
void lab_gguf_free(lab_gguf_model *model) {
  if (model) {
    delete model->batcher; model->batcher = nullptr;
    model->release_kept();
    model->vision_encoder.reset();
    model->free_loaded_loras();
    if (model->value) llama_model_free(model->value);
    delete model;
  }
}
int32_t lab_gguf_release_kept(lab_gguf_model *model) {
  if (!model) return 0;
  std::lock_guard<std::mutex> lock(model->kept_mutex);
  // A clear also fences a running turn: it will not keep the context it took or built.
  ++model->kept_epoch;
  int32_t tokens = static_cast<int32_t>(model->kept_tokens.size());
  for (const auto &slot : model->warm_slots) tokens += static_cast<int32_t>(slot.tokens.size());
  model->release_kept();
  return tokens;
}
int32_t lab_gguf_wipe_kept(lab_gguf_model *model, int32_t *zeroed) {
  if (zeroed) *zeroed = -1;
  if (!model) return 0;
  std::lock_guard<std::mutex> lock(model->kept_mutex);
  ++model->kept_epoch;
  int32_t tokens = static_cast<int32_t>(model->kept_tokens.size());
  for (const auto &slot : model->warm_slots) tokens += static_cast<int32_t>(slot.tokens.size());
  model->release_kept();
  if (zeroed) *zeroed = model->last_release_zeroed;
  return tokens;
}
int32_t lab_gguf_release_partition(lab_gguf_model *model, const char *partition, int32_t *zeroed) {
  if (zeroed) *zeroed = -1;
  if (!model || !partition) return 0;
  std::lock_guard<std::mutex> lock(model->kept_mutex);
  ++model->kept_epoch;
  return model->release_partition(partition, zeroed);
}
size_t lab_gguf_trim_warm_slots(lab_gguf_model *model, size_t keep_slots, int32_t *evicted_slots) {
  if (evicted_slots) *evicted_slots = 0;
  if (!model) return 0;
  std::lock_guard<std::mutex> lock(model->kept_mutex);
  return model->trim_warm_slots(keep_slots, evicted_slots);
}
lab_gguf_model *lab_gguf_create_empty_for_testing(void) {
  return new (std::nothrow) lab_gguf_model();
}
bool lab_gguf_push_warm_slot_for_testing(lab_gguf_model *model, const char *partition, size_t state_bytes,
  size_t token_count) {
  if (!model || !partition || state_bytes == 0 || state_bytes > lab_gguf_model::kMaxWarmBytes || token_count == 0) {
    return false;
  }
  std::lock_guard<std::mutex> lock(model->kept_mutex);
  std::string key(partition);
  for (auto it = model->warm_slots.begin(); it != model->warm_slots.end();) {
    if (it->partition == key) {
      model->warm_slots_bytes -= it->state.size();
      lab_gguf_model::zero_warm_slot(*it);
      it = model->warm_slots.erase(it);
    } else {
      ++it;
    }
  }
  while (!model->warm_slots.empty()
    && (model->warm_slots.size() >= lab_gguf_model::kMaxWarmSlots
      || model->warm_slots_bytes + state_bytes > lab_gguf_model::kMaxWarmBytes)) {
    auto oldest = std::min_element(model->warm_slots.begin(), model->warm_slots.end(),
      [](const lab_gguf_model::WarmSlot &a, const lab_gguf_model::WarmSlot &b) { return a.last_used < b.last_used; });
    model->warm_slots_bytes -= oldest->state.size();
    lab_gguf_model::zero_warm_slot(*oldest);
    model->warm_slots.erase(oldest);
  }
  lab_gguf_model::WarmSlot slot;
  slot.partition = std::move(key);
  slot.n_ctx = 4096;
  slot.n_batch = 512;
  slot.n_ubatch = 128;
  slot.tokens.assign(token_count, 1);
  slot.total_pos = static_cast<llama_pos>(token_count);
  slot.pos_max = static_cast<llama_pos>(token_count) - 1;
  try { slot.state.assign(state_bytes, 0xA5); } catch (...) { return false; }
  slot.last_used = ++model->warm_clock;
  model->warm_slots_bytes += state_bytes;
  model->warm_slots.push_back(std::move(slot));
  return true;
}
void lab_gguf_warm_slot_stats_for_testing(lab_gguf_model *model, size_t *slot_count, size_t *total_bytes,
  uint64_t *kept_epoch) {
  if (slot_count) *slot_count = 0;
  if (total_bytes) *total_bytes = 0;
  if (kept_epoch) *kept_epoch = 0;
  if (!model) return;
  std::lock_guard<std::mutex> lock(model->kept_mutex);
  if (slot_count) *slot_count = model->warm_slots.size();
  if (total_bytes) *total_bytes = model->warm_slots_bytes;
  if (kept_epoch) *kept_epoch = model->kept_epoch;
}
bool lab_gguf_media_prefix_match_for_testing(
  const int32_t *cached_tokens, size_t cached_token_count,
  const lab_gguf_media_span_test *cached_spans, size_t cached_span_count, int32_t cached_total_pos,
  const int32_t *incoming_tokens, size_t incoming_token_count,
  const lab_gguf_media_span_test *incoming_spans, size_t incoming_span_count, int32_t incoming_total_pos,
  size_t *out_reused_tokens, int32_t *out_reused_pos) {
  if (out_reused_tokens) *out_reused_tokens = 0;
  if (out_reused_pos) *out_reused_pos = 0;
  auto build = [](const int32_t *toks, size_t n_toks, const lab_gguf_media_span_test *spans, size_t n_spans, int32_t total_pos) {
    lab_kept_sequence seq;
    if (toks && n_toks > 0) seq.tokens.assign(toks, toks + n_toks);
    if (spans && n_spans > 0) {
      seq.media_spans.reserve(n_spans);
      for (size_t i = 0; i < n_spans; ++i) {
        lab_media_span s;
        s.token_offset = spans[i].token_offset;
        s.token_count = spans[i].token_count;
        s.pos_start = static_cast<llama_pos>(spans[i].pos_start);
        s.pos_count = static_cast<llama_pos>(spans[i].pos_count);
        s.chunk_type = spans[i].chunk_type;
        s.non_causal = spans[i].non_causal;
        s.mrope = spans[i].mrope;
        if (spans[i].digest) s.digest = spans[i].digest;
        seq.media_spans.push_back(std::move(s));
      }
    }
    seq.total_pos = static_cast<llama_pos>(total_pos);
    return seq;
  };
  const auto cached = build(cached_tokens, cached_token_count, cached_spans, cached_span_count, cached_total_pos);
  const auto incoming = build(incoming_tokens, incoming_token_count, incoming_spans, incoming_span_count, incoming_total_pos);
  const auto match = lab_media_prefix_match(cached, incoming);
  if (out_reused_tokens) *out_reused_tokens = match.reused_tokens;
  if (out_reused_pos) *out_reused_pos = static_cast<int32_t>(match.reused_pos);
  return match.valid;
}
size_t lab_gguf_image_digest_for_testing(const uint8_t *rgb, uint32_t width, uint32_t height,
  char *hex_out, size_t hex_size) {
  if (!rgb || !hex_out || hex_size == 0) return 0;
  hex_out[0] = 0;
  const auto hex = lab_sha256_rgb24_hex(width, height, rgb);
  if (hex.empty() || hex.size() >= hex_size) return 0;
  std::memcpy(hex_out, hex.c_str(), hex.size() + 1);
  return hex.size();
}
bool lab_gguf_context_reuse_compatible_for_testing(
  uint32_t kept_n_ctx, int32_t kept_n_batch, uint32_t kept_n_ubatch, uint32_t kept_n_rs_seq,
  uint32_t req_n_ctx, int32_t req_n_batch, uint32_t req_n_ubatch, uint32_t req_n_rs_seq) {
  return lab_context_dims_compatible(kept_n_ctx, kept_n_batch, kept_n_ubatch, kept_n_rs_seq,
    req_n_ctx, req_n_batch, req_n_ubatch, req_n_rs_seq);
}
int32_t lab_gguf_guard_vision_spans_for_testing(
  const char *const *spellings_list, size_t control_count,
  const char *template_prefix, const char *user_content, const char *template_suffix,
  const char *media_marker,
  size_t *out_offsets, size_t *out_lengths, size_t capacity, size_t *out_count,
  char *outcome, size_t outcome_size) {
  if (out_count) *out_count = 0;
  if (outcome && outcome_size > 0) outcome[0] = 0;
  if (!spellings_list || !template_prefix || !user_content || !template_suffix || !out_count) return -1;
  lab_control_spellings s;
  std::unordered_set<size_t> lengths;
  for (size_t i = 0; i < control_count; ++i) {
    if (!spellings_list[i]) continue;
    std::string text(spellings_list[i]);
    if (text.size() < 2) continue;
    const auto id = static_cast<llama_token>(1000 + i);
    s.ids.emplace(text, id);
    s.texts.emplace(id, text);
    s.matched.emplace(text, id);
    lengths.insert(text.size());
    s.first_bytes.insert(static_cast<unsigned char>(text[0]));
  }
  s.lengths.assign(lengths.begin(), lengths.end());
  std::sort(s.lengths.rbegin(), s.lengths.rend());
  s.matched_lengths = s.lengths;

  common_chat_templates_inputs inputs;
  common_chat_msg msg;
  msg.role = "user";
  msg.content = user_content;
  inputs.messages = {msg};
  const std::string prefix(template_prefix);
  const std::string suffix(template_suffix);
  const std::string marker = media_marker ? std::string(media_marker) : std::string();
  const std::string rendered = prefix + msg.content + suffix;
  const auto guard = lab_guard_prompt_spans(s, inputs, rendered,
    [&](const common_chat_templates_inputs &marked) {
      return prefix + marked.messages[0].content + suffix;
    }, marker);
  if (outcome && outcome_size > 0) {
    std::snprintf(outcome, outcome_size, "%s", guard.outcome.c_str());
  }
  *out_count = guard.spans.size();
  if (guard.outcome == "fallback") return -1;
  if (guard.spans.size() > capacity) return 2;
  for (size_t i = 0; i < guard.spans.size(); ++i) {
    if (out_offsets) out_offsets[i] = guard.spans[i].first;
    if (out_lengths) out_lengths[i] = guard.spans[i].second;
  }
  return 0;
}
int32_t lab_gguf_kept_cache_info(lab_gguf_model *model, const char *partition, size_t *state_bytes,
  size_t *token_count, uint32_t *context_tokens, int32_t *batch_tokens) {
  if (!model || !partition || !state_bytes || !token_count || !context_tokens || !batch_tokens) return -1;
  if (model->batcher) return 2;
  std::lock_guard<std::mutex> lock(model->kept_mutex);
  if (!model->kept || model->kept_partition != partition || !model->kept_media_spans.empty()) return 1;
  *state_bytes = llama_state_seq_get_size(model->kept, 0);
  *token_count = model->kept_tokens.size();
  *context_tokens = model->kept_n_ctx;
  *batch_tokens = model->kept_n_batch;
  return *state_bytes > 0 && *token_count > 0 ? 0 : -1;
}
int32_t lab_gguf_kept_cache_export(lab_gguf_model *model, const char *partition, uint8_t *state_data,
  size_t state_capacity, int32_t *tokens, size_t token_capacity) {
  if (!model || !partition || !state_data || !tokens) return -1;
  std::lock_guard<std::mutex> lock(model->kept_mutex);
  if (model->batcher || !model->kept || model->kept_partition != partition || !model->kept_media_spans.empty()) return -1;
  const auto state_bytes = llama_state_seq_get_size(model->kept, 0);
  if (state_bytes == 0 || state_bytes != state_capacity || model->kept_tokens.empty()
    || model->kept_tokens.size() != token_capacity) return -1;
  const auto copied = llama_state_seq_get_data(model->kept, state_data, state_capacity, 0);
  if (copied != state_capacity) return -1;
  for (size_t i = 0; i < token_capacity; ++i) tokens[i] = model->kept_tokens[i];
  return 0;
}
int32_t lab_gguf_kept_cache_restore(lab_gguf_model *model, const char *partition, uint32_t context_tokens,
  int32_t batch_tokens, const uint8_t *state_data, size_t state_size, const int32_t *tokens,
  size_t token_count, char *error, size_t error_size) {
  if (!model || !partition || !state_data || !tokens || !error || error_size == 0) return 3;
  if (model->batcher) { fail(error, error_size, "Saved prompt slots are unavailable for batched GGUF models."); return 2; }
  if (context_tokens < 128 || context_tokens > 32768 || batch_tokens < 512 || batch_tokens > 32768
    || state_size == 0 || token_count == 0 || token_count >= context_tokens || token_count > 32768) {
    fail(error, error_size, "The saved GGUF cache has invalid context or token limits."); return 3;
  }
  const auto *vocab = llama_model_get_vocab(model->value);
  const auto vocabulary_size = vocab ? llama_vocab_n_tokens(vocab) : 0;
  if (vocabulary_size <= 0) { fail(error, error_size, "The loaded GGUF model has no usable vocabulary."); return 3; }
  for (size_t i = 0; i < token_count; ++i) {
    if (tokens[i] < 0 || tokens[i] >= vocabulary_size) {
      fail(error, error_size, "The saved GGUF cache contains a token outside the loaded vocabulary."); return 3;
    }
  }
  std::string restored_partition;
  try { restored_partition = partition; }
  catch (const std::exception &e) { fail(error, error_size, e.what()); return 1; }
  lab_owned_context candidate(nullptr, {model});
  auto clear_candidate = [&] {
    if (!candidate) return;
    llama_memory_clear(llama_get_memory(candidate.get()), true);
    llama_synchronize(candidate.get());
    candidate.reset();
  };
  try {
    auto params = llama_context_default_params();
    params.n_ctx = context_tokens; params.n_batch = static_cast<uint32_t>(batch_tokens);
    const uint32_t restored_ubatch = model->micro_batch_tokens > 0
      ? std::min<uint32_t>(static_cast<uint32_t>(model->micro_batch_tokens), params.n_batch)
      : std::min<uint32_t>(512, params.n_batch);
    params.n_ubatch = restored_ubatch;
    params.n_seq_max = 1; params.n_rs_seq = 0;
    params.type_k = model->kv_type_k == 8 ? GGML_TYPE_Q8_0 : (model->kv_type_k == 4 ? GGML_TYPE_Q4_0 : GGML_TYPE_F16); params.type_v = model->kv_type_v == 8 ? GGML_TYPE_Q8_0 : (model->kv_type_v == 4 ? GGML_TYPE_Q4_0 : GGML_TYPE_F16);
    params.n_threads = params.n_threads_batch = model->threads;
    params.offload_kqv = true; params.op_offload = true;
    params.flash_attn_type = model->flash_attn;
    if (params.flash_attn_type == LLAMA_FLASH_ATTN_TYPE_DISABLED && params.type_v != GGML_TYPE_F16) params.type_v = GGML_TYPE_F16;
    apply_moe_cache(model, params);
    candidate.reset(model->new_context(params));
    if (!candidate) { fail(error, error_size, "The Metal runtime could not allocate a GGUF context for this slot."); return 4; }
    apply_active_loras(model, candidate.get());
    auto *memory = llama_get_memory(candidate.get());
    llama_memory_clear(memory, true);
    const auto restored = llama_state_seq_set_data(candidate.get(), state_data, state_size, 0);
    if (restored != state_size || llama_memory_seq_pos_max(memory, 0) != static_cast<llama_pos>(token_count - 1)) {
      // llama.cpp may have filled part of the candidate before detecting corrupt state. Clear its
      // sequence and data buffers before releasing it; it never replaces the currently kept state.
      clear_candidate();
      fail(error, error_size, "The saved GGUF cache state is incomplete or does not match its token history.");
      return 1;
    }
    std::vector<llama_token> restored_tokens;
    restored_tokens.reserve(token_count);
    for (size_t i = 0; i < token_count; ++i) restored_tokens.push_back(tokens[i]);
    llama_synchronize(candidate.get());
    // Every allocation and validation happens before this commit point. Swap ownership only after
    // the candidate is complete, so a failed restore leaves both the prior context and history live.
    std::lock_guard<std::mutex> lock(model->kept_mutex);
    auto *previous = model->kept;
    model->kept = candidate.release();
    model->kept_tokens.swap(restored_tokens);
    model->kept_media_spans.clear();
    model->kept_total_pos = static_cast<llama_pos>(model->kept_tokens.size());
    model->kept_pos_max = static_cast<llama_pos>(model->kept_tokens.size()) - 1;
    model->kept_partition.swap(restored_partition);
    model->kept_n_ctx = context_tokens;
    model->kept_n_batch = batch_tokens;
    model->kept_n_ubatch = restored_ubatch;
    model->kept_n_rs_seq = 0;
    if (previous) { llama_synchronize(previous); model->free_context(previous); }
    return 0;
  } catch (const std::exception &e) {
    clear_candidate();
    fail(error, error_size, e.what()); return 1;
  } catch (...) {
    clear_candidate();
    fail(error, error_size, "The saved GGUF cache could not be restored."); return 1;
  }
}
void lab_gguf_offload(const lab_gguf_model *owner, int32_t *offloaded, int32_t *layers) {
  if (offloaded) *offloaded = owner ? owner->offloaded_layers : 0;
  if (layers) *layers = owner ? block_count(owner->value) : 0;
}
int32_t lab_gguf_cpu_threads(const lab_gguf_model *owner) { return owner ? owner->threads : 0; }
void lab_gguf_kv_cache_types(const lab_gguf_model *owner, int32_t *type_k, int32_t *type_v) {
  if (type_k) *type_k = owner ? owner->kv_type_k : 0;
  if (type_v) *type_v = owner ? owner->kv_type_v : 0;
}
size_t lab_gguf_cluster_placement(const lab_gguf_model *owner, char *out, size_t size) {
  if (!owner || owner->cluster_placement.empty() || !out || size <= owner->cluster_placement.size()) return 0;
  std::memcpy(out, owner->cluster_placement.data(), owner->cluster_placement.size());
  out[owner->cluster_placement.size()] = 0;
  return owner->cluster_placement.size();
}
void lab_gguf_placement(const lab_gguf_model *owner, uint64_t *host_bytes, uint64_t *metal_bytes, int32_t *cpu_layers) {
  if (host_bytes) *host_bytes = owner ? owner->host_weight_bytes : 0;
  if (metal_bytes) *metal_bytes = owner ? owner->metal_weight_bytes : 0;
  if (cpu_layers) *cpu_layers = owner ? owner->cpu_layers : 0;
}
int32_t lab_gguf_attach_draft(lab_gguf_model *target, lab_gguf_model *draft, char *error, size_t error_size) {
  auto refuse = [&](int32_t code, const std::string &message) { fail(error, error_size, message.c_str()); return code; };
  try {
    if (!target) return refuse(1, "No GGUF target model is loaded.");
    if (!draft) { target->draft = nullptr; return 0; }
    if (draft == target || draft->value == target->value)
      return refuse(1, "The draft model must be different from the GGUF target model.");
    if (target->batcher || draft->batcher) return refuse(2, "GGUF speculative decoding requires parallel: 1.");
    if (draft->draft) return refuse(2, "A GGUF draft model cannot have a draft model of its own.");
    if (lab_gguf_is_recurrent(draft))
      return refuse(2, "Recurrent and hybrid GGUF models cannot be draft models: their memory cannot remove rejected proposals. Choose a transformer GGUF from the target's family.");
    // llama.cpp's own draft-simple initialization decides whether the pair is compatible (vocabulary
    // type, BOS/EOS tokens and token texts), on two small contexts that live only for this check.
    auto small = [](lab_gguf_model *owner) {
      auto params = llama_context_default_params();
      params.n_ctx = 256; params.n_batch = 256; params.n_ubatch = 256; params.n_seq_max = 1;
      params.type_k = owner->kv_type_k == 8 ? GGML_TYPE_Q8_0 : (owner->kv_type_k == 4 ? GGML_TYPE_Q4_0 : GGML_TYPE_F16); params.type_v = owner->kv_type_v == 8 ? GGML_TYPE_Q8_0 : (owner->kv_type_v == 4 ? GGML_TYPE_Q4_0 : GGML_TYPE_F16);
      params.n_threads = params.n_threads_batch = owner->threads;
      params.flash_attn_type = owner->flash_attn;
    if (params.flash_attn_type == LLAMA_FLASH_ATTN_TYPE_DISABLED && params.type_v != GGML_TYPE_F16) params.type_v = GGML_TYPE_F16;
      return lab_owned_context(owner->new_context(params), {owner});
    };
    auto target_context = small(target);
    auto draft_context = small(draft);
    if (!target_context || !draft_context)
      return refuse(3, "The Metal runtime could not allocate the contexts that check the GGUF draft pair.");
    common_params_speculative params;
    params.types = {COMMON_SPECULATIVE_TYPE_DRAFT_SIMPLE};
    params.draft.n_max = 3;
    params.draft.ctx_tgt = target_context.get();
    params.draft.ctx_dft = draft_context.get();
    common_speculative *probe = nullptr;
    try {
      probe = common_speculative_init(params, 1);
    } catch (const std::exception &e) {
      return refuse(1, std::string("The draft model's vocabulary is not compatible with the GGUF target (llama.cpp: ")
        + e.what() + "). Choose a smaller draft from the same model family.");
    }
    if (!probe) return refuse(2, "llama.cpp could not initialize draft-model speculation for this pair.");
    common_speculative_free(probe);
    target->draft = draft;
    return 0;
  } catch (const std::exception &e) { return refuse(2, e.what()); }
  catch (...) { return refuse(2, "Native GGUF draft pairing failed."); }
}
namespace {
int32_t set_lora_adapters_impl(lab_gguf_model *owner, const char *const *paths, const float *scales,
  size_t count, bool testing_shell, char *error, size_t error_size) {
  if (!owner) { fail(error, error_size, "No GGUF model is loaded."); return 1; }
  if (count > lab_gguf_model::kMaxLoraAdapters) {
    fail(error, error_size, "At most 4 GGUF LoRA adapters may be active at once.");
    return 1;
  }
  if (count > 0 && (!paths || !scales)) {
    fail(error, error_size, "GGUF LoRA adapter paths and scales are required.");
    return 1;
  }
  std::vector<std::pair<std::string, float>> requested;
  requested.reserve(count);
  std::set<std::string> seen;
  for (size_t i = 0; i < count; ++i) {
    if (!paths[i] || paths[i][0] == '\0') {
      fail(error, error_size, "GGUF LoRA adapter path must not be empty.");
      return 1;
    }
    const float scale = scales[i];
    if (!std::isfinite(scale) || scale < -4.0f || scale > 4.0f) {
      fail(error, error_size, "GGUF LoRA adapter scale must be a finite number in [-4, 4].");
      return 1;
    }
    std::string path(paths[i]);
    if (!seen.insert(path).second) {
      fail(error, error_size, "Duplicate GGUF LoRA adapter path in stack.");
      return 1;
    }
    if (scale != 0.0f) requested.emplace_back(std::move(path), scale);
  }
  if (testing_shell && owner->value != nullptr) {
    fail(error, error_size, "The test LoRA hook operates only on empty test shell models.");
    return 1;
  }
  if (!testing_shell && !requested.empty() && owner->value == nullptr) {
    fail(error, error_size, "No GGUF model weights are loaded.");
    return -1;
  }

  std::vector<lab_gguf_model::LoadedLora> newly_loaded;
  std::vector<lab_gguf_model::LoadedLora> to_free;
  auto cleanup_new = [&] {
    for (auto &item : newly_loaded) {
      if (item.handle) llama_adapter_lora_free(item.handle);
    }
    newly_loaded.clear();
  };

  try {
    std::lock_guard<std::mutex> lora_lock(owner->lora_mutex);
    // Fast no-op check: exact same (path, scale) tuple leaves KV caches untouched.
    if (owner->active_loras.size() == requested.size()) {
      bool same = true;
      for (size_t i = 0; i < requested.size(); ++i) {
        if (owner->active_loras[i].path != requested[i].first || owner->active_loras[i].scale != requested[i].second) {
          same = false;
          break;
        }
      }
      if (same) return 0;
    }

    // Load any new .gguf LoRA files before mutating active state or KV caches.
    std::vector<lab_gguf_model::ActiveLora> next_active;
    next_active.reserve(requested.size());
    std::vector<llama_adapter_lora *> next_handles;
    std::vector<float> next_scales;
    next_handles.reserve(requested.size());
    next_scales.reserve(requested.size());

    for (const auto &spec : requested) {
      llama_adapter_lora *handle = nullptr;
      if (!testing_shell) {
        for (const auto &existing : owner->loaded_loras) {
          if (existing.path == spec.first) { handle = existing.handle; break; }
        }
        if (!handle) {
          handle = llama_adapter_lora_init(owner->value, spec.first.c_str());
          if (!handle) {
            cleanup_new();
            fail(error, error_size, "llama.cpp could not load the GGUF LoRA adapter (incompatible architecture, missing tensor or unreadable file).");
            return -1;
          }
          newly_loaded.push_back({spec.first, handle});
        }
        next_handles.push_back(handle);
        next_scales.push_back(spec.second);
      }
      next_active.push_back({spec.first, handle, spec.second});
    }

    // If a batched context exists, it must be idle; clear its KV memory and apply the new stack.
    if (owner->batcher) {
      if (!owner->batcher->apply_loras_when_idle(next_handles, next_scales)) {
        cleanup_new();
        fail(error, error_size, "Cannot change GGUF LoRA adapters while batched requests are active.");
        return -1;
      }
    }

    // Invalidate and zero the rolling kept KV cache and every warm KV slot so unadapted or
    // prior-adapter KV cache can never leak across adapter switches.
    {
      std::lock_guard<std::mutex> kept_lock(owner->kept_mutex);
      ++owner->kept_epoch;
      owner->release_kept();
    }

    // Commit newly loaded handles and retire any handles no longer referenced by next_active.
    for (auto &item : newly_loaded) owner->loaded_loras.push_back(std::move(item));
    newly_loaded.clear();
    owner->active_loras = std::move(next_active);

    std::set<std::string> active_paths;
    for (const auto &entry : owner->active_loras) active_paths.insert(entry.path);
    for (auto it = owner->loaded_loras.begin(); it != owner->loaded_loras.end();) {
      if (active_paths.find(it->path) == active_paths.end()) {
        to_free.push_back(std::move(*it));
        it = owner->loaded_loras.erase(it);
      } else {
        ++it;
      }
    }
  } catch (const std::exception &e) {
    cleanup_new();
    fail(error, error_size, e.what());
    return -1;
  } catch (...) {
    cleanup_new();
    fail(error, error_size, "Failed to configure GGUF LoRA adapters.");
    return -1;
  }
  for (auto &item : to_free) {
    if (item.handle) llama_adapter_lora_free(item.handle);
  }
  return 0;
}
}
int32_t lab_gguf_set_lora_adapters(lab_gguf_model *owner, const char *const *paths, const float *scales,
  size_t count, char *error, size_t error_size) {
  return set_lora_adapters_impl(owner, paths, scales, count, false, error, error_size);
}
void lab_gguf_clear_lora_adapters(lab_gguf_model *owner) {
  char error[128] = {0};
  set_lora_adapters_impl(owner, nullptr, nullptr, 0, owner && owner->value == nullptr, error, sizeof(error));
}
int32_t lab_gguf_active_lora_count(const lab_gguf_model *owner) {
  if (!owner) return 0;
  std::lock_guard<std::mutex> lock(const_cast<lab_gguf_model *>(owner)->lora_mutex);
  return static_cast<int32_t>(owner->active_loras.size());
}
int32_t lab_gguf_set_lora_adapters_for_testing(lab_gguf_model *owner, const char *const *paths, const float *scales,
  size_t count, char *error, size_t error_size) {
  return set_lora_adapters_impl(owner, paths, scales, count, true, error, error_size);
}
bool lab_gguf_set_flash_attention(lab_gguf_model *owner, int32_t mode) {
  if (!owner || owner->batcher || mode < -1 || mode > 1) return false;
  owner->flash_attn = static_cast<llama_flash_attn_type>(mode);
  return true;
}
namespace {
struct attention_probe {
  int fused = 0, metal = 0, cpu = 0, other = 0;
  // Fused nodes the Metal device supports wherever they ran: separates "no Metal kernel" from
  // "placed on the CPU" (specs/metal-flash-attention-toggle.md). -1 without a Metal device.
  int metal_capable = 0;
  ggml_backend_dev_t metal_device = nullptr;
  int64_t head_dim = 0;
};
// Scheduler eval callback: only the "ask" pass is used, and it never asks for data, so the graph
// still runs in whole splits. Each fused node's output buffer names the backend that computes it.
bool count_attention(ggml_tensor *t, bool ask, void *user) {
  if (!ask || !t || t->op != GGML_OP_FLASH_ATTN_EXT) return false;
  auto *probe = static_cast<attention_probe *>(user);
  ++probe->fused;
  if (t->src[0]) probe->head_dim = t->src[0]->ne[0];
  if (probe->metal_device && ggml_backend_dev_supports_op(probe->metal_device, t)) ++probe->metal_capable;
  const char *name = t->buffer ? ggml_backend_buft_name(ggml_backend_buffer_get_type(t->buffer)) : "";
  const std::string buft = name ? name : "";
  if (buft.rfind("MTL", 0) == 0 || buft.rfind("Metal", 0) == 0) ++probe->metal;
  else if (buft.rfind("CPU", 0) == 0) ++probe->cpu;
  else ++probe->other;
  return false;
}
int64_t declared_head_dim(const llama_model *model) {
  char arch[64] = {0}, value[32] = {0};
  if (llama_model_meta_val_str(model, "general.architecture", arch, sizeof arch) > 0) {
    const std::string key = std::string(arch) + ".attention.key_length";
    if (llama_model_meta_val_str(model, key.c_str(), value, sizeof value) > 0) return std::atoll(value);
  }
  const auto heads = llama_model_n_head(model);
  return heads > 0 ? llama_model_n_embd(model) / heads : 0;
}
}
size_t lab_gguf_probe_attention(lab_gguf_model *owner, char *out, size_t out_size) {
  if (!owner || !out || out_size == 0) return 0;
  try {
    attention_probe probe;
    probe.metal_device = metal_device();
    auto params = llama_context_default_params();
    params.n_ctx = 256; params.n_batch = 32; params.n_ubatch = 32; params.n_seq_max = 1;
    params.type_k = owner->kv_type_k == 8 ? GGML_TYPE_Q8_0 : (owner->kv_type_k == 4 ? GGML_TYPE_Q4_0 : GGML_TYPE_F16); params.type_v = owner->kv_type_v == 8 ? GGML_TYPE_Q8_0 : (owner->kv_type_v == 4 ? GGML_TYPE_Q4_0 : GGML_TYPE_F16);
    params.n_threads = params.n_threads_batch = owner->threads;
    params.offload_kqv = true; params.op_offload = true;
    params.flash_attn_type = owner->flash_attn;
    if (params.flash_attn_type == LLAMA_FLASH_ATTN_TYPE_DISABLED && params.type_v != GGML_TYPE_F16) params.type_v = GGML_TYPE_F16;
    params.cb_eval = count_attention; params.cb_eval_user_data = &probe;
    lab_owned_context context(owner->new_context(params), {owner});
    if (!context) return 0;
    apply_active_loras(owner, context.get());
    const auto *vocab = llama_model_get_vocab(owner->value);
    llama_token token = vocab ? llama_vocab_bos(vocab) : LLAMA_TOKEN_NULL;
    if (token == LLAMA_TOKEN_NULL) token = 0;
    if (llama_decode(context.get(), llama_batch_get_one(&token, 1)) != 0) return 0;
    llama_synchronize(context.get());
    const bool recurrent = llama_model_is_recurrent(owner->value);
    const common_json value = {{"fusedNodes", probe.fused}, {"metalNodes", probe.metal}, {"cpuNodes", probe.cpu},
      {"otherNodes", probe.other}, {"headDim", probe.head_dim > 0 ? probe.head_dim : declared_head_dim(owner->value)},
      {"metalCapableNodes", probe.metal_device ? probe.metal_capable : -1}, {"recurrent", recurrent}};
    const auto text = value.dump();
    if (text.size() >= out_size) return 0;
    std::memcpy(out, text.c_str(), text.size() + 1);
    return text.size();
  } catch (...) { return 0; }
}
bool lab_gguf_can_context_shift(lab_gguf_model *owner) {
  if (!owner) return false;
  auto params = llama_context_default_params();
  params.n_ctx = 256; params.n_batch = 64; params.n_ubatch = 64; params.n_seq_max = 1;
  params.flash_attn_type = owner->flash_attn;
    if (params.flash_attn_type == LLAMA_FLASH_ATTN_TYPE_DISABLED && params.type_v != GGML_TYPE_F16) params.type_v = GGML_TYPE_F16;
  lab_owned_context context(owner->new_context(params), {owner});
  return context && llama_memory_can_shift(llama_get_memory(context.get()));
}
bool lab_gguf_batching_fail_partition(lab_gguf_model *owner, const char *partition) {
  if (!owner || !owner->batcher || !partition) return false;
  std::lock_guard<std::mutex> lock(owner->batcher->mutex);
  owner->batcher->fail_partition = partition;
  return true;
}
bool lab_gguf_batching_verify_pages(lab_gguf_model *owner, bool on) {
  if (!owner || !owner->batcher) return false;
  owner->batcher->verify_pages = on;
  return true;
}
bool lab_gguf_batching_start(lab_gguf_model *owner, uint32_t context_tokens, int32_t slots, uint32_t pool_tokens,
  uint64_t *allocated_bytes, char *error, size_t error_size) {
  try {
    if (allocated_bytes) *allocated_bytes = 0;
    if (owner && owner->draft) throw std::runtime_error("GGUF speculative decoding requires parallel: 1.");
    if (!owner || owner->batcher || slots < 2 || slots > 8 || context_tokens < 128 || context_tokens > 1048576
      || static_cast<uint64_t>(context_tokens) * static_cast<uint64_t>(slots) > 4194304)
      throw std::runtime_error("Invalid GGUF batching settings.");
    const auto full = context_tokens * static_cast<uint32_t>(slots);
    if (pool_tokens == 0) pool_tokens = full;
    if (pool_tokens != full && (pool_tokens < context_tokens || pool_tokens > full || pool_tokens % 256 != 0))
      throw std::runtime_error("kvPoolTokens must hold one full request (contextTokens) and at most parallel × contextTokens, in steps of 256.");
    auto batcher = std::make_unique<lab_gguf_batcher>();
    batcher->per_seq = context_tokens; batcher->slots = slots;
    batcher->active.assign(static_cast<size_t>(slots), nullptr);
    // Copied cells keep their positions; sliding-window, recurrent and hybrid models would not.
    const bool plain_attention = !llama_model_is_recurrent(owner->value) && !llama_model_is_hybrid(owner->value)
      && llama_model_n_swa(owner->value) == 0;
    batcher->share_prefixes = plain_attention;
    // Paging copies a sequence's cells out and back; only one plain key/value cache is paged
    // (specs/orvlet-engine-gguf-kv-pages-row-1206.md).
    if (pool_tokens < full && !plain_attention)
      throw std::runtime_error("kvPoolTokens below parallel × contextTokens needs a GGUF model with plain attention (no sliding-window, recurrent or hybrid layers).");
    batcher->pool = pool_tokens;
    batcher->paging = pool_tokens < full;
    auto params = llama_context_default_params();
    params.n_ctx = pool_tokens;
    params.n_batch = lab_gguf_batcher::kBatch; params.n_ubatch = lab_gguf_batcher::kBatch;
    params.n_seq_max = static_cast<uint32_t>(slots); params.n_rs_seq = 0;
    params.kv_unified = true;
    params.type_k = owner->kv_type_k == 8 ? GGML_TYPE_Q8_0 : (owner->kv_type_k == 4 ? GGML_TYPE_Q4_0 : GGML_TYPE_F16); params.type_v = owner->kv_type_v == 8 ? GGML_TYPE_Q8_0 : (owner->kv_type_v == 4 ? GGML_TYPE_Q4_0 : GGML_TYPE_F16);
    params.n_threads = params.n_threads_batch = owner->threads;
    params.offload_kqv = true; params.op_offload = true;
    params.flash_attn_type = owner->flash_attn;
    if (params.flash_attn_type == LLAMA_FLASH_ATTN_TYPE_DISABLED && params.type_v != GGML_TYPE_F16) params.type_v = GGML_TYPE_F16;
    apply_moe_cache(owner, params);
    // What the context allocates (cells and compute buffers) is measured, so the Swift owner can
    // reserve it with the memory governor or refuse the load.
    const auto before = lab_process_memory(getpid());
    batcher->owner = owner;
    batcher->context = owner->new_context(params);
    if (!batcher->context) throw std::runtime_error("The Metal runtime could not allocate the batched GGUF context.");
    apply_active_loras(owner, batcher->context);
    const auto after = lab_process_memory(getpid());
    if (allocated_bytes) *allocated_bytes = after > before ? after - before : 0;
    const auto cells = lab_kv_cells_read(batcher->context, false, lab_gguf_batcher::kPageTokens);
    batcher->plain = cells.plain;
    if (batcher->paging && (!cells.plain || cells.size < pool_tokens))
      throw std::runtime_error("The batched GGUF context did not create one key/value pool of the requested size.");
    batcher->pool_stats.cells = cells.size;
    auto *raw = batcher.get();
    batcher->worker = std::thread([raw] { raw->loop(); });
    owner->batcher = batcher.release();
    return true;
  } catch (const std::exception &e) { fail(error, error_size, e.what()); return false; }
  catch (...) { fail(error, error_size, "Native GGUF batching failed to start."); return false; }
}
size_t lab_gguf_batching_stats(lab_gguf_model *owner, char *out, size_t size) {
  if (!owner || !owner->batcher || !out) return 0;
  auto *batcher = owner->batcher;
  int32_t running = 0, waiting = 0;
  lab_gguf_batcher::PoolStats pool;
  {
    std::lock_guard<std::mutex> lock(batcher->mutex);
    for (auto *job : batcher->active) if (job) ++running;
    waiting = static_cast<int32_t>(batcher->pending.size());
    pool = batcher->pool_stats;
  }
  common_json value = {{"slots", batcher->slots}, {"running", running}, {"waiting", waiting}, {"peak", batcher->peak.load()},
    {"steps", batcher->steps.load()}, {"sharedSteps", batcher->shared_steps.load()},
    {"sharedPromptTokens", batcher->shared_tokens.load()}, {"sharesPrefixes", batcher->share_prefixes}};
  if (batcher->plain) {
    value["kvPool"] = {{"pageTokens", lab_gguf_batcher::kPageTokens}, {"poolTokens", batcher->pool},
      {"paging", batcher->paging}, {"cells", pool.cells}, {"usedCells", pool.used},
      {"freeCells", pool.cells - std::min(pool.cells, pool.used)}, {"sharedCells", pool.shared}, {"span", pool.span},
      {"holes", pool.holes}, {"pagesUsed", pool.pages}, {"peakUsedCells", pool.peak_used}, {"pagedOut", pool.paged_out},
      {"pagedIn", pool.paged_in}, {"pagedOutBytes", pool.paged_out_bytes}, {"waitingPagedOut", pool.waiting}};
    if (batcher->verify_pages.load()) {
      value["kvPool"]["pagedInVerified"] = pool.verified;
      value["kvPool"]["pagedInMismatched"] = pool.mismatched;
      std::lock_guard<std::mutex> lock(batcher->mutex);
      if (!batcher->verify_detail.empty()) value["kvPool"]["pagedInMismatchDetail"] = batcher->verify_detail;
    }
  }
  const auto text = value.dump();
  if (text.size() >= size) return 0;
  std::memcpy(out, text.c_str(), text.size() + 1);
  return text.size();
}
uint64_t lab_gguf_weights_bytes(const lab_gguf_model *model) { return model ? llama_model_size(model->value) : 0; }
// Tokenizes a GGUF vision prompt through `mtmd_tokenize_from_parts`, keeping structural template
// tokens (`parse_special = true`) and media markers intact while neutralizing content-origin
// control-token spellings (`guarded_spans`) as ordinary text (`parse_special = false`).
static int32_t tokenize_vision_guarded(
  lab_gguf_model *owner,
  const mtmd_context *media_ctx,
  const llama_vocab *vocab,
  mtmd_input_chunks *chunks,
  const std::string &prompt,
  const std::vector<const mtmd_bitmap *> &bitmaps,
  const std::vector<std::pair<size_t, size_t>> &guarded_spans
) {
  const char *raw_marker = mtmd_get_marker(media_ctx);
  const std::string marker = (raw_marker && raw_marker[0] != '\0')
    ? std::string(raw_marker) : std::string(mtmd_default_marker());
  if (marker.empty()) return 2;

  std::vector<size_t> marker_offsets;
  size_t search_pos = 0;
  while (search_pos <= prompt.size()) {
    const size_t found = prompt.find(marker, search_pos);
    if (found == std::string::npos) break;
    marker_offsets.push_back(found);
    search_pos = found + marker.size();
  }
  if (marker_offsets.size() != bitmaps.size()) return 1;

  for (const auto &[span_start, span_len] : guarded_spans) {
    if (span_start > prompt.size() || span_len > prompt.size() - span_start) return 2;
    const size_t span_end = span_start + span_len;
    for (const size_t m_start : marker_offsets) {
      const size_t m_end = m_start + marker.size();
      if (span_start < m_end && m_start < span_end) return 2;
    }
  }

  std::deque<std::string> owned_strings;
  std::deque<mtmd_input_text> owned_texts;
  std::vector<mtmd_input_part> parts;
  const auto &spellings = control_spellings(owner);

  auto append_text_part = [&](std::string text, bool parse_special) {
    if (text.empty()) return;
    owned_strings.push_back(std::move(text));
    const std::string &ref = owned_strings.back();
    owned_texts.push_back(mtmd_input_text{ref.data(), ref.size(), false, parse_special});
    parts.push_back(mtmd_input_part{&owned_texts.back(), nullptr});
  };

  auto append_segment = [&](size_t seg_start, size_t seg_end) {
    size_t cursor = seg_start;
    for (const auto &[span_start, span_len] : guarded_spans) {
      const size_t span_end = span_start + span_len;
      if (span_end <= seg_start) continue;
      if (span_start >= seg_end) break;
      if (span_start > cursor) {
        append_text_part(prompt.substr(cursor, span_start - cursor), true);
      }
      std::vector<std::string> pieces;
      lab_ordinary_text_pieces(vocab, spellings, prompt.substr(span_start, span_len), pieces);
      for (auto &piece : pieces) {
        append_text_part(std::move(piece), false);
      }
      cursor = span_end;
    }
    if (cursor < seg_end) {
      append_text_part(prompt.substr(cursor, seg_end - cursor), true);
    }
  };

  size_t seg_start = 0;
  for (size_t i = 0; i < marker_offsets.size(); ++i) {
    append_segment(seg_start, marker_offsets[i]);
    parts.push_back(mtmd_input_part{nullptr, bitmaps[i]});
    seg_start = marker_offsets[i] + marker.size();
  }
  append_segment(seg_start, prompt.size());

  std::vector<const mtmd_input_part *> part_ptrs;
  part_ptrs.reserve(parts.size());
  for (const auto &part : parts) part_ptrs.push_back(&part);
  return mtmd_tokenize_from_parts(media_ctx, chunks, part_ptrs.data(), part_ptrs.size(), true);
}

static int32_t generate_rendered(lab_gguf_model *owner, const common_chat_params &chat, bool structured,
  uint32_t context_tokens, int32_t maximum_tokens, float temperature,
  lab_gguf_control *control, lab_gguf_snapshot snapshot, void *user, lab_gguf_usage *usage,
  char *result_json, size_t result_size, char *error, size_t error_size,
  mtmd_context *media_ctx = nullptr, const float *pcm = nullptr, size_t sample_count = 0,
  bool response_grammar = false, int32_t top_logprobs = -1, lab_gguf_token_logprobs logprobs = nullptr,
  lab_gguf_snapshot reasoning = nullptr, bool reasoning_control = false,
  const common_json *sampling_options = nullptr, bool raw_output = false,
  const std::vector<llama_token> *prompt_ids = nullptr, const mtmd_bitmap *image = nullptr,
  const std::vector<const mtmd_bitmap *> *images = nullptr,
  const std::vector<std::pair<size_t, size_t>> *guarded_spans = nullptr) {
  try {
    // Token identity qualification (specs/orvlet-engine-performance-qualification.md): literal input IDs
    // are prefilled as the Swift owner sent them (no template, BOS or tokenization), and the emitted
    // non-terminal IDs are returned with the answer as `token_ids`.
    const bool literal_input = sampling_options && sampling_options->is_object() && sampling_options->contains("input_token_ids");
    const bool capture_ids = sampling_options && sampling_options->is_object() && sampling_options->value("capture_token_ids", false);
    const std::string prompt_text = chat.prompt.str();
    if (!owner || !usage || context_tokens < 128 || context_tokens > 1048576
      || maximum_tokens < 1 || maximum_tokens > 1048576 || !std::isfinite(temperature)
      || temperature < 0 || temperature > 2 || (prompt_text.empty() && !literal_input) || prompt_text.size() > 16777216)
      throw std::runtime_error("Invalid GGUF generation limits.");
    *usage = {};
    if (cancelled(control)) return 1;
    const std::string &prompt = prompt_text;
    const auto n = static_cast<int32_t>(prompt.size());
    const auto *vocab = llama_model_get_vocab(owner->value);
    std::unique_ptr<mtmd_input_chunks, decltype(&mtmd_input_chunks_free)> chunks(nullptr, mtmd_input_chunks_free);
    std::unique_ptr<mtmd_bitmap, decltype(&mtmd_bitmap_free)> bitmap(nullptr, mtmd_bitmap_free);
    const bool has_vision_input = (images && !images->empty()) || image != nullptr;
    const bool has_audio_input = pcm != nullptr && sample_count > 0;
    const bool has_media = media_ctx != nullptr;
    const bool is_vision = has_media && has_vision_input;
    const bool is_audio = has_media && !has_vision_input && has_audio_input;
    if (has_media && !is_vision && !is_audio)
      throw std::runtime_error("Native media context requires image or audio input.");
    if (has_vision_input && has_audio_input)
      throw std::runtime_error("GGUF multimodal requests cannot mix image and audio input.");
    int tokens;
    llama_pos media_n_pos = 0;
    std::vector<llama_token> literal_ids;
    std::vector<llama_token> media_text_ids;
    lab_kept_sequence incoming_media_seq;
    if (literal_input) {
      if (has_media || !raw_output || !capture_ids || !prompt_text.empty() || !chat.grammar.empty())
        throw std::runtime_error("Literal input token IDs need the raw token identity qualification route.");
      const auto &values = sampling_options->at("input_token_ids");
      if (!values.is_array() || values.empty() || values.size() > 32768)
        throw std::runtime_error("Literal token IDs exceed qualification bounds.");
      const auto vocabulary = llama_vocab_n_tokens(vocab);
      literal_ids.reserve(values.size());
      for (const auto &value : values) {
        if (!value.is_number_integer()) throw std::runtime_error("Literal token IDs must be integers.");
        const auto id = value.get<int64_t>();
        if (id < 0 || id >= vocabulary) throw std::runtime_error("Literal input contains an ID outside the loaded model vocabulary.");
        literal_ids.push_back(static_cast<llama_token>(id));
      }
      tokens = static_cast<int>(literal_ids.size());
    } else if (has_media) {
      std::vector<const mtmd_bitmap *> bitmaps;
      if (images && !images->empty()) {
        bitmaps = *images;
      } else if (image) {
        bitmaps.push_back(image);
      } else {
        bitmap.reset(mtmd_bitmap_init_from_audio(sample_count, pcm));
        if (bitmap) bitmaps.push_back(bitmap.get());
      }
      chunks.reset(mtmd_input_chunks_init());
      if (bitmaps.empty() || !chunks) throw std::runtime_error("Cannot allocate native media input.");
      int32_t tok_rc = 0;
      if (is_vision && guarded_spans && !guarded_spans->empty()) {
        tok_rc = tokenize_vision_guarded(owner, media_ctx, vocab, chunks.get(), prompt, bitmaps, *guarded_spans);
      } else {
        mtmd_input_text text{prompt.data(), prompt.size(), true, true};
        tok_rc = mtmd_tokenize(media_ctx, chunks.get(), &text, bitmaps.data(), bitmaps.size());
      }
      if (tok_rc != 0) {
        if (tok_rc == 1 && is_vision)
          throw std::runtime_error("Image marker count in prompt does not match the number of images.");
        throw std::runtime_error(is_vision ? "Image tokenization failed." : "Qwen3-ASR audio tokenization failed.");
      }
      const auto count = mtmd_helper_get_n_tokens(chunks.get());
      media_n_pos = mtmd_helper_get_n_pos(chunks.get());
      const uint64_t required = std::max<uint64_t>(count, media_n_pos > 0 ? static_cast<uint64_t>(media_n_pos) : 0);
      if (required >= context_tokens) {
        fail(error, error_size, is_vision
          ? "The prompt and images fill this GGUF model's context, leaving no room for a response. Shorten the conversation or load the model with a longer context."
          : "Media input exceeds the native context window.");
        return 2;
      }
      tokens = static_cast<int>(count);
      const bool uses_mrope = mtmd_decode_use_mrope(media_ctx);
      const auto n_chunks = mtmd_input_chunks_size(chunks.get());
      incoming_media_seq.tokens.reserve(count);
      llama_pos cur_pos = 0;
      std::unordered_map<std::string, size_t> digest_ordinals;
      for (size_t i = 0; i < n_chunks; ++i) {
        const auto *chunk = mtmd_input_chunks_get(chunks.get(), i);
        const auto ctype = mtmd_input_chunk_get_type(chunk);
        if (ctype == MTMD_INPUT_CHUNK_TYPE_TEXT) {
          size_t text_count = 0;
          const auto *text_tokens = mtmd_input_chunk_get_tokens_text(chunk, &text_count);
          if (text_tokens && text_count > 0) {
            media_text_ids.insert(media_text_ids.end(), text_tokens, text_tokens + text_count);
            incoming_media_seq.tokens.insert(incoming_media_seq.tokens.end(), text_tokens, text_tokens + text_count);
            cur_pos += static_cast<llama_pos>(text_count);
          }
        } else {
          const size_t n_tok = mtmd_input_chunk_get_n_tokens(chunk);
          const llama_pos n_pos = mtmd_input_chunk_get_n_pos(chunk);
          const char *raw_id = mtmd_input_chunk_get_id(chunk);
          lab_media_span span;
          span.token_offset = incoming_media_seq.tokens.size();
          span.token_count = n_tok;
          span.pos_start = cur_pos;
          span.pos_count = n_pos;
          span.chunk_type = static_cast<int32_t>(ctype);
          span.non_causal = mtmd_decode_use_non_causal(media_ctx, chunk);
          span.mrope = uses_mrope;
          if (raw_id && raw_id[0] != '\0') {
            const size_t ord = digest_ordinals[raw_id]++;
            span.digest = std::string(raw_id) + "#" + std::to_string(ord);
          }
          incoming_media_seq.media_spans.push_back(std::move(span));
          incoming_media_seq.tokens.insert(incoming_media_seq.tokens.end(), n_tok, LLAMA_TOKEN_NULL);
          cur_pos += n_pos;
        }
      }
      incoming_media_seq.total_pos = cur_pos;
    } else if (prompt_ids && !prompt_ids->empty()) {
      // A guarded chat prompt (row 1694): content control-token spellings are ordinary tokens.
      tokens = static_cast<int>(prompt_ids->size());
    } else tokens = -llama_tokenize(vocab, prompt.data(), n, nullptr, 0, true, true);
    if (tokens <= 0) throw std::runtime_error("GGUF tokenization failed.");
    // Typed decisions must fit before prefill; no truncation or output-budget clamping.
    const bool full_context = sampling_options && sampling_options->is_object()
      && sampling_options->value("require_full_context", false);
    if (full_context && static_cast<uint64_t>(tokens) + maximum_tokens > context_tokens) {
      fail(error, error_size, "System One requires the complete prompt and candidate allowance to fit the context window. Input was not truncated."); return 2;
    }
    // Context shift (specs/orvlet-engine-context-shift.md): disabled explicitly on multimodal turns
    // because shifting KV positions across non-causal or M-RoPE media spans is unsafe.
    const bool shift_requested = !full_context && !has_media && sampling_options && sampling_options->is_object()
      && sampling_options->value("context_shift", false);
    const int64_t keep_option = shift_requested ? sampling_options->value("n_keep", static_cast<int64_t>(0)) : 0;
    std::vector<llama_token> ids;
    if (has_media) {
      ids = std::move(media_text_ids);
    } else if (literal_input) {
      ids = literal_ids;
    } else if (prompt_ids && !prompt_ids->empty()) {
      ids = *prompt_ids;
    } else {
      ids.resize(tokens);
      if (llama_tokenize(vocab, prompt.data(), n, ids.data(), tokens, true, true) != tokens)
        throw std::runtime_error("GGUF tokenization returned inconsistent output.");
    }
    // Tokens never discarded: n_keep (-1: the whole prompt), and always a beginning-of-sequence token.
    int32_t keep = keep_option < 0 ? tokens : static_cast<int32_t>(std::min<int64_t>(keep_option, tokens));
    // Without n_keep, a chat request keeps its system prompt and tools: the common prefix of the
    // prompt and the rendered leading system messages (keep_prompt, set by lab_gguf_generate_chat).
    const bool keep_guard = shift_requested && sampling_options->contains("keep_prompt");
    if (keep_guard) {
      const auto text = sampling_options->at("keep_prompt").get<std::string>();
      std::vector<llama_token> prefix;
      if (!text.empty()) {
        const auto count = -llama_tokenize(vocab, text.data(), static_cast<int32_t>(text.size()), nullptr, 0, true, true);
        if (count > 0) {
          prefix.resize(count);
          if (llama_tokenize(vocab, text.data(), static_cast<int32_t>(text.size()), prefix.data(), count, true, true) != count) prefix.clear();
        }
      }
      int32_t common = 0;
      while (common < tokens && static_cast<size_t>(common) < prefix.size() && prefix[common] == ids[common]) ++common;
      keep = common;
    }
    if (keep == 0 && llama_vocab_get_add_bos(vocab)) keep = 1;
    int32_t truncated_tokens = 0;
    if (static_cast<uint64_t>(tokens) >= context_tokens && keep_guard && static_cast<uint32_t>(keep + kShiftRoom) >= context_tokens) {
      fail(error, error_size, kKeepFills); return 2;
    }
    if (static_cast<uint64_t>(tokens) >= context_tokens && shift_requested && keep_option >= 0
        && static_cast<uint32_t>(keep) + 64 < context_tokens) {
      // llama.cpp's prompt truncation: keep `keep` tokens, then drop whole blocks of half the free
      // context from the middle, so the rest fits.
      const int32_t block = (static_cast<int32_t>(context_tokens) - keep) / 2;
      const int32_t erased = (tokens - keep - block) / block;
      const int32_t drop = erased * block;
      if (drop > 0) {
        ids.erase(ids.begin() + keep, ids.begin() + keep + drop);
        truncated_tokens = drop;
        tokens = static_cast<int>(ids.size());
      }
    }
    const uint64_t used_context = has_media
      ? std::max<uint64_t>(tokens, media_n_pos > 0 ? static_cast<uint64_t>(media_n_pos) : 0)
      : static_cast<uint64_t>(tokens);
    if (used_context >= context_tokens) {
      fail(error, error_size, "The prompt fills this GGUF model's context, leaving no room for a response. Shorten the conversation or load the model with a longer context."); return 2;
    }
    // With context shift, generation continues past the context; the limit is max_tokens alone.
    if (!shift_requested && used_context + maximum_tokens > context_tokens)
      maximum_tokens = static_cast<int32_t>(context_tokens - static_cast<uint32_t>(used_context));
    std::unique_ptr<llama_sampler, decltype(&llama_sampler_free)> sampler(
      llama_sampler_chain_init(llama_sampler_chain_default_params()), llama_sampler_free);
    if (temperature == 0) llama_sampler_chain_add(sampler.get(), llama_sampler_init_greedy());
    else {
      llama_sampler_chain_add(sampler.get(), llama_sampler_init_top_k(40));
      llama_sampler_chain_add(sampler.get(), llama_sampler_init_top_p(0.95f, 1));
      llama_sampler_chain_add(sampler.get(), llama_sampler_init_temp(temperature));
      llama_sampler_chain_add(sampler.get(), llama_sampler_init_dist(LLAMA_DEFAULT_SEED));
    }
    common_sampler_ptr tool_sampler;
    common_chat_parser_params parser(chat);
    if (structured) {
      // llama.cpp b11860 removed parser reasoning_format/parse_tool_calls flags: the auto-parser
      // arena built at template-apply time (reasoning_format AUTO, tools present) carries both.
      if (!chat.parser.empty()) parser.parser = chat.parser;
      common_params_sampling sampling;
      sampling.temp = temperature; sampling.top_k = 40; sampling.top_p = 0.95f;
      sampling.min_p = 0; sampling.penalty_repeat = 1.0f;
      if (sampling_options) {
        const auto &options = *sampling_options;
        if (!options.is_object()) throw std::runtime_error("Invalid GGUF sampling options.");
        sampling.top_k = options.value("top_k", sampling.top_k);
        sampling.top_p = options.value("top_p", sampling.top_p);
        sampling.min_p = options.value("min_p", sampling.min_p);
        sampling.seed = options.value("seed", sampling.seed);
        // llama.cpp reserves UINT32_MAX for entropy; an explicitly supplied seed must be repeatable.
        if (options.contains("seed") && sampling.seed == LLAMA_DEFAULT_SEED) sampling.seed = 0;
        sampling.penalty_repeat = options.value("repetition_penalty", sampling.penalty_repeat);
        sampling.penalty_present = options.value("presence_penalty", sampling.penalty_present);
        sampling.penalty_freq = options.value("frequency_penalty", sampling.penalty_freq);
        // The public API uses zero to disable repetition penalties, like MLX.
        if (sampling.penalty_repeat == 0) sampling.penalty_repeat = 1;
        // DRY (specs/orvlet-engine-runtime-parity.md, "DRY sampling"); validated by the Swift owner.
        sampling.dry_multiplier = options.value("dry_multiplier", sampling.dry_multiplier);
        sampling.dry_base = options.value("dry_base", sampling.dry_base);
        sampling.dry_allowed_length = options.value("dry_allowed_length", sampling.dry_allowed_length);
        sampling.dry_penalty_last_n = options.value("dry_penalty_last_n", sampling.dry_penalty_last_n);
        // -1 means the whole context. llama_sampler_init_dry clamps a negative window to 0, which turns
        // DRY off, so the loaded context length is passed instead (as llama.cpp's server does).
        if (sampling.dry_penalty_last_n < 0) sampling.dry_penalty_last_n = static_cast<int32_t>(context_tokens);
        if (options.contains("dry_sequence_breakers"))
          sampling.dry_sequence_breakers = options.at("dry_sequence_breakers").get<std::vector<std::string>>();
      }
      // A response-format grammar starts at the first generated token; the template's generation
      // prompt is not fed through it (it is not JSON).
      if (!chat.grammar.empty())
        sampling.grammar = {response_grammar ? COMMON_GRAMMAR_TYPE_USER : COMMON_GRAMMAR_TYPE_TOOL_CALLS, chat.grammar};
      sampling.grammar_lazy = chat.grammar_lazy;
      sampling.grammar_triggers = chat.grammar_triggers;
      sampling.generation_prompt = chat.generation_prompt;
      for (const auto &word : chat.preserved_tokens) {
        auto values = common_tokenize(vocab, word, false, true);
        if (values.size() == 1) sampling.preserved_tokens.insert(values[0]);
      }
      for (auto &trigger : sampling.grammar_triggers) {
        if (trigger.type != COMMON_GRAMMAR_TRIGGER_TYPE_WORD) continue;
        auto values = common_tokenize(vocab, trigger.value, false, true);
        // Ordinary text can also occur inside a merged token (for example
        // '{"'). Keep its text trigger so that such tokens activate grammar.
        // Only dedicated special tokens are safe to match by token identity.
        if (values.size() == 1 && (llama_vocab_get_attr(vocab, values[0])
            & (LLAMA_TOKEN_ATTR_CONTROL | LLAMA_TOKEN_ATTR_USER_DEFINED))) {
          sampling.preserved_tokens.insert(values[0]);
          trigger.type = COMMON_GRAMMAR_TRIGGER_TYPE_TOKEN; trigger.token = values[0];
        }
      }
      orvlet_gguf::configure_reasoning_budget(sampling, chat, sampling_options, reasoning_control,
        [vocab](const std::string & tag) { return common_tokenize(vocab, tag, false, true); });
      tool_sampler.reset(common_sampler_init(owner->value, sampling));
      if (!tool_sampler) throw std::runtime_error("Cannot initialize native GGUF tool sampling.");
      // Populate penalties with prompt history without advancing output grammar or reasoning state.
      for (const auto token : ids) common_sampler_accept(tool_sampler.get(), token, false);
    }
    // The caller's cache partition and stop sequences, sent by the Swift owner with the sampling
    // options (specs/orvlet-engine-serving.md).
    std::string partition;
    std::vector<std::string> stops;
    int32_t prefill_chunk = 512;
    bool keep_cache = false, prefill_only = false;
    if (sampling_options && sampling_options->is_object()) {
      // Cache warming (specs/orvlet-engine-cache-and-reasoning.md): evaluate the prompt, keep the
      // context, generate nothing.
      prefill_only = sampling_options->value("prefill_only", false);
      partition = sampling_options->value("partition", std::string());
      keep_cache = sampling_options->value("keep_cache", false);
      // The loaded model's prefill chunk (specs/orvlet-engine-runtime-parity.md, "Prefill chunk").
      prefill_chunk = sampling_options->value("prefill_chunk", 512);
      if (prefill_chunk < 32 || prefill_chunk > 2048 || prefill_chunk % 32 != 0) throw std::runtime_error("Invalid GGUF prefill chunk.");
      if (partition.size() > 128) throw std::runtime_error("Invalid GGUF cache partition.");
      if (sampling_options->contains("stop")) {
        stops = sampling_options->at("stop").get<std::vector<std::string>>();
        if (stops.size() > 16 || std::any_of(stops.begin(), stops.end(), [](const auto &stop) { return stop.size() > 1024; }))
          throw std::runtime_error("Invalid GGUF stop sequences.");
        stops.erase(std::remove_if(stops.begin(), stops.end(), [](const auto &stop) { return stop.empty(); }), stops.end());
      }
    }
    bool stop_hit = false;
    auto contains_stop = [&](const std::string &text, size_t from) {
      for (const auto &stop : stops) {
        const auto start = from > stop.size() ? from - stop.size() : 0;
        if (text.find(stop, start) != std::string::npos) return true;
      }
      return false;
    };
    // Streamed chat parsing runs at most every 30 ms (and at the end): parsing the whole output after
    // every token would make each step slower as the answer grows.
    auto last_parse = std::chrono::steady_clock::now() - std::chrono::hours(1);
    // Logit bias, banned strings, token healing and the power duty cycle (lab_gguf_rules.cpp).
    lab_gguf_rules rules(sampling_options, vocab);
    std::string output;
    // Row 1694: markers with a dedicated token id are recognised only by that id; the same text
    // spelled with ordinary tokens stays literal (lab_gguf_output_guard.hpp).
    lab_output_marker_guard markers;
    if (structured && !raw_output) markers.spellings = &control_spellings(owner);
    auto parse_output = [&](bool partial_parse) {
      markers.trim(output.size());
      auto parsed = common_chat_parse(common_chat_input(markers.guarded(output)), partial_parse, parser);
      lab_output_marker_guard::restore(parsed);
      return parsed;
    };
    // The emitted non-terminal token IDs, kept only for token identity qualification (bounded like MLX's).
    std::vector<llama_token> emitted;
    auto publish = [&](bool partial) {
      // A raw completion (added for the Orvlet Engine's /v1/completions) uses the full sampler but
      // publishes the text as generated, with no chat parsing; its result is {"content": text}.
      if (raw_output && !partial) {
        auto answer = common_json::object();
        answer["role"] = "assistant";
        answer["content"] = output;
        if (capture_ids) answer["token_ids"] = emitted;
        // An answer cut inside a UTF-8 sequence (at the token limit) is replaced, not refused.
        const auto encoded = answer.dump_safe();
        if (!result_json || encoded.size() >= result_size) throw std::runtime_error("GGUF raw response exceeds its buffer.");
        std::memcpy(result_json, encoded.c_str(), encoded.size() + 1);
      }
      if (!structured || raw_output)
        return !snapshot || snapshot(reinterpret_cast<const uint8_t *>(output.data()), partial ? rules.publishable(output) : output.size(), user);
      if (partial) {
        const auto now = std::chrono::steady_clock::now();
        if (now - last_parse < std::chrono::milliseconds(30)) return true;
        last_parse = now;
      }
      auto parsed = parse_output(partial);
      // A stop sequence in the answer text ends the request (its slot is freed at once).
      if (partial && !stops.empty() && contains_stop(parsed.content, 0)) stop_hit = true;
      if (!partial) {
        if (parsed.tool_calls.size() > 64) throw std::runtime_error("GGUF returned too many tool calls.");
        for (const auto &call : parsed.tool_calls) {
          if (call.name.empty() || call.name.size() > 128 || call.arguments.size() > 1048576
            || !common_json::parse(call.arguments).is_object())
            throw std::runtime_error("GGUF returned an invalid tool call.");
        }
        auto answer = parsed.to_json_oaicompat();
        if (capture_ids) answer["token_ids"] = emitted;
        auto encoded = answer.dump();
        if (!result_json || encoded.size() >= result_size)
          throw std::runtime_error("GGUF structured response exceeds its buffer.");
        std::memcpy(result_json, encoded.c_str(), encoded.size() + 1);
      }
      if (reasoning && !parsed.reasoning_content.empty()
          && !reasoning(reinterpret_cast<const uint8_t *>(parsed.reasoning_content.data()), parsed.reasoning_content.size(), user))
        return false;
      return !snapshot || snapshot(reinterpret_cast<const uint8_t *>(parsed.content.data()), parsed.content.size(), user);
    };
    // One sampled token, the same on the one-at-a-time path and in a batch (`idx` names the token's
    // logits row; -1 is the last). kContinue: decode `token` next; kLength: the output limit.
    constexpr int kContinue = lab_gguf_batcher::kContinue, kLength = lab_gguf_batcher::kLength;
    bool reasoning_forced = false;
    int32_t generated = 0;
    auto step = [&](llama_context *ctx, int32_t idx, llama_token &token) -> int {
      if (cancelled(control)) return 1;
      // Retried each token until the sampler is counting (inside the reasoning); then it forces.
      if (structured && !reasoning_forced && control && control->end_reasoning.load())
        reasoning_forced = common_sampler_reasoning_budget_force(tool_sampler.get());
      rules.before_sample(ctx, idx, generated);
      token = structured ? common_sampler_sample(tool_sampler.get(), ctx, idx)
                         : llama_sampler_sample(sampler.get(), ctx, idx);
      if (structured) common_sampler_accept(tool_sampler.get(), token, true);
      if (llama_vocab_is_eog(vocab, token)) return publish(false) ? 0 : 1;
      if (top_logprobs >= 0 && logprobs) {
        const auto *logits = llama_get_logits_ith(ctx, idx);
        if (!logits) throw std::runtime_error("GGUF logits are unavailable for log-probabilities.");
        auto json = token_logprobs_json(vocab, logits, llama_vocab_n_tokens(vocab), token, top_logprobs);
        if (!logprobs(json.data(), json.size(), user)) return 1;
      }
      int size = llama_token_to_piece(vocab, token, nullptr, 0, 0, true);
      if (size > 0 || size < -65536) throw std::runtime_error("Invalid GGUF token size.");
      std::vector<char> piece(-size);
      if (!piece.empty() && llama_token_to_piece(vocab, token, piece.data(), static_cast<int32_t>(piece.size()), 0, true) != -size)
        throw std::runtime_error("GGUF token decoding failed.");
      const auto previous = output.size();
      if (!piece.empty()) output.append(piece.data(), piece.size());
      if (markers.spellings) markers.appended(vocab, token, previous, output.size());
      if (output.size() > 4194304) throw std::runtime_error("GGUF response exceeds the text limit.");
      if (std::string rollback; rules.after_token(output, rollback)) {
        if (!result_json || rollback.size() >= result_size) throw std::runtime_error("GGUF rollback exceeds its buffer.");
        std::memcpy(result_json, rollback.c_str(), rollback.size() + 1);
        return LAB_GGUF_ROLLBACK;
      }
      // Raw text is checked at once; chat answers when they are parsed (publish).
      if (raw_output && !stops.empty() && contains_stop(output, previous)) stop_hit = true;
      usage->output_tokens++;
      if (capture_ids) {
        if (emitted.size() >= 4096) throw std::runtime_error("Token identity qualification is limited to 4096 output tokens.");
        emitted.push_back(token);
      }
      for (const auto &suffix : chat.additional_stops) {
        if (!suffix.empty() && output.size() >= suffix.size()
          && output.compare(output.size() - suffix.size(), suffix.size(), suffix) == 0) {
          output.resize(output.size() - suffix.size());
          return publish(false) ? 0 : 1;
        }
      }
      if (!stop_hit && !publish(true)) return 1;
      if (stop_hit) return publish(false) ? 0 : 1;
      if (++generated == maximum_tokens) { usage->length_limit = true; return kLength; }
      return kContinue;
    };
    // After the output limit: an answer holding a tool call is refused, text is returned.
    auto finish = [&]() -> int {
      if (cancelled(control)) return 1;
      if (structured && !raw_output && usage->length_limit) {
        // A text answer cut at the limit is returned (finish_reason "length", as the MLX path does);
        // only an answer holding a tool call, complete or not, is refused so no cut call is dispatched.
        bool calls = false;
        try { calls = !parse_output(false).tool_calls.empty(); } catch (...) { calls = true; }
        if (calls) {
          fail(error, error_size, "GGUF reached its output limit before completing a response. No tool from this step was executed.");
          return 3;
        }
      }
      return publish(false) ? 0 : 1;
    };
    if (prefill_only && (owner->batcher || has_media || !keep_cache))
      throw std::runtime_error("Only a one-at-a-time GGUF load with prompt reuse can warm its cache.");
    // Self-speculation and target-native MTP (specs/orvlet-engine-self-speculative-decoding-v153-row-1224.md):
    // proposals are verified by this request's own sampler on the one-at-a-time path.
    const auto speculation = lab_gguf_self_spec::parse(sampling_options);
    if (speculation.requested() && owner->batcher && !has_media)
      throw std::runtime_error("Self-speculation and GGUF MTP need a one-at-a-time load; this model serves requests in a batch.");
    if (speculation.kind == lab_gguf_self_spec::kDraftMTP && owner->mtp_layers <= 0)
      throw std::runtime_error("self_speculative.type draft-mtp needs a GGUF loaded with its own MTP layers.");
    // Draft-model speculation (specs/orvlet-engine-gguf-speculative-decoding-v153-row-653.md).
    const bool draft_request = speculation.kind == lab_gguf_self_spec::kDraftModel;
    if (draft_request && !owner->draft)
      throw std::runtime_error("self_speculative.type draft-model needs a GGUF target loaded with a draft model.");
    bool speculating = speculation.requested() && !has_media && !prefill_only && !shift_requested;
    int32_t fallback = !speculation.requested() ? lab_gguf_self_spec::kNotRequested
      : speculating ? lab_gguf_self_spec::kUsed : lab_gguf_self_spec::kRequestShape;
    if (speculating && draft_request) {
      // The draft proposes from the target's token IDs, so both vocabularies must read this prompt as
      // the same IDs; otherwise the request decodes target-only and says why.
      const auto *draft_vocab = llama_model_get_vocab(owner->draft->value);
      const auto count = -llama_tokenize(draft_vocab, prompt.data(), n, nullptr, 0, true, true);
      bool same = count > 0 && static_cast<size_t>(count) == ids.size();
      if (same) {
        std::vector<llama_token> draft_ids(static_cast<size_t>(count));
        same = llama_tokenize(draft_vocab, prompt.data(), n, draft_ids.data(), count, true, true) == count && draft_ids == ids;
      }
      if (!same) { speculating = false; fallback = lab_gguf_self_spec::kTokenizer; }
    }
    // Qualification measures the ordinary one-at-a-time decode only: no batch, speculation, context
    // shift, kept cache, warming or per-token rules, so the IDs are exactly what that loop sampled.
    if ((literal_input || capture_ids) && (owner->batcher || has_media || speculation.requested() || shift_requested
        || prefill_only || keep_cache || sampling_options->contains("logit_bias") || sampling_options->contains("banned_strings")
        || sampling_options->contains("first_token_ban") || sampling_options->contains("first_token_prefix")))
      throw std::runtime_error("Token identity qualification needs an ordinary one-at-a-time GGUF turn.");
    usage->spec_type = speculating ? speculation.kind : lab_gguf_self_spec::kNone;
    usage->spec_fallback = fallback;
    const bool recurrent = lab_gguf_is_recurrent(owner);
    // Candidates per round. A recurrent or hybrid target keeps one state snapshot per candidate so a
    // rejected one can be rolled back; those snapshots are bounded.
    const int32_t round_limit = !speculating ? 0
      : recurrent ? std::min(speculation.max_tokens, lab_gguf_self_spec::kMaximumRecurrentRollback) : speculation.max_tokens;
    const bool mtp_request = speculating && speculation.kind == lab_gguf_self_spec::kDraftMTP;
    if (owner->batcher && !has_media) {
      // Continuous batching (specs/orvlet-engine-serving.md): the forward passes are shared with the
      // other running requests; this request's sampling and callbacks stay its own.
      if (context_tokens != owner->batcher->per_seq)
        throw std::runtime_error("This GGUF request's context does not match the batched load.");
      lab_gguf_batch_job job;
      job.ids = ids; job.control = control; job.step = step; job.partition = partition;
      job.chunk_limit = std::min(prefill_chunk, lab_gguf_batcher::kBatch);
      job.shift = shift_requested; job.keep = keep; job.keep_guard = keep_guard;
      const int status = owner->batcher->run(job);
      usage->prompt_tokens = tokens;
      usage->cached_tokens = job.shared;
      usage->context_shifts = job.shifts; usage->discarded_tokens = job.discarded; usage->truncated_tokens = truncated_tokens;
      if (status == kLength) { usage->length_limit = true; return finish(); }
      if (status == 2) { fail(error, error_size, job.error.c_str()); return 2; }
      if (status == -1) throw std::runtime_error(job.error.empty() ? "Native GGUF batched generation failed." : job.error);
      return status;
    }
    auto params = llama_context_default_params();
    // Row 2289: a streamed (or explicitly grouped) load evaluates the whole prefill chunk as one
    // micro-batch, so each layer runs once over the group and its experts are read once per group.
    params.n_ctx = context_tokens;
    const uint32_t batch_cap = owner->batch_tokens > 0
      ? static_cast<uint32_t>(owner->batch_tokens) : static_cast<uint32_t>(std::max(512, prefill_chunk));
    params.n_batch = owner->batch_tokens > 0
      ? batch_cap : std::max<uint32_t>(batch_cap, static_cast<uint32_t>(prefill_chunk));
    if (owner->micro_batch_tokens > 0) {
      const uint32_t requested_ubatch = static_cast<uint32_t>(owner->micro_batch_tokens);
      if (owner->batch_tokens == 0 && params.n_batch < requested_ubatch) {
        params.n_batch = requested_ubatch;
      }
      params.n_ubatch = std::min<uint32_t>(requested_ubatch, params.n_batch);
    } else {
      params.n_ubatch = owner->grouped_prefill
        ? std::min<uint32_t>(static_cast<uint32_t>(prefill_chunk), params.n_batch)
        : std::min<uint32_t>(512, params.n_batch);
    }
    if (has_media && chunks) {
      // Non-causal image attention models (e.g., Gemma 3, Pixtral, Mistral) require n_ubatch >= image chunk tokens.
      uint32_t required_ubatch = 0;
      const auto n_chunks = mtmd_input_chunks_size(chunks.get());
      for (size_t i = 0; i < n_chunks; ++i) {
        const auto *chunk = mtmd_input_chunks_get(chunks.get(), i);
        if (mtmd_input_chunk_get_type(chunk) != MTMD_INPUT_CHUNK_TYPE_TEXT
            && mtmd_decode_use_non_causal(media_ctx, chunk)) {
          required_ubatch = std::max<uint32_t>(required_ubatch, static_cast<uint32_t>(mtmd_input_chunk_get_n_tokens(chunk)));
        }
      }
      if (required_ubatch > 0) {
        const uint32_t bounded = std::min<uint32_t>(required_ubatch, context_tokens);
        params.n_batch = std::max(params.n_batch, bounded);
        params.n_ubatch = std::max(params.n_ubatch, bounded);
      }
    }
    // Kept in sync with GGUFModelMetadata's cache/state estimate; the rollback snapshots of a
    // speculative turn on a recurrent model are reserved by the Swift owner with the turn.
    params.n_seq_max = 1; params.n_rs_seq = recurrent ? static_cast<uint32_t>(round_limit) : 0;
    params.type_k = owner->kv_type_k == 8 ? GGML_TYPE_Q8_0 : (owner->kv_type_k == 4 ? GGML_TYPE_Q4_0 : GGML_TYPE_F16); params.type_v = owner->kv_type_v == 8 ? GGML_TYPE_Q8_0 : (owner->kv_type_v == 4 ? GGML_TYPE_Q4_0 : GGML_TYPE_F16);
    params.n_threads = params.n_threads_batch = owner->threads;
    params.offload_kqv = true; params.op_offload = true;
    params.flash_attn_type = owner->flash_attn;
    if (params.flash_attn_type == LLAMA_FLASH_ATTN_TYPE_DISABLED && params.type_v != GGML_TYPE_F16) params.type_v = GGML_TYPE_F16;
    apply_moe_cache(owner, params);
    // The rolling prompt cache (specs/orvlet-engine-context-shift.md): solo text and GGUF vision
    // turns reuse the kept llama_context and safely gate KV prefix reuse on exact tokens + SHA-256
    // media digests + chunk positions. Audio transcription, batched loads and MTP never keep one.
    const bool rolling = keep_cache && !is_audio && !owner->batcher && !partition.empty() && !mtp_request;
    lab_kept_sequence cached_seq;
    llama_pos cached_pos_max = -1;
    uint32_t actual_n_ubatch = params.n_ubatch;
    lab_owned_context context(nullptr, {owner});
    uint64_t turn_epoch = 0;
    bool took_kept = false;
    bool has_restored_slot = false;
    lab_gguf_model::WarmSlot restored_slot;
    {
      std::lock_guard<std::mutex> lock(owner->kept_mutex);
      turn_epoch = owner->kept_epoch;
      const bool same_dims = owner->kept
        && lab_context_dims_compatible(owner->kept_n_ctx, owner->kept_n_batch, owner->kept_n_ubatch, owner->kept_n_rs_seq,
             context_tokens, static_cast<int32_t>(params.n_batch), params.n_ubatch, params.n_rs_seq);
      if (rolling && same_dims && owner->kept_partition == partition) {
        // Fast path: consecutive turn on the same partition reuses the live context directly.
        context.reset(owner->kept);
        cached_seq.tokens = std::move(owner->kept_tokens);
        cached_seq.media_spans = std::move(owner->kept_media_spans);
        cached_seq.total_pos = owner->kept_total_pos > 0
          ? owner->kept_total_pos
          : static_cast<llama_pos>(cached_seq.tokens.size());
        cached_pos_max = owner->kept_pos_max;
        actual_n_ubatch = owner->kept_n_ubatch;
        owner->reset_kept_metadata();
        took_kept = true;
      } else if (rolling) {
        // Warm swap path: stash the previous partition's populated KV state into warm_slots,
        // look up any warm slot for the incoming partition, and reuse the live context if dims match.
        if (owner->kept && !owner->kept_tokens.empty() && owner->kept_partition != partition) {
          owner->stash_kept_to_warm_slots();
        }
        has_restored_slot = owner->take_warm_slot(partition, context_tokens, static_cast<int32_t>(params.n_batch),
          params.n_rs_seq, restored_slot);
        if (same_dims) {
          context.reset(owner->kept);
          actual_n_ubatch = owner->kept_n_ubatch;
          owner->reset_kept_metadata();
          llama_memory_clear(llama_get_memory(context.get()), false);
          took_kept = true;
        } else {
          owner->release_kept_context_only();
        }
      } else {
        if (owner->kept && !owner->kept_tokens.empty()) {
          owner->stash_kept_to_warm_slots();
        }
        owner->release_kept_context_only();
      }
    }
    if (!took_kept) {
      context.reset(owner->new_context(params));
      actual_n_ubatch = params.n_ubatch;
    }
    if (!context) throw std::runtime_error("The Metal runtime could not allocate this GGUF context.");
    apply_active_loras(owner, context.get());
    if (took_kept && !has_restored_slot && !cached_seq.tokens.empty()) {
      auto *memory = llama_get_memory(context.get());
      const llama_pos expected_max = cached_pos_max >= 0
        ? cached_pos_max
        : static_cast<llama_pos>(cached_seq.tokens.size() - 1);
      if (llama_memory_seq_pos_max(memory, 0) != expected_max || !cached_seq.validate()) {
        llama_memory_clear(memory, false);
        cached_seq.clear();
      }
    }
    if (has_restored_slot) {
      auto *memory = llama_get_memory(context.get());
      llama_memory_clear(memory, false);
      const size_t restored_bytes = llama_state_seq_set_data(context.get(), restored_slot.state.data(),
        restored_slot.state.size(), 0);
      const llama_pos expected_max = restored_slot.pos_max >= 0
        ? restored_slot.pos_max
        : static_cast<llama_pos>(restored_slot.tokens.size() - 1);
      if (restored_bytes == restored_slot.state.size()
          && llama_memory_seq_pos_max(memory, 0) == expected_max) {
        cached_seq.tokens = std::move(restored_slot.tokens);
        cached_seq.media_spans = std::move(restored_slot.media_spans);
        cached_seq.total_pos = restored_slot.total_pos > 0
          ? restored_slot.total_pos
          : static_cast<llama_pos>(cached_seq.tokens.size());
        if (!cached_seq.validate()) {
          llama_memory_clear(memory, false);
          cached_seq.clear();
        }
      } else {
        llama_memory_clear(memory, false);
      }
      lab_gguf_model::zero_warm_slot(restored_slot);
    }
    // Synchronize before destructing either context or the caller's memory lease,
    // including every early return and exception below.
    struct Join { llama_context *value; ~Join() { llama_synchronize(value); } } join{context.get()};
    // This request's proposer (and, for MTP, the head's own context). Declared after the target context,
    // so it is freed first on every exit path.
    std::unique_ptr<lab_gguf_self_spec::proposer> proposer;
    if (speculating) {
      auto *draft = draft_request ? owner->draft : nullptr;
      proposer = std::make_unique<lab_gguf_self_spec::proposer>(speculation, owner->value, context.get(),
        owner->flash_attn, static_cast<int32_t>(params.n_threads), draft ? draft->value : nullptr,
        draft ? draft->flash_attn : LLAMA_FLASH_ATTN_TYPE_AUTO, draft ? draft->threads : 0,
        [control] { return cancelled(control); });
    }
    llama_pos media_position = 0;
    if (has_media) {
      auto *prompt_memory = llama_get_memory(context.get());
      const auto match = is_vision
        ? lab_media_prefix_match(cached_seq, incoming_media_seq)
        : lab_media_prefix_result{};
      size_t reused_tokens = match.reused_tokens;
      llama_pos reused_pos = match.reused_pos;
      if (reused_tokens > 0) {
        if (!llama_memory_seq_rm(prompt_memory, 0, reused_pos, -1)) {
          llama_memory_clear(prompt_memory, true);
          reused_tokens = 0;
          reused_pos = 0;
        } else {
          const llama_pos pos_max = llama_memory_seq_pos_max(prompt_memory, 0);
          if (pos_max < 0 || pos_max >= reused_pos) {
            llama_memory_clear(prompt_memory, true);
            reused_tokens = 0;
            reused_pos = 0;
          }
        }
      } else {
        llama_memory_clear(prompt_memory, false);
      }
      media_position = reused_pos;
      usage->cached_tokens = static_cast<int32_t>(reused_tokens);
      int32_t evaluated = static_cast<int32_t>(reused_tokens);
      if (control && control->progress) control->progress(evaluated, tokens, control->progress_user);

      const auto count = mtmd_input_chunks_size(chunks.get());
      const int32_t eval_batch = static_cast<int32_t>(params.n_batch);
      size_t chunk_tok_offset = 0;
      for (size_t i = 0; i < count; ++i) {
        if (cancelled(control)) return 1;
        const auto *chunk = mtmd_input_chunks_get(chunks.get(), i);
        const size_t chunk_n_tok = mtmd_input_chunk_get_n_tokens(chunk);
        const size_t chunk_end_tok = chunk_tok_offset + chunk_n_tok;
        const bool is_last_chunk = (i + 1 == count);
        if (chunk_end_tok <= reused_tokens) {
          chunk_tok_offset = chunk_end_tok;
          continue;
        }
        if (mtmd_input_chunk_get_type(chunk) == MTMD_INPUT_CHUNK_TYPE_TEXT && chunk_tok_offset < reused_tokens) {
          // Prefix ended inside this text chunk: decode only its uncached tail at explicit positions.
          size_t text_count = 0;
          const auto *text_tokens = mtmd_input_chunk_get_tokens_text(chunk, &text_count);
          const size_t local_start = reused_tokens - chunk_tok_offset;
          const int32_t text_step = std::max<int32_t>(1, std::min(eval_batch, prefill_chunk));
          auto text_batch = llama_batch_init(text_step, 0, 1);
          struct TextBatchGuard { llama_batch value; ~TextBatchGuard() { llama_batch_free(value); } } tb{text_batch};
          for (size_t pos_in_chunk = local_start; pos_in_chunk < text_count; pos_in_chunk += static_cast<size_t>(text_step)) {
            if (cancelled(control)) return 1;
            const size_t slice = std::min<size_t>(static_cast<size_t>(text_step), text_count - pos_in_chunk);
            tb.value.n_tokens = static_cast<int32_t>(slice);
            for (size_t k = 0; k < slice; ++k) {
              tb.value.token[k] = text_tokens[pos_in_chunk + k];
              tb.value.pos[k] = media_position++;
              tb.value.n_seq_id[k] = 1;
              tb.value.seq_id[k][0] = 0;
              tb.value.logits[k] = (is_last_chunk && pos_in_chunk + k + 1 == text_count);
            }
            if (llama_decode(context.get(), tb.value) != 0)
              throw std::runtime_error(is_vision
                ? "Metal vision encoder/decoder evaluation failed."
                : "Metal speech encoder/decoder evaluation failed.");
            evaluated += static_cast<int32_t>(slice);
            if (control && control->progress) control->progress(std::min(evaluated, tokens), tokens, control->progress_user);
          }
          chunk_tok_offset = chunk_end_tok;
          continue;
        }
        {
          std::lock_guard<std::mutex> media_lock(owner->media_mutex);
          if (mtmd_helper_eval_chunk_single(media_ctx, context.get(), chunk, media_position, 0, eval_batch,
              is_last_chunk, &media_position) != 0)
            throw std::runtime_error(is_vision
              ? "Metal vision encoder/decoder evaluation failed."
              : "Metal speech encoder/decoder evaluation failed.");
        }
        evaluated += static_cast<int32_t>(chunk_n_tok);
        chunk_tok_offset = chunk_end_tok;
        if (control && control->progress) control->progress(std::min(evaluated, tokens), tokens, control->progress_user);
      }
    } else {
      auto *prompt_memory = llama_get_memory(context.get());
      // Reuse: the common prefix, then (llama.cpp's cache reuse) runs of at least kReuseRun kept
      // tokens found later in the prompt, moved to their new positions instead of evaluated again.
      int32_t reused = 0;
      const bool cached_had_media = !cached_seq.media_spans.empty();
      if (!cached_seq.tokens.empty()) {
        if (cached_had_media) {
          // Previous turn held media chunks: only allow exact prefix reuse on leading text tokens
          // before the first media chunk; never shift across media spans.
          lab_kept_sequence text_incoming;
          text_incoming.tokens = ids;
          text_incoming.total_pos = static_cast<llama_pos>(ids.size());
          const auto match = lab_media_prefix_match(cached_seq, text_incoming);
          reused = static_cast<int32_t>(match.reused_tokens);
        } else {
          auto &cached = cached_seq.tokens;
          const auto limit = std::min<size_t>(cached.size(), static_cast<size_t>(tokens - 1));
          while (static_cast<size_t>(reused) < limit && cached[reused] == ids[reused]) ++reused;
          constexpr size_t kReuseRun = 64;
          if (llama_memory_can_shift(prompt_memory)) {
            size_t head_c = reused, head_p = reused;
            while (head_c < cached.size() && head_p + 1 < ids.size()) {
              size_t match = 0;
              while (head_c + match < cached.size() && head_p + match + 1 < ids.size() && cached[head_c + match] == ids[head_p + match]) ++match;
              if (match >= kReuseRun) {
                const auto shift = static_cast<llama_pos>(head_p) - static_cast<llama_pos>(head_c);
                llama_memory_seq_rm(prompt_memory, 0, static_cast<llama_pos>(head_p), static_cast<llama_pos>(head_c));
                llama_memory_seq_add(prompt_memory, 0, static_cast<llama_pos>(head_c), static_cast<llama_pos>(head_c + match), shift);
                for (size_t i = 0; i < match; ++i) cached[head_p + i] = cached[head_c + i];
                head_c += match; head_p += match;
                reused = static_cast<int32_t>(head_p);
              } else {
                head_c += 1;
              }
            }
          }
        }
      }
      // Everything after the reused tokens goes; the rest of the prompt is evaluated.
      if (!llama_memory_seq_rm(prompt_memory, 0, reused, -1)
          || (reused > 0 && llama_memory_seq_pos_max(prompt_memory, 0) != static_cast<llama_pos>(reused - 1))) {
        llama_memory_clear(prompt_memory, true);
        reused = 0;
      }
      usage->cached_tokens = reused;
      if (control && control->progress) control->progress(reused, tokens, control->progress_user);
      // The MTP head reads the target's hidden state at every prompt position, so its prompt batches
      // carry explicit positions and are handed to it after each decode.
      std::unique_ptr<lab_gguf_self_spec::batch> head_batch;
      if (proposer && proposer->mtp()) head_batch = std::make_unique<lab_gguf_self_spec::batch>(prefill_chunk);
      for (int start = reused; start < tokens; start += prefill_chunk) {
        if (cancelled(control)) return 1;
        const int count = std::min(prefill_chunk, tokens - start);
        if (head_batch) {
          auto &batch = head_batch->value;
          lab_common_batch_clear(batch);
          for (int k = 0; k < count; ++k) lab_common_batch_add(batch, ids[start + k], start + k, {0}, start + k == tokens - 1);
          if (llama_decode(context.get(), batch) != 0) throw std::runtime_error("Metal GGUF prompt evaluation failed.");
          proposer->process(batch);
        } else {
          auto batch = llama_batch_get_one(ids.data() + start, count);
          if (llama_decode(context.get(), batch) != 0) throw std::runtime_error("Metal GGUF prompt evaluation failed.");
        }
        if (control && control->progress) control->progress(start + count, tokens, control->progress_user);
      }
    }
    // The tokens (and media spans) the context's cells hold, kept in step with every decode and shift below.
    std::vector<llama_token> holding = has_media
      ? std::move(incoming_media_seq.tokens)
      : std::vector<llama_token>(ids.begin(), ids.end());
    std::vector<lab_media_span> holding_media_spans = has_media
      ? std::move(incoming_media_seq.media_spans)
      : std::vector<lab_media_span>{};
    llama_pos holding_total_pos = has_media ? media_position : static_cast<llama_pos>(holding.size());
    usage->prompt_tokens = tokens;
    usage->truncated_tokens = truncated_tokens;
    auto *memory = llama_get_memory(context.get());
    int ended = prefill_only ? 0 : -1;
    if (proposer) {
      // Self-speculation: each round decodes the last sampled token with the proposals after it in one
      // batch, then samples every row in order with this request's own sampler. A proposal is kept only
      // while it equals the token the target sampled at its position; the first differing sample (or
      // the sample after the last proposal) is the target's own next token. Rejected cells are removed
      // before the next round, so the context always holds exactly `holding`.
      proposer->begin(holding);
      lab_gguf_self_spec::batch verify(round_limit + 1);
      llama_token token = 0;
      int status = step(context.get(), -1, token);
      while (status == kContinue) {
        const auto past = static_cast<llama_pos>(holding.size());
        // Never propose past the context or past the output budget left after this round's own token.
        const int32_t room = static_cast<int32_t>(context_tokens) - static_cast<int32_t>(past) - 1;
        const int32_t budget = maximum_tokens - generated - 1;
        const auto &draft = proposer->draft(holding, token, past, std::min({round_limit, room, budget}));
        auto &batch = verify.value;
        lab_common_batch_clear(batch);
        lab_common_batch_add(batch, token, past, {0}, true);
        for (size_t i = 0; i < draft.size(); ++i) lab_common_batch_add(batch, draft[i], past + 1 + static_cast<llama_pos>(i), {0}, true);
        if (llama_decode(context.get(), batch) != 0) throw std::runtime_error("Metal GGUF token evaluation failed.");
        usage->spec_target_calls += 1;
        usage->spec_verified_positions += batch.n_tokens;
        if (proposer->mtp()) proposer->process(batch);
        holding.push_back(token);
        int32_t accepted = 0;
        llama_token next = 0;
        for (int32_t row = 0;; ++row) {
          status = step(context.get(), row, next);
          if (status != kContinue) break;
          if (static_cast<size_t>(row) < draft.size() && next == draft[static_cast<size_t>(row)]) {
            holding.push_back(next);
            ++accepted;
            continue;
          }
          break;
        }
        // Cells after the accepted history hold rejected proposals, or a final token that ordinary
        // decoding never evaluates either: the exclusive boundary keeps the sampled target token and the
        // accepted proposals (lab_gguf_speculative_row653.hpp).
        llama_pos keep_until = -1;
        if (!lab_gguf_speculative_row653::rollback_boundary(past, draft.size(), static_cast<size_t>(accepted) + 1, &keep_until)
            || static_cast<size_t>(keep_until) != holding.size())
          throw std::runtime_error("GGUF speculation lost track of the accepted token history.");
        if (!llama_memory_seq_rm(memory, 0, keep_until, -1))
          throw std::runtime_error("GGUF self-speculation could not remove rejected proposals from the context.");
        proposer->accept(accepted, static_cast<llama_pos>(holding.size()));
        if (!draft.empty()) {
          usage->spec_rounds += 1;
          usage->spec_proposed += static_cast<int32_t>(draft.size());
          usage->spec_accepted += accepted;
        }
        token = next;
      }
      if (status != kLength) ended = status;
      usage->spec_head_calls = proposer->head_calls();
      holding_total_pos = static_cast<llama_pos>(holding.size());
    }
    struct MediaBatchGuard {
      llama_batch value{};
      bool owned = false;
      ~MediaBatchGuard() { if (owned) llama_batch_free(value); }
    } media_batch;
    if (has_media) {
      media_batch.value = llama_batch_init(1, 0, 1);
      media_batch.owned = true;
    }
    for (; !prefill_only && !proposer;) {
      llama_token token = 0;
      const int status = step(context.get(), -1, token);
      if (status == kLength) break;
      if (status != kContinue) { ended = status; break; }
      const auto past = llama_memory_seq_pos_max(memory, 0) + 1;
      if (shift_requested && static_cast<uint32_t>(past) >= context_tokens) {
        if (keep_guard && static_cast<int32_t>(context_tokens) - keep < kShiftRoom) { fail(error, error_size, kKeepFills); return 2; }
        // Context shift: keep `keep` tokens, discard half of the rest, move the others down; the
        // kept keys and values are reused (llama.cpp re-rotates them), nothing is evaluated again.
        const auto discard = (past - keep) / 2;
        if (discard < 1) { usage->length_limit = true; break; }
        llama_memory_seq_rm(memory, 0, keep, keep + discard);
        llama_memory_seq_add(memory, 0, keep + discard, past, -discard);
        usage->context_shifts += 1; usage->discarded_tokens += discard;
        if (static_cast<size_t>(keep + discard) <= holding.size()) {
          holding.erase(holding.begin() + keep, holding.begin() + keep + discard);
          holding_total_pos = static_cast<llama_pos>(holding.size());
        }
      }
      if (has_media) {
        // Explicit position after mtmd chunk evaluation keeps M-RoPE 1D text positions exact.
        auto &b = media_batch.value;
        b.n_tokens = 1;
        b.token[0] = token;
        b.pos[0] = media_position++;
        b.n_seq_id[0] = 1;
        b.seq_id[0][0] = 0;
        b.logits[0] = true;
        if (llama_decode(context.get(), b) != 0)
          throw std::runtime_error("Metal GGUF token evaluation failed.");
      } else {
        if (llama_decode(context.get(), llama_batch_get_one(&token, 1)) != 0)
          throw std::runtime_error("Metal GGUF token evaluation failed.");
      }
      holding.push_back(token);
      holding_total_pos += 1;
    }
    const int finished = ended >= 0 ? ended : finish();
    // A request that ended normally keeps its context for the next request of its partition.
    if (rolling && finished == 0 && !is_audio) {
      llama_synchronize(context.get());
      const llama_pos final_pos_max = llama_memory_seq_pos_max(memory, 0);
      std::lock_guard<std::mutex> lock(owner->kept_mutex);
      // A clear during this turn wins: the context is freed, not kept (usage reports no kept cache).
      if (owner->kept_epoch != turn_epoch) return finished;
      owner->kept = context.release();
      owner->kept_tokens = std::move(holding);
      owner->kept_media_spans = std::move(holding_media_spans);
      owner->kept_total_pos = holding_total_pos;
      owner->kept_pos_max = final_pos_max;
      owner->kept_partition = partition;
      owner->kept_n_ctx = context_tokens;
      owner->kept_n_batch = static_cast<int32_t>(params.n_batch);
      owner->kept_n_ubatch = actual_n_ubatch;
      owner->kept_n_rs_seq = params.n_rs_seq;
      usage->kept_cache = true;
      usage->kept_tokens = static_cast<int32_t>(owner->kept_tokens.size());
    }
    return finished;
  } catch (const std::exception &e) { fail(error, error_size, e.what()); return -1; }
  catch (...) { fail(error, error_size, "Native GGUF generation failed."); return -1; }
}
int32_t lab_gguf_generate(lab_gguf_model *owner, const lab_gguf_message *input, size_t count,
  uint32_t context_tokens, int32_t maximum_tokens, float temperature,
  lab_gguf_control *control, lab_gguf_snapshot snapshot, void *user, lab_gguf_usage *usage,
  char *error, size_t error_size) {
  try {
    if (!owner || !input || count < 1 || count > 128 || !usage || context_tokens < 128
      || context_tokens > 32768 || maximum_tokens < 1 || maximum_tokens > 4096
      || !std::isfinite(temperature) || temperature < 0 || temperature > 2)
      throw std::runtime_error("Invalid GGUF generation limits.");
    *usage = {};
    if (cancelled(control)) return 1;
    std::vector<common_chat_msg> messages;
    size_t bytes = 0;
    for (size_t i = 0; i < count; ++i) {
      if (!input[i].role || !input[i].content) throw std::runtime_error("Missing chat message.");
      std::string role(input[i].role);
      if (role != "system" && role != "user" && role != "assistant") throw std::runtime_error("Unsupported chat role.");
      bytes += std::strlen(input[i].content);
      if (bytes > 65536) throw std::runtime_error("GGUF request exceeds the text limit.");
      common_chat_msg message; message.role = role; message.content = input[i].content;
      messages.push_back(std::move(message));
    }
    common_chat_params chat;
    chat.prompt = common_chat_prompt(render_chat(owner->templates.get(), messages));
    const auto guard = guard_chat(owner, owner->templates.get(), plain_chat_inputs(messages), chat.prompt.str());
    return generate_rendered(owner, chat, false, context_tokens, maximum_tokens, temperature,
      control, snapshot, user, usage, nullptr, 0, error, error_size, nullptr, nullptr, 0, false, -1, nullptr,
      nullptr, false, nullptr, false, guard.ids.empty() ? nullptr : &guard.ids);
  } catch (const std::exception &e) { fail(error, error_size, e.what()); return -1; }
  catch (...) { fail(error, error_size, "Native GGUF chat rendering failed."); return -1; }
}
bool lab_gguf_supports_tools(const lab_gguf_model *owner) {
  try {
    if (!owner) return false;
    const auto caps = common_chat_templates_get_caps(chat_templates(owner, true));
    // b12015's common_json no longer converts to bool implicitly.
    return caps.value("supports_tools", false) && caps.value("supports_tool_calls", false);
  } catch (...) { return false; }
}
bool lab_gguf_supports_thinking(const lab_gguf_model *owner) {
  try {
    if (!owner) return false;
    char architecture[128]{};
    llama_model_meta_val_str(owner->value, "general.architecture", architecture, sizeof(architecture));
    // Step always reasons; support here means reasoning transport, not a template off switch.
    if (std::strcmp(architecture, "step35") == 0
      || common_chat_templates_support_enable_thinking(owner->templates.get())) return true;
    common_chat_templates_inputs inputs;
    common_chat_msg probe; probe.role = "user"; probe.content = "Hello";
    inputs.messages = {probe}; inputs.use_jinja = true; inputs.enable_thinking = true;
    inputs.chat_template_kwargs["reasoning_effort"] = "\"low\"";
    return orvlet_gguf::has_reasoning_protocol(common_chat_templates_apply(owner->templates.get(), inputs));
  } catch (...) { return false; }
}
size_t lab_gguf_describe(const lab_gguf_model *owner, char *out, size_t size) {
  try {
    if (!owner || !out || size < 2) return 0;
    char architecture[128]{};
    llama_model_meta_val_str(owner->value, "general.architecture", architecture, sizeof(architecture));
    common_chat_templates_inputs inputs;
    common_chat_msg probe; probe.role = "user"; probe.content = "Hello";
    inputs.messages = {probe};
    inputs.use_jinja = true;
    const bool tools = lab_gguf_supports_tools(owner);
    const bool thinking = lab_gguf_supports_thinking(owner);
    if (tools) {
      inputs.tools = common_chat_tools_parse_oaicompat(common_json::parse(
        R"([{"type":"function","function":{"name":"probe","description":"","parameters":{"type":"object","properties":{}}}}])"));
      inputs.tool_choice = COMMON_CHAT_TOOL_CHOICE_AUTO;
    }
    inputs.enable_thinking = thinking;
    inputs.reasoning_format = COMMON_REASONING_FORMAT_AUTO;
    auto chat = common_chat_templates_apply(chat_templates(owner, !inputs.tools.empty()), inputs);
    common_json ends = common_json::array();
    for (const auto &tag : chat.thinking_end_tags) ends.push_back(tag);
    common_json value = {{"architecture", std::string(architecture)}, {"chatFormat", common_chat_format_name(chat.format)},
      {"supportsTools", tools}, {"supportsThinking", thinking}, {"thinkingStart", chat.thinking_start_tag},
      {"thinkingEnds", ends}};
    auto text = value.dump();
    if (text.size() >= size) return 0;
    std::memcpy(out, text.c_str(), text.size() + 1);
    return text.size();
  } catch (...) { return 0; }
}
lab_gguf_audio *lab_gguf_audio_load(const char *path, const char *projector,
  lab_gguf_control *control, char *error, size_t error_size) {
  try {
    if (!path || !projector || cancelled(control)) throw std::runtime_error("Speech loading cancelled or missing artifacts.");
    auto owner = std::make_unique<lab_gguf_audio>();
    owner->decoder.reset(lab_gguf_load(path, control, error, error_size));
    if (!owner->decoder) return nullptr;
    char architecture[128]{};
    llama_model_meta_val_str(owner->decoder->value, "general.architecture", architecture, sizeof(architecture));
    if (std::strcmp(architecture, "qwen3vl")) throw std::runtime_error("This speech adapter requires a Qwen3-ASR decoder.");
    const auto *vocab = llama_model_get_vocab(owner->decoder->value);
    for (const auto *marker : {"<|audio_start|>", "<|audio_end|>", "<asr_text>"}) {
      llama_token token[4];
      if (llama_tokenize(vocab, marker, static_cast<int>(std::strlen(marker)), token, 4, false, true) != 1)
        throw std::runtime_error("The decoder is missing Qwen3-ASR special tokens.");
    }
    auto params = mtmd_context_params_default();
    params.use_gpu = true; params.print_timings = false; params.warmup = false;
    auto backend = ggml_backend_metal_reg();
    params.device = ggml_backend_reg_dev_get(backend, 0);
    params.n_threads = std::max(1u, std::min(8u, std::thread::hardware_concurrency()));
    // Load progress (specs/orvlet-engine-load-progress.md): llama.cpp's 0-1 value as (done, 10000).
    params.progress_callback = [](float value, void *user) {
      auto control = static_cast<lab_gguf_control *>(user);
      if (control && control->progress) {
        const float clamped = value < 0.f ? 0.f : (value > 1.f ? 1.f : value);
        control->progress(static_cast<int32_t>(clamped * 10000.f + 0.5f), 10000, control->progress_user);
      }
      return !cancelled(control);
    };
    params.progress_callback_user_data = control;
    owner->encoder.reset(mtmd_init_from_file(projector, owner->decoder->value, params));
    if (!owner->encoder || !mtmd_support_audio(owner->encoder.get())
      || mtmd_support_vision(owner->encoder.get()) || mtmd_get_audio_sample_rate(owner->encoder.get()) != 16000)
      throw std::runtime_error("The selected speech projector is unavailable or incompatible.");
    if (cancelled(control)) throw std::runtime_error("Speech model loading cancelled.");
    return owner.release();
  } catch (const std::exception &e) { fail(error, error_size, e.what()); return nullptr; }
  catch (...) { fail(error, error_size, "Native speech model loading failed."); return nullptr; }
}
void lab_gguf_audio_free(lab_gguf_audio *owner) { delete owner; }
lab_gguf_vision *lab_gguf_vision_load(const char *path, const char *projector,
  lab_gguf_control *control, char *error, size_t error_size) {
  try {
    if (!path || !projector || cancelled(control)) throw std::runtime_error("Vision loading cancelled or missing artifacts.");
    auto owner = std::make_unique<lab_gguf_vision>();
    owner->decoder.reset(lab_gguf_load(path, control, error, error_size));
    if (!owner->decoder) return nullptr;
    auto params = mtmd_context_params_default();
    params.use_gpu = true; params.print_timings = false; params.warmup = false;
    auto backend = ggml_backend_metal_reg();
    params.device = ggml_backend_reg_dev_get(backend, 0);
    params.n_threads = std::max(1u, std::min(8u, std::thread::hardware_concurrency()));
    owner->encoder.reset(mtmd_init_from_file(projector, owner->decoder->value, params));
    if (!owner->encoder || !mtmd_support_vision(owner->encoder.get()))
      throw std::runtime_error("The selected vision projector is unavailable or does not match this model.");
    if (cancelled(control)) throw std::runtime_error("Vision model loading cancelled.");
    return owner.release();
  } catch (const std::exception &e) { fail(error, error_size, e.what()); return nullptr; }
  catch (...) { fail(error, error_size, "Native vision model loading failed."); return nullptr; }
}
void lab_gguf_vision_free(lab_gguf_vision *owner) { delete owner; }
int32_t lab_gguf_vision_answer(lab_gguf_vision *owner, const uint8_t *rgb, uint32_t width, uint32_t height,
  const char *question, int32_t maximum_tokens, lab_gguf_control *control, lab_gguf_snapshot snapshot, void *user,
  lab_gguf_usage *usage, char *error, size_t error_size) {
  try {
    if (!owner || !rgb || !question || width < 8 || height < 8 || width > 8192 || height > 8192
      || maximum_tokens < 1 || maximum_tokens > 4096 || std::strlen(question) > 65536)
      throw std::runtime_error("Vision input needs an RGB image of 8-8192 pixels per side and a question.");
    std::unique_ptr<mtmd_bitmap, decltype(&mtmd_bitmap_free)> image(mtmd_bitmap_init(width, height, rgb), mtmd_bitmap_free);
    if (!image) throw std::runtime_error("Cannot allocate the image bitmap.");
    const auto digest = lab_sha256_rgb24_hex(width, height, rgb);
    if (!digest.empty()) mtmd_bitmap_set_id(image.get(), digest.c_str());
    common_chat_msg user_message;
    user_message.role = "user";
    const char *raw_marker = mtmd_get_marker(owner->encoder.get());
    const std::string marker = (raw_marker && raw_marker[0] != '\0') ? std::string(raw_marker) : std::string(mtmd_default_marker());
    user_message.content = marker + "\n" + question;
    common_chat_params chat;
    chat.prompt = common_chat_prompt(render_chat(owner->decoder->templates.get(), {user_message}));
    const auto vision_guard = guard_chat_spans(owner->decoder.get(), owner->decoder->templates.get(),
      plain_chat_inputs({user_message}), chat.prompt.str(), marker);
    return generate_rendered(owner->decoder.get(), chat, false, 8192, maximum_tokens, 0,
      control, snapshot, user, usage, nullptr, 0, error, error_size, owner->encoder.get(), nullptr, 0,
      false, -1, nullptr, nullptr, false, nullptr, false, nullptr, image.get(), nullptr,
      vision_guard.spans.empty() ? nullptr : &vision_guard.spans);
  } catch (const std::exception &e) { fail(error, error_size, e.what()); return -1; }
  catch (...) { fail(error, error_size, "Native vision answer failed."); return -1; }
}
int32_t lab_gguf_audio_transcribe(lab_gguf_audio *owner, const float *samples, size_t count,
  const char *language, int32_t maximum_tokens, lab_gguf_control *control, lab_gguf_snapshot snapshot, void *user,
  lab_gguf_usage *usage, char *error, size_t error_size) {
  try {
    if (!owner || !samples || count < 1600 || count > 480000 || maximum_tokens < 1 || maximum_tokens > 2048)
      throw std::runtime_error("Speech input must be 0.1–30 seconds of mono 16 kHz audio.");
    if (std::any_of(samples, samples + count, [](float x) { return !std::isfinite(x) || std::abs(x) > 16; }))
      throw std::runtime_error("Speech input contains invalid PCM samples.");
    common_chat_msg system, user_message;
    system.role = "system"; system.content = "";
    user_message.role = "user"; user_message.content = mtmd_default_marker();
    common_chat_params chat;
    auto prompt = render_chat(owner->decoder->templates.get(), {system, user_message});
    if (language && *language) prompt += std::string("language ") + language + "<asr_text>";
    chat.prompt = common_chat_prompt(prompt);
    auto result = generate_rendered(owner->decoder.get(), chat, false, 8192, maximum_tokens, 0,
      control, snapshot, user, usage, nullptr, 0, error, error_size, owner->encoder.get(), samples, count);
    if (result == 0 && usage->length_limit) {
      fail(error, error_size, "Speech output reached its token limit. The incomplete transcript was not saved."); return 3;
    }
    return result;
  } catch (const std::exception &e) { fail(error, error_size, e.what()); return -1; }
  catch (...) { fail(error, error_size, "Native speech transcription failed."); return -1; }
}
bool lab_gguf_model_attach_vision(lab_gguf_model *model, const char *projector_path,
  bool use_gpu, int32_t threads, char *error, size_t error_size) {
  try {
    if (!model || !model->value || !projector_path || projector_path[0] == '\0')
      throw std::runtime_error("Missing model or vision projector path.");
    initialize_backends();
    auto params = mtmd_context_params_default();
    params.use_gpu = use_gpu;
    params.print_timings = false;
    params.warmup = false;
    params.flash_attn_type = model->flash_attn;
    if (use_gpu) {
      auto device = metal_device();
      if (device) params.device = device;
      else params.use_gpu = false;
    }
    params.n_threads = threads > 0 ? threads : model->threads;
    std::unique_ptr<mtmd_context, decltype(&mtmd_free)> encoder(
      mtmd_init_from_file(projector_path, model->value, params), mtmd_free);
    if (!encoder || !mtmd_support_vision(encoder.get()))
      throw std::runtime_error("The selected vision projector is unavailable or does not match this model.");
    {
      std::lock_guard<std::mutex> lock(model->media_mutex);
      model->vision_encoder = std::move(encoder);
    }
    return true;
  } catch (const std::exception &e) { fail(error, error_size, e.what()); return false; }
  catch (...) { fail(error, error_size, "Native vision projector attachment failed."); return false; }
}
void lab_gguf_model_detach_vision(lab_gguf_model *model) {
  if (!model) return;
  // Release only the mtmd vision projector; active text KV (`kept`), `kept_epoch`, and
  // `warm_slots` remain completely untouched (`specs/on-demand-vision-residency.md`).
  std::lock_guard<std::mutex> lock(model->media_mutex);
  model->vision_encoder.reset();
}
bool lab_gguf_model_has_vision(const lab_gguf_model *model) {
  return model && model->vision_encoder && mtmd_support_vision(model->vision_encoder.get());
}
const char *lab_gguf_model_vision_marker(const lab_gguf_model *model) {
  if (model && model->vision_encoder) {
    const char *marker = mtmd_get_marker(model->vision_encoder.get());
    if (marker && marker[0] != '\0') return marker;
  }
  return mtmd_default_marker();
}
int32_t lab_gguf_generate_chat_multimodal(lab_gguf_model *owner, const char *request_json,
  const lab_gguf_image *images, size_t image_count,
  uint32_t context_tokens, int32_t maximum_tokens, float temperature,
  lab_gguf_control *control, lab_gguf_snapshot snapshot, lab_gguf_token_logprobs logprobs, lab_gguf_snapshot reasoning,
  void *user, lab_gguf_usage *usage, char *result_json, size_t result_size, char *error, size_t error_size) {
  try {
    if (!owner || !request_json || std::strlen(request_json) > 50331648 || !result_json || result_size < 2)
      throw std::runtime_error("Invalid GGUF tool request.");
    result_json[0] = 0;
    std::vector<std::unique_ptr<mtmd_bitmap, decltype(&mtmd_bitmap_free)>> owned_bitmaps;
    std::vector<const mtmd_bitmap *> bitmap_ptrs;
    mtmd_context *vision_ctx = nullptr;
    if (image_count > 0) {
      if (!lab_gguf_model_has_vision(owner)) {
        fail(error, error_size, "This model does not support images.");
        return -1;
      }
      if (!images || image_count > 16) {
        fail(error, error_size, "The Orvlet Engine does not support images beyond 16 in one request.");
        return -1;
      }
      owned_bitmaps.reserve(image_count);
      bitmap_ptrs.reserve(image_count);
      for (size_t i = 0; i < image_count; ++i) {
        const auto &img = images[i];
        if (!img.rgb || img.width == 0 || img.height == 0 || img.width > 16384 || img.height > 16384
            || static_cast<uint64_t>(img.width) * static_cast<uint64_t>(img.height) > 40000000ULL)
          throw std::runtime_error("Invalid RGB image dimensions for GGUF vision input.");
        std::unique_ptr<mtmd_bitmap, decltype(&mtmd_bitmap_free)> bmp(
          mtmd_bitmap_init(img.width, img.height, img.rgb), mtmd_bitmap_free);
        if (!bmp) throw std::runtime_error("Cannot allocate the image bitmap.");
        const auto digest = lab_sha256_rgb24_hex(img.width, img.height, img.rgb);
        if (!digest.empty()) mtmd_bitmap_set_id(bmp.get(), digest.c_str());
        bitmap_ptrs.push_back(bmp.get());
        owned_bitmaps.push_back(std::move(bmp));
      }
      vision_ctx = owner->vision_encoder.get();
    }
    const auto request = common_json::parse(request_json);
    if (request.contains("raw_prompt")) {
      // A raw completion: the prompt is tokenized as sent (special tokens parsed, BOS added where the
      // vocabulary adds one), without a chat template, tools or reasoning; a grammar the Swift owner
      // wrote (guided_regex) constrains it from the first token.
      common_chat_params chat;
      chat.prompt = common_chat_prompt(request.at("raw_prompt").get<std::string>());
      // Literal input qualification sends an empty prompt with its token IDs in the sampling options.
      const bool literal = request.contains("sampling") && request.at("sampling").is_object()
        && request.at("sampling").contains("input_token_ids");
      const auto raw_prompt = chat.prompt.str();
      if ((raw_prompt.empty() && !literal) || raw_prompt.size() > 16777216) throw std::runtime_error("The raw prompt is empty or exceeds 16 MiB.");
      const bool raw_grammar = request.contains("grammar");
      if (raw_grammar) { chat.grammar = request.at("grammar").get<std::string>(); chat.grammar_lazy = false; }
      decltype(plan_guard(owner, request)) guard;
      if (!vision_ctx) guard = plan_guard(owner, request);
      // A raw completion reports token log-probabilities like a chat turn (row 2459: this branch once
      // passed none, so `/v1/completions` with `logprobs` answered with an empty list on every GGUF).
      const int32_t raw_top_logprobs = request.value("top_logprobs", -1);
      if (raw_top_logprobs > 20) throw std::runtime_error("top_logprobs exceeds 20.");
      return generate_rendered(owner, chat, true, context_tokens, maximum_tokens, temperature,
        control, snapshot, user, usage, result_json, result_size, error, error_size,
        vision_ctx, nullptr, 0, raw_grammar, raw_top_logprobs, logprobs, nullptr, false,
        request.contains("sampling") ? &request.at("sampling") : nullptr, true,
        guard.ids.empty() ? nullptr : &guard.ids, nullptr,
        bitmap_ptrs.empty() ? nullptr : &bitmap_ptrs);
    }
    if (!request.at("messages").is_array() || request.at("messages").size() > 16384
      || !request.at("tools").is_array() || request.at("tools").size() > 256)
      throw std::runtime_error("GGUF tool request exceeds supported limits.");
    common_chat_templates_inputs inputs;
    inputs.messages = common_chat_msgs_parse_oaicompat(request.at("messages"));
    inputs.tools = common_chat_tools_parse_oaicompat(request.at("tools"));
    if (!request.contains("_orvlet_template_plan") && !inputs.tools.empty() && !lab_gguf_supports_tools(owner))
      throw std::runtime_error("This GGUF embedded template does not support native tools.");
    inputs.enable_thinking = request.value("enable_thinking", false);
    if (!request.contains("_orvlet_template_plan") && inputs.enable_thinking && !lab_gguf_supports_thinking(owner))
      throw std::runtime_error("This GGUF embedded template does not support thinking.");
    const bool reasoning_control = inputs.enable_thinking && request.value("reasoning_control", false);
    inputs.parallel_tool_calls = request.value("parallel_tool_calls", false);
    inputs.reasoning_format = COMMON_REASONING_FORMAT_AUTO;
    inputs.tool_choice = common_chat_tool_choice_parse_oaicompat(request.at("tool_choice").get<std::string>());
    apply_template_kwargs(inputs, request);
    auto chat = request.contains("_orvlet_template_plan") ? read_chat_plan(request.at("_orvlet_template_plan"))
      : common_chat_templates_apply(chat_templates(owner, !inputs.tools.empty()), inputs);
    const std::string prefill_suffix = request.contains("_orvlet_template_plan")
      ? onyx_header(request)
      : apply_answer_prefills(chat, request);
    if (!request.contains("_orvlet_template_plan")) constrain_auto_json_tools(chat_templates(owner, !inputs.tools.empty()), inputs, chat);
    if (request.contains("_orvlet_template_plan")) chat.parser = output_parser(owner, inputs);
    // Row 1694: content that spells a control token stays ordinary tokens for both text and vision
    // chat turns. Text turns replace tokens via `guard_chat`; vision turns isolate content spans via
    // `guard_chat_spans` and tokenize them as ordinary text through `mtmd_tokenize_from_parts`.
    decltype(plan_guard(owner, request)) guard;
    lab_guarded_spans vision_guard;
    if (!vision_ctx) {
      guard = request.contains("_orvlet_template_plan") ? plan_guard(owner, request.at("_orvlet_template_plan"))
        : guard_chat(owner, chat_templates(owner, !inputs.tools.empty()), inputs, chat.prompt.str(), prefill_suffix);
    } else {
      const char *marker = lab_gguf_model_vision_marker(owner);
      vision_guard = request.contains("_orvlet_template_plan")
        ? plan_guarded_spans(request.at("_orvlet_template_plan"), chat.prompt.str().size())
        : guard_chat_spans(owner, chat_templates(owner, !inputs.tools.empty()), inputs, chat.prompt.str(),
            marker ? std::string(marker) : std::string(), prefill_suffix);
    }
    // A grammar the Swift owner wrote (a regular expression's GBNF), or a response schema.
    const bool response_grammar = request.contains("response_schema") || request.contains("grammar");
    if (request.contains("grammar")) {
      if (!inputs.tools.empty()) throw std::runtime_error("A grammar cannot be combined with tools.");
      chat.grammar = request.at("grammar").get<std::string>();
      chat.grammar_lazy = false;
      chat.grammar_triggers.clear();
    } else if (response_grammar) {
      // The Swift owner validated the schema against the supported subset and refused tools.
      if (!inputs.tools.empty()) throw std::runtime_error("A response schema cannot be combined with tools.");
      chat.grammar = json_schema_to_grammar(request.at("response_schema"));
      chat.grammar_lazy = false;
      chat.grammar_triggers.clear();
    }
    if (response_grammar && request.value("onyx_answer_frame", false)) chat.grammar = onyx_answer_grammar(chat.grammar);
    int32_t top_logprobs = request.value("top_logprobs", -1);
    if (top_logprobs > 20) throw std::runtime_error("top_logprobs exceeds 20.");
    common_json sampling = request.contains("sampling") ? request.at("sampling") : common_json::object();
    // Context shift without n_keep keeps the system prompt and tools (specs/orvlet-engine-context-shift.md):
    // the leading system messages with the tools, rendered as this request is (the Swift owner sends
    // the isolated renderer's text for an edited template).
    if (!vision_ctx && sampling.is_object() && sampling.value("context_shift", false) && !sampling.contains("n_keep")) {
      std::string keep_prompt;
      if (request.contains("_orvlet_keep_prompt")) {
        keep_prompt = request.at("_orvlet_keep_prompt").get<std::string>();
      } else if (!request.contains("_orvlet_template_plan")) {
        common_chat_templates_inputs system = inputs;
        system.messages.clear();
        for (const auto &message : inputs.messages) {
          if (message.role != "system") break;
          system.messages.push_back(message);
        }
        if (!system.messages.empty() || !system.tools.empty()) {
          try { keep_prompt = common_chat_templates_apply(chat_templates(owner, !inputs.tools.empty()), system).prompt.str(); }
          catch (...) { keep_prompt.clear(); }
        }
      }
      sampling["keep_prompt"] = keep_prompt;
    }
    // Step's embedded template always opens reasoning; it has no off switch. Preserve
    // the upstream parser's reasoning stream when the request omits a switch, but honor
    // explicit `force_thinking_off` by closing the empty thought block and suppressing reasoning.
    char architecture[128]{};
    llama_model_meta_val_str(owner->value, "general.architecture", architecture, sizeof(architecture));
    const bool step_reasoning = std::strcmp(architecture, "step35") == 0;
    const bool force_thinking_off = !inputs.enable_thinking && request.value("force_thinking_off", false);
    if (force_thinking_off) sampling["force_thinking_off"] = true;
    return generate_rendered(owner, chat, true, context_tokens, maximum_tokens, temperature,
      control, snapshot, user, usage, result_json, result_size, error, error_size,
      vision_ctx, nullptr, 0, response_grammar, top_logprobs, logprobs,
      (inputs.enable_thinking || (step_reasoning && !force_thinking_off)) ? reasoning : nullptr, reasoning_control, &sampling, false,
      guard.ids.empty() ? nullptr : &guard.ids, nullptr,
      bitmap_ptrs.empty() ? nullptr : &bitmap_ptrs,
      vision_guard.spans.empty() ? nullptr : &vision_guard.spans);
  } catch (const std::exception &e) { fail(error, error_size, e.what()); return -1; }
  catch (...) { fail(error, error_size, "Native GGUF structured generation failed."); return -1; }
}
int32_t lab_gguf_generate_chat(lab_gguf_model *owner, const char *request_json,
  uint32_t context_tokens, int32_t maximum_tokens, float temperature,
  lab_gguf_control *control, lab_gguf_snapshot snapshot, lab_gguf_token_logprobs logprobs, lab_gguf_snapshot reasoning,
  void *user, lab_gguf_usage *usage, char *result_json, size_t result_size, char *error, size_t error_size) {
  return lab_gguf_generate_chat_multimodal(owner, request_json, nullptr, 0,
    context_tokens, maximum_tokens, temperature, control, snapshot, logprobs, reasoning,
    user, usage, result_json, result_size, error, error_size);
}
}

// Token utilities for the loopback API (specs/orvlet-engine-runtime-parity.md, "Token utilities"),
// added for the Orvlet Engine. They share the chat path's template handling, so a rendered prompt and
// its token count are exactly what generation would prefill. Calls are serialized by the Swift owner.
extern "C" {
int32_t lab_gguf_render_chat(lab_gguf_model *owner, const char *request_json, char *prompt, size_t prompt_size,
  int32_t *token_count, char *error, size_t error_size) {
  try {
    if (!owner || !request_json || std::strlen(request_json) > 50331648 || !prompt || prompt_size < 2 || !token_count)
      throw std::runtime_error("Invalid GGUF template request.");
    prompt[0] = 0; *token_count = 0;
    const auto request = common_json::parse(request_json);
    if (!request.at("messages").is_array() || request.at("messages").size() > 16384
      || !request.at("tools").is_array() || request.at("tools").size() > 256)
      throw std::runtime_error("GGUF template request exceeds supported limits.");
    common_chat_templates_inputs inputs;
    inputs.messages = common_chat_msgs_parse_oaicompat(request.at("messages"));
    inputs.tools = common_chat_tools_parse_oaicompat(request.at("tools"));
    if (!request.contains("_orvlet_template_plan") && !inputs.tools.empty() && !lab_gguf_supports_tools(owner))
      throw std::runtime_error("This GGUF embedded template does not support native tools.");
    // The same thinking flag generation uses, so the rendered prompt is what a thinking request prefills.
    inputs.enable_thinking = request.value("enable_thinking", false);
    if (!request.contains("_orvlet_template_plan") && inputs.enable_thinking && !lab_gguf_supports_thinking(owner))
      throw std::runtime_error("This GGUF embedded template does not support thinking.");
    inputs.parallel_tool_calls = request.value("parallel_tool_calls", false);
    inputs.reasoning_format = COMMON_REASONING_FORMAT_AUTO;
    inputs.tool_choice = common_chat_tool_choice_parse_oaicompat(request.at("tool_choice").get<std::string>());
    apply_template_kwargs(inputs, request);
    auto chat = request.contains("_orvlet_template_plan") ? read_chat_plan(request.at("_orvlet_template_plan"))
      : common_chat_templates_apply(chat_templates(owner, !inputs.tools.empty()), inputs);
    const auto prefill_suffix = request.contains("_orvlet_template_plan")
      ? std::string()
      : apply_answer_prefills(chat, request);
    const std::string prompt_text = chat.prompt.str();
    if (prompt_text.empty() || prompt_text.size() > 16777216)
      throw std::runtime_error("The GGUF chat template produced an empty or oversized prompt.");
    if (prompt_text.size() + 1 > prompt_size) throw std::runtime_error("The rendered prompt exceeds the result buffer.");
    const auto *vocab = llama_model_get_vocab(owner->value);
    // The guarded prompt's count (row 1694) is what generation prefills.
    const auto guard = request.contains("_orvlet_template_plan") ? plan_guard(owner, request.at("_orvlet_template_plan"))
      : guard_chat(owner, chat_templates(owner, !inputs.tools.empty()), inputs, chat.prompt.str(), prefill_suffix);
    const auto tokens = !guard.ids.empty() ? static_cast<int32_t>(guard.ids.size())
      : -llama_tokenize(vocab, prompt_text.data(), static_cast<int32_t>(prompt_text.size()), nullptr, 0, true, true);
    if (tokens <= 0) throw std::runtime_error("GGUF tokenization failed.");
    std::memcpy(prompt, prompt_text.data(), prompt_text.size());
    prompt[prompt_text.size()] = 0;
    *token_count = tokens;
    return 0;
  } catch (const std::exception &e) { fail(error, error_size, e.what()); return -1; }
  catch (...) { fail(error, error_size, "The GGUF chat template failed."); return -1; }
}
int32_t lab_gguf_chat_prompt_tokens(lab_gguf_model *owner, const char *request_json, int32_t *tokens, size_t capacity,
  size_t *count, char *outcome, size_t outcome_size, char *error, size_t error_size) {
  try {
    if (!owner || !request_json || std::strlen(request_json) > 50331648 || !count || !outcome || outcome_size < 2)
      throw std::runtime_error("Invalid GGUF template request.");
    *count = 0; outcome[0] = 0;
    const auto request = common_json::parse(request_json);
    common_chat_templates_inputs inputs;
    inputs.messages = common_chat_msgs_parse_oaicompat(request.at("messages"));
    inputs.tools = common_chat_tools_parse_oaicompat(request.value("tools", common_json::array()));
    inputs.enable_thinking = request.value("enable_thinking", false);
    inputs.reasoning_format = COMMON_REASONING_FORMAT_AUTO;
    inputs.tool_choice = common_chat_tool_choice_parse_oaicompat(request.value("tool_choice", std::string("auto")));
    apply_template_kwargs(inputs, request);
    const auto templates = chat_templates(owner, !inputs.tools.empty());
    auto chat = common_chat_templates_apply(templates, inputs);
    const auto prefill_suffix = apply_answer_prefills(chat, request);
    const auto guard = guard_chat(owner, templates, inputs, chat.prompt.str(), prefill_suffix);
    const auto ids = !guard.ids.empty() ? guard.ids : lab_tokenize(llama_model_get_vocab(owner->value), chat.prompt.str(), true, true);
    const auto summary = guard.outcome + (guard.reason.empty() ? "" : ": " + guard.reason);
    if (summary.size() + 1 > outcome_size) throw std::runtime_error("The guard outcome exceeds its buffer.");
    std::memcpy(outcome, summary.c_str(), summary.size() + 1);
    *count = ids.size();
    if (ids.size() > capacity || !tokens) return 2;
    std::copy(ids.begin(), ids.end(), tokens);
    return 0;
  } catch (const std::exception &e) { fail(error, error_size, e.what()); return -1; }
  catch (...) { fail(error, error_size, "The GGUF chat template failed."); return -1; }
}
// Parses `tokens` as the answer to a chat request (the same fields lab_gguf_chat_prompt_tokens reads),
// exactly as generation parses its output, with the row 1694 output marker guard. The result is the
// OpenAI-compatible message JSON plus "_orvlet_neutralized_markers". Used by tests and diagnostics.
int32_t lab_gguf_parse_chat_output(lab_gguf_model *owner, const char *request_json, const int32_t *tokens, size_t count,
  char *result_json, size_t result_size, char *error, size_t error_size) {
  try {
    if (!owner || !request_json || std::strlen(request_json) > 50331648 || (!tokens && count) || count > 1048576
      || !result_json || result_size < 2)
      throw std::runtime_error("Invalid GGUF output parse request.");
    result_json[0] = 0;
    const auto request = common_json::parse(request_json);
    common_chat_templates_inputs inputs;
    inputs.messages = common_chat_msgs_parse_oaicompat(request.at("messages"));
    inputs.tools = common_chat_tools_parse_oaicompat(request.value("tools", common_json::array()));
    inputs.enable_thinking = request.value("enable_thinking", false);
    inputs.reasoning_format = COMMON_REASONING_FORMAT_AUTO;
    inputs.tool_choice = common_chat_tool_choice_parse_oaicompat(request.value("tool_choice", std::string("auto")));
    const auto chat = common_chat_templates_apply(chat_templates(owner, !inputs.tools.empty()), inputs);
    common_chat_parser_params parser(chat);
    // llama.cpp b11860: the arena built at template-apply time carries the reasoning markers and
    // tool-call rules this parser used to enable with two flags.
    if (!chat.parser.empty()) parser.parser = chat.parser;
    const auto *vocab = llama_model_get_vocab(owner->value);
    lab_output_marker_guard markers;
    // "_orvlet_unguarded" parses as llama.cpp alone would (diagnostic comparison only).
    if (!request.value("_orvlet_unguarded", false)) markers.spellings = &control_spellings(owner);
    std::string output;
    for (size_t i = 0; i < count; ++i) {
      const auto token = static_cast<llama_token>(tokens[i]);
      if (token < 0 || token >= llama_vocab_n_tokens(vocab)) throw std::runtime_error("A token id is outside this GGUF vocabulary.");
      const auto previous = output.size();
      output += common_token_to_piece(vocab, token, true);
      markers.appended(vocab, token, previous, output.size());
    }
    size_t neutralized = 0;
    auto parsed = common_chat_parse(common_chat_input(markers.guarded(output, &neutralized)), false, parser);
    lab_output_marker_guard::restore(parsed);
    auto answer = parsed.to_json_oaicompat();
    answer["_orvlet_neutralized_markers"] = neutralized;
    const auto encoded = answer.dump();
    if (encoded.size() >= result_size) return 2;
    std::memcpy(result_json, encoded.c_str(), encoded.size() + 1);
    return 0;
  } catch (const std::exception &e) { fail(error, error_size, e.what()); return -1; }
  catch (...) { fail(error, error_size, "The GGUF output parse failed."); return -1; }
}
int32_t lab_gguf_tokenize(lab_gguf_model *owner, const char *text, size_t length, bool add_special, bool parse_special,
  int32_t *tokens, size_t capacity, size_t *count, char *error, size_t error_size) {
  try {
    if (!owner || !text || !count || length > 8388608) throw std::runtime_error("Invalid GGUF tokenization request.");
    *count = 0;
    const auto *vocab = llama_model_get_vocab(owner->value);
    const auto n = static_cast<int32_t>(length);
    const int32_t needed = length == 0 && !add_special ? 0 : -llama_tokenize(vocab, text, n, nullptr, 0, add_special, parse_special);
    if (needed < 0) throw std::runtime_error("GGUF tokenization failed.");
    if (static_cast<size_t>(needed) > capacity) { *count = static_cast<size_t>(needed); return 2; }
    if (needed > 0 && llama_tokenize(vocab, text, n, tokens, needed, add_special, parse_special) != needed)
      throw std::runtime_error("GGUF tokenization returned inconsistent output.");
    *count = static_cast<size_t>(needed);
    return 0;
  } catch (const std::exception &e) { fail(error, error_size, e.what()); return -1; }
  catch (...) { fail(error, error_size, "GGUF tokenization failed."); return -1; }
}
int32_t lab_gguf_vocab_size(const lab_gguf_model *owner) {
  return owner ? llama_vocab_n_tokens(llama_model_get_vocab(owner->value)) : 0;
}
int32_t lab_gguf_token_piece(const lab_gguf_model *owner, int32_t token, char *piece, size_t piece_size) {
  if (!owner || !piece || piece_size < 1 || piece_size > INT32_MAX) return -1;
  const auto *vocab = llama_model_get_vocab(owner->value);
  if (token < 0 || token >= llama_vocab_n_tokens(vocab)) return -1;
  return llama_token_to_piece(vocab, token, piece, static_cast<int32_t>(piece_size), 0, true);
}
int32_t lab_gguf_detokenize(const lab_gguf_model *owner, const int32_t *tokens, size_t count,
  char *text, size_t text_size, size_t *written, char *error, size_t error_size) {
  try {
    if (!owner || (!tokens && count > 0) || !text || !written || count > 1048576)
      throw std::runtime_error("Invalid GGUF detokenization request.");
    *written = 0;
    const auto *vocab = llama_model_get_vocab(owner->value);
    const auto size = llama_vocab_n_tokens(vocab);
    for (size_t i = 0; i < count; ++i)
      if (tokens[i] < 0 || tokens[i] >= size) throw std::runtime_error("A token id is outside this model's vocabulary.");
    if (count == 0) return 0;
    const auto n = llama_detokenize(vocab, tokens, static_cast<int32_t>(count), text,
      static_cast<int32_t>(std::min<size_t>(text_size, INT32_MAX)), false, true);
    if (n < 0) { *written = static_cast<size_t>(-n); return 2; }
    *written = static_cast<size_t>(n);
    return 0;
  } catch (const std::exception &e) { fail(error, error_size, e.what()); return -1; }
  catch (...) { fail(error, error_size, "GGUF detokenization failed."); return -1; }
}
}

// GGUF sentence encoders and cross-encoder rerankers for /v1/embeddings and /v1/rerank
// (specs/orvlet-engine-runtime-parity.md), added for the Orvlet Engine: an encoder model with mean,
// CLS, last-token or rank pooling, one context sized to its trained window, and one sequence per call.
struct lab_gguf_encoder {
  llama_model *model = nullptr;
  llama_context *context = nullptr;
  int32_t window = 0;
  bool is_reranker = false;
  ~lab_gguf_encoder() {
    if (context) { llama_synchronize(context); llama_free(context); }
    if (model) llama_model_free(model);
  }
};
extern "C" {
lab_gguf_encoder *lab_gguf_encoder_load(const char *path, lab_gguf_control *control, char *error, size_t error_size) {
  try {
    if (!path || cancelled(control)) { fail(error, error_size, "Model loading cancelled."); return nullptr; }
    std::call_once(initialization, [] {
      common_log_set_verbosity_thold(-1);
      llama_log_set(forward_log, nullptr);
      mtmd_helper_log_set(forward_log, nullptr);
      llama_backend_init();
    });
    auto backend = ggml_backend_metal_reg();
    auto device = backend && ggml_backend_reg_dev_count(backend) ? ggml_backend_reg_dev_get(backend, 0) : nullptr;
    if (!device || ggml_backend_dev_type(device) != GGML_BACKEND_DEVICE_TYPE_GPU)
      throw std::runtime_error("The bundled Metal backend is unavailable.");
    ggml_backend_dev_t devices[] = {device, nullptr};
    auto params = llama_model_default_params();
    params.devices = devices;
    params.n_gpu_layers = -1;
    // The pinned loader drains validation sequentially; every tensor still requires validation.
    params.check_tensors = true;
    // Load progress (specs/orvlet-engine-load-progress.md): llama.cpp's 0-1 value as (done, 10000).
    params.progress_callback = [](float value, void *user) {
      auto control = static_cast<lab_gguf_control *>(user);
      if (control && control->progress) {
        const float clamped = value < 0.f ? 0.f : (value > 1.f ? 1.f : value);
        control->progress(static_cast<int32_t>(clamped * 10000.f + 0.5f), 10000, control->progress_user);
      }
      return !cancelled(control);
    };
    params.progress_callback_user_data = control;
    auto result = std::make_unique<lab_gguf_encoder>();
    result->model = llama_model_load_from_file(path, params);
    if (!result->model) throw std::runtime_error("llama.cpp could not load this GGUF encoder.");
    if (cancelled(control)) throw std::runtime_error("Model loading cancelled.");
    const auto trained = llama_model_n_ctx_train(result->model);
    result->window = std::max(8, std::min(trained > 0 ? trained : 512, 8192));
    auto context = llama_context_default_params();
    context.n_ctx = result->window;
    context.n_batch = result->window;
    context.n_ubatch = result->window;
    context.n_seq_max = 1;
    context.embeddings = true;
    context.pooling_type = LLAMA_POOLING_TYPE_UNSPECIFIED;
    context.n_threads = context.n_threads_batch = std::max(1u, std::min(8u, std::thread::hardware_concurrency()));
    context.offload_kqv = true; context.op_offload = true;
    result->context = llama_init_from_model(result->model, context);
    if (!result->context) throw std::runtime_error("The Metal runtime could not allocate this GGUF encoder's context.");
    const auto pooling = llama_pooling_type(result->context);
    if (pooling != LLAMA_POOLING_TYPE_MEAN && pooling != LLAMA_POOLING_TYPE_CLS
        && pooling != LLAMA_POOLING_TYPE_LAST && pooling != LLAMA_POOLING_TYPE_RANK)
      throw std::runtime_error("This GGUF is not a sentence encoder or cross-encoder reranker (mean, CLS, last-token or rank pooling).");
    result->is_reranker = (pooling == LLAMA_POOLING_TYPE_RANK);
    return result.release();
  } catch (const std::exception &e) { fail(error, error_size, e.what()); return nullptr; }
  catch (...) { fail(error, error_size, "The native GGUF encoder loader failed."); return nullptr; }
}
void lab_gguf_encoder_free(lab_gguf_encoder *encoder) { delete encoder; }
int32_t lab_gguf_encoder_dimensions(const lab_gguf_encoder *encoder) {
  return encoder ? llama_model_n_embd(encoder->model) : 0;
}
int32_t lab_gguf_encoder_window(const lab_gguf_encoder *encoder) { return encoder ? encoder->window : 0; }
uint64_t lab_gguf_encoder_weights_bytes(const lab_gguf_encoder *encoder) {
  return encoder ? llama_model_size(encoder->model) : 0;
}
bool lab_gguf_encoder_is_reranker(const lab_gguf_encoder *encoder) {
  return encoder ? encoder->is_reranker : false;
}
int32_t lab_gguf_encoder_tokenize(const lab_gguf_encoder *encoder, const char *text, size_t length, bool add_special,
  int32_t *tokens, size_t capacity, size_t *count, char *error, size_t error_size) {
  try {
    if (!encoder || !text || !count || length > 8388608) throw std::runtime_error("Invalid GGUF encoder tokenization request.");
    *count = 0;
    const auto *vocab = llama_model_get_vocab(encoder->model);
    const auto n = static_cast<int32_t>(length);
    const int32_t needed = length == 0 && !add_special ? 0 : -llama_tokenize(vocab, text, n, nullptr, 0, add_special, false);
    if (needed < 0) throw std::runtime_error("GGUF tokenization failed.");
    if (static_cast<size_t>(needed) > capacity) { *count = static_cast<size_t>(needed); return 2; }
    if (needed > 0 && llama_tokenize(vocab, text, n, tokens, needed, add_special, false) != needed)
      throw std::runtime_error("GGUF tokenization returned inconsistent output.");
    *count = static_cast<size_t>(needed);
    return 0;
  } catch (const std::exception &e) { fail(error, error_size, e.what()); return -1; }
  catch (...) { fail(error, error_size, "GGUF tokenization failed."); return -1; }
}
int32_t lab_gguf_encoder_pair_tokens(const lab_gguf_encoder *encoder, const char *query, size_t query_length,
  const char *document, size_t document_length, int32_t *tokens, size_t capacity, size_t *count,
  char *error, size_t error_size) {
  try {
    if (!encoder || !query || !document || !count || query_length > 8388608 || document_length > 8388608)
      throw std::runtime_error("Invalid GGUF reranker pair tokenization request.");
    *count = 0;
    const auto *vocab = llama_model_get_vocab(encoder->model);
    auto tokenize_plain = [&](const char *text, size_t length) -> std::vector<llama_token> {
      if (length == 0) return {};
      const auto n = static_cast<int32_t>(length);
      const int32_t needed = -llama_tokenize(vocab, text, n, nullptr, 0, false, false);
      if (needed < 0) throw std::runtime_error("GGUF reranker tokenization failed.");
      std::vector<llama_token> out(static_cast<size_t>(needed));
      if (needed > 0 && llama_tokenize(vocab, text, n, out.data(), needed, false, false) != needed)
        throw std::runtime_error("GGUF reranker tokenization returned inconsistent output.");
      return out;
    };
    const auto query_tokens = tokenize_plain(query, query_length);
    const auto doc_tokens = tokenize_plain(document, document_length);
    llama_token eos_token = llama_vocab_eos(vocab);
    if (eos_token == LLAMA_TOKEN_NULL) eos_token = llama_vocab_sep(vocab);
    const llama_token bos_token = llama_vocab_bos(vocab);
    const llama_token sep_token = llama_vocab_sep(vocab);
    const bool add_bos = llama_vocab_get_add_bos(vocab);
    const bool add_eos = llama_vocab_get_add_eos(vocab);
    const bool add_sep = llama_vocab_get_add_sep(vocab);

    std::vector<llama_token> combined;
    combined.reserve(query_tokens.size() + doc_tokens.size() + 4);
    if (add_bos && bos_token != LLAMA_TOKEN_NULL) combined.push_back(bos_token);
    combined.insert(combined.end(), query_tokens.begin(), query_tokens.end());
    if (add_eos && eos_token != LLAMA_TOKEN_NULL) combined.push_back(eos_token);
    if (add_sep && sep_token != LLAMA_TOKEN_NULL) {
      combined.push_back(sep_token);
    } else if (!add_eos && sep_token != LLAMA_TOKEN_NULL) {
      combined.push_back(sep_token);
    }
    combined.insert(combined.end(), doc_tokens.begin(), doc_tokens.end());
    if (add_eos && eos_token != LLAMA_TOKEN_NULL) combined.push_back(eos_token);

    if (combined.size() > capacity) { *count = combined.size(); return 2; }
    if (!combined.empty()) std::memcpy(tokens, combined.data(), sizeof(int32_t) * combined.size());
    *count = combined.size();
    return 0;
  } catch (const std::exception &e) { fail(error, error_size, e.what()); return -1; }
  catch (...) { fail(error, error_size, "GGUF reranker pair tokenization failed."); return -1; }
}
int32_t lab_gguf_encoder_embed(lab_gguf_encoder *encoder, const int32_t *tokens, size_t count, float *output,
  size_t dimensions, char *error, size_t error_size) {
  try {
    if (!encoder || !tokens || !output || count == 0) throw std::runtime_error("Invalid GGUF encoder request.");
    if (encoder->is_reranker)
      throw std::runtime_error("This GGUF is a cross-encoder reranker (rank pooling) and cannot produce sentence embeddings; use /v1/rerank.");
    if (count > static_cast<size_t>(encoder->window)) throw std::runtime_error("The input exceeds the encoder's window.");
    const auto width = llama_model_n_embd(encoder->model);
    if (width <= 0 || dimensions != static_cast<size_t>(width)) throw std::runtime_error("Unexpected GGUF encoder dimensions.");
    const auto *vocab = llama_model_get_vocab(encoder->model);
    const auto size = llama_vocab_n_tokens(vocab);
    for (size_t i = 0; i < count; ++i)
      if (tokens[i] < 0 || tokens[i] >= size) throw std::runtime_error("A token id is outside this encoder's vocabulary.");
    if (auto memory = llama_get_memory(encoder->context)) llama_memory_clear(memory, true);
    auto batch = llama_batch_init(static_cast<int32_t>(count), 0, 1);
    struct Batch { llama_batch value; ~Batch() { llama_batch_free(value); } } owned{batch};
    for (size_t i = 0; i < count; ++i) {
      batch.token[i] = tokens[i];
      batch.pos[i] = static_cast<llama_pos>(i);
      batch.n_seq_id[i] = 1;
      batch.seq_id[i][0] = 0;
      batch.logits[i] = true;
    }
    batch.n_tokens = static_cast<int32_t>(count);
    const auto status = llama_model_has_encoder(encoder->model) && !llama_model_has_decoder(encoder->model)
      ? llama_encode(encoder->context, batch) : llama_decode(encoder->context, batch);
    if (status != 0) throw std::runtime_error("The GGUF encoder failed to encode the input.");
    const float *pooled = llama_get_embeddings_seq(encoder->context, 0);
    if (!pooled) throw std::runtime_error("The GGUF encoder returned no pooled embedding.");
    std::memcpy(output, pooled, sizeof(float) * dimensions);
    return 0;
  } catch (const std::exception &e) { fail(error, error_size, e.what()); return -1; }
  catch (...) { fail(error, error_size, "The GGUF encoder failed."); return -1; }
}
int32_t lab_gguf_encoder_rank(lab_gguf_encoder *encoder, const int32_t *tokens, size_t count, float *score,
  char *error, size_t error_size) {
  try {
    if (!encoder || !tokens || !score || count == 0) throw std::runtime_error("Invalid GGUF reranker request.");
    if (!encoder->is_reranker)
      throw std::runtime_error("This GGUF encoder does not declare rank pooling for cross-encoder reranking.");
    if (count > static_cast<size_t>(encoder->window)) throw std::runtime_error("The query/document pair exceeds the reranker's window.");
    const auto *vocab = llama_model_get_vocab(encoder->model);
    const auto size = llama_vocab_n_tokens(vocab);
    for (size_t i = 0; i < count; ++i)
      if (tokens[i] < 0 || tokens[i] >= size) throw std::runtime_error("A token id is outside this reranker's vocabulary.");
    if (auto memory = llama_get_memory(encoder->context)) llama_memory_clear(memory, true);
    auto batch = llama_batch_init(static_cast<int32_t>(count), 0, 1);
    struct Batch { llama_batch value; ~Batch() { llama_batch_free(value); } } owned{batch};
    for (size_t i = 0; i < count; ++i) {
      batch.token[i] = tokens[i];
      batch.pos[i] = static_cast<llama_pos>(i);
      batch.n_seq_id[i] = 1;
      batch.seq_id[i][0] = 0;
      batch.logits[i] = true;
    }
    batch.n_tokens = static_cast<int32_t>(count);
    const auto status = llama_model_has_encoder(encoder->model) && !llama_model_has_decoder(encoder->model)
      ? llama_encode(encoder->context, batch) : llama_decode(encoder->context, batch);
    if (status != 0) throw std::runtime_error("The GGUF reranker failed to score the query/document pair.");
    const float *ranked = llama_get_embeddings_seq(encoder->context, 0);
    if (!ranked || !std::isfinite(ranked[0])) throw std::runtime_error("The GGUF reranker returned no valid rank score.");
    *score = ranked[0];
    return 0;
  } catch (const std::exception &e) { fail(error, error_size, e.what()); return -1; }
  catch (...) { fail(error, error_size, "The GGUF reranker failed."); return -1; }
}
}

// System One's explicit candidate-logit contract. This context never becomes a retained chat cache.
int32_t lab_gguf_system_one(lab_gguf_model *owner, const char *input, uint32_t context_tokens,
  lab_gguf_control *control, char *result_json, size_t result_size, char *error, size_t error_size) {
  try {
    if (!owner || !input) throw std::runtime_error("Missing System One model or input.");
    if (cancelled(control)) return 1;
    if (llama_model_is_recurrent(owner->value) || llama_model_is_hybrid(owner->value) || llama_model_n_swa(owner->value) != 0) {
      fail(error, error_size, "Batched System One requires qualified full-attention GGUF state; hybrid, recurrent and sliding-window models are unsupported."); return 3;
    }
    const auto body = common_json::parse(input);
    const auto prompts = body.at("prompts").get<std::vector<std::string>>();
    const auto counts = body.at("counts").get<std::vector<int>>();
    const bool serial = body.value("serial_reference", false);
    if (prompts.empty() || prompts.size() > 64 || counts.size() != prompts.size()) throw std::runtime_error("Invalid System One batch.");
    const auto *vocab = llama_model_get_vocab(owner->value);
    std::vector<llama_token> labels;
    for (char ch = 'A'; ch <= 'Z'; ++ch) {
      const std::string text(1, ch);
      auto ids = common_tokenize(vocab, text, false, false);
      if (ids.size() != 1 || common_token_to_piece(vocab, ids[0], false) != text
        || std::find(labels.begin(), labels.end(), ids[0]) != labels.end()) {
        fail(error, error_size, "Batched System One requires exact distinct single-token A-Z labels."); return 3;
      }
      labels.push_back(ids[0]);
    }
    std::vector<std::vector<llama_token>> rows;
    size_t maximum = 0, logical = 0;
    for (size_t i = 0; i < prompts.size(); ++i) {
      if (counts[i] < 2 || counts[i] > 26) throw std::runtime_error("Invalid System One candidates.");
      auto tokens = common_tokenize(vocab, prompts[i], true, true);
      if (tokens.empty() || tokens.size() > context_tokens) {
        fail(error, error_size, "System One input exceeds the loaded context and was not truncated."); return 2;
      }
      maximum = std::max(maximum, tokens.size()); logical += tokens.size(); rows.push_back(std::move(tokens));
    }
    size_t prefix = rows[0].size() - 1;
    for (const auto &row : rows) {
      prefix = std::min(prefix, row.size() - 1);
      size_t p = 0; while (p < prefix && row[p] == rows[0][p]) ++p;
      prefix = p;
    }
    const int width = serial ? 1 : static_cast<int>(rows.size());
    auto params = llama_context_default_params();
    params.n_ctx = static_cast<uint32_t>(((maximum + 255) / 256) * 256 * width);
    params.n_batch = 128; params.n_ubatch = 128; params.n_seq_max = width; params.n_rs_seq = 0;
    params.kv_unified = true;
    params.type_k = owner->kv_type_k == 8 ? GGML_TYPE_Q8_0 : (owner->kv_type_k == 4 ? GGML_TYPE_Q4_0 : GGML_TYPE_F16); params.type_v = owner->kv_type_v == 8 ? GGML_TYPE_Q8_0 : (owner->kv_type_v == 4 ? GGML_TYPE_Q4_0 : GGML_TYPE_F16);
    params.n_threads = params.n_threads_batch = owner->threads;
    params.offload_kqv = true; params.op_offload = true; params.flash_attn_type = owner->flash_attn;
    if (params.flash_attn_type == LLAMA_FLASH_ATTN_TYPE_DISABLED && params.type_v != GGML_TYPE_F16) params.type_v = GGML_TYPE_F16;
    apply_moe_cache(owner, params);
    lab_owned_context context(owner->new_context(params), {owner});
    if (!context) throw std::runtime_error("The Metal runtime could not allocate System One contexts.");
    apply_active_loras(owner, context.get());
    struct Batch { llama_batch value = llama_batch_init(128, 0, 1); ~Batch() { llama_batch_free(value); } } holder;
    auto &batch = holder.value;
    int forwards = 0, peak = 1;
    // Empty rules apply only the shared power duty cycle, without sampling or altering logits.
    lab_gguf_rules pacing(nullptr, vocab);
    auto decode = [&]() -> bool {
      if (cancelled(control)) return false;
      if (llama_decode(context.get(), batch) != 0) throw std::runtime_error("System One batched decode failed.");
      llama_synchronize(context.get()); ++forwards;
      pacing.before_sample(context.get(), -1, forwards);
      if (control && control->progress) control->progress(forwards, 0, control->progress_user);
      return !cancelled(control);
    };
    auto add = [&](llama_token token, int pos, int seq, bool logits) {
      int i = batch.n_tokens++;
      batch.token[i] = token; batch.pos[i] = pos; batch.n_seq_id[i] = 1;
      batch.seq_id[i][0] = seq; batch.logits[i] = logits;
    };
    std::vector<std::vector<double>> scores(rows.size());
    auto read = [&](size_t row, int idx) {
      const float *logits = llama_get_logits_ith(context.get(), idx);
      if (!logits) throw std::runtime_error("System One received no logits.");
      for (int c = 0; c < counts[row]; ++c) {
        const double value = logits[labels[c]];
        if (!std::isfinite(value)) throw std::runtime_error("System One received nonfinite logits.");
        scores[row].push_back(value);
      }
    };
    if (serial) {
      for (size_t row = 0; row < rows.size(); ++row) {
        llama_memory_clear(llama_get_memory(context.get()), true);
        for (size_t start = 0; start < rows[row].size(); start += 128) {
          batch.n_tokens = 0;
          for (size_t pos = start; pos < std::min(rows[row].size(), start + 128); ++pos)
            add(rows[row][pos], static_cast<int>(pos), 0, pos + 1 == rows[row].size());
          if (!decode()) return 1;
        }
        read(row, batch.n_tokens - 1);
      }
    } else {
      for (size_t start = 0; start < prefix; start += 128) {
        batch.n_tokens = 0;
        for (size_t pos = start; pos < std::min(prefix, start + 128); ++pos)
          add(rows[0][pos], static_cast<int>(pos), 0, false);
        if (!decode()) return 1;
      }
      for (int seq = 1; seq < width; ++seq)
        llama_memory_seq_cp(llama_get_memory(context.get()), 0, seq, 0, static_cast<llama_pos>(prefix));
      for (size_t pos = prefix; pos < maximum; ++pos) {
        batch.n_tokens = 0;
        std::vector<std::pair<size_t, int>> final;
        for (size_t row = 0; row < rows.size(); ++row) if (pos < rows[row].size()) {
          const bool last = pos + 1 == rows[row].size();
          if (last) final.emplace_back(row, batch.n_tokens);
          add(rows[row][pos], static_cast<int>(pos), static_cast<int>(row), last);
        }
        peak = std::max(peak, batch.n_tokens);
        if (!decode()) return 1;
        for (const auto &item : final) read(item.first, item.second);
      }
    }
    common_json score_json = common_json::array();
    for (const auto &row : scores) {
      common_json values = common_json::array();
      for (double score : row) values.push_back(score);
      score_json.push_back(std::move(values));
    }
    const auto encoded = common_json({{"logits", score_json}, {"shared_prefill_tokens", serial ? 0 : prefix},
      {"question_tokens", serial ? logical : logical - prefix * rows.size()}, {"forward_calls", forwards}, {"batch_rows", peak}}).dump();
    if (!result_json || encoded.size() >= result_size) throw std::runtime_error("System One response exceeds its native buffer.");
    if (cancelled(control)) return 1;
    std::memcpy(result_json, encoded.c_str(), encoded.size() + 1);
    return 0;
  } catch (const std::exception &exception) { fail(error, error_size, exception.what()); return -1; }
}

// Quantization comparison perplexity (specs/quantization-matrix-v153-row-1097.md): one ephemeral
// sequence, logits for every position, no sampler and no retained chat cache.
int32_t lab_gguf_score_tokens(lab_gguf_model *owner, const int32_t *tokens, size_t count, lab_gguf_control *control,
  double *losses, char *error, size_t error_size) {
  try {
    if (!owner || !tokens || !losses) throw std::runtime_error("Missing scoring model or buffers.");
    if (count < 2 || count > 4096) { fail(error, error_size, "The scoring sample must have 2 to 4096 tokens."); return 2; }
    const auto *vocab = llama_model_get_vocab(owner->value);
    const int32_t vocabulary = llama_vocab_n_tokens(vocab);
    for (size_t i = 0; i < count; ++i) {
      if (tokens[i] < 0 || tokens[i] >= vocabulary) { fail(error, error_size, "A scoring token is outside the model vocabulary."); return 2; }
    }
    if (cancelled(control)) return 1;
    constexpr int chunk = 128;
    auto params = llama_context_default_params();
    params.n_ctx = static_cast<uint32_t>(((count + 255) / 256) * 256);
    params.n_batch = chunk; params.n_ubatch = chunk; params.n_seq_max = 1;
    params.type_k = owner->kv_type_k == 8 ? GGML_TYPE_Q8_0 : (owner->kv_type_k == 4 ? GGML_TYPE_Q4_0 : GGML_TYPE_F16); params.type_v = owner->kv_type_v == 8 ? GGML_TYPE_Q8_0 : (owner->kv_type_v == 4 ? GGML_TYPE_Q4_0 : GGML_TYPE_F16);
    params.n_threads = params.n_threads_batch = owner->threads;
    params.offload_kqv = true; params.op_offload = true; params.flash_attn_type = owner->flash_attn;
    if (params.flash_attn_type == LLAMA_FLASH_ATTN_TYPE_DISABLED && params.type_v != GGML_TYPE_F16) params.type_v = GGML_TYPE_F16;
    apply_moe_cache(owner, params);
    lab_owned_context context(owner->new_context(params), {owner});
    if (!context) throw std::runtime_error("The Metal runtime could not allocate a scoring context.");
    apply_active_loras(owner, context.get());
    struct Batch { llama_batch value = llama_batch_init(chunk, 0, 1); ~Batch() { llama_batch_free(value); } } holder;
    auto &batch = holder.value;
    // The last token is only a target; every earlier position predicts its successor.
    const size_t inputs = count - 1;
    for (size_t start = 0; start < inputs; start += chunk) {
      if (cancelled(control)) return 1;
      const size_t end = std::min(inputs, start + chunk);
      batch.n_tokens = 0;
      for (size_t pos = start; pos < end; ++pos) {
        const int i = batch.n_tokens++;
        batch.token[i] = tokens[pos]; batch.pos[i] = static_cast<llama_pos>(pos); batch.n_seq_id[i] = 1;
        batch.seq_id[i][0] = 0; batch.logits[i] = true;
      }
      if (llama_decode(context.get(), batch) != 0) throw std::runtime_error("Scoring decode failed.");
      llama_synchronize(context.get());
      for (size_t pos = start; pos < end; ++pos) {
        const float *logits = llama_get_logits_ith(context.get(), static_cast<int32_t>(pos - start));
        if (!logits) throw std::runtime_error("Scoring received no logits.");
        double maximum = -INFINITY;
        for (int32_t v = 0; v < vocabulary; ++v) {
          if (std::isnan(logits[v]) || logits[v] == INFINITY) throw std::runtime_error("Scoring received invalid logits.");
          maximum = std::max(maximum, static_cast<double>(logits[v]));
        }
        const double target = logits[tokens[pos + 1]];
        if (!std::isfinite(maximum) || !std::isfinite(target)) throw std::runtime_error("Scoring found no finite target probability.");
        double sum = 0;
        for (int32_t v = 0; v < vocabulary; ++v) sum += std::exp(static_cast<double>(logits[v]) - maximum);
        const double loss = maximum + std::log(sum) - target;
        if (!std::isfinite(loss) || loss < 0) throw std::runtime_error("Scoring produced an invalid token loss.");
        losses[pos] = loss;
      }
    }
    return cancelled(control) ? 1 : 0;
  } catch (const std::exception &exception) { fail(error, error_size, exception.what()); return -1; }
}
