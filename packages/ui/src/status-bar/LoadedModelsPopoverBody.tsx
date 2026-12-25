import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Loader2Icon, RefreshCwIcon } from "lucide-react";
import { ORVLET_ENGINE_TEMPLATE_ID, type OrvletEngineSupervisorState } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { useServices } from "@/hooks/useServices.js";
import { useProviderSettingsServiceView } from "@/hooks/useProviderSettingsView.js";
import { resolveProviderSettingsFormProviders } from "@/lib/providerSettingsFormProjection.js";
import { setPendingSettingsSectionIntent } from "@/lib/settingsNavigation.js";
import { logger } from "@/logger.js";
import { isLocalUrl } from "@/settings/local-models/localModelsShared.js";
import { useOptionalTabStore } from "@/store/TabStoreProvider.js";
import { loadedModelRows, type LoadedModelRow, type LoadedModelsRuntime } from "@/status-bar/statusBarModel.js";

type ScanState =
  | { status: "loading" }
  | { status: "done"; rows: LoadedModelRow[]; runtimeError?: string }
  | { status: "failed"; message: string };

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The loaded models popover (specs/status-bar.md): mounting it is the user's request to look, so
 * it reads Main's engine state and probes the local runtimes once, like Settings → Local models.
 */
export function LoadedModelsPopoverBody({ onEngineState }: { onEngineState?: (state: OrvletEngineSupervisorState) => void }) {
  const { providerSettingsService } = useServices();
  const providerView = useProviderSettingsServiceView(providerSettingsService);
  const openSettingsTab = useOptionalTabStore((state) => state.openSettingsTab);
  const [scan, setScan] = useState<ScanState>({ status: "loading" });
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const scanRef = useRef(0);

  const extraBaseUrls = useMemo(() => {
    if (providerView.state.status !== "ready") return [] as string[];
    return resolveProviderSettingsFormProviders({ view: providerView.state.view })
      .filter((provider) => provider.templateId !== ORVLET_ENGINE_TEMPLATE_ID && isLocalUrl(provider.config.api?.baseUrl))
      .map((provider) => provider.config.api?.baseUrl ?? "")
      .filter(Boolean)
      .sort();
  }, [providerView.state]);
  const extraKey = extraBaseUrls.join("\n");

  const refresh = useCallback(async () => {
    const request = ++scanRef.current;
    setScan((previous) => (previous.status === "done" ? previous : { status: "loading" }));
    let engine: OrvletEngineSupervisorState | undefined;
    try {
      engine = await providerSettingsService.getOrvletEngineState();
      onEngineState?.(engine);
    } catch (error) {
      logger.warn("[status-bar] reading the engine state failed", error);
    }
    let runtimes: LoadedModelsRuntime[] = [];
    let runtimeError: string | undefined;
    try {
      const extra = extraKey ? extraKey.split("\n") : [];
      runtimes = (await providerSettingsService.listLocalRuntimes(extra)) as unknown as LoadedModelsRuntime[];
    } catch (error) {
      logger.warn("[status-bar] listing local runtimes failed", error);
      runtimeError = describe(error);
    }
    if (request !== scanRef.current) return;
    setScan({ status: "done", rows: loadedModelRows(engine, runtimes), ...(runtimeError ? { runtimeError } : {}) });
  }, [extraKey, onEngineState, providerSettingsService]);

  useEffect(() => {
    void refresh();
    return () => {
      scanRef.current += 1;
    };
  }, [refresh]);

  const unload = async (row: LoadedModelRow) => {
    if (row.unload.kind === "none") return;
    setBusy(row.key);
    setActionError(null);
    try {
      if (row.unload.kind === "engine") {
        onEngineState?.(await providerSettingsService.unloadOrvletEngineModel(row.unload.modelId));
      } else {
        await providerSettingsService.unloadLocalModel({
          baseUrl: row.unload.baseUrl,
          model: row.unload.model,
          runtime: row.unload.runtime as never,
        });
      }
      await refresh();
    } catch (error) {
      setActionError(`${row.name}: ${describe(error)}`);
    } finally {
      setBusy(null);
    }
  };

  const unloadAllEngineModels = async () => {
    setBusy("engine:all");
    setActionError(null);
    try {
      onEngineState?.(await providerSettingsService.unloadOrvletEngineModel());
      await refresh();
    } catch (error) {
      setActionError(`Orvlet Engine: ${describe(error)}`);
    } finally {
      setBusy(null);
    }
  };

  const engineRowCount =
    scan.status === "done" ? scan.rows.filter((row) => row.unload.kind === "engine").length : 0;

  return (
    <div className="w-80 space-y-2" data-testid="status-bar-loaded-models">
      <div className="flex items-center justify-between gap-2">
        <div className="text-ui-base font-semibold text-foreground">Loaded models</div>
        <div className="flex items-center gap-1">
          {engineRowCount > 1 ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy !== null}
              data-testid="status-bar-unload-all-engine"
              onClick={() => void unloadAllEngineModels()}
            >
              {busy === "engine:all" ? <Loader2Icon className="size-3.5 animate-spin" aria-hidden="true" /> : null}
              Unload all
            </Button>
          ) : null}
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="Refresh"
            disabled={scan.status === "loading" || busy !== null}
            onClick={() => void refresh()}
          >
            {scan.status === "loading" ? (
              <Loader2Icon className="size-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <RefreshCwIcon className="size-3.5" aria-hidden="true" />
            )}
          </Button>
        </div>
      </div>
      {scan.status === "loading" ? (
        <p className="text-ui-sm text-foreground-subtle">Looking at the Orvlet Engine and local runtimes…</p>
      ) : null}
      {scan.status === "failed" ? <p className="text-ui-sm text-destructive">{scan.message}</p> : null}
      {scan.status === "done" && scan.rows.length === 0 ? (
        <p className="text-ui-sm text-foreground-subtle">No local model is loaded.</p>
      ) : null}
      {scan.status === "done" && scan.rows.length > 0 ? (
        <ul className="divide-y divide-border">
          {scan.rows.map((row) => (
            <li key={row.key} className="flex items-center gap-2 py-1.5" data-loaded-model={row.key}>
              <div className="min-w-0 flex-1">
                <div className="truncate text-ui-sm text-foreground" title={row.name}>
                  {row.name}
                  {row.kind !== "chat" ? <span className="text-foreground-subtle"> · {row.kind}</span> : null}
                </div>
                <div className="truncate text-ui-xs text-foreground-subtle" title={row.where}>
                  {[row.where, row.detail].filter(Boolean).join(" · ")}
                </div>
              </div>
              {row.unload.kind === "none" ? (
                <span className="shrink-0 text-ui-xs text-foreground-subtlest" title={row.unload.reason}>
                  —
                </span>
              ) : (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={busy !== null}
                  data-loaded-model-unload={row.key}
                  onClick={() => void unload(row)}
                >
                  {busy === row.key ? <Loader2Icon className="size-3.5 animate-spin" aria-hidden="true" /> : null}
                  Unload
                </Button>
              )}
            </li>
          ))}
        </ul>
      ) : null}
      {scan.status === "done" && scan.runtimeError ? (
        <p className="text-ui-xs text-foreground-subtle">Local runtimes could not be listed: {scan.runtimeError}</p>
      ) : null}
      {actionError ? (
        <p className="text-ui-xs text-destructive" role="alert">
          {actionError}
        </p>
      ) : null}
      <div className="flex justify-end">
        <Button
          type="button"
          variant="link"
          size="sm"
          onClick={() => {
            setPendingSettingsSectionIntent("localModels");
            openSettingsTab?.();
          }}
        >
          Local models settings
        </Button>
      </div>
    </div>
  );
}
