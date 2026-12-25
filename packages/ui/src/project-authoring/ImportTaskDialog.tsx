// Import task (specs/task-bundles.md): read a task bundle, a Claude Code session or a Codex session
// the user chose, preview it, and create a new task in a chosen local project. The file is converted
// here for the preview only; the Local Host validates the bundle again before it creates the task.
import { useMemo, useRef, useState } from "react";
import { ClaudeDataExportPreview } from "./ClaudeDataExportPreview.js";
import { useClaudeDataExportImport } from "./useClaudeDataExportImport.js";
import { FileInput, LoaderIcon } from "lucide-react";
import { TASK_BUNDLE_MAX_FILE_BYTES } from "@orvlet/shared/task-bundle";
import { summarizeTaskBundle } from "@orvlet/shared/task-bundle-import";
import {
  readTaskImportFile,
  type TaskImportFileResult,
} from "@orvlet/shared/task-bundle-converters";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { Label } from "@/components/ui/label.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { toast } from "@/components/ui/toast.js";
import { useOrvletTaskService } from "@/hooks/useOrvletTaskService.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { readLocalFileText } from "@/lib/readLocalFileText.js";
import { logger } from "@/logger.js";
import {
  errorText,
  isLocalAuthoringTarget,
  type ProjectAuthoringTarget,
} from "@/project-authoring/projectAuthoringRequests.js";
import { useTabStore } from "@/store/TabStoreProvider.js";

const FORMAT_LABEL: Record<Extract<TaskImportFileResult, { ok: true }>["format"], string> = {
  "orvlet-task": "Orvlet task bundle",
  "claude-code": "Claude Code session",
  codex: "Codex session",
  cursor: "Cursor conversation export",
};

function targetKey(target: ProjectAuthoringTarget): string {
  return target.workspaceIdentity?.trim() || target.workspacePath;
}

function baseName(path: string): string {
  return path.split(/[\\/]/u).filter(Boolean).at(-1) ?? path;
}

export function ImportTaskDialog({
  target,
  onClose,
  onImported,
}: {
  target: ProjectAuthoringTarget;
  onClose: () => void;
  onImported: (target: ProjectAuthoringTarget, taskId: string) => void;
}) {
  const platform = usePlatform();
  const baseServices = useOptionalBaseWorkspaceServices();
  const files = baseServices?.fileService ?? null;
  const modelSelection = baseServices?.modelSelectionService ?? null;
  const openTabs = useTabStore((state) => state.tabs);
  const projects = useMemo(() => {
    const list: ProjectAuthoringTarget[] = [target];
    for (const tab of openTabs) {
      if (tab.kind !== "workspace") continue;
      const candidate = {
        workspacePath: tab.workspacePath,
        ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
      };
      if (!isLocalAuthoringTarget({ ...candidate, remoteSessionId: tab.remoteSessionId ?? null }))
        continue;
      if (!list.some((entry) => targetKey(entry) === targetKey(candidate))) list.push(candidate);
    }
    return list;
  }, [openTabs, target]);
  const [projectKey, setProjectKey] = useState(targetKey(target));
  const project = projects.find((entry) => targetKey(entry) === projectKey) ?? target;
  const taskService = useOrvletTaskService(
    project.workspacePath,
    undefined,
    project.workspaceIdentity,
  );
  const [fileName, setFileName] = useState<string | null>(null);
  const [result, setResult] = useState<TaskImportFileResult | null>(null);
  const [fileBusy, setBusy] = useState(false);
  const operation = useRef(false);
  const zip = useClaudeDataExportImport(taskService, project);
  const busy = fileBusy || zip.busy;
  const [error, setError] = useState<string | null>(null);

  const chooseFile = async () => {
    if (operation.current || zip.busy) return;
    operation.current = true;
    setBusy(true);
    setError(null);
    if (!files) {
      setError("Importing needs the local Host's file access.");
      operation.current = false;
      setBusy(false);
      return;
    }
    try {
      const path = await platform.selectFile();
      if (!path) return;
      zip.clear();
      setResult(null);
      setFileName(baseName(path));
      if (/\.zip$/iu.test(path)) {
        await zip.inspect(path);
        return;
      }
      const text = await readLocalFileText(files, path, TASK_BUNDLE_MAX_FILE_BYTES);
      setFileName(baseName(path));
      setResult(readTaskImportFile(text));
    } catch (readError) {
      setResult(null);
      setError(errorText(readError));
    } finally {
      operation.current = false;
      setBusy(false);
    }
  };

  const importTask = async () => {
    if (operation.current || zip.busy || !result?.ok || !fileName) return;
    operation.current = true;
    setBusy(true);
    setError(null);
    try {
      // The window's default model for new tasks; the file's recorded model is never used.
      const view = await modelSelection?.getView().catch(() => null);
      const model = view?.preferredSelection ?? undefined;
      const meta = await taskService.importTaskBundle({
        ...(model ? { model } : {}),
        workspacePath: project.workspacePath,
        ...(project.workspaceIdentity ? { workspaceIdentity: project.workspaceIdentity } : {}),
        bundle: result.bundle,
        fileName,
      });
      toast(`Imported "${meta.title ?? result.bundle.title}". Nothing was run.`);
      onImported(project, meta.taskId);
      onClose();
    } catch (importError) {
      logger.warn("[import-task] import failed", { error: importError });
      setError(errorText(importError));
    } finally {
      operation.current = false;
      setBusy(false);
    }
  };

  const summary = result?.ok ? summarizeTaskBundle(result.bundle) : null;
  const settings = summary
    ? Object.entries(summary.settings).filter(([, value]) => Boolean(value))
    : [];

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="max-w-lg gap-4" data-testid="import-task-dialog">
        <DialogHeader>
          <DialogTitle>Import task</DialogTitle>
          <DialogDescription>
            Import an Orvlet task bundle, a Claude Code session (.jsonl), a Codex session (.jsonl),
            or selected conversations from a Claude export (.zip). The messages are a record:
            nothing in them runs, and no approval or setting comes from the file.
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3">
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => void chooseFile()}
              data-testid="import-task-choose"
            >
              <FileInput className="size-4" />
              Choose file…
            </Button>
            <span className="min-w-0 truncate text-ui-base text-foreground-subtle">
              {fileName ?? "No file chosen"}
            </span>
          </div>
          {result && !result.ok ? (
            <p className="text-ui-base text-destructive">{result.error}</p>
          ) : null}
          {result?.ok && summary ? (
            <div
              className="rounded-md border border-border bg-card p-3 text-ui-base"
              data-testid="import-task-preview"
            >
              <p className="font-medium text-foreground">{summary.title || "Untitled task"}</p>
              <p className="text-foreground-subtle">
                {FORMAT_LABEL[result.format]} · {summary.messages} messages · {summary.toolCalls}{" "}
                tool calls · {summary.filesChanged} files changed
              </p>
              <p className="text-foreground-subtle">
                Values redacted (keys, tokens, home-folder paths): {summary.redactions}
              </p>
              {settings.length > 0 ? (
                <p className="text-foreground-subtle">
                  Recorded settings (not applied):{" "}
                  {settings.map(([key, value]) => `${key} ${value}`).join(", ")}
                </p>
              ) : null}
              {result.warnings.map((warning) => (
                <p key={warning} className="text-warning">
                  {warning}
                </p>
              ))}
            </div>
          ) : null}
          {zip.inspection ? (
            <ClaudeDataExportPreview
              key={zip.inspection.token}
              inspection={zip.inspection}
              results={zip.results}
              busy={busy}
              onImport={(ids) =>
                void zip.commit(
                  ids,
                  async () =>
                    (await modelSelection?.getView().catch(() => null))?.preferredSelection ??
                    undefined,
                )
              }
              onOpen={(taskId) => {
                onImported(project, taskId);
                onClose();
              }}
            />
          ) : null}
          {zip.error ? <p className="text-ui-base text-destructive">{zip.error}</p> : null}
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="import-task-project">Project</Label>
            <Select
              disabled={busy}
              value={projectKey}
              onValueChange={(key) => {
                zip.clear();
                setProjectKey(key);
              }}
            >
              <SelectTrigger id="import-task-project" data-testid="import-task-project">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {projects.map((entry) => (
                  <SelectItem key={targetKey(entry)} value={targetKey(entry)}>
                    {baseName(entry.workspacePath)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          {error ? <p className="text-ui-base text-destructive">{error}</p> : null}
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          {!zip.inspection ? (
            <Button
              type="button"
              disabled={busy || !result?.ok}
              onClick={() => void importTask()}
              data-testid="import-task-submit"
            >
              {busy ? <LoaderIcon className="animate-spin" /> : null}
              Import
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
