/**
 * Per-workspace provider switches (specs/workspace-model-provider-switch.md, row 3182). The card is
 * mounted in the project settings dialog for the project whose menu was used; it never changes the
 * global provider settings and Reset clears only this project's entry. The container reads the Host
 * service and the provider catalog; the card is pure so its rows can be rendered in tests.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import type { ProviderSettingsProviderView } from "@orvlet/provider";
import { formatProviderDisplayName } from "@orvlet/shared";
import type { WorkspaceProvidersView } from "@orvlet/shared/workspace-model-providers";
import { Button } from "@/components/ui/button.js";
import { Switch } from "@/components/ui/switch.js";
import { useProviderSettingsView } from "@/hooks/useProviderSettingsView.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { logger } from "@/logger.js";
import { ProviderLogo } from "@/settings/model-provider-section/ProviderLogo.js";

export function WorkspaceProvidersCard({
  providers,
  view,
  error,
  busy,
  serviceAvailable,
  onToggle,
  onReset,
}: {
  providers: readonly ProviderSettingsProviderView[];
  view: WorkspaceProvidersView | null;
  error: string | null;
  busy: string | null;
  serviceAvailable: boolean;
  onToggle(providerId: string, enabled: boolean): void;
  onReset(): void;
}) {
  const disabled = new Set(view?.effective.disabledProviders ?? []);
  return (
    <section className="grid gap-3 p-1" data-testid="workspace-providers-section">
      <header className="grid gap-1">
        <h3 className="text-ui-md font-medium text-foreground">Providers for this project</h3>
        <p className="text-ui-sm text-foreground-subtle">
          A provider turned off here disappears from this project&apos;s model pickers and cannot start a
          run, including a queued message or delegated work. Other projects and the global settings do not
          change. A request already running finishes.
        </p>
      </header>
      {error ? (
        <p role="alert" className="text-ui-sm text-destructive" data-testid="workspace-providers-error">
          {error}
        </p>
      ) : null}
      {!serviceAvailable ? (
        <p className="text-ui-sm text-foreground-subtle">The local service is not available in this window.</p>
      ) : !view ? (
        <p className="text-ui-sm text-foreground-subtle">Reading this project&apos;s providers…</p>
      ) : providers.length === 0 ? (
        <p className="text-ui-sm text-foreground-subtle">No providers are configured yet.</p>
      ) : (
        <ul className="grid gap-1" data-testid="workspace-providers-list">
          {providers.map((provider) => {
            const on = !disabled.has(provider.providerId);
            const displayName = formatProviderDisplayName(
              provider.providerName?.trim() || provider.providerId,
            );
            return (
              <li
                key={provider.providerId}
                className="flex items-center justify-between gap-3 rounded-md border border-border px-3 py-2"
                data-testid={`workspace-provider-${provider.providerId}`}
              >
                <span className="flex min-w-0 items-center gap-2.5">
                  <ProviderLogo
                    logo={provider.effectiveConfig?.logo}
                    label={displayName}
                    templateId={provider.templateId}
                    className="size-4"
                  />
                  <span className="min-w-0">
                    <span className="block truncate text-ui-sm font-medium text-foreground">{displayName}</span>
                    <span className="block text-ui-xs text-foreground-subtle">
                      {on ? "On for this project" : "Off for this project"}
                      {provider.enabled ? "" : " · also off globally"}
                    </span>
                  </span>
                </span>
                <Switch
                  aria-label={`Use ${displayName} in this project`}
                  checked={on}
                  disabled={busy !== null}
                  onCheckedChange={(checked) => onToggle(provider.providerId, checked === true)}
                  data-testid={`workspace-provider-toggle-${provider.providerId}`}
                />
              </li>
            );
          })}
        </ul>
      )}
      <div className="flex items-center justify-between gap-2">
        <p className="text-ui-xs text-foreground-subtle">
          {view && view.effective.disabledProviders.length > 0
            ? `${view.effective.disabledProviders.length} off for this project`
            : "Following the global provider settings."}
        </p>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={!serviceAvailable || busy !== null || !view || view.effective.disabledProviders.length === 0}
          onClick={onReset}
          data-testid="workspace-providers-reset"
        >
          Reset to global
        </Button>
      </div>
    </section>
  );
}

export function WorkspaceProvidersSection({
  workspacePath,
  workspaceIdentity,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
}) {
  const services = useOptionalServices();
  const providerSettings = useProviderSettingsView();
  const service = services?.agentCustomizationService ?? null;
  const [view, setView] = useState<WorkspaceProvidersView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const target = useMemo(
    () => ({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) }),
    [workspaceIdentity, workspacePath],
  );

  const load = useCallback(() => {
    if (!service) return;
    setError(null);
    service.getWorkspaceProviders(target).then(setView, (failure: unknown) => {
      logger.warn("[workspace-providers] read failed", failure);
      setError(failure instanceof Error ? failure.message : String(failure));
    });
  }, [service, target]);

  useEffect(() => {
    load();
  }, [load]);

  const setEnabled = (providerId: string, enabled: boolean) => {
    if (!service) return;
    setBusy(providerId);
    setError(null);
    service
      .setWorkspaceProvider({ ...target, providerId, enabled })
      .then(setView, (failure: unknown) => {
        logger.warn("[workspace-providers] save failed", failure);
        setError(failure instanceof Error ? failure.message : String(failure));
      })
      .finally(() => setBusy(null));
  };

  const reset = () => {
    if (!service) return;
    setBusy("reset");
    setError(null);
    service.resetWorkspaceProviders(target).then(setView, (failure: unknown) => {
      logger.warn("[workspace-providers] reset failed", failure);
      setError(failure instanceof Error ? failure.message : String(failure));
    }).finally(() => setBusy(null));
  };

  const providers =
    providerSettings.state.status === "ready" ? providerSettings.state.view.providers : [];

  return (
    <WorkspaceProvidersCard
      providers={providers}
      view={view}
      error={error}
      busy={busy}
      serviceAvailable={Boolean(service)}
      onToggle={setEnabled}
      onReset={reset}
    />
  );
}
