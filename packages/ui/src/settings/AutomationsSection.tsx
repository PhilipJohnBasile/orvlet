/* eslint-disable max-lines -- The scheduled-task master view keeps the list, the create/edit full-page routes, and the open/remove operations together; keeping them in one place is better for interaction consistency. */
import { Empty } from "@/components/ui/empty.js";
import {
  useCallback,
  useEffect,
  useState,
  type ComponentType,
  type SVGProps,
} from "react";
import { ChevronRightIcon, CircleCheck, RotateCcw, TriangleAlert } from "lucide-react";
import {
  AUTOMATION_CREATE_LIMIT,
  TID_AUTOMATION_ACTION_DELETE,
  TID_AUTOMATION_ACTION_TOGGLE,
  TID_AUTOMATION_CARD,
  TID_AUTOMATION_CARD_MENU,
  TID_AUTOMATIONS_LIST,
  TID_AUTOMATIONS_STATUS_FILTER,
  isAutomationCreateLimitError,
  resolveWorkspaceKey,
  type OrvletAutomation,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import { Spinner } from "@/components/ui/spinner.js";
import { toast as showToast, type ToastOptions } from "@/components/ui/toast.js";
import { cn } from "@/components/lib/utils.js";
import { SectionRows } from "@/components/ui/page-shell.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { AutomationScheduledTemplateIcon } from "@/settings/AutomationScheduledTemplateIcon.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { useServices } from "@/hooks/useServices.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useServerWorkflowWorkbench } from "@/workflows/useServerWorkflowWorkbench.js";
import { useProviderSettingsView } from "@/hooks/useProviderSettingsView.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { logger } from "@/logger.js";
import {
  useAutomationManagementStore,
  type AutomationRunNowResult,
} from "@/store/automationManagementStore.js";
import {
  formatAutomationCardNextRun,
  hasAutomationFailureState,
  resolveAutomationStatusKind,
  type AutomationStatusKind,
} from "@/settings/automationFormat.js";
import { describeAutomationCardSchedule } from "@/settings/automationCardSchedule.js";
import { AutomationEditView, type AutomationEditSubmit } from "@/settings/AutomationEditView.js";
import { IdleTaskQueuePanel, type IdleTaskSubmission } from "@/settings/IdleTaskQueuePanel.js";
import { AutomationScheduleBadge } from "@/settings/AutomationScheduleBadge.js";
import { AutomationMissedNotice } from "@/settings/AutomationCatchUpFields.js";
import {
  AutomationClockIcon,
  AutomationContinueIcon,
  AutomationCreateDropdown,
  AutomationEditActionIcon,
  AutomationKeepAwakeNotice,
  AutomationMoreHorizontalIcon,
  AutomationPauseActionIcon,
  AutomationPausedIcon,
  AutomationRefreshIcon,
  AutomationRunNowIcon,
  AutomationTrashIcon,
} from "@/settings/AutomationDesignPrimitives.js";
import { useTabStore } from "@/store/TabStoreProvider.js";
import { useTaskQueryCacheStore } from "@/store/taskQueryCacheStore.js";
import { isWorkspaceTab } from "@/store/tabStore.js";
import {
  AUTOMATION_STATUS_FILTERS,
  DEFAULT_AUTOMATION_STATUS_FILTER,
  filterAutomationsByStatus,
  resolveAutomationTabState,
  type AutomationStatusFilter,
  type AutomationTabState,
} from "@/settings/automationStatusFilter.js";
import { selectFinishedAutomations } from "@/settings/automationClearFinished.js";
import { isRemoteAutomationWorkspace } from "@/hooks/useAutomationProjectOptions.js";
import {
  BUNDLED_AUTOMATION_TEMPLATES,
  materializeScheduledTemplateDraft,
  type ScheduledAutomationTemplate,
} from "@/settings/automationTemplateCatalog.js";
import type { AutomationsNavigationTab } from "@/lib/taskNavigationHistory.js";
import {
  addAutomationsOpenListener,
  consumePendingAutomationCreate,
} from "@/lib/automationsNavigation.js";
import {
  AutomationsPageTitle,
  type AutomationsPageTab,
} from "@/settings/saved-workflows/AutomationsPageTitleSwitch.js";
import { useDynamicWorkflowAvailability } from "@/hooks/useDynamicWorkflowAvailability.js";
import {
  readAutomationsPageTab,
  writeAutomationsPageTab,
} from "@/settings/saved-workflows/automationsPageTabMemory.js";
import {
  SavedWorkflowsSection,
  type SavedWorkflowLaunchTarget,
  type SavedWorkflowProjectTarget,
  type SavedWorkflowsOpenArtifactParams,
  type SavedWorkflowsOpenRunParams,
  type SavedWorkflowsOpenTarget,
} from "@/settings/saved-workflows/SavedWorkflowsSection.js";

interface AutomationsSectionProps {
  workspacePath?: string | null;
  workspaceIdentity?: string;
  isDesktop?: boolean;
  /** "Create via chat": cut to a session agent created with CronCreate; when absent, fall back to manual creation on the whole page.
   * target = Workflow Projects; one-off tasks "created through dialogue" do not include a target and fall into the activity project. */
  onCreateViaChat?: (prompt: string, target?: SavedWorkflowProjectTarget) => void;
  /** Detailed card navigation targets are created during the session; after successful positioning they are emptied by the caller. */
  openAutomationId?: string | null;
  /** Navigation target for a single message tab suggestion: only applies when the target tab is visible; "workflow" falls back to the top "workflow" tab. */
  openAutomationTab?: AutomationsNavigationTab | null;
  onOpenAutomationConsumed?: () => void;
  /** Workflow “function”= GUI Directly to start: accepted Cut to new session after. */
  onNavigateToLaunchedRun?: (target: SavedWorkflowLaunchTarget, sessionId: string) => void;
  /** Workflow running history “See instances”: Cut to start the session and open the instance details page. */
  onOpenWorkflowRun?: (params: SavedWorkflowsOpenRunParams) => void;
  /** Products chip → `workflow-artifact` tab. */
  onOpenWorkflowArtifact?: (params: SavedWorkflowsOpenArtifactParams) => void;
  /** The deep chain falls directly to the detail page; transmitted to SavedWorkflowsSection, Located after calling. global Only need name. */
  openWorkflow?: SavedWorkflowsOpenTarget | null;
  onOpenWorkflowConsumed?: () => void;
  /** Open a connected session running; the management page lists all the items that must be carried out automation which belongs workspace. */
  onOpenSession?: (params: {
    sessionId: string;
    workspacePath: string;
    workspaceIdentity?: string;
  }) => void;
}

import { AUTOMATIONS_TOAST_ANCHOR_ID } from "@/settings/automationsConstants.js";
export { AUTOMATIONS_TOAST_ANCHOR_ID };

function toast(message: string, options?: ToastOptions): number {
  return showToast(message, {
    ...options,
    anchorId: AUTOMATIONS_TOAST_ANCHOR_ID,
  });
}

/** Preparation of the form form(From “ More ideas"The template). */
interface AutomationDraft {
  templateId?: string;
  title: string;
  cronExpr: string;
  prompt: string;
  mode?: "plan";
}

/** The main view of the internal routing:List of / New construction / The Editor. */
type AutomationsView =
  | { mode: "list" }
  | { mode: "create"; draft: AutomationDraft | null }
  | { mode: "edit"; automation: OrvletAutomation };

/** The automations page shows one schedule list; there is no second background task kind. */
type AutomationsTab = "scheduled";

const AUTOMATION_TABS: readonly AutomationsTab[] = ["scheduled"];

function resolveVisibleAutomationTabs({ hasAnyTasks }: { hasAnyTasks: boolean }): readonly AutomationsTab[] {
  return hasAnyTasks ? AUTOMATION_TABS : [];
}

function resolveAutomationTabNavigation({
  requestedTab,
  tabsReady,
  visibleTabs,
}: {
  requestedTab: AutomationsTab;
  tabsReady: boolean;
  visibleTabs: readonly AutomationsTab[];
}): { status: "pending" } | { status: "settled"; tab: AutomationsTab } {
  if (!tabsReady) return { status: "pending" };
  return {
    status: "settled",
    tab: visibleTabs.includes(requestedTab) ? requestedTab : "scheduled",
  };
}

const STATUS_META: Record<
  AutomationStatusKind,
  { icon: ComponentType<SVGProps<SVGSVGElement>>; className: string }
> = {
  active: { icon: AutomationClockIcon, className: "text-success" },
  // The design stop is stop-circle Painting the side icon, cannot return to the circle within the real heart square.
  paused: { icon: AutomationPausedIcon, className: "text-foreground-subtle" },
  completed: { icon: CircleCheck, className: "text-foreground-subtle" },
  failed: { icon: TriangleAlert, className: "text-destructive" },
};

function automationPromptSummary(prompt: string): string {
  const normalized = prompt.replace(/\s+/g, " ").trim();
  return normalized.length > 0 ? normalized : " ";
}

function canRestartAutomation(automation: Pick<OrvletAutomation, "lifecycleStatus">): boolean {
  return automation.lifecycleStatus === "failed";
}

function canToggleAutomation(automation: Pick<OrvletAutomation, "lifecycleStatus">): boolean {
  return automation.lifecycleStatus !== "completed" && automation.lifecycleStatus !== "failed";
}

function getAutomationRunNowToastId(
  result: AutomationRunNowResult,
): "automations.runNowQueued" | "automations.runNowAlreadyRunning" | "automations.runNowFailed" {
  if (result === "queued") return "automations.runNowQueued";
  if (result === "duplicate") return "automations.runNowAlreadyRunning";
  return "automations.runNowFailed";
}

type AutomationActionError = "create" | "update" | "toggle" | "restart" | "delete";

/** The original Agent/RPC The mistake remains logger; The interface only shows understandable tips that correspond to the current action. */
/** Automations list re-read interval while the page is shown (the scheduler polls every 20 s). */
const AUTOMATION_LIST_REFRESH_MS = 20_000;

function getAutomationActionErrorToastId(action: AutomationActionError): string {
  return `automations.error.${action}`;
}

function getAutomationCreateErrorToastId(error: unknown): string {
  return isAutomationCreateLimitError(error)
    ? "automations.error.createLimit"
    : getAutomationActionErrorToastId("create");
}

function resolveAutomationDetailTarget(
  automations: readonly OrvletAutomation[],
  automationId?: string | null,
): OrvletAutomation | null {
  const targetId = automationId?.trim();
  if (!targetId) return null;
  return automations.find((automation) => automation.automationId === targetId) ?? null;
}

function resolveAutomationDetailNavigation(
  automations: readonly OrvletAutomation[],
  automationId: string | null | undefined,
  listReady: boolean,
): { status: "pending" } | { status: "missing" } | { status: "found"; target: OrvletAutomation } {
  if (!automationId?.trim() || !listReady) return { status: "pending" };
  const target = resolveAutomationDetailTarget(automations, automationId);
  return target ? { status: "found", target } : { status: "missing" };
}

interface AutomationActionsMenuProps {
  automation: OrvletAutomation;
  busy: boolean;
  canRestart: boolean;
  canToggle: boolean;
  onRunNow: (automation: OrvletAutomation) => void;
  onEdit: (automation: OrvletAutomation) => void;
  onToggle: (automation: OrvletAutomation, enabled: boolean) => void;
  onRestart: (automation: OrvletAutomation) => void;
  onDelete: (automation: OrvletAutomation) => void;
}

function AutomationActionsMenu({
  automation,
  busy,
  canRestart,
  canToggle,
  onRunNow,
  onEdit,
  onToggle,
  onRestart,
  onDelete,
}: AutomationActionsMenuProps) {
  const { intl } = useOrvletIntl();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className="flex size-6 items-center justify-center rounded-md opacity-100 transition-colors hover:bg-hover md:opacity-0 md:group-hover:opacity-100 data-[state=open]:bg-hover data-[state=open]:opacity-100"
          data-testid={TID_AUTOMATION_CARD_MENU}
          aria-label={intl.formatMessage({ id: "automations.moreActions" })}
          disabled={busy}
          // The card can be added to the editor;Click the menu not to get into the card.
          onClick={(event) => event.stopPropagation()}
        >
          <AutomationMoreHorizontalIcon
            className="size-4 text-foreground-subtle"
            aria-hidden="true"
          />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        sideOffset={4}
        className="w-[190px]"
        onClick={(event) => event.stopPropagation()}
      >
        {/* Running immediately: Current RPC During the period busy Prevention of Weight, Restoration of Entrance After Return; Activity run by host single-flight The weight. */}
        <DropdownMenuItem
          className="gap-1"
          disabled={busy}
          onSelect={() => void onRunNow(automation)}
        >
          <span className="flex size-5 items-center justify-center">
            <AutomationRunNowIcon className="size-4" aria-hidden="true" />
          </span>
          {intl.formatMessage({ id: "automations.runNow" })}
        </DropdownMenuItem>
        {canRestart ? (
          <DropdownMenuItem
            className="gap-1"
            disabled={busy}
            onSelect={() => void onRestart(automation)}
          >
            <span className="flex size-5 items-center justify-center">
              <RotateCcw className="size-4" strokeWidth={1.33} aria-hidden="true" />
            </span>
            {intl.formatMessage({ id: "automations.restart" })}
          </DropdownMenuItem>
        ) : null}
        {/* The final task is not shown pause/resume: failed can Restart, completed The full record is only checked/to remove. */}
        {canToggle ? (
          <DropdownMenuItem
            data-testid={TID_AUTOMATION_ACTION_TOGGLE}
            className="gap-1"
            disabled={busy}
            onSelect={() => void onToggle(automation, !automation.enabled)}
          >
            {automation.enabled ? (
              <span className="flex size-5 items-center justify-center">
                <AutomationPauseActionIcon className="size-4" aria-hidden="true" />
              </span>
            ) : (
              <span className="flex size-5 items-center justify-center">
                <AutomationContinueIcon className="size-4" aria-hidden="true" />
              </span>
            )}
            {intl.formatMessage({
              id: automation.enabled ? "automations.pause" : "automations.resume",
            })}
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuItem
          className="gap-1"
          disabled={busy}
          onSelect={() => void onEdit(automation)}
        >
          <span className="flex size-5 items-center justify-center">
            <AutomationEditActionIcon className="size-4" aria-hidden="true" />
          </span>
          {intl.formatMessage({ id: "automations.form.editTitle" })}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          data-testid={TID_AUTOMATION_ACTION_DELETE}
          className="gap-1 !text-destructive data-[highlighted]:!bg-menu-hover data-[highlighted]:!text-destructive focus:!text-destructive [&_svg]:!text-destructive"
          disabled={busy}
          onSelect={() => void onDelete(automation)}
        >
          <AutomationTrashIcon />
          {intl.formatMessage({ id: "automations.delete" })}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Empty state display for filtered status view. */
function AutomationStatusFilterEmpty() {
  const { intl } = useOrvletIntl();
  return (
    <p className="py-3 text-ui-base text-foreground-subtle">
      {intl.formatMessage({ id: "automations.statusFilter.empty" })}
    </p>
  );
}

export function AutomationsSection({
  workspacePath,
  workspaceIdentity,
  isDesktop,
  onCreateViaChat,
  openAutomationId,
  openAutomationTab,
  onOpenAutomationConsumed,
  onNavigateToLaunchedRun,
  onOpenWorkflowRun,
  onOpenWorkflowArtifact,
  openWorkflow,
  onOpenWorkflowConsumed,
  onOpenSession,
}: AutomationsSectionProps) {
  const { intl } = useOrvletIntl();
  const platform = usePlatform();
  const { orvletAgentService } = useServices();
  const confirmDialog = useConfirmDialog();
  const { settings: sharedSettings, update: updateSharedSettings } = useSettings();
  const providerSettingsRead = useProviderSettingsView();
  const providerSettingsView =
    providerSettingsRead.state.status === "ready" ? providerSettingsRead.state.view : null;

  const automations = useAutomationManagementStore((state) => state.automations);
  const automationCreateLimitReached = automations.length >= AUTOMATION_CREATE_LIMIT;
  const loading = useAutomationManagementStore((state) => state.loading);
  const operationId = useAutomationManagementStore((state) => state.operationId);
  const runsCache = useAutomationManagementStore((state) => state.runsCache);
  const initialize = useAutomationManagementStore((state) => state.initialize);
  const createAutomation = useAutomationManagementStore((state) => state.createAutomation);
  const updateAutomation = useAutomationManagementStore((state) => state.updateAutomation);
  const deleteAutomation = useAutomationManagementStore((state) => state.deleteAutomation);
  const setEnabled = useAutomationManagementStore((state) => state.setEnabled);
  const restartAutomation = useAutomationManagementStore((state) => state.restartAutomation);
  const runAutomationNow = useAutomationManagementStore((state) => state.runAutomationNow);
  const loadRuns = useAutomationManagementStore((state) => state.loadRuns);
  const deleteRun = useAutomationManagementStore((state) => state.deleteRun);
  const cancelRun = useAutomationManagementStore((state) => state.cancelRun);
  const markRunsRead = useAutomationManagementStore((state) => state.markRunsRead);
  const archiveRuns = useAutomationManagementStore((state) => state.archiveRuns);
  const unarchiveRuns = useAutomationManagementStore((state) => state.unarchiveRuns);
  const refresh = useAutomationManagementStore((state) => state.refresh);

  const [refreshing, setRefreshing] = useState(false);
  const [idleTaskError, setIdleTaskError] = useState<string | null>(null);
  const [view, setView] = useState<AutomationsView>({ mode: "list" });
  // tab A state of living with a state screening: all setTab Calls all over resolveAutomationTabState to the agreement,
  // tab A change of screening is back to the whole, cutting and cutting again and will not restore the old screening.
  const [tabState, setTabState] = useState<AutomationTabState<AutomationsTab>>({
    tab: "scheduled",
    filter: DEFAULT_AUTOMATION_STATUS_FILTER,
  });
  const { tab, filter: statusFilter } = tabState;
  const setTab = useCallback(
    (next: AutomationsTab | ((current: AutomationsTab) => AutomationsTab)) =>
      setTabState((previous) =>
        resolveAutomationTabState(previous, typeof next === "function" ? next(previous.tab) : next),
      ),
    [],
  );
  const setStatusFilter = useCallback(
    (filter: AutomationStatusFilter) => setTabState((previous) => ({ ...previous, filter })),
    [],
  );
  const [loadedWorkspaceKey, setLoadedWorkspaceKey] = useState<string | null>(null);
  // Relative-time base for "next run" labels; refreshed with the list instead of a frequent interval.
  const [now, setNow] = useState(() => Date.now());
  const hasAnyTasks = automations.length > 0;
  const visibleTabs = resolveVisibleAutomationTabs({ hasAnyTasks });
  const hasVisibleTaskCards = automations.length > 0;
  // Idle-time tasks have their own queue panel (specs/idle-time-tasks.md); the cards list the rest.
  const idleTasks = automations.filter((automation) => automation.idleConditions);
  const scheduledAutomations = automations.filter((automation) => !automation.idleConditions);
  const visibleAutomations = filterAutomationsByStatus(scheduledAutomations, statusFilter);
  // Dynamic workflow: omit workflow labels when none exist. The page returns
  // to a single "automations" page. When availability is not ready yet and
  // `enabled` is false, it is better to change the title late than to flash a
  // label first and then remove it — the center is rarely what the user sees
  // first in the app.
  const { enabled: dynamicWorkflowEnabled } = useDynamicWorkflowAvailability();
  // Top Tags: Automation / Workflow: page title is switching. the center is already cross-project view, memory is no longer divided by the project bar, using app The grade key.
  const [storedPageTab, setPageTabState] = useState<AutomationsPageTab>(() =>
    readAutomationsPageTab(),
  );
  // The gray is ignored sessionStorage The “workflow” in memory: only shorten the value read, the memory itself is unclear,
  // When the grain is opened again, the user is still back to the last page `pageTab === "workflow"` The branch is charged,
  // shortened pageTab equal to SavedWorkflowsSection Never hang, no mistake hang to send inquiries.
  const pageTab: AutomationsPageTab = dynamicWorkflowEnabled ? storedPageTab : "automation";
  const setPageTab = useCallback((next: AutomationsPageTab) => {
    setPageTabState(next);
    writeAutomationsPageTab(next);
  }, []);
  const activeWorkspaceTab = useTabStore((state) => {
    const activeTab = state.tabs.find((candidate) => candidate.id === state.activeTabId);
    return activeTab && isWorkspaceTab(activeTab) ? activeTab : undefined;
  });
  const currentWorkspaceIsRemote = isRemoteAutomationWorkspace(activeWorkspaceTab);
  const owner = useOptionalBaseWorkspaceServices()?.serverWorkflowService;
  const openWorkflowPr = useCallback((url: string) => { void platform.openExternal(url); }, [platform]);
  const activeSource = activeWorkspaceTab?.workspacePath === workspacePath &&
    (activeWorkspaceTab?.workspaceIdentity?.trim() || undefined) === (workspaceIdentity?.trim() || undefined);
  const serverWorkflow = useServerWorkflowWorkbench(
    isDesktop && pageTab === "workflow" && activeSource && (!currentWorkspaceIsRemote || workspaceIdentity?.trim()) ? owner : undefined,
    workspacePath, workspaceIdentity, activeWorkspaceTab?.remoteSessionId ?? undefined, openWorkflowPr,
  );
  useEffect(() => {
    if (!workspacePath) return;
    const workspaceKey = resolveWorkspaceKey({
      workspacePath,
      workspaceIdentity,
    });
    let disposed = false;
    setLoadedWorkspaceKey(null);
    setNow(Date.now());
    void initialize({
      workspacePath,
      workspaceIdentity,
      agentService: orvletAgentService,
    }).then(() => {
      if (!disposed) setLoadedWorkspaceKey(workspaceKey);
    });
    return () => {
      disposed = true;
    };
  }, [workspacePath, workspaceIdentity, orvletAgentService, initialize]);

  useEffect(() => {
    if (!openAutomationTab) return;
    // The requested "workflow" tab does not exist, so fall back to
    // "automation" and consume the deep link — without consuming it, the
    // request stays pending and repeatedly pulls the page back.
    if (openAutomationTab === "workflow" && !dynamicWorkflowEnabled) {
      setPageTab("automation");
      onOpenAutomationConsumed?.();
      return;
    }
    if (openAutomationTab === "workflow") {
      setPageTab("workflow");
      onOpenAutomationConsumed?.();
      return;
    }
    const currentWorkspaceKey = workspacePath
      ? resolveWorkspaceKey({ workspacePath, workspaceIdentity })
      : null;
    const result = resolveAutomationTabNavigation({
      requestedTab: openAutomationTab === "idle" ? "scheduled" : openAutomationTab,
      tabsReady: currentWorkspaceKey !== null && loadedWorkspaceKey === currentWorkspaceKey,
      visibleTabs,
    });
    if (result.status === "pending") return;
    setPageTab("automation");
    if (result.tab !== tab) setTab(result.tab);
    onOpenAutomationConsumed?.();
  }, [
    dynamicWorkflowEnabled,
    loadedWorkspaceKey,
    onOpenAutomationConsumed,
    openAutomationId,
    openAutomationTab,
    setPageTab,
    tab,
    visibleTabs,
    workspaceIdentity,
    workspacePath,
  ]);

  // specs/scheduled-tasks.md "Interface": the scheduler utility process changes automations (a
  // missed run marked, next run moved, a run settled) without telling the renderer, so while this
  // page is shown the list re-reads the local tasks database when the window becomes visible or
  // focused (after sleep) and every 20 seconds, the scheduler's own poll interval. Local IPC only.
  useEffect(() => {
    if (!workspacePath) return;
    const reload = () => {
      if (document.visibilityState !== "visible") return;
      void refresh(orvletAgentService).then(() => setNow(Date.now()));
    };
    const timer = window.setInterval(reload, AUTOMATION_LIST_REFRESH_MS);
    document.addEventListener("visibilitychange", reload);
    window.addEventListener("focus", reload);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", reload);
      window.removeEventListener("focus", reload);
    };
  }, [workspacePath, workspaceIdentity, refresh, orvletAgentService]);

  // The server gives the accurate time of recovery; to the point after re-examination. during the update and after failure, continue to block until successfully returns true.
  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await refresh(orvletAgentService);
      setNow(Date.now());
    } finally {
      setRefreshing(false);
    }
  }, [refresh, orvletAgentService]);

  const showAutomationCreateLimitToast = useCallback(() => {
    toast(
      intl.formatMessage(
        { id: "automations.error.createLimit" },
        { limit: String(AUTOMATION_CREATE_LIMIT) },
      ),
    );
  }, [intl]);

  useEffect(() => {
    const currentWorkspaceKey = workspacePath
      ? resolveWorkspaceKey({ workspacePath, workspaceIdentity })
      : null;
    const result = resolveAutomationDetailNavigation(
      automations,
      openAutomationId,
      currentWorkspaceKey !== null && loadedWorkspaceKey === currentWorkspaceKey,
    );
    if (result.status === "pending") return;
    if (result.status === "found") {
      setView({ mode: "edit", automation: result.target });
    } else {
      // Target tasks may have been deleted; unfunctional one-time navigation must be indicated and consumed, not affecting the subsequent entry to the page.
      toast(intl.formatMessage({ id: "automations.error.targetNotFound" }));
    }
    onOpenAutomationConsumed?.();
  }, [
    automations,
    intl,
    loadedWorkspaceKey,
    onOpenAutomationConsumed,
    openAutomationId,
    workspaceIdentity,
    workspacePath,
  ]);

  const handleCreateManually = useCallback(() => {
    if (automationCreateLimitReached) {
      showAutomationCreateLimitToast();
      return;
    }
    setView({ mode: "create", draft: null });
  }, [automationCreateLimitReached, showAutomationCreateLimitToast]);

  useEffect(() => {
    const openRequestedForm = () => {
      // Wait for the workspace list so the existing creation limit uses loaded data.
      if (
        !workspacePath ||
        loading ||
        loadedWorkspaceKey !== resolveWorkspaceKey({ workspacePath, workspaceIdentity })
      ) return;
      if (!consumePendingAutomationCreate()) return;
      setPageTab("automation");
      handleCreateManually();
    };
    const removeListener = addAutomationsOpenListener(openRequestedForm);
    openRequestedForm();
    return removeListener;
  }, [
    handleCreateManually,
    loadedWorkspaceKey,
    loading,
    setPageTab,
    workspaceIdentity,
    workspacePath,
  ]);

  // "Create via chat":given to parent To Session View;If not provided, return to manually creating the whole page.
  const handleCreateViaChat = useCallback(() => {
    if (automationCreateLimitReached) {
      showAutomationCreateLimitToast();
      return;
    }
    if (currentWorkspaceIsRemote) {
      // Automations Creation can only link local projects; remote current sessions cannot be hidden to create goals.
      // Keep the management page, but put the creation to a form with a local project selector.
      setView({ mode: "create", draft: null });
      return;
    }
    if (onCreateViaChat) {
      onCreateViaChat(intl.formatMessage({ id: "automations.createViaChat.prompt" }));
    } else setView({ mode: "create", draft: null });
  }, [
    automationCreateLimitReached,
    currentWorkspaceIsRemote,
    intl,
    onCreateViaChat,
    showAutomationCreateLimitToast,
  ]);

  const handleUseTemplate = useCallback(
    (template: ScheduledAutomationTemplate) => {
      if (automationCreateLimitReached) {
        showAutomationCreateLimitToast();
        return;
      }
      const draft = materializeScheduledTemplateDraft(template);
      setView({
        mode: "create",
        draft,
      });
    },
    [automationCreateLimitReached, showAutomationCreateLimitToast],
  );

  // create/Editing the entire page:Create a targeted project;The editor locks the original project.
  const handleEditSubmit = useCallback(
    async ({
      input,
      workspacePath: targetPath,
      workspaceIdentity: targetIdentity,
    }: AutomationEditSubmit) => {
      if (view.mode === "edit") {
        const ok = await updateAutomation(view.automation.automationId, input, orvletAgentService);
        if (!ok) {
          toast(
            intl.formatMessage({
              id: getAutomationActionErrorToastId("update"),
            }),
          );
        } else {
          setNow(Date.now());
        }
        return ok;
      }
      if (automationCreateLimitReached) {
        showAutomationCreateLimitToast();
        return false;
      }
      const created = await createAutomation(
        {
          ...(input as Parameters<typeof createAutomation>[0]),
          workspacePath: targetPath,
          workspaceIdentity: targetIdentity,
        },
        orvletAgentService,
      );
      if (!created) {
        const createError = useAutomationManagementStore.getState().error;
        toast(
          intl.formatMessage(
            { id: getAutomationCreateErrorToastId(createError) },
            { limit: String(AUTOMATION_CREATE_LIMIT) },
          ),
        );
        return false;
      }
      setNow(Date.now());
      return true;
    },
    [
      automationCreateLimitReached,
      createAutomation,
      intl,
      platform,
      providerSettingsView,
      showAutomationCreateLimitToast,
      updateAutomation,
      view,
      orvletAgentService,
    ],
  );

  const handleToggle = useCallback(
    async (automation: OrvletAutomation, enabled: boolean) => {
      await setEnabled(automation.automationId, enabled, orvletAgentService);
      const message = useAutomationManagementStore.getState().error;
      if (message) toast(intl.formatMessage({ id: getAutomationActionErrorToastId("toggle") }));
      else {
        // Editing page view When entering the page automation Objects: List updates will not be automatically replaced
        // This local object leads to the menu click Pause/Resume The postdocument remains in the old state.
        setView((prev) =>
          prev.mode === "edit" && prev.automation.automationId === automation.automationId
            ? {
                mode: "edit",
                automation: {
                  ...prev.automation,
                  enabled,
                  lifecycleStatus: enabled ? "active" : "paused",
                },
              }
            : prev,
        );
        setNow(Date.now());
      }
    },
    [intl, setEnabled, orvletAgentService],
  );

  const handleRestart = useCallback(
    async (automation: OrvletAutomation) => {
      await restartAutomation(automation.automationId, orvletAgentService);
      const message = useAutomationManagementStore.getState().error;
      if (message)
        toast(
          intl.formatMessage({
            id: getAutomationActionErrorToastId("restart"),
          }),
        );
      else setNow(Date.now());
    },
    [intl, restartAutomation, orvletAgentService],
  );

  const handleRunNow = useCallback(
    async (automation: OrvletAutomation, source: "list" | "editor" = "list") => {
      logger.debug("[automations] Start the interaction immediately", {
        automationId: automation.automationId,
        source,
      });
      const result = await runAutomationNow(automation.automationId, orvletAgentService);
      logger.debug("[automations] Immediately end interaction", {
        automationId: automation.automationId,
        source,
        result,
      });
      if (result === "queued") {
        // specs/scheduled-tasks.md: Run now clears the `ask` policy's "missed" notice. The Host cleared
        // the column and the store reloaded the list; the list card and the editor read it from there.
        await loadRuns(automation.automationId, orvletAgentService, true);
        const latestSessionId = useAutomationManagementStore
          .getState()
          .runsCache[automation.automationId]?.runs?.find(
            (run) => run.trigger === "manual" && Boolean(run.sessionId),
          )?.sessionId;
        toast(
          intl.formatMessage({ id: "scheduledPreview.toast.running" }, { title: automation.title }),
          {
            durationMs: 4000,
            position: "top-center",
            variant: "info",
            ...(latestSessionId && onOpenSession
              ? {
                  actionLabel: intl.formatMessage({
                    id: "scheduledPreview.toast.view",
                  }),
                  onAction: () =>
                    onOpenSession({
                      sessionId: latestSessionId,
                      workspacePath: automation.workspacePath,
                      workspaceIdentity: automation.workspaceIdentity,
                    }),
                }
              : {}),
            dismissible: true,
            dismissLabel: intl.formatMessage({ id: "common.close" }),
          },
        );
        setNow(Date.now());
      } else if (result === "duplicate") {
        // Continuous click or the previous one manual run while being implemented, store/host will return duplicate.
        // Visible feedback must be given here, otherwise users will think that the button is not responding.
        toast(intl.formatMessage({ id: getAutomationRunNowToastId(result) }));
      } else if (result === "failed") {
        toast(intl.formatMessage({ id: getAutomationRunNowToastId(result) }));
      }
    },
    [
      intl,
      loadRuns,
      onOpenSession,
      platform,
      providerSettingsView,
      runAutomationNow,
      orvletAgentService,
    ],
  );

  // specs/scheduled-tasks.md: Dismiss clears the "missed" notice of the `ask` policy; the store
  // reloads the list, which the card and the editor read.
  const handleDismissMissed = useCallback(
    async (automation: OrvletAutomation) => {
      const ok = await updateAutomation(automation.automationId, { missedRunAt: null }, orvletAgentService);
      if (!ok) toast(intl.formatMessage({ id: getAutomationActionErrorToastId("update") }));
    },
    [intl, updateAutomation, orvletAgentService],
  );

  const handleDelete = useCallback(
    async (automation: OrvletAutomation, _source: "list" | "editor" = "list") => {
      const confirmed = await confirmDialog({
        presentation: "automation-confirmation",
        title: intl.formatMessage({ id: "automations.delete.title" }),
        description: intl.formatMessage(
          { id: "automations.delete.description" },
          { title: automation.title },
        ),
        confirmLabel: intl.formatMessage({ id: "common.delete" }),
        confirmVariant: "destructive",
        // Sharing confirmation window rendered default on the right side of the button esc / ⏎, In the removal scene will be regarded as an additional icon.
        // The time-to-time task removal button only retains the action text and does not change the keyboard tips policies for other confirmation windows.
        showKeyboardHints: false,
      });
      if (!confirmed) return;
      await deleteAutomation(automation.automationId, orvletAgentService);
      const message = useAutomationManagementStore.getState().error;
      if (message) toast(intl.formatMessage({ id: getAutomationActionErrorToastId("delete") }));
      // To edit the full page of the task,Return to the list after deletion.
      setView((prev) =>
        prev.mode === "edit" && prev.automation.automationId === automation.automationId
          ? { mode: "list" }
          : prev,
      );
    },
    [confirmDialog, deleteAutomation, intl, platform, providerSettingsView, orvletAgentService],
  );

  const handleClearFinished = useCallback(async () => {
    const finished = selectFinishedAutomations(automations);
    if (finished.length === 0) return;
    const confirmed = await confirmDialog({
      presentation: "automation-confirmation",
      title: intl.formatMessage({ id: "automations.clearFinished.title" }),
      description: intl.formatMessage(
        { id: "automations.clearFinished.description" },
        { count: finished.length },
      ),
      confirmLabel: intl.formatMessage({ id: "automations.clearFinished.confirm" }),
      confirmVariant: "destructive",
      showKeyboardHints: false,
    });
    if (!confirmed) return;
    for (const automation of finished) {
      await deleteAutomation(automation.automationId, orvletAgentService);
    }
    if (useAutomationManagementStore.getState().error) {
      toast(intl.formatMessage({ id: getAutomationActionErrorToastId("delete") }));
    }
  }, [automations, confirmDialog, deleteAutomation, intl, orvletAgentService]);

  const handleSubmitIdleTask = async (submission: IdleTaskSubmission): Promise<boolean> => {
    // A one-shot automation with conditions; the scheduler and the Local Host decide when it starts.
    const created = await createAutomation(
      {
        title: submission.title,
        cronExpr: "",
        prompt: submission.prompt,
        mode: submission.mode,
        recurring: false,
        idleConditions: submission.idleConditions,
      },
      orvletAgentService,
    );
    if (!created) {
      setIdleTaskError(useAutomationManagementStore.getState().error ?? "The task could not be added.");
      return false;
    }
    setIdleTaskError(null);
    toast("Added to the idle-time queue.");
    return true;
  };
  const idleTaskPanel = (
    <IdleTaskQueuePanel
      collapsibleForm
      tasks={idleTasks}
      runsByTask={Object.fromEntries(
        idleTasks.map((task) => {
          const entry = runsCache[task.automationId];
          return [task.automationId, entry?.status === "loaded" ? entry.runs : undefined];
        }),
      )}
      projectLabel={
        workspacePath && !currentWorkspaceIsRemote
          ? workspacePath.split(/[\\/]/u).filter(Boolean).at(-1) ?? workspacePath
          : undefined
      }
      busy={operationId !== null}
      error={idleTaskError}
      onSubmit={handleSubmitIdleTask}
      onCancel={(automationId) => void setEnabled(automationId, false, orvletAgentService)}
      onRemove={(automationId) => {
        const automation = idleTasks.find((task) => task.automationId === automationId);
        if (automation) void handleDelete(automation);
      }}
      onOpenTask={
        onOpenSession
          ? (automation, sessionId) =>
              onOpenSession({
                sessionId,
                workspacePath: automation.workspacePath,
                ...(automation.workspaceIdentity ? { workspaceIdentity: automation.workspaceIdentity } : {}),
              })
          : undefined
      }
      onLoadRuns={(automationId) => void loadRuns(automationId, orvletAgentService, true)}
      {...(platform.getIdleTaskSignals ? { readSignals: () => platform.getIdleTaskSignals!() } : {})}
      refreshKey={now}
    />
  );

  if (view.mode !== "list") {
    return (
      <>
        <AutomationEditView
          editing={view.mode === "edit" ? view.automation : null}
          initialDraft={view.mode === "create" ? view.draft : null}
          defaultWorkspacePath={workspacePath ?? ""}
          defaultWorkspaceIdentity={workspaceIdentity}
          saving={
            operationId?.startsWith("automation:create") ||
            operationId?.startsWith("automation:update") ||
            false
          }
          onBack={() => setView({ mode: "list" })}
          onSubmit={handleEditSubmit}
          onRunNow={(automation) => handleRunNow(automation, "editor")}
          onToggle={handleToggle}
          onDelete={(automation) => handleDelete(automation, "editor")}
          onDismissMissed={(automation) => void handleDismissMissed(automation)}
          missedRunAt={
            view.mode === "edit"
              ? (automations.find((entry) => entry.automationId === view.automation.automationId)?.missedRunAt ?? null)
              : null
          }
          moveThreadCandidates={
            view.mode === "edit"
              ? (() => {
                  const cache = useTaskQueryCacheStore.getState();
                  const archivedKeys = new Set<string>();
                  for (const result of Object.values(cache.resultsByQueryKey)) {
                    if (result.descriptor.kind === "archived") {
                      for (const key of result.taskKeys) archivedKeys.add(key);
                    }
                  }
                  return Object.entries(cache.taskMetaByEntityKey)
                    .filter(
                      ([entityKey, task]) =>
                        !archivedKeys.has(entityKey) &&
                        (task.workspaceIdentity?.trim() || task.workspacePath) ===
                          view.automation.workspaceKey,
                    )
                    .map(([, task]) => ({
                      taskId: task.taskId,
                      title: task.title || task.taskId,
                    }));
                })()
              : undefined
          }
          onMoveToThread={
            view.mode === "edit"
              ? async (nextTargetTaskId) => {
                  const ok = await updateAutomation(
                    view.automation.automationId,
                    { targetTaskId: nextTargetTaskId },
                    orvletAgentService,
                  );
                  if (!ok) {
                    throw new Error(
                      useAutomationManagementStore.getState().error ??
                        "Could not move scheduled task to the chosen thread.",
                    );
                  }
                  const updated = useAutomationManagementStore
                    .getState()
                    .automations.find(
                      (entry) => entry.automationId === view.automation.automationId,
                    );
                  if (updated) {
                    setView({ mode: "edit", automation: updated });
                  }
                }
              : undefined
          }
          runsEntry={view.mode === "edit" ? runsCache[view.automation.automationId] : undefined}
          onLoadRuns={() => {
            if (view.mode === "edit")
              void loadRuns(view.automation.automationId, orvletAgentService, true);
          }}
          onDeleteRun={(runId) => {
            if (view.mode === "edit") {
              void deleteRun(view.automation.automationId, runId, orvletAgentService);
            }
          }}
          onCancelRun={(runId) => {
            if (view.mode === "edit") {
              void cancelRun(view.automation.automationId, runId, orvletAgentService);
            }
          }}
          onMarkRunsRead={
            view.mode === "edit" ? () => markRunsRead(view.automation.automationId, orvletAgentService) : undefined
          }
          onArchiveRuns={
            view.mode === "edit" ? () => archiveRuns(view.automation.automationId, orvletAgentService) : undefined
          }
          onUnarchiveRuns={
            view.mode === "edit" ? () => unarchiveRuns(view.automation.automationId, orvletAgentService) : undefined
          }
          onOpenSession={
            view.mode === "edit" && onOpenSession
              ? (sessionId, target) => {
                  // Running the history of the jumping entrance before no navigation rebounds from the parent layer access, resulting even run.sessionId
                  // Menu hides "Jump to Session" when run was executed externally. A session of another
                  // project of a multi-project task opens in that project (ledger row 1908).
                  onOpenSession({
                    sessionId,
                    workspacePath: target?.workspacePath ?? view.automation.workspacePath,
                    workspaceIdentity: target ? target.workspaceIdentity : view.automation.workspaceIdentity,
                  });
                }
              : undefined
          }
        />
      </>
    );
  }

  // Page title header.
  // alongside, 30/34 The followers h1 Page title level; subtitles change with the label.
  const pageHeader = (
    <div className="flex flex-col border-b border-border/75 pb-4">
      <AutomationsPageTitle
        workflowTabEnabled={dynamicWorkflowEnabled}
        value={pageTab}
        onValueChange={setPageTab}
        description={
          <p className="max-w-[70ch] text-ui-sm leading-5 text-foreground-subtle">
            {intl.formatMessage({
              id:
                pageTab === "workflow"
                  ? "workflows.hub.description"
                  : hasAnyTasks
                    ? "automations.description.populated"
                    : "automations.description",
            })}
          </p>
        }
      />
    </div>
  );

  if (pageTab === "workflow") {
    return (
      <SavedWorkflowsSection
        serverWorkflow={serverWorkflow}
        header={pageHeader}
        workspacePath={workspacePath}
        workspaceIdentity={workspaceIdentity}
        onNavigateToLaunchedRun={onNavigateToLaunchedRun}
        onCreateViaChat={onCreateViaChat}
        onOpenWorkflowRun={onOpenWorkflowRun}
        onOpenWorkflowArtifact={onOpenWorkflowArtifact}
        openWorkflow={openWorkflow}
        onOpenWorkflowConsumed={onOpenWorkflowConsumed}
      />
    );
  }

  return (
    <div data-automations-content className="flex flex-col">
      {pageHeader}

      {/* Tab: Scheduled the permanent; Idle Only appearing in the gray life or when there is a free-time stock, no longer provided All The mixed view.
         The task is set up to the right side ( 4866-1735);Opening of the entrance to the Grand Canyon ( 4889-2013),Do not repeat the top bar button. */}
      {visibleTabs.length > 0 ? (
        <div className="mt-6 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <span className="text-ui-lg font-medium text-foreground">
              {intl.formatMessage({ id: "automations.tabs.scheduled" })}
            </span>
          </div>
          <div className="flex items-center gap-3">
            <ControlHintTooltip
              title={intl.formatMessage({
                id: refreshing ? "automations.refreshing" : "automations.refresh",
              })}
            >
              <Button
                type="button"
                variant="outline"
                size="icon"
                aria-label={intl.formatMessage({ id: "automations.refresh" })}
                onClick={() => void handleRefresh()}
                disabled={refreshing}
              >
                <AutomationRefreshIcon
                  className={cn("size-3.5", refreshing && "animate-spin")}
                  aria-hidden="true"
                />
              </Button>
            </ControlHintTooltip>
            <AutomationCreateDropdown
              onViaChat={handleCreateViaChat}
              onManually={handleCreateManually}
            />
          </div>
        </div>
      ) : null}

      {/* Status screening: timely / All in a group (all in a group) / in the middle / Completed / Failure, only in the present tab It appears when a task.
         Style along the top wall tab Capsules, but the letter and the inner edge are smaller to reflect the level. */}
      {visibleTabs.length > 0 && hasVisibleTaskCards ? (
        <div
          className="mt-3 flex flex-wrap items-center gap-1.5"
          data-testid={TID_AUTOMATIONS_STATUS_FILTER}
        >
          {AUTOMATION_STATUS_FILTERS.map((key) => (
            <button
              key={key}
              type="button"
              aria-pressed={statusFilter === key}
              className={cn(
                "rounded-md px-2.5 py-0.5 text-ui-sm font-medium transition-colors",
                statusFilter === key
                  ? "bg-selected text-foreground"
                  : "text-foreground-subtle hover:bg-hover hover:text-foreground",
              )}
              onClick={() => setStatusFilter(key)}
            >
              {intl.formatMessage({ id: `automations.statusFilter.${key}` })}
            </button>
          ))}
          {selectFinishedAutomations(automations).length > 0 ? (
            <button
              type="button"
              className="ml-auto rounded-md px-2.5 py-0.5 text-ui-sm font-medium text-foreground-subtle transition-colors hover:bg-hover hover:text-foreground"
              onClick={() => void handleClearFinished()}
            >
              {intl.formatMessage({ id: "automations.clearFinished.action" })}
            </button>
          ) : null}
        </div>
      ) : null}

      {loading && automations.length === 0 ? (
        <div className="mt-8 flex h-40 items-center justify-center">
          <Spinner className="size-5" />
        </div>
      ) : (
        <div
          className={cn(
            "flex flex-col gap-6",
            hasAnyTasks ? "mt-5" : "mt-6",
          )}
        >
          <div className="flex w-full flex-col gap-4">
            {/* Keep-awake is global and mirrors General settings. Show it above task cards,
                while preserving the layout of the empty state. */}
            {hasAnyTasks ? (
              <AutomationKeepAwakeNotice
                checked={sharedSettings?.keepAwakeWhileRunning ?? false}
                showGeneralSettingsLink={Boolean(isDesktop)}
                onChange={(value) =>
                  void updateSharedSettings({
                    keepAwakeWhileRunning: value,
                  })
                }
              />
            ) : null}

            {/* go off All Two types of tasks after mixing view are no longer shared grid; Keep that point mark the task area starting point. */}
            <div data-automations-task-grid className="contents">
              {/* Task created: Real-time tasks created by the current project(All of). Put the entire card into the editor.
                 The time task tab The entire timely task area (card)/The empty state/It is not rendered through dialogue. */}
              {scheduledAutomations.length > 0 ? (
                <section className="flex w-full flex-col gap-4">
                  <div className="flex items-center justify-between">
                    <h2 className="text-ui-base font-medium leading-5 text-foreground-subtle">
                      {intl.formatMessage({ id: "automations.createdLabel" })}
                    </h2>
                    {/* none tab Create the entrance on the right side of the area title; there is tab The line-time entrance is already on the top bar, avoid repeating. */}
                    {visibleTabs.length === 0 ? (
                      <AutomationCreateDropdown
                        onViaChat={handleCreateViaChat}
                        onManually={handleCreateManually}
                      />
                    ) : null}
                  </div>
                  {visibleAutomations.length === 0 ? (
                    <AutomationStatusFilterEmpty />
                  ) : (
                    // Flat rows (DESIGN.md "Page shell"): one schedule per row between hairlines, no card boxes.
                    <SectionRows
                      data-testid={TID_AUTOMATIONS_LIST}
                      className={cn(
                        // At most eight 132px rows show at once; a longer list scrolls inside its own region.
                        visibleAutomations.length > 8 && "max-h-[1064px] overflow-y-auto overscroll-contain",
                      )}
                    >
                      {visibleAutomations.map((automation) => {
                        const status = resolveAutomationStatusKind(automation);
                        const hasFailure = hasAutomationFailureState(automation);
                        const statusMeta = STATUS_META[status];
                        const StatusIcon = statusMeta.icon;
                        const scheduleText = describeAutomationCardSchedule(automation, intl);
                        const formattedNextRun = formatAutomationCardNextRun(
                          automation.nextRunAt,
                          now,
                          intl,
                        );
                        // completed/paused/The failure is not going forward, but the limited task is done
                        // Avoid displaying misleading next-run timestamp when automation is disabled.
                        // The unfailed cards only add the next running time, the rest only show the frequency summary.
                        const scheduleCardBaseText =
                          status === "active" && !hasFailure && formattedNextRun
                            ? `${scheduleText} · ${intl.formatMessage(
                                { id: "automations.nextRun" },
                                { when: formattedNextRun },
                              )}`
                            : scheduleText;
                        const scheduleCardText = scheduleCardBaseText;
                        // Card Showing is timely + the number of manually delivered times; maxRuns Only a timely plan,
                        // As a subsidiary, it makes users misleading that “Out immediately” also consumes a limited amount of task.
                        const runCountText = intl.formatMessage(
                          { id: "automations.runCount" },
                          { count: String(automation.runCount) },
                        );
                        const busy = operationId?.endsWith(`:${automation.automationId}`) ?? false;
                        // completed The limited submission is naturally over and cannot be passed Restart and resurrection;
                        // failed It is only possible to restore the terminal, allowing the user to manually reboot the next run.
                        const canRestart = canRestartAutomation(automation);
                        const canToggle = canToggleAutomation(automation);
                        return (
                          <div
                            key={automation.automationId}
                            data-testid={TID_AUTOMATION_CARD}
                            // The whole card opens the editor with the pointer; keyboard and screen
                            // readers use the title button, so the card's own controls (menu, missed
                            // notice) are not nested inside another button.
                            onClick={() => setView({ mode: "edit", automation })}
                            className={cn(
                              "group relative flex min-h-0 cursor-pointer gap-3 overflow-hidden rounded-md px-3 py-3 text-left transition-colors",
                              status === "completed" ? "opacity-60" : "hover:bg-surface-hover",
                            )}
                          >
                            <div className="flex h-full min-w-0 flex-1 flex-col gap-3">
                              <button
                                type="button"
                                className="block w-full truncate rounded-sm pr-12 text-left text-ui-base font-medium leading-5 text-foreground focus-visible:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                                onClick={(event) => {
                                  event.stopPropagation();
                                  setView({ mode: "edit", automation });
                                }}
                              >
                                {automation.title}
                              </button>
                              {typeof automation.missedRunAt === "number" ? (
                                // specs/scheduled-tasks.md: the `ask` policy's missed run, in place of
                                // the prompt summary (the card height is fixed).
                                <AutomationMissedNotice
                                  compact
                                  missedRunAt={automation.missedRunAt}
                                  busy={busy}
                                  onRunNow={() => void handleRunNow(automation)}
                                  onDismiss={() => void handleDismissMissed(automation)}
                                />
                              ) : (
                                <p className="text-wrap-phrase line-clamp-2 h-10 text-ui-base font-normal leading-5 text-foreground-subtle">
                                  {automationPromptSummary(automation.prompt)}
                                </p>
                              )}
                              <div className="mt-auto flex h-6 min-w-0 items-center gap-2 text-ui-base leading-5">
                                <div className="flex min-w-0 flex-1 items-center gap-2">
                                  {hasFailure ? (
                                    <>
                                      <span className="inline-flex shrink-0 items-center py-0.5 pl-1 pr-2 font-normal text-destructive">
                                        <span className="flex size-5 shrink-0 items-center justify-center">
                                          <TriangleAlert
                                            className="size-4"
                                            strokeWidth={1.33}
                                            aria-hidden="true"
                                          />
                                        </span>
                                        <span className="pl-1">
                                          {intl.formatMessage({
                                            id: "automations.lifecycle.failed",
                                          })}
                                        </span>
                                      </span>
                                      {/* Failure is only shown cron Prohibition, forbidden to be expired nextRunAt Wrong to “Follow the next time”. */}
                                      <span className="inline-flex min-w-0 items-center rounded-md bg-success/10 py-0.5 pl-1 pr-2 font-normal text-success opacity-40">
                                        <span className="flex size-5 shrink-0 items-center justify-center">
                                          <AutomationClockIcon
                                            className="size-4"
                                            aria-hidden="true"
                                          />
                                        </span>
                                        <span className="truncate pl-1">{scheduleCardText}</span>
                                      </span>
                                    </>
                                  ) : status === "active" ? (
                                    <AutomationScheduleBadge
                                      text={scheduleCardText}
                                      icon={
                                        <StatusIcon
                                          className="size-4 shrink-0"
                                          strokeWidth={1.33}
                                          aria-hidden="true"
                                        />
                                      }
                                    />
                                  ) : (
                                    <>
                                      <span
                                        className={cn(
                                          "inline-flex shrink-0 items-center gap-1 font-normal",
                                          statusMeta.className,
                                        )}
                                      >
                                        <span className="flex size-5 shrink-0 items-center justify-center">
                                          <StatusIcon
                                            className="size-4 shrink-0"
                                            strokeWidth={1.33}
                                            aria-hidden="true"
                                          />
                                        </span>
                                        {intl.formatMessage({
                                          id: `automations.lifecycle.${status}`,
                                        })}
                                      </span>
                                      {status === "paused" || status === "completed" ? (
                                        /* suspended/After completion the shift is no longer advanced, only showing cron Summary, not displayed nextRunAt. */
                                        <AutomationScheduleBadge
                                          dimmed
                                          text={scheduleCardText}
                                          icon={
                                            <AutomationClockIcon
                                              className="size-4"
                                              aria-hidden="true"
                                            />
                                          }
                                        />
                                      ) : null}
                                    </>
                                  )}
                                </div>
                                <span
                                  className={cn(
                                    "inline-flex shrink-0 items-center whitespace-nowrap rounded-md bg-surface px-1.5 py-0.5 text-ui-base font-normal text-foreground-subtle",
                                    (hasFailure || status === "paused") && "opacity-40",
                                  )}
                                >
                                  {runCountText}
                                </span>
                              </div>
                            </div>

                            <div className="absolute right-3 top-3 flex items-center gap-1">
                              {busy ? <Spinner className="size-3.5" /> : null}
                              <AutomationActionsMenu
                                automation={automation}
                                busy={busy}
                                canRestart={canRestart}
                                canToggle={canToggle}
                                onRunNow={handleRunNow}
                                onEdit={(target) => setView({ mode: "edit", automation: target })}
                                onToggle={handleToggle}
                                onRestart={handleRestart}
                                onDelete={handleDelete}
                              />
                            </div>
                          </div>
                        );
                      })}
                    </SectionRows>
                  )}
                </section>
              ) : (
                <div className="py-1">
                  <Empty
                    data-automations-empty-state
                    className="items-start px-0 py-2 text-left"
                    icon={<AutomationClockIcon className="size-4" aria-hidden="true" />}
                    title={intl.formatMessage({ id: "automations.empty.title" })}
                    description="Create a recurring prompt or start from one of the ready-made ideas below."
                    action={
                      <AutomationCreateDropdown
                        onViaChat={handleCreateViaChat}
                        onManually={handleCreateManually}
                      />
                    }
                  />
                </div>
              )}
            </div>

            {/* The empty keeps the awakening line after the big empty card. */}
            {!hasAnyTasks ? (
              <AutomationKeepAwakeNotice
                checked={sharedSettings?.keepAwakeWhileRunning ?? false}
                showGeneralSettingsLink={Boolean(isDesktop)}
                onChange={(value) =>
                  void updateSharedSettings({
                    keepAwakeWhileRunning: value,
                  })
                }
              />
            ) : null}
          </div>

          {/* Bundled local templates: choosing one only prefills the create form; nothing is scheduled until saved. */}
          <section data-automations-scheduled-templates className="flex w-full flex-col gap-3 pt-2">
            <h2 className="text-ui-lg font-medium text-foreground">
              {intl.formatMessage({ id: "automations.moreIdeas" })}
            </h2>
            <SectionRows>
              {BUNDLED_AUTOMATION_TEMPLATES.map((template) => {
                return (
                  <button
                    key={template.id}
                    type="button"
                    data-automation-template-id={template.id}
                    onClick={() => handleUseTemplate(template)}
                    className="group flex w-full flex-col items-start gap-2 overflow-hidden rounded-md px-3 py-3 text-left transition-colors hover:bg-hover"
                  >
                    <div className="flex w-full min-w-0 items-start gap-2.5">
                      <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-surface text-foreground-subtle transition-colors group-hover:text-foreground">
                        <AutomationScheduledTemplateIcon name={template.icon} />
                      </span>
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <span className="block text-ui-base font-medium leading-5 text-foreground">
                          {template.title}
                        </span>
                        <span className="block text-ui-sm font-normal tabular-nums text-foreground-subtlest">
                          {describeAutomationCardSchedule({ cronExpr: template.cronExpr }, intl)}
                        </span>
                      </div>
                      <ChevronRightIcon
                        className="mt-0.5 size-4 shrink-0 text-foreground-subtle transition-transform duration-150 group-hover:translate-x-0.5 group-hover:text-foreground"
                        aria-hidden="true"
                      />
                    </div>
                    <p className="line-clamp-2 w-full pl-[2.375rem] text-ui-sm font-normal leading-5 text-foreground-subtle">
                      {template.description}
                    </p>
                  </button>
                );
              })}
            </SectionRows>
          </section>

          {workspacePath ? idleTaskPanel : null}
        </div>
      )}
    </div>
  );
}
