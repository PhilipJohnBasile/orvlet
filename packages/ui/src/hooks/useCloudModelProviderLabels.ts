import { useMemo } from "react";
import { isLocalNetworkHost } from "@orvlet/provider";
import { useModelProviders } from "@/hooks/useModelProviders.js";
import { getProviderFormLabel } from "@/lib/providerSettingsFormTypes.js";

/** Labels of enabled model providers whose base URL is not on this Mac or the local network. */
export function useCloudModelProviderLabels(): string[] {
  const { modelProviders } = useModelProviders({ workspacePath: "" });
  return useMemo(
    () =>
      modelProviders
        .filter((provider) => provider.enabled)
        .filter((provider) => {
          const baseUrl = provider.config.api?.baseUrl?.trim();
          if (!baseUrl) return false;
          try {
            return !isLocalNetworkHost(new URL(baseUrl).hostname);
          } catch {
            return false;
          }
        })
        .map((provider) => getProviderFormLabel(provider)),
    [modelProviders],
  );
}
