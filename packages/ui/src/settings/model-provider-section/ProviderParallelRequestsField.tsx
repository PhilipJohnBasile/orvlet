/**
 * Parallel requests limit of a provider (specs/provider-neutral-models.md, "Parallel requests"):
 * how many subagents, workflow actors and attempts may use it at once. **Read from server** asks a
 * local server once (GET only) and fills the field; the user saves the value. For the Ollama server
 * Orvlet itself started with chosen limits, the answer comes from Main's status instead
 * (specs/ollama-server-limits-row-626.md), because Ollama's API does not report its limits; a
 * saved value above that server's limit is flagged, never changed.
 */
import { useCallback, useEffect, useState, type KeyboardEvent } from "react";
import { Loader2Icon } from "lucide-react";
import {
  isLocalNetworkProviderBaseUrl,
  PROVIDER_MAX_PARALLEL_REQUESTS_MAX,
  PROVIDER_MAX_PARALLEL_REQUESTS_MIN,
} from "@orvlet/provider";
import {
  isOllamaManagedServerBaseUrl,
  readManagedOllamaParallelSlots,
  staleOllamaParallelCap,
} from "@orvlet/shared/ollama-managed-server";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useServices } from "@/hooks/useServices.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { TECHNICAL_INPUT_ATTRIBUTES } from "@/lib/technicalInputAttributes.js";
import type { ProviderSettingsFormProvider } from "@/lib/providerSettingsFormTypes.js";
import { useOllamaManagedServer } from "@/settings/local-models/useOllamaManagedServer.js";

/** Appended to the Host's Ollama answer where Orvlet can start this Mac's Ollama with limits. */
const START_WITH_LIMITS_HINT =
  " To let Orvlet know these limits, quit this Ollama server and use Start with limits in Settings → Local models.";

/** Parses the field: empty clears the limit (null); invalid input returns an error. */
export function parseMaxParallelRequests(
  value: string,
): { ok: true; limit: number | null } | { ok: false; error: string } {
  const trimmed = value.trim();
  if (!trimmed) return { ok: true, limit: null };
  const limit = Number(trimmed);
  if (!Number.isInteger(limit) || limit < PROVIDER_MAX_PARALLEL_REQUESTS_MIN || limit > PROVIDER_MAX_PARALLEL_REQUESTS_MAX) {
    return {
      ok: false,
      error: `Enter a whole number from ${PROVIDER_MAX_PARALLEL_REQUESTS_MIN} to ${PROVIDER_MAX_PARALLEL_REQUESTS_MAX}, or leave it empty for no limit.`,
    };
  }
  return { ok: true, limit };
}

export function ParallelRequestsField({
  provider,
  readOnly,
  onSave,
}: {
  provider: ProviderSettingsFormProvider;
  readOnly?: boolean;
  onSave: (patch: { maxParallelRequests: number | null }) => Promise<void>;
}) {
  const { providerSettingsService } = useServices();
  const ollamaServer = useOptionalPlatform()?.ollamaServer;
  // Main's Ollama server runs on this Mac; a provider of a remote Host's settings is on another machine.
  const providerOnThisMac = (useOptionalBaseWorkspaceServices()?.providerSettingsService ?? providerSettingsService) === providerSettingsService;
  const configured = provider.config.api?.maxParallelRequests ?? null;
  const baseUrl = provider.config.api?.baseUrl ?? undefined;
  const local = isLocalNetworkProviderBaseUrl(baseUrl);
  // Only a provider of this Mac's settings on Ollama's loopback address can use Main's server.
  const onManagedAddress = Boolean(ollamaServer) && providerOnThisMac && isOllamaManagedServerBaseUrl(baseUrl);
  const managedServer = useOllamaManagedServer({ enabled: onManagedAddress });
  const stale = staleOllamaParallelCap(managedServer?.status, baseUrl, configured);
  const savedText = configured === null ? "" : String(configured);
  const [value, setValue] = useState(savedText);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState<"save" | "read" | null>(null);
  useEffect(() => setValue(savedText), [savedText]);

  const commit = useCallback(
    async (text: string) => {
      const parsed = parseMaxParallelRequests(text);
      if (!parsed.ok) {
        setError(parsed.error);
        return;
      }
      setError(null);
      if (parsed.limit === configured) return;
      setBusy("save");
      try {
        await onSave({ maxParallelRequests: parsed.limit });
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "The limit was not saved.");
      } finally {
        setBusy(null);
      }
    },
    [configured, onSave],
  );

  const readFromServer = async () => {
    if (!baseUrl) return;
    setBusy("read");
    setError(null);
    setMessage(null);
    try {
      const status = ollamaServer && onManagedAddress ? await ollamaServer.getStatus() : undefined;
      const managed = status ? readManagedOllamaParallelSlots(status, baseUrl) : undefined;
      let reading: { readonly slots?: number; readonly message: string };
      let startHint = "";
      if (managed) reading = managed;
      else {
        const hostReading = await providerSettingsService.readProviderParallelSlots(baseUrl);
        reading = hostReading;
        // The Host cannot know whether this window can start Ollama; the desktop adds that hint.
        if (hostReading.runtime === "ollama" && hostReading.slots === undefined && status?.executablePath) {
          startHint = START_WITH_LIMITS_HINT;
        }
      }
      setMessage(`${reading.message}${startHint}`);
      if (reading.slots !== undefined) setValue(String(reading.slots));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The server could not be asked.");
    } finally {
      setBusy(null);
    }
  };

  const inputId = `provider-parallel-requests-${provider.providerId}`;
  return (
    <div>
      <label htmlFor={inputId} className="mb-1 block text-ui-base text-foreground-subtle">
        Parallel requests
      </label>
      <div className="flex items-center gap-2">
        <Input
          {...TECHNICAL_INPUT_ATTRIBUTES}
          id={inputId}
          data-testid="model-provider-parallel-requests-input"
          inputMode="numeric"
          size="lg"
          className="h-9 max-w-24"
          value={value}
          placeholder="No limit"
          readOnly={readOnly}
          disabled={busy !== null}
          onChange={(event) => setValue(event.target.value)}
          onBlur={() => void commit(value)}
          onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
            if (event.key === "Enter") void commit(value);
          }}
        />
        {local && !readOnly ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={busy !== null}
            data-testid="model-provider-parallel-requests-read"
            onClick={() => void readFromServer()}
          >
            {busy === "read" ? <Loader2Icon data-icon="inline-start" className="animate-spin" /> : null}
            Read from server
          </Button>
        ) : null}
      </div>
      <p className="mt-1 text-ui-caption text-foreground-subtle">
        How many subagents, workflow actors and attempts may use this provider at the same time; more wait in Orvlet
        and show Waiting for a free slot. Empty means no limit. A local server serves a fixed number of requests in
        parallel (llama.cpp --parallel, LM Studio's parallel setting, OLLAMA_NUM_PARALLEL).
      </p>
      {message ? (
        <p role="status" className="mt-1 text-ui-caption text-foreground-subtle">
          {message}
          {value !== savedText ? " Press Enter or leave the field to save it." : ""}
        </p>
      ) : null}
      {stale ? (
        <p className="mt-1 text-ui-caption text-warning" data-testid="model-provider-parallel-requests-stale">
          Higher than OLLAMA_NUM_PARALLEL={stale.serverLimit} of the Ollama server Orvlet started: requests beyond{" "}
          {stale.serverLimit} wait in Ollama's queue instead of in Orvlet. Use Read from server to update it.
        </p>
      ) : null}
      {error ? <p className="mt-1 text-ui-caption text-destructive">{error}</p> : null}
    </div>
  );
}
