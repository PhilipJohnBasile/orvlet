// Notices at the top of the environment panel: folder trust and the last failed command
// (specs/project-environments.md, "Trust and enablement" and "Interface").
import { useState } from "react";
import { ShieldAlert, X } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { errorText } from "@/environments/environmentUiModel.js";
import type { ProjectEnvironmentController } from "@/environments/useProjectEnvironment.js";
import { useFolderTrust } from "@/hooks/useFolderTrust.js";

/**
 * Shown while the project folder is not trusted (specs/project-environments.md, "Trust and
 * enablement"): the Host refuses file-declared scripts and servers until the user trusts it here or
 * in Settings → Hooks.
 */
export function FolderTrustBanner({ controller }: { controller: ProjectEnvironmentController }) {
  const { ref } = controller;
  const { view, unavailable, decide } = useFolderTrust({
    workspacePath: ref?.workspacePath ?? null,
    workspaceIdentity: ref?.workspaceIdentity ?? null,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const trust = () => {
    setBusy(true);
    setError(null);
    decide("trusted", "prompt")
      .then(async () => {
        controller.clearFailure();
        await controller.refresh();
      })
      .catch((cause: unknown) => setError(errorText(cause)))
      .finally(() => setBusy(false));
  };
  const canTrust = !unavailable && view !== null && !view.error;
  return (
    <div
      className="flex min-w-0 flex-col gap-1 rounded-md border border-border px-2 py-1.5"
      data-testid="environment-panel-folder-trust"
    >
      <div className="flex min-w-0 items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 text-ui-sm text-foreground-subtle">
          <ShieldAlert className="size-4 shrink-0 text-warning" />
          <span className="min-w-0">
            This folder is not trusted, so its environment scripts and servers stay off.
          </span>
        </div>
        <Button
          size="sm"
          variant="outline"
          disabled={!canTrust || busy}
          title={canTrust ? "Trust this folder" : "Change folder trust in Settings → Hooks"}
          data-testid="environment-panel-trust-folder"
          onClick={trust}
        >
          Trust folder
        </Button>
      </div>
      {view?.error ? <div className="text-ui-sm text-destructive">{view.error}</div> : null}
      {error ? <div className="text-ui-sm text-destructive">Could not trust this folder: {error}</div> : null}
    </div>
  );
}

/** The last command the Host refused or that failed, next to the controls that caused it. */
export function EnvironmentFailureNotice({ controller }: { controller: ProjectEnvironmentController }) {
  const { failure, clearFailure } = controller;
  if (!failure) return null;
  return (
    <div
      role="alert"
      className="flex min-w-0 items-start justify-between gap-2 rounded-md border border-border px-2 py-1.5 text-ui-sm text-destructive"
      data-testid="environment-panel-failure"
    >
      <span className="min-w-0 break-words">
        {failure.label}: {failure.message}
      </span>
      <Button size="icon-sm" variant="ghost" aria-label="Dismiss" title="Dismiss" onClick={clearFailure}>
        <X className="size-3.5" />
      </Button>
    </div>
  );
}
