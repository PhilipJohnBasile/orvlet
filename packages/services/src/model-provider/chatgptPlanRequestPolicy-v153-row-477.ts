const CHATGPT_PLAN_API_ORIGIN = "https://api.openai.com";

const UNSUPPORTED_RESPONSE_FIELDS = new Set([
  "background",
  "conversation",
  "max_output_tokens",
  "max_tool_calls",
  "metadata",
  "moderation",
  "multi_agent",
  "previous_response_id",
  "prompt",
  "prompt_cache_retention",
  "safety_identifier",
  "temperature",
  "top_logprobs",
  "top_p",
  "truncation",
  "user",
]);

const SUPPORTED_TOOL_TYPES = new Set(["function", "custom", "web_search", "web_search_preview"]);

export class ChatGptPlanRequestPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChatGptPlanRequestPolicyError";
  }
}

/**
 * Adds the ChatGPT plan preview request policy to a normal fetch implementation. This must be
 * selected only for a credential explicitly authorized by Sign in with ChatGPT; it should never
 * change requests made with an API key or to a user-configured compatible endpoint.
 */
export function createChatGptPlanFetch(fetchImpl: typeof fetch = globalThis.fetch): typeof fetch {
  return async (input, init) => {
    const request = new Request(input, init);
    return fetchImpl(await applyChatGptPlanRequestPolicy(request));
  };
}

/**
 * Restricts OAuth bearer-token requests to the two documented public endpoints. Responses requests
 * are kept stateless and streaming, carry an explicit input history, and omit preview-unsupported
 * fields and hosted tools. Function/custom tools remain available for local execution.
 */
export async function applyChatGptPlanRequestPolicy(request: Request): Promise<Request> {
  const url = new URL(request.url);
  if (url.origin !== CHATGPT_PLAN_API_ORIGIN || url.search || url.hash) {
    throw new ChatGptPlanRequestPolicyError("ChatGPT plan credentials may be sent only to the public OpenAI API endpoints.");
  }

  if (url.pathname === "/v1/models") {
    if (request.method !== "GET" || request.body !== null) {
      throw new ChatGptPlanRequestPolicyError("ChatGPT plan model discovery requires GET /v1/models.");
    }
    return request;
  }

  if (url.pathname !== "/v1/responses" || request.method !== "POST") {
    throw new ChatGptPlanRequestPolicyError("ChatGPT plan credentials may be used only with GET /v1/models and POST /v1/responses.");
  }
  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
    throw new ChatGptPlanRequestPolicyError("The ChatGPT plan Responses request must use a JSON body.");
  }

  let body: unknown;
  try {
    body = await request.clone().json();
  } catch {
    throw new ChatGptPlanRequestPolicyError("The ChatGPT plan Responses request must use a JSON body.");
  }
  if (!isRecord(body) || !Array.isArray(body.input)) {
    throw new ChatGptPlanRequestPolicyError("The ChatGPT plan Responses request must include the full input history as an array.");
  }
  if (body.input.some(isSystemMessage)) {
    throw new ChatGptPlanRequestPolicyError("ChatGPT plan requests must put system instructions in instructions or developer messages.");
  }
  if (
    body.tools !== undefined &&
    (!Array.isArray(body.tools) || body.tools.some((tool) => !isSupportedTool(tool)))
  ) {
    throw new ChatGptPlanRequestPolicyError("This ChatGPT plan route supports function/custom tools and policy-eligible web search only.");
  }

  const safeBody = Object.fromEntries(
    Object.entries(body).filter(([key]) => !UNSUPPORTED_RESPONSE_FIELDS.has(key)),
  );
  safeBody.store = false;
  safeBody.stream = true;

  return new Request(request, { method: "POST", body: JSON.stringify(safeBody) });
}

function isSystemMessage(value: unknown): boolean {
  return isRecord(value) && value.type === "message" && value.role === "system";
}

function isSupportedTool(value: unknown): boolean {
  return isRecord(value) && typeof value.type === "string" && SUPPORTED_TOOL_TYPES.has(value.type);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
