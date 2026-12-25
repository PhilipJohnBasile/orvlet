import type { AsyncQuestionActions } from "./AsyncQuestionCard.js";
import type { RetryDeniedToolCallHandler } from "./DeniedActionRetryAction.js";
import type { AssistantMessageEditHandler } from "./AssistantMessageEditDialog.js";
import type { TurnBriefDispatch } from "./useTurnBrief.js";
// v4 Rendering up the text ( ai-elements / ToolCallBlocks The hosts are required to return to the injection).
// Injection Models PermissionDialog (store Exhibition: The component is not displayed store,
// theme / codePreviewSettings The host ( SessionPane)Go down and go stable props.
import type { CodePreviewSettings } from "@/lib/codePreviewSettings.js";
import type { CodeViewerSource } from "@/lib/codeViewer.js";
import type { AssistantPreviewCardsAutoOpenRequest } from "@/lib/assistantPreviewCards.js";
import type { OpenAutomationsMain } from "@/lib/taskNavigationHistory.js";
import type { MessageFileLinkTarget } from "@/components/ai-elements/message.js";
import type { WorkflowCausalityGraphData } from "@/components/workflow-graph/types.js";
import type { WorkflowRunSettingsChange } from "@/components/workflow-timeline/workflowRunSettings.js";
import type { WorkflowDraftPosition, WorkflowRunCardSummary } from "@/ToolCallBlocks/shared.js";
import type { Theme } from "@/useTheme.js";
import type { ModelSelectionView } from "@orvlet/services";
import type { ConversationAttachmentReadParams, ConversationTransport } from "@/v4/transport.js";
import type {
  OpenPlanDetailSideTabRequest,
  OpenWorkflowActorSessionSideTabRequest,
  OpenWorkflowArtifactSideTabRequest,
  OpenWorkflowRunSideTabRequest,
  OpenWorkflowWorkspaceSideTabRequest,
  OpenSubagentSideTabRequest,
} from "@/lib/workspaceSidePane.js";
import type {
  CommandAck,
  ConversationRowTarget,
  TurnHeaderRow,
  V4ConversationFileChangesResult,
  V4ConversationFileRewindPreviewResult,
} from "@orvlet/shared/orvlet-protocol-v4";

export type ConversationFileChangesState = Exclude<
  NonNullable<TurnHeaderRow["fileChanges"]>["state"],
  undefined
>;

export interface ConversationRowRenderContext {
  asyncQuestionActions?: AsyncQuestionActions;
  onTurnBriefCommand?: TurnBriefDispatch;
  /** Undo one memory change from its conversation marker (specs/agent-memory.md). */
  onUndoMemoryChange?: (changeId: string) => void;
  /** Retry the latest turn on another model after a refusal (specs/model-routing-and-review-loops.md). */
  onRetryWithModel?: (choice: { providerId: string; modelId: string }) => void;
  /** Continue a reply that stopped at the output limit (specs/output-limit-continue.md). */
  onContinueAfterOutputLimit?: () => void;
  /** Open the task's budget (the cost view) from a budget-stopped notice (row 3231). */
  onOpenTaskBudget?: () => void;
  /** The latest real user request, quoted by the safer follow-ups of a refusal notice (row 2417). */
  refusedRequestText?: string;
  /** Sends a safer follow-up prompt from a refusal notice as the next message (row 2417). */
  onSendSaferFollowUp?: (prompt: string) => void;
  turnBriefsEnabled?: boolean;
  turnBriefModelLabel?: string;
  logEpoch?: string;
  workspacePath: string;
  /** current workspace Host The User Home, used for analysis Assistant in the output ~/ The path. */
  workspaceHomePath?: string;
  workspaceIdentity?: string;
  workspaceRemoteSessionId?: string;
  /** SessionPane From the target Host Choose the same model View. */
  modelSelectionView?: ModelSelectionView | null;
  theme: Theme;
  /** It is necessary to keep the reference stable ( MessageResponse/ToolCallBlock of memo of dependence). */
  codePreviewSettings: CodePreviewSettings;
  /** current pane The Binding Father session; subagent The right side tab Use it as a father’s task grouping. */
  sessionId?: string | null;
  /** The top floor of the tree session; Details tab Around the level according to that id The group. */
  rootSessionId?: string | null;
  /** @deprecated The old in-line is underwrapped; the new sub-session is unified to open the side bar details. */
  inSubagentDrilldown?: boolean;
  /** The Phone /remote Compressed mode: hiding the outside App Open the drop and save only the application preview. */
  /** current session currently compact or goal verify; Special state UI Exclusive progress feedback. */
  chatLoadingBlockedByActiveWork?: boolean;
  /** current session Waiting for authorization confirmation or AskUserQuestion Reply, hiding the bottom ChatLoading. */
  chatLoadingBlockedByInteraction?: boolean;
  /**
   * Host time the running main-turn model request started, while it has not streamed its first
   * token (specs/provider-neutral-models.md "Waiting for the first token").
   */
  modelWaitStartedAt?: number;
  /** Prompt positions processed and the prompt's total, when the server streams prompt progress. */
  modelWaitProcessed?: number;
  modelWaitTotal?: number;
  /** Normal settings: whether rendering in the dialogue message stream reasoning / thought and yeah. */
  messageStreamShowReasoning?: boolean;
  /** current assistant The first round reasoning row; It is still necessary to show when closing the full thought. */
  messageStreamFirstReasoningRowId?: number;
  /**
   * Effective reasoning display of the task and view (specs/transcript-views.md, "Reasoning
   * display"): hidden shows no block, expanded opens every block. Absent keeps the older behavior.
   */
  reasoningDisplay?: "expanded" | "collapsed" | "hidden";
  /** The Thinking view explains once per turn that a provider returned only reasoning summaries. */
  reasoningSummaryNote?: boolean;
  /** Normal settings: whether rendering in the dialogue message stream Todo The tool card. */
  messageStreamShowTodos?: boolean;
  /** Ordinary settings: whether the continuous gathering Explore-compatible The tool. */
  toolGroupingExploreEnabled?: boolean;
  /** General Settings: Whether or not to aggregate continuously non-read-only Shell The tool. */
  toolGroupingTerminalEnabled?: boolean;
  /** Ordinary settings: whether to gather continuous files into the writing tool. */
  toolGroupingChangesEnabled?: boolean;
  /**
   * Tier 1 fork Go to the present pane Cut to Target Session forkNotice → Parent Session, Reuse onSessionCreated
   * The place is changed). rowId reservation Tier 2 precisely rolled —
   * current forkNotice.parentRowId and constantly 0 placeholder; ignore
   * for now.
   * It is necessary to keep the reference stable ( rowContext of memo of dependence).
   */
  onNavigateToRow?: (sessionId: string, rowId: number) => void;
  /** Assistant Preview Cards: Website The card preview entrance, by app shell Injection side pane The behavior. */
  onOpenBrowserUrl?: (url: string) => void;
  /** Optional in-app handler for recognized HTTPS GitHub/Linear issue URLs inside inline visual replies (row 3306). */
  onOpenIssueUrl?: (url: string) => boolean;
  onOpenAutomationsMain?: OpenAutomationsMain;
  /** Assistant Preview Cards: Markdown/file card preview entrance, by app shell Injection code viewer The behavior. */
  onOpenCodeViewer?: (source: CodeViewerSource, options?: { preview?: boolean }) => void;
  /** Desktop The completion PPTX: by shell The atom creates several right-wing sides Preview Tab. */
  onAutoOpenAssistantPptx?: (request: AssistantPreviewCardsAutoOpenRequest) => void;
  /** current renderer observed running → completedSuccess Then lock to specific turn. */
  assistantPreviewPptxAutoOpenTarget?: { turnId: string; key: string } | null;
  /** Assistant markdown Local file link entrance: by shell United stat After the flow to the preview or document tree. */
  onOpenFileLink?: (target: MessageFileLinkTarget) => void;
  onOpenSubagentSession?: (request: OpenSubagentSideTabRequest) => void;
  onOpenPlanDetail?: (request: OpenPlanDetailSideTabRequest) => void;
  onOpenWorkflowRun?: (request: OpenWorkflowRunSideTabRequest) => void;
  /**
   * View the full size of the product tab The entrance.
   *
   * ⚠ The term: here artifact It is a script `artifact.*` The product is published to the user, not that inside the engine
   * "The script’s top layer returns the value.”
   *
   * and `onOpenWorkflowRun` The purpose of the line (which one run What is the product, the meeting and workspace Identity
   * Supplemented by the host. **No version number** — chip term is "Let me
   * see this product", and the point is the latest version.
   */
  onOpenWorkflowArtifact?: (request: OpenWorkflowArtifactSideTabRequest) => void;
  /**
   * Canceling a work backward (`cancelBackgroundWork{workId}`), Connected by the host dispatchCommand + sessionId.
   *
   * The Round run Card to do it.” Stop run": run of
   * `runId ≡ workId`, With detailed side panels / the same cancellation path as the task list. Notification rows are already terminal and do not require
   * The entrance is cancelled, so the capacity is context The absence; run The card is the first running The stop button is rendered
   * Transcribe line, so add this optionfield. Host ( SessionPane)The whole card is not cancelled without a read-only session.
   */
  onCancelBackgroundWork?: (workId: string) => void;
  /**
   * Opens the task's Background tasks side pane tab, expanding one background work when given
   * (specs/background-tasks.md). Absent where the host has no side pane.
   */
  onOpenBackgroundTasks?: (workId?: string) => void;
  /**
   * Pauses the approval reviewer for this task from a tool row it approved
   * (specs/approval-reviewer.md; `snoozeInteractionAutoResolution{interactionId}`).
   */
  onPauseApprovalReviewer?: (interactionId: string) => Promise<boolean>;
  /**
   * One fresh retry of a tool call the user denied (specs/denied-action-retry.md;
   * `retryDeniedToolCall{target, actionDigest}` fenced by the projection's log epoch).
   */
  onRetryDeniedToolCall?: RetryDeniedToolCallHandler;
  /**
   * Edits the answer and/or thinking text of a finished assistant message
   * (specs/assistant-message-edit.md; `editAssistantMessage{target, text?, reasoning?}`). Absent in read-only sessions.
   */
  onEditAssistantMessage?: AssistantMessageEditHandler;
  /** The thinking text of an assistant message (rows of the live projection), or undefined when it has none. */
  getAssistantReasoningText?: (entityId: string) => string | undefined;
  /**
   * Tool card foot Resume: The same with the details page
   * v4 `resumeWorkflowRun {workId ≡ runId}`. Read-only session not injected by the host.
   */
  onResumeWorkflowRun?: (workId: string, name?: string) => void;
  /**
   * run The “configuration” of the card: v4
   * `amendWorkflowRunSettings {workId ≡ runId, ...Changed settings}`, Back to ACK Rejected the reason for the rejection Resume
   * Same two doors (read-only, greyscale): none on the missing card Configure.
   */
  onAmendWorkflowRunSettings?: (
    workId: string,
    change: WorkflowRunSettingsChange,
  ) => Promise<CommandAck>;
  /** Current model of the meeting (the name of the first "Session Model" in the "Configuration" layer); if unread or absent, the first written "Session Model". */
  workflowSessionModel?: { providerId: string; modelId: string };
  /**
   * Stop thinking: ends the reasoning of this task's running Orvlet Engine request early; the model
   * then answers from what it has thought (specs/orvlet-engine-cache-and-reasoning.md). Absent unless
   * the task runs locally on an Orvlet Engine provider in the desktop app. Resolves to an error
   * message when nothing was stopped.
   */
  onStopThinking?: () => Promise<string | null>;
  /**
   * Sub-agent tablets on the tool card → The child’s agent transcript tab: With the detail page agent line the same open route, hosts complete workspace The identity.
   */
  onOpenWorkflowActor?: (request: OpenWorkflowActorSessionSideTabRequest) => void;
  /**
   * Screenshots on the tool card → to be run The script transcript tab:
   * With the scripture line on the detailed page back line the same open route, the host fills up workspace The identity.
   */
  onOpenWorkflowWorkspace?: (request: OpenWorkflowWorkspaceSideTabRequest) => void;
  /**
   * CreateWorkflow The tool calls → workflow run The report is published by the host `workflowRuns` Projects are created.
   *
   * run The identity must go to the project instead of the output of the tool:`workflowRunSchema.toolCallId` It exists for this connection
   * ("The tool card → the link key of the detailed page”), and v4 The tool line output There is only one word left,
   * `status` / `backgroundTaskId` These structural fields are formatModelContent lost to.
   *
   * Number of steps and not just runId: The card enters run The card, the card, is to render
   * Real-time state words and progress, connecting once and counting them (`workflowRunCardJoin.ts`).
   */
  workflowRunByToolCallId?: ReadonlyMap<string, WorkflowRunCardSummary>;
  /**
   * runId The key link (`workflowRunCardJoin.buildWorkflowRunByRunId`). to
   * ResumeWorkflowRun Use of the tool: in the project run.toolCallId by trans resume The followers**The original
   * CreateWorkflow to**(join I don’t know resume to be toolCallId Never to find,
   * But it displays carrying the cargo runId — by runId connect the same
   * projection.
   */
  workflowRunByRunId?: ReadonlyMap<string, WorkflowRunCardSummary>;
  /**
   * runId → to be run Currently stopped qid by the host, by the host**Live projecting**(Unfortunate journal Based on building
   * (`workflowRunCardJoin.buildWorkflowRunPendingQuestionsByRunId`). Workflow Notification manifest
   * the upgrade entry uses this to Waiting→Answered Turn the key ⟺ run In the live show, it is worth qid = Waiting,
   * Not included = Answered, The full absence = run Not present (neutral) Question).
   */
  workflowRunPendingQuestionsByRunId?: ReadonlyMap<string, ReadonlySet<string>>;
  /**
   * Started toolCallId → to be run The Statistical Map (`workflowRunCardJoin.buildWorkflowGraphByToolCallId`), by the host
   * It is built from the window. image is run Properties of: Round run It’s stuck in the car CreateWorkflow and the ResumeWorkflowRun or
   * Start the wheel, all on run The start toolCallId To this table take a picture.
   */
  workflowGraphByToolCallId?: ReadonlyMap<string, WorkflowCausalityGraphData>;
  /**
   * CreateWorkflow / AmendWorkflow → location of the draft (the draft number, whether it has been replaced), created by the host from the conversation row once again
   * (`workflowDraftJoin.buildWorkflowDraftByToolCallId`). The feedback line is composed from this: the number decides the highlight
   * color; the card is not numbered when absent.
   */
  workflowDraftByToolCallId?: ReadonlyMap<string, WorkflowDraftPosition>;
  fetchFileChanges?: (
    target: ConversationRowTarget,
    options: ConversationFileChangesRequestOptions,
  ) => Promise<V4ConversationFileChangesResult>;
  previewFileRewind?: (
    target: ConversationRowTarget,
  ) => Promise<V4ConversationFileRewindPreviewResult>;
  applyFileRewind?: (target: ConversationRowTarget) => Promise<CommandAck>;
  /** has been sent image/video Preview; by pane connected workspace transport to inject. */
  readAttachment?: (
    params: ConversationAttachmentReadParams,
  ) => ReturnType<ConversationTransport["attachmentRead"]>;
  readAttachmentRange?: (
    params: Parameters<ConversationTransport["attachmentReadRange"]>[0],
  ) => ReturnType<ConversationTransport["attachmentReadRange"]>;
}

export interface ConversationFileChangesRequestOptions {
  /**
   * in operation turn The results will continue projection revision Growth, only re-use the request being carried out;
   * The final turn It is only permitted to continue replaying the successful results after the virtual reboot.
   */
  cachePolicy: "in-flight" | "terminal";
  /** rewind will be the same logEpoch Internal change active/reverted, The terminal cache must be isolated according to the literal state. */
  fileChangesState?: ConversationFileChangesState;
}

export type ConversationReasoningVisibility = Pick<
  ConversationRowRenderContext,
  "messageStreamShowReasoning" | "messageStreamFirstReasoningRowId" | "reasoningDisplay"
>;

export function isConversationReasoningRowVisible(
  rowId: number,
  visibility: ConversationReasoningVisibility,
): boolean {
  if (visibility.reasoningDisplay === "hidden") return false;
  return (
    visibility.messageStreamShowReasoning === true ||
    visibility.messageStreamFirstReasoningRowId === rowId
  );
}
