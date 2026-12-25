// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Live Local Cloud-Savings Meter feed for the workspace council header (row #3411,
 * specs/council-cpu-workbench-differentiators.md). Reads local-only token usage from
 * IUsageStatsService + active task usage from IOrvletTaskService and classifies local providers
 * strictly by built-in on-device IDs or loopback baseUrl (never counting cloud APIs or PCC).
 */
import { useEffect, useMemo, useRef, useState } from "react";
import type { AppUsageSnapshot, OrvletTaskTokenUsageResult } from "@orvlet/shared";
import { isLoopbackHost } from "@orvlet/shared/offline-mode";
import type { LocalTokenUsageSample } from "@orvlet/shared/workbench/zero-egress-and-savings";
import { useOptionalBaseWorkspaceServices } from "../hooks/useWorkspaceServices.js";

const POLL_MS = 15_000;
const CUMULATIVE_OTHER_SESSION_ID = "__cumulative_local_history__";
const APPLE_PCC_MODEL_ID = "apple-private-cloud-compute";

const BUILTIN_LOCAL_PROVIDER_IDS: ReadonlySet<string> = new Set([
  "orvlet-engine",
  "ollama",
  "lmstudio",
  "lm-studio",
  "apple-foundation-models",
  "apple-fm",
  "mlx",
  "llama-cpp",
  "local",
]);

export interface LocalProviderEndpointLike {
  readonly id?: string;
  readonly providerId?: string;
  readonly api?: { readonly baseUrl?: string | null } | null;
  readonly effectiveConfig?: { readonly api?: { readonly baseUrl?: string | null } | null } | null;
}

/** Extracts provider IDs whose configured API baseUrl resolves strictly to a loopback host. */
export function resolveLocalProviderIds(
  providers: readonly LocalProviderEndpointLike[] | null | undefined,
): ReadonlySet<string> {
  const localIds = new Set<string>(BUILTIN_LOCAL_PROVIDER_IDS);
  for (const provider of providers ?? []) {
    const id = (provider.providerId ?? provider.id)?.trim().toLowerCase();
    if (!id) continue;
    const rawUrl = (provider.effectiveConfig?.api?.baseUrl ?? provider.api?.baseUrl)?.trim();
    if (!rawUrl) continue;
    try {
      const parsed = new URL(rawUrl);
      if (isLoopbackHost(parsed.hostname)) {
        localIds.add(id);
      }
    } catch {
      // Ignore malformed baseUrl.
    }
  }
  return localIds;
}

/** True only when a usage row represents on-device / loopback local inference (never cloud or PCC). */
export function isLocalUsageEntry(
  providerId: string | null | undefined,
  modelId: string | null | undefined,
  localProviderIds: ReadonlySet<string>,
): boolean {
  const normalizedModel = modelId?.trim().toLowerCase() ?? "";
  if (normalizedModel === APPLE_PCC_MODEL_ID) return false;
  const normalizedProvider = providerId?.trim().toLowerCase() ?? "";
  if (!normalizedProvider) return false;
  return localProviderIds.has(normalizedProvider);
}

function splitCachedAndUncached(inputTokens: number, cacheReadTokens: number): {
  uncachedInputTokens: number;
  cachedInputTokens: number;
} {
  const safeInput = Number.isFinite(inputTokens) && inputTokens > 0 ? Math.trunc(inputTokens) : 0;
  const safeCache = Number.isFinite(cacheReadTokens) && cacheReadTokens > 0 ? Math.trunc(cacheReadTokens) : 0;
  const cachedInputTokens = Math.min(safeCache, safeInput);
  return {
    uncachedInputTokens: Math.max(0, safeInput - cachedInputTokens),
    cachedInputTokens,
  };
}

/**
 * Builds non-double-counted `LocalTokenUsageSample[]` from cumulative app usage and optional
 * active-task usage so `aggregateCloudSavingsMeter` reports exact session and cumulative savings.
 */
export function buildLocalCloudSavingsSamples(input: {
  readonly appUsageSnapshot: AppUsageSnapshot | null;
  readonly activeSessionId?: string | null;
  readonly activeTaskUsage: OrvletTaskTokenUsageResult | null;
  readonly localProviderIds: ReadonlySet<string>;
}): LocalTokenUsageSample[] {
  const samples: LocalTokenUsageSample[] = [];
  let activeUncached = 0;
  let activeCached = 0;
  let activeOutput = 0;

  if (input.activeSessionId && input.activeTaskUsage?.models?.length) {
    for (const row of input.activeTaskUsage.models) {
      if (!isLocalUsageEntry(row.providerId, row.modelId, input.localProviderIds)) continue;
      const { uncachedInputTokens, cachedInputTokens } = splitCachedAndUncached(
        row.inputTokens,
        row.cacheReadTokens,
      );
      const outputTokens = Number.isFinite(row.outputTokens) && row.outputTokens > 0 ? Math.trunc(row.outputTokens) : 0;
      activeUncached += uncachedInputTokens;
      activeCached += cachedInputTokens;
      activeOutput += outputTokens;
    }
    if (activeUncached > 0 || activeCached > 0 || activeOutput > 0) {
      samples.push({
        sessionId: input.activeSessionId,
        uncachedInputTokens: activeUncached,
        cachedInputTokens: activeCached,
        outputTokens: activeOutput,
      });
    }
  }

  let totalUncached = 0;
  let totalCached = 0;
  let totalOutput = 0;
  for (const row of input.appUsageSnapshot?.models ?? []) {
    if (!isLocalUsageEntry(row.providerId, row.modelId, input.localProviderIds)) continue;
    const { uncachedInputTokens, cachedInputTokens } = splitCachedAndUncached(
      row.inputTokens,
      row.cacheReadTokens ?? 0,
    );
    const outputTokens = Number.isFinite(row.outputTokens) && row.outputTokens > 0 ? Math.trunc(row.outputTokens) : 0;
    totalUncached += uncachedInputTokens;
    totalCached += cachedInputTokens;
    totalOutput += outputTokens;
  }

  const remainderUncached = Math.max(0, totalUncached - activeUncached);
  const remainderCached = Math.max(0, totalCached - activeCached);
  const remainderOutput = Math.max(0, totalOutput - activeOutput);
  if (remainderUncached > 0 || remainderCached > 0 || remainderOutput > 0) {
    samples.push({
      sessionId: CUMULATIVE_OTHER_SESSION_ID,
      uncachedInputTokens: remainderUncached,
      cachedInputTokens: remainderCached,
      outputTokens: remainderOutput,
    });
  }

  return samples;
}

export function useCouncilCloudSavingsFeed(options: {
  readonly workspacePath?: string | null;
  readonly workspaceIdentity?: string | null;
  readonly activeSessionId?: string | null;
}): readonly LocalTokenUsageSample[] | undefined {
  const baseServices = useOptionalBaseWorkspaceServices();
  const usageStatsService = baseServices?.usageStatsService ?? null;
  const providerSettingsService = baseServices?.providerSettingsService ?? null;
  const orvletTaskService = baseServices?.orvletTaskService ?? null;

  const [appUsageSnapshot, setAppUsageSnapshot] = useState<AppUsageSnapshot | null>(null);
  const [activeTaskUsage, setActiveTaskUsage] = useState<OrvletTaskTokenUsageResult | null>(null);
  const [localProviderIds, setLocalProviderIds] = useState<ReadonlySet<string>>(BUILTIN_LOCAL_PROVIDER_IDS);
  const [hasLoaded, setHasLoaded] = useState(false);
  const aliveRef = useRef(true);

  const workspacePath = options.workspacePath?.trim() || "";
  const workspaceIdentity = options.workspaceIdentity?.trim() || undefined;
  const activeSessionId = options.activeSessionId?.trim() || undefined;

  useEffect(() => {
    aliveRef.current = true;
    const getSnapshot = usageStatsService?.getAppUsageSnapshot?.bind(usageStatsService);
    const getProviders = providerSettingsService?.getView?.bind(providerSettingsService);
    const getTaskUsage = orvletTaskService?.getTaskTokenUsage?.bind(orvletTaskService);
    if (typeof getSnapshot !== "function" && typeof getTaskUsage !== "function") {
      return () => {
        aliveRef.current = false;
      };
    }

    const read = async () => {
      try {
        const [snapshot, providerView, taskUsage] = await Promise.all([
          typeof getSnapshot === "function" ? getSnapshot({ range: "all" }).catch(() => null) : Promise.resolve(null),
          typeof getProviders === "function" ? getProviders().catch(() => null) : Promise.resolve(null),
          typeof getTaskUsage === "function" && activeSessionId && workspacePath
            ? getTaskUsage({
                taskId: activeSessionId,
                workspacePath,
                ...(workspaceIdentity ? { workspaceIdentity } : {}),
              }).catch(() => null)
            : Promise.resolve(null),
        ]);
        if (!aliveRef.current) return;
        if (snapshot) setAppUsageSnapshot(snapshot);
        setActiveTaskUsage(taskUsage);
        if (providerView?.providers) {
          setLocalProviderIds(resolveLocalProviderIds(providerView.providers));
        }
        if (snapshot || taskUsage) setHasLoaded(true);
      } catch {
        // Keep last observed local savings values on transient read errors.
      }
    };

    void read();
    const timer = setInterval(() => void read(), POLL_MS);
    return () => {
      aliveRef.current = false;
      clearInterval(timer);
    };
  }, [usageStatsService, providerSettingsService, orvletTaskService, workspacePath, workspaceIdentity, activeSessionId]);

  return useMemo(() => {
    if (!hasLoaded) return undefined;
    return buildLocalCloudSavingsSamples({
      appUsageSnapshot,
      activeSessionId,
      activeTaskUsage,
      localProviderIds,
    });
  }, [hasLoaded, appUsageSnapshot, activeSessionId, activeTaskUsage, localProviderIds]);
}
