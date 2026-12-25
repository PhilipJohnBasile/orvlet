/* eslint-disable max-lines -- Deliverables dialog and gallery: each section stays beside its data path. */
/**
 * Deliverables of the open task and the gallery of every task's outputs in the project
 * (specs/present-deliverables.md). Data comes from the host that owns the workspace
 * (`ITaskOutputService`); files open as artifacts or in the preview, links in the browser.
 */
import {
  FileIcon,
  FileTextIcon,
  FolderDownIcon,
  ImageIcon,
  LinkIcon,
  SparklesIcon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import type { IPlatformService } from "@orvlet/shared";
import { useSettings } from "@/hooks/useSettingService.js";
import type {
  IFileService,
  ITaskOutputService,
  TaskOutput,
  TaskOutputSearchResult,
  TaskOutputsRecord,
} from "@orvlet/services";
import { useArtifactOpener } from "@/artifacts/ArtifactOpenerContext.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { toast } from "@/components/ui/toast.js";
import type { CodeViewerSource } from "@/lib/codeViewer.js";
import { requestOpenTaskForApproval } from "@/lib/waitingApprovals.js";
import { logger } from "@/logger.js";
import type { TaskOutputsScope } from "./taskOutputsRequests.js";
import { TaskImageCanvas } from "@/image-canvas/TaskImageCanvas.js";
import { TaskScratchSection } from "./TaskScratchSection.js";
import {
  GALLERY_FILTERS,
  absoluteOutputPath,
  galleryFilterKinds,
  groupOutputsByKind,
  isImageOutput,
  outputOpenTarget,
  type GalleryFilter,
} from "./taskOutputsView.js";

const THUMBNAIL_MAX_BYTES = 2 * 1024 * 1024;

function kindIcon(output: TaskOutput): ReactNode {
  const className = "size-4 shrink-0 text-foreground-subtlest";
  if (output.kind === "link") return <LinkIcon aria-hidden="true" className={className} />;
  if (isImageOutput(output)) return <ImageIcon aria-hidden="true" className={className} />;
  if (output.kind === "artifact") return <SparklesIcon aria-hidden="true" className={className} />;
  if (output.kind === "document" || output.kind === "report") {
    return <FileTextIcon aria-hidden="true" className={className} />;
  }
  return <FileIcon aria-hidden="true" className={className} />;
}

function Thumbnail(props: { fileService: IFileService | undefined; path: string }) {
  const { fileService, path } = props;
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    setSrc(null);
    if (!fileService) return;
    void fileService
      .readMediaPreview({ path, maxBytes: THUMBNAIL_MAX_BYTES })
      .then((preview) => {
        if (!cancelled && preview.dataBase64 && preview.mediaType.startsWith("image/")) {
          setSrc(`data:${preview.mediaType};base64,${preview.dataBase64}`);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [fileService, path]);
  if (!src) return null;
  return <img src={src} alt="" className="h-24 w-full rounded object-cover" loading="lazy" />;
}

export interface TaskOutputsDialogProps {
  open: boolean;
  scope: TaskOutputsScope;
  onScopeChange: (scope: TaskOutputsScope) => void;
  onOpenChange: (open: boolean) => void;
  taskId: string;
  workspacePath: string;
  workspaceIdentity?: string;
  isRemote: boolean;
  remoteSessionId?: string | null;
  service: ITaskOutputService | undefined;
  fileService: IFileService | undefined;
  platform: (Pick<IPlatformService, "selectDirectory" | "openInFileManager"> & Partial<Pick<IPlatformService, "ensureFilesFolder">>) | null;
  onOpenCodeViewer?: (source: CodeViewerSource) => void;
  onOpenBrowserUrl?: (url: string) => void;
}

export function TaskOutputsDialog(props: TaskOutputsDialogProps) {
  const { open, scope, taskId, workspacePath, workspaceIdentity, service, fileService, platform } =
    props;
  const { settings } = useSettings();
  const workspaceKey = workspaceIdentity?.trim() || workspacePath;
  const opener = useArtifactOpener();
  const [record, setRecord] = useState<TaskOutputsRecord | null>(null);
  const [results, setResults] = useState<TaskOutputSearchResult[]>([]);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<GalleryFilter>("all");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open || !service) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    const load =
      scope === "task"
        ? service.listTaskOutputs({ workspaceKey, taskId }).then((next) => {
            if (!cancelled) setRecord(next);
          })
        : service
            .searchOutputs({
              workspaceKey,
              ...(query.trim() ? { query: query.trim() } : {}),
              ...(galleryFilterKinds(filter) ? { kinds: galleryFilterKinds(filter) } : {}),
              limit: 200,
            })
            .then((next) => {
              if (!cancelled) setResults(next);
            });
    void load
      .catch((reason: unknown) => {
        if (!cancelled) setError(reason instanceof Error ? reason.message : String(reason));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [filter, open, query, scope, service, taskId, workspaceKey]);

  const confirm = useConfirmDialog();
  const openOutput = useCallback(
    async (output: TaskOutput) => {
      const target = outputOpenTarget(output, workspacePath);
      if (!target) return;
      if (target.type !== "link" && target.outsideWorkspace) {
        const approved = await confirm({
          title: "Open a file outside this project?",
          description: `This output points to ${target.path}, which is not inside this project.`,
          confirmLabel: "Open",
        });
        if (!approved) return;
      }
      if (target.type === "artifact" && opener?.available) {
        opener.open({ kind: "file", path: target.path, title: target.title }, { taskId });
      } else if (target.type === "link") {
        props.onOpenBrowserUrl?.(target.url);
      } else {
        props.onOpenCodeViewer?.({ type: "file", title: target.title, path: target.path });
      }
      props.onOpenChange(false);
    },
    [confirm, opener, props, taskId, workspacePath],
  );

  const saveToFolder = useCallback(async () => {
    if (!service || !platform) return;
    const destination = await platform.selectDirectory();
    if (!destination) return;
    setSaving(true);
    try {
      const result = await service.saveTaskOutputsToFolder({
        workspaceKey,
        taskId,
        workspacePath,
        destination,
      });
      const skipped = result.skipped.length ? `, ${result.skipped.length} skipped` : "";
      toast(
        `Saved ${result.copied.length} ${result.copied.length === 1 ? "file" : "files"}${skipped}`,
        {
          actionLabel: "Reveal in Finder",
          onAction: () => void platform.openInFileManager(result.folder),
        },
      );
    } catch (reason) {
      logger.warn("[task-outputs] save to folder failed", reason);
      toast(reason instanceof Error ? reason.message : "Could not save the outputs", {
        variant: "warning",
      });
    } finally {
      setSaving(false);
    }
  }, [platform, service, taskId, workspaceKey, workspacePath]);

  // specs/files-folder.md (row 2517): the chosen Files folder, without a picker on every save.
  // The host creates it when missing; the setting's empty value means the default folder.
  const saveToFilesFolder = useCallback(async () => {
    if (!service || !platform) return;
    const destination = await platform.ensureFilesFolder?.(settings?.filesFolder ?? "");
    if (!destination) {
      toast("The Files folder is unavailable in this window", { variant: "warning" });
      return;
    }
    setSaving(true);
    try {
      const result = await service.saveTaskOutputsToFolder({
        workspaceKey,
        taskId,
        workspacePath,
        destination,
      });
      const skipped = result.skipped.length ? `, ${result.skipped.length} skipped` : "";
      toast(`Saved ${result.copied.length} ${result.copied.length === 1 ? "file" : "files"} to the Files folder${skipped}`, {
        actionLabel: "Reveal in Finder",
        onAction: () => void platform.openInFileManager(result.folder),
      });
    } catch (reason) {
      logger.warn("[task-outputs] save to the Files folder failed", reason);
      toast(reason instanceof Error ? reason.message : "Could not save the outputs", {
        variant: "warning",
      });
    } finally {
      setSaving(false);
    }
  }, [platform, service, settings?.filesFolder, taskId, workspaceKey, workspacePath]);

  const groups = useMemo(() => groupOutputsByKind(record?.outputs ?? []), [record]);
  const canSave =
    scope === "task" && !props.isRemote && Boolean(platform) && (record?.outputs.length ?? 0) > 0;

  const renderRow = (output: TaskOutput, taskTitle?: string) => {
    const target = outputOpenTarget(output, workspacePath);
    const detail = output.path ?? output.url;
    return (
      <button
        type="button"
        disabled={!target}
        data-testid="task-output-open"
        className="flex w-full min-w-0 flex-col gap-1 rounded-md border border-border p-2 text-left hover:bg-hover disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={() => void openOutput(output)}
      >
        {scope === "all" &&
        output.path &&
        isImageOutput(output) &&
        !(target && target.type !== "link" && target.outsideWorkspace) ? (
          <Thumbnail
            fileService={fileService}
            path={absoluteOutputPath(workspacePath, output.path)}
          />
        ) : null}
        <span className="flex min-w-0 items-center gap-1.5">
          {kindIcon(output)}
          <span className="min-w-0 truncate text-ui-sm font-medium text-foreground">
            {output.title}
          </span>
          {output.action ? (
            <span className="shrink-0 rounded bg-tag px-1 text-ui-xs text-foreground-subtle">
              {output.action}
            </span>
          ) : null}
          {target && target.type !== "link" && target.outsideWorkspace ? (
            <span
              className="shrink-0 rounded bg-tag px-1 text-ui-xs text-warning"
              data-testid="task-output-outside"
            >
              Outside the project
            </span>
          ) : null}
        </span>
        {detail ? (
          <span className="min-w-0 truncate text-ui-xs text-foreground-subtlest">{detail}</span>
        ) : null}
        {output.description ? (
          <span className="line-clamp-2 text-ui-xs text-foreground-subtle">
            {output.description}
          </span>
        ) : null}
        {taskTitle !== undefined ? (
          <span className="min-w-0 truncate text-ui-xs text-foreground-subtlest">
            {taskTitle || "Untitled task"} · {new Date(output.createdAt).toLocaleDateString()}
          </span>
        ) : null}
      </button>
    );
  };

  return (
    <Dialog open={open} onOpenChange={(next) => (saving ? undefined : props.onOpenChange(next))}>
      <DialogContent data-testid="task-outputs-dialog" className="sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>{scope === "task" ? "Deliverables" : "Artifacts gallery"}</DialogTitle>
          <DialogDescription>
            {scope === "task"
              ? "What this task produced: presented deliverables, artifacts, images and documents."
              : "Outputs of every task in this project."}
          </DialogDescription>
        </DialogHeader>
        <div
          className="flex flex-wrap items-center gap-2"
          role="toolbar"
          aria-label="Deliverables view"
        >
          <Button
            size="xs"
            variant={scope === "task" ? "secondary" : "ghost"}
            aria-pressed={scope === "task"}
            onClick={() => props.onScopeChange("task")}
          >
            This task
          </Button>
          <Button
            size="xs"
            variant={scope === "all" ? "secondary" : "ghost"}
            aria-pressed={scope === "all"}
            data-testid="task-outputs-all-tasks"
            onClick={() => props.onScopeChange("all")}
          >
            All tasks
          </Button>
          {scope === "task" && record ? (
            <TaskImageCanvas outputs={record.outputs} fileService={fileService} {...{ taskId, workspacePath, workspaceIdentity }} remoteSessionId={props.remoteSessionId} />
          ) : null}
          {canSave ? (
            <div className="ml-auto flex items-center gap-1">
              <Button
                size="xs"
                variant="outline"
                disabled={saving}
                data-testid="task-outputs-save-files-folder"
                onClick={() => void saveToFilesFolder()}
              >
                <FolderDownIcon className="size-3.5" />
                Save to Files folder
              </Button>
              <Button
                size="xs"
                variant="outline"
                disabled={saving}
                data-testid="task-outputs-save-folder"
                onClick={() => void saveToFolder()}
              >
                <FolderDownIcon className="size-3.5" />
                Save to folder…
              </Button>
            </div>
          ) : null}
        </div>
        {scope === "all" ? (
          <div className="flex flex-col gap-2">
            <Input
              aria-label="Search outputs"
              placeholder="Search by name, path, link or task"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
            <div className="flex flex-wrap gap-1" role="group" aria-label="Filter by kind">
              {GALLERY_FILTERS.map((item) => (
                <Button
                  key={item.id}
                  size="xs"
                  variant={filter === item.id ? "secondary" : "ghost"}
                  aria-pressed={filter === item.id}
                  onClick={() => setFilter(item.id)}
                >
                  {item.label}
                </Button>
              ))}
            </div>
          </div>
        ) : null}
        <div className="max-h-[60vh] overflow-auto">
          {!service ? (
            <p className="text-ui-sm text-foreground-subtle">
              This project's host does not keep task outputs.
            </p>
          ) : error ? (
            <p className="text-ui-sm text-foreground-subtle">{error}</p>
          ) : scope === "task" ? (
            <div className="flex flex-col gap-3">
            {groups.length === 0 ? (
              <p className="text-ui-sm text-foreground-subtle">
                {loading ? "Loading…" : "Nothing yet. Outputs appear when a turn ends."}
              </p>
            ) : (
              <div className="flex flex-col gap-3">
                {groups.map((group) => (
                  <section key={group.kind} aria-label={group.label}>
                    <h3 className="mb-1 text-ui-xs font-medium text-foreground-subtle">
                      {group.label}
                    </h3>
                    <ul className="flex flex-col gap-1">
                      {group.outputs.map((output) => (
                        <li key={output.id}>{renderRow(output)}</li>
                      ))}
                    </ul>
                  </section>
                ))}
              </div>
            )}
            {service.listTaskScratch ? (
              <TaskScratchSection
                service={service}
                workspaceKey={workspaceKey}
                workspacePath={workspacePath}
                taskId={taskId}
                readOnly={false}
              />
            ) : null}
            </div>
          ) : results.length === 0 ? (
            <p className="text-ui-sm text-foreground-subtle">
              {loading ? "Loading…" : "No outputs match."}
            </p>
          ) : (
            <ul className="grid grid-cols-2 gap-2 sm:grid-cols-3" aria-label="Outputs">
              {results.map((output) => (
                <li key={`${output.taskId}:${output.id}`} className="flex flex-col gap-1">
                  {renderRow(output, output.taskTitle)}
                  {output.taskId !== taskId ? (
                    <Button
                      size="xs"
                      variant="ghost"
                      onClick={() => {
                        requestOpenTaskForApproval({
                          taskId: output.taskId,
                          workspacePath,
                          ...(workspaceIdentity ? { workspaceIdentity } : {}),
                        });
                        props.onOpenChange(false);
                      }}
                    >
                      Open task
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
