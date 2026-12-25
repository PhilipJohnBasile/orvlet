import { isLocalNetworkProviderBaseUrl } from "@orvlet/provider";
import {
  asOllamaRecord,
  trimOllamaToolCallNames,
  type OllamaJsonRecord,
  type OllamaNativeChatOptions,
} from "./ollama-native-chat-types.js";

const OLLAMA_OPTION_KEYS = new Set([
  "mirostat",
  "mirostat_eta",
  "mirostat_tau",
  "num_gpu",
  "num_thread",
  "repeat_last_n",
  "repeat_penalty",
  "temperature",
  "seed",
  "stop",
  "top_k",
  "top_p",
  "min_p",
  "tfs_z",
  "typical_p",
  "penalize_newline",
  "presence_penalty",
]);

/** The local Ollama template or its explicit default local port identifies the protocol. */
export function isLocalOllamaEndpoint(
  providerTemplateId: string | null | undefined,
  baseURL: string | undefined,
): boolean {
  if (!baseURL || !isLocalNetworkProviderBaseUrl(baseURL)) return false;
  if (providerTemplateId === "ollama") return true;
  try {
    return new URL(baseURL).port === "11434";
  } catch {
    return false;
  }
}

export function convertOpenAIChatRequest(source: OllamaJsonRecord, options: OllamaNativeChatOptions): OllamaJsonRecord {
  const accepted = new Set([
    "model",
    "messages",
    "tools",
    "tool_choice",
    "stream",
    "stream_options",
    "response_format",
    "max_tokens",
    "max_completion_tokens",
    "temperature",
    "top_p",
    "stop",
    "seed",
    "reasoning_effort",
    "think",
    "enable_thinking",
    "chat_template_kwargs",
    "options",
    "frequency_penalty",
    "presence_penalty",
    "num_predict",
    ...OLLAMA_OPTION_KEYS,
  ]);
  const unsupported = Object.keys(source).find((key) => !accepted.has(key));
  if (unsupported) throw new Error(`Ollama native chat cannot represent the request field \`${unsupported}\`.`);

  validateStreamOptions(source.stream_options);
  if (source.stream !== undefined && typeof source.stream !== "boolean") {
    throw new Error("Ollama native chat requires `stream` to be a boolean.");
  }
  const model = typeof source.model === "string" && source.model ? source.model : options.modelId;
  const messages = convertMessages(source.messages, options.toolCallNames);
  const stream = source.stream === true;
  const toolChoice = source.tool_choice;
  if (toolChoice !== undefined && toolChoice !== null && toolChoice !== "auto" && toolChoice !== "none") {
    throw new Error("Ollama native chat does not support required or named tool choice; choose automatic tools or none.");
  }
  const tools = toolChoice === "none" ? undefined : convertTools(source.tools);
  const format = convertResponseFormat(source.response_format);
  const ollamaOptions = convertOptions(source, options.numCtx);
  const enableThinking = extractEnableThinking(source);
  const think = convertThink(source.reasoning_effort, source.think, enableThinking);

  return {
    model,
    messages,
    ...(tools && tools.length > 0 ? { tools } : {}),
    ...(format === undefined ? {} : { format }),
    options: ollamaOptions,
    stream,
    ...(think === undefined ? {} : { think }),
  };
}

function validateStreamOptions(value: unknown): void {
  if (value === undefined || value === null) return;
  const options = asOllamaRecord(value);
  if (!options || Object.keys(options).some((key) => key !== "include_usage")) {
    throw new Error("Ollama native chat cannot represent the requested stream options.");
  }
  if (options.include_usage !== undefined && typeof options.include_usage !== "boolean") {
    throw new Error("Ollama native chat requires `stream_options.include_usage` to be a boolean.");
  }
}

function convertMessages(value: unknown, toolCallNames: Map<string, string>): OllamaJsonRecord[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error("Ollama native chat requires at least one message.");
  }
  return value.map((entry) => {
    const message = asOllamaRecord(entry);
    if (!message || typeof message.role !== "string") {
      throw new Error("Ollama native chat received a message without a role.");
    }
    if (message.role === "tool") {
      assertOnlyKeys(message, ["role", "tool_call_id", "name", "content"]);
      const callId = message.tool_call_id;
      const name = typeof callId === "string" ? toolCallNames.get(callId) : undefined;
      const fallbackName = typeof message.name === "string" ? message.name : undefined;
      if (!name && !fallbackName) {
        throw new Error("Ollama native chat cannot match a tool result to its previous tool call.");
      }
      return {
        role: "tool",
        tool_name: name ?? fallbackName,
        content: convertMessageText(message.content),
      };
    }
    if (message.role !== "system" && message.role !== "user" && message.role !== "assistant") {
      throw new Error(`Ollama native chat does not support the message role \`${message.role}\`.`);
    }
    assertOnlyKeys(
      message,
      message.role === "assistant"
        ? ["role", "content", "reasoning_content", "reasoning", "tool_calls"]
        : ["role", "content"],
    );

    const content = message.role === "assistant" && message.content === null
      ? { text: "", images: [] }
      : convertMessageContent(message.content);
    if (content.images.length > 0 && message.role !== "user") {
      throw new Error("Ollama native chat supports images only in user messages.");
    }
    const nativeMessage: OllamaJsonRecord = { role: message.role, content: content.text };
    if (content.images.length > 0) nativeMessage.images = content.images;
    if (message.role === "assistant") {
      if (typeof message.reasoning_content === "string" && message.reasoning_content.length > 0) {
        nativeMessage.thinking = message.reasoning_content;
      } else if (typeof message.reasoning === "string" && message.reasoning.length > 0) {
        nativeMessage.thinking = message.reasoning;
      }
      const calls = convertPriorToolCalls(message.tool_calls, toolCallNames);
      if (calls.length > 0) nativeMessage.tool_calls = calls;
    }
    return nativeMessage;
  });
}

function convertMessageContent(value: unknown): { text: string; images: string[] } {
  if (typeof value === "string") return { text: value, images: [] };
  if (!Array.isArray(value)) throw new Error("Ollama native chat requires text or image message content.");

  const texts: string[] = [];
  const images: string[] = [];
  let sawImage = false;
  for (const partValue of value) {
    const part = asOllamaRecord(partValue);
    if (part?.type === "text" && typeof part.text === "string") {
      assertOnlyKeys(part, ["type", "text"]);
      if (sawImage && part.text.length > 0) {
        throw new Error("Ollama native chat cannot preserve text that follows an image in one message.");
      }
      texts.push(part.text);
      continue;
    }
    if (part?.type === "image_url") {
      assertOnlyKeys(part, ["type", "image_url"]);
      sawImage = true;
      const imageRecord = asOllamaRecord(part.image_url);
      if (imageRecord) assertOnlyKeys(imageRecord, ["url"]);
      const imageUrl = imageRecord?.url;
      const image = typeof imageUrl === "string" ? imageBase64(imageUrl) : undefined;
      if (!image) throw new Error("Ollama native chat requires image content as a base64 data URL.");
      images.push(image);
      continue;
    }
    throw new Error("Ollama native chat cannot represent this message content part.");
  }
  return { text: texts.join("\n"), images };
}

function convertPriorToolCalls(value: unknown, names: Map<string, string>): OllamaJsonRecord[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error("Ollama native chat received invalid assistant tool calls.");
  return value.map((entry) => {
    const call = asOllamaRecord(entry);
    const fn = asOllamaRecord(call?.function);
    const id = typeof call?.id === "string" ? call.id : undefined;
    if (!fn || typeof fn.name !== "string" || fn.name.length === 0 || !id) {
      throw new Error("Ollama native chat requires each assistant tool call to include an id and function name.");
    }
    assertOnlyKeys(call!, ["id", "type", "function"]);
    assertOnlyKeys(fn, ["name", "arguments"]);
    names.set(id, fn.name);
    trimOllamaToolCallNames(names);
    return { function: { name: fn.name, arguments: parseToolArguments(fn.arguments) } };
  });
}

function convertTools(value: unknown): OllamaJsonRecord[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw new Error("Ollama native chat received invalid tool definitions.");
  return value.map((entry) => {
    const tool = asOllamaRecord(entry);
    const fn = asOllamaRecord(tool?.function);
    if (tool?.type !== "function" || !fn || typeof fn.name !== "string") {
      throw new Error("Ollama native chat only supports function tools.");
    }
    assertOnlyKeys(tool, ["type", "function"]);
    assertOnlyKeys(fn, ["name", "description", "parameters", "strict"]);
    if (fn.strict === true) {
      throw new Error("Ollama native chat cannot guarantee strict function-schema enforcement.");
    }
    return {
      type: "function",
      function: {
        name: fn.name,
        ...(typeof fn.description === "string" ? { description: fn.description } : {}),
        ...(fn.parameters === undefined ? {} : { parameters: fn.parameters }),
      },
    };
  });
}

function convertOptions(source: OllamaJsonRecord, numCtx: number): OllamaJsonRecord {
  const result: OllamaJsonRecord = {};
  const supplied = asOllamaRecord(source.options);
  if (source.options !== undefined && !supplied) {
    throw new Error("Ollama native chat requires generation options to be an object.");
  }
  for (const [key, value] of Object.entries(supplied ?? {})) {
    if (key === "num_ctx") {
      if (value !== numCtx) throw new Error("The per-model Ollama context setting cannot be overridden by a request option.");
      continue;
    }
    if (key === "num_predict" || OLLAMA_OPTION_KEYS.has(key)) {
      if (source[key] !== undefined && !sameJsonValue(source[key], value)) {
        throw new Error(`Ollama native chat received conflicting values for \`${key}\`.`);
      }
      result[key] = value;
    }
    else throw new Error(`Ollama native chat does not support the generation option \`${key}\`.`);
  }
  for (const key of OLLAMA_OPTION_KEYS) {
    if (source[key] !== undefined) result[key] = source[key];
  }
  if (source.num_predict !== undefined) {
    if (supplied?.num_predict !== undefined && !sameJsonValue(supplied.num_predict, source.num_predict)) {
      throw new Error("Ollama native chat received conflicting values for `num_predict`.");
    }
    result.num_predict = source.num_predict;
  }
  const maxTokens =
    source.max_tokens !== undefined && source.max_completion_tokens !== undefined
      ? sameJsonValue(source.max_tokens, source.max_completion_tokens)
        ? source.max_tokens
        : (() => {
            throw new Error("The request supplied conflicting `max_tokens` and `max_completion_tokens` values.");
          })()
      : (source.max_tokens ?? source.max_completion_tokens);
  if (maxTokens !== undefined) {
    if (source.num_predict !== undefined || supplied?.num_predict !== undefined) {
      throw new Error("The request supplied both an OpenAI output token limit and `num_predict`.");
    }
    result.num_predict = maxTokens;
  }
  for (const key of ["temperature", "top_p", "seed", "stop"] as const) {
    if (source[key] !== undefined) result[key] = source[key];
  }
  if (source.frequency_penalty !== undefined && source.frequency_penalty !== 0) {
    throw new Error("Ollama native chat cannot represent nonzero `frequency_penalty`.");
  }
  if (result.num_ctx !== undefined && result.num_ctx !== numCtx) {
    throw new Error("The per-model Ollama context setting cannot be overridden by a request option.");
  }
  result.num_ctx = numCtx;
  return result;
}

function convertResponseFormat(value: unknown): unknown {
  if (value === undefined || value === null) return undefined;
  const format = asOllamaRecord(value);
  if (!format) throw new Error("Ollama native chat received an invalid structured-output format.");
  if (format.type === "json_object") return "json";
  if (format.type === "json_schema") {
    const schemaContainer = asOllamaRecord(format.json_schema);
    if (!schemaContainer || schemaContainer.schema === undefined) {
      throw new Error("Ollama native chat received a JSON schema without a schema object.");
    }
    return schemaContainer.schema;
  }
  throw new Error(`Ollama native chat does not support response format \`${String(format.type)}\`.`);
}

function extractEnableThinking(source: OllamaJsonRecord): boolean | undefined {
  const topLevel = source.enable_thinking;
  if (topLevel !== undefined && typeof topLevel !== "boolean") {
    throw new Error("Ollama native chat requires `enable_thinking` to be a boolean.");
  }
  let templateEnable: boolean | undefined;
  if (source.chat_template_kwargs !== undefined && source.chat_template_kwargs !== null) {
    const kwargs = asOllamaRecord(source.chat_template_kwargs);
    if (!kwargs) {
      throw new Error("Ollama native chat requires `chat_template_kwargs` to be an object.");
    }
    if (kwargs.enable_thinking !== undefined) {
      if (typeof kwargs.enable_thinking !== "boolean") {
        throw new Error("Ollama native chat requires `chat_template_kwargs.enable_thinking` to be a boolean.");
      }
      templateEnable = kwargs.enable_thinking;
    }
  }
  if (topLevel !== undefined && templateEnable !== undefined && topLevel !== templateEnable) {
    throw new Error("Ollama native chat received conflicting `enable_thinking` values.");
  }
  return topLevel ?? templateEnable;
}

function convertThink(
  reasoningEffort: unknown,
  explicitThink: unknown,
  enableThinking?: boolean,
): boolean | string | undefined {
  const resolvedExplicit = explicitThink !== undefined ? explicitThink : enableThinking;
  if (resolvedExplicit !== undefined) {
    if (
      typeof resolvedExplicit === "boolean" ||
      (typeof resolvedExplicit === "string" && resolvedExplicit.length > 0)
    ) {
      if (explicitThink !== undefined && enableThinking !== undefined) {
        const thinkBool = typeof explicitThink === "boolean" ? explicitThink : explicitThink !== "none";
        if (thinkBool !== enableThinking) {
          throw new Error("Ollama native chat received conflicting `think` and `enable_thinking` values.");
        }
      }
      if (
        reasoningEffort !== undefined &&
        !sameJsonValue(resolvedExplicit, convertThink(reasoningEffort, undefined))
      ) {
        throw new Error("Ollama native chat received conflicting `think` and reasoning-effort values.");
      }
      return resolvedExplicit;
    }
    throw new Error("Ollama native chat requires `think` to be a boolean or non-empty string.");
  }
  if (reasoningEffort === undefined || reasoningEffort === null) return undefined;
  if (reasoningEffort === "none" || reasoningEffort === "disabled" || reasoningEffort === "off") return false;
  if (reasoningEffort === "minimal") return "low";
  if (reasoningEffort === "low" || reasoningEffort === "medium" || reasoningEffort === "high") {
    return reasoningEffort;
  }
  throw new Error(`Ollama native chat does not support reasoning effort \`${String(reasoningEffort)}\`.`);
}

function parseToolArguments(value: unknown): unknown {
  if (value === undefined || value === null) return {};
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    throw new Error("Ollama native chat received tool arguments that were not valid JSON.");
  }
}

function convertMessageText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .map((part) => {
        const entry = asOllamaRecord(part);
        if (entry?.type === "text" && typeof entry.text === "string") {
          assertOnlyKeys(entry, ["type", "text"]);
          return entry.text;
        }
        throw new Error("Ollama native chat requires tool output content to be text-only.");
      })
      .join("\n");
  }
  if (value === null || value === undefined) return "";
  throw new Error("Ollama native chat requires tool output to be text.");
}

function imageBase64(value: string): string | undefined {
  const match = /^data:image\/[a-z0-9.+-]+;base64,([a-z0-9+/=\r\n]+)$/iu.exec(value);
  return match?.[1]?.replace(/\s+/gu, "");
}

function assertOnlyKeys(record: OllamaJsonRecord, allowed: readonly string[]): void {
  const unsupported = Object.keys(record).find((key) => !allowed.includes(key));
  if (unsupported) throw new Error(`Ollama native chat cannot represent the message field \`${unsupported}\`.`);
}

function sameJsonValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  try {
    return JSON.stringify(left) === JSON.stringify(right);
  } catch {
    return false;
  }
}
