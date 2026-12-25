// Settings → Web search (specs/web-search.md): the search backend the agent uses when the model has
// no built-in search, its SearXNG URL or API key, and whether provider search stays preferred.
import { useEffect, useMemo, useState } from "react";
import {
  validateWebSearchBaseUrl,
  WEB_SEARCH_BACKEND_IDS,
  WEB_SEARCH_BACKENDS,
  webSearchCredentialKey,
  type WebSearchBackendId,
  type WebSearchSettings,
} from "@orvlet/shared";
import { looksLikeSecretReference } from "@orvlet/shared/secret-providers";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { toast } from "@/components/ui/toast.js";
import { useServices } from "@/hooks/useServices.js";
import { useProviderSettingsServiceView } from "@/hooks/useProviderSettingsView.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { logger } from "@/logger.js";
import { SecretReferenceVerifyControl } from "@/settings/SecretReferenceVerifyControl.js";
import { SettingsSubsection, SwitchRow } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { providerSearchProblem, standaloneSearchProviders } from "@/settings/webSearchProviderPicker.js";
import { EngineApiResearchSettings } from "./EngineApiResearchSettings.js";

const NONE = "none";

const BACKEND_DESCRIPTIONS: Record<WebSearchBackendId, string> = {
  searxng: "Your own SearXNG instance. No key; its JSON format must be enabled.",
  brave: "Brave Search API. Needs an API key from your Brave Search API account.",
  tavily: "Tavily search API. Needs an API key.",
  exa: "Exa search API. Needs an API key.",
  kagi: "Kagi Search API. Needs an API key.",
  provider:
    "The standalone search endpoint declared by one of your custom providers (api.standaloneWebSearch in the provider file). No key is sent.",
  duckduckgo:
    "Reads DuckDuckGo's HTML results page. No key, but this is scraping: best effort, rate-limited to one search every 2 seconds, and DuckDuckGo may refuse automated requests.",
};

export function WebSearchSection() {
  const services = useServices();
  const { settings, update } = useSettings();
  const stored: WebSearchSettings = settings?.webSearch ?? {};
  const backend = stored.backend;
  const descriptor = backend ? WEB_SEARCH_BACKENDS[backend] : undefined;
  const savedKeys = stored.savedKeys ?? [];
  const hasKey = backend ? savedKeys.includes(backend) : false;
  const [urlDraft, setUrlDraft] = useState(stored.searxngUrl ?? "");
  const [keyDraft, setKeyDraft] = useState("");
  const [providerIdDraft, setProviderIdDraft] = useState(stored.providerId ?? "");
  const [busy, setBusy] = useState(false);
  const providerSettings = useProviderSettingsServiceView(services.providerSettingsService);
  const declaringProviders = useMemo(
    () =>
      standaloneSearchProviders(
        providerSettings.state.status === "ready" ? providerSettings.state.view.providers : [],
      ),
    [providerSettings.state],
  );
  const providerProblem = providerSearchProblem(providerIdDraft, declaringProviders);
  const savedProvider = declaringProviders.find((provider) => provider.id === stored.providerId);

  useEffect(() => setUrlDraft(stored.searxngUrl ?? ""), [stored.searxngUrl]);
  useEffect(() => setKeyDraft(""), [backend]);
  useEffect(() => setProviderIdDraft(stored.providerId ?? ""), [stored.providerId]);

  const save = async (patch: Partial<WebSearchSettings>) => {
    try {
      const webSearch = { ...stored, ...patch };
      const lostResearchFallback = settings?.orvletEngineApiResearch === true &&
        !settings.orvletEngineApiResearchEndpoint?.trim() &&
        stored.backend === "searxng" && webSearch.backend !== "searxng";
      await update({ webSearch, ...(lostResearchFallback ? { orvletEngineApiResearch: false } : {}) });
    } catch (error) {
      logger.warn("[web-search] settings update failed", error);
      toast("Could not save the web search setting.", { variant: "warning" });
    }
  };

  const urlProblem = urlDraft.trim() ? validateWebSearchBaseUrl(urlDraft) : undefined;

  const saveKey = async () => {
    if (!backend || !keyDraft.trim()) return;
    setBusy(true);
    try {
      await services.credentialService.save(webSearchCredentialKey(backend), keyDraft.trim());
      await update({
        webSearch: { ...stored, savedKeys: [...savedKeys.filter((id) => id !== backend), backend] },
      });
      setKeyDraft("");
      toast("API key saved.");
    } catch (error) {
      // Never log the key; the error comes from the credential store or settings write.
      logger.warn("[web-search] saving the API key failed", error instanceof Error ? error.message : "unknown");
      toast("Could not save the API key.", { variant: "warning" });
    } finally {
      setBusy(false);
    }
  };

  const removeKey = async () => {
    if (!backend) return;
    setBusy(true);
    try {
      await services.credentialService.delete(webSearchCredentialKey(backend));
      await update({ webSearch: { ...stored, savedKeys: savedKeys.filter((id) => id !== backend) } });
      toast("API key removed.");
    } catch (error) {
      logger.warn("[web-search] removing the API key failed", error instanceof Error ? error.message : "unknown");
      toast("Could not remove the API key.", { variant: "warning" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-8" data-testid="settings-web-search">
      <SettingsSubsection
        title="Search tool"
        description="Lets models without a built-in web search use the WebSearch tool. Search queries go only to the backend you choose here; with None, nothing is sent anywhere."
      >
        <SettingsRow
          label="Search backend"
          description={backend ? BACKEND_DESCRIPTIONS[backend] : "Only a provider's built-in search is used."}
          control={
            <Select
              value={backend ?? NONE}
              onValueChange={(value) =>
                void save({ backend: value === NONE ? undefined : (value as WebSearchBackendId) })
              }
            >
              <SelectTrigger
                size="lg"
                aria-label="Search backend"
                className="w-48 min-w-0 justify-between"
                data-testid="settings-web-search-backend"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={NONE}>None</SelectItem>
                {WEB_SEARCH_BACKEND_IDS.map((id) => (
                  <SelectItem key={id} value={id}>
                    {WEB_SEARCH_BACKENDS[id].label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          }
        />
        {descriptor?.needsUrl ? (
          <SettingsRow
            label="SearXNG URL"
            description={urlProblem ?? "For example http://127.0.0.1:8888. It may be on this Mac or your local network."}
            controlLayout="wide"
            control={
              <div className="flex gap-2">
                <Input
                  value={urlDraft}
                  placeholder="http://127.0.0.1:8888"
                  aria-label="SearXNG URL"
                  data-testid="settings-web-search-url"
                  onChange={(event) => setUrlDraft(event.target.value)}
                />
                <Button
                  type="button"
                  data-testid="settings-web-search-url-save"
                  disabled={!urlDraft.trim() || urlProblem !== undefined || urlDraft.trim() === stored.searxngUrl}
                  onClick={() => void save({ searxngUrl: urlDraft.trim() })}
                >
                  Save
                </Button>
              </div>
            }
          />
        ) : null}
        {backend === "provider" ? (
          <SettingsRow
            label="Provider"
            description={
              providerProblem.error ??
              providerProblem.warning ??
              (savedProvider
                ? `Uses ${savedProvider.label} (${savedProvider.id}) at ${savedProvider.url}. No credential is sent to this endpoint.`
                : "Pick a custom provider that declares a standalone search endpoint. No credential is sent to this endpoint.")
            }
            controlLayout="wide"
            control={
              <div className="flex flex-col gap-2">
                <Select
                  value={savedProvider ? savedProvider.id : ""}
                  onValueChange={(value) => setProviderIdDraft(value)}
                >
                  <SelectTrigger
                    size="lg"
                    aria-label="Detected search providers"
                    data-testid="settings-web-search-provider-picker"
                  >
                    <SelectValue placeholder="Choose a detected provider…" />
                  </SelectTrigger>
                  <SelectContent>
                    {declaringProviders.length === 0 ? (
                      <SelectItem value="none-detected" disabled>
                        No provider declares a search endpoint
                      </SelectItem>
                    ) : (
                      declaringProviders.map((provider) => (
                        <SelectItem key={provider.id} value={provider.id}>
                          {provider.label} ({provider.id})
                        </SelectItem>
                      ))
                    )}
                  </SelectContent>
                </Select>
                <div className="flex gap-2">
                  <Input
                    value={providerIdDraft}
                    placeholder="my-provider"
                    aria-label="Provider ID"
                    data-testid="settings-web-search-provider-id"
                    aria-invalid={providerProblem.error !== undefined}
                    onChange={(event) => setProviderIdDraft(event.target.value)}
                  />
                  <Button
                    type="button"
                    data-testid="settings-web-search-provider-id-save"
                    disabled={
                      providerProblem.error !== undefined ||
                      !providerIdDraft.trim() ||
                      providerIdDraft.trim() === (stored.providerId ?? "")
                    }
                    onClick={() => void save({ providerId: providerIdDraft.trim() || undefined })}
                  >
                    Save provider
                  </Button>
                </div>
              </div>
            }
          />
        ) : null}
        {descriptor?.needsApiKey ? (
          <SettingsRow
            label="API key"
            description={
              hasKey
                ? `Saved in the credential store. Enter a new key to replace it.`
                : `No key saved. The key is kept in the credential store and never shown again.`
            }
            controlLayout="wide"
            control={
              <div className="flex flex-col gap-1">
                <div className="flex gap-2">
                  <Input
                    type="password"
                    autoComplete="off"
                    value={keyDraft}
                    placeholder={hasKey ? "Saved" : "API key"}
                    aria-label={`${descriptor.label} API key`}
                    data-testid="settings-web-search-key"
                    onChange={(event) => setKeyDraft(event.target.value)}
                  />
                  <Button
                    type="button"
                    data-testid="settings-web-search-key-save"
                    disabled={busy || !keyDraft.trim()}
                    onClick={() => void saveKey()}
                  >
                    Save key
                  </Button>
                  {hasKey ? (
                    <Button
                      type="button"
                      variant="outline"
                      data-testid="settings-web-search-key-remove"
                      disabled={busy}
                      onClick={() => void removeKey()}
                    >
                      Remove key
                    </Button>
                  ) : null}
                </div>
                {looksLikeSecretReference(keyDraft.trim()) ? (
                  <SecretReferenceVerifyControl
                    value={keyDraft}
                    disabled={busy}
                    compact
                    testIdPrefix="settings-web-search-secret-verify"
                  />
                ) : null}
              </div>
            }
          />
        ) : null}
        <SwitchRow
          label="Use provider search when available"
          description="A model whose provider has a built-in web search keeps using it. Turn off to use the backend above for every model. Applies to new conversations and to conversations you reopen."
          checked={stored.useProviderSearch !== false}
          testId="settings-web-search-provider"
          onChange={(checked) => save({ useProviderSearch: checked })}
        />
      </SettingsSubsection>
      <EngineApiResearchSettings />
    </div>
  );
}
