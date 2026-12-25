// Pure model for the hairline composer context-window usage meter (Wave 11D #15).

export type ComposerContextTone = "normal" | "amber" | "critical";

export type ComposerContextBreakdownCategoryId =
  | "system_prompt"
  | "tools"
  | "instructions_memory"
  | "messages";

export interface ComposerContextBreakdownItemInput {
  source: string;
  chars: number;
}

export interface ComposerContextCacheInput {
  inputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  latestHitRate?: number | null;
  hitRate?: number | null;
}

export interface ComposerContextUsageInput {
  contextWindow?: {
    usedTokens: number;
    maxTokens: number | null;
    autoCompactThresholdTokens?: number | null;
    cache?: ComposerContextCacheInput | null;
    breakdown?: readonly ComposerContextBreakdownItemInput[] | null;
  } | null;
}

export interface ComposerContextBreakdownRow {
  id: ComposerContextBreakdownCategoryId;
  label: string;
  tokens: number;
  percentOfWindow: number;
  colorVar: string;
}

export interface ComposerContextBreakdownModel {
  usedTokens: number;
  maxTokens: number;
  usedPercent: number;
  headroomTokens: number;
  headroomPercent: number;
  autoCompactThresholdTokens: number | null;
  tokensUntilAutoCompact: number | null;
  cacheReadTokens: number;
  cacheHitPercent: number | null;
  rows: readonly ComposerContextBreakdownRow[];
}

export interface ComposerContextUsageModel {
  usedTokens: number;
  maxTokens: number;
  percent: number;
  clampedPercent: number;
  tone: ComposerContextTone;
  shouldOfferCompact: boolean;
  label: string;
}

const COMPACT_WARNING_PERCENT = 72;
const COMPACT_CRITICAL_PERCENT = 90;
const LARGER_WINDOW_SUGGEST_PERCENT = 60;
const SMALL_CONTEXT_WINDOW_MAX = 16_384;

export interface LargerWindowUpgradeTarget {
  providerId: string;
  modelId: string;
  contextWindow: number;
  label: string;
  title: string;
  isCrossProvider: boolean;
  isLocal: boolean;
}

export interface InlinePccOptInTarget {
  providerId: string;
  modelId: string;
  label: string;
}

export interface LargerWindowUpgradeProviderInput {
  providerId: string;
  providerName?: string | null;
  templateId?: string | null;
  api?: { baseUrl?: string | null } | null;
  models: readonly {
    modelId: string;
    executable?: boolean;
    selectable?: boolean;
    config?: {
      enabled?: boolean;
      properties?: { contextWindow?: number | null } | null;
    } | null;
  }[];
}

export interface LargerWindowUpgradeInput {
  activeModelId?: string | null;
  activeProviderId?: string | null;
  currentMaxTokens: number;
  offlineMode?: boolean;
  percent: number;
  providers?: readonly LargerWindowUpgradeProviderInput[] | null;
}

const APPLE_ON_DEVICE_MODEL_IDS = new Set([
  "apple-foundation-model",
  "apple-foundation-model-content-tagging",
]);
const APPLE_PCC_MODEL_ID = "apple-private-cloud-compute";

function isLocalProviderEndpoint(provider: LargerWindowUpgradeProviderInput): boolean {
  const raw = provider.api?.baseUrl?.trim();
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    const host = parsed.hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "::1";
  } catch {
    return false;
  }
}

function isLocalModelTarget(
  provider: LargerWindowUpgradeProviderInput,
  modelId: string,
): boolean {
  if (modelId === APPLE_PCC_MODEL_ID) return false;
  return isLocalProviderEndpoint(provider);
}

function formatWindowBadge(contextWindow: number): string {
  return contextWindow >= 1_024 && contextWindow % 1_024 === 0
    ? `${contextWindow / 1_024}K`
    : formatCompactTokenCount(contextWindow);
}

/**
 * Capability-driven suggestion: when a small-window model (<= 16K) is under context pressure
 * (>= 60%), offer a one-click switch to an enabled, selectable model with at least 2x the context
 * window — checking same-provider siblings first, then cross-provider models.
 * While Work offline is active, only local/loopback larger-window models are suggested (never cloud).
 */
export function resolveLargerWindowUpgradeTarget(
  input: LargerWindowUpgradeInput,
): LargerWindowUpgradeTarget | null {
  if (!input.activeProviderId || !input.activeModelId) return null;
  if (!Number.isFinite(input.currentMaxTokens) || input.currentMaxTokens <= 0 || input.currentMaxTokens > SMALL_CONTEXT_WINDOW_MAX) {
    return null;
  }
  if (!Number.isFinite(input.percent) || input.percent < LARGER_WINDOW_SUGGEST_PERCENT) return null;
  const providers = input.providers ?? [];
  if (providers.length === 0) return null;

  const findBestInProviders = (
    candidates: readonly LargerWindowUpgradeProviderInput[],
    isCrossProvider: boolean,
  ): LargerWindowUpgradeTarget | null => {
    let best: LargerWindowUpgradeTarget | null = null;
    for (const provider of candidates) {
      for (const candidate of provider.models) {
        if (provider.providerId === input.activeProviderId && candidate.modelId === input.activeModelId) {
          continue;
        }
        if (candidate.config?.enabled !== true || candidate.executable === false || candidate.selectable === false) {
          continue;
        }
        const isLocal = isLocalModelTarget(provider, candidate.modelId);
        if (input.offlineMode === true && !isLocal) continue;
        const candidateWindow = candidate.config?.properties?.contextWindow;
        if (
          typeof candidateWindow !== "number" ||
          !Number.isFinite(candidateWindow) ||
          candidateWindow < input.currentMaxTokens * 2
        ) {
          continue;
        }
        const betterThanBest =
          !best ||
          // Prefer local larger-window models over cloud when crossing providers, then larger context.
          (isCrossProvider && isLocal && !best.isLocal) ||
          (isLocal === best.isLocal && candidateWindow > best.contextWindow);
        if (betterThanBest) {
          const windowLabel = formatWindowBadge(candidateWindow);
          const providerLabel = provider.providerName?.trim() || provider.providerId;
          best = {
            providerId: provider.providerId,
            modelId: candidate.modelId,
            contextWindow: candidateWindow,
            label: isCrossProvider && isLocal ? `Use ${windowLabel} local` : `Use ${windowLabel}`,
            title: isCrossProvider
              ? `Switch this conversation to ${candidate.modelId} (${windowLabel}, ${providerLabel})`
              : `Switch this conversation to ${candidate.modelId} (${windowLabel})`,
            isCrossProvider,
            isLocal,
          };
        }
      }
    }
    return best;
  };

  const activeProvider = providers.find((entry) => entry.providerId === input.activeProviderId);
  if (activeProvider) {
    const sameProviderBest = findBestInProviders([activeProvider], false);
    if (sameProviderBest) return sameProviderBest;
  }
  const otherProviders = providers.filter((entry) => entry.providerId !== input.activeProviderId);
  return findBestInProviders(otherProviders, true);
}

/**
 * When the active model is an on-device Apple Foundation Model (<= 16K), Work offline is off,
 * and Apple Private Cloud Compute (32K) exists on the provider but is not yet enabled, returns
 * an inline opt-in target for the Context Breakdown popover.
 */
export function resolveInlinePccOptInTarget(
  input: Pick<LargerWindowUpgradeInput, "activeModelId" | "activeProviderId" | "currentMaxTokens" | "offlineMode" | "providers">,
): InlinePccOptInTarget | null {
  if (!input.activeProviderId || !input.activeModelId) return null;
  if (!APPLE_ON_DEVICE_MODEL_IDS.has(input.activeModelId)) return null;
  if (!Number.isFinite(input.currentMaxTokens) || input.currentMaxTokens <= 0 || input.currentMaxTokens > SMALL_CONTEXT_WINDOW_MAX) {
    return null;
  }
  if (input.offlineMode === true) return null;
  const provider = input.providers?.find((entry) => entry.providerId === input.activeProviderId);
  if (!provider) return null;
  // ModelSelectionView only lists enabled models, so a disabled PCC model is either absent
  // from provider.models or present with enabled !== true.
  const pcc = provider.models.find((entry) => entry.modelId === APPLE_PCC_MODEL_ID);
  if (pcc?.config?.enabled === true) return null;
  return {
    providerId: provider.providerId,
    modelId: APPLE_PCC_MODEL_ID,
    label: "Enable Apple PCC (32K)",
  };
}

export function formatCompactTokenCount(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000;
    return `${millions >= 10 ? Math.round(millions) : millions.toFixed(1)}M`;
  }
  if (tokens >= 1_000) {
    const thousands = tokens / 1_000;
    return `${thousands >= 100 ? Math.round(thousands) : thousands.toFixed(thousands >= 10 ? 0 : 1)}k`;
  }
  return String(Math.round(tokens));
}

export function computeComposerContextUsage(
  usage: ComposerContextUsageInput | null | undefined,
): ComposerContextUsageModel | null {
  const window = usage?.contextWindow;
  if (!window) return null;
  const { usedTokens, maxTokens } = window;
  if (
    typeof usedTokens !== "number" ||
    typeof maxTokens !== "number" ||
    !Number.isFinite(usedTokens) ||
    !Number.isFinite(maxTokens) ||
    usedTokens <= 0 ||
    maxTokens <= 0
  ) {
    return null;
  }

  const percent = Math.round((usedTokens / maxTokens) * 100);
  const clampedPercent = Math.max(0, Math.min(100, percent));
  const tone: ComposerContextTone =
    percent >= COMPACT_CRITICAL_PERCENT
      ? "critical"
      : percent >= COMPACT_WARNING_PERCENT
        ? "amber"
        : "normal";

  return {
    usedTokens,
    maxTokens,
    percent,
    clampedPercent,
    tone,
    shouldOfferCompact: percent >= COMPACT_WARNING_PERCENT,
    label: `${formatCompactTokenCount(usedTokens)} / ${formatCompactTokenCount(maxTokens)} (${percent}%)`,
  };
}

const BREAKDOWN_ROW_META: ReadonlyArray<{
  id: ComposerContextBreakdownCategoryId;
  label: string;
  colorVar: string;
}> = [
  { id: "system_prompt", label: "System & prompt", colorVar: "var(--color-usage-chart-2)" },
  { id: "tools", label: "Tool schemas", colorVar: "var(--color-usage-chart-3)" },
  { id: "instructions_memory", label: "Instructions & memory", colorVar: "var(--color-usage-chart-6)" },
  { id: "messages", label: "Conversation & tool output", colorVar: "var(--color-usage-chart-1)" },
];

function mapBreakdownSource(source: string): ComposerContextBreakdownCategoryId | null {
  switch (source) {
    case "system_prompt":
    case "meta_user_context":
    case "tool_prompt":
      return "system_prompt";
    case "system_tool_schemas":
    case "mcp_tool_schemas":
      return "tools";
    case "instructions":
    case "memory":
    case "skills":
      return "instructions_memory";
    case "messages":
      return "messages";
    default:
      return null;
  }
}

export function computeComposerContextBreakdown(
  usage: ComposerContextUsageInput | null | undefined,
): ComposerContextBreakdownModel | null {
  const base = computeComposerContextUsage(usage);
  if (!base) return null;
  const window = usage?.contextWindow;
  if (!window) return null;

  const charsByCategory = new Map<ComposerContextBreakdownCategoryId, number>();
  for (const item of window.breakdown ?? []) {
    const id = mapBreakdownSource(item.source);
    if (!id || !Number.isFinite(item.chars) || item.chars <= 0) continue;
    charsByCategory.set(id, (charsByCategory.get(id) ?? 0) + item.chars);
  }
  const totalChars = [...charsByCategory.values()].reduce((sum, value) => sum + value, 0);
  const tokensByCategory = new Map<ComposerContextBreakdownCategoryId, number>();
  if (totalChars > 0) {
    let assigned = 0;
    for (const meta of BREAKDOWN_ROW_META) {
      const share = Math.floor((base.usedTokens * (charsByCategory.get(meta.id) ?? 0)) / totalChars);
      if (share > 0) {
        tokensByCategory.set(meta.id, share);
        assigned += share;
      }
    }
    const largest = [...charsByCategory.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
    if (largest && assigned < base.usedTokens) {
      tokensByCategory.set(largest, (tokensByCategory.get(largest) ?? 0) + (base.usedTokens - assigned));
    }
  }

  const rows: ComposerContextBreakdownRow[] = [];
  for (const meta of BREAKDOWN_ROW_META) {
    const tokens = tokensByCategory.get(meta.id) ?? 0;
    if (tokens <= 0) continue;
    rows.push({
      id: meta.id,
      label: meta.label,
      tokens,
      percentOfWindow: Math.round((tokens / base.maxTokens) * 100),
      colorVar: meta.colorVar,
    });
  }

  const rawThreshold = window.autoCompactThresholdTokens;
  const autoCompactThresholdTokens =
    typeof rawThreshold === "number" && Number.isFinite(rawThreshold) && rawThreshold > 0
      ? Math.trunc(rawThreshold)
      : null;
  const tokensUntilAutoCompact =
    autoCompactThresholdTokens !== null ? Math.max(0, autoCompactThresholdTokens - base.usedTokens) : null;
  const headroomTokens = Math.max(0, base.maxTokens - base.usedTokens);
  const headroomPercent = Math.max(0, Math.min(100, Math.round((headroomTokens / base.maxTokens) * 100)));

  const rawCacheRead = window.cache?.cacheReadTokens;
  const cacheReadTokens =
    typeof rawCacheRead === "number" && Number.isFinite(rawCacheRead) && rawCacheRead > 0
      ? Math.trunc(rawCacheRead)
      : 0;
  const rawHitRate = window.cache?.latestHitRate ?? window.cache?.hitRate;
  const cacheHitPercent =
    typeof rawHitRate === "number" && Number.isFinite(rawHitRate) && rawHitRate > 0
      ? Math.max(0, Math.min(100, Math.round(rawHitRate * 100)))
      : null;

  return {
    usedTokens: base.usedTokens,
    maxTokens: base.maxTokens,
    usedPercent: base.percent,
    headroomTokens,
    headroomPercent,
    autoCompactThresholdTokens,
    tokensUntilAutoCompact,
    cacheReadTokens,
    cacheHitPercent,
    rows,
  };
}
