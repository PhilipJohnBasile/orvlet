// Re-home products (for removal) to the orvletChatMessages route, the model orvlet-task-types-core).
// This file carries the legacy message conversion layer (orvletChatMessages/orvletChatMessageHelpers); it still survives.
// type-only Type of consumption: TaskChatMessage / TaskChatToolCall / TaskChatMessagePart.
// The consumer: ToolCallBlocks(toolCallTree) / PermissionDialog / taskChangeSummary /
// treemappingActivity / codeViewer / toolDisplay / toolError / app-shell Testing the injection channel.
// When the old news is running ( orvletChatMessages.ts)After removal, here is the only source of fact of this type of page.
import type {
  OrvletAssistantMessagePart,
  OrvletAssistantMessageFeedback,
  OrvletPromptAttachment,
  OrvletTimelineMeta,
  OrvletTaskSnapshotBodyRef,
  OrvletTaskSnapshotToolFieldRef,
  OrvletTaskSnapshotToolSlice,
} from "@orvlet/shared";

export interface TaskChatToolCall {
  toolId: string;
  /** The top toolCallId; null The Lord agent, It means that it comes from some Task/Agent the substrate. */
  parentToolUseId?: string | null;
  /** Orvlet Fixed tool name; kind Keeped for the old Orvlet Agent Photo and UI Compatibility of classification. */
  toolName?: string;
  kind: string;
  title?: string;
  input: unknown;
  status: string;
  /** parentToolUseId The Son of Appropriate agent The original output. */
  content?: string;
  /** parentToolUseId The Son of Appropriate agent Think about output. */
  thought?: string;
  output?: unknown;
  error?: string;
  raw?: unknown;
  /** The tool fields are referred after the budget cut; for the full re-fill of the tool on request input/output/raw. */
  snapshotRefs?: OrvletTaskSnapshotToolFieldRef[];
  /** tool call The local time for the first time in the current message stream is only used to identify the tool calls that are running for a long time. */
  startedAt?: number;
}

export type TaskChatMessagePart = OrvletAssistantMessagePart;

export interface TaskModelChangeUiTimeline {
  type: "model_change";
  fromModelLabel: string;
  toModelLabel: string;
}

export type TaskUiTimelineMeta = TaskModelChangeUiTimeline;

export interface TaskChatMessage {
  id: string;
  /** session snapshot The Stability Agreement messageId; Real time flow id It may only be temporary identity. */
  protocolMessageId?: string;
  /** snapshot The fusion assistant The original preserved messageId Collections, to use timeline anchor The fate of the previous news. */
  mergedMessageIds?: string[];
  role: "user" | "assistant";
  content: string;
  timestamp: number;
  /** assistant It belongs to legacy goal Show iteration; only for the status document of the historical area, not involved verifier round of judgment. */
  goalIteration?: number;
  /** UI-only streaming Divide; to be used to cut off model-only goal Run and not participate goal The rotating word. */
  streamGroupId?: string;
  mailboxMessage?: {
    content: string;
    createdAt?: string;
    fromSessionId: string;
    messageId: string;
  };
  /** assistant The historical zone ends up; only after the end of this round is written, avoid UI Every recovery is re-estimated. */
  durationMs?: number;
  /** assistant Stop with initiative/termination; to be used UI the depression latest The area is erroneously defined as “natural accomplishment”. */
  interrupted?: boolean;
  /** The User assistant Local feedback; only showing/Persistence, do not enter the context of the follow-up model. */
  feedback?: OrvletAssistantMessageFeedback;
  attachments?: OrvletPromptAttachment[];
  toolCalls?: TaskChatToolCall[];
  thought?: string;
  /**
   * beforehand assistant News is only thought/tool/content Three combined fields rendered,
   * When the same round has both the original text and the tool call, UI It can only be fixed"The tool is up, the original text is down".
   * This is an additional record of the true arrival order of streaming events so that the rendering layer can be reset by event order instead of hard layout by Field.
   */
  parts?: TaskChatMessagePart[];
  /** The conversation rounds that belong to the message, used to connect per-turn Summary of document changes and rollbacks */
  turnIndex?: number;
  /** Big news first preview The full text is referred to. when there is UI The original text must be considered as incomplete. */
  bodyRefs?: OrvletTaskSnapshotBodyRef[];
  /** The truncated info returned by the tools call count; used to supplement "View More Tool Calls". */
  toolSlice?: OrvletTaskSnapshotToolSlice;
  /** Is it still on flow output, only for current operating period UI Recovery, not participating in sustainability */
  streaming?: boolean;
  /** Orvlet Agent synthetic timeline News, not involved assistant The text, the tool call and fork. */
  syntheticTimeline?: OrvletTimelineMeta;
  /** UI-only synthetic timeline Notice, not enter the agreement or local history. */
  uiTimeline?: TaskUiTimelineMeta;
  /** Orvlet CLI turn steering Status labels are used only for the display of user messages. */
  turnSteer?: {
    status: "guided";
  };
}
