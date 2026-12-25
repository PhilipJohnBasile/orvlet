// Continuation on a Responses WebSocket (specs/openai-responses-websocket.md, "Continuation").
// The SDK above the transport always builds the full input. When that input is exactly the input
// of the previous response on this connection, followed by that response's own output items as the
// SDK replays them, and every other request field is unchanged, only the new items are sent with
// `previous_response_id` (OpenAI WebSocket mode guide, "Continuation with previous_response_id").
// Anything else is sent as a new response with the full input. Pure: no I/O.

export type ResponsesItem = Record<string, unknown>;

/** What the connection remembers about its last completed response. */
export interface ResponsesContinuationState {
  readonly responseId: string;
  /** The full input the response was produced from (as the SDK built it). */
  readonly input: readonly ResponsesItem[];
  /** The response's output items (`response.completed`). */
  readonly output: readonly ResponsesItem[];
  /** Digest of every request field except `input` and `previous_response_id`. */
  readonly settings: string;
}

export type ResponsesContinuationPlan =
  | { readonly kind: "continue"; readonly previousResponseId: string; readonly input: ResponsesItem[] }
  | { readonly kind: "full"; readonly reason: ResponsesFullReason };

export type ResponsesFullReason =
  | "no-previous-response"
  | "request-sets-previous-response"
  | "settings-changed"
  | "history-changed"
  | "nothing-new";

/** Every field of a request body except its input and continuation, in a stable form. */
export function responsesSettingsDigest(body: Record<string, unknown>): string {
  const { input: _input, previous_response_id: _previous, stream: _stream, ...rest } = body;
  return stableJson(rest);
}

export function planResponsesContinuation(
  body: Record<string, unknown>,
  state: ResponsesContinuationState | undefined,
): ResponsesContinuationPlan {
  if (body.previous_response_id !== undefined && body.previous_response_id !== null) {
    return { kind: "full", reason: "request-sets-previous-response" };
  }
  if (!state) return { kind: "full", reason: "no-previous-response" };
  if (responsesSettingsDigest(body) !== state.settings) return { kind: "full", reason: "settings-changed" };
  const input = Array.isArray(body.input) ? (body.input as ResponsesItem[]) : undefined;
  if (!input || input.length < state.input.length) return { kind: "full", reason: "history-changed" };
  for (let index = 0; index < state.input.length; index += 1) {
    if (stableJson(input[index]) !== stableJson(state.input[index])) return { kind: "full", reason: "history-changed" };
  }
  let next = state.input.length;
  for (const item of state.output) {
    const candidate = input[next];
    if (candidate !== undefined && replays(item, candidate)) {
      next += 1;
      continue;
    }
    // The SDK leaves out a reasoning item it cannot send (no encrypted content without storage, or
    // a stored item Orvlet does not reference) and an empty message; the server still has them.
    if (isOmittable(item)) continue;
    return { kind: "full", reason: "history-changed" };
  }
  const added = input.slice(next);
  if (added.length === 0) return { kind: "full", reason: "nothing-new" };
  return { kind: "continue", previousResponseId: state.responseId, input: added };
}

/** True when `input` is the SDK's replay of the output item `output`. */
function replays(output: ResponsesItem, input: ResponsesItem): boolean {
  const type = output.type;
  if (type === "message") {
    return input.role === "assistant" && (input.type === undefined || input.type === "message") && messageText(input) === messageText(output);
  }
  if (type === "reasoning") return input.type === "reasoning" && input.id === output.id;
  if (typeof output.call_id === "string") return input.type === type && input.call_id === output.call_id;
  return input.type === type && input.id !== undefined && input.id === output.id;
}

function isOmittable(output: ResponsesItem): boolean {
  return output.type === "reasoning" || (output.type === "message" && messageText(output).length === 0);
}

function messageText(item: ResponsesItem): string {
  const content = item.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : ""))
    .join("");
}

/** JSON with object keys sorted, so equal values compare equal. */
export function stableJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.keys(value as Record<string, unknown>)
      .sort()
      .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
      .map((key) => [key, sortKeys((value as Record<string, unknown>)[key])]),
  );
}
