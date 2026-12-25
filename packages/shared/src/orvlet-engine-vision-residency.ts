// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Runtime-validated schemas for dynamic on-demand vision encoder residency
// (`specs/on-demand-vision-residency.md`) and Hy4-Flash mmap Engram telemetry
// (`specs/orvlet-engine-hy4-flash.md`).
import { z } from "zod";

const byteCount = z.number().int().nonnegative();

export const orvletVisionResidencyModeSchema = z.enum([
  "alwaysResident",
  "onDemand",
  "autoTightFit",
]);
export type OrvletVisionResidencyMode = z.infer<typeof orvletVisionResidencyModeSchema>;

export const orvletVisionResidencyStateSchema = z.enum([
  "unloaded",
  "loading",
  "resident",
  "evicted",
]);
export type OrvletVisionResidencyState = z.infer<typeof orvletVisionResidencyStateSchema>;

export const orvletVisionResidencyBackendSchema = z.enum(["mlx", "gguf"]);
export type OrvletVisionResidencyBackend = z.infer<typeof orvletVisionResidencyBackendSchema>;

export const orvletVisionResidencyEvictionReasonSchema = z.enum([
  "idle_ttl",
  "memory_pressure_warning",
  "memory_pressure_critical",
  "manual",
]);
export type OrvletVisionResidencyEvictionReason = z.infer<typeof orvletVisionResidencyEvictionReasonSchema>;

export const orvletVisionResidencyPolicySchema = z
  .object({
    mode: orvletVisionResidencyModeSchema.default("autoTightFit"),
    idleEvictSeconds: z.number().finite().min(0.05).max(86_400).default(60),
    tightFitHeadroomRatio: z.number().finite().min(0).max(0.95).default(0.25),
    minimumHeadroomBytes: byteCount.default(4 * 1024 * 1024 * 1024),
  })
  .strict();
export type OrvletVisionResidencyPolicy = z.infer<typeof orvletVisionResidencyPolicySchema>;

export const orvletVisionResidencyTelemetrySchema = z
  .object({
    policy: orvletVisionResidencyModeSchema,
    effectiveOnDemand: z.boolean(),
    backend: orvletVisionResidencyBackendSchema,
    state: orvletVisionResidencyStateSchema,
    idleEvictSeconds: z.number().finite().nonnegative(),
    visionWeightsBytes: byteCount,
    residentBytes: byteCount,
    peakResidentBytes: byteCount,
    reclaimedBytes: byteCount,
    loadCount: z.number().int().nonnegative(),
    evictionCount: z.number().int().nonnegative(),
    lastUsedAt: z.number().finite().nullish(),
    lastReloadLatencyMs: z.number().finite().nonnegative().nullish(),
    lastEvictionReason: orvletVisionResidencyEvictionReasonSchema.nullish(),
  })
  .passthrough();
export type OrvletVisionResidencyTelemetry = z.infer<typeof orvletVisionResidencyTelemetrySchema>;

export const orvletHy4FlashEngramTelemetrySchema = z
  .object({
    prefetchedBytes: byteCount,
    hitCount: z.number().int().nonnegative(),
    missCount: z.number().int().nonnegative(),
    residentBytes: byteCount,
    peakResidentBytes: byteCount,
    mappedTableBytes: byteCount,
    shardCount: z.number().int().nonnegative(),
    rowsFetched: z.number().int().nonnegative(),
    bytesRead: byteCount,
    stalls: z.number().int().nonnegative(),
    stallSeconds: z.number().finite().nonnegative(),
  })
  .passthrough();
export type OrvletHy4FlashEngramTelemetry = z.infer<typeof orvletHy4FlashEngramTelemetrySchema>;
