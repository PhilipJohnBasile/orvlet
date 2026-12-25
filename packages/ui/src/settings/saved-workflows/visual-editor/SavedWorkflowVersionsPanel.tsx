// Kept versions of a saved workflow (specs/visual-workflow-editor.md): every save from the visual
// editor or the definition form keeps the replaced file. Restoring makes a version current again
// and keeps the file it replaces, so a restore can itself be undone.
import { useCallback, useEffect, useState } from "react";
import type { OrvletSavedWorkflowVersion } from "@orvlet/shared";
import type { IOrvletAgentService, OrvletAgentSavedWorkflowTarget } from "@orvlet/services";
import { CodeBlock } from "@/components/ai-elements/code-block.js";
import { Button } from "@/components/ui/button.js";
import { Spinner } from "@/components/ui/spinner.js";
import { toast } from "@/components/ui/toast.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { TID_VISUAL_WORKFLOW_VERSIONS } from "@/settings/saved-workflows/visual-editor/visualWorkflowEditorModel.js";

interface SavedWorkflowVersionsPanelProps {
  agentService: IOrvletAgentService;
  target: OrvletAgentSavedWorkflowTarget;
  name: string;
  /** SHA-256 of the current file; a restore is refused when the file changed since. */
  currentSha256: string | undefined;
  /** Bumped by the parent after a save, so the list reloads. */
  reloadSeq: number;
  onRestored: () => void;
}

type Load =
  | { status: "loading" }
  | { status: "ready"; versions: OrvletSavedWorkflowVersion[] }
  | { status: "failed"; reason: string };

export function SavedWorkflowVersionsPanel({
  agentService,
  target,
  name,
  currentSha256,
  reloadSeq,
  onRestored,
}: SavedWorkflowVersionsPanelProps) {
  const { intl } = useOrvletIntl();
  const [load, setLoad] = useState<Load>({ status: "loading" });
  const [viewing, setViewing] = useState<{ id: string; script: string } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoad({ status: "loading" });
    agentService
      .listSavedWorkflowVersions({ ...target, name })
      .then((result) => {
        if (cancelled) return;
        setLoad(result.ok ? { status: "ready", versions: result.versions } : { status: "failed", reason: result.reason });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setLoad({ status: "failed", reason: error instanceof Error ? error.message : String(error) });
      });
    return () => {
      cancelled = true;
    };
  }, [agentService, name, reloadSeq, target]);

  const view = useCallback(
    async (versionId: string) => {
      setBusyId(versionId);
      try {
        const result = await agentService.getSavedWorkflowVersion({ ...target, name, versionId });
        if (result.ok) setViewing({ id: versionId, script: result.script });
        else toast(intl.formatMessage({ id: "visualWorkflow.versions.readFailed" }, { reason: result.reason }));
      } finally {
        setBusyId(null);
      }
    },
    [agentService, intl, name, target],
  );

  const restore = useCallback(
    async (versionId: string) => {
      if (currentSha256 === undefined) return;
      setBusyId(versionId);
      try {
        const result = await agentService.restoreSavedWorkflowVersion({
          ...target,
          name,
          versionId,
          expectedSha256: currentSha256,
        });
        if (!result.ok) {
          toast(
            intl.formatMessage(
              { id: "visualWorkflow.versions.restoreFailed" },
              { reason: intl.formatMessage({ id: `visualWorkflow.saveFailed.${result.reason}` }) },
            ),
          );
          return;
        }
        toast(intl.formatMessage({ id: "visualWorkflow.versions.restored" }));
        setViewing(null);
        onRestored();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.warn("[SavedWorkflowVersions] Restore failed", { error: message });
        toast(intl.formatMessage({ id: "visualWorkflow.versions.restoreFailed" }, { reason: message }));
      } finally {
        setBusyId(null);
      }
    },
    [agentService, currentSha256, intl, name, onRestored, target],
  );

  return (
    <section data-testid={TID_VISUAL_WORKFLOW_VERSIONS} className="flex flex-col gap-3">
      <p className="text-ui-sm text-foreground-subtle">{intl.formatMessage({ id: "visualWorkflow.versions.note" })}</p>
      {load.status === "loading" ? (
        <div className="flex h-24 items-center justify-center">
          <Spinner className="size-5" />
        </div>
      ) : load.status === "failed" ? (
        <p className="text-ui-base text-destructive">
          {intl.formatMessage({ id: "visualWorkflow.versions.loadFailed" }, { reason: load.reason })}
        </p>
      ) : load.versions.length === 0 ? (
        <p className="text-ui-base text-foreground-subtle">{intl.formatMessage({ id: "visualWorkflow.versions.empty" })}</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {load.versions.map((version) => (
            <li
              key={version.id}
              data-version-id={version.id}
              className="flex items-center justify-between gap-2 rounded-md border border-border p-2"
            >
              <div className="flex min-w-0 flex-1 flex-col">
                <span className="text-ui-base">{new Date(version.savedAt).toLocaleString()}</span>
                <span className="truncate text-ui-sm text-foreground-subtle">
                  {version.description} · {version.sha256.slice(0, 12)}
                </span>
              </div>
              <div className="flex shrink-0 gap-2">
                <Button type="button" variant="ghost" size="sm" disabled={busyId !== null} onClick={() => void view(version.id)}>
                  {intl.formatMessage({ id: "visualWorkflow.versions.view" })}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={busyId !== null || currentSha256 === undefined}
                  onClick={() => void restore(version.id)}
                >
                  {intl.formatMessage({ id: "visualWorkflow.versions.restore" })}
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {viewing !== null ? (
        <div className="max-h-[360px] overflow-auto rounded-lg border border-border">
          <CodeBlock code={viewing.script} language="typescript" />
        </div>
      ) : null}
    </section>
  );
}
