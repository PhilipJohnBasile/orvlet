// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Row 2659 (specs/orvlet-engine-effective-flags.md): one log line naming every ORVLET_ENGINE_* setting in
// effect, notices for a setting the engine cannot honour on its own (unknown name, value it would ignore),
// and refusals for a setting another setting silently disables, which stop the start. The idea comes from
// an earlier engine project's `effective_flags.py` (MIT, Philip John Basile); a misconfigured GPU-prefill flag once
// cost 3 h 14 min there.

import Foundation

enum EngineEffectiveFlags {
  struct Report: Equatable {
    var settings: [String: String]
    var notices: [String]
    var refusals: [String] = []
    /// "ORVLET_ENGINE_A=1 ORVLET_ENGINE_B=x", sorted; "none" when nothing is set.
    var line: String { settings.isEmpty ? "none" : settings.sorted { $0.key < $1.key }.map { "\($0.key)=\($0.value)" }.joined(separator: " ") }
  }

  /// Settings the engine reads (kept in step with the sources by `EngineEffectiveFlagsTests`).
  static let known: Set<String> = [
    "ORVLET_ENGINE_AUTO_SELFTUNE_CANARY_SECONDS", "ORVLET_ENGINE_AUTO_SELFTUNE_IDLE_SECONDS",
    "ORVLET_ENGINE_AUTO_SELFTUNE_MIN_TURNS",
    "ORVLET_ENGINE_BATCH_PIPELINE", "ORVLET_ENGINE_BATCH_PROMPT_ORDER", "ORVLET_ENGINE_BATCH_ROW_KERNEL",
    "ORVLET_ENGINE_BATCH_ROW_KERNEL_TILE", "ORVLET_ENGINE_BATCH_STICKY_STATE", "ORVLET_ENGINE_BATCH_TRACE",
    "ORVLET_ENGINE_CLUSTER_ALLOW_LOOPBACK",
    "ORVLET_ENGINE_COLD_CACHE_COMPRESSION", "ORVLET_ENGINE_COMPILED_GRAPHS", "ORVLET_ENGINE_DIAG_ROUTE_SYNC",
    "ORVLET_ENGINE_EXPERT_CACHE_POLICY", "ORVLET_ENGINE_EXPERT_PREFETCH", "ORVLET_ENGINE_EXPERT_PREFETCH_DEPTH",
    "ORVLET_ENGINE_EXPERT_TOPP", "ORVLET_ENGINE_EXPERT_TOPP_MIN", "ORVLET_ENGINE_EXPERT_TRACE", "ORVLET_ENGINE_EXPERT_PINS",
    "ORVLET_ENGINE_FLINT_MEGAKERNEL", "ORVLET_ENGINE_FLOAT16_ATTENTION", "ORVLET_ENGINE_HUB_BASE",
    "ORVLET_ENGINE_LEARNED_PREWARM_GB", "ORVLET_ENGINE_LEARNED_RESIDENCY", "ORVLET_ENGINE_LOAD_TRACE",
    "ORVLET_ENGINE_MEGAKERNEL_DECODE", "ORVLET_ENGINE_PIPELINE_WARMUP", "ORVLET_ENGINE_PREFILL_CACHE_ALIGN",
    "ORVLET_ENGINE_PREFILL_GROUP",
    "ORVLET_ENGINE_PRISM_DECODE", "ORVLET_ENGINE_RESEARCH_ALLOW_LOOPBACK", "ORVLET_ENGINE_RESIDENCY_HEARTBEAT",
    "ORVLET_ENGINE_RESIDENCY_HEARTBEAT_SECONDS", "ORVLET_ENGINE_SHORT_VERIFY", "ORVLET_ENGINE_SINGLE_SORT_MOE",
    "ORVLET_ENGINE_VERIFY_WINDOW",
    "ORVLET_ENGINE_LLAMA_PREFIX", "ORVLET_ENGINE_LLAMA_SOURCE", "ORVLET_ENGINE_JPEG_PREFIX",
    "ORVLET_ENGINE_DELIVERY_STALL_SECONDS", "ORVLET_ENGINE_DRAFT_HEAD_TRAINING",
    "ORVLET_ENGINE_INT8_KV_PINNED_PREFILL", "ORVLET_ENGINE_INT8_KV_TAIL",
    "ORVLET_ENGINE_KERNEL_AUTOTUNE", "ORVLET_ENGINE_KERNEL_AUTOTUNE_BUDGET",
    "ORVLET_ENGINE_REQUEST_DEADLINE_SECONDS", "ORVLET_ENGINE_STATE_DIR",
    "ORVLET_ENGINE_W4A8_PREFILL",
    "ORVLET_ENGINE_METAL_IO", "ORVLET_ENGINE_PREFILL_CHUNK_SIZE",
    "ORVLET_ENGINE_SPEC_MAX_DRAFT_TOKENS", "ORVLET_ENGINE_KEEP_CACHE_IN_RAM",
    "ORVLET_ENGINE_ANE_OFFLOAD", "ORVLET_ENGINE_WIRED_LIMIT_BYTES",
    "ORVLET_ENGINE_ALLOW_FM101_MIXED_SHARED_EXPERT",
    "ORVLET_ENGINE_ASYM_KV_DISABLE_FUSED", "ORVLET_ENGINE_DASC",
    "ORVLET_ENGINE_DISABLE_KV_PREALLOC", "ORVLET_ENGINE_DRAFT_HEAD_IDLE_SECONDS",
    "ORVLET_ENGINE_DRAFT_HEAD_VERIFY", "ORVLET_ENGINE_FUSED_ROW_EXACT_MULTI_QUERY",
    "ORVLET_ENGINE_GPU_KEEPALIVE_HOLD_MS", "ORVLET_ENGINE_HYBRID_REUSE_POLICY",
    "ORVLET_ENGINE_INT4_KV_PINNED_PREFILL", "ORVLET_ENGINE_INT8_KV_BLOCK_TOKENS",
    "ORVLET_ENGINE_INT8_KV_SIMDGROUPS", "ORVLET_ENGINE_METAL4_BANDWIDTH",
    "ORVLET_ENGINE_MK_FFN_ROWS", "ORVLET_ENGINE_MK_FFN_SIMDGROUPS",
    "ORVLET_ENGINE_MK_FUSED_RMSNORM", "ORVLET_ENGINE_MK_HEAD_SIMDGROUPS",
    "ORVLET_ENGINE_MK_PROJ_ROWS", "ORVLET_ENGINE_MK_PROJ_SIMDGROUPS",
  ]

  /// `residencyHeartbeatEnabled` is the supervisor's hello option: the heartbeat it turns on counts the
  /// same as the environment switch, so the seconds setting is refused only when both are off.
  static func report(environment: [String: String], residencyHeartbeatEnabled: Bool = false) -> Report {
    let settings = environment.filter { $0.key.hasPrefix("ORVLET_ENGINE_") }
    var notices: [String] = []
    var refusals: [String] = []
    for name in settings.keys.sorted() where !known.contains(name) {
      notices.append("\(name) is not a setting this engine reads; check the spelling.")
    }
    func has(_ name: String) -> Bool { settings[name] != nil }
    if has("ORVLET_ENGINE_EXPERT_PREFETCH_DEPTH"), settings["ORVLET_ENGINE_EXPERT_PREFETCH"] == "0" {
      refusals.append("ORVLET_ENGINE_EXPERT_PREFETCH_DEPTH has no effect while ORVLET_ENGINE_EXPERT_PREFETCH=0.")
    }
    if has("ORVLET_ENGINE_LEARNED_PREWARM_GB"), settings["ORVLET_ENGINE_LEARNED_RESIDENCY"] == "0" {
      refusals.append("ORVLET_ENGINE_LEARNED_PREWARM_GB has no effect while ORVLET_ENGINE_LEARNED_RESIDENCY=0.")
    }
    if let idleRaw = settings["ORVLET_ENGINE_AUTO_SELFTUNE_IDLE_SECONDS"], let idle = Double(idleRaw), idle <= 0 {
      if has("ORVLET_ENGINE_AUTO_SELFTUNE_CANARY_SECONDS") {
        refusals.append("ORVLET_ENGINE_AUTO_SELFTUNE_CANARY_SECONDS has no effect while ORVLET_ENGINE_AUTO_SELFTUNE_IDLE_SECONDS disables automatic self-tuning.")
      }
      if has("ORVLET_ENGINE_AUTO_SELFTUNE_MIN_TURNS") {
        refusals.append("ORVLET_ENGINE_AUTO_SELFTUNE_MIN_TURNS has no effect while ORVLET_ENGINE_AUTO_SELFTUNE_IDLE_SECONDS disables automatic self-tuning.")
      }
    }
    if has("ORVLET_ENGINE_BATCH_ROW_KERNEL_TILE") {
      if settings["ORVLET_ENGINE_BATCH_ROW_KERNEL"] == "0" {
        refusals.append("ORVLET_ENGINE_BATCH_ROW_KERNEL_TILE has no effect while ORVLET_ENGINE_BATCH_ROW_KERNEL=0.")
      }
      let parts = (settings["ORVLET_ENGINE_BATCH_ROW_KERNEL_TILE"] ?? "").split(separator: "x").compactMap { Int($0) }
      if !(parts.count == 2 && [1, 2, 4].contains(parts[0]) && (1...8).contains(parts[1])) {
        notices.append("ORVLET_ENGINE_BATCH_ROW_KERNEL_TILE must be <rows>x<simdgroups> with rows 1, 2 or 4 and simdgroups 1-8; the default 2x2 is used.")
      }
    }
    if has("ORVLET_ENGINE_EXPERT_TOPP_MIN"), NativeExpertTopP.parse(settings) == nil {
      refusals.append("ORVLET_ENGINE_EXPERT_TOPP_MIN has no effect because ORVLET_ENGINE_EXPERT_TOPP is not a number between 0 and 1.")
    }
    if has("ORVLET_ENGINE_EXPERT_TOPP"), NativeExpertTopP.parse(settings) == nil {
      notices.append("ORVLET_ENGINE_EXPERT_TOPP must be a number greater than 0 and less than 1; adaptive expert count stays off.")
    }
    if has("ORVLET_ENGINE_RESIDENCY_HEARTBEAT_SECONDS"), settings["ORVLET_ENGINE_RESIDENCY_HEARTBEAT"] != "1",
      !residencyHeartbeatEnabled {
      refusals.append("ORVLET_ENGINE_RESIDENCY_HEARTBEAT_SECONDS only applies when ORVLET_ENGINE_RESIDENCY_HEARTBEAT=1 (or the load option) turns the heartbeat on.")
    }
    return Report(settings: settings, notices: notices, refusals: refusals)
  }
}
