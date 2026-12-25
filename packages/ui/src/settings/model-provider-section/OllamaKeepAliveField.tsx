/**
 * Keep loaded for an Ollama model (specs/local-model-agent-aids.md, "Ollama keep-alive for agent
 * sessions"). Shown only for a provider created from the Ollama template, or one whose base URL is
 * Ollama's default port, on this Mac or the local network.
 */
import { isLocalNetworkProviderBaseUrl } from "@orvlet/provider";
import type { ModelConfigObject } from "@orvlet/provider";
import { OLLAMA_KEEP_ALIVE_VALUES, type OllamaKeepAlive } from "@orvlet/shared/model-config";
import { useProviderSettingsServiceView } from "@/hooks/useProviderSettingsView.js";
import { useServices } from "@/hooks/useServices.js";
import { ChoiceModelOptions } from "@/settings/model-provider-section/ProviderModelMetadataFields.js";

export type OllamaKeepAliveDraft = OllamaKeepAlive | "none";

const LABELS: Record<OllamaKeepAliveDraft, string> = {
  none: "Ollama default",
  "30m": "30 minutes",
  "2h": "2 hours",
  "-1": "Until unloaded",
};

export function isOllamaProvider(
  templateId: string | null | undefined,
  baseUrl: string | null | undefined,
): boolean {
  if (!isLocalNetworkProviderBaseUrl(baseUrl)) return false;
  if (templateId === "ollama") return true;
  try {
    return new URL(baseUrl!).port === "11434";
  } catch {
    return false;
  }
}

export function OllamaKeepAliveField({
  providerId,
  value,
  personalConfig,
  onChange,
}: {
  providerId: string | undefined;
  value: OllamaKeepAliveDraft;
  personalConfig?: ModelConfigObject;
  onChange: (value: OllamaKeepAliveDraft) => void;
}) {
  const { providerSettingsService } = useServices();
  const read = useProviderSettingsServiceView(providerSettingsService);
  const provider =
    read.state.status === "ready" && providerId
      ? read.state.view.providers.find((entry) => entry.providerId === providerId)
      : undefined;
  if (!provider || !isOllamaProvider(provider.templateId, provider.effectiveConfig.api?.baseUrl)) return null;
  const label = "Keep loaded (Ollama)";
  return (
    <div data-model-ollama-keep-alive="true" className="mt-3">
      <div className="mb-1 block text-ui-base text-foreground-subtle">{label}</div>
      <ChoiceModelOptions
        label={label}
        options={(["none", ...OLLAMA_KEEP_ALIVE_VALUES] as const).map((option) => ({ value: option, label: LABELS[option] }))}
        value={value}
        overridden={personalConfig?.properties?.ollamaKeepAlive != null}
        onChange={onChange}
      />
      <p className="mt-1 text-ui-caption text-foreground-subtle">
        Ollama unloads an idle model after 5 minutes by default, so a long tool call can force a
        full reload. With a choice here, Orvlet asks Ollama to keep this model loaded that long
        before each request (one call to Ollama's /api/generate without a prompt). The chat uses the
        OpenAI-compatible API unless a per-request context length is set; that setting uses Ollama's
        native /api/chat API.
      </p>
    </div>
  );
}
