import { useEffect, useRef, useState } from "react";
import { Loader2Icon, RadarIcon } from "lucide-react";
import type {
  LocalInferenceDiscoveryResult,
  LocalInferenceEndpointCandidate,
} from "@orvlet/shared/local-inference-discovery";
import { Button } from "@/components/ui/button.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";

/**
 * Settings → Model providers: explicit Bonjour discovery of Ollama / Orvlet Engine endpoints
 * (specs/ollama-endpoint-pools.md, "Discovery and enrollment"). Mounting never browses; Search
 * runs one bounded browse; Add is the user's explicit decision to save a provider for one
 * announcement. Nothing here contacts an endpoint.
 */
export function LocalInferenceDiscoveryCard({
  onAdd,
  addedBaseUrls,
}: {
  /** Saves one candidate as a provider; rejects when the provider could not be created. */
  onAdd: (candidate: LocalInferenceEndpointCandidate) => Promise<void>;
  /** Base URLs of providers that already exist, so a candidate is not offered twice. */
  addedBaseUrls: readonly string[];
}) {
  const platform = useOptionalPlatform();
  const browse = platform?.discoverLocalInferenceEndpoints;
  const [result, setResult] = useState<LocalInferenceDiscoveryResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [addingId, setAddingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const requestId = useRef(0);

  useEffect(
    () => () => {
      requestId.current += 1;
    },
    [],
  );

  if (!browse) return null;

  const search = async () => {
    if (loading) return;
    const id = ++requestId.current;
    setLoading(true);
    setError(null);
    try {
      const next = await browse();
      if (id === requestId.current) setResult(next);
    } catch {
      if (id !== requestId.current) return;
      logger.warn("[ModelProvider] local inference endpoint discovery failed");
      setError("Orvlet could not search for local endpoints.");
    } finally {
      if (id === requestId.current) setLoading(false);
    }
  };

  const add = async (candidate: LocalInferenceEndpointCandidate) => {
    if (addingId) return;
    setAddingId(candidate.id);
    setError(null);
    try {
      await onAdd(candidate);
    } catch {
      setError("Orvlet could not add this endpoint as a provider. Nothing was saved.");
    } finally {
      setAddingId(null);
    }
  };

  const added = new Set(addedBaseUrls.map(normalizeBaseUrl));

  return (
    <section
      className="space-y-3 border-t border-border pt-4"
      data-testid="local-inference-discovery"
    >
      <div>
        <h3 className="text-ui-base font-medium text-foreground">Find local endpoints</h3>
        <p className="mt-1 text-ui-sm text-foreground-subtle">
          Search Bonjour for Ollama and Orvlet Engine announcements on this network. An announcement is
          not verified; Orvlet does not contact or join an endpoint until you add it as a provider and
          send it a request. Each added provider keeps its own key.
        </p>
      </div>
      <Button
        type="button"
        variant="outline"
        size="sm"
        data-testid="local-inference-discovery-search"
        disabled={loading}
        onClick={() => void search()}
      >
        {loading ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : <RadarIcon aria-hidden="true" />}
        {loading ? "Searching…" : "Search"}
      </Button>
      {result?.error ? (
        <p className="text-ui-sm text-foreground-subtle" data-testid="local-inference-discovery-state">
          {result.error}
        </p>
      ) : null}
      {result && result.source === "available" && result.candidates.length === 0 ? (
        <p className="text-ui-sm text-foreground-subtle" data-testid="local-inference-discovery-empty">
          No Ollama or Orvlet Engine announcements were found on this network.
        </p>
      ) : null}
      {result?.candidates.map((candidate) => {
        const exists = added.has(normalizeBaseUrl(candidate.baseUrl));
        return (
          <div
            key={candidate.id}
            className="flex flex-wrap items-start justify-between gap-3 border-t border-border px-1 py-2"
            data-testid="local-inference-discovery-candidate"
            data-candidate-id={candidate.id}
          >
            <div className="min-w-0">
              <div className="break-all font-mono text-ui-sm text-foreground" title={candidate.baseUrl}>
                {candidate.baseUrl}
              </div>
              <div className="mt-0.5 break-words text-ui-xs text-foreground-subtle">
                {candidate.displayName} · {candidate.kind === "ollama" ? "Ollama" : "Orvlet Engine"} · Bonjour
                announcement, not verified
                {candidate.requiresKey ? " · needs the owner's LAN key" : ""}
                {candidate.version ? ` · ${candidate.version}` : ""}
              </div>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="local-inference-discovery-add"
              disabled={exists || addingId !== null}
              onClick={() => void add(candidate)}
            >
              {exists ? "Already added" : addingId === candidate.id ? "Adding…" : "Add as provider"}
            </Button>
          </div>
        );
      })}
      {result && (result.truncated || result.unresolved > 0) ? (
        <p className="text-ui-xs text-foreground-subtle" data-testid="local-inference-discovery-note">
          {result.truncated ? "More announcements were found than are shown. " : ""}
          {result.unresolved > 0
            ? `${result.unresolved} ${result.unresolved === 1 ? "announcement could" : "announcements could"} not be resolved.`
            : ""}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="text-ui-sm text-destructive">
          {error}
        </p>
      ) : null}
    </section>
  );
}

function normalizeBaseUrl(value: string | null | undefined): string {
  return (value ?? "").trim().replace(/\/+$/u, "").toLowerCase();
}
