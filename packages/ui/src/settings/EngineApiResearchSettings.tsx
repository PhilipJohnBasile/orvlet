import { useState, type FormEvent } from "react";
import { validateWebSearchBaseUrl, type AppSettingsPatch } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { SettingsSubsection, SwitchRow } from "./SettingsFormRows.js";
import { SettingsRow } from "./SettingsPageParts.js";

export function EngineApiResearchSettings() {
  const { settings, update } = useSettings();
  const saved = settings?.orvletEngineApiResearchEndpoint ?? "";
  const enabled = settings?.orvletEngineApiResearch === true;
  const fallback = settings?.webSearch?.backend === "searxng" ? settings.webSearch.searxngUrl?.trim() ?? "" : "";
  const [draft, setDraft] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);
  const value = draft ?? saved;
  const endpoint = value.trim();
  const problem = endpoint ? validateWebSearchBaseUrl(endpoint) : undefined;
  const canEnable = !validateWebSearchBaseUrl(saved || fallback);

  async function save(patch: AppSettingsPatch, clearDraft = false) {
    setSaving(true);
    setError(false);
    try {
      await update(patch);
      if (clearDraft) setDraft(undefined);
    } catch {
      setError(true);
    } finally {
      setSaving(false);
    }
  }

  const canSaveEndpoint = Boolean(settings) && !saving && !problem && endpoint !== saved;
  function saveEndpoint(event: FormEvent) {
    event.preventDefault();
    if (!canSaveEndpoint) return;
    void save({
      orvletEngineApiResearchEndpoint: endpoint,
      orvletEngineApiResearchProvider: "searxng",
      ...(!endpoint && validateWebSearchBaseUrl(fallback) ? { orvletEngineApiResearch: false } : {}),
    }, true);
  }

  return (
    <SettingsSubsection
      title="Local API research"
      description="When enabled, the engine sends the latest user message from chat API requests to SearXNG and reads public search results. Changes apply the next time the engine starts."
    >
      <SettingsRow
        label="Research SearXNG URL"
        description={fallback ? "Leave blank to use the Search tool URL. The engine requires a public address." : "Enter the public address of a SearXNG instance with JSON search enabled."}
        controlLayout="wide"
        control={
          <form className="flex gap-2" onSubmit={saveEndpoint}>
            <Input
              aria-label="Research SearXNG URL"
              aria-invalid={Boolean(problem)}
              disabled={!settings || saving}
              value={value}
              onChange={(event) => setDraft(event.currentTarget.value)}
            />
            <Button type="submit" disabled={!canSaveEndpoint}>{saving ? "Saving…" : "Save URL"}</Button>
          </form>
        }
        detail={problem ? <p className="text-ui-sm text-destructive">{problem}</p> : undefined}
      />
      <SwitchRow
        label="Enable research for the local API"
        description={canEnable ? "The engine filters fetched text before it reaches the model." : "Save a SearXNG URL to enable research."}
        checked={enabled}
        disabled={!settings || saving || (!enabled && !canEnable)}
        testId="settings-web-search-api-research"
        onChange={(next) => save({
          orvletEngineApiResearch: next,
          ...(next ? { orvletEngineApiResearchProvider: "searxng" } : {}),
        })}
      />
      {error ? <p role="alert" className="text-ui-sm text-destructive">Could not save the local API research setting.</p> : null}
    </SettingsSubsection>
  );
}
