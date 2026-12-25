// Settings → Web search provider picker (specs/web-search.md, "Custom provider search endpoint").
// Lists the effective providers whose configuration declares `api.standaloneWebSearch.url`, and
// validates a typed ID without contacting anything. Pure: the provider settings view is input.
import type { ProviderSettingsProviderView } from "@orvlet/provider";
import { validateWebSearchProviderId } from "@orvlet/shared";

export interface StandaloneSearchProvider {
  id: string;
  label: string;
  url: string;
}

export function standaloneSearchProviders(
  providers: readonly ProviderSettingsProviderView[],
): StandaloneSearchProvider[] {
  const found: StandaloneSearchProvider[] = [];
  for (const provider of providers) {
    const url = provider.effectiveConfig?.api?.standaloneWebSearch?.url;
    if (typeof url !== "string" || !url.trim()) continue;
    found.push({ id: provider.providerId, label: provider.providerName?.trim() || provider.providerId, url: url.trim() });
  }
  return found.sort((left, right) => left.label.localeCompare(right.label, "en") || left.id.localeCompare(right.id, "en"));
}

/**
 * A blocking problem with a typed ID, or a warning when the ID is valid but no current provider
 * declares the endpoint. Saving the warning is allowed: the provider file may arrive later, and the
 * Host's per-request resolver still refuses a non-declaring provider.
 */
export function providerSearchProblem(
  value: string,
  declaring: readonly StandaloneSearchProvider[],
): { error?: string; warning?: string } {
  const error = validateWebSearchProviderId(value);
  if (error) return { error };
  const id = value.trim();
  if (!declaring.some((provider) => provider.id === id)) {
    return {
      warning: "No custom provider with this ID currently declares a standalone search endpoint. The WebSearch tool will report it as unavailable until one does.",
    };
  }
  return {};
}
