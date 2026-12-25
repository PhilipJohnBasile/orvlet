import type {
  createPartId,
  MessageId,
  SessionEvent,
  TraceContext,
  TurnId,
} from "../deps.js";

export type Lane = "text" | "reasoning";

interface OpenPart {
  id: ReturnType<typeof createPartId>;
  text: string;
  start: number;
}

export interface AssistantStep {
  messageId: MessageId;
  created: number;
  text?: OpenPart;
  reasoning?: OpenPart;
  hasTools: boolean;
  declarationIndex: number;
}

export interface ToolRow {
  id: string;
  partId: ReturnType<typeof createPartId>;
  messageId: MessageId;
  declarationIndex: number;
  toolName: string;
  input: Record<string, unknown>;
  startedAt?: number;
  done: boolean;
}

export interface ExternalAgentTimelineContext {
  turnId: TurnId;
  traceContext: TraceContext;
  userMessageId: MessageId;
  /** Stamped on this agent's messages at the edge (specs/multi-ai-chat.md). */
  ai: import("@orvlet/shared/ai-participants").AiAttribution;
  agentTitle: string;
  /** Permission mode frozen by admission for this turn. */
  permissionMode?: string;
  /** Opt-in (row 3098): the agent's approvals follow the task's permission mode. */
  followsPermissionMode?: () => Promise<boolean>;
  events: SessionEvent[];
}
