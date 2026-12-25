// Task and project hover cards (specs/sidebar-organization.md, "Hover cards"). Presentation only:
// they read the row, the live sessions index and, for a project, one Git summary when opened.
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type FocusEvent,
  type ReactElement,
} from "react";
import type { IServiceAccessor } from "@orvlet/services";
import type { OrvletTaskMeta } from "@orvlet/shared";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card.js";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from "@/components/ui/context-menu.js";
import { Button } from "@/components/ui/button.js";
import { useServices } from "@/hooks/useServices.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import {
  formatTaskUsage, hideTaskDetailsRow, isTaskDetailsRowVisible, TASK_DETAILS_ROW_LABELS, TASK_RELATION_LABEL, taskRelations,
  type TaskDetailsRow,
} from "@/lib/taskDetails.js";
import { normalizeAppearancePreferences } from "@orvlet/shared/appearance-preferences";
import { isRemoteWorkspaceIdentity } from "@orvlet/shared";
import { getPathLeaf } from "@/lib/path.js";
import { getTaskChangeSummary } from "@/lib/taskChangeSummary.js";
import { formatTaskRelativeTime } from "@/lib/taskListItemPresentation.js";
import { buildTaskWorkspaceKey } from "@/lib/taskQueryCache.js";
import { resolveTaskAttentionLevel } from "@/sidebar-tasks/taskAttention.js";
import { listLiveSessionsIndexes } from "@/v4/sessionsIndexRegistry.js";
import { isTaskListRowActive } from "@/v4/taskListRowActivity.js";

const HOVER_OPEN_DELAY_MS = 700;
const SIDEBAR_EDGE_GAP_PX = 8;

/**
 * Hover cards open beside the sidebar, never over it: the offset is measured from the trigger's
 * right edge to the sidebar panel's right edge when the card opens, so a short project label does
 * not put the card over its own row actions.
 */
function useSidebarEdgeSideOffset() {
  const triggerRef = useRef<HTMLElement | null>(null);
  const [sideOffset, setSideOffset] = useState(12);
  const handleOpenChange = useCallback((open: boolean) => {
    if (!open) return;
    const trigger = triggerRef.current;
    const panel = trigger?.closest<HTMLElement>("[data-workspace-sidebar-panel]");
    if (!trigger || !panel) return;
    const gap = panel.getBoundingClientRect().right - trigger.getBoundingClientRect().right;
    setSideOffset(Math.max(SIDEBAR_EDGE_GAP_PX, Math.round(gap) + SIDEBAR_EDGE_GAP_PX));
  }, []);
  const setTriggerRef = useCallback((node: HTMLElement | null) => {
    triggerRef.current = node;
  }, []);
  return { setTriggerRef, sideOffset, handleOpenChange };
}

// The cards are pointer previews (specs/sidebar-organization.md, "Hover cards"): keyboard focus on a
// row (for example after clicking it) must not open a card over the conversation. Preventing the
// trigger's focus event stops Radix from opening on focus; focus itself is unchanged.
const preventFocusOpen = (event: FocusEvent) => event.preventDefault();

export type TaskHoverStatus = "running" | "waiting" | "error" | "unread" | "done" | "idle";

export function resolveTaskHoverStatus(task: OrvletTaskMeta): TaskHoverStatus {
  const attention = resolveTaskAttentionLevel(task);
  if (attention === "waiting" || attention === "error") return attention;
  if (isTaskListRowActive(task)) return "running";
  if (attention === "unread") return "unread";
  return task.status === "completed" ? "done" : "idle";
}

function findLastAssistantPreview(task: OrvletTaskMeta): string | null {
  const key = buildTaskWorkspaceKey(task.workspacePath, task.workspaceIdentity);
  for (const index of listLiveSessionsIndexes()) {
    if (buildTaskWorkspaceKey(index.workspacePath, index.workspaceIdentity) !== key) continue;
    const preview = index.sessions.find((session) => session.sessionId === task.taskId)?.lastAssistantPreview;
    return preview?.trim() ? preview.trim().slice(0, 120) : null;
  }
  return null;
}

function findLiveSession(task: OrvletTaskMeta) {
  const key = buildTaskWorkspaceKey(task.workspacePath, task.workspaceIdentity);
  for (const index of listLiveSessionsIndexes()) {
    if (buildTaskWorkspaceKey(index.workspacePath, index.workspaceIdentity) !== key) continue;
    return { summary: index.sessions.find((session) => session.sessionId === task.taskId), sessions: index.sessions };
  }
  return { summary: undefined, sessions: [] as never[] };
}

/** The card stays open while one of its context menus is, so the menu is not unmounted under the pointer. */
const CardPinContext = createContext<(pinned: boolean) => void>(() => undefined);

/** One row of the card; right-click offers Hide this row and Reset rows (also in Settings → Appearance). */
function DetailsRow({ rowId, hidden, onHide, onReset, children }: { rowId: TaskDetailsRow; hidden: readonly TaskDetailsRow[]; onHide: (row: TaskDetailsRow) => void; onReset: () => void; children: ReactElement }) {
  const pin = useContext(CardPinContext);
  return (
    <ContextMenu onOpenChange={pin}>
      <ContextMenuTrigger asChild>
        <div className="contents" data-task-details-row={rowId}>{children}</div>
      </ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem onSelect={() => onHide(rowId)}>{`Hide ${TASK_DETAILS_ROW_LABELS[rowId].toLowerCase()}`}</ContextMenuItem>
        <ContextMenuItem disabled={hidden.length === 0} onSelect={onReset}>Reset rows</ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

function LocalServersRow({ onStopped }: { onStopped?: () => void }) {
  const { terminalService } = useServices();
  const [servers, setServers] = useState<Array<{ port: number; pid: number; process: string }> | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const load = useCallback(() => {
    void terminalService.listLocalServers().then((list) => setServers(list.servers), () => setServers([]));
  }, [terminalService]);
  useEffect(load, [load]);
  return (
    <>
      <dt className="text-foreground-subtle">{TASK_DETAILS_ROW_LABELS.servers}</dt>
      <dd className="min-w-0 space-y-1" data-testid="task-hover-servers">
        {servers === null ? "Loading…" : servers.length === 0 ? "None running" : servers.map((server) => (
          <div key={`${server.pid}:${server.port}`} className="flex items-center gap-2">
            <span className="min-w-0 truncate font-mono">{server.process} :{server.port}</span>
            <Button size="sm" variant="ghost" data-testid="task-hover-server-stop" onClick={() => {
              void terminalService.stopLocalServer({ pid: server.pid, port: server.port }).then((result) => { setMessage(result.message); setTimeout(load, 600); onStopped?.(); }, (error: unknown) => logger.warn("[task-details] stopping a local server failed", error));
            }}>Stop</Button>
          </div>
        ))}
        {message ? <div role="status" className="text-foreground-subtle">{message}</div> : null}
      </dd>
    </>
  );
}

function Row({ label, value, mono = false }: { label: string; value: string; mono?: boolean }) {
  return (
    <>
      <dt className="text-foreground-subtle">{label}</dt>
      <dd className={mono ? "min-w-0 truncate font-mono" : "min-w-0 truncate"}>{value}</dd>
    </>
  );
}

function TaskHoverCardBody({ task, title }: { task: OrvletTaskMeta; title: string }) {
  const { intl } = useOrvletIntl();
  const { settings, update } = useSettings();
  const preferences = normalizeAppearancePreferences(settings?.appearancePreferences);
  const hidden = preferences.taskDetailsHiddenRows;
  const saveHidden = (next: TaskDetailsRow[]) =>
    void update({ appearancePreferences: { ...preferences, taskDetailsHiddenRows: next } }).catch((error: unknown) => logger.warn("[task-details] saving rows failed", error));
  const show = (row: TaskDetailsRow) => isTaskDetailsRowVisible(hidden, row);
  const status = resolveTaskHoverStatus(task);
  const changes = getTaskChangeSummary(task);
  const preview = findLastAssistantPreview(task);
  const live = findLiveSession(task);
  const usage = formatTaskUsage(live.summary?.activity);
  const relations = taskRelations(task, live.sessions);
  const project = task.workspaceIdentity?.trim() || getPathLeaf(task.workspacePath);
  const remote = isRemoteWorkspaceIdentity(task.workspaceIdentity ?? "");
  const wrap = (rowId: TaskDetailsRow, node: ReactElement) => (
    <DetailsRow key={rowId} rowId={rowId} hidden={hidden} onHide={(row) => saveHidden(hideTaskDetailsRow(hidden, row))} onReset={() => saveHidden([])}>{node}</DetailsRow>
  );
  return (
    <div className="flex flex-col gap-2" data-testid="task-hover-card">
      <div className="text-ui-base font-medium text-foreground break-words">{title}</div>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-ui-sm">
        {show("status") ? wrap("status", <><Row label={intl.formatMessage({ id: "taskList.hover.status" })} value={intl.formatMessage({ id: `taskList.hover.status.${status}` })} /></>) : null}
        {show("model") && task.model ? wrap("model", <><Row label={intl.formatMessage({ id: "taskList.hover.model" })} value={task.model} mono /></>) : null}
        {show("branch") && task.gitBranch ? wrap("branch", <><Row label={TASK_DETAILS_ROW_LABELS.branch} value={task.gitBranch} mono /></>) : null}
        {show("pullRequests") && task.pullRequests?.length ? wrap("pullRequests", <>
          <dt className="text-foreground-subtle">{TASK_DETAILS_ROW_LABELS.pullRequests}</dt>
          <dd className="min-w-0 space-y-0.5" data-testid="task-hover-pull-requests">
            {task.pullRequests.map((pr) => <div key={pr.url} className="truncate font-mono">{pr.owner}/{pr.repo}#{pr.number}</div>)}
          </dd>
        </>) : null}
        {show("changes") && changes ? wrap("changes", <><Row
            label={intl.formatMessage({ id: "taskList.hover.changes" })}
            value={intl.formatMessage(
              { id: "taskList.hover.changesValue" },
              { added: String(changes.added), removed: String(changes.removed), files: String(changes.fileCount) },
            )}
          /></>) : null}
        {show("usage") && usage ? wrap("usage", <><Row label={TASK_DETAILS_ROW_LABELS.usage} value={usage} /></>) : null}
        {show("servers") && !remote ? wrap("servers", <LocalServersRow />) : null}
        {show("relationships") && relations.length > 0 ? wrap("relationships", <>
          <dt className="text-foreground-subtle">{TASK_DETAILS_ROW_LABELS.relationships}</dt>
          <dd className="min-w-0 space-y-0.5" data-testid="task-hover-relations">
            {relations.map((relation) => <div key={`${relation.kind}:${relation.taskId}`} className="truncate">{TASK_RELATION_LABEL[relation.kind]}: {relation.title}</div>)}
          </dd>
        </>) : null}
        {show("project") ? wrap("project", <><Row label={intl.formatMessage({ id: "taskList.hover.project" })} value={project} /></>) : null}
        {show("updated") ? wrap("updated", <><Row
          label={intl.formatMessage({ id: "taskList.hover.updated" })}
          value={`${formatTaskRelativeTime(task.updatedAt, intl)} · ${new Date(task.updatedAt).toLocaleString()}`}
        /></>) : null}
      </dl>
      {preview ? (
        <p className="line-clamp-3 border-t border-border pt-2 text-ui-sm text-foreground-subtle">{preview}</p>
      ) : null}
    </div>
  );
}

/** Wraps a task row; the card opens beside the sidebar after a short hover. */
export function TaskRowHoverCard({
  task,
  title,
  disabled = false,
  children,
}: {
  task: OrvletTaskMeta;
  title: string;
  disabled?: boolean;
  children: ReactElement;
}) {
  const { setTriggerRef, sideOffset, handleOpenChange } = useSidebarEdgeSideOffset();
  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  if (disabled) return children;
  return (
    <HoverCard
      openDelay={HOVER_OPEN_DELAY_MS}
      closeDelay={80}
      open={open || pinned}
      onOpenChange={(next) => {
        if (!next && pinned) return;
        setOpen(next);
        handleOpenChange(next);
      }}
    >
      <HoverCardTrigger asChild ref={setTriggerRef} onFocus={preventFocusOpen}>
        {children}
      </HoverCardTrigger>
      <HoverCardContent side="right" align="start" sideOffset={sideOffset} className="w-80">
        <CardPinContext.Provider value={setPinned}>
          <TaskHoverCardBody task={task} title={title} />
        </CardPinContext.Provider>
      </HoverCardContent>
    </HoverCard>
  );
}

export interface ProjectHoverFacts {
  activeTaskCount: number;
  attentionTaskCount: number;
  worktree: { parentLabel: string; branch: string } | null;
  /** The last default-branch update result for this project (row 3040), when one ran. */
  defaultBranchNote?: string | null;
}

function ProjectHoverCardBody({
  label,
  facts,
  workspacePath,
  services,
}: {
  label: string;
  facts: ProjectHoverFacts;
  workspacePath: string;
  services: IServiceAccessor;
}) {
  const { intl } = useOrvletIntl();
  const [branch, setBranch] = useState<string | null | undefined>(facts.worktree?.branch);
  useEffect(() => {
    if (facts.worktree) return;
    let cancelled = false;
    void services.gitService
      .getRepositorySummary({ workspacePath })
      .then((summary) => {
        if (!cancelled) setBranch(summary.isRepository ? (summary.branchName ?? null) : null);
      })
      .catch(() => {
        if (!cancelled) setBranch(null);
      });
    return () => {
      cancelled = true;
    };
  }, [facts.worktree, services.gitService, workspacePath]);
  return (
    <div className="flex flex-col gap-2" data-testid="project-hover-card">
      <div className="text-ui-base font-medium text-foreground break-words">{label}</div>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-ui-sm">
        <Row label={intl.formatMessage({ id: "workspaceSidebar.hover.activeTasks" })} value={String(facts.activeTaskCount)} />
        <Row label={intl.formatMessage({ id: "workspaceSidebar.hover.needsAttention" })} value={String(facts.attentionTaskCount)} />
        <Row
          label={intl.formatMessage({ id: "workspaceSidebar.hover.branch" })}
          value={
            branch === undefined
              ? intl.formatMessage({ id: "workspaceSidebar.hover.loading" })
              : (branch ?? intl.formatMessage({ id: "workspaceSidebar.hover.noBranch" }))
          }
          mono={Boolean(branch)}
        />
        <Row
          label={intl.formatMessage({ id: "workspaceSidebar.hover.checkoutPath" })}
          value={workspacePath}
          mono
        />
        {facts.worktree ? (
          <Row label={intl.formatMessage({ id: "workspaceSidebar.hover.worktreeOf" })} value={facts.worktree.parentLabel} />
        ) : null}
        {facts.defaultBranchNote ? (
          <Row label={intl.formatMessage({ id: "workspaceSidebar.hover.defaultBranch" })} value={facts.defaultBranchNote} />
        ) : null}
      </dl>
    </div>
  );
}

/** Wraps a project row label; counts come from the project's loaded tasks. */
export function ProjectHoverCard({
  label,
  facts,
  workspacePath,
  services,
  children,
}: {
  label: string;
  facts: ProjectHoverFacts;
  workspacePath: string;
  services: IServiceAccessor;
  children: ReactElement;
}) {
  const { setTriggerRef, sideOffset, handleOpenChange } = useSidebarEdgeSideOffset();
  return (
    <HoverCard openDelay={HOVER_OPEN_DELAY_MS} closeDelay={80} onOpenChange={handleOpenChange}>
      <HoverCardTrigger asChild ref={setTriggerRef} onFocus={preventFocusOpen}>
        {children}
      </HoverCardTrigger>
      <HoverCardContent side="right" align="start" sideOffset={sideOffset} className="w-72">
        <ProjectHoverCardBody label={label} facts={facts} workspacePath={workspacePath} services={services} />
      </HoverCardContent>
    </HoverCard>
  );
}
