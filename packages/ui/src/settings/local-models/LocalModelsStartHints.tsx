import type { LocalRuntimeApp } from "@orvlet/services";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import type { RUNTIME_START_HINTS } from "./localModelsShared.js";
import { OpenRuntimeAppButton } from "./OpenRuntimeAppButton.js";
import { OllamaStartWithLimits } from "./OllamaManagedServerControls.js";
import type { OllamaManagedServerController } from "./useOllamaManagedServer.js";
import { ManagedLlamaCppStart } from "./ManagedEnginesGroup.js";
import type { ManagedEnginesController } from "./useManagedEngines.js";

/* ---------------------------------------------------------------- start hints */

export function LocalModelsStartHints({
  hints,
  apps,
  onError,
  ollamaServer,
  managedEngines,
  hideHeader = false,
}: {
  hints: typeof RUNTIME_START_HINTS;
  /** Installed runtime apps; a hint offers "Open <app>" only when its app is here. */
  apps: readonly LocalRuntimeApp[];
  onError: (message: string) => void;
  /** The Ollama server Orvlet starts with chosen limits (desktop only; specs/ollama-server-limits-row-626.md). */
  ollamaServer?: OllamaManagedServerController | null;
  /** Managed engine installs (desktop only; specs/managed-engine-installs-row-1631.md). */
  managedEngines?: ManagedEnginesController | null;
  /** Omit the duplicate "Not running" heading when the page already announced zero running servers. */
  hideHeader?: boolean;
}) {
  if (hints.length === 0) return null;
  return (
    <section className="space-y-3" data-testid="local-models-start-hints" data-settings-page-index-skip="">
      {hideHeader ? null : (
        <div>
          <h3 className="text-ui-lg font-medium text-foreground">Not running</h3>
          <p className="mt-1 text-ui-sm leading-5 text-foreground-subtle">
            Start a runtime in Terminal or from its app, then press Refresh.
          </p>
        </div>
      )}
      <SettingsGroupCard>
        {hints.map((hint) => (
          <div key={hint.name} className="border-t border-border px-1 py-3 first:border-t-0">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <span className="text-ui-base font-medium text-foreground">{hint.name}</span>
              <span className="font-mono text-ui-sm text-foreground-subtle">{hint.baseUrl}</span>
            </div>
            {hint.commands.map((command) => (
              <code
                key={command}
                className="mt-1.5 block w-fit max-w-full select-text overflow-x-auto rounded-md border border-border bg-surface px-2 py-1 font-mono text-ui-sm text-foreground"
              >
                {command}
              </code>
            ))}
            {hint.note ? <p className="mt-1.5 text-ui-sm text-foreground-subtle">{hint.note}</p> : null}
            {apps
              .filter((app) => app.templateId === hint.templateId)
              .map((app) => (
                <div key={app.appPath} className="mt-2">
                  <OpenRuntimeAppButton app={app} onError={onError} />
                </div>
              ))}
            {hint.templateId === "ollama" && ollamaServer ? (
              <OllamaStartWithLimits controller={ollamaServer} />
            ) : null}
            {hint.templateId === "llama-cpp" && hint.name === "llama.cpp" && managedEngines ? (
              <ManagedLlamaCppStart controller={managedEngines} onError={onError} />
            ) : null}
          </div>
        ))}
      </SettingsGroupCard>
    </section>
  );
}
