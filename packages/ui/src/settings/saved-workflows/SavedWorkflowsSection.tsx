import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { SavedWorkflowLiveRunsPanel } from "./SavedWorkflowLiveRunsPanel.js";
import type { ServerWorkflowWorkbenchProps } from "../../workflows/index.js";
import { Plus } from "lucide-react";
import {
  TID_WORKFLOWS_CREATE_VIA_CHAT,
  TID_WORKFLOWS_EMPTY,
  TID_WORKFLOWS_REFRESH,
  resolveWorkspaceKey,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Spinner } from "@/components/ui/spinner.js";
import { cn } from "@/components/lib/utils.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { useTabStore } from "@/store/TabStoreProvider.js";
import {
  buildAutomationWorkspaceOptions,
  type AutomationWorkspaceOption,
} from "@/settings/automationWorkspaceOptions.js";
import { AutomationRefreshIcon } from "@/settings/AutomationDesignPrimitives.js";
import { SETTINGS_FRAME_CONTENT_CLASSNAME } from "@/settings/SettingsPageParts.js";
import { useSettingsOpenWorkspace } from "@/settings/SettingsOpenWorkspaceContext.js";
import { buildSavedWorkflowCreatePrompt } from "@/settings/saved-workflows/savedWorkflowLaunchPrompt.js";
import { SavedWorkflowProjectGroup } from "@/settings/saved-workflows/SavedWorkflowProjectGroup.js";
import { SavedWorkflowGlobalGroup } from "@/settings/saved-workflows/SavedWorkflowGlobalGroup.js";
import { NewVisualWorkflowView } from "@/settings/saved-workflows/visual-editor/NewVisualWorkflowView.js";
import type { SavedWorkflowLaunchTarget } from "@/settings/saved-workflows/useSavedWorkflowLauncher.js";
import type {
  SavedWorkflowGroupState,
  SavedWorkflowProjectTarget,
  SavedWorkflowsOpenArtifactParams,
  SavedWorkflowsOpenRunParams,
} from "@/settings/saved-workflows/savedWorkflowContract.js";
export type {
  SavedWorkflowProjectTarget,
  SavedWorkflowsOpenArtifactParams,
  SavedWorkflowsOpenRunParams,
  SavedWorkflowLaunchTarget,
};
/** Deep link target: default project (compatible with old calls lacking scope), or global (no workspaceKey). */
export type SavedWorkflowsOpenTarget =
  | { scope?: "project"; workspaceKey: string; name: string }
  | { scope: "global"; name: string };
interface SavedWorkflowsSectionProps {
  /** Page (title change) + subtitle; only rendered in the list, while the detail page occupies the whole page as the timely task editing page. */
  header?: ReactNode;
  serverWorkflow?: Omit<ServerWorkflowWorkbenchProps, "workspacePath" | "workspaceIdentity">;
  /** Activity workspace: used only to mark "current" and create a global empty target. */
  workspacePath?: string | null;
  workspaceIdentity?: string;
  /** "Operation »= GUI direct start": accepted, then switch to a new session afterwards. */
  onNavigateToLaunchedRun?: (target: SavedWorkflowLaunchTarget, sessionId: string) => void;
  /** "Created via chat"/"Modified in chat": only pre-fills a draft, not sent; target = Projects (the empty activity project for a card collection) */
  onCreateViaChat?: (prompt: string, target: SavedWorkflowProjectTarget) => void;
  /** Run history "See instances": switch to the originating session and open the instance details page. */
  onOpenWorkflowRun?: (params: SavedWorkflowsOpenRunParams) => void;
  /** Products chip → `workflow-artifact` tab. */
  onOpenWorkflowArtifact?: (params: SavedWorkflowsOpenArtifactParams) => void;
  /** The deep link jumps directly to the detail page; the positioning is passed in by the caller. Project requires workspaceKey; global only requires name. */
  openWorkflow?: SavedWorkflowsOpenTarget | null;
  onOpenWorkflowConsumed?: () => void;
}
type SavedWorkflowsView =
  | { mode: "list" }
  | { mode: "new-visual" }
  | { mode: "detail"; scope: "project"; workspaceKey: string; name: string }
  | { mode: "detail"; scope: "global"; name: string };

/** The global group readiness is keyed by the fixed key `"global"`; project groups are keyed by workspaceKey. */
const GLOBAL_READINESS_KEY = "global";

function resolveOptionKey(option: AutomationWorkspaceOption): string {
  return resolveWorkspaceKey({
    workspacePath: option.workspacePath,
    ...(option.workspaceIdentity ? { workspaceIdentity: option.workspaceIdentity } : {}),
  });
}

/**
 * Saved workflow center: the "Global" group is fixed at the top;
 * the page only has an update counter, load mode, and per-group details; "Project" = `buildAutomationWorkspaceOptions`.
 */
export function SavedWorkflowsSection({
  header,
  serverWorkflow,
  workspacePath,
  workspaceIdentity,
  onNavigateToLaunchedRun,
  onCreateViaChat,
  onOpenWorkflowRun,
  onOpenWorkflowArtifact,
  openWorkflow,
  onOpenWorkflowConsumed,
}: SavedWorkflowsSectionProps) {
  const { intl, locale } = useOrvletIntl();
  const openWorkspace = useSettingsOpenWorkspace();
  const tabs = useTabStore((store) => store.tabs);
  const projects = useMemo(() => buildAutomationWorkspaceOptions(tabs), [tabs]);
  // Whole-group operations / move: only local projects are targeted; remote workspaces are filtered out.
  const localProjects = useMemo(
    () => projects.filter((project) => !project.remoteSessionId),
    [projects],
  );

  const [view, setView] = useState<SavedWorkflowsView>({ mode: "list" });
  const [refreshSeq, setRefreshSeq] = useState(0);
  const [readiness, setReadiness] = useState<Record<string, SavedWorkflowGroupState>>({});

  // Activity workspace (passed in via the caller prop): shows the "current" label, and produces the default target of the global group dropdown and the global empty state.
  const activeKey = useMemo(
    () =>
      workspacePath
        ? resolveWorkspaceKey({
            workspacePath,
            ...(workspaceIdentity ? { workspaceIdentity } : {}),
          })
        : null,
    [workspaceIdentity, workspacePath],
  );

  const handleStateChange = useCallback((key: string, next: SavedWorkflowGroupState) => {
    setReadiness((current) => {
      const prev = current[key];
      if (
        prev &&
        prev.loaded === next.loaded &&
        prev.empty === next.empty &&
        prev.count === next.count
      ) {
        return current;
      }
      return { ...current, [key]: next };
    });
  }, []);

  // Group "Move to project": after a document is moved, both groups are refetched; moving content between the two groups does not modify the project group ("promote to global").
  // This is just a session; the global files are saved by the model, and only the global group returns them by watching the global group's directory.
  const handleMoved = useCallback(() => setRefreshSeq((seq) => seq + 1), []);

  // The deep link: falls through to the corresponding detail page via openWorkflow, then consumes it. If the project is not among the candidates, it is only consumed and does not jump.
  const consumedRef = useRef<SavedWorkflowsOpenTarget | null>(null);
  useEffect(() => {
    if (!openWorkflow) {
      consumedRef.current = null;
      return;
    }
    if (consumedRef.current === openWorkflow) return;
    consumedRef.current = openWorkflow;
    if (openWorkflow.scope === "global") {
      setView({ mode: "detail", scope: "global", name: openWorkflow.name });
    } else if (
      projects.some((project) => resolveOptionKey(project) === openWorkflow.workspaceKey)
    ) {
      setView({
        mode: "detail",
        scope: "project",
        workspaceKey: openWorkflow.workspaceKey,
        name: openWorkflow.name,
      });
    }
    onOpenWorkflowConsumed?.();
  }, [onOpenWorkflowConsumed, openWorkflow, projects]);

  // Project details: after the project is opened, return to the list (via an effect, not by calling setState during render).
  useEffect(() => {
    if (
      view.mode === "detail" &&
      view.scope === "project" &&
      !projects.some((project) => resolveOptionKey(project) === view.workspaceKey)
    ) {
      setView({ mode: "list" });
    }
  }, [projects, view]);

  // The goal of creating the global empty card: the event project, the event project is not the first candidate in the candidate (project file is created).
  const emptyCardTarget = useMemo<SavedWorkflowProjectTarget | null>(() => {
    const active = projects.find((project) => resolveOptionKey(project) === activeKey);
    const target = active ?? projects[0];
    if (!target) return null;
    return {
      workspacePath: target.workspacePath,
      ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
    };
  }, [activeKey, projects]);

  const handleCreateFromEmpty = useCallback(() => {
    if (!emptyCardTarget) return;
    onCreateViaChat?.(buildSavedWorkflowCreatePrompt(locale), emptyCardTarget);
  }, [emptyCardTarget, locale, onCreateViaChat]);

  const globalGroupCommonProps = {
    refreshSeq,
    onStateChange: handleStateChange,
    onNavigateToLaunchedRun,
    onCreateViaChat,
    onOpenWorkflowRun,
    onOpenWorkflowArtifact,
    localProjects,
    activeProjectKey: activeKey,
    onMoved: handleMoved,
  };

  if (view.mode === "new-visual") {
    return (
      <NewVisualWorkflowView
        projects={localProjects}
        initialProjectKey={
          activeKey !== null && localProjects.some((project) => resolveOptionKey(project) === activeKey)
            ? activeKey
            : null
        }
        onBack={() => setView({ mode: "list" })}
        onCreated={(workspaceKey, name) => {
          setRefreshSeq((seq) => seq + 1);
          setView({ mode: "detail", scope: "project", workspaceKey, name });
        }}
      />
    );
  }
  // Details: only rendering the set selected (it renderes the whole page details inside), without a page / The tools.
  if (view.mode === "detail" && view.scope === "global") {
    return (
      <SavedWorkflowGlobalGroup
        {...globalGroupCommonProps}
        mode={{ kind: "detail", name: view.name }}
        onOpenDetail={(name) => setView({ mode: "detail", scope: "global", name })}
        onBack={() => setView({ mode: "list" })}
      />
    );
  }
  if (view.mode === "detail") {
    const project = projects.find((candidate) => resolveOptionKey(candidate) === view.workspaceKey);
    if (project) {
      return (
        <SavedWorkflowProjectGroup
          key={view.workspaceKey}
          project={project}
          isCurrent={activeKey === view.workspaceKey}
          refreshSeq={refreshSeq}
          mode={{ kind: "detail", name: view.name }}
          onStateChange={handleStateChange}
          onOpenDetail={(name) =>
            setView({ mode: "detail", scope: "project", workspaceKey: view.workspaceKey, name })
          }
          onBack={() => setView({ mode: "list" })}
          onNavigateToLaunchedRun={onNavigateToLaunchedRun}
          onCreateViaChat={onCreateViaChat}
          onOpenWorkflowRun={onOpenWorkflowRun}
          onOpenWorkflowArtifact={onOpenWorkflowArtifact}
        />
      );
    }
    // The project is closed after the details are opened: above effect sets view Re-position as a list, here first fall back to the list rendering.
  }

  const globalReady = readiness[GLOBAL_READINESS_KEY];
  const anyLoaded =
    Boolean(globalReady?.loaded) ||
    projects.some((project) => readiness[resolveOptionKey(project)]?.loaded);
  // All-time empty cards only view the project group: all the project groups are loaded and empty times appear, ignoring all-time emissions/and full.
  const allProjectsLoaded =
    projects.length > 0 &&
    projects.every((project) => readiness[resolveOptionKey(project)]?.loaded);
  const allProjectsEmpty =
    allProjectsLoaded && projects.every((project) => readiness[resolveOptionKey(project)]?.empty);
  // Total number next to the title = The number of legal work flows of each loaded group (including the general group) and the number of legal working flows.
  const totalCount = projects.reduce(
    (sum, project) => {
      const entry = readiness[resolveOptionKey(project)];
      return sum + (entry?.loaded ? entry.count : 0);
    },
    globalReady?.loaded ? globalReady.count : 0,
  );

  return (
    <div data-automations-content className={cn(SETTINGS_FRAME_CONTENT_CLASSNAME, "flex flex-col")}>
      {header}
      {serverWorkflow && workspacePath ? (
        <SavedWorkflowLiveRunsPanel key={activeKey} {...serverWorkflow}
          workspacePath={workspacePath} workspaceIdentity={workspaceIdentity} />
      ) : null}

      <div className="mt-8 flex items-center justify-between">
        <h2 className="text-ui-lg font-medium leading-5 text-foreground">
          {intl.formatMessage({ id: "workflows.hub.sectionTitle" })}
          {totalCount > 0 ? (
            <span className="ml-1 font-normal text-foreground-subtlest">{totalCount}</span>
          ) : null}
        </h2>
        <div className="flex items-center gap-2">
        {localProjects.length > 0 ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-icon="inline-start"
            data-testid="workflows-new-visual"
            onClick={() => setView({ mode: "new-visual" })}
          >
            <Plus className="size-3.5" aria-hidden="true" />
            {intl.formatMessage({ id: "visualWorkflow.new.button" })}
          </Button>
        ) : null}
        <ControlHintTooltip title={intl.formatMessage({ id: "workflows.hub.refresh" })}>
          <Button
            type="button"
            variant="outline"
            size="icon"
            aria-label={intl.formatMessage({ id: "workflows.hub.refresh" })}
            data-testid={TID_WORKFLOWS_REFRESH}
            onClick={() => setRefreshSeq((seq) => seq + 1)}
          >
            <AutomationRefreshIcon className="size-3.5" aria-hidden="true" />
          </Button>
        </ControlHintTooltip>
        </div>
      </div>

      {!anyLoaded ? (
        <div className="mt-8 flex h-40 items-center justify-center">
          <Spinner className="size-5" />
        </div>
      ) : null}

      {/* Groups are always charged to be charged and returned each (not ready) / Rendering within the project group null; The entire group is also displayed);
         The first screen spinner Just cover up, not block the loading. the overall group is constantly top, the project group is under it. */}
      <div className={cn("flex flex-col", anyLoaded ? "mt-5" : "hidden")}>
        {allProjectsEmpty && globalReady?.empty ? null : (
          <SavedWorkflowGlobalGroup
            {...globalGroupCommonProps}
            hideCreate={allProjectsEmpty}
            mode={{ kind: "list" }}
            onOpenDetail={(name) => setView({ mode: "detail", scope: "global", name })}
            onBack={() => setView({ mode: "list" })}
          />
        )}

        {projects.length === 0 ? (
          <p className="mt-8 text-ui-base text-foreground-subtlest">
            {intl.formatMessage({ id: "workflows.hub.noWorkspace" })}{" "}
            {openWorkspace ? (
              <Button type="button" variant="link" size="sm" onClick={openWorkspace}>
                Open project…
              </Button>
            ) : null}
          </p>
        ) : allProjectsEmpty ? (
          <div
            data-testid={TID_WORKFLOWS_EMPTY}
            className="mt-4 border-y border-border/75 py-6"
          >
            <div className="flex flex-col items-start gap-4 text-left">
              <div className="flex flex-col items-start gap-1">
                <p className="text-ui-base font-medium leading-5 text-foreground">
                  {intl.formatMessage({ id: "workflows.hub.empty.title" })}
                </p>
                <p className="max-w-[54ch] text-ui-sm leading-5 text-foreground-subtle">
                  {intl.formatMessage({ id: "workflows.hub.empty.hint" })}
                </p>
              </div>
              <Button
                type="button"
                size="sm"
                data-icon="inline-start"
                data-testid={TID_WORKFLOWS_CREATE_VIA_CHAT}
                onClick={handleCreateFromEmpty}
              >
                <Plus className="size-3.5" aria-hidden="true" />
                {intl.formatMessage({ id: "workflows.hub.createViaChat" })}
              </Button>
            </div>
          </div>
        ) : null}

        {projects.map((project) => {
          const workspaceKey = resolveOptionKey(project);
          return (
            <SavedWorkflowProjectGroup
              key={workspaceKey}
              project={project}
              isCurrent={activeKey === workspaceKey}
              refreshSeq={refreshSeq}
              mode={{ kind: "list" }}
              onStateChange={handleStateChange}
              onOpenDetail={(name) =>
                setView({ mode: "detail", scope: "project", workspaceKey, name })
              }
              onBack={() => setView({ mode: "list" })}
              onNavigateToLaunchedRun={onNavigateToLaunchedRun}
              onCreateViaChat={onCreateViaChat}
              onOpenWorkflowRun={onOpenWorkflowRun}
              onOpenWorkflowArtifact={onOpenWorkflowArtifact}
            />
          );
        })}
      </div>
    </div>
  );
}
