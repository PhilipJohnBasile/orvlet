import type {
  RuntimeInputPresentation,
  ModelCacheControl,
  ModelMessageContent,
  Model,
  ModelReasoningContentBlock,
  TokenUsageInfo,
} from "@orvlet/contracts";
import type {
  ContextDocumentSourceSpan,
} from "@orvlet/shared/last-model-request";
import type {
  SystemReminderSource,
} from "../system-reminder/source.js";

// Tool call from model (simple type, no brand)
export interface ToolCallInput {
  id: string;
  name: string;
  input: unknown;
  /** Shared monotonic arrival order index across reasoning, text, and tool blocks within one assistant step. */
  blockIndex?: number;
}

export type ReasoningContentInput = ModelReasoningContentBlock;

export interface ModelInputMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: ModelMessageContent;
  cacheControl?: ModelCacheControl;
  toolCalls?: ToolCallInput[];
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  providerId?: Model["providerId"];
  modelId?: Model["modelId"];
  signedReasoningReset?: boolean;
}

export type RuntimeMessageSource =
  | SystemReminderSource
  | "output_token_continuation"
  | "shared_context"
  | "real_user"
  | "external_content"
  | "legacy_synthetic"
  | "adapter_request";

export interface RuntimeMessageMetadata {
  /** Content-free provenance produced by the composer Read owner. */
  documentSources?: readonly ContextDocumentSourceSpan[];
  source: RuntimeMessageSource;
  inputPresentation?: RuntimeInputPresentation;
}

export interface RuntimeMessageMessageEntry {
  kind?: "message";
  message: ModelInputMessage;
  metadata?: RuntimeMessageMetadata;
  /** Assistant's own provider tokens that have already been submitted; not sent to the provider. */
  tokens?: TokenUsageInfo;
  /** Only takes effect within the current query; must not enter canonical history or Session persistence. */
  queryScope?: "output_token_continuation";
  /** Shared compaction group key for multiple assistant entries split from one persisted assistant message. */
  compactGroupKey?: string;
  /** A tool result that carries the user's own words (a denial reason, review feedback); never rewound away. */
  userFeedback?: true;
  /** Row 1978: the tool declared that this result carries file/shell or web/MCP content. */
  untrustedContent?: "file" | "outside";
  /**
   * A compaction summary built from history that held outside content (specs/model-context-compaction.md,
   * "Summary provenance"). Not provenance of the entry's author: it only keeps the entry out of the
   * memory extraction agent's input.
   */
  derivedFromExternalContent?: true;
}

export interface RuntimeAttachmentEntry {
  kind: "attachment";
  content: string;
  cacheControl?: ModelCacheControl;
  metadata: RuntimeMessageMetadata;
  /** See `RuntimeMessageMessageEntry.derivedFromExternalContent`. */
  derivedFromExternalContent?: true;
}

export type RuntimeMessageEntry = RuntimeMessageMessageEntry | RuntimeAttachmentEntry;

export interface CacheStats {
  totalMessages: number;
  cachedMessages: number;
  lastCacheHit: boolean;
  cacheReadTokens?: number;
}

// ============================================================
// Message History Interface
// ============================================================

export interface MessageHistory {
  // Initialize with optional system prompt or context prefix messages
  init(systemPromptOrMessages?: string | Array<ModelInputMessage | RuntimeMessageEntry>): void;

  // Add user message
  addUser(content: ModelMessageContent, metadata?: RuntimeMessageMetadata): void;

  // Add structured internal context that provider projection renders at request time.
  addAttachment(source: SystemReminderSource, content: string, documentSources?: readonly ContextDocumentSourceSpan[]): void;

  // Add already-built runtime entries while preserving their source metadata.
  addEntries(entries: readonly RuntimeMessageEntry[]): void;

  // Add assistant message (may include tool calls)
  addAssistant(
    content: string,
    toolCalls?: ToolCallInput[],
    reasoning?: ReasoningContentInput[],
    model?: Pick<Model, "providerId" | "modelId">,
    tokens?: TokenUsageInfo,
  ): void;

  // Add tool result
  addToolResult(
    toolCallId: string,
    toolName: string,
    content: ModelMessageContent,
    success: boolean,
    isError?: boolean,
    untrustedContent?: "file" | "outside",
  ): void;

  // Borrow the current authority entries; read-only synchronization only. When crossing an asymmetric boundary, the caller may take several small group snapshots.
  borrowReadOnlyRuntimeEntries(): readonly RuntimeMessageEntry[];

  // Create a writable defensive copy; internal normal read-only paths should use `borrowReadOnlyRuntimeEntries`.
  toRuntimeEntries(): RuntimeMessageEntry[];

  // Replace the active provider-visible history after compact/rewind.
  replaceMessages(messages: readonly (ModelInputMessage | RuntimeMessageEntry)[]): void;

  // Get current message count
  getMessageCount(): number;

  // Cache management
  getCacheStats(): CacheStats;
  setCacheHit(tokens?: number): void;
  setCacheMiss(): void;

  // Reset for new turn
  reset(): void;
}
