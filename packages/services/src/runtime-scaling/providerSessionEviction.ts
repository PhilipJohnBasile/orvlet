// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The Local Host and its workspace agents use the same eviction rules in their own processes.
export {
  NATIVE_RESUME_IDLE_EVICT_MS,
  NON_RESUME_IDLE_EVICT_MS,
  ProviderSessionEvictionManager,
  type EvictableProviderSession,
  type ProviderSessionEvictionOptions,
} from "@orvlet/shared/external-agents-node";
