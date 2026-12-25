import { useState } from "react";
import { ExternalLinkIcon, Loader2Icon, PlusIcon } from "lucide-react";
import type { LocalModelPullState, LocalRuntimeApp, LocalRuntimeStatus } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { getProviderFormLabel, type ProviderSettingsFormProvider } from "@/lib/providerSettingsFormTypes.js";
import { ProviderLogo } from "@/settings/model-provider-section/ProviderLogo.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import { StatusDot } from "@/settings/StatusDot.js";
import { LocalModelPullRow } from "./LocalModelPullRow.js";
import { LocalModelRow } from "./LocalModelRow.js";
import { OpenRuntimeAppButton } from "./OpenRuntimeAppButton.js";
import { isOrvletStartedOllama, OllamaManagedServerSummary } from "./OllamaManagedServerControls.js";
import type { OllamaManagedServerController } from "./useOllamaManagedServer.js";
import { disambiguatedRuntimeTestId, openProvider, runsOnThisMac, runtimeManagement } from "./localModelsShared.js";

/* ---------------------------------------------------------------- runtime card */

export function LocalRuntimeCard({
  runtime,
  providers,
  pulls,
  creating,
  onAddAsProvider,
  onSetModelEnabled,
  onUseInChat,
  onChanged,
  app,
  onError,
  memoryTotalBytes,
  ollamaServer,
  disambiguateRuntimeTestId = false,
  disambiguateTemplateTestId = false,
}: {
  runtime: LocalRuntimeStatus;
  providers: readonly ProviderSettingsFormProvider[];
  pulls: readonly LocalModelPullState[];
  creating: boolean;
  onAddAsProvider: () => void;
  onSetModelEnabled?: (providerId: string, modelId: string, enabled: boolean) => Promise<void>;
  onUseInChat?: (providerId: string, modelId: string, label: string) => void;
  onChanged: () => void;
  /** The runtime's installed macOS app, when there is one. */
  app?: LocalRuntimeApp;
  onError: (message: string) => void;
  /** This Mac's physical memory, for the fit badges of a runtime on this Mac. */
  memoryTotalBytes?: number;
  /** The Ollama server Orvlet starts with chosen limits (desktop only). */
  ollamaServer?: OllamaManagedServerController | null;
  /** Appends an endpoint suffix to the card testid when sibling cards share `runtime.runtime`. */
  disambiguateRuntimeTestId?: boolean;
  /** Appends an endpoint suffix to the Add-provider button testid when sibling cards share `runtime.templateId`. */
  disambiguateTemplateTestId?: boolean;
}) {
  const chatModels = runtime.models.filter((model) => model.kind === "chat").length;
  const management = runtimeManagement(runtime);
  const fitMemory = runsOnThisMac(runtime.baseUrl) ? memoryTotalBytes : undefined;
  // rec is protected by the user's own token: Orvlet asks before it is added and never reads the token.
  const [recConfirmed, setRecConfirmed] = useState(false);
  const [togglingPcc, setTogglingPcc] = useState(false);
  const appleProvider =
    runtime.templateId === "apple-foundation-models" ? providers[0] : undefined;
  const runtimeHasPcc =
    runtime.templateId === "apple-foundation-models" &&
    runtime.models.some((model) => model.modelId === "apple-private-cloud-compute");
  const applePccEnabled =
    appleProvider?.models.find((model) => model.modelId === "apple-private-cloud-compute")?.config.enabled === true;
  return (
    <section
      className="space-y-3"
      data-testid={disambiguatedRuntimeTestId(`local-runtime-${runtime.runtime}`, disambiguateRuntimeTestId, runtime.baseUrl)}
      aria-label={runtime.name}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="flex items-center gap-2 text-ui-lg font-semibold text-foreground">
            <StatusDot tone={runtime.requiresApiKey ? "amber" : "green"} />
            <ProviderLogo templateId={runtime.templateId} label={runtime.name} className="size-5" />
            <span>{runtime.name}</span>
            {runtime.version ? (
              <span className="font-mono text-ui-sm font-normal text-foreground-subtle"> {runtime.version}</span>
            ) : null}
          </h3>
          <p className="mt-1 text-ui-sm text-foreground-subtle">
            <span className="font-mono">{runtime.baseUrl}</span>
            {" · "}
            {runtime.requiresApiKey
              ? "Running; it needs an API key to list models"
              : `Running · ${chatModels} ${chatModels === 1 ? "model" : "models"}`}
            {runtime.parallelSlots !== undefined
              ? ` · ${runtime.parallelSlots} parallel ${runtime.parallelSlots === 1 ? "slot" : "slots"}`
              : ""}
          </p>
          {runtime.runtime === "ollama" && ollamaServer && isOrvletStartedOllama(ollamaServer.status, runtime.baseUrl) ? (
            <OllamaManagedServerSummary controller={ollamaServer} providers={providers} onError={onError} />
          ) : runtime.runtime === "ollama" ? (
            <p className="mt-1 text-ui-sm text-foreground-subtle" data-testid="ollama-unreported-limits">
              Ollama does not report how many requests it serves in parallel (OLLAMA_NUM_PARALLEL), how many models it
              keeps loaded (OLLAMA_MAX_LOADED_MODELS), how many requests it queues (OLLAMA_MAX_QUEUE) or its server-wide
              context length (OLLAMA_CONTEXT_LENGTH).
              {ollamaServer?.status?.executablePath
                ? " To choose the first three, quit this Ollama server, press Refresh and use Start with limits under Not running."
                : ""}
            </p>
          ) : null}
          <p className="mt-1 text-ui-sm text-foreground-subtle">
            {providers.length > 0
              ? `Used by ${providers.map((provider) => getProviderFormLabel(provider)).join(", ")}`
              : "No Orvlet provider uses this server yet."}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {app ? <OpenRuntimeAppButton app={app} onError={onError} /> : null}
          {providers.map((provider) => (
            <Button
              key={provider.providerId}
              type="button"
              variant="outline"
              size="sm"
              onClick={() => openProvider(provider.providerId)}
            >
              <ExternalLinkIcon data-icon="inline-start" aria-hidden="true" />
              {providers.length > 1 ? `Open ${getProviderFormLabel(provider)}` : "Open provider"}
            </Button>
          ))}
          {providers.length === 0 ? (
            <Button
              type="button"
              size="sm"
              disabled={creating || (runtime.templateId === "rec" && !recConfirmed)}
              data-testid={disambiguatedRuntimeTestId(
                `local-runtime-add-provider-${runtime.templateId}`,
                disambiguateTemplateTestId,
                runtime.baseUrl,
              )}
              onClick={onAddAsProvider}
            >
              {creating ? (
                <Loader2Icon data-icon="inline-start" className="animate-spin" aria-hidden="true" />
              ) : (
                <PlusIcon data-icon="inline-start" aria-hidden="true" />
              )}
              Add as provider
            </Button>
          ) : null}
        </div>
      </div>

      {runtime.templateId === "rec" && providers.length === 0 ? (
        <div className="space-y-2 rounded-lg border border-border px-4 py-3" data-testid="rec-server-consent">
          <p className="text-ui-sm font-medium text-foreground">A rec server is running on this Mac.</p>
          <p className="text-ui-sm leading-5 text-foreground-subtle">
            Orvlet only noticed that the port answered; it has not read or used the server&apos;s token. Adding rec
            creates a provider named rec (Recursive Flint) that sends chat requests for the model flint to{" "}
            <span className="font-mono">{runtime.baseUrl}</span>. You enter the key yourself: run{" "}
            <span className="font-mono">rec auth token</span> in a terminal and paste the result into the provider.
            Orvlet keeps it with the provider&apos;s saved credentials and never writes it to logs.
          </p>
          <label className="flex items-center gap-2 text-ui-sm text-foreground">
            <Checkbox
              checked={recConfirmed}
              onCheckedChange={(checked) => setRecConfirmed(checked === true)}
              data-testid="rec-server-confirm"
            />
            Yes, use my local rec server as a provider
          </label>
        </div>
      ) : null}

      {runtimeHasPcc && appleProvider && onSetModelEnabled ? (
        <div
          className="space-y-1.5 border-t border-border/60 pt-3"
          data-testid="apple-pcc-opt-in"
        >
          <label className="flex items-center gap-2 text-ui-sm font-medium text-foreground">
            <Checkbox
              checked={applePccEnabled}
              disabled={togglingPcc}
              data-testid="apple-pcc-opt-in-checkbox"
              onCheckedChange={(checked) => {
                const nextEnabled = checked === true;
                setTogglingPcc(true);
                void onSetModelEnabled(
                  appleProvider.providerId,
                  "apple-private-cloud-compute",
                  nextEnabled,
                )
                  .catch((toggleError: unknown) => {
                    onError(
                      toggleError instanceof Error
                        ? toggleError.message
                        : "Could not update Apple Private Cloud Compute setting.",
                    );
                  })
                  .finally(() => {
                    setTogglingPcc(false);
                  });
              }}
            />
            <span>Enable Apple Private Cloud Compute (32K, cloud)</span>
          </label>
          <p className="text-ui-xs leading-5 text-foreground-subtle">
            Opt-in 32,768-token Apple cloud model with reasoning for larger tasks. Off by default and automatically blocked when Work offline is enabled.
          </p>
        </div>
      ) : null}

      {runtime.notes.length > 0 ? (
        <ul className="space-y-1 text-ui-sm leading-5 text-foreground-subtle">
          {runtime.notes.map((note) => (
            <li key={note}>{note}</li>
          ))}
        </ul>
      ) : null}

      <SettingsGroupCard>
        {runtime.models.length === 0 ? (
          <p className="px-4 py-3 text-ui-sm text-foreground-subtle">
            {runtime.requiresApiKey
              ? providers.length > 0
                ? "Open its provider and use Fetch models to list its models with the saved API key."
                : "Add it as a provider with its API key to see its models."
              : management.pull
                ? "No models yet. Download one below."
                : "This server reports no models."}
          </p>
        ) : (
          runtime.models.map((model) => (
            <LocalModelRow
              key={model.modelId}
              runtime={runtime}
              model={model}
              onChanged={onChanged}
              {...(onUseInChat && (!runtime.requiresApiKey || providers.length > 0)
                ? { onUseInChat }
                : {})}
              {...(fitMemory !== undefined ? { memoryTotalBytes: fitMemory } : {})}
            />
          ))
        )}
        {management.pull ? (
          <LocalModelPullRow
            runtime={runtime}
            pulls={pulls}
            {...(fitMemory !== undefined ? { memoryTotalBytes: fitMemory } : {})}
          />
        ) : null}
      </SettingsGroupCard>
    </section>
  );
}
