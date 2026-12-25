import { useEffect, useState, type ReactNode } from "react";
import { ArrowUpRight, ChevronRight, CircleCheck, Cloud, FileText, Folder, GitCompareArrows, LoaderCircle, Plus, Users } from "lucide-react";
import type { OrvletTaskChangeSummary } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover.js";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { ImagePreviewDialog } from "@/components/ai-elements/image-preview-dialog.js";
import { toast } from "@/components/ui/toast.js";
import { WorkspaceContextPath } from "@/WorkspaceHeaderSections/WorkspaceContextPath.js";
import { requestTaskWorkbenchAction } from "./taskWorkbenchActions.js";
import { summarizeTaskContextWorkers, taskContextScopeKey, type TaskContextChangeTotals, type TaskContextScope, type TaskContextSource } from "./taskContextModel.js";
import { toWorkspaceRelativePath } from "@/lib/taskChangeSummary.js";
import { useTaskContextData } from "./useTaskContextData.js";
import type { TaskContextQuery } from "./useTaskContextQueries.js";
import { TaskContextSourceTile, type TaskContextSourcePreview } from "./TaskContextSources.js";

export interface TaskContextPopoverProps extends TaskContextScope {
  projectName: string;
  changeSummary?: OrvletTaskChangeSummary | null;
  changesKnown?: boolean;
  readOnlyReason?: string;
  children: ReactNode;
}

function QueryNotice({ query, subject }: { query: TaskContextQuery<unknown>; subject: string }) {
  if (query.status === "ready") return null;
  return <p role={query.status === "error" ? "alert" : "status"} className="text-ui-sm text-foreground-subtlest">
    {query.status === "loading" ? `Loading ${subject}…` : query.status === "error" ? `Could not load ${subject}. Close and reopen to retry.` : `${subject[0]!.toUpperCase()}${subject.slice(1)} unavailable.`}
  </p>;
}

function SectionTitle({ title, icon, action }: { title: string; icon: ReactNode; action?: ReactNode }) {
  return <div className="flex min-w-0 items-center justify-between gap-2"><h3 className="flex min-w-0 items-center gap-2 text-ui-base font-medium">{icon}{title}</h3>{action}</div>;
}

export function TaskContextPopover(props: TaskContextPopoverProps) {
  const [open, setOpen] = useState(false);
  const [sourcesOpen, setSourcesOpen] = useState(false);
  const [sourceLimit, setSourceLimit] = useState(24);
  const [preview, setPreview] = useState<{ scopeKey: string; value: TaskContextSourcePreview } | null>(null);
  const scopeKey = taskContextScopeKey(props);
  const currentPreview = preview?.scopeKey === scopeKey ? preview.value : null;
  const data = useTaskContextData(props, open || sourcesOpen || Boolean(currentPreview));
  useEffect(() => { setSourcesOpen(false); setPreview(null); setSourceLimit(24); }, [scopeKey]);
  useEffect(() => () => { if (preview?.value.blob) URL.revokeObjectURL(preview.value.src); }, [preview]);
  const perform = (action: "attach" | "review" | "subagents" | "outputs") => {
    if (!props.sessionId) return;
    const handled = requestTaskWorkbenchAction(action, { sessionId: props.sessionId, workspacePath: props.workspacePath, workspaceIdentity: props.workspaceIdentity, remoteSessionId: props.remoteSessionId });
    if (handled) setOpen(false);
    else toast("Open this task to use that action.");
  };
  const attachSource = (source: TaskContextSource) => {
    if (!props.sessionId) return;
    const handled = requestTaskWorkbenchAction("attach-source", { sessionId: props.sessionId, workspacePath: props.workspacePath, workspaceIdentity: props.workspaceIdentity, remoteSessionId: props.remoteSessionId }, undefined, {
      ref: source.ref,
      fileName: source.fileName,
      mime: source.mime,
      bytes: source.bytes,
      ...(source.previewRef ? { previewRef: source.previewRef } : {}),
    });
    if (handled) { setOpen(false); setSourcesOpen(false); }
    else toast("Open this task to attach a source to your next message.");
  };
  const workers = data.workers.status === "ready" ? data.workers.value : null;
  const running = data.snapshot?.subagents?.running ?? workers?.running ?? [];
  const workerSummary = summarizeTaskContextWorkers(running, workers?.ended.items ?? [], data.snapshot?.subagents?.endedTotal ?? workers?.ended.total ?? 0);
  const outputs = data.outputs.status === "ready" ? data.outputs.value : [];
  const sourcesReady = Boolean(data.snapshot);
  const addSource = <Button variant="ghost" size="icon-sm" aria-label="Add source attachment" disabled={!props.sessionId || Boolean(props.readOnlyReason)} title={props.readOnlyReason ?? "Attach files to your next message"} onClick={() => perform("attach")}><Plus className="size-3.5" /></Button>;
  const sourceTiles = (limit: number) => data.sources.slice(0, limit).map((source) => <TaskContextSourceTile key={`${scopeKey}:${source.ref}`} source={source} sessionId={props.sessionId!} readAttachment={data.readAttachment} onPreview={(value) => setPreview({ scopeKey, value: { ...value, src: value.blob ? URL.createObjectURL(value.blob) : value.src } })} onAttach={attachSource} attachDisabledReason={props.readOnlyReason ?? (props.sessionId ? undefined : "Start a task to attach sources")} />);
  const workspaceUnavailable = data.workspaceAvailability === "unavailable";
  const derivedChanges: TaskContextChangeTotals | null = data.changes.status === "ready" && data.changes.value.fileCount > 0 ? data.changes.value : null;
  const metaChanges: TaskContextChangeTotals | null = props.changeSummary && props.changeSummary.files.length > 0
    ? { fileCount: props.changeSummary.fileCount || props.changeSummary.files.length, added: props.changeSummary.added, removed: props.changeSummary.removed, files: props.changeSummary.files.map((file) => ({ path: file.path, added: file.added, removed: file.removed })) }
    : null;
  const effectiveChanges = derivedChanges ?? metaChanges;
  return <>
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{props.children}</PopoverTrigger>
      <PopoverContent align="start" className="w-80 max-w-[calc(100vw-1.5rem)] max-h-[min(38rem,var(--radix-popover-content-available-height))] gap-0 overflow-y-auto p-0" aria-label="Task context" data-testid="task-context-popover">
        <div className="flex min-w-0 items-start gap-2.5 p-4">
          {props.remoteSessionId || props.workspaceIdentity?.startsWith("ssh:") ? <Cloud className="mt-0.5 size-4 shrink-0 text-foreground-subtle" /> : <Folder className="mt-0.5 size-4 shrink-0 text-foreground-subtle" />}
          <div className="min-w-0"><h2 className="break-words text-ui-base font-semibold">{props.projectName}</h2><WorkspaceContextPath workspacePath={props.workspacePath} workspaceIdentity={props.workspaceIdentity} remoteSessionId={props.remoteSessionId} /></div>
        </div>
        {workspaceUnavailable ? <p role="alert" className="border-t border-border/50 px-4 py-2 text-ui-sm text-foreground-subtle">Workspace unavailable: the workspace folder is missing or cannot be reached. Data below may be out of date.</p> : null}
        <section className="flex flex-col gap-2 border-t border-border/50 px-4 py-3">
          <SectionTitle title="Changes" icon={<GitCompareArrows className="size-4 text-foreground-subtle" />} action={<Button variant="ghost" size="icon-sm" aria-label="Open Git changes" title="Open Git changes for this worktree" disabled={!props.sessionId} onClick={() => perform("review")}><ChevronRight className="size-4" /></Button>} />
          {effectiveChanges ? <>
            <div className="flex flex-wrap items-center gap-2 pl-6 text-ui-sm"><span className="text-foreground-subtle">{effectiveChanges.fileCount} {effectiveChanges.fileCount === 1 ? "file" : "files"}</span><span className="text-diff-added tabular-nums">+{effectiveChanges.added}</span><span className="text-diff-removed tabular-nums">−{effectiveChanges.removed}</span></div>
            {effectiveChanges.files.slice(0, 3).map((file) => <p key={file.path} className="truncate pl-6 text-ui-xs text-foreground-subtlest" title={file.path}>{toWorkspaceRelativePath(props.workspacePath, file.path)}</p>)}
            {effectiveChanges.files.length > 3 ? <p className="pl-6 text-ui-xs text-foreground-subtlest">and {effectiveChanges.files.length - 3} more</p> : null}
          </> : workspaceUnavailable ? <p role="alert" className="pl-6 text-ui-sm text-foreground-subtlest">Task changes unavailable while the workspace is missing.</p>
            : data.changes.status === "loading" ? <p role="status" className="pl-6 text-ui-sm text-foreground-subtlest">Loading recorded changes…</p>
            : data.changes.status === "error" ? <p role="alert" className="pl-6 text-ui-sm text-foreground-subtlest">Could not load recorded changes. Close and reopen to retry.</p>
            : <p className="pl-6 text-ui-sm text-foreground-subtlest">{props.changesKnown ? "No recorded task changes" : "Task change totals unavailable"}</p>}
        </section>
        <section className="flex flex-col gap-2 border-t border-border/50 px-4 py-3">
          <SectionTitle title="Outputs" icon={<FileText className="size-4 text-foreground-subtle" />} action={<Button variant="ghost" size="icon-sm" aria-label="View task outputs" title="Open task outputs" disabled={!props.sessionId} onClick={() => perform("outputs")}><ArrowUpRight className="size-3.5" /></Button>} />
          <QueryNotice query={data.outputs} subject="outputs" />
          {data.outputs.status === "ready" && outputs.length === 0 ? <p className="text-ui-sm text-foreground-subtlest">No outputs yet</p> : null}
          {outputs.slice(0, 3).map((output) => <button key={output.id} type="button" className="flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left text-ui-sm hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={() => perform("outputs")}><FileText className="size-3.5 shrink-0 text-foreground-subtlest" /><span className="truncate">{output.title}</span></button>)}
          {outputs.length > 3 ? <button type="button" className="self-start rounded text-ui-sm text-foreground-subtle hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={() => perform("outputs")}>View all {outputs.length} outputs</button> : null}
        </section>
        <section className="flex flex-col gap-2 border-t border-border/50 px-4 py-3">
          <SectionTitle title="Subagents" icon={<Users className="size-4 text-foreground-subtle" />} action={<Button variant="ghost" size="icon-sm" aria-label="View all subagents" disabled={!props.sessionId} onClick={() => perform("subagents")}><ChevronRight className="size-4" /></Button>} />
          <QueryNotice query={data.workers} subject="subagents" />
          {workers ? <>
            <div className="flex flex-wrap gap-x-3 gap-y-1 text-ui-sm text-foreground-subtle">
              {workerSummary.working > 0 ? <span className="inline-flex items-center gap-1"><LoaderCircle className="size-3 animate-spin" />{workerSummary.working} working</span> : null}
              {workerSummary.waiting > 0 ? <span>{workerSummary.waiting} waiting</span> : null}
              {workerSummary.hasMore ? <span>{workerSummary.ended} ended</span> : <>
                {workerSummary.done > 0 ? <span className="inline-flex items-center gap-1"><CircleCheck className="size-3" />{workerSummary.done} done</span> : null}
                {workerSummary.failed > 0 ? <span>{workerSummary.failed} failed</span> : null}
                {workerSummary.cancelled > 0 ? <span>{workerSummary.cancelled} cancelled</span> : null}
                {workerSummary.lost > 0 ? <span>{workerSummary.lost} disconnected</span> : null}
              </>}
              {running.length === 0 && workerSummary.ended === 0 ? <span>No subagents yet</span> : null}
            </div>
            {[...running, ...workers.ended.items].slice(0, 3).map((worker) => <button key={worker.childSessionId} type="button" className="flex min-w-0 items-center gap-2 rounded-md px-2 py-1 text-left text-ui-sm hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={() => perform("subagents")}><span className="min-w-0 flex-1 truncate">{worker.title}</span><span className="text-ui-xs text-foreground-subtlest">{worker.status === "success" ? "Done" : worker.status === "running" ? "Working" : worker.status}</span></button>)}
          </> : null}
        </section>
        <section className="flex flex-col gap-2 border-t border-border/50 px-4 py-3">
          <SectionTitle title="Sources" icon={<Folder className="size-4 text-foreground-subtle" />} action={addSource} />
          {sourcesReady && data.projectionError ? <p role="alert" className="text-ui-sm text-foreground-subtlest">Source attachments may be out of date. Close and reopen to retry.</p> : null}
          {!sourcesReady ? <p role="status" className="text-ui-sm text-foreground-subtlest">{data.projectionError ? "Could not load source attachments." : data.projectionStatus === "waiting" ? "Waiting for this workspace to reconnect…" : !props.sessionId ? "Start a task to add sources" : "Loading source attachments…"}</p> : <>
            {data.sources.length === 0 ? <p className="text-ui-sm text-foreground-subtlest">{data.sourcesPartial ? "No attachments in the loaded conversation" : "No source attachments yet"}</p> : <div className="grid grid-cols-3 gap-2">{sourceTiles(3)}</div>}
            {data.sourcesPartial ? <p className="text-ui-xs text-foreground-subtlest">From the loaded conversation</p> : null}
            {data.sources.length > 0 ? <button type="button" className="self-start rounded text-ui-sm text-foreground-subtle hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={() => setSourcesOpen(true)}>View all {data.sources.length} {data.sourcesPartial ? "loaded sources" : "sources"}</button> : null}
          </>}
        </section>
      </PopoverContent>
    </Popover>
    <Dialog open={sourcesOpen} onOpenChange={setSourcesOpen}>
      <DialogContent className="max-h-[80vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader><DialogTitle>Source attachments</DialogTitle><DialogDescription>{data.sourcesPartial ? "Attachments from the loaded part of this task. Older messages can contain more sources." : "Files attached to messages in this task."}</DialogDescription></DialogHeader>
        <div className="grid grid-cols-3 gap-3">{sourceTiles(sourceLimit)}</div>
        {data.sources.length > sourceLimit ? <Button variant="outline" onClick={() => setSourceLimit((value) => value + 24)}>Show more sources</Button> : null}
      </DialogContent>
    </Dialog>
    <ImagePreviewDialog open={Boolean(currentPreview)} onOpenChange={(next) => { if (!next) setPreview(null); }} initialIndex={0} items={currentPreview ? [{ src: currentPreview.src, filename: currentPreview.filename, alt: currentPreview.filename, mediaType: currentPreview.mediaType }] : []} />
  </>;
}
