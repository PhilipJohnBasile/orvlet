import type { ReactNode } from "react";
import type { WorkflowRunState } from "@orvlet/shared/orvlet-protocol-v4";
import type { MessageFileLinkTarget } from "@/components/ai-elements/message.js";
import type { CodePreviewSettings } from "@/lib/codePreviewSettings.js";
import type { CodeViewerSource } from "@/lib/codeViewer.js";
import { countPatchFileDiffs } from "@/lib/patchDiffPreview.js";
import type { TaskChatToolCallTreeNode } from "@/lib/toolCallTree.js";
import type { ToolDisplayModel } from "@/lib/toolDisplay.js";
import type { Theme } from "@/useTheme.js";
import type { OpenPlanDetailSideTabRequest } from "@/lib/workspaceSidePane.js";

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readStringField(
  value: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const candidate = value[key];
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return candidate;
    }
  }

  return undefined;
}

export function readUnifiedDiffField(value: unknown): string | undefined {
  if (!isPlainRecord(value)) {
    return undefined;
  }

  return readStringField(value, ["unified_diff", "unifiedDiff", "patch", "diff"]);
}

export function normalizeSingleFilePatch(
  patch: string | undefined,
  fileLabel: string,
): string | undefined {
  if (!patch) {
    return undefined;
  }

  const trimmedPatch = patch.trim();
  if (!trimmedPatch) {
    return undefined;
  }

  if (countPatchFileDiffs(trimmedPatch) > 1) {
    // When a sub-agent edits the same file, the tool layer sometimes puts multiple partial diffs into the same field.
    // PatchDiff only analyzes document patches; rendering it directly will go wrong and make "click on the file name to see changes" fail.
    // First, keep the multi-document patch; let the upper layer return old/newText to build a diff for a single document (or a preview of the document).
    return undefined;
  }

  if (/^---\s+/m.test(trimmedPatch) && /^\+\+\+\s+/m.test(trimmedPatch)) {
    return trimmedPatch;
  }

  if (trimmedPatch.startsWith("@@ ")) {
    const firstHeader = trimmedPatch.match(/^@@\s-(\d+)(?:,(\d+))?\s\+(\d+)(?:,(\d+))?\s@@/m);
    const deletedCount = Number(firstHeader?.[2] ?? firstHeader?.[1] ?? "1");
    const addedCount = Number(firstHeader?.[4] ?? firstHeader?.[3] ?? "1");

    // The unified_diff returned by tools is often only a single hunk, with no document header.
    // In the "new document" scenario, if it still begins with --- a/file, PatchDiff will parse it as a normal change
    // When a whole file is added, it is easier to pull the whole page down. Here we use the first hunk to determine whether it is purely new and supply the /dev/null header.
    return [
      deletedCount === 0 && addedCount > 0 ? "--- /dev/null" : `--- a/${fileLabel}`,
      addedCount === 0 && deletedCount > 0 ? "+++ /dev/null" : `+++ b/${fileLabel}`,
      trimmedPatch,
    ].join("\n");
  }

  // apply_patch The original text may also include @@, But it is not standard unified diff.
  // No compulsory content ---/+++ Head or otherwise summary When opening the file, it will be deformed patch Send to PatchDiff.
  return trimmedPatch;
}

export function readRawToolCallInput(raw: unknown): unknown {
  if (!isPlainRecord(raw)) {
    return null;
  }

  if ("rawInput" in raw && raw.rawInput !== undefined) {
    return raw.rawInput;
  }

  // Orvlet protocol of permission/request payload by schema Put the tool parameters input,
  // previous UI Read only compatible input fields rawInput, Write/Edit It will degrade into the whole JSON Showing and not documenting diff.
  return "input" in raw ? raw.input : null;
}

export function readStructuredDiffBlock(
  value: unknown,
): { path?: string; oldText: string; newText: string } | null {
  if (!isPlainRecord(value) || value.type !== "diff" || typeof value.newText !== "string") {
    return null;
  }

  return {
    path: typeof value.path === "string" && value.path.trim() ? value.path : undefined,
    oldText:
      typeof value.oldText === "string"
        ? value.oldText
        : value.oldText == null
          ? ""
          : String(value.oldText),
    newText: value.newText,
  };
}

export function readRawToolCallChanges(raw: unknown) {
  if (!isPlainRecord(raw)) {
    return {
      directChanges: null,
      rawInputChanges: null,
      rawOutputChanges: null,
    };
  }

  const rawInputSource = readRawToolCallInput(raw);
  const rawInput = isPlainRecord(rawInputSource) ? rawInputSource : null;
  const rawOutput = isPlainRecord(raw.rawOutput) ? raw.rawOutput : null;

  return {
    directChanges: isPlainRecord(raw.changes) ? raw.changes : null,
    rawInputChanges: rawInput && isPlainRecord(rawInput.changes) ? rawInput.changes : null,
    rawOutputChanges: rawOutput && isPlainRecord(rawOutput.changes) ? rawOutput.changes : null,
  };
}

export interface RawToolCallFileSummary {
  path: string;
  actionLabel: "Created" | "Edited" | "Deleted";
  operationKind: EditOperationKind;
  fileName: string;
  filePath: string | null;
  fileIconSrc: string;
  changeStat?: { added: number; removed: number };
  patch?: string | null;
}

/**
 * Chatting area tool card rendering run Everything needed to stand workflow run The host is `toolCallId` Connecting `workflowRuns` Projects are good.
 *
 * It is intended to be the only four fields: the card is**Entrance and summary**, Budget, event logs, results and failure panels are all on the details page.
 */
export interface WorkflowRunCardSummary {
  runId: string;
  /**
   * Start this run of **CreateWorkflow** id (projected `run.toolCallId`).
   * Opening the side bar run view, the request must bring it —
   * `WorkflowRunSidePane` uses this id to go to the window to find the
   * start (causalityGraph with the script original text is on that line;
   * byRunId the link is filled, byToolCallId is the key of the table's
   * value); resume does its own toolCallId **not** this value (resume to
   * do display there is no picture).
   */
  toolCallId?: string;
  status: WorkflowRunState["status"];
  /** `stopped` The reason; the project belt is brought. */
  stopReason?: WorkflowRunState["stopReason"];
  /** It is calculated (`phase === "settled"`)The number of nodes. */
  nodesSettled: number;
  /**
   * Observed scheduled node count (not a static ceiling): dynamic workflow node counts are determined at runtime,
   * so progress is expressed as settled count out of observed scheduled nodes rather than a fixed percentage.
   */
  nodesTotal: number;
  /**
   * Number of subjects (projects) `run.actors.length`). The numbers on the card only say the phase and the sub-agent.
   *
   * It is still optional: the linking table has two functions to keep it
   * filled, but the type does not require — cold back after landing,
   * journal two of the bottom merge has been removed, today there is no
   * second producer; the consumer side is old to the absence of tolerance,
   * not writing numbers.
   */
  agents?: number;
  /**
   * This live project run: the card is built from the time line models
   * (lights, pills, tintures) journal absence at the bottom — at that
   * time, only the state word, the time line is static.
   */
  run?: WorkflowRunState;
  /**
   * Can be recovered (live projections) `cancelled`, or journal Summary of the CLI of resume The door is counted `resumable`).
   * Card of foot Resume only when it is present; UI Never put on themselves status + failureCode and guidance.
   */
  resumable?: true;
}

/**
 * one one CreateWorkflow / AmendWorkflow The hosts are set in the line window and the hosts are listed in the line (`v4/workflowDraftJoin.ts`), renderer Read-only.
 */
export interface WorkflowDraftPosition {
  /** The second post: the same spectrum, the same round, the first post since the last edition, from 1 to stand. */
  ordinal: number;
  /** There is a line behind the spectrum: the feedback line of the vacuum ring lights from the warning color to neutral. */
  superseded: boolean;
}

export interface ToolCallBlockRenderContext {
  isOfficeMode?: boolean;
  /** Only the permission panel sets this to show the exact inputs the user must approve. */
  isApprovalPreview?: boolean;
  toolCallNode: TaskChatToolCallTreeNode;
  workspacePath: string;
  /** Exact workspace, remote session, task and log epoch; absent disables live recording. */
  recordingScope?: string;
  /** This task's workspace is a local project; false or absent when remote or unknown. */
  workspaceIsLocal?: boolean;
  /**
   * The subject subject ( store Closed: by building render context The host
   * (ToolCallBlock / PermissionDialog from the upper level, to the
   * MessageResponse / EditInlineDiffContent Showing the components light/dark and distribution.
   * The components are displayed in the absence "system" to the bottom.
   */
  theme?: Theme;
  /** Preview code setup ( store Closed separation: on the top, the host enters and keeps the reference stable. */
  codePreviewSettings?: CodePreviewSettings;
  displayModel: ToolDisplayModel;
  viewerSource: CodeViewerSource | null;
  rawFileSummaries: RawToolCallFileSummary[];
  isRunning: boolean;
  statusLabel: string;
  sourceLabel?: string;
  errorText?: string;
  childToolList: ReactNode;
  showIcon?: boolean;
  /** CUA Group Subjects are increased App Icon; Independence CUA Keep the default size. */
  cuaAppIconClassName?: "size-4" | "size-5";
  kindLabelOverride?: ReactNode;
  showTodoToolCalls?: boolean;
  disableSummaryContentAnimation?: boolean;
  /** Changes The subjects may be diff It’s already existing until it’s loaded, and the first number also needs to be played into the animation. */
  animateDiffCountOnMount?: boolean;
  canToggle?: boolean;
  forceOpen?: boolean;
  /**
   * v4 subagent child session The read-only observation entrance. Agent renderer Change the summary
   * Open the right side tab The action; not Agent The tools are ignored.
   */
  agentSummaryAction?: {
    onActivate: () => void;
    testId?: string;
  };
  /** v4 is matched subagentRow projected runtime Type of authority; fluid input Priority is not yet fully used. */
  authoritativeAgentType?: string;
  /** The model the subagent runs on, from its spawn event (row 2505). */
  authoritativeAgentModel?: string;
  /** Set while the subagent waits for memory before its local model starts (specs/local-model-agent-aids.md). */
  subagentMemoryWaitStartedAt?: number;
  /** Set while the subagent waits for a free slot of its provider (specs/local-model-agent-aids.md). */
  subagentSlotWaitStartedAt?: number;
  /** ExitPlanMode Scheduled card: bound by Session host parent/session scope Then open Side Pane. */
  onOpenPlanDetail?: (request: Omit<OpenPlanDetailSideTabRequest, "parentSessionId">) => void;
  /**
   * Opens the workflow run detail pane.
   * ToolCall and run identities are resolved by the host; presence of this callback gates the navigation button.
   */
  onOpenWorkflowRun?: (request: { workflowName?: string; phaseId?: string }) => void;
  /**
   * Card of foot Resume: The same with the details page
   * v4 `resumeWorkflowRun {workId}` Command, the host connected runId With session. Absence does not render the button.
   */
  onResumeWorkflowRun?: (request: { workflowName?: string }) => void;
  /**
   * Take a pill and open it directly transcript: The identity card is issued ( run, Site, serial number, running-time name, session id Some of them accompany;
   * The pill that has not yet been started can also be opened, falling to occupation tab), Session with workspace The host binds the identity. If absent, the pill is not clickable.
   */
  onOpenWorkflowActor?: (request: {
    runId: string;
    actorSessionId?: string;
    siteId: string;
    ordinal: number;
    actorName?: string;
  }) => void;
  /**
   * Screenshots of pill → The script transcript tab: The card is only delivered
   * The stage of this station id (The name and the exhibition, run, Launch line and session identity is tied to host (same) `onOpenWorkflowRun`).
   * The absence of the script pill is not pointable.
   */
  onOpenWorkflowWorkspace?: (request: { phaseId: string; workflowName?: string }) => void;
  /**
   * Product pill under time line → Products tab:
   * The card only delivered the product id, run The identity of the meeting is bound by the host. absence means the pill is prohibited.
   */
  onOpenWorkflowArtifact?: (artifactId: string) => void;
  /**
   * Linked workflow run state.
   * Dynamic workflows do not have a fixed static node total; progress is displayed as settled nodes out of observed scheduled nodes.
   */
  workflowRun?: WorkflowRunCardSummary;
  /**
   * The tool is called to the draft position; the card is not numbered and the light is kept as a warning when absent (the host has no line window, e. g. read-only shared).
   * and `workflowRun` Not to sub-tools card: location toolCallId Connecting, to another line is the letter of another person.
   */
  workflowDraft?: WorkflowDraftPosition;
  onOpenCodeViewer?: (source: CodeViewerSource) => void;
  onOpenFileLink?: (target: MessageFileLinkTarget) => void;
  onOpenBrowserUrl?: (url: string) => void;
  /** Time-to-date task tool card to the management page; automationId Open the details directly when there is. */
  onOpenAutomationsMain?: (automationId?: string) => void;
  /** A Bash card that started a background command: "Open in Background tasks" (specs/background-tasks.md). */
  onOpenInBackgroundTasks?: (workId?: string) => void;
  onLoadFullToolCallFields?: (toolId: string) => Promise<boolean | void> | boolean | void;
}

export interface EditKindSource {
  toolName?: string | null;
  kind?: string | null;
  title?: string | null;
  input?: unknown;
  output?: unknown;
  raw?: unknown;
}

export type EditOperationKind = "write" | "edit" | "update" | "delete";
export type EditKindLabelId =
  | "chat.toolCall.edit.writing"
  | "chat.toolCall.edit.updating"
  | "chat.toolCall.edit.deleting"
  | "chat.toolCall.edit.editing"
  | "chat.toolCall.kind.write"
  | "chat.toolCall.kind.delete"
  | "chat.toolCall.kind.edit";
