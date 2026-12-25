/**
 * Sampling for MCP Apps (specs/mcp-apps.md, "Sampling and page-registered tools", row 1621).
 * Pure: validates a `sampling/createMessage` request and shapes its result. The bridge handler
 * asks the user and the port calls the task's model; nothing here does I/O.
 */

export const MCP_APP_SAMPLING_METHOD = "sampling/createMessage";
export const MCP_APP_SAMPLING_LIMITS = {
  maxMessages: 16,
  maxTextCharacters: 32_000,
  maxSystemPromptCharacters: 4_000,
  maxTokens: 2_048,
  maxStopSequences: 4,
  maxStopSequenceCharacters: 64,
  maxResultCharacters: 65_536,
} as const;

export interface McpAppSamplingMessage {
  role: "user" | "assistant";
  text: string;
}

export interface McpAppSamplingRequest {
  messages: McpAppSamplingMessage[];
  systemPrompt: string | null;
  maxTokens: number;
  temperature: number | null;
  stopSequences: string[];
  /** Total characters of message text (named in the approval question). */
  textCharacters: number;
}

type Parsed<T> = { ok: true; value: T } | { ok: false; message: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The text of one message's content (a block or an array of blocks); null when not text-only. */
function readTextContent(content: unknown): string | null {
  const blocks = Array.isArray(content) ? content : [content];
  if (blocks.length === 0) return null;
  const texts: string[] = [];
  for (const block of blocks) {
    if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") return null;
    texts.push(block.text);
  }
  return texts.join("\n");
}

/**
 * Validates `sampling/createMessage` params. Text only, bounded, no tools: anything else
 * refuses the whole request — nothing is truncated or clipped to fit.
 */
export function parseMcpAppSamplingRequest(
  params: Record<string, unknown>,
): Parsed<McpAppSamplingRequest> {
  const limits = MCP_APP_SAMPLING_LIMITS;
  if (params.tools !== undefined || params.toolChoice !== undefined) {
    return { ok: false, message: "Sampling in Orvlet does not run tools; remove tools and toolChoice" };
  }
  const rawMessages = params.messages;
  if (!Array.isArray(rawMessages) || rawMessages.length === 0 || rawMessages.length > limits.maxMessages) {
    return { ok: false, message: `sampling needs 1 to ${limits.maxMessages} messages` };
  }
  const messages: McpAppSamplingMessage[] = [];
  let textCharacters = 0;
  for (const raw of rawMessages) {
    if (!isRecord(raw) || (raw.role !== "user" && raw.role !== "assistant")) {
      return { ok: false, message: 'Every message needs role "user" or "assistant" and text content' };
    }
    const text = readTextContent(raw.content);
    if (text === null) {
      return { ok: false, message: "Sampling accepts text content only" };
    }
    textCharacters += text.length;
    if (textCharacters > limits.maxTextCharacters) {
      return { ok: false, message: `Message text is limited to ${limits.maxTextCharacters} characters in total` };
    }
    messages.push({ role: raw.role, text });
  }
  let systemPrompt: string | null = null;
  if (params.systemPrompt !== undefined) {
    if (typeof params.systemPrompt !== "string" || params.systemPrompt.length > limits.maxSystemPromptCharacters) {
      return {
        ok: false,
        message: `systemPrompt must be a string of at most ${limits.maxSystemPromptCharacters} characters`,
      };
    }
    systemPrompt = params.systemPrompt || null;
  }
  const maxTokens = params.maxTokens;
  if (typeof maxTokens !== "number" || !Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > limits.maxTokens) {
    return { ok: false, message: `maxTokens must be an integer from 1 to ${limits.maxTokens}` };
  }
  let temperature: number | null = null;
  if (params.temperature !== undefined) {
    if (typeof params.temperature !== "number" || !Number.isFinite(params.temperature) || params.temperature < 0 || params.temperature > 2) {
      return { ok: false, message: "temperature must be a number from 0 to 2" };
    }
    temperature = params.temperature;
  }
  const stopSequences: string[] = [];
  if (params.stopSequences !== undefined) {
    if (!Array.isArray(params.stopSequences) || params.stopSequences.length > limits.maxStopSequences) {
      return { ok: false, message: `stopSequences is limited to ${limits.maxStopSequences} strings` };
    }
    for (const sequence of params.stopSequences) {
      if (typeof sequence !== "string" || sequence.length === 0 || sequence.length > limits.maxStopSequenceCharacters) {
        return {
          ok: false,
          message: `Each stop sequence is 1 to ${limits.maxStopSequenceCharacters} characters`,
        };
      }
      stopSequences.push(sequence);
    }
  }
  return { ok: true, value: { messages, systemPrompt, maxTokens, temperature, stopSequences, textCharacters } };
}

/** The approval question for one sampling request; names exactly what would be sent and bounded. */
export function summarizeSamplingRequest(input: {
  serverName: string;
  request: McpAppSamplingRequest;
}): { title: string; description: string } {
  const { request } = input;
  return {
    title: `Let ${input.serverName}'s app ask this task's model?`,
    description:
      `The app would send ${request.messages.length} message${request.messages.length === 1 ? "" : "s"} ` +
      `(${request.textCharacters} characters) to this task's model and get its answer directly, ` +
      `bounded to ${request.maxTokens} output tokens. No tools run, and the conversation does not change.`,
  };
}

/** The MCP `CreateMessageResult` of one approved, answered sampling request. */
export function buildSamplingResult(model: string, text: string): Record<string, unknown> {
  return { model, role: "assistant", content: { type: "text", text }, stopReason: "endTurn" };
}
