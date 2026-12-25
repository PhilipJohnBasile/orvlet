import { useEffect, useMemo, useState } from "react";
import { isLocalNetworkProviderBaseUrl } from "@orvlet/provider";
import { Button } from "@/components/ui/button.js";
import { Switch } from "@/components/ui/switch.js";

export interface ProviderEndpointPoolCandidate {
  readonly providerId: string;
  readonly displayName: string;
  readonly baseUrl?: string | null;
  readonly apiType?: string | null;
  readonly modelIds: readonly string[];
}

/** User-owned membership editor for local providers that expose the same model identifier. */
export function ProviderEndpointPoolSection({
  providerId,
  providerName,
  providerBaseUrl,
  providerApiType,
  modelIds,
  candidates,
  selectedProviderIds,
  disabledReason,
  onSave,
}: {
  providerId: string;
  providerName: string;
  providerBaseUrl?: string | null;
  providerApiType?: string | null;
  modelIds: readonly string[];
  candidates: readonly ProviderEndpointPoolCandidate[];
  selectedProviderIds: readonly string[];
  disabledReason?: string;
  onSave: (providerIds: readonly string[]) => Promise<void>;
}) {
  const [draftIds, setDraftIds] = useState<readonly string[]>(selectedProviderIds);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const selectedSignature = selectedProviderIds.join("\u0000");

  useEffect(() => {
    setDraftIds(selectedProviderIds);
  }, [providerId, selectedSignature]);

  const eligible = useMemo(() => {
    const models = new Set(modelIds);
    return candidates.filter((candidate) =>
      candidate.providerId !== providerId &&
      candidate.apiType === providerApiType &&
      isLocalNetworkProviderBaseUrl(candidate.baseUrl) &&
      candidate.modelIds.some((modelId) => models.has(modelId)),
    );
  }, [candidates, modelIds, providerApiType, providerId]);

  const toggle = (candidateId: string, checked: boolean) => {
    setError(null);
    const next = checked
      ? [...draftIds, candidateId]
      : draftIds.filter((id) => id !== candidateId);
    if (next.length > 16) {
      setError("An endpoint pool can include up to 16 other providers.");
      return;
    }
    setDraftIds(next);
  };

  const save = async () => {
    if (saving || disabledReason) return;
    setSaving(true);
    setError(null);
    try {
      await onSave([...new Set(draftIds)]);
    } catch {
      setError("Orvlet could not save this endpoint pool.");
    } finally {
      setSaving(false);
    }
  };

  const visibleIds = new Set(eligible.map((candidate) => candidate.providerId));
  const missingSelectedIds = selectedProviderIds.filter((id) => !visibleIds.has(id));

  return (
    <section className="space-y-3 border-t border-border pt-4" data-testid="provider-endpoint-pool">
      <div>
        <h3 className="text-ui-base font-medium text-foreground">Local endpoint pool</h3>
        <p className="mt-1 max-w-[70ch] text-ui-sm text-foreground-subtle">
          Orvlet sends each request for an exact model to the configured local provider with the fewest active requests. It uses only saved provider endpoints and their own credentials. A failed request stays failed; Orvlet does not retry it on another endpoint.
        </p>
      </div>
      <p className="text-ui-sm text-foreground-subtle">
        Primary provider: <span className="font-medium text-foreground">{providerName}</span>
        {providerBaseUrl ? (
          <>
            {" · "}
            <span className="break-all font-mono text-ui-xs">{providerBaseUrl}</span>
          </>
        ) : null}
      </p>
      {disabledReason ? <p className="text-ui-sm text-foreground-subtle">{disabledReason}</p> : null}
      {eligible.length === 0 ? (
        <p className="text-ui-sm text-foreground-subtle">No other saved local provider currently lists a matching model and API format.</p>
      ) : (
        <div className="space-y-2">
          {eligible.map((candidate) => {
            const checked = draftIds.includes(candidate.providerId);
            const sharedModelCount = candidate.modelIds.filter((id) => modelIds.includes(id)).length;
            return (
              <label
                key={candidate.providerId}
                className="flex items-center justify-between gap-3 border-t border-border px-1 py-2"
              >
                <span className="min-w-0">
                  <span className="block truncate text-ui-sm text-foreground">{candidate.displayName}</span>
                  <span className="block truncate font-mono text-ui-xs text-foreground-subtle" title={candidate.baseUrl ?? undefined}>
                    {candidate.baseUrl}
                  </span>
                  <span className="block text-ui-xs text-foreground-subtle">
                    {sharedModelCount} shared model {sharedModelCount === 1 ? "identifier" : "identifiers"}
                  </span>
                </span>
                <Switch
                  checked={checked}
                  disabled={Boolean(disabledReason) || saving}
                  aria-label={`Add ${candidate.displayName} to the local endpoint pool`}
                  onCheckedChange={(value) => toggle(candidate.providerId, value)}
                />
              </label>
            );
          })}
        </div>
      )}
      {missingSelectedIds.length > 0 ? (
        <div className="space-y-1" data-testid="provider-endpoint-pool-unavailable">
          <p className="text-ui-xs text-foreground-subtle">Saved members that no longer match are skipped:</p>
          {missingSelectedIds.map((id) => (
            <label key={id} className="flex items-center justify-between gap-3 border-t border-border px-1 py-2">
              <span className="truncate font-mono text-ui-xs text-foreground-subtle">{id}</span>
              <Switch
                checked={draftIds.includes(id)}
                disabled={Boolean(disabledReason) || saving}
                aria-label={`Remove unavailable provider ${id} from the local endpoint pool`}
                onCheckedChange={(value) => toggle(id, value)}
              />
            </label>
          ))}
        </div>
      ) : null}
      {error ? <p role="alert" className="text-ui-sm text-destructive">{error}</p> : null}
      {selectedProviderIds.join("\n") !== [...new Set(draftIds)].join("\n") ? (
        <Button type="button" size="sm" variant="outline" disabled={saving || Boolean(disabledReason)} onClick={() => void save()}>
          {saving ? "Saving…" : "Save endpoint pool"}
        </Button>
      ) : null}
    </section>
  );
}
