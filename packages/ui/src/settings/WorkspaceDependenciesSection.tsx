import { useEffect, useRef, useState } from "react";
import type {
  IWorkspaceDependenciesManagedRuntimeService,
  ManagedRuntimeStatus,
} from "@orvlet/services";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog.js";
import { Button } from "@/components/ui/button.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

type ManagedRuntimeAction = "install" | "reset";

/** Settings controls for the current workspace's owning Host runtimes. */
export function WorkspaceDependenciesSection({
  service,
}: {
  service?: IWorkspaceDependenciesManagedRuntimeService;
}) {
  const { intl } = useOrvletIntl();
  const [status, setStatus] = useState<ManagedRuntimeStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [activeOperation, setActiveOperation] = useState<ManagedRuntimeAction | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmation, setConfirmation] = useState<ManagedRuntimeAction | null>(null);
  const requestGeneration = useRef(0);

  useEffect(() => {
    const generation = ++requestGeneration.current;
    if (!service) return;
    let disposed = false;
    setStatus(null);
    setError(null);
    setBusy(false);
    setActiveOperation(null);
    setConfirmation(null);
    void service
      .getStatus()
      .then((next) => {
        if (!disposed && requestGeneration.current === generation) setStatus(next);
      })
      .catch((cause: unknown) => {
        if (!disposed && requestGeneration.current === generation) {
          setError(
            errorMessage(cause, intl.formatMessage({ id: "settings.workspaceDependencies.error" })),
          );
        }
      });
    return () => {
      disposed = true;
      requestGeneration.current += 1;
    };
  }, [intl, service]);

  const perform = async (action: ManagedRuntimeAction) => {
    if (!service) return;
    setConfirmation(null);
    setBusy(true);
    setActiveOperation(action);
    setError(null);
    const generation = requestGeneration.current;
    try {
      const nextStatus = action === "install" ? await service.install() : await service.reset();
      if (requestGeneration.current === generation) setStatus(nextStatus);
    } catch (cause) {
      if (requestGeneration.current === generation) {
        setError(
          errorMessage(cause, intl.formatMessage({ id: "settings.workspaceDependencies.error" })),
        );
      }
    } finally {
      if (requestGeneration.current === generation) {
        setBusy(false);
        setActiveOperation(null);
      }
    }
  };

  if (!service) {
    return (
      <p
        className="text-ui-base text-foreground-subtle"
        data-testid="settings-workspace-dependencies-unavailable"
      >
        {intl.formatMessage({ id: "settings.workspaceDependencies.unavailable" })}
      </p>
    );
  }

  const ready =
    status?.supported === true &&
    status.runtimes.length === 2 &&
    status.runtimes.every((runtime) => runtime.healthy);
  const nodeRuntime = status?.runtimes.find((runtime) => runtime.id === "node");
  const pythonRuntime = status?.runtimes.find((runtime) => runtime.id === "python");
  const installDescription = status
    ? intl.formatMessage(
        { id: "settings.workspaceDependencies.install.confirm.description" },
        {
          nodeVersion: nodeRuntime?.desiredVersion ?? "",
          pythonVersion: pythonRuntime?.desiredVersion ?? "",
          directory: status.directory,
        },
      )
    : "";
  const resetDescription = status
    ? intl.formatMessage(
        { id: "settings.workspaceDependencies.reset.confirm.description" },
        { directory: status.directory },
      )
    : "";

  return (
    <div className="space-y-8" data-testid="settings-workspace-dependencies">
      <SettingsSubsection
        title={intl.formatMessage({ id: "settings.workspaceDependencies.title" })}
        description={intl.formatMessage({ id: "settings.workspaceDependencies.description" })}
      >
        {!status ? (
          <p className="px-4 py-3 text-ui-base text-foreground-subtle" role="status">
            {error
              ? intl.formatMessage({ id: "settings.workspaceDependencies.loadError" })
              : intl.formatMessage({ id: "settings.workspaceDependencies.loading" })}
          </p>
        ) : (
          <>
            {!status.supported ? (
              <p
                className="px-4 py-3 text-ui-base text-foreground-subtle"
                role="status"
                data-testid="settings-workspace-dependencies-unsupported"
              >
                {intl.formatMessage({ id: "settings.workspaceDependencies.unsupported" })}
              </p>
            ) : null}
            {status.runtimes.map((runtime) => (
              <SettingsRow
                key={runtime.id}
                label={runtime.name}
                description={
                  runtime.healthy && runtime.installedVersion
                    ? intl.formatMessage(
                        { id: "settings.workspaceDependencies.installed" },
                        { version: runtime.installedVersion },
                      )
                    : runtime.desiredVersion
                      ? intl.formatMessage(
                          { id: "settings.workspaceDependencies.notInstalled" },
                          { version: runtime.desiredVersion },
                        )
                      : intl.formatMessage({ id: "settings.workspaceDependencies.notSupported" })
                }
                control={null}
              />
            ))}
            <SettingsRow
              label={intl.formatMessage({ id: "settings.workspaceDependencies.directory" })}
              description={status.directory}
              control={null}
            />
          </>
        )}
        {error ? (
          <p
            className="px-4 py-3 text-ui-base text-destructive"
            role="alert"
            data-testid="settings-workspace-dependencies-error"
          >
            {error}
          </p>
        ) : null}
        {busy ? (
          <p
            className="px-4 py-3 text-ui-base text-foreground-subtle"
            role="status"
            aria-live="polite"
          >
            {intl.formatMessage({
              id:
                activeOperation === "reset"
                  ? "settings.workspaceDependencies.resetting"
                  : "settings.workspaceDependencies.installing",
            })}
          </p>
        ) : null}
        <SettingsRow
          label={
            ready
              ? intl.formatMessage({ id: "settings.workspaceDependencies.ready" })
              : intl.formatMessage({ id: "settings.workspaceDependencies.install" })
          }
          description={intl.formatMessage({
            id: "settings.workspaceDependencies.install.description",
          })}
          control={
            <Button
              variant="outline"
              disabled={busy || !status?.supported || ready}
              data-testid="settings-workspace-dependencies-install"
              onClick={() => setConfirmation("install")}
            >
              {intl.formatMessage({ id: "settings.workspaceDependencies.install.action" })}
            </Button>
          }
        />
        <SettingsRow
          label={intl.formatMessage({ id: "settings.workspaceDependencies.reset" })}
          description={intl.formatMessage({
            id: "settings.workspaceDependencies.reset.description",
          })}
          control={
            <Button
              variant="outline"
              disabled={busy || !status?.supported}
              data-testid="settings-workspace-dependencies-reset"
              onClick={() => setConfirmation("reset")}
            >
              {intl.formatMessage({ id: "settings.workspaceDependencies.reset.action" })}
            </Button>
          }
        />
      </SettingsSubsection>

      <AlertDialog
        open={confirmation !== null}
        onOpenChange={(open) => (open ? undefined : setConfirmation(null))}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {intl.formatMessage({
                id:
                  confirmation === "reset"
                    ? "settings.workspaceDependencies.reset.confirm.title"
                    : "settings.workspaceDependencies.install.confirm.title",
              })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {confirmation === "reset" ? resetDescription : installDescription}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>
              {intl.formatMessage({ id: "settings.workspaceDependencies.confirm.cancel" })}
            </AlertDialogCancel>
            <AlertDialogAction
              disabled={busy || !confirmation}
              data-testid={`settings-workspace-dependencies-${confirmation ?? "confirm"}-confirm`}
              onClick={() => {
                if (confirmation) void perform(confirmation);
              }}
            >
              {intl.formatMessage({
                id:
                  confirmation === "reset"
                    ? "settings.workspaceDependencies.reset.confirm.action"
                    : "settings.workspaceDependencies.install.confirm.action",
              })}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function errorMessage(cause: unknown, fallback: string): string {
  return cause instanceof Error ? cause.message : fallback;
}
