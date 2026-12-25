/* eslint-disable max-lines -- Side pane tab maintenance centers on the open, reuse, close, and order rules for Browser/Git/CodeViewer/Treemapping/Whiteboard; splitting it up requires synchronously migrating the existing memory recovery logic. */
import { createUuid, type BrowserTabResidencyState } from "@orvlet/shared";
import { inferMediaPreview, isPptxPreviewPath, type CodeViewerSource } from "@/lib/codeViewer.js";
import { normalizeCodeViewerSource } from "@/lib/codeViewerSource.js";
import type { ArtifactSidePaneTab } from "@/artifacts/artifactSidePaneTab.js";
import type { SidePaneGroupNode, SidePaneRegion } from "@/lib/sidePaneGroupTree.js";

export interface BrowserSidePaneTab {
  id: string;
  type: "browser";
  /** The time to which the opened tab's frozen conversation belongs; null indicates draft state. */
  ownerTaskId?: string | null;
  /** Workspace isolation key (workspaceIdentity || workspacePath). */
  workspaceKey?: string | null;
  remoteSessionId?: string | null;
  faviconUrl?: string | null;
  initialUrl?: string | null;
  /** Popup triggered by Agent-controlled pages; do not apply persistent display preferences from human browsers. */
  agentOpened?: boolean;
  /** Native claim stamp; ready updates preserve the ordinary shell and its guest. */
  browserId?: string;
  browserGeneration?: number;
  /**
   * Browser profile Main chose for this tab (specs/browser-use.md); fixed when the tab is first
   * created. Absent means the shared profile. A temporary signed-out session's partition never
   * falls back to the shared or a persistent profile.
   */
  partition?: string;
  openedAt?: number;
  title?: string | null;
  residency?: BrowserTabResidencyState;
  residencyGeneration?: number;
}

export type BrowserSidePaneMetadata = Partial<Pick<BrowserSidePaneTab, "faviconUrl" | "title">>;

export const BROWSER_USE_OPERATION_INDICATOR_DURATION_MS = 5_000;

/** One per window: the active workspace's Work chat (specs/bot-rooms.md, slice 1g). */
export interface WorkChatSidePaneTab {
  id: "work-chat";
  type: "work-chat";
  ownerTaskId?: string | null;
  workspaceKey?: string | null;
  openedAt?: number;
}

export interface GitSidePaneTab {
  id: "git";
  type: "git";
  ownerTaskId?: string | null;
  workspaceKey?: string | null;
  openedAt?: number;
}

export interface CodeViewerSidePaneTab {
  id: string;
  type: "code-viewer";
  ownerTaskId?: string | null;
  workspaceKey?: string | null;
  openedAt?: number;
  source: CodeViewerSource;
  sourceKey: string | null;
  /**
   * A preview tab (specs/side-pane-preview-tab.md): shown in italics, replaced in place by the
   * next single-click open, and made a normal tab by a double click, an edit, or a click on it
   * while it is active.
   */
  preview?: boolean;
}

export type TreemappingSidePaneSource =
  | { kind: "current" }
  | { kind: "message"; messageId: string; turnIndex?: number };

export interface TreemappingSidePaneTab {
  id: "treemapping";
  type: "treemapping";
  ownerTaskId?: string | null;
  workspaceKey?: string | null;
  openedAt?: number;
  source?: TreemappingSidePaneSource;
}

export interface WhiteboardSidePaneTab {
  id: string;
  type: "whiteboard";
  ownerTaskId?: string | null;
  workspaceKey?: string | null;
  boardId: string;
  openedAt?: number;
  title: string;
}

export interface ModelTrajectorySidePaneTab {
  id: string;
  type: "model-trajectory";
  ownerTaskId?: string | null;
  workspaceKey?: string | null;
  openedAt?: number;
  /** The target task/session id; model-io matches by id. */
  taskId: string;
  title?: string | null;
}

export interface DeveloperToolsSidePaneTab {
  id: "developer-tools";
  type: "developer-tools";
  ownerTaskId?: string | null;
  workspaceKey?: string | null;
  openedAt?: number;
}

/** The Run and Debug pane (specs/debug-workbench.md); one per workspace. */
export interface RunDebugSidePaneTab {
  id: "run-debug";
  type: "run-debug";
  ownerTaskId?: string | null;
  workspaceKey?: string | null;
  openedAt?: number;
}

/** Read-only Specs tree (specs/spec-graph.md); one per workspace. */
export interface SpecsSidePaneTab {
  id: "specs";
  type: "specs";
  ownerTaskId?: string | null;
  workspaceKey?: string | null;
  openedAt?: number;
}

/** Notes with pages and subpages (specs/notes-pages.md); one per workspace. */
export interface NotesSidePaneTab {
  id: "notes";
  type: "notes";
  ownerTaskId?: string | null;
  workspaceKey?: string | null;
  openedAt?: number;
}

/** Find in files and replace (specs/find-in-files.md); one per workspace. */
export interface FindInFilesSidePaneTab {
  id: "find-in-files";
  type: "find-in-files";
  ownerTaskId?: string | null;
  workspaceKey?: string | null;
  openedAt?: number;
}

export interface TerminalSidePaneTab {
  id: string;
  type: "terminal";
  ownerTaskId?: string | null;
  workspaceKey?: string | null;
  openedAt?: number;
  title: string;
  cwd?: string;
  remoteSessionId?: string | null;
  /** Runs the Orvlet TUI of a terminal handoff instead of a shell (specs/terminal-handoff.md). */
  handoffId?: string;
  /** A command line placed at the new shell's prompt, never executed (row 3197). */
  initialInput?: string;
}

/** browser-use controlled browser view (renderer `<webview>` + main CDP). */
export interface BrowserUseSidePaneTab {
  id: string;
  type: "browser-use";
  ownerTaskId?: string | null;
  workspaceKey?: string | null;
  remoteSessionId?: string | null;
  sessionId: string;
  /** Main-process distributed opaque IAB tab identity; also the webview attach key. */
  tabId: string;
  /**
   * Browser profile Main chose for this tab (specs/browser-use.md, "Browser profiles"); fixed when
   * the tab is first created. Absent means the shared profile.
   */
  partition?: string;
  browserId?: string;
  browserGeneration?: number;
  /** Background acquisition cannot become selected through region fallback. */
  deferAutomaticSelection?: true;
  openedAt?: number;
  title?: string | null;
  faviconUrl?: string | null;
  residency?: BrowserTabResidencyState;
  residencyGeneration?: number;
  /** The last time an agent browser-use UI instruction terminated. */
  browserUseOperationUntil?: number;
  /** Model layout commands match the single-tone version; the target view rebuilds the ResizeObserver baseline from this. */
  browserUseResizeBaselineVersion?: number;
}

export interface OpenBackgroundBashSideTabRequest {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  rootSessionId: string;
  sessionId: string;
  workId: string;
  title: string;
}

export interface BackgroundBashSidePaneTab extends OpenBackgroundBashSideTabRequest {
  id: string;
  type: "bash-output";
  workspaceKey: string;
  ownerTaskId: string;
  openedAt?: number;
}

export interface OpenBackgroundTasksSideTabRequest {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  /** The task: the root session whose background work the tab lists. */
  rootSessionId: string;
  /** A background work to expand when the tab opens (specs/background-tasks.md). */
  focusWorkId?: string;
}

/** One per task: everything running in the background for it (specs/background-tasks.md). */
export interface BackgroundTasksSidePaneTab {
  id: string;
  type: "background-tasks";
  ownerTaskId: string;
  workspaceKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  rootSessionId: string;
  focusWorkId?: string;
  /** Bumped on every open request so the pane re-applies `focusWorkId`. */
  focusRequest?: number;
  openedAt?: number;
}

export interface OpenAgentOfficeSideTabRequest {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  /** The task: the root session whose agents the office seats. */
  rootSessionId: string;
}

export interface OpenSessionInfoSideTabRequest {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  /** The task whose session the pane describes. */
  rootSessionId: string;
}

/** One per task: where it runs, its context, connectors, outputs and running work (specs/session-info-panel.md). */
export interface SessionInfoSidePaneTab {
  id: string;
  type: "session-info";
  ownerTaskId: string;
  workspaceKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  rootSessionId: string;
  openedAt?: number;
}

/** One per task: the live pixel office of its real agents (specs/agent-office.md). */
export interface AgentOfficeSidePaneTab {
  id: string;
  type: "agent-office";
  ownerTaskId: string;
  workspaceKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  rootSessionId: string;
  openedAt?: number;
}

export interface OpenDeviceScreenSideTabRequest {
  workspacePath: string;
  workspaceIdentity?: string;
  /** The task the tab belongs to. */
  rootSessionId: string;
  /** The device to show; absent opens the device list. */
  device?: { platform: "ios" | "android" | "vnc"; id: string; name: string };
  /** The device list tab this choice replaces (it is closed). */
  replaceTabId?: string;
}

/** One running simulator or emulator screen, or the device list (specs/device-tools.md). */
export interface DeviceScreenSidePaneTab {
  id: string;
  type: "device-screen";
  ownerTaskId: string;
  workspaceKey: string;
  platform?: "ios" | "android" | "vnc";
  deviceId?: string;
  deviceName?: string;
  openedAt?: number;
}

export interface SubagentSessionSidePaneTab {
  id: string;
  type: "subagent-session";
  ownerTaskId?: string | null;
  openedAt?: number;
  workspaceKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  rootSessionId: string;
  parentSessionId: string;
  childSessionId: string;
  subagentType: string;
  title: string;
}

export interface SubagentDirectorySidePaneTab {
  id: string;
  type: "subagent-directory";
  ownerTaskId?: string | null;
  openedAt?: number;
  workspaceKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  rootSessionId: string;
  parentSessionId: string;
}

export interface SelectionSideChatPaneTab {
  id: string;
  type: "selection-side-chat";
  ownerTaskId?: string | null;
  openedAt?: number;
  workspaceKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  parentSessionId: string;
  childSessionId: string;
  ordinal: number;
}

export interface PlanDetailSidePaneTab {
  id: string;
  type: "plan-detail";
  ownerTaskId?: string | null;
  openedAt?: number;
  workspaceKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  parentSessionId: string;
  toolCallId: string;
  markdown: string;
  planFilePath?: string;
}

export interface OpenPlanDetailSideTabRequest {
  parentSessionId: string;
  toolCallId: string;
  markdown: string;
  planFilePath?: string;
}

/**
 * Tab for the workflow run details page.
 *
 * Identity is **run** (`runId`), not the tool call that started it: once CreateWorkflow opens only one run,
 * but run is the shared key of the engine, journal and `cancelBackgroundWork {workId}`
 * (`workId ≡ taskId ≡ runId`). `toolCallId` still has to be included — the Statistical Cause Graph on that tool call line
 * is displayed in the detail page; look for it in the parent session's Projects.
 *
 * ## This tab intentionally has **no GC**; do not add it
 *
 * The two recycling rules that seem natural are both wrong:
 *
 * - **A run being eliminated by `WORKFLOW_RUNS_LIMITS.maxRuns` (8) should not close it.** The event log on the detail page is
 *   **journal**, not `workflowRuns`; an eliminated run loses only real-time overload state, its event logs
 *   still **complete** — this is the scene the user will leave the tab in (see how a run runs once it is finished).
 *   Automatic shutdown is the same as destroying the only permanent view of a finished run. Elimination only downgrades the detail page to
 *   "an empty state no longer within the scope of real-time tracking"; to be honest, what is lost is the real-time state, run itself does not disappear.
 * - **Parent session edit / retry should not close it.** The run identity will not fail because the conversation is rewritten; at most that tool
 *   call line is not in the window — it is just downgraded to "no chart", not "this tab must disappear".
 *
 * Visibility has been narrowed by `parentSessionId` (along with plan-detail), so the tab will not go into any other conversation.
 * `syncSubagentSessionSidePaneTabs` recycling only works for subagent-session; do not expand it.
 */
export interface WorkflowRunSidePaneTab {
  id: string;
  type: "workflow-run";
  ownerTaskId?: string | null;
  openedAt?: number;
  workspaceKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  parentSessionId: string;
  toolCallId: string;
  runId: string;
  /** Displayed when opened frozen, only for projection absence (run eliminated / title at the bottom). */
  workflowName?: string;
  /** Anchor: when opening this tab, list all and scroll the bar to the top; the absence stops at the original. */
  focusPhaseId?: string;
}

export interface OpenWorkflowRunSideTabRequest {
  parentSessionId: string;
  toolCallId: string;
  runId: string;
  workflowName?: string;
  /** Anchor: when the detail page opens this tab, list all and scroll to the node. */
  phaseId?: string;
  /**
   * After "Configuration", the panel follows the workflow:
   * show this run's tab **locally** replaced by the new run's tab — same place, along with its name and affiliation. If there is no such
   * tab (it is closed), do nothing: the panel will not be reopened for this.
   */
  replaceRunId?: string;
}

/**
 * A dialogue workflow run directory tab.
 *
 * Identity is **Dialogue** (`parentSessionId`): one conversation has only one run directory, so repeated page footer clicks
 * focus on the same tab — and combine with `subagent-directory`.
 *
 * This tab carries no run data: the directory page itself reads a journal page through `parentSessionId` (the run directory
 * cold summary is shown in the tab "When rebooting, open a reboot tab"
 * as a list of expired items, and it exists exactly for the moment after reboot.
 */
export interface WorkflowRunDirectorySidePaneTab {
  id: string;
  type: "workflow-directory";
  ownerTaskId?: string | null;
  openedAt?: number;
  workspaceKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  parentSessionId: string;
}

export interface OpenWorkflowRunDirectorySideTabRequest {
  parentSessionId: string;
}

/**
 * a dwf actor The example transcript tab.
 *
 * Identity is **actor session**: An example of a real lasting session, so `actorSessionId` It is tab The identity.
 * `runId` / `siteId` / `ordinal` are taken together for the title, search and review — they are the journal key,
 * and the session id is made by the run service from `(runId, actorRef)`, not reverse-engineered by the renderer.
 *
 * ## Why is**The Independent Type**, Not to give `subagent-session` Add a variable label
 *
 * `syncSubagentSessionSidePaneTabs` will be removed `childSessionId` Not in `validChildSessionIds`
 * in subagent tab, while actor session**Never there**That collection (it is not a sub-intelligence sub-session)
 * The type equals: father session subagent This is updated every time tab I can only repair it. - I can only teach it
 * Recycling recognizes the variable mark, that is, the same work volume, simply hides the unchanged in the recycling logic.
 *
 * The other two are also fighting: subagent tab The visibility is `rootSessionId` The Closed ( actor tab to be
 * `parentSessionId`, same workflow-run), while `lastActiveSubagentTabByRootRef` by
 * `rootSessionId` remembers the active tab — actor tabs have no root session, and should not have one.
 *
 * ## GC: same `workflow-run`, **no**, Don’t add
 *
 * actor The session is run It continues to exist after it ends (this is the permanent discharge replacement) durable-audit). run being 8-run
 * cap phase-out, parent session edit/retry, and run settlement — none of the three should close a still-readable transcript.
 * Visibility has been `parentSessionId` It is shortened, so it will not disappear into any other dialogue.
 */
export interface WorkflowActorSessionSidePaneTab {
  id: string;
  type: "workflow-actor-session";
  ownerTaskId?: string | null;
  openedAt?: number;
  workspaceKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  parentSessionId: string;
  runId: string;
  /**
   * Actor session id: only to read the session in SessionPane. **May be absent** — a pill that has not yet started
   * has no session when opened; on press, find it in real-time projections and heal itself. Identity is not here, it is in (runId, siteId, ordinal).
   */
  actorSessionId?: string;
  /** actor The site id The number: and runId Together is tab The identity, never involved in the name. */
  siteId: string;
  ordinal: number;
  /** The name in the script (`agent("reviewer")`); Analysis does not get the literal volume when absent, the title goes to the locality. */
  actorName?: string;
}

export interface OpenWorkflowActorSessionSideTabRequest {
  parentSessionId: string;
  runId: string;
  /** The session that was known at the time of opening id; Unstarted locations are absent. */
  actorSessionId?: string;
  siteId: string;
  ordinal: number;
  actorName?: string;
}

export interface OpenScopedWorkflowActorSessionSideTabRequest extends OpenWorkflowActorSessionSideTabRequest {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
}

/**
 * The **script transcript** tab of a workflow run:
 * every call to `files.*` / `git.*` / `world.run` in the script is rendered back into a tool card.
 *
 * It is at the same logical level as the actor transcript (both answer "what one participant in the run did"), but a workspace has no session,
 * so it is its own type rather than a variant of the actor tab: the panel does not embed SessionPane, but instead takes two journal queries
 * for its own card. Its identity is **(workspace, parent session, run)** — one tab per run, no matter where it is opened from;
 * `focusPhaseId` is only a landing point (scroll to the first card of that phase), re-applied each time it is opened.
 *
 * GC: same as `workflow-actor-session`, **none** — the journal continues to exist after the run ends, and this view is
 * narrowed by the visibility of `parentSessionId` after auditing.
 */
export interface WorkflowWorkspaceSidePaneTab {
  id: string;
  type: "workflow-workspace";
  ownerTaskId?: string | null;
  openedAt?: number;
  workspaceKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  parentSessionId: string;
  /** Start this run The tool calls id: The static chart (stage name, step label) is hanged on that line, and workflow-run tab The same way. */
  toolCallId: string;
  runId: string;
  /** The exhibition name that is frozen when it is opened, only the title is covered when the exhibition is absent. */
  workflowName?: string;
  /** Point of departure: roll to the first card of this station; still not arrived station falls to the end. */
  focusPhaseId?: string;
}

export interface OpenWorkflowWorkspaceSideTabRequest {
  parentSessionId: string;
  toolCallId: string;
  runId: string;
  workflowName?: string;
  phaseId?: string;
}

export interface OpenScopedWorkflowWorkspaceSideTabRequest extends OpenWorkflowWorkspaceSideTabRequest {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
}

/**
 * a dwf **Products**View the full size tab.
 *
 * ⚠ The term: here artifact It is a script `artifact.*` Published to the user to see the product (a file) / A piece markdown /
 * one one journal The signs that are drawn out,**not**The engine inside `RunSettlement.artifact` The “Scripture Top”
 * Return of value.”
 *
 * Identity is **(run, Products id)**, No version: the same product is a new version of the same thing, repeatedly released, and once again
 * should be**Focus is open tab and to the latest version**, Not to dissolve v1 / v2 Two of tab.`version` Therefore only
 * The starting point when opening (notification) chip / The center chip Not with version number, absence is the latest version), the head of the version step-in
 * This is the real version of navigation.
 *
 * ## GC: same `workflow-run`, **no**, Don’t add
 *
 * The artifact's bytes were written at release time (the agreement was signed, so one of the 8-run cap
 * evictions of the whole dialogue, or an edit rewriting the run, does not matter: the artifact is still **fully readable** — it is the user who will take this tab
 * The scene is visible `parentSessionId` and shortened, tab It will not go into any other conversation.
 */
export interface WorkflowArtifactSidePaneTab {
  id: string;
  type: "workflow-artifact";
  ownerTaskId?: string | null;
  openedAt?: number;
  workspaceKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  parentSessionId: string;
  runId: string;
  /** Products id (The scripture in the scripture,`[A-Za-z0-9_.-]` ≤ 64). */
  artifactId: string;
  /** The version when opened; absent means the latest version. **Not part of tab identity** — see the type note. */
  version?: number;
  /** The display name that is frozen when opened, only as the metadata is absent (cold recovery) / old CLI)The title is at the bottom. */
  title?: string;
}

export interface OpenWorkflowArtifactSideTabRequest {
  parentSessionId: string;
  runId: string;
  artifactId: string;
  version?: number;
  title?: string;
  /**
   * The latest version contentType (The summary on the surface can be brought with).`useAppPanels.handleOpenWorkflowArtifact`
   * According to the decision html The product is directly opened by the browser tab or opening the product tab; The absence is the product tab.
   */
  contentType?: string;
  /**
   * Workspace relative path. Only already merged journal The surface ( run The side board is taken; when the absence
   * `handleOpenWorkflowArtifact` checks the journal itself — the summary intentionally does not carry it (state size).
   */
  sourcePath?: string;
}

export interface OpenScopedWorkflowArtifactSideTabRequest extends OpenWorkflowArtifactSideTabRequest {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
}

export interface OpenScopedWorkflowRunSideTabRequest extends OpenWorkflowRunSideTabRequest {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
}

export interface OpenScopedWorkflowRunDirectorySideTabRequest extends OpenWorkflowRunDirectorySideTabRequest {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
}

export interface OpenScopedPlanDetailSideTabRequest extends OpenPlanDetailSideTabRequest {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
}

export interface OpenSelectionSideChatRequest {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  parentSessionId: string;
  childSessionId: string;
  /** active child When it has been determined that it does not exist, the host atom replaces the corresponding old tab. */
  replacesChildSessionId?: string;
}

export interface OpenSubagentSideTabRequest {
  rootSessionId?: string;
  parentSessionId: string;
  childSessionId: string;
  subagentType: string;
  title: string;
}

export interface OpenSubagentDirectorySideTabRequest {
  rootSessionId?: string;
  parentSessionId: string;
}

export interface OpenScopedSubagentDirectorySideTabRequest extends OpenSubagentDirectorySideTabRequest {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
}

export interface SyncSubagentSessionTabsRequest {
  rootSessionId: string;
  parentSessionId: string;
  validChildSessionIds: readonly string[];
}

export interface OpenScopedSubagentSideTabRequest extends OpenSubagentSideTabRequest {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
}

export type WorkspaceSidePaneTab =
  | BackgroundBashSidePaneTab
  | BackgroundTasksSidePaneTab
  | AgentOfficeSidePaneTab
  | SessionInfoSidePaneTab
  | DeviceScreenSidePaneTab
  | BrowserSidePaneTab
  | GitSidePaneTab
  | WorkChatSidePaneTab
  | CodeViewerSidePaneTab
  | TreemappingSidePaneTab
  | WhiteboardSidePaneTab
  | ModelTrajectorySidePaneTab
  | DeveloperToolsSidePaneTab
  | RunDebugSidePaneTab
  | FindInFilesSidePaneTab
  | SpecsSidePaneTab
  | NotesSidePaneTab
  | TerminalSidePaneTab
  | BrowserUseSidePaneTab
  | SubagentSessionSidePaneTab
  | SubagentDirectorySidePaneTab
  | SelectionSideChatPaneTab
  | PlanDetailSidePaneTab
  | WorkflowRunSidePaneTab
  | WorkflowRunDirectorySidePaneTab
  | WorkflowActorSessionSidePaneTab
  | WorkflowWorkspaceSidePaneTab
  | WorkflowArtifactSidePaneTab
  | ArtifactSidePaneTab;

/**
 * Browser/browser-use The page and CDP The life cycle depends `<webview>` Continuous connection DOM.
 * The panel must still be charged when it is overlaped or cut to another dialogue, only clearly closed tab can destroy the page status.
 */
export function shouldMountSidePaneContent(
  isVisible: boolean,
  tabs: readonly WorkspaceSidePaneTab[],
): boolean {
  return (
    isVisible ||
    tabs.some(
      (tab) => tab.type === "browser" || tab.type === "browser-use" || tab.type === "bash-output",
    )
  );
}

export function shouldMountBrowserTabGuest(
  tab: BrowserSidePaneTab | BrowserUseSidePaneTab,
): boolean {
  return tab.residency !== "suspended" && tab.residency !== "suspend-pending";
}

export interface WorkspaceSidePaneState {
  tabs: WorkspaceSidePaneTab[];
  /** The tab activated last, in either region (specs/side-pane-layout.md). */
  activeTabId: string;
  /** Tabs placed in the lower region; absent or empty means a single region. */
  lowerTabIds?: string[];
  /** The tab the upper region showed last (used when `activeTabId` is in the lower region). */
  upperActiveTabId?: string;
  /** The tab the lower region showed last (used when `activeTabId` is in the upper region). */
  lowerActiveTabId?: string;
  /** Explicit empty-group/focus state, scoped to the existing workspace and task owner. */
  regionSplit?: {
    workspaceKey: string | null;
    ownerTaskId: string | null;
    target: SidePaneRegion;
    root?: SidePaneGroupNode;
    tabRegions?: Record<string, SidePaneRegion>;
    activeTabIds?: Partial<Record<SidePaneRegion, string>>;
  } | null;
}

export function normalizeWorkspaceSidePaneState(
  current: WorkspaceSidePaneState | null,
): WorkspaceSidePaneState | null {
  if (!current) {
    return null;
  }

  // Treemapping Current needs to be hidden from the side bar. The old version may have already treemapping tab
  // Written in workspace grade side pane Memory, here in the state boundary unified filter, to avoid recovery after entrance continues to appear.
  const filteredTabs = current.tabs.filter((tab) => tab.type !== "treemapping");
  if (filteredTabs.length === 0) {
    return current.regionSplit ? { ...current, tabs: [], activeTabId: "" } : null;
  }

  // More Introduction `ordinal` Assistant dialogue created before tab (HMR/The old memory status of the window) is not
  // Fields, direct participation getNextSelectionSideChatOrdinal will get NaN/undefined and create the title
  // Number conflict. here in the state border parent The group fills up the minimum available number and keep the number unchanged.
  let migratedOrdinal = false;
  const tabs = filteredTabs.map((tab, index, allTabs) => {
    if (tab.type !== "selection-side-chat" || Number.isInteger(tab.ordinal)) {
      return tab;
    }
    // allTabs The rounds have been filled tab Replaced by the original, natural belt number ordinal Participation in the occupation judgment.
    const used = new Set(
      allTabs.flatMap((candidate) =>
        candidate.type === "selection-side-chat" &&
        candidate.workspaceKey === tab.workspaceKey &&
        candidate.parentSessionId === tab.parentSessionId &&
        Number.isInteger(candidate.ordinal)
          ? [candidate.ordinal]
          : [],
      ),
    );
    let ordinal = 1;
    while (used.has(ordinal)) ordinal += 1;
    migratedOrdinal = true;
    const migrated: SelectionSideChatPaneTab = { ...tab, ordinal };
    allTabs[index] = migrated;
    return migrated;
  });

  const activeTabId =
    current.activeTabId === "" || tabs.some((tab) => tab.id === current.activeTabId)
      ? current.activeTabId
      : tabs[tabs.length - 1]!.id;
  if (
    !migratedOrdinal &&
    tabs.length === current.tabs.length &&
    activeTabId === current.activeTabId
  ) {
    return current;
  }

  return {
    // Keep the region placement (specs/side-pane-layout.md); stale ids are pruned by the reconcile step.
    ...current,
    tabs,
    activeTabId,
  };
}

function createBrowserSidePaneTab(options?: {
  tabId?: string;
  initialUrl?: string | null;
  ownerTaskId?: string | null;
  workspaceKey?: string | null;
  remoteSessionId?: string | null;
  agentOpened?: boolean;
  partition?: string;
}): BrowserSidePaneTab {
  return {
    id: options?.tabId ?? `browser:${createUuid()}`,
    type: "browser",
    ...(options?.ownerTaskId !== undefined ? { ownerTaskId: options.ownerTaskId } : {}),
    ...(options?.workspaceKey !== undefined ? { workspaceKey: options.workspaceKey } : {}),
    // human tab Never written in the past remoteSessionId, while stampSidePaneTabsOwnership only supplement
    // ownerTaskId-undefined tabs — everything created by opening a link (terminal URL / popup / share)
    // permanently misses the field. The renderer attach side will use workspaceRemoteSessionId as the fallback, frozen at main's
    // owner, close The side is tab The empty value is right, scope After the disapproval tab It can never be closed again. creation is frozen.
    ...(options?.remoteSessionId ? { remoteSessionId: options.remoteSessionId } : {}),
    ...(options?.partition ? { partition: options.partition } : {}),
    faviconUrl: null,
    initialUrl: options?.initialUrl ?? null,
    ...(options?.agentOpened ? { agentOpened: true } : {}),
    openedAt: Date.now(),
    title: null,
  };
}

function createGitSidePaneTab(): GitSidePaneTab {
  return { id: "git", type: "git", openedAt: Date.now() };
}

function createWorkChatSidePaneTab(): WorkChatSidePaneTab {
  return { id: "work-chat", type: "work-chat", openedAt: Date.now() };
}

function createModelTrajectorySidePaneTab(options: {
  taskId: string;
  title?: string | null;
}): ModelTrajectorySidePaneTab {
  return {
    // The same task Repeat the same tab, Avoid repeated opening of several of the same trails.
    id: `model-trajectory:${options.taskId}`,
    type: "model-trajectory",
    openedAt: Date.now(),
    taskId: options.taskId,
    title: options.title ?? null,
  };
}

function createDeveloperToolsSidePaneTab(): DeveloperToolsSidePaneTab {
  return {
    id: "developer-tools",
    type: "developer-tools",
    openedAt: Date.now(),
  };
}

function createRunDebugSidePaneTab(): RunDebugSidePaneTab {
  return {
    id: "run-debug",
    type: "run-debug",
    openedAt: Date.now(),
  };
}

function createFindInFilesSidePaneTab(): FindInFilesSidePaneTab {
  return {
    id: "find-in-files",
    type: "find-in-files",
    openedAt: Date.now(),
  };
}

function createNotesSidePaneTab(): NotesSidePaneTab {
  return { id: "notes", type: "notes", openedAt: Date.now() };
}

function createSpecsSidePaneTab(): SpecsSidePaneTab {
  return {
    id: "specs",
    type: "specs",
    openedAt: Date.now(),
  };
}

function createTerminalSidePaneTab(options: {
  title: string;
  cwd?: string;
  remoteSessionId?: string | null;
  handoffId?: string;
  initialInput?: string;
}): TerminalSidePaneTab {
  return {
    id: `terminal:${createUuid()}`,
    type: "terminal",
    openedAt: Date.now(),
    title: options.title,
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(options.remoteSessionId ? { remoteSessionId: options.remoteSessionId } : {}),
    ...(options.handoffId ? { handoffId: options.handoffId } : {}),
    ...(options.initialInput ? { initialInput: options.initialInput } : {}),
  };
}

/**
 * Clears a terminal tab's one-time prompt prefill (specs/onboarding.md, row 3197) after its PTY
 * consumed it. A later shell in the same tab therefore never retypes the command.
 */
export function clearTerminalInitialInput(
  current: WorkspaceSidePaneState | null,
  tabId: string,
): WorkspaceSidePaneState | null {
  if (!current) return current;
  const index = current.tabs.findIndex(
    (tab) => tab.id === tabId && tab.type === "terminal" && tab.initialInput !== undefined,
  );
  if (index === -1) return current;
  const tabs = [...current.tabs];
  const { initialInput: _initialInput, ...tab } = tabs[index] as TerminalSidePaneTab;
  tabs[index] = tab;
  return { ...current, tabs };
}

function encodeSidePaneTabIdPart(value: string): string {
  return encodeURIComponent(value);
}

function createSubagentSessionSidePaneTab(options: {
  workspaceKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  rootSessionId?: string;
  parentSessionId: string;
  childSessionId: string;
  subagentType: string;
  title: string;
}): SubagentSessionSidePaneTab {
  const rootSessionId = options.rootSessionId ?? options.parentSessionId;
  return {
    id: [
      "subagent-session",
      encodeSidePaneTabIdPart(options.workspaceKey),
      encodeSidePaneTabIdPart(rootSessionId),
      encodeSidePaneTabIdPart(options.childSessionId),
    ].join(":"),
    type: "subagent-session",
    openedAt: Date.now(),
    workspaceKey: options.workspaceKey,
    workspacePath: options.workspacePath,
    ...(options.workspaceIdentity ? { workspaceIdentity: options.workspaceIdentity } : {}),
    ...(options.remoteSessionId ? { remoteSessionId: options.remoteSessionId } : {}),
    rootSessionId,
    parentSessionId: options.parentSessionId,
    childSessionId: options.childSessionId,
    subagentType: options.subagentType,
    title: options.title.trim(),
  };
}

function createSubagentDirectorySidePaneTab(options: {
  workspaceKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  rootSessionId?: string;
  parentSessionId: string;
}): SubagentDirectorySidePaneTab {
  const rootSessionId = options.rootSessionId ?? options.parentSessionId;
  return {
    id: [
      "subagent-directory",
      encodeSidePaneTabIdPart(options.workspaceKey),
      encodeSidePaneTabIdPart(rootSessionId),
      encodeSidePaneTabIdPart(options.parentSessionId),
    ].join(":"),
    type: "subagent-directory",
    openedAt: Date.now(),
    workspaceKey: options.workspaceKey,
    workspacePath: options.workspacePath,
    ...(options.workspaceIdentity ? { workspaceIdentity: options.workspaceIdentity } : {}),
    ...(options.remoteSessionId ? { remoteSessionId: options.remoteSessionId } : {}),
    rootSessionId,
    parentSessionId: options.parentSessionId,
  };
}

function createSelectionSideChatPaneTab(
  options: OpenSelectionSideChatRequest & {
    workspaceKey: string;
    ordinal: number;
  },
): SelectionSideChatPaneTab {
  return {
    id: [
      "selection-side-chat",
      encodeSidePaneTabIdPart(options.workspaceKey),
      encodeSidePaneTabIdPart(options.parentSessionId),
      encodeSidePaneTabIdPart(options.childSessionId),
    ].join(":"),
    type: "selection-side-chat",
    openedAt: Date.now(),
    workspaceKey: options.workspaceKey,
    workspacePath: options.workspacePath,
    ...(options.workspaceIdentity ? { workspaceIdentity: options.workspaceIdentity } : {}),
    ...(options.remoteSessionId ? { remoteSessionId: options.remoteSessionId } : {}),
    parentSessionId: options.parentSessionId,
    childSessionId: options.childSessionId,
    ordinal: options.ordinal,
  };
}

function createPlanDetailSidePaneTab(
  options: OpenScopedPlanDetailSideTabRequest & { workspaceKey: string },
): PlanDetailSidePaneTab {
  return {
    id: [
      "plan-detail",
      encodeSidePaneTabIdPart(options.workspaceKey),
      encodeSidePaneTabIdPart(options.parentSessionId),
      encodeSidePaneTabIdPart(options.toolCallId),
    ].join(":"),
    type: "plan-detail",
    openedAt: Date.now(),
    workspaceKey: options.workspaceKey,
    workspacePath: options.workspacePath,
    ...(options.workspaceIdentity ? { workspaceIdentity: options.workspaceIdentity } : {}),
    ...(options.remoteSessionId ? { remoteSessionId: options.remoteSessionId } : {}),
    parentSessionId: options.parentSessionId,
    toolCallId: options.toolCallId,
    markdown: options.markdown,
    ...(options.planFilePath ? { planFilePath: options.planFilePath } : {}),
  };
}

function createWorkflowRunSidePaneTab(
  options: OpenScopedWorkflowRunSideTabRequest & { workspaceKey: string },
): WorkflowRunSidePaneTab {
  return {
    // Structured id: The same run in the same workspace + Meeting is always the same tab, Repeat to click.
    id: [
      "workflow-run",
      encodeSidePaneTabIdPart(options.workspaceKey),
      encodeSidePaneTabIdPart(options.parentSessionId),
      encodeSidePaneTabIdPart(options.runId),
    ].join(":"),
    type: "workflow-run",
    openedAt: Date.now(),
    workspaceKey: options.workspaceKey,
    workspacePath: options.workspacePath,
    ...(options.workspaceIdentity ? { workspaceIdentity: options.workspaceIdentity } : {}),
    ...(options.remoteSessionId ? { remoteSessionId: options.remoteSessionId } : {}),
    parentSessionId: options.parentSessionId,
    toolCallId: options.toolCallId,
    runId: options.runId,
    ...(options.workflowName ? { workflowName: options.workflowName } : {}),
    ...(options.phaseId ? { focusPhaseId: options.phaseId } : {}),
  };
}

function createWorkflowRunDirectorySidePaneTab(
  options: OpenScopedWorkflowRunDirectorySideTabRequest & { workspaceKey: string },
): WorkflowRunDirectorySidePaneTab {
  return {
    // Structured id: One conversation is only one run The directory, so the page foot line repeated click and so focus on the same tab.
    id: [
      "workflow-directory",
      encodeSidePaneTabIdPart(options.workspaceKey),
      encodeSidePaneTabIdPart(options.parentSessionId),
    ].join(":"),
    type: "workflow-directory",
    openedAt: Date.now(),
    workspaceKey: options.workspaceKey,
    workspacePath: options.workspacePath,
    ...(options.workspaceIdentity ? { workspaceIdentity: options.workspaceIdentity } : {}),
    ...(options.remoteSessionId ? { remoteSessionId: options.remoteSessionId } : {}),
    parentSessionId: options.parentSessionId,
  };
}

function createWorkflowActorSessionSidePaneTab(
  options: OpenScopedWorkflowActorSessionSideTabRequest & { workspaceKey: string },
): WorkflowActorSessionSidePaneTab {
  return {
    // Structured id: The same place in the same place workspace + The conversation is always the same tab, Repeat to click.
    // Identity is (runId, siteId@ordinal) Not session id: tab Open before session exists (not started)
    // Pills), then from no meeting with two ends of the meeting open must fall to the same tab; runId in id I, two run of
    // The same name is not hit.
    id: [
      "workflow-actor-session",
      encodeSidePaneTabIdPart(options.workspaceKey),
      encodeSidePaneTabIdPart(options.parentSessionId),
      encodeSidePaneTabIdPart(options.runId),
      encodeSidePaneTabIdPart(`${options.siteId}@${options.ordinal}`),
    ].join(":"),
    type: "workflow-actor-session",
    openedAt: Date.now(),
    workspaceKey: options.workspaceKey,
    workspacePath: options.workspacePath,
    ...(options.workspaceIdentity ? { workspaceIdentity: options.workspaceIdentity } : {}),
    ...(options.remoteSessionId ? { remoteSessionId: options.remoteSessionId } : {}),
    parentSessionId: options.parentSessionId,
    runId: options.runId,
    ...(options.actorSessionId ? { actorSessionId: options.actorSessionId } : {}),
    siteId: options.siteId,
    ordinal: options.ordinal,
    ...(options.actorName ? { actorName: options.actorName } : {}),
  };
}

function createWorkflowWorkspaceSidePaneTab(
  options: OpenScopedWorkflowWorkspaceSideTabRequest & { workspaceKey: string },
): WorkflowWorkspaceSidePaneTab {
  return {
    // Structured id: (workspace, parent session, run). The stage is **not in** the id — a run's script transcript,
    // from plan Opening or from verify The site is the same tab, Just a different point.
    id: [
      "workflow-workspace",
      encodeSidePaneTabIdPart(options.workspaceKey),
      encodeSidePaneTabIdPart(options.parentSessionId),
      encodeSidePaneTabIdPart(options.runId),
    ].join(":"),
    type: "workflow-workspace",
    openedAt: Date.now(),
    workspaceKey: options.workspaceKey,
    workspacePath: options.workspacePath,
    ...(options.workspaceIdentity ? { workspaceIdentity: options.workspaceIdentity } : {}),
    ...(options.remoteSessionId ? { remoteSessionId: options.remoteSessionId } : {}),
    parentSessionId: options.parentSessionId,
    toolCallId: options.toolCallId,
    runId: options.runId,
    ...(options.workflowName ? { workflowName: options.workflowName } : {}),
    ...(options.phaseId ? { focusPhaseId: options.phaseId } : {}),
  };
}

function createWorkflowArtifactSidePaneTab(
  options: OpenScopedWorkflowArtifactSideTabRequest & { workspaceKey: string },
): WorkflowArtifactSidePaneTab {
  return {
    // Structured id: **No version**. The same product v1 and v2 It’s two moments of the same thing, click again
    // (Notification chip / The center chip / The side card) should only focus on the same tab And turn to the new version, not to be and dissolve two.
    id: [
      "workflow-artifact",
      encodeSidePaneTabIdPart(options.workspaceKey),
      encodeSidePaneTabIdPart(options.parentSessionId),
      encodeSidePaneTabIdPart(options.runId),
      encodeSidePaneTabIdPart(options.artifactId),
    ].join(":"),
    type: "workflow-artifact",
    openedAt: Date.now(),
    workspaceKey: options.workspaceKey,
    workspacePath: options.workspacePath,
    ...(options.workspaceIdentity ? { workspaceIdentity: options.workspaceIdentity } : {}),
    ...(options.remoteSessionId ? { remoteSessionId: options.remoteSessionId } : {}),
    parentSessionId: options.parentSessionId,
    runId: options.runId,
    artifactId: options.artifactId,
    ...(options.version === undefined ? {} : { version: options.version }),
    ...(options.title ? { title: options.title } : {}),
  };
}

function createWhiteboardSidePaneTab(options: {
  boardId: string;
  title: string;
}): WhiteboardSidePaneTab {
  return {
    id: `whiteboard:${options.boardId}`,
    type: "whiteboard",
    boardId: options.boardId,
    openedAt: Date.now(),
    title: options.title,
  };
}

function getCodeViewerTabSourceKey(source: CodeViewerSource): string | null {
  const workspaceScope = source.workspaceIdentity?.trim()
    ? source.workspaceIdentity.trim()
    : (source.workspacePath ?? "");
  const scopedKeyPrefix = workspaceScope ? `${workspaceScope}:` : "";
  // The document tree PPTX It is generally `file` source, Reference to reverse opening is using navigation intention
  // `pptx` source. previous key directly included source.type, Causes the same workspace The road was divided into two tab.
  // source type Only the entrance indicates, not the identity of the document; here is only one PPTX, Avoid expanding other type of preview.
  const resourceType =
    source.type === "pptx" || (source.type === "file" && isPptxPreviewPath(source.path))
      ? "pptx"
      : source.type === "media" || (source.type === "file" && inferMediaPreview(source.path))
        ? "media"
        : source.type;

  if (
    source.type === "file" ||
    source.type === "code-review" ||
    source.type === "image" ||
    source.type === "media" ||
    source.type === "pdf" ||
    source.type === "pptx"
  ) {
    return `${scopedKeyPrefix}${resourceType}:${source.path}`;
  }

  if (source.type === "text" && source.path) {
    return `${scopedKeyPrefix}${source.type}:${source.path}`;
  }

  if (source.type === "patch") {
    // file diff Only before path Recycled tab, resulting in the same file in different rounds patch
    // They cover each other and look like diff The panel only opens one tab”. here to take patch The summary included key,
    // to make different diff It can be stored simultaneously diff Repeat click is still available tab.
    return `${scopedKeyPrefix}patch:${source.path ?? source.title}:${hashCodeViewerContent(source.patch)}`;
  }

  if (source.type === "multi-file-diff") {
    return `${scopedKeyPrefix}multi-file-diff:${source.path ?? source.title}:${hashCodeViewerContent(`${source.beforeContent}\0${source.afterContent}`)}`;
  }

  return null;
}

function hashCodeViewerContent(content: string): string {
  let hash = 0;
  for (let index = 0; index < content.length; index += 1) {
    hash = (hash * 31 + content.charCodeAt(index)) | 0;
  }

  return Math.abs(hash).toString(36);
}

function createCodeViewerSidePaneTab(source: CodeViewerSource): CodeViewerSidePaneTab {
  const normalizedSource = normalizeCodeViewerSource(source);
  const sourceKey = getCodeViewerTabSourceKey(normalizedSource);
  return {
    id: sourceKey ? `code-viewer:${sourceKey}` : `code-viewer:${createUuid()}`,
    type: "code-viewer",
    openedAt: Date.now(),
    source: normalizedSource,
    sourceKey,
  };
}

function findTabIndexById(tabs: WorkspaceSidePaneTab[], tabId: string): number {
  return tabs.findIndex((tab) => tab.id === tabId);
}

function activateSidePaneTab(
  current: WorkspaceSidePaneState | null,
  tab: WorkspaceSidePaneTab,
): WorkspaceSidePaneState {
  if (!current) {
    return {
      tabs: [tab],
      activeTabId: tab.id,
    };
  }

  const existingIndex = findTabIndexById(current.tabs, tab.id);
  if (existingIndex >= 0) {
    const nextTabs = [...current.tabs];
    nextTabs[existingIndex] = tab;
    return {
      tabs: nextTabs,
      activeTabId: tab.id,
    };
  }

  return {
    tabs: [...current.tabs, tab],
    activeTabId: tab.id,
  };
}

export function getActiveSidePaneTab(
  current: WorkspaceSidePaneState | null,
): WorkspaceSidePaneTab | null {
  if (!current) {
    return null;
  }

  return current.tabs.find((tab) => tab.id === current.activeTabId) ?? null;
}

/** Take the draft null/undefined First, the side bar is separated by dialogue. */
export function sidePaneOwnerKey(taskId: string | null | undefined): string {
  return taskId ?? "__draft__";
}

const WORKSPACE_GLOBAL_SIDE_PANE_TAB_TYPES = new Set<WorkspaceSidePaneTab["type"]>([
  "git",
  "work-chat",
  "developer-tools",
  "run-debug",
  "find-in-files",
  "specs",
  "notes",
  "treemapping",
]);

function isWorkspaceGlobalSidePaneTab(tab: WorkspaceSidePaneTab): boolean {
  return WORKSPACE_GLOBAL_SIDE_PANE_TAB_TYPES.has(tab.type);
}

interface SidePaneVisibilityScope {
  workspaceKey: string | null;
  ownerTaskId: string | null;
}

function sidePaneTabMatchesWorkspace(
  tab: WorkspaceSidePaneTab,
  activeWorkspaceKey: string | null,
): boolean {
  return tab.workspaceKey == null || tab.workspaceKey === activeWorkspaceKey;
}

/**
 * New construction tab Freeze workspace and dialogue belongings when submitting to shared sidebar status.
 * browser-use The source of the incident, therefore, has been indicated tab Not to be present UI scope and cover.
 */
export function stampSidePaneTabsOwnership(
  state: WorkspaceSidePaneState | null,
  ownership: {
    ownerTaskId: string | null;
    workspaceKey: string | null;
    remoteSessionId?: string | null;
  },
): WorkspaceSidePaneState | null {
  if (!state) return state;
  let changed = false;
  const tabs = state.tabs.map((tab) => {
    if (tab.ownerTaskId !== undefined) return tab;
    changed = true;
    return {
      ...tab,
      ownerTaskId: ownership.ownerTaskId,
      workspaceKey: tab.workspaceKey ?? ownership.workspaceKey,
      ...((tab.type === "browser" || tab.type === "browser-use") && ownership.remoteSessionId
        ? { remoteSessionId: ownership.remoteSessionId }
        : {}),
    } as WorkspaceSidePaneTab;
  });
  return changed ? { ...state, tabs } : state;
}

const SESSION_BOUND_SIDE_PANE_TAB_TYPES = new Set<WorkspaceSidePaneTab["type"]>([
  "browser-use",
  "subagent-session",
  "subagent-directory",
  "bash-output",
  "background-tasks",
  "agent-office",
  "session-info",
  "selection-side-chat",
  "plan-detail",
  "workflow-run",
  "workflow-directory",
  "workflow-actor-session",
  "workflow-workspace",
  "workflow-artifact",
]);

/**
 * The first foreground message turned the new-task draft into `sessionId`: the draft's owner-scoped
 * tabs of this workspace now belong to that task (specs/browser-use.md, "Side pane tabs opened
 * before the task exists"). Workspace-wide and session-bound tabs are unchanged. Returns `current`
 * itself when nothing moved.
 */
export function adoptDraftSidePaneTabs(
  current: WorkspaceSidePaneState | null,
  target: { workspaceKey: string; sessionId: string },
): WorkspaceSidePaneState | null {
  if (!current || !target.sessionId) return current;
  let moved = false;
  const tabs = current.tabs.map((tab) => {
    if (
      tab.ownerTaskId != null ||
      !sidePaneTabMatchesWorkspace(tab, target.workspaceKey) ||
      isWorkspaceGlobalSidePaneTab(tab) ||
      SESSION_BOUND_SIDE_PANE_TAB_TYPES.has(tab.type)
    ) {
      return tab;
    }
    moved = true;
    return { ...tab, ownerTaskId: target.sessionId };
  });
  const split = current.regionSplit;
  const promoteSplit = split?.workspaceKey === target.workspaceKey && split.ownerTaskId === null;
  return moved || promoteSplit
    ? {
        ...current,
        tabs,
        ...(promoteSplit ? { regionSplit: { ...split, ownerTaskId: target.sessionId } } : {}),
      }
    : current;
}

function getVisibleSidePaneTabsByScope(
  tabs: WorkspaceSidePaneTab[],
  scope: SidePaneVisibilityScope,
): WorkspaceSidePaneTab[] {
  const ownerKey = sidePaneOwnerKey(scope.ownerTaskId);
  return tabs.filter((tab) => {
    if (!sidePaneTabMatchesWorkspace(tab, scope.workspaceKey)) return false;
    if (isWorkspaceGlobalSidePaneTab(tab)) return true;
    if (tab.type === "browser-use") return tab.sessionId === scope.ownerTaskId;
    if (
      tab.type === "subagent-session" ||
      tab.type === "subagent-directory" ||
      tab.type === "bash-output" ||
      tab.type === "background-tasks" ||
      tab.type === "agent-office" ||
      tab.type === "session-info"
    ) {
      return tab.rootSessionId === scope.ownerTaskId;
    }
    if (
      tab.type === "selection-side-chat" ||
      tab.type === "plan-detail" ||
      tab.type === "workflow-run" ||
      tab.type === "workflow-actor-session" ||
      tab.type === "workflow-workspace" ||
      tab.type === "workflow-artifact"
    ) {
      return tab.parentSessionId === scope.ownerTaskId;
    }
    return sidePaneOwnerKey(tab.ownerTaskId) === ownerKey;
  });
}

function resolveActiveTabForOwner(
  state: WorkspaceSidePaneState | null,
  scope: SidePaneVisibilityScope,
  preferredTabId?: string | null,
): string | null {
  if (!state) return null;
  const visibleTabs = getVisibleSidePaneTabsByScope(state.tabs, scope);
  if (visibleTabs.length === 0) return null;
  if (preferredTabId && visibleTabs.some((tab) => tab.id === preferredTabId)) {
    return preferredTabId;
  }
  if (visibleTabs.some((tab) => tab.id === state.activeTabId)) {
    return state.activeTabId;
  }
  return visibleTabs.at(-1)?.id ?? null;
}

/**
 * Dialogue scope Analysis at the same time active tab with the overlap.
 *
 * No target dialogue preferredTabId You can’t follow the previous conversation collapsed The state cannot be simple
 * With “visible” tab The user will be covered, otherwise the user will be A The initiative is taken after B Cut back A, will still be A The visible tab
 * Automatically launched. now the calling party enters the current dialogue initiative preference; only when there is no preference to follow the default ”you have” tab Started and no tab Take it.”
 */
export function resolveSidePaneScopeState(
  state: WorkspaceSidePaneState | null,
  scope: SidePaneVisibilityScope,
  preferredTabId?: string | null,
  collapsedPreference?: boolean,
): {
  sidePaneState: WorkspaceSidePaneState | null;
  isSidePaneCollapsed: boolean;
} {
  const activeTabId = resolveActiveTabForOwner(state, scope, preferredTabId);
  const explicitSplit =
    state?.regionSplit?.workspaceKey === scope.workspaceKey &&
    state?.regionSplit?.ownerTaskId === scope.ownerTaskId;
  return {
    sidePaneState:
      state && state.activeTabId !== (activeTabId ?? "")
        ? { ...state, activeTabId: activeTabId ?? "" }
        : state,
    isSidePaneCollapsed:
      activeTabId === null && !explicitSplit ? true : (collapsedPreference ?? false),
  };
}

export function restoreSidePaneTab(
  current: WorkspaceSidePaneState | null,
  tab: WorkspaceSidePaneTab,
): WorkspaceSidePaneState {
  return activateSidePaneTab(current, {
    ...tab,
    openedAt: tab.openedAt ?? Date.now(),
  });
}

function activateBrowserSidePane(
  current: WorkspaceSidePaneState | null,
  options?: {
    tabId?: string;
    initialUrl?: string | null;
    forceNew?: boolean;
    ownerTaskId?: string | null;
    workspaceKey?: string | null;
    remoteSessionId?: string | null;
    agentOpened?: boolean;
    partition?: string;
  },
): WorkspaceSidePaneState {
  if (!options?.forceNew && !options?.tabId && !options?.initialUrl) {
    const ownerKey = sidePaneOwnerKey(options?.ownerTaskId);
    const existingBrowserTab = current?.tabs.find(
      (tab): tab is BrowserSidePaneTab =>
        tab.type === "browser" && sidePaneOwnerKey(tab.ownerTaskId) === ownerKey,
    );
    if (existingBrowserTab) {
      return activateSidePaneTab(current, existingBrowserTab);
    }
  }

  return activateSidePaneTab(current, createBrowserSidePaneTab(options));
}

export function openBrowserSidePane(
  current: WorkspaceSidePaneState | null,
  options?: {
    tabId?: string;
    initialUrl?: string | null;
    ownerTaskId?: string | null;
    workspaceKey?: string | null;
    remoteSessionId?: string | null;
    activate?: boolean;
    agentOpened?: boolean;
    partition?: string;
  },
): WorkspaceSidePaneState {
  const next = activateBrowserSidePane(current, {
    ...options,
    forceNew: true,
  });
  if (options?.activate !== false) return next;
  return { ...next, activeTabId: current?.activeTabId ?? "" };
}

/**
 * the same workspace/owner Recognize the same one URL of browser tab.
 *
 * The calling (`useAppPanels`)Needed**first**Know the point tab of id You can send a navigation request to it, so search and open
 * Divide into two steps: here to place,`openOrActivateBrowserSidePaneByUrl` The same judgment, and the same judgement, and the two parts,
 * It does not appear to check A, Open is B".
 */
export function findBrowserSidePaneTabByUrl(
  current: WorkspaceSidePaneState | null,
  options: {
    initialUrl: string;
    ownerTaskId?: string | null;
    workspaceKey?: string | null;
  },
): BrowserSidePaneTab | undefined {
  const ownerKey = sidePaneOwnerKey(options.ownerTaskId);
  return current?.tabs.find(
    (tab): tab is BrowserSidePaneTab =>
      tab.type === "browser" &&
      tab.initialUrl === options.initialUrl &&
      sidePaneOwnerKey(tab.ownerTaskId) === ownerKey &&
      sidePaneTabMatchesWorkspace(tab, options.workspaceKey ?? null),
  );
}

/**
 * URL Key to: the same workspace/session The same one URL Only activated tab.
 *
 * Two callers: share handover links, and html artifacts directly. The two are the same word — "Take me to this
 * Address, instead of “Open a browser again”**No**Changed tab Any field (`initialUrl` It is the key,
 * to give webview The reabsorption by the calling party sends another navigation request.
 */
export function openOrActivateBrowserSidePaneByUrl(
  current: WorkspaceSidePaneState | null,
  options: {
    initialUrl: string;
    /** New construction time tab id; The absence is now born tab time to ignore. */
    tabId?: string;
    ownerTaskId?: string | null;
    workspaceKey?: string | null;
    remoteSessionId?: string | null;
  },
): WorkspaceSidePaneState {
  const existing = findBrowserSidePaneTabByUrl(current, options);
  if (existing) return activateSidePaneTab(current, existing);
  return activateBrowserSidePane(current, {
    initialUrl: options.initialUrl,
    ...(options.tabId ? { tabId: options.tabId } : {}),
    ownerTaskId: options.ownerTaskId,
    workspaceKey: options.workspaceKey,
    ...(options.remoteSessionId ? { remoteSessionId: options.remoteSessionId } : {}),
  });
}

/** Open or update a controlled browser-use tab; ready Replaced by tabId and wait. */
function openBrowserUseSidePane(
  current: WorkspaceSidePaneState | null,
  options: {
    workspaceKey: string;
    sessionId: string;
    tabId: string;
    partition?: string;
    browserId?: string;
    browserGeneration?: number;
    remoteSessionId?: string;
    title?: string;
    activate?: boolean;
  },
): WorkspaceSidePaneState {
  const existingUserBrowserTab = current?.tabs.find(
    (candidate): candidate is BrowserSidePaneTab =>
      candidate.type === "browser" &&
      candidate.id === options.tabId &&
      candidate.workspaceKey === options.workspaceKey &&
      (candidate.remoteSessionId ?? "") === (options.remoteSessionId ?? "") &&
      candidate.ownerTaskId === options.sessionId,
  );
  if (existingUserBrowserTab) {
    const claimed = {
      ...existingUserBrowserTab,
      ...(options.browserId ? { browserId: options.browserId } : {}),
      ...(options.browserGeneration !== undefined
        ? { browserGeneration: options.browserGeneration }
        : {}),
    };
    const unchanged =
      claimed.browserId === existingUserBrowserTab.browserId &&
      claimed.browserGeneration === existingUserBrowserTab.browserGeneration;
    const state = unchanged
      ? current!
      : {
          ...current!,
          tabs: current!.tabs.map((tab) => (tab === existingUserBrowserTab ? claimed : tab)),
        };
    return options.activate === false ? state : activateSidePaneTab(state, claimed);
  }

  const id = `browser-use:${options.tabId}`;
  const existing = current?.tabs.find(
    (tab): tab is BrowserUseSidePaneTab => tab.type === "browser-use" && tab.id === id,
  );
  const remoteSessionId = options.remoteSessionId ?? existing?.remoteSessionId;
  const tab: BrowserUseSidePaneTab = {
    id,
    type: "browser-use",
    ownerTaskId: options.sessionId,
    workspaceKey: options.workspaceKey,
    ...(remoteSessionId ? { remoteSessionId } : {}),
    sessionId: options.sessionId,
    tabId: options.tabId,
    // A tab keeps the profile it was created with; a later event never moves it to another one.
    ...((existing?.partition ?? options.partition)
      ? { partition: existing?.partition ?? options.partition }
      : {}),
    ...(options.browserId ? { browserId: options.browserId } : {}),
    ...(options.browserGeneration !== undefined
      ? { browserGeneration: options.browserGeneration }
      : {}),
    ...(existing?.deferAutomaticSelection || (!existing && options.activate === false)
      ? { deferAutomaticSelection: true as const }
      : {}),
    openedAt: existing?.openedAt ?? Date.now(),
    ...((options.title ?? existing?.title)
      ? { title: options.title ?? existing?.title ?? null }
      : {}),
    ...(existing?.faviconUrl !== undefined ? { faviconUrl: existing.faviconUrl } : {}),
    ...(existing?.residency !== undefined ? { residency: existing.residency } : {}),
    ...(existing?.residencyGeneration !== undefined
      ? { residencyGeneration: existing.residencyGeneration }
      : {}),
    ...(existing?.browserUseOperationUntil !== undefined
      ? { browserUseOperationUntil: existing.browserUseOperationUntil }
      : {}),
    ...(existing?.browserUseResizeBaselineVersion !== undefined
      ? {
          browserUseResizeBaselineVersion: existing.browserUseResizeBaselineVersion,
        }
      : {}),
  };

  if (options.activate !== false) {
    return activateSidePaneTab(current, tab);
  }
  if (!current) {
    return { tabs: [tab], activeTabId: "" };
  }
  const existingIndex = findTabIndexById(current.tabs, tab.id);
  if (existingIndex >= 0) {
    const tabs = [...current.tabs];
    tabs[existingIndex] = tab;
    return { ...current, tabs };
  }
  return { ...current, tabs: [...current.tabs, tab] };
}

interface BrowserUseSidePaneScope {
  workspaceKey: string;
  remoteSessionId?: string;
  ownerTaskId: string | null;
}

/** Explicitly opening an unselected pane may reveal its latest admitted agent tab. */
export function selectBrowserUseSidePaneOnOpen(
  current: WorkspaceSidePaneState | null,
  scope: BrowserUseSidePaneScope,
): WorkspaceSidePaneState | null {
  if (!current) return current;
  const scopedTabs = getVisibleSidePaneTabsByScope(current.tabs, scope).filter(
    (tab) =>
      !((tab.type === "browser" || tab.type === "browser-use") &&
        (tab.remoteSessionId ?? "") !== (scope.remoteSessionId ?? "")),
  );
  const selectedIds = new Set([
    current.activeTabId,
    current.upperActiveTabId,
    current.lowerActiveTabId,
    ...(current.regionSplit?.workspaceKey === scope.workspaceKey &&
    current.regionSplit.ownerTaskId === scope.ownerTaskId
      ? Object.values(current.regionSplit.activeTabIds ?? {})
      : []),
  ]);
  if (scopedTabs.some((tab) => selectedIds.has(tab.id))) return current;
  const browser = scopedTabs
    .filter((tab) =>
      (tab.type === "browser-use" || (tab.type === "browser" && Boolean(tab.browserId))) &&
      tab.workspaceKey === scope.workspaceKey,
    )
    .reduce<WorkspaceSidePaneTab | undefined>(
      (latest, tab) => !latest || (tab.openedAt ?? 0) >= (latest.openedAt ?? 0) ? tab : latest,
      undefined,
    );
  return browser ? setActiveSidePaneTab(current, browser.id) : current;
}

/** Admit a ready shell; acquisition may preserve selection until a separate reveal. */
export function applyBrowserUseSidePaneEvent(
  current: WorkspaceSidePaneState | null,
  options: {
    workspaceKey: string;
    remoteSessionId?: string;
    sessionId: string;
    tabId: string;
    partition?: string;
    browserId?: string;
    browserGeneration?: number;
  },
  activeScope: BrowserUseSidePaneScope,
  presentation: { reveal?: boolean } = {},
): { state: WorkspaceSidePaneState; shouldReveal: boolean } {
  const existing = current?.tabs.find(
    (tab): tab is BrowserUseSidePaneTab | BrowserSidePaneTab =>
      (tab.type === "browser-use" && tab.tabId === options.tabId) ||
      (tab.type === "browser" && tab.id === options.tabId),
  );
  if (
    existing &&
    (existing.workspaceKey !== options.workspaceKey ||
      (existing.remoteSessionId ?? "") !== (options.remoteSessionId ?? "") ||
      (existing.type === "browser-use" ? existing.sessionId : existing.ownerTaskId) !==
        options.sessionId ||
      (existing.browserId !== undefined && existing.browserId !== options.browserId) ||
      (existing.browserGeneration !== undefined &&
        (options.browserGeneration === undefined ||
          options.browserGeneration < existing.browserGeneration)))
  ) {
    // A late ready event must not replace the current shell's owner or connection.
    return { state: current!, shouldReveal: false };
  }
  const shouldReveal =
    presentation.reveal !== false &&
    options.workspaceKey === activeScope.workspaceKey &&
    (options.remoteSessionId ?? "") === (activeScope.remoteSessionId ?? "") &&
    options.sessionId === activeScope.ownerTaskId;
  return {
    state: openBrowserUseSidePane(current, {
      ...options,
      activate: shouldReveal,
    }),
    shouldReveal,
  };
}

/**
 * Lists agent tabs Main recovered after a restart (specs/browser-use.md, "Attention supervision
 * (row 1531)") as suspended shells of their own task. A shell mounts and reloads only when the
 * user selects it; nothing is selected or revealed here, and a tab the pane already shows is
 * left as it is. The browser identity is left unset: the Host's current one arrives with the
 * first agent command that adopts the tab.
 */
export function applyRestoredBrowserUseShells(
  current: WorkspaceSidePaneState | null,
  shells: readonly {
    tabId: string;
    workspaceKey: string;
    remoteSessionId?: string;
    sessionId: string;
    origin: "agent" | "user";
    title: string | null;
    partition?: string;
  }[],
): WorkspaceSidePaneState | null {
  let state = current;
  for (const shell of shells) {
    if (shell.origin !== "agent") continue;
    const shown = state?.tabs.some(
      (tab) =>
        (tab.type === "browser-use" && tab.tabId === shell.tabId) ||
        (tab.type === "browser" && tab.id === shell.tabId),
    );
    if (shown) continue;
    const opened = openBrowserUseSidePane(state, {
      workspaceKey: shell.workspaceKey,
      ...(shell.remoteSessionId ? { remoteSessionId: shell.remoteSessionId } : {}),
      sessionId: shell.sessionId,
      tabId: shell.tabId,
      ...(shell.partition ? { partition: shell.partition } : {}),
      ...(shell.title ? { title: shell.title } : {}),
      activate: false,
    });
    state = {
      ...opened,
      tabs: opened.tabs.map((tab) =>
        tab.type === "browser-use" && tab.tabId === shell.tabId
          ? { ...tab, residency: "suspended" as const }
          : tab,
      ),
    };
  }
  return state;
}

/** visibility Only Choice ready has been created shell; Late events must not recreate a closed tab. */
export function applyBrowserUseSidePaneVisibilityEvent(
  current: WorkspaceSidePaneState | null,
  options: {
    workspaceKey: string;
    remoteSessionId?: string;
    sessionId: string;
    tabId: string;
    browserId?: string;
    browserGeneration?: number;
    intent?: "agent" | "human-reveal";
  },
  activeScope: BrowserUseSidePaneScope,
): {
  state: WorkspaceSidePaneState | null;
  shouldReveal: boolean;
  didMatch: boolean;
  matchedTabId?: string;
} {
  if (options.intent !== "human-reveal") {
    return { state: current, shouldReveal: false, didMatch: false };
  }
  const target = current?.tabs.find(
    (tab): tab is BrowserUseSidePaneTab | BrowserSidePaneTab =>
      ((tab.type === "browser-use" && tab.tabId === options.tabId) ||
        (tab.type === "browser" && tab.id === options.tabId)) &&
      tab.workspaceKey === options.workspaceKey &&
      (tab.remoteSessionId ?? "") === (options.remoteSessionId ?? "") &&
      (tab.type === "browser-use" ? tab.sessionId : tab.ownerTaskId) === options.sessionId &&
      (options.browserId === undefined || tab.browserId === options.browserId) &&
      (options.browserGeneration === undefined ||
        tab.browserGeneration === options.browserGeneration),
  );
  if (!target) {
    // previous visibility The route is reused ready of open helper. main has been closed tab Then, in the group
    // Late to late visible=true will be renderer No rebuilding main authority The Zombie shell, Then click to close
    // and failure. visibility The signals can only be selected and exist scope/generation completely consistent shell.
    return { state: current, shouldReveal: false, didMatch: false };
  }

  const shouldReveal =
    options.workspaceKey === activeScope.workspaceKey &&
    (options.remoteSessionId ?? "") === (activeScope.remoteSessionId ?? "") &&
    options.sessionId === activeScope.ownerTaskId;
  return {
    state: shouldReveal ? setActiveSidePaneTab(current, target.id) : current,
    shouldReveal,
    didMatch: true,
    matchedTabId: target.id,
  };
}

export function applyBrowserTabResidencyEvent(
  current: WorkspaceSidePaneState | null,
  event: {
    tabId: string;
    workspaceKey?: string;
    remoteSessionId?: string;
    sessionId?: string;
    browserId?: string;
    browserGeneration?: number;
    generation: number;
    residency: Extract<
      BrowserTabResidencyState,
      "live-visible" | "live-background" | "suspended" | "restoring"
    >;
  },
): WorkspaceSidePaneState | null {
  if (!current) return current;
  const index = current.tabs.findIndex(
    (tab) =>
      (tab.type === "browser" && tab.id === event.tabId) ||
      (tab.type === "browser-use" && tab.tabId === event.tabId),
  );
  if (index < 0) return current;
  const target = current.tabs[index] as BrowserSidePaneTab | BrowserUseSidePaneTab;
  if (event.workspaceKey !== undefined && target.workspaceKey !== event.workspaceKey)
    return current;
  if (
    Object.hasOwn(event, "remoteSessionId") &&
    (target.remoteSessionId ?? "") !== (event.remoteSessionId ?? "")
  ) {
    return current;
  }
  if (
    event.sessionId !== undefined &&
    (target.type === "browser-use"
      ? target.sessionId !== event.sessionId
      : (target.ownerTaskId ?? "unscoped") !== event.sessionId)
  ) {
    return current;
  }
  if ((target.residencyGeneration ?? 0) > event.generation) return current;
  const tabs = [...current.tabs];
  tabs[index] = {
    ...target,
    ...(target.type === "browser-use" && event.browserId ? { browserId: event.browserId } : {}),
    ...(target.type === "browser-use" && event.browserGeneration !== undefined
      ? { browserGeneration: event.browserGeneration }
      : {}),
    residency: event.residency,
    residencyGeneration: event.generation,
  };
  return { ...current, tabs };
}

export function openCodeViewerSidePane(
  current: WorkspaceSidePaneState | null,
  source: CodeViewerSource,
  ownerTaskId?: string | null,
): WorkspaceSidePaneState {
  // The same document/When the image is repeatedly clicked in the message, it cannot replace the entire panel on the right side
  // Users are elsewhere pane The content is lost directly. here is stable sourceKey Recycling has been code viewer tab,
  // Avoid repeating the same name tab, It can also be updated to the latest when opening again source.
  const nextTab = createCodeViewerSidePaneTab(source);
  if (!current || nextTab.sourceKey === null) {
    return activateSidePaneTab(current, nextTab);
  }

  const ownerKey = sidePaneOwnerKey(ownerTaskId);
  const matchedTab = current.tabs.find(
    (tab): tab is CodeViewerSidePaneTab =>
      tab.type === "code-viewer" &&
      tab.sourceKey === nextTab.sourceKey &&
      sidePaneOwnerKey(tab.ownerTaskId) === ownerKey,
  );
  return activateSidePaneTab(
    current,
    matchedTab ? { ...matchedTab, source: nextTab.source } : nextTab,
  );
}

/**
 * Opens a code viewer as the owner's single preview tab: the next preview open replaces it in
 * place, and opening the already-active preview again keeps it. A source that is already open
 * as a normal tab only activates that tab.
 */
export function openCodeViewerPreviewSidePane(
  current: WorkspaceSidePaneState | null,
  source: CodeViewerSource,
  ownerTaskId?: string | null,
): WorkspaceSidePaneState {
  const nextTab: CodeViewerSidePaneTab = {
    ...createCodeViewerSidePaneTab(source),
    preview: true,
    ...(ownerTaskId !== undefined ? { ownerTaskId } : {}),
  };
  if (!current) return activateSidePaneTab(null, nextTab);
  const ownerKey = sidePaneOwnerKey(ownerTaskId);
  const matched =
    nextTab.sourceKey === null
      ? undefined
      : current.tabs.find(
          (tab): tab is CodeViewerSidePaneTab =>
            tab.type === "code-viewer" &&
            tab.sourceKey === nextTab.sourceKey &&
            sidePaneOwnerKey(tab.ownerTaskId) === ownerKey,
        );
  if (matched) {
    const keepIt = matched.preview === true && current.activeTabId === matched.id;
    const { preview: _preview, ...rest } = matched;
    return activateSidePaneTab(
      current,
      keepIt || matched.preview !== true
        ? { ...rest, source: nextTab.source }
        : { ...matched, source: nextTab.source },
    );
  }
  // One preview slot per tab group: only the preview in the group the new tab opens into is reused.
  const split = current.regionSplit;
  const explicit = Boolean(split?.root && sidePaneOwnerKey(split.ownerTaskId) === ownerKey);
  const targetRegion = explicit ? split!.target : "upper";
  const regionOf = (tab: WorkspaceSidePaneTab): string =>
    (explicit ? split!.tabRegions?.[tab.id] : undefined) ??
    (current.lowerTabIds?.includes(tab.id) ? "lower" : "upper");
  const previewIndex = current.tabs.findIndex(
    (tab) =>
      tab.type === "code-viewer" &&
      tab.preview === true &&
      sidePaneOwnerKey(tab.ownerTaskId) === ownerKey &&
      regionOf(tab) === targetRegion,
  );
  if (previewIndex < 0) return activateSidePaneTab(current, nextTab);
  const replaced = current.tabs[previewIndex]!;
  const tabs = [...current.tabs];
  tabs[previewIndex] = nextTab;
  const result: WorkspaceSidePaneState = { ...current, tabs, activeTabId: nextTab.id };
  if (explicit && split) {
    const { [replaced.id]: region, ...otherRegions } = split.tabRegions ?? {};
    const { upper, lower, third, fourth } = split.activeTabIds ?? {};
    const swap = (id: string | undefined) => (id === replaced.id ? nextTab.id : id);
    const activeTabIds = Object.fromEntries(
      Object.entries({ upper: swap(upper), lower: swap(lower), third: swap(third), fourth: swap(fourth) }).filter(
        ([, id]) => id !== undefined,
      ),
    );
    result.regionSplit = {
      ...split,
      tabRegions: region ? { ...otherRegions, [nextTab.id]: region } : otherRegions,
      activeTabIds,
    };
  }
  return result;
}

/** Turns a preview tab into a normal tab (double click, edit, or clicking the active preview). */
export function keepSidePanePreviewTab(
  current: WorkspaceSidePaneState | null,
  tabId: string,
): WorkspaceSidePaneState | null {
  if (!current) return current;
  const index = findTabIndexById(current.tabs, tabId);
  const tab = current.tabs[index];
  if (!tab || tab.type !== "code-viewer" || tab.preview !== true) return current;
  const { preview: _preview, ...rest } = tab;
  const tabs = [...current.tabs];
  tabs[index] = rest;
  return { ...current, tabs };
}

/**
 * One-time opening a set of code preview Tab.
 *
 * Automatic opening of the product is not possible openCodeViewerSidePane: The submission will be on the right side
 * The panel is experiencing several intermediate states, and the last one will be accidentally active. Repeat the documents here
 * of sourceKey/owner Rules of collective receipt, and finally activate one in the order specified by the caller Tab.
 */
export function openCodeViewerSidePanes(
  current: WorkspaceSidePaneState | null,
  sources: readonly CodeViewerSource[],
  ownerTaskId?: string | null,
  activeIndex = 0,
): WorkspaceSidePaneState {
  if (sources.length === 0) {
    return current ?? { tabs: [], activeTabId: "" };
  }

  let next: WorkspaceSidePaneState | null = current;
  const openedTabIds: string[] = [];
  const seenSourceKeys = new Set<string>();

  for (const source of sources) {
    const normalizedSource = normalizeCodeViewerSource(source);
    const sourceKey = getCodeViewerTabSourceKey(normalizedSource);
    // sourceKey is workspace-scoped Stabil identity; the same set of repeated routes only open once.
    if (sourceKey !== null && seenSourceKeys.has(sourceKey)) continue;
    if (sourceKey !== null) seenSourceKeys.add(sourceKey);

    next = openCodeViewerSidePane(next, normalizedSource, ownerTaskId);
    const activeTab = getActiveSidePaneTab(next);
    if (activeTab?.type === "code-viewer") {
      openedTabIds.push(activeTab.id);
    }
  }

  if (!next || openedTabIds.length === 0) {
    return next ?? { tabs: [], activeTabId: "" };
  }

  const safeIndex = Math.min(Math.max(activeIndex, 0), openedTabIds.length - 1);
  return {
    ...next,
    activeTabId: openedTabIds[safeIndex]!,
  };
}

export function activateGitSidePane(
  current: WorkspaceSidePaneState | null,
): WorkspaceSidePaneState {
  return activateSidePaneTab(current, createGitSidePaneTab());
}

/** Opens (or focuses) the Work chat tab (specs/bot-rooms.md, slice 1g). */
export function activateWorkChatSidePane(
  current: WorkspaceSidePaneState | null,
): WorkspaceSidePaneState {
  return activateSidePaneTab(current, createWorkChatSidePaneTab());
}

/** Toggles the Work chat tab: closes it when it is the active tab, else opens/focuses it. */
export function toggleWorkChatSidePane(
  current: WorkspaceSidePaneState | null,
): WorkspaceSidePaneState | null {
  const activeTab = getActiveSidePaneTab(current);
  if (activeTab?.type === "work-chat") {
    return closeSidePaneTab(current, activeTab.id);
  }
  return activateWorkChatSidePane(current);
}

export function openWhiteboardSidePane(
  current: WorkspaceSidePaneState | null,
  options: {
    boardId: string;
    title: string;
  },
): WorkspaceSidePaneState {
  return activateSidePaneTab(current, createWhiteboardSidePaneTab(options));
}

export function openModelTrajectorySidePane(
  current: WorkspaceSidePaneState | null,
  options: {
    taskId: string;
    title?: string | null;
  },
): WorkspaceSidePaneState {
  return activateSidePaneTab(current, createModelTrajectorySidePaneTab(options));
}

export function activateDeveloperToolsSidePane(
  current: WorkspaceSidePaneState | null,
): WorkspaceSidePaneState {
  return activateSidePaneTab(current, createDeveloperToolsSidePaneTab());
}

export function activateRunDebugSidePane(
  current: WorkspaceSidePaneState | null,
): WorkspaceSidePaneState {
  return activateSidePaneTab(current, createRunDebugSidePaneTab());
}

export function activateFindInFilesSidePane(
  current: WorkspaceSidePaneState | null,
): WorkspaceSidePaneState {
  return activateSidePaneTab(current, createFindInFilesSidePaneTab());
}

export function activateNotesSidePane(
  current: WorkspaceSidePaneState | null,
): WorkspaceSidePaneState {
  return activateSidePaneTab(current, createNotesSidePaneTab());
}

export function activateSpecsSidePane(
  current: WorkspaceSidePaneState | null,
): WorkspaceSidePaneState {
  return activateSidePaneTab(current, createSpecsSidePaneTab());
}

export function openTerminalSidePane(
  current: WorkspaceSidePaneState | null,
  options: {
    title: string;
    cwd?: string;
    remoteSessionId?: string | null;
    handoffId?: string;
    initialInput?: string;
  },
): WorkspaceSidePaneState {
  return activateSidePaneTab(current, createTerminalSidePaneTab(options));
}

export function openSubagentSessionSidePane(
  current: WorkspaceSidePaneState | null,
  options: {
    workspaceKey: string;
    workspacePath: string;
    workspaceIdentity?: string;
    remoteSessionId?: string;
    rootSessionId?: string;
    parentSessionId: string;
    childSessionId: string;
    subagentType: string;
    title: string;
  },
): WorkspaceSidePaneState {
  const nextTab = createSubagentSessionSidePaneTab(options);
  const existing = current?.tabs.find(
    (tab): tab is SubagentSessionSidePaneTab =>
      tab.type === "subagent-session" && tab.id === nextTab.id,
  );
  const nextTitle = options.title.trim();
  return activateSidePaneTab(
    current,
    existing
      ? {
          ...existing,
          workspacePath: options.workspacePath,
          ...(options.workspaceIdentity ? { workspaceIdentity: options.workspaceIdentity } : {}),
          ...(options.remoteSessionId ? { remoteSessionId: options.remoteSessionId } : {}),
          rootSessionId: options.rootSessionId ?? options.parentSessionId,
          parentSessionId: options.parentSessionId,
          subagentType: options.subagentType,
          // HMR The memory of the old structure may be recovered tab; No new entrance title Keep the known title
          // Never again to the old type + ordinal Showing the rules.
          title: nextTitle || existing.title || "",
        }
      : nextTab,
  );
}

export function openSubagentDirectorySidePane(
  current: WorkspaceSidePaneState | null,
  options: {
    workspaceKey: string;
    workspacePath: string;
    workspaceIdentity?: string;
    remoteSessionId?: string;
    rootSessionId?: string;
    parentSessionId: string;
  },
): WorkspaceSidePaneState {
  const nextTab = createSubagentDirectorySidePaneTab(options);
  const existing = current?.tabs.find(
    (tab): tab is SubagentDirectorySidePaneTab =>
      tab.type === "subagent-directory" && tab.id === nextTab.id,
  );
  return activateSidePaneTab(current, existing ? { ...existing, ...nextTab } : nextTab);
}

export function syncSubagentSessionSidePaneTabs(
  current: WorkspaceSidePaneState | null,
  options: SyncSubagentSessionTabsRequest,
): WorkspaceSidePaneState | null {
  if (!current) return null;
  const validChildSessionIds = new Set(options.validChildSessionIds);
  const removedTabs = current.tabs.filter(
    (tab) =>
      tab.type === "subagent-session" &&
      tab.rootSessionId === options.rootSessionId &&
      tab.parentSessionId === options.parentSessionId &&
      !validChildSessionIds.has(tab.childSessionId),
  );
  if (removedTabs.length === 0) return current;
  const removedIds = new Set(removedTabs.map((tab) => tab.id));
  const tabs = current.tabs.filter((tab) => !removedIds.has(tab.id));
  if (tabs.length === 0) return null;
  if (!removedIds.has(current.activeTabId)) return { ...current, tabs };
  const directory = tabs.find(
    (tab) => tab.type === "subagent-directory" && tab.rootSessionId === options.rootSessionId,
  );
  if (directory) return { tabs, activeTabId: directory.id };
  const removedIndex = current.tabs.findIndex((tab) => tab.id === current.activeTabId);
  const previous = tabs[Math.max(0, Math.min(removedIndex - 1, tabs.length - 1))];
  return { tabs, activeTabId: previous?.id ?? tabs.at(-1)!.id };
}

export function openSelectionSideChatPane(
  current: WorkspaceSidePaneState | null,
  options: OpenSelectionSideChatRequest & { workspaceKey: string },
): WorkspaceSidePaneState {
  const existing = current?.tabs.find(
    (tab): tab is SelectionSideChatPaneTab =>
      tab.type === "selection-side-chat" &&
      tab.workspaceKey === options.workspaceKey &&
      tab.parentSessionId === options.parentSessionId &&
      tab.childSessionId === options.childSessionId,
  );
  const ordinal =
    existing?.ordinal ??
    getNextSelectionSideChatOrdinal(
      current?.tabs ?? [],
      options.workspaceKey,
      options.parentSessionId,
    );
  const nextTab = createSelectionSideChatPaneTab({ ...options, ordinal });
  return activateSidePaneTab(current, existing ? { ...existing, ...nextTab } : nextTab);
}

function getNextSelectionSideChatOrdinal(
  tabs: readonly WorkspaceSidePaneTab[],
  workspaceKey: string,
  parentSessionId: string,
): number {
  const used = new Set(
    tabs.flatMap((tab) =>
      tab.type === "selection-side-chat" &&
      tab.workspaceKey === workspaceKey &&
      tab.parentSessionId === parentSessionId
        ? [tab.ordinal]
        : [],
    ),
  );
  let ordinal = 1;
  while (used.has(ordinal)) ordinal += 1;
  return ordinal;
}

export function getActiveSelectionSideChatTab(
  current: WorkspaceSidePaneState | null,
  scope: { workspaceKey: string; parentSessionId: string },
): SelectionSideChatPaneTab | null {
  const active = getActiveSidePaneTab(current);
  return active?.type === "selection-side-chat" &&
    active.workspaceKey === scope.workspaceKey &&
    active.parentSessionId === scope.parentSessionId
    ? active
    : null;
}

export function openPlanDetailSidePane(
  current: WorkspaceSidePaneState | null,
  options: OpenScopedPlanDetailSideTabRequest & { workspaceKey: string },
): WorkspaceSidePaneState {
  const nextTab = createPlanDetailSidePaneTab(options);
  const existing = current?.tabs.find(
    (tab): tab is PlanDetailSidePaneTab => tab.type === "plan-detail" && tab.id === nextTab.id,
  );
  // The same toolCall Keep only one tab; Click the card again to update the current original text fallback,
  // The real-time original text of the detail components remains by the father conversation projection for authority.
  return activateSidePaneTab(current, existing ? { ...existing, ...nextTab } : nextTab);
}

/**
 * Open or reap one workflow run Details tab.
 *
 * The Rules of Reproduction and plan-detail The Structural (Structural) id And intentionally, too**The same no GC**: The event journal is read
 * journal, while `workflowRuns` Showing only recently 8 one run, One was eliminated run It is still fully readable
 * The Event Diary — it is the user who will take this tab; absence of the projection degrades to the empty state of the detail page, not the tab.
 */
export function openWorkflowRunSidePane(
  current: WorkspaceSidePaneState | null,
  options: OpenScopedWorkflowRunSideTabRequest & { workspaceKey: string },
): WorkspaceSidePaneState {
  const nextTab = createWorkflowRunSidePaneTab(options);
  const existing = current?.tabs.find(
    (tab): tab is WorkflowRunSidePaneTab => tab.type === "workflow-run" && tab.id === nextTab.id,
  );
  if (existing === undefined) return activateSidePaneTab(current, nextTab);
  // The scripts are repaired every time (with the script) transcript tab The same rule: requested band phaseId He falls down to it, not bringing a clear clever;
  // `openedAt` As each opening is updated, the panel runs again and again on the same station.
  const merged: WorkflowRunSidePaneTab = { ...existing, ...nextTab };
  if (nextTab.focusPhaseId === undefined) delete merged.focusPhaseId;
  return activateSidePaneTab(current, merged);
}

/**
 * "Configuration” replaced after accepted: old run of tab Replace to new run of tab, Location, name, and attribute as old; it is originally activity
 * tab Let the new tab Become an activity tab. New run of tab When it is open, turn off the old, focused on the already (not out two).
 * previous tab is not (user has closed it) restored as it was — the replacement is not opened.
 */
export function replaceWorkflowRunSidePane(
  current: WorkspaceSidePaneState | null,
  options: OpenScopedWorkflowRunSideTabRequest & { workspaceKey: string; replaceRunId: string },
): WorkspaceSidePaneState | null {
  if (current === null) return current;
  const nextTab = createWorkflowRunSidePaneTab(options);
  const replaceRunId = options.replaceRunId;
  const index = current.tabs.findIndex(
    (tab) =>
      tab.type === "workflow-run" &&
      tab.workspaceKey === nextTab.workspaceKey &&
      tab.parentSessionId === nextTab.parentSessionId &&
      tab.runId === replaceRunId,
  );
  const previous = current.tabs[index];
  if (index < 0 || previous?.type !== "workflow-run") return current;
  const wasActive = current.activeTabId === previous.id;
  const existingIndex = findTabIndexById(current.tabs, nextTab.id);
  if (existingIndex >= 0) {
    const tabs = current.tabs.filter((_, tabIndex) => tabIndex !== index);
    return { tabs, activeTabId: wasActive ? nextTab.id : current.activeTabId };
  }
  const replaced: WorkflowRunSidePaneTab = {
    ...nextTab,
    ...(previous.ownerTaskId === undefined ? {} : { ownerTaskId: previous.ownerTaskId }),
    ...(nextTab.workflowName === undefined && previous.workflowName !== undefined
      ? { workflowName: previous.workflowName }
      : {}),
  };
  const tabs = [...current.tabs];
  tabs[index] = replaced;
  return { tabs, activeTabId: wasActive ? replaced.id : current.activeTabId };
}

/**
 * Open or re-use a conversation run directory tab. Identity is a dialogue, so repeated clicks on the page foot line are just focused.
 *
 * GC The same**no**(and workflow-run The same reasoning chain: a page of the directory is re-read every time it is loaded journal,
 * A old one that has been restored tab There will not be an expired list, and there will not be anything to be recycled.
 */
export function openWorkflowRunDirectorySidePane(
  current: WorkspaceSidePaneState | null,
  options: OpenScopedWorkflowRunDirectorySideTabRequest & { workspaceKey: string },
): WorkspaceSidePaneState {
  const nextTab = createWorkflowRunDirectorySidePaneTab(options);
  const existing = current?.tabs.find(
    (tab): tab is WorkflowRunDirectorySidePaneTab =>
      tab.type === "workflow-directory" && tab.id === nextTab.id,
  );
  return activateSidePaneTab(current, existing ? { ...existing, ...nextTab } : nextTab);
}

/**
 * Open or reap one actor transcript tab.
 *
 * The Rules of Reproduction and workflow-run The Structural (Structural) id and then, GC The same**no**: actor The session is run ended
 * And then it goes on to read, and that’s exactly what you put it into a real and lasting session for. See the note on the type.
 *
 * The key that is missing in the new request when combined does not cover the old value: the first pill that has never been started opened (no session) id), Remove the pill that has been started
 * (With Session id)Fill the session; instead, another request without the session will not bring the known session id to delete.
 */
export function openWorkflowActorSessionSidePane(
  current: WorkspaceSidePaneState | null,
  options: OpenScopedWorkflowActorSessionSideTabRequest & { workspaceKey: string },
): WorkspaceSidePaneState {
  const nextTab = createWorkflowActorSessionSidePaneTab(options);
  const existing = current?.tabs.find(
    (tab): tab is WorkflowActorSessionSidePaneTab =>
      tab.type === "workflow-actor-session" && tab.id === nextTab.id,
  );
  return activateSidePaneTab(current, existing ? { ...existing, ...nextTab } : nextTab);
}

/**
 * Open or reap one run The script transcript tab.
 *
 * Falling point**Repeated every time**: Another scripture pills means “take me to that station,” so ask for a handful phaseId It falls
 * It does not fall with it, and it does not fall `openWorkflowArtifactSidePane` Yes version The processing).`openedAt`
 * As each update is opened, the panel runs again and again on the same station.
 */
export function openWorkflowWorkspaceSidePane(
  current: WorkspaceSidePaneState | null,
  options: OpenScopedWorkflowWorkspaceSideTabRequest & { workspaceKey: string },
): WorkspaceSidePaneState {
  const nextTab = createWorkflowWorkspaceSidePaneTab(options);
  const existing = current?.tabs.find(
    (tab): tab is WorkflowWorkspaceSidePaneTab =>
      tab.type === "workflow-workspace" && tab.id === nextTab.id,
  );
  if (existing === undefined) return activateSidePaneTab(current, nextTab);
  const merged: WorkflowWorkspaceSidePaneTab = { ...existing, ...nextTab };
  if (nextTab.focusPhaseId === undefined) delete merged.focusPhaseId;
  return activateSidePaneTab(current, merged);
}

/**
 * Open or re-use the full size of a product tab.
 *
 * when reused**Not to the old tab of version to keep**: Click one again chip It means “Let me see this product.”
 * while chip No version number, so the combination results `version` The absence is back to the latest version. on the other hand, if the request is displayed
 * The version (for example, going to jump somewhere in the future to a version), that version is the point of drop.
 */
export function openWorkflowArtifactSidePane(
  current: WorkspaceSidePaneState | null,
  options: OpenScopedWorkflowArtifactSideTabRequest & { workspaceKey: string },
): WorkspaceSidePaneState {
  const nextTab = createWorkflowArtifactSidePaneTab(options);
  const existing = current?.tabs.find(
    (tab): tab is WorkflowArtifactSidePaneTab =>
      tab.type === "workflow-artifact" && tab.id === nextTab.id,
  );
  if (existing === undefined) return activateSidePaneTab(current, nextTab);
  // when the merger**Lost the old tab on version**: `...nextTab` The missing key does not cover the old value, and that’s exactly what it is
  // "chip No version number ⇒ Back to the latest version” This word will be quietly destroyed where (Old) tab stoped v1, Again a little
  // still stop v1). The clear cleaning key, making the absence really is the absence.
  const merged: WorkflowArtifactSidePaneTab = { ...existing, ...nextTab };
  if (nextTab.version === undefined) delete merged.version;
  return activateSidePaneTab(current, merged);
}

export function isSidePaneTabVisibleForParent(
  tab: WorkspaceSidePaneTab,
  parentSessionId: string | null,
): boolean {
  if (tab.type === "browser-use") {
    return tab.sessionId === parentSessionId;
  }
  // It is a conversation (not a conversation) workspace The whole) tab by parentSessionId to shorten.
  if (
    tab.type === "selection-side-chat" ||
    tab.type === "plan-detail" ||
    tab.type === "workflow-run" ||
    tab.type === "workflow-directory" ||
    tab.type === "workflow-actor-session" ||
    tab.type === "workflow-workspace" ||
    tab.type === "workflow-artifact"
  ) {
    return tab.parentSessionId === parentSessionId;
  }
  if (
    tab.type === "subagent-session" ||
    tab.type === "subagent-directory" ||
    tab.type === "bash-output" ||
    tab.type === "background-tasks" ||
    tab.type === "agent-office" ||
    tab.type === "session-info"
  ) {
    return tab.rootSessionId === parentSessionId;
  }
  return true;
}

export function isExperimentalWorkspaceTab(type: string): boolean {
  return type === "whiteboard" || type === "work-chat" || type === "agent-office";
}

export function getVisibleSidePaneTabs(
  tabs: WorkspaceSidePaneTab[],
  scope: SidePaneVisibilityScope,
): WorkspaceSidePaneTab[];
export function getVisibleSidePaneTabs(
  current: WorkspaceSidePaneState | null,
  parentSessionId: string | null,
): WorkspaceSidePaneTab[];
export function getVisibleSidePaneTabs(
  input: WorkspaceSidePaneTab[] | WorkspaceSidePaneState | null,
  scopeOrParent: SidePaneVisibilityScope | string | null,
): WorkspaceSidePaneTab[] {
  if (Array.isArray(input)) {
    return getVisibleSidePaneTabsByScope(input, scopeOrParent as SidePaneVisibilityScope);
  }
  const parentSessionId = scopeOrParent as string | null;
  return input?.tabs.filter((tab) => isSidePaneTabVisibleForParent(tab, parentSessionId)) ?? [];
}

function selectSidePaneTabsForParent(
  current: WorkspaceSidePaneState | null,
  parentSessionId: string | null,
  preferredTabId?: string | null,
): WorkspaceSidePaneState | null {
  if (!current) return null;
  const visibleTabs = getVisibleSidePaneTabs(current, parentSessionId);
  if (visibleTabs.length === 0) {
    return current.activeTabId === "" ? current : { ...current, activeTabId: "" };
  }
  const preferred = preferredTabId
    ? visibleTabs.find((tab) => tab.id === preferredTabId)
    : undefined;
  const currentActive = visibleTabs.find((tab) => tab.id === current.activeTabId);
  const nextActive =
    currentActive ??
    preferred ??
    visibleTabs.findLast(
      (tab) =>
        tab.type === "subagent-session" ||
        tab.type === "subagent-directory" ||
        tab.type === "selection-side-chat" ||
        tab.type === "plan-detail" ||
        tab.type === "workflow-run" ||
        tab.type === "workflow-actor-session" ||
        tab.type === "workflow-workspace" ||
        tab.type === "workflow-artifact",
    ) ??
    visibleTabs.at(-1);
  return nextActive && nextActive.id !== current.activeTabId
    ? { ...current, activeTabId: nextActive.id }
    : current;
}

export function closeVisibleOtherSidePaneTabs(
  current: WorkspaceSidePaneState | null,
  tabId: string,
  parentSessionId: string | null,
): WorkspaceSidePaneState | null {
  if (!current) return null;
  const visibleTabs = getVisibleSidePaneTabs(current, parentSessionId);
  const target = visibleTabs.find((tab) => tab.id === tabId);
  if (!target) return current;
  const closingIds = new Set(visibleTabs.filter((tab) => tab.id !== tabId).map((tab) => tab.id));
  return {
    tabs: current.tabs.filter((tab) => !closingIds.has(tab.id)),
    activeTabId: target.id,
  };
}

export function closeVisibleSidePaneTabs(
  current: WorkspaceSidePaneState | null,
  parentSessionId: string | null,
): WorkspaceSidePaneState | null {
  if (!current) return null;
  const closingIds = new Set(getVisibleSidePaneTabs(current, parentSessionId).map((tab) => tab.id));
  const tabs = current.tabs.filter((tab) => !closingIds.has(tab.id));
  return tabs.length === 0 ? null : { tabs, activeTabId: "" };
}

export function closeSidePaneTabForParent(
  current: WorkspaceSidePaneState | null,
  tabId: string,
  parentSessionId: string | null,
  preferredTabId?: string | null,
): WorkspaceSidePaneState | null {
  const next = closeSidePaneTab(current, tabId);
  return selectSidePaneTabsForParent(next, parentSessionId, preferredTabId);
}

export function closeSidePaneTab(
  current: WorkspaceSidePaneState | null,
  tabId: string,
): WorkspaceSidePaneState | null {
  if (!current) {
    return null;
  }

  const closingIndex = findTabIndexById(current.tabs, tabId);
  if (closingIndex < 0) {
    return current;
  }

  const nextTabs = current.tabs.filter((tab) => tab.id !== tabId);
  if (nextTabs.length === 0) {
    return current.regionSplit
      ? { tabs: [], activeTabId: "", regionSplit: current.regionSplit }
      : null;
  }

  if (current.activeTabId !== tabId) {
    return {
      tabs: nextTabs,
      activeTabId: current.activeTabId,
      ...(current.regionSplit ? { regionSplit: current.regionSplit } : {}),
    };
  }

  const fallbackIndex = Math.min(closingIndex, nextTabs.length - 1);
  return {
    tabs: nextTabs,
    activeTabId: nextTabs[fallbackIndex]!.id,
    ...(current.regionSplit ? { regionSplit: current.regionSplit } : {}),
  };
}

export function setActiveSidePaneTab(
  current: WorkspaceSidePaneState | null,
  tabId: string,
): WorkspaceSidePaneState | null {
  if (!current || !current.tabs.some((tab) => tab.id === tabId)) {
    return current;
  }

  return {
    ...current,
    activeTabId: tabId,
  };
}

export function updateBrowserSidePaneTab(
  current: WorkspaceSidePaneState | null,
  tabId: string,
  patch: BrowserSidePaneMetadata,
): WorkspaceSidePaneState | null {
  if (!current) {
    return current;
  }

  let didUpdate = false;
  const nextTabs = current.tabs.map((tab) => {
    if (tab.id !== tabId) {
      return tab;
    }
    if (tab.type === "browser" || tab.type === "browser-use") {
      didUpdate = true;
      return { ...tab, ...patch };
    }
    return tab;
  });

  return didUpdate
    ? {
        ...current,
        tabs: nextTabs,
      }
    : current;
}

/** by workspace/session/browser generation/tab Completely compatible with the operation, avoiding stale run to write. */
export function markBrowserUseSidePaneTabOperation(
  current: WorkspaceSidePaneState | null,
  options: {
    workspaceKey: string;
    sessionId: string;
    browserId: string;
    browserGeneration: number;
    tabId: string;
    operationUntil: number;
    resetsResizeBaseline?: boolean;
  },
): WorkspaceSidePaneState | null {
  if (!current) return current;
  let didUpdate = false;
  const tabs = current.tabs.map((tab) => {
    if (
      tab.type !== "browser-use" ||
      tab.workspaceKey !== options.workspaceKey ||
      tab.sessionId !== options.sessionId ||
      (tab.browserId !== undefined && tab.browserId !== options.browserId) ||
      (tab.browserGeneration !== undefined &&
        tab.browserGeneration !== options.browserGeneration) ||
      tab.tabId !== options.tabId
    ) {
      return tab;
    }
    didUpdate = true;
    return {
      ...tab,
      browserUseOperationUntil: options.operationUntil,
      ...(options.resetsResizeBaseline
        ? {
            browserUseResizeBaselineVersion: (tab.browserUseResizeBaselineVersion ?? 0) + 1,
          }
        : {}),
    };
  });
  return didUpdate ? { ...current, tabs } : current;
}

export function reorderSidePaneTab(
  current: WorkspaceSidePaneState | null,
  activeTabId: string,
  overTabId: string,
): WorkspaceSidePaneState | null {
  if (!current || activeTabId === overTabId) {
    return current;
  }

  const activeIndex = findTabIndexById(current.tabs, activeTabId);
  const overIndex = findTabIndexById(current.tabs, overTabId);
  if (activeIndex < 0 || overIndex < 0) {
    return current;
  }

  const nextTabs = [...current.tabs];
  const [movedTab] = nextTabs.splice(activeIndex, 1);
  if (!movedTab) {
    return current;
  }

  nextTabs.splice(overIndex, 0, movedTab);
  return {
    ...current,
    tabs: nextTabs,
  };
}

export function toggleBrowserSidePane(
  current: WorkspaceSidePaneState | null,
  ownerTaskId?: string | null,
  remoteSessionId?: string | null,
): WorkspaceSidePaneState | null {
  const ownerKey = sidePaneOwnerKey(ownerTaskId);
  const activeTab = getActiveSidePaneTab(current);
  if (activeTab?.type === "browser" && sidePaneOwnerKey(activeTab.ownerTaskId) === ownerKey) {
    return closeSidePaneTab(current, activeTab.id);
  }

  return activateBrowserSidePane(current, {
    ownerTaskId,
    ...(remoteSessionId ? { remoteSessionId } : {}),
  });
}

export function toggleGitSidePane(
  current: WorkspaceSidePaneState | null,
): WorkspaceSidePaneState | null {
  const activeTab = getActiveSidePaneTab(current);
  if (activeTab?.type === "git") {
    return closeSidePaneTab(current, activeTab.id);
  }

  return activateGitSidePane(current);
}

export function closeCodeViewerSidePane(
  current: WorkspaceSidePaneState | null,
): WorkspaceSidePaneState | null {
  const activeTab = getActiveSidePaneTab(current);
  return activeTab?.type === "code-viewer" ? closeSidePaneTab(current, activeTab.id) : current;
}

export function closeGitSidePane(
  current: WorkspaceSidePaneState | null,
): WorkspaceSidePaneState | null {
  return closeSidePaneTab(current, "git");
}

export function openBackgroundBashSidePane(
  current: WorkspaceSidePaneState | null,
  target: OpenBackgroundBashSideTabRequest,
): WorkspaceSidePaneState {
  const workspaceKey = target.workspaceIdentity?.trim() || target.workspacePath;
  const id =
    "bash-output:" +
    [
      workspaceKey,
      target.remoteSessionId ?? "",
      target.rootSessionId,
      target.sessionId,
      target.workId,
    ]
      .map(encodeSidePaneTabIdPart)
      .join(":");
  const existing = current?.tabs.find((tab) => tab.id === id);
  return activateSidePaneTab(
    current,
    existing ?? {
      ...target,
      id,
      type: "bash-output",
      workspaceKey,
      ownerTaskId: target.rootSessionId,
      openedAt: Date.now(),
    },
  );
}

export function backgroundTasksSidePaneTabId(target: {
  workspacePath: string;
  workspaceIdentity?: string;
  rootSessionId: string;
}): string {
  const workspaceKey = target.workspaceIdentity?.trim() || target.workspacePath;
  return (
    "background-tasks:" +
    [workspaceKey, target.rootSessionId].map(encodeSidePaneTabIdPart).join(":")
  );
}

/** Opens (or focuses) the task's Background tasks tab (specs/background-tasks.md). */
export function openBackgroundTasksSidePane(
  current: WorkspaceSidePaneState | null,
  target: OpenBackgroundTasksSideTabRequest,
): WorkspaceSidePaneState {
  const workspaceKey = target.workspaceIdentity?.trim() || target.workspacePath;
  const id = backgroundTasksSidePaneTabId(target);
  const existing = current?.tabs.find(
    (tab): tab is BackgroundTasksSidePaneTab => tab.id === id && tab.type === "background-tasks",
  );
  const focus = target.focusWorkId
    ? { focusWorkId: target.focusWorkId, focusRequest: (existing?.focusRequest ?? 0) + 1 }
    : {};
  return activateSidePaneTab(
    current,
    existing
      ? { ...existing, ...focus }
      : {
          id,
          type: "background-tasks",
          ownerTaskId: target.rootSessionId,
          workspaceKey,
          workspacePath: target.workspacePath,
          ...(target.workspaceIdentity?.trim()
            ? { workspaceIdentity: target.workspaceIdentity.trim() }
            : {}),
          ...(target.remoteSessionId ? { remoteSessionId: target.remoteSessionId } : {}),
          rootSessionId: target.rootSessionId,
          ...focus,
          openedAt: Date.now(),
        },
  );
}

export function agentOfficeSidePaneTabId(target: {
  workspacePath: string;
  workspaceIdentity?: string;
  rootSessionId: string;
}): string {
  const workspaceKey = target.workspaceIdentity?.trim() || target.workspacePath;
  return (
    "agent-office:" +
    [workspaceKey, target.rootSessionId].map(encodeSidePaneTabIdPart).join(":")
  );
}

/** Opens (or focuses) the task's Agent Office tab (specs/agent-office.md). */
export function openAgentOfficeSidePane(
  current: WorkspaceSidePaneState | null,
  target: OpenAgentOfficeSideTabRequest,
): WorkspaceSidePaneState {
  const workspaceKey = target.workspaceIdentity?.trim() || target.workspacePath;
  const id = agentOfficeSidePaneTabId(target);
  const existing = current?.tabs.find(
    (tab): tab is AgentOfficeSidePaneTab => tab.id === id && tab.type === "agent-office",
  );
  return activateSidePaneTab(
    current,
    existing ?? {
      id,
      type: "agent-office",
      ownerTaskId: target.rootSessionId,
      workspaceKey,
      workspacePath: target.workspacePath,
      ...(target.workspaceIdentity?.trim()
        ? { workspaceIdentity: target.workspaceIdentity.trim() }
        : {}),
      ...(target.remoteSessionId ? { remoteSessionId: target.remoteSessionId } : {}),
      rootSessionId: target.rootSessionId,
      openedAt: Date.now(),
    },
  );
}

export function sessionInfoSidePaneTabId(target: {
  workspacePath: string;
  workspaceIdentity?: string;
  rootSessionId: string;
}): string {
  const workspaceKey = target.workspaceIdentity?.trim() || target.workspacePath;
  return (
    "session-info:" +
    [workspaceKey, target.rootSessionId].map(encodeSidePaneTabIdPart).join(":")
  );
}

/** Opens (or focuses) the task's Session info tab (specs/session-info-panel.md). */
export function openSessionInfoSidePane(
  current: WorkspaceSidePaneState | null,
  target: OpenSessionInfoSideTabRequest,
): WorkspaceSidePaneState {
  const workspaceKey = target.workspaceIdentity?.trim() || target.workspacePath;
  const id = sessionInfoSidePaneTabId(target);
  const existing = current?.tabs.find(
    (tab): tab is SessionInfoSidePaneTab => tab.id === id && tab.type === "session-info",
  );
  return activateSidePaneTab(
    current,
    existing ?? {
      id,
      type: "session-info",
      ownerTaskId: target.rootSessionId,
      workspaceKey,
      workspacePath: target.workspacePath,
      ...(target.workspaceIdentity?.trim()
        ? { workspaceIdentity: target.workspaceIdentity.trim() }
        : {}),
      ...(target.remoteSessionId ? { remoteSessionId: target.remoteSessionId } : {}),
      rootSessionId: target.rootSessionId,
      openedAt: Date.now(),
    },
  );
}

export function deviceScreenSidePaneTabId(target: OpenDeviceScreenSideTabRequest): string {
  const workspaceKey = target.workspaceIdentity?.trim() || target.workspacePath;
  const device = target.device ? [target.device.platform, target.device.id] : ["list"];
  return (
    "device-screen:" +
    [workspaceKey, target.rootSessionId, ...device].map(encodeSidePaneTabIdPart).join(":")
  );
}

/** Opens (or focuses) a device screen tab of the task; a choice from the device list replaces it. */
export function openDeviceScreenSidePane(
  current: WorkspaceSidePaneState | null,
  target: OpenDeviceScreenSideTabRequest,
): WorkspaceSidePaneState {
  const id = deviceScreenSidePaneTabId(target);
  const existing = current?.tabs.find(
    (tab): tab is DeviceScreenSidePaneTab => tab.id === id && tab.type === "device-screen",
  );
  const tab: DeviceScreenSidePaneTab = existing ?? {
    id,
    type: "device-screen",
    ownerTaskId: target.rootSessionId,
    workspaceKey: target.workspaceIdentity?.trim() || target.workspacePath,
    ...(target.device
      ? {
          platform: target.device.platform,
          deviceId: target.device.id,
          deviceName: target.device.name,
        }
      : {}),
    openedAt: Date.now(),
  };
  const replaceIndex =
    current && target.replaceTabId && target.replaceTabId !== id
      ? current.tabs.findIndex((candidate) => candidate.id === target.replaceTabId)
      : -1;
  if (!current || replaceIndex < 0) return activateSidePaneTab(current, tab);
  const tabs = current.tabs.filter((candidate) => candidate.id !== id);
  const index = tabs.findIndex((candidate) => candidate.id === target.replaceTabId);
  tabs.splice(index, 1, tab);
  return { tabs, activeTabId: tab.id };
}
