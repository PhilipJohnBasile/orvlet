// Anthropic wire-protocol compatibility for server-executed provider built-in tools
// (such as `analyze_image` and `webReader`).
//
// Some Anthropic-compatible endpoints run built-in tools server-side and combine multiple internal
// rounds into a single assistant response:
//   text("**🌐 ..." markdown) -> server_tool_use(unknown name) -> text("**Output:** ..." markdown) -> bare tool_result -> next round
// The AI SDK only accepts a fixed allowlist of `server_tool_use` names and rejects bare assistant
// `tool_result` blocks; without rewriting, both structured blocks are dropped and only the rendered
// markdown survives into conversation history. Here we rewrite them to AI SDK-supported
// `mcp_tool_use` / `mcp_tool_result` (provider-executed) and strip structurally confirmed duplicate
// markdown renderings while leaving unpaired bare `tool_result` blocks for the outer compat layer.
//
// Newer server responses emit native `mcp_tool_use` -> `mcp_tool_result` -> result summary markdown.
// Native blocks pass through (patching missing `server_name` and dropping unpaired `mcp_tool_result`
// blocks that would crash AI SDK schema/id lookup), and only structurally confirmed markdown copies
// are removed.

/**
 * Server name written onto rewritten legacy `server_tool_use` blocks and onto upstream
 * `mcp_tool_use` blocks missing `server_name`. The AI SDK schema requires a string.
 */
export const PROVIDER_BUILTIN_TOOL_SERVER_NAME = "orvlet-provider-builtin";

// `server_tool_use` names that `@ai-sdk/anthropic` parses natively; pass through untouched.
const SDK_KNOWN_SERVER_TOOL_NAMES = new Set([
  "web_fetch",
  "web_search",
  "code_execution",
  "text_editor_code_execution",
  "bash_code_execution",
  "tool_search_tool_regex",
  "tool_search_tool_bm25",
  "advisor",
]);

// Duplicate markdown prefixes indexed by buffered role:
// - `call`: call header starting with "**🌐", confirmed only when followed by a server tool call
// - `result`: legacy result copy starting with "**", confirmed only between call and paired tool_result
// - `summary`: new-format summary starting with "**Output:**", confirmed on stop by `**<tool>_result_summary:**`
const RENDERING_PREFIX = { call: "**🌐", result: "**", summary: "**Output:**" } as const;

export function isProviderBuiltinServerToolUse(
  block: Record<string, unknown> | undefined,
): boolean {
  return (
    block?.type === "server_tool_use" &&
    typeof block.id === "string" &&
    typeof block.name === "string" &&
    !SDK_KNOWN_SERVER_TOOL_NAMES.has(block.name)
  );
}

function isUpstreamMcpToolUse(block: Record<string, unknown> | undefined): boolean {
  return block?.type === "mcp_tool_use" && typeof block.id === "string";
}

/**
 * Ensures upstream `mcp_tool_use` blocks carry a string `server_name` required by the AI SDK
 * schema. Returns the original object unchanged when `server_name` is already present.
 */
function withServerName(block: Record<string, unknown>): Record<string, unknown> {
  return typeof block.server_name === "string"
    ? block
    : { ...block, server_name: PROVIDER_BUILTIN_TOOL_SERVER_NAME };
}

/**
 * Confirms a new-format result summary: `**Output:**` immediately followed by the paired tool's
 * summary tag `**<toolName>_result_summary:**`. Checking only the `**Output:**` prefix would strip
 * ordinary model answers that start with `**Output:**`.
 */
function isRenderedSummary(text: string, toolName: string): boolean {
  const trimmed = text.trimStart();
  return (
    trimmed.startsWith(RENDERING_PREFIX.summary) &&
    trimmed
      .slice(RENDERING_PREFIX.summary.length)
      .trimStart()
      .startsWith(`**${toolName}_result_summary:**`)
  );
}

export function toMcpToolUseBlock(block: Record<string, unknown>): Record<string, unknown> {
  return {
    type: "mcp_tool_use",
    id: block.id,
    name: block.name,
    input: block.input ?? {},
    server_name: PROVIDER_BUILTIN_TOOL_SERVER_NAME,
  };
}

export function toMcpToolResultBlock(block: Record<string, unknown>): Record<string, unknown> {
  return {
    type: "mcp_tool_result",
    tool_use_id: block.tool_use_id,
    is_error: block.is_error === true,
    content: toMcpResultContent(block.content),
  };
}

function toMcpResultContent(content: unknown): Array<{ type: "text"; text: string }> {
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (Array.isArray(content)) {
    return content.map((item) => {
      const record = asRecord(item);
      if (record?.type === "text" && typeof record.text === "string") {
        return { type: "text", text: record.text };
      }
      return { type: "text", text: typeof item === "string" ? item : JSON.stringify(item) };
    });
  }
  return [{ type: "text", text: content === undefined ? "" : JSON.stringify(content) }];
}

// --- Streaming SSE responses --------------------------------------------------------------------

export interface SseFrame {
  frame: string;
  separator: string;
}

interface HeldTextBlock {
  index: number;
  frames: SseFrame[];
  text: string;
  role: keyof typeof RENDERING_PREFIX;
  /** Server tool call ID for `result` role; confirmed only when followed by the matching `tool_result`. */
  resultForCallId?: string;
  /** Paired tool name for `summary` role; confirmed on block stop by `**<toolName>_result_summary:**`. */
  summaryForToolName?: string;
  /** True once prefix matched and `content_block_stop` arrived (`call`/`result` await the next block). */
  complete: boolean;
}

/**
 * Per-frame SSE rewriter maintaining per-message state. Returns downstream frames to emit
 * (possibly empty while buffering, or multiple frames when flushing held frames).
 */
export class ProviderBuiltinToolStreamRewriter {
  /** Pending server call ID -> tool name within the current message (shared by legacy and native formats). */
  private readonly pendingResultIds = new Map<string, string | undefined>();
  /** Block indices of unpaired `mcp_tool_result` blocks dropped across start, delta, and stop frames. */
  private readonly suppressedIndexes = new Set<number>();
  private held: HeldTextBlock | undefined;
  /** Call ID of the immediately preceding legacy `server_tool_use` block. */
  private afterServerToolUseId: string | undefined;
  /** Tool name of the immediately preceding paired `mcp_tool_result` block. */
  private afterMcpToolResultName: string | undefined;

  push(input: SseFrame, parsed: Record<string, unknown> | undefined): SseFrame[] {
    // Non-JSON frames (comments, keepalives) and pings do not cross block boundaries.
    if (!parsed) return [input];
    const type = typeof parsed.type === "string" ? parsed.type : undefined;
    const index = typeof parsed.index === "number" ? parsed.index : undefined;
    if (type === "ping") return [input];

    if (type === "message_start") {
      const flushed = this.flushHeld();
      this.pendingResultIds.clear();
      this.suppressedIndexes.clear();
      this.afterServerToolUseId = undefined;
      this.afterMcpToolResultName = undefined;
      return [...flushed, input];
    }

    if (index !== undefined && this.suppressedIndexes.has(index)) {
      if (type === "content_block_stop") this.suppressedIndexes.delete(index);
      return [];
    }

    if (this.held && index === this.held.index) {
      return this.pushHeld(input, parsed, type);
    }

    if (type === "content_block_start" && index !== undefined) {
      const block = asRecord(parsed.content_block);
      const afterServerToolUseId = this.afterServerToolUseId;
      const afterMcpToolResultName = this.afterMcpToolResultName;
      this.afterServerToolUseId = undefined;
      this.afterMcpToolResultName = undefined;
      if (isProviderBuiltinServerToolUse(block)) {
        this.dropConfirmedCopy("call");
        const flushed = this.flushHeld();
        this.pendingResultIds.set(block!.id as string, block!.name as string);
        this.afterServerToolUseId = block!.id as string;
        return [
          ...flushed,
          rewriteFrame(input, { ...parsed, content_block: toMcpToolUseBlock(block!) }),
        ];
      }
      if (isUpstreamMcpToolUse(block)) {
        this.dropConfirmedCopy("call");
        const flushed = this.flushHeld();
        this.pendingResultIds.set(
          block!.id as string,
          typeof block!.name === "string" ? block!.name : undefined,
        );
        const normalized = withServerName(block!);
        return [
          ...flushed,
          normalized === block
            ? input
            : rewriteFrame(input, { ...parsed, content_block: normalized }),
        ];
      }
      if (block?.type === "mcp_tool_result") {
        const flushed = this.flushHeld();
        // The AI SDK looks up the paired call by `tool_use_id` and throws if it is missing; drop
        // unpaired upstream `mcp_tool_result` blocks cleanly across all frames for this index.
        const toolUseId = typeof block.tool_use_id === "string" ? block.tool_use_id : undefined;
        if (toolUseId === undefined || !this.pendingResultIds.has(toolUseId)) {
          this.suppressedIndexes.add(index);
          return flushed;
        }
        this.afterMcpToolResultName = this.pendingResultIds.get(toolUseId);
        this.pendingResultIds.delete(toolUseId);
        return [...flushed, input];
      }
      if (block?.type === "tool_result" && typeof block.tool_use_id === "string") {
        const paired = this.pendingResultIds.delete(block.tool_use_id);
        if (paired) this.dropConfirmedCopy("result", block.tool_use_id);
        const flushed = this.flushHeld();
        if (!paired) return [...flushed, input];
        return [
          ...flushed,
          rewriteFrame(input, { ...parsed, content_block: toMcpToolResultBlock(block) }),
        ];
      }
      const flushed = this.flushHeld();
      if (block?.type === "text") {
        this.held = {
          index,
          frames: [input],
          text: typeof block.text === "string" ? block.text : "",
          role: afterServerToolUseId ? "result" : afterMcpToolResultName ? "summary" : "call",
          ...(afterServerToolUseId ? { resultForCallId: afterServerToolUseId } : {}),
          ...(afterMcpToolResultName ? { summaryForToolName: afterMcpToolResultName } : {}),
          complete: false,
        };
        return [...flushed, ...this.decideHeldPrefix()];
      }
      return [...flushed, input];
    }

    return [...this.flushHeld(), input];
  }

  /** Flushes any still-buffered frames at stream end so content is never dropped silently. */
  finish(): SseFrame[] {
    return this.flushHeld();
  }

  private pushHeld(
    input: SseFrame,
    parsed: Record<string, unknown>,
    type: string | undefined,
  ): SseFrame[] {
    const held = this.held!;
    held.frames.push(input);
    const delta = asRecord(parsed.delta);
    if (type === "content_block_delta" && delta?.type === "text_delta") {
      held.text += typeof delta.text === "string" ? delta.text : "";
    }
    if (type === "content_block_stop") {
      const decided = this.decideHeldPrefix(true);
      if (this.held !== held) return decided;
      held.complete = true;
      if (held.role !== "summary") return decided;
      // New-format summaries have no following structured block: confirm by tool summary tag on
      // block stop, and flush immediately when unconfirmed so prose ordering stays intact.
      this.held = undefined;
      return held.summaryForToolName !== undefined &&
        isRenderedSummary(held.text, held.summaryForToolName)
        ? []
        : held.frames;
    }
    return this.decideHeldPrefix();
  }

  private decideHeldPrefix(stopped = false): SseFrame[] {
    const held = this.held!;
    const text = held.text.trimStart();
    // If the server omitted the summary and went straight to the next call header, switch role to
    // `call` so the header is confirmed by the following tool call block.
    if (held.role === "summary" && text.startsWith(RENDERING_PREFIX.call)) held.role = "call";
    const prefix = RENDERING_PREFIX[held.role];
    const decidable = stopped || text.length >= prefix.length;
    if (!decidable) return [];
    if (!text.startsWith(prefix)) return this.flushHeld();
    return [];
  }

  private dropConfirmedCopy(role: "call" | "result", resultForCallId?: string): void {
    const held = this.held;
    if (!held?.complete || held.role !== role) return;
    if (role === "result" && held.resultForCallId !== resultForCallId) return;
    this.held = undefined;
  }

  private flushHeld(): SseFrame[] {
    const held = this.held;
    this.held = undefined;
    return held ? held.frames : [];
  }
}

function rewriteFrame(input: SseFrame, data: Record<string, unknown>): SseFrame {
  const lineEnding = input.frame.includes("\r\n")
    ? "\r\n"
    : input.frame.includes("\r")
      ? "\r"
      : "\n";
  const type = typeof data.type === "string" ? data.type : "message";
  return {
    frame: `event: ${type}${lineEnding}data: ${JSON.stringify(data)}`,
    separator: input.separator,
  };
}

// --- Non-streaming JSON responses ---------------------------------------------------------------

export function rewriteProviderBuiltinToolContent(content: readonly unknown[]): {
  changed: boolean;
  content: unknown[];
} {
  const output: unknown[] = [];
  const pendingResultIds = new Map<string, string | undefined>();
  let changed = false;
  let previousServerToolUseId: string | undefined;
  let previousMcpToolResultName: string | undefined;
  for (const [position, value] of content.entries()) {
    const block = asRecord(value);
    const afterServerToolUseId = previousServerToolUseId;
    const afterMcpToolResultName = previousMcpToolResultName;
    previousServerToolUseId = undefined;
    previousMcpToolResultName = undefined;
    if (isProviderBuiltinServerToolUse(block)) {
      const previous = asRecord(output.at(-1));
      if (isRenderingText(previous, RENDERING_PREFIX.call)) output.pop();
      pendingResultIds.set(block!.id as string, block!.name as string);
      output.push(toMcpToolUseBlock(block!));
      previousServerToolUseId = block!.id as string;
      changed = true;
      continue;
    }
    if (isUpstreamMcpToolUse(block)) {
      const previous = asRecord(output.at(-1));
      if (isRenderingText(previous, RENDERING_PREFIX.call)) {
        output.pop();
        changed = true;
      }
      pendingResultIds.set(
        block!.id as string,
        typeof block!.name === "string" ? block!.name : undefined,
      );
      const normalized = withServerName(block!);
      if (normalized !== block) changed = true;
      output.push(normalized);
      continue;
    }
    if (block?.type === "mcp_tool_result") {
      if (typeof block.tool_use_id === "string" && pendingResultIds.has(block.tool_use_id)) {
        previousMcpToolResultName = pendingResultIds.get(block.tool_use_id);
        pendingResultIds.delete(block.tool_use_id);
        output.push(value);
      } else {
        changed = true;
      }
      continue;
    }
    if (block?.type === "tool_result") {
      changed = true;
      if (typeof block.tool_use_id === "string" && pendingResultIds.delete(block.tool_use_id)) {
        output.push(toMcpToolResultBlock(block));
      }
      continue;
    }
    const next = asRecord(content[position + 1]);
    if (
      afterServerToolUseId !== undefined &&
      isRenderingText(block, RENDERING_PREFIX.result) &&
      next?.type === "tool_result" &&
      next.tool_use_id === afterServerToolUseId
    ) {
      changed = true;
      continue;
    }
    if (
      afterMcpToolResultName !== undefined &&
      block?.type === "text" &&
      typeof block.text === "string" &&
      isRenderedSummary(block.text, afterMcpToolResultName)
    ) {
      changed = true;
      continue;
    }
    output.push(value);
  }
  return { changed, content: changed ? output : [...content] };
}

function isRenderingText(block: Record<string, unknown> | undefined, prefix: string): boolean {
  return (
    block?.type === "text" &&
    typeof block.text === "string" &&
    block.text.trimStart().startsWith(prefix)
  );
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
