// Providers the model picker cannot offer yet (row P2-2, specs/model-picker-visibility.md "Readiness"). Pure.
// The picker's own list comes from the provider registry, which only holds providers that can serve a request. A cloud
// provider with no stored API key is missing from it, so the settings view (every configured provider) is the source here.
// Nothing is probed: a local server that might be off is not "not ready", and the Orvlet Engine starts on demand
// (specs/orvlet-engine.md).
import { isLoopbackProviderBaseUrl, type ProviderSettingsView } from "@orvlet/provider";

export type ModelNotReadyReason = "needs-key" | "incomplete";

export interface NotReadyProvider {
  providerId: string;
  label: string;
  reason: ModelNotReadyReason;
  /** Where the provider runs: a loopback base URL is Local, anything else Cloud (row 3226 picker sections). */
  placement: "local" | "cloud";
}

/** Enabled providers that list at least one model but cannot serve a request now, in the user's provider order. */
export function notReadyProviders(view: Pick<ProviderSettingsView, "providers">): NotReadyProvider[] {
  const result: NotReadyProvider[] = [];
  for (const provider of view.providers) {
    if (!provider.enabled || provider.executable || provider.models.length === 0) continue;
    const access = provider.effectiveConfig.access;
    const reason: ModelNotReadyReason =
      access?.type === "api-key" && access.hasApiKey !== true && !access.credentialSource ? "needs-key" : "incomplete";
    result.push({
      providerId: provider.providerId,
      label: provider.providerName?.trim() || provider.providerId,
      reason,
      placement: isLoopbackProviderBaseUrl(provider.effectiveConfig.api?.baseUrl) ? "local" : "cloud",
    });
  }
  return result;
}
