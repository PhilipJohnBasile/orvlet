/**
 * Preview and confirmation dialog for installing or updating a managed inference engine
 * (specs/in-app-inference-engine-lifecycle-row-3249.md). Local read only until confirmed.
 */
import { useEffect, useState } from "react";
import { Loader2Icon } from "lucide-react";
import type {
  ManagedEngineInstallPreview,
  ManagedEngineRevision,
  ManagedEngineStatus,
} from "@orvlet/shared/managed-engine-installs";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog.js";
import { logger } from "@/logger.js";
import { plainManagedEngineError, type ManagedEnginesController } from "./useManagedEngines.js";

function formatGB(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

export function ManagedEnginePreviewDialog({
  controller,
  engine,
  revision,
  onClose,
}: {
  controller: ManagedEnginesController;
  engine: ManagedEngineStatus;
  revision: ManagedEngineRevision;
  onClose: () => void;
}) {
  const selectedRevision = revision;
  const [preview, setPreview] = useState<ManagedEngineInstallPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const api = controller.api;

  useEffect(() => {
    let disposed = false;
    setPreview(null);
    setError(null);
    void api
      .preview({
        engine: engine.engine,
        revision: selectedRevision.commit,
        ...(selectedRevision.officialRelease ? { channel: selectedRevision.officialRelease.channel } : {}),
      })
      .then((next) => {
        if (!disposed) setPreview(next);
      })
      .catch((reason: unknown) => {
        if (!disposed) setError(plainManagedEngineError(reason));
      });
    return () => {
      disposed = true;
    };
  }, [api, engine.engine, selectedRevision.commit, selectedRevision.officialRelease]);

  const install = async () => {
    setBusy(true);
    setError(null);
    try {
      await controller.run((client) =>
        client.install({
          engine: engine.engine,
          revision: selectedRevision.commit,
          ...(selectedRevision.officialRelease ? { channel: selectedRevision.officialRelease.channel } : {}),
        }),
      );
      onClose();
    } catch (reason) {
      logger.warn("[ManagedEnginesGroup] Install failed", reason);
      setError(plainManagedEngineError(reason));
    } finally {
      setBusy(false);
    }
  };

  const action = preview?.kind === "swap" ? "Switch" : preview?.kind === "update" ? "Update" : "Install";

  return (
    <Dialog open onOpenChange={(open) => (!open && !busy ? onClose() : undefined)}>
      <DialogContent className="flex max-h-[90vh] max-w-3xl flex-col" data-testid="managed-engine-preview">
        <DialogTitle>
          {action} {engine.name} {selectedRevision.tag}
        </DialogTitle>
        <DialogDescription>
          Use the selected engine release. When replacing a build, Orvlet keeps it for rollback.
        </DialogDescription>
        {selectedRevision.officialRelease ? (
          <p className="break-all text-ui-sm text-foreground-subtle">
            Channel: {selectedRevision.officialRelease.channel} · Released: {selectedRevision.officialRelease.publishedAt}.{" "}
            {selectedRevision.officialRelease.channel !== "stable" ? "Preview builds may be less reliable. " : ""}
            {engine.current && engine.current.revision !== selectedRevision.commit
              ? `This replaces ${engine.current.tag}, including an intentional downgrade when switching to an older release. The replaced build is kept.`
              : ""}
          </p>
        ) : null}
        {!preview && !error ? (
          <p role="status" className="text-ui-sm text-foreground-subtle">
            Preparing the preview…
          </p>
        ) : null}
        {preview ? (
          <div className="min-h-0 min-w-0 flex-1 space-y-3 overflow-y-auto pr-1 text-ui-sm" data-testid="managed-engine-preview-body">
            {preview.compatibility ? <p data-testid="managed-engine-preview-compatibility">{preview.compatibility.reason}</p> : null}
            {preview.license ? (
              <p data-testid="managed-engine-preview-license">
                License: {preview.license.id}. {preview.license.notice} Source:{" "}
                <span className="break-all">{preview.license.url}</span>
              </p>
            ) : null}
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
              <dt className="text-foreground-subtle">Revision</dt>
              <dd className="break-all font-mono text-foreground" data-testid="managed-engine-preview-commit">
                {preview.revision.tag} · {preview.revision.commit}
              </dd>
              <dt className="text-foreground-subtle">Source</dt>
              <dd className="break-all font-mono text-foreground" data-testid="managed-engine-preview-source">
                {preview.sourceUrl}
              </dd>
              <dt className="text-foreground-subtle">Install folder</dt>
              <dd className="break-all font-mono text-foreground">{preview.installPath}</dd>
              <dt className="text-foreground-subtle">Disk</dt>
              <dd className="text-foreground">
                About {formatGB(preview.diskEstimateBytes)}
                {preview.freeBytes !== undefined ? ` · ${formatGB(preview.freeBytes)} free` : ""}
              </dd>
            </dl>
            {preview.tools.length > 0 && preview.kind !== "swap" ? (
              <ul className="space-y-0.5" data-testid="managed-engine-preview-tools">
                {preview.tools.map((tool) => (
                  <li key={tool.name} className={tool.problem ? "text-destructive" : "text-foreground"}>
                    {tool.name}:{" "}
                    {tool.path ? (
                      <span className="break-all font-mono" title={tool.path}>
                        {tool.path}
                      </span>
                    ) : (
                      tool.problem
                    )}
                  </li>
                ))}
              </ul>
            ) : null}
            {preview.steps.length > 0 ? (
              <ol className="list-decimal space-y-1 pl-5" data-testid="managed-engine-preview-steps">
                {preview.steps.map((step) => (
                  <li key={step.label}>
                    <span className="text-foreground">{step.label}</span>
                    {step.network ? <span className="ml-1 text-warning">(network)</span> : null}
                    <code className="mt-0.5 block overflow-x-auto whitespace-pre-wrap break-all rounded-md bg-surface px-2 py-1 font-mono text-ui-xs text-foreground-subtle">
                      {step.argv.join(" ")}
                    </code>
                  </li>
                ))}
              </ol>
            ) : null}
            {preview.untouchedInstalls.length > 0 ? (
              <div data-testid="managed-engine-preview-untouched">
                <p className="text-foreground">Not changed:</p>
                <ul className="font-mono text-ui-xs text-foreground-subtle">
                  {preview.untouchedInstalls.map((path) => (
                    <li key={path}>{path}</li>
                  ))}
                </ul>
              </div>
            ) : null}
            <ul className="space-y-0.5 text-foreground-subtle">
              {preview.notes.map((note) => (
                <li key={note}>{note}</li>
              ))}
            </ul>
            {preview.blockers.map((blocker) => (
              <p key={blocker} role="alert" className="text-destructive">
                {blocker}
              </p>
            ))}
          </div>
        ) : null}
        {error ? (
          <p role="alert" className="text-ui-sm text-destructive">
            {error}
          </p>
        ) : null}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="button"
            disabled={busy || !preview || preview.blockers.length > 0}
            data-testid="managed-engine-preview-confirm"
            onClick={() => void install()}
          >
            {busy ? <Loader2Icon data-icon="inline-start" className="animate-spin" aria-hidden="true" /> : null}
            {action}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
