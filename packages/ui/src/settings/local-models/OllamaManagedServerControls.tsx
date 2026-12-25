/**
 * Settings → Local models controls for the Ollama server Orvlet starts with chosen limits
 * (specs/ollama-server-limits-row-626.md): Start with limits on the Not running entry, the limits,
 * Ollama's reported values, Change limits and Stop on that server's runtime card, and the page's
 * one limits dialog. The dialog is rendered by the page (OllamaServerLimitsDialogHost), not by the
 * card or entry that opened it, so a restart that removes the card cannot take its error away.
 */
import { useState } from "react";
import { Loader2Icon, PlayIcon, SquareIcon } from "lucide-react";
import {
  OLLAMA_SERVER_LIMIT_FIELDS,
  staleOllamaParallelCap,
  type OllamaManagedServerStatus,
  type OllamaServerLimitField,
} from "@orvlet/shared/ollama-managed-server";
import { Button } from "@/components/ui/button.js";
import { getProviderFormLabel, type ProviderSettingsFormProvider } from "@/lib/providerSettingsFormTypes.js";
import { logger } from "@/logger.js";
import { describe, sameServer } from "./localModelsShared.js";
import { OllamaServerLimitsDialog } from "./OllamaServerLimitsDialog.js";
import type { OllamaManagedServerController } from "./useOllamaManagedServer.js";

/** Whether a runtime card at `baseUrl` is the server Orvlet started. */
export function isOrvletStartedOllama(status: OllamaManagedServerStatus | null | undefined, baseUrl: string): boolean {
  return (
    status !== null &&
    status !== undefined &&
    (status.state === "running" || status.state === "starting" || status.state === "stopping") &&
    sameServer(status.baseUrl, baseUrl)
  );
}

function failureDetails(status: OllamaManagedServerStatus) {
  if (status.state !== "failed" || !status.message) return null;
  return (
    <div className="mt-2 space-y-1" data-testid="ollama-server-failure">
      <p role="alert" className="text-ui-sm text-destructive">
        {status.message}
      </p>
      {status.logTail && status.logTail.length > 0 ? (
        <details className="text-ui-xs text-foreground-subtle">
          <summary>Ollama's last output</summary>
          <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap rounded-md bg-surface p-2 font-mono">
            {status.logTail.join("\n")}
          </pre>
        </details>
      ) : null}
    </div>
  );
}

/** Not running → Ollama: start `ollama serve` with chosen limits, when an ollama command is installed. */
export function OllamaStartWithLimits({ controller }: { controller: OllamaManagedServerController }) {
  const status = controller.status;
  if (!status?.executablePath) return null;
  const starting = status.state === "starting";
  return (
    <div className="mt-2" data-testid="ollama-server-start">
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={starting || status.state === "stopping"}
        data-testid="ollama-server-start-open"
        onClick={() => controller.openLimitsDialog("start")}
      >
        {starting ? (
          <Loader2Icon data-icon="inline-start" className="animate-spin" aria-hidden="true" />
        ) : (
          <PlayIcon data-icon="inline-start" aria-hidden="true" />
        )}
        {starting ? "Starting Ollama…" : "Start with limits…"}
      </Button>
      <p className="mt-1.5 text-ui-sm text-foreground-subtle">
        Orvlet starts <span className="font-mono">ollama serve</span> with the OLLAMA_NUM_PARALLEL,
        OLLAMA_MAX_LOADED_MODELS and OLLAMA_MAX_QUEUE you choose, and stops it when you quit.
      </p>
      {failureDetails(status)}
    </div>
  );
}

/**
 * The page's limits dialog (Start with limits or Change limits). Settings → Local models scans
 * again whenever Main's server settles (useOllamaServerSettledChange), so a successful start
 * shows the new card; a failure stays in the dialog and on the Not running entry.
 */
export function OllamaServerLimitsDialogHost({ controller }: { controller: OllamaManagedServerController }) {
  const status = controller.status;
  const mode = controller.limitsDialog;
  if (!status || !mode) return null;
  return (
    <OllamaServerLimitsDialog
      status={status}
      mode={mode}
      onClose={controller.closeLimitsDialog}
      onSubmit={async (limits) => {
        await controller.start(limits, mode === "change");
      }}
    />
  );
}

function describeLimit(field: OllamaServerLimitField, status: OllamaManagedServerStatus): string {
  const passed = status.limits?.[field.key];
  const reported = status.reported?.[field.key];
  const set = passed === undefined ? "not set (Ollama's default)" : String(passed);
  if (status.reported === undefined) return set;
  if (reported === undefined) return `${set} · Ollama did not report it`;
  if (reported === 0) return `${set} · Ollama chooses it`;
  if (passed !== undefined && reported !== passed) return `${set} · Ollama reports ${reported}, not ${passed}`;
  return passed === undefined ? `${set} · Ollama reports ${reported}` : `${set} · Ollama reports the same`;
}

/**
 * Providers of this server whose saved Parallel requests is higher than the parallel limit Ollama
 * reports, for example after Change limits lowered it: their extra requests would wait in
 * Ollama's queue instead of in Orvlet. Orvlet never changes a saved provider setting on its own.
 */
function StaleParallelCaps({
  status,
  providers,
}: {
  status: OllamaManagedServerStatus;
  providers: readonly ProviderSettingsFormProvider[];
}) {
  const stale = providers.flatMap((provider) => {
    const cap = staleOllamaParallelCap(status, provider.config.api?.baseUrl, provider.config.api?.maxParallelRequests);
    return cap ? [{ provider, cap }] : [];
  });
  if (stale.length === 0) return null;
  return (
    <ul className="space-y-0.5 text-ui-sm text-warning" data-testid="ollama-server-stale-caps">
      {stale.map(({ provider, cap }) => (
        <li key={provider.providerId}>
          {getProviderFormLabel(provider)}: Parallel requests {cap.saved} is higher than OLLAMA_NUM_PARALLEL=
          {cap.serverLimit}, so requests beyond {cap.serverLimit} wait in Ollama's queue. Open the provider and use Read
          from server to update it.
        </li>
      ))}
    </ul>
  );
}

/** The runtime card of the server Orvlet started: its limits, Change limits and Stop. */
export function OllamaManagedServerSummary({
  controller,
  providers = [],
  onError,
}: {
  controller: OllamaManagedServerController;
  /** The providers that use this server, to flag a saved Parallel requests above Ollama's limit. */
  providers?: readonly ProviderSettingsFormProvider[];
  onError: (message: string) => void;
}) {
  const [stopping, setStopping] = useState(false);
  const status = controller.status;
  if (!status) return null;
  // The page scans again once Main reports the server stopped (useOllamaServerSettledChange).
  const stop = async () => {
    setStopping(true);
    try {
      await controller.stop();
    } catch (error) {
      logger.error("[OllamaManagedServerSummary] Stopping the Ollama server failed", error);
      onError(`Could not stop Ollama: ${describe(error)}`);
    } finally {
      setStopping(false);
    }
  };
  const busy = stopping || status.state === "stopping";
  return (
    <div className="mt-1 space-y-2" data-testid="ollama-server-summary">
      <p className="text-ui-sm text-foreground-subtle">
        Started by Orvlet with these limits; it stops when you press Stop or quit Orvlet.
        {status.reported === undefined ? " Ollama did not report its configuration at startup." : ""} Its server-wide
        context length (OLLAMA_CONTEXT_LENGTH) comes from your environment.
      </p>
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-ui-sm">
        {OLLAMA_SERVER_LIMIT_FIELDS.map((field) => (
          <div key={field.key} className="contents">
            <dt className="text-foreground-subtle">
              {field.label} <span className="font-mono text-ui-xs">{field.env}</span>
            </dt>
            <dd className="text-foreground" data-testid={`ollama-server-value-${field.key}`}>
              {describeLimit(field, status)}
            </dd>
          </div>
        ))}
      </dl>
      <StaleParallelCaps status={status} providers={providers} />
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={busy}
          data-testid="ollama-server-change"
          onClick={() => controller.openLimitsDialog("change")}
        >
          Change limits…
        </Button>
        <Button type="button" variant="outline" size="sm" disabled={busy} data-testid="ollama-server-stop" onClick={() => void stop()}>
          {busy ? (
            <Loader2Icon data-icon="inline-start" className="animate-spin" aria-hidden="true" />
          ) : (
            <SquareIcon data-icon="inline-start" aria-hidden="true" />
          )}
          Stop
        </Button>
      </div>
    </div>
  );
}
