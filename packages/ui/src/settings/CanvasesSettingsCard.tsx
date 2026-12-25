// Settings → Instructions & rules → Canvases (specs/canvases.md, row 2708): the living documents
// the agent and the user edit together. Lists the project's canvases and deletes one after a
// confirmation through the workspace file service (the host moves it to the trash).
import { useCallback, useEffect, useState } from "react";
import { PanelsTopLeftIcon, Trash2Icon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { joinFilePath } from "@/lib/path.js";
import { logger } from "@/logger.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import {
  CANVAS_FILE_SUFFIX,
  canvasRowsFromFiles,
  type CanvasCandidateFile,
  type CanvasRow,
} from "@/lib/canvases.js";

export function CanvasesSettingsCard(props: {
  workspacePath?: string | null;
  workspaceIdentity?: string;
}) {
  const { intl } = useOrvletIntl();
  const confirm = useConfirmDialog();
  const workspacePath = props.workspacePath?.trim() ?? "";
  const services = useWorkspaceServices(workspacePath, undefined, props.workspaceIdentity);
  const fileService = services.fileService;
  const [rows, setRows] = useState<CanvasRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    if (!workspacePath || !fileService) {
      setRows([]);
      return;
    }
    setError(null);
    try {
      const directory = joinFilePath(workspacePath, "canvases");
      let entries;
      try {
        entries = await fileService.readdir({ path: directory });
      } catch {
        setRows([]);
        return;
      }
      const found: CanvasCandidateFile[] = [];
      for (const entry of entries) {
        if (entry.type !== "file" || !entry.name.endsWith(CANVAS_FILE_SUFFIX)) continue;
        const read = await fileService.readWorkspaceTextFile({ workspaceRoot: workspacePath, path: entry.path });
        found.push({
          absolutePath: entry.path,
          path: `canvases/${entry.name}`,
          content: read.status === "ok" ? read.content : null,
        });
      }
      setRows(canvasRowsFromFiles(found));
    } catch (cause) {
      logger.warn("[canvases] listing failed", { error: cause instanceof Error ? cause.message : String(cause) });
      setRows([]);
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [fileService, workspacePath]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const remove = async (row: CanvasRow) => {
    if (!fileService?.deleteWorkspaceFile) {
      setError(intl.formatMessage({ id: "settings.canvases.deleteUnavailable" }));
      return;
    }
    const allowed = await confirm({
      title: intl.formatMessage({ id: "settings.canvases.deleteTitle" }, { title: row.title }),
      description: intl.formatMessage({ id: "settings.canvases.deleteDescription" }, { path: row.path }),
      confirmLabel: intl.formatMessage({ id: "settings.canvases.deleteConfirm" }),
    });
    if (!allowed) return;
    setBusy(true);
    try {
      const absolutePath = joinFilePath(workspacePath, row.path);
      const read = await fileService.readWorkspaceTextFile({ workspaceRoot: workspacePath, path: absolutePath });
      if (read.status !== "ok") {
        setError(intl.formatMessage({ id: "settings.canvases.deleteFailed" }));
        return;
      }
      const result = await fileService.deleteWorkspaceFile({
        workspaceRoot: workspacePath,
        path: absolutePath,
        expectedSha256: read.version.sha256,
      });
      if (result.status !== "deleted") {
        setError(result.message || intl.formatMessage({ id: "settings.canvases.deleteFailed" }));
        return;
      }
      setRows((current) => (current ? current.filter((entry) => entry.path !== row.path) : current));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsSubsection
      title={intl.formatMessage({ id: "settings.canvases.title" })}
      description={intl.formatMessage({ id: "settings.canvases.description" })}
    >
      {rows === null ? (
        <p className="text-ui-sm text-foreground-subtle" data-testid="canvases-loading">
          {intl.formatMessage({ id: "settings.canvases.loading" })}
        </p>
      ) : rows.length === 0 ? (
        <p className="text-ui-sm text-foreground-subtle" data-testid="canvases-empty">
          {intl.formatMessage({ id: "settings.canvases.empty" })}
        </p>
      ) : (
        <ul className="flex flex-col gap-2" data-testid="canvases-list">
          {rows.map((row) => (
            <li
              key={row.path}
              className="flex items-start justify-between gap-3 rounded border border-border px-2 py-1.5"
              data-testid="canvas-row"
              data-path={row.path}
            >
              <div className="flex min-w-0 items-start gap-2">
                <PanelsTopLeftIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-foreground-subtle" />
                <div className="min-w-0">
                  <p className="truncate text-ui-sm font-medium text-foreground" data-testid="canvas-row-title">
                    {row.title}
                  </p>
                  <p className="truncate text-ui-xs text-foreground-subtlest">
                    {row.path} · {intl.formatMessage({ id: "settings.canvases.tabs" }, { count: row.tabs })}
                  </p>
                </div>
              </div>
              <Button
                size="xs"
                variant="outline"
                disabled={busy}
                onClick={() => void remove(row)}
                data-testid="canvas-row-delete"
                aria-label={intl.formatMessage({ id: "settings.canvases.delete" }, { title: row.title })}
              >
                <Trash2Icon aria-hidden="true" className="size-3.5" />
              </Button>
            </li>
          ))}
        </ul>
      )}
      {error ? (
        <p role="alert" className="text-ui-sm text-destructive" data-testid="canvases-error">
          {error}
        </p>
      ) : null}
    </SettingsSubsection>
  );
}
