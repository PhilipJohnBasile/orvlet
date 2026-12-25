import type { PlaywrightAPI } from "./playwright.js";

export interface BrowserWebMCPAnnotations {
  readOnlyHint?: boolean;
  untrustedContentHint?: boolean;
  consequentialHint?: boolean;
  debugging?: boolean;
}

export interface BrowserWebMCPTool {
  name: string;
  title?: string;
  description: string;
  inputSchema?: Record<string, unknown>;
  inputSchemaOmitted?: "too-large" | "invalid";
  annotations?: BrowserWebMCPAnnotations;
  metadataTruncated?: boolean;
}

export interface BrowserWebMCPDiscovery {
  supported: boolean;
  tools: BrowserWebMCPTool[];
  truncated: boolean;
}

export interface BrowserWebMCPExecutionResult {
  result: string;
  truncated: boolean;
}

interface PageRequest {
  operation: "list" | "execute";
  name?: string;
  input?: Record<string, unknown>;
  timeoutMs?: number;
  limits: {
    toolCount: number;
    totalMetadataChars: number;
    nameChars: number;
    titleChars: number;
    descriptionChars: number;
    schemaChars: number;
    inputChars: number;
    outputChars: number;
  };
}

const LIMITS = Object.freeze({
  toolCount: 50,
  totalMetadataChars: 32_000,
  nameChars: 128,
  titleChars: 200,
  descriptionChars: 2_000,
  schemaChars: 4_000,
  inputChars: 16_000,
  outputChars: 24_000,
});

const WEBMCP_NAME = /^[A-Za-z0-9_.-]{1,128}$/u;
const DISCOVERY_TIMEOUT_MS = 10_000;
const DEFAULT_EXECUTION_TIMEOUT_MS = 15_000;
const MAX_EXECUTION_TIMEOUT_MS = 30_000;

/**
 * Runs only inside the selected tab's normal page-evaluation command. The page registry is untrusted
 * data; it never becomes an Orvlet tool registry or changes browser permission admission.
 */
async function runWebMCPPageOperation(request: PageRequest): Promise<unknown> {
  const namePattern = /^[A-Za-z0-9_.-]{1,128}$/u;
  const page = globalThis as unknown as {
    document?: { modelContext?: PageModelContext };
    navigator?: { modelContext?: PageModelContext };
    AbortController?: typeof AbortController;
    setTimeout?: typeof setTimeout;
    clearTimeout?: typeof clearTimeout;
  };
  const context = page.document?.modelContext ?? page.navigator?.modelContext;
  if (!context || typeof context.getTools !== "function" || typeof context.executeTool !== "function") {
    return { supported: false };
  }

  let registered: unknown;
  try {
    registered = await context.getTools();
  } catch {
    return request.operation === "list"
      ? { supported: true, tools: [], truncated: false, state: "failed" }
      : { supported: true, state: "failed" };
  }

  if (!Array.isArray(registered)) {
    return request.operation === "list"
      ? { supported: true, tools: [], truncated: false, state: "failed" }
      : { supported: true, state: "failed" };
  }

  if (request.operation === "list") {
    const tools: Array<Record<string, unknown>> = [];
    let usedChars = 0;
    let truncated = registered.length > request.limits.toolCount;

    for (const candidate of registered.slice(0, request.limits.toolCount)) {
      if (!candidate || typeof candidate !== "object") continue;
      const tool = candidate as RegisteredWebMCPTool;
      if (typeof tool.name !== "string" || !namePattern.test(tool.name)) continue;
      if (typeof tool.description !== "string" || tool.description.length === 0) continue;

      const metadataTruncated =
        tool.description.length > request.limits.descriptionChars ||
        (typeof tool.title === "string" && tool.title.length > request.limits.titleChars);
      const result: Record<string, unknown> = {
        name: tool.name,
        description: tool.description.slice(0, request.limits.descriptionChars),
        ...(typeof tool.title === "string" && tool.title.length > 0
          ? { title: tool.title.slice(0, request.limits.titleChars) }
          : {}),
        ...(metadataTruncated ? { metadataTruncated: true } : {}),
      };

      if (tool.inputSchema !== undefined) {
        try {
          const serialized =
            typeof tool.inputSchema === "string"
              ? tool.inputSchema
              : JSON.stringify(tool.inputSchema);
          if (!serialized || serialized.length > request.limits.schemaChars) {
            result.inputSchemaOmitted = serialized ? "too-large" : "invalid";
          } else {
            const schema: unknown = JSON.parse(serialized);
            if (schema && typeof schema === "object" && !Array.isArray(schema)) {
              result.inputSchema = schema;
            } else {
              result.inputSchemaOmitted = "invalid";
            }
          }
        } catch {
          result.inputSchemaOmitted = "invalid";
        }
      }

      if (tool.annotations && typeof tool.annotations === "object") {
        const annotations: Record<string, boolean> = {};
        for (const key of ["readOnlyHint", "untrustedContentHint", "consequentialHint", "debugging"] as const) {
          if (typeof tool.annotations[key] === "boolean") annotations[key] = tool.annotations[key];
        }
        if (Object.keys(annotations).length > 0) result.annotations = annotations;
      }

      const size = JSON.stringify(result).length;
      if (usedChars + size > request.limits.totalMetadataChars) {
        truncated = true;
        break;
      }
      usedChars += size;
      tools.push(result);
    }

    return { supported: true, tools, truncated };
  }

  const tool = registered.find(
    (candidate) =>
      Boolean(candidate) &&
      typeof candidate === "object" &&
      (candidate as RegisteredWebMCPTool).name === request.name,
  ) as RegisteredWebMCPTool | undefined;
  if (!tool) return { supported: true, found: false };

  const Controller = page.AbortController;
  const schedule = page.setTimeout;
  const cancel = page.clearTimeout;
  if (!Controller || !schedule || !cancel) return { supported: true, found: true, state: "failed" };

  const controller = new Controller();
  const deadline = Math.max(1, (request.timeoutMs ?? 15_000) - 500);
  const timer = schedule(() => controller.abort(), deadline);
  try {
    const output = await context.executeTool(tool, request.input ?? {}, { signal: controller.signal });
    if (controller.signal.aborted) return { supported: true, found: true, state: "timed-out" };
    if (typeof output !== "string") return { supported: true, found: true, state: "failed" };
    return {
      supported: true,
      found: true,
      state: "completed",
      result: output.slice(0, request.limits.outputChars),
      truncated: output.length > request.limits.outputChars,
    };
  } catch {
    return {
      supported: true,
      found: true,
      state: controller.signal.aborted ? "timed-out" : "failed",
    };
  } finally {
    cancel(timer);
  }
}

interface PageModelContext {
  getTools(): Promise<unknown>;
  executeTool(
    tool: unknown,
    input: Record<string, unknown>,
    options?: { signal?: AbortSignal },
  ): Promise<unknown>;
}

interface RegisteredWebMCPTool {
  name?: unknown;
  title?: unknown;
  description?: unknown;
  inputSchema?: unknown;
  annotations?: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateTimeout(timeoutMs: number | undefined): number {
  const value = timeoutMs ?? DEFAULT_EXECUTION_TIMEOUT_MS;
  if (!Number.isInteger(value) || value < 1 || value > MAX_EXECUTION_TIMEOUT_MS) {
    throw new RangeError(`WebMCP execution timeout must be an integer from 1 to ${MAX_EXECUTION_TIMEOUT_MS}ms`);
  }
  return value;
}

function validateInput(input: Record<string, unknown> | undefined): Record<string, unknown> {
  const value = input ?? {};
  if (!isRecord(value)) throw new TypeError("WebMCP tool input must be a JSON object");
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch {
    throw new TypeError("WebMCP tool input must be JSON serializable");
  }
  if (!serialized || serialized.length > LIMITS.inputChars) {
    throw new RangeError(`WebMCP tool input must be no larger than ${LIMITS.inputChars} characters`);
  }
  const clone: unknown = JSON.parse(serialized);
  if (!isRecord(clone)) throw new TypeError("WebMCP tool input must be a JSON object");
  return clone;
}

/** Page-owned WebMCP discovery and invocation through the existing approved browser command path. */
export class BrowserWebMCPAPI {
  constructor(private readonly playwright: Pick<PlaywrightAPI, "evaluate">) {}

  /** Returns bounded, untrusted metadata from the current page; no registry is cached across calls. */
  async listTools(): Promise<BrowserWebMCPDiscovery> {
    const value: unknown = await this.playwright.evaluate(
      runWebMCPPageOperation,
      { operation: "list", limits: LIMITS },
      { timeoutMs: DISCOVERY_TIMEOUT_MS },
    );
    if (!isRecord(value) || typeof value.supported !== "boolean") {
      throw new Error("WebMCP discovery returned an invalid page response");
    }
    if (!value.supported) return { supported: false, tools: [], truncated: false };
    if (value.state === "failed") throw new Error("WebMCP discovery failed on the current page");
    if (!Array.isArray(value.tools)) throw new Error("WebMCP discovery returned an invalid tool list");
    const tools: BrowserWebMCPTool[] = [];
    for (const item of value.tools) {
      if (!isRecord(item) || typeof item.name !== "string" || !WEBMCP_NAME.test(item.name)) continue;
      if (typeof item.description !== "string" || item.description.length === 0) continue;
      tools.push({
        name: item.name,
        description: item.description,
        ...(typeof item.title === "string" ? { title: item.title } : {}),
        ...(isRecord(item.inputSchema) ? { inputSchema: item.inputSchema } : {}),
        ...(item.inputSchemaOmitted === "too-large" || item.inputSchemaOmitted === "invalid"
          ? { inputSchemaOmitted: item.inputSchemaOmitted }
          : {}),
        ...(isRecord(item.annotations)
          ? {
              annotations: {
                ...(typeof item.annotations.readOnlyHint === "boolean"
                  ? { readOnlyHint: item.annotations.readOnlyHint }
                  : {}),
                ...(typeof item.annotations.untrustedContentHint === "boolean"
                  ? { untrustedContentHint: item.annotations.untrustedContentHint }
                  : {}),
                ...(typeof item.annotations.consequentialHint === "boolean"
                  ? { consequentialHint: item.annotations.consequentialHint }
                  : {}),
                ...(typeof item.annotations.debugging === "boolean"
                  ? { debugging: item.annotations.debugging }
                  : {}),
              },
            }
          : {}),
        ...(item.metadataTruncated === true ? { metadataTruncated: true } : {}),
      });
    }
    return {
      supported: true,
      tools,
      truncated: value.truncated === true,
    };
  }

  /** Re-resolves a page tool by exact name and invokes it under this JS call's normal approval. */
  async executeTool(
    name: string,
    input?: Record<string, unknown>,
    options: { timeoutMs?: number } = {},
  ): Promise<BrowserWebMCPExecutionResult> {
    if (typeof name !== "string" || !WEBMCP_NAME.test(name)) {
      throw new TypeError("WebMCP tool name must use 1–128 ASCII letters, numbers, periods, underscores or hyphens");
    }
    const timeoutMs = validateTimeout(options.timeoutMs);
    const safeInput = validateInput(input);
    const value: unknown = await this.playwright.evaluate(
      runWebMCPPageOperation,
      {
        operation: "execute",
        name,
        input: safeInput,
        timeoutMs,
        limits: LIMITS,
      },
      { timeoutMs },
    );
    if (!isRecord(value) || typeof value.supported !== "boolean") {
      throw new Error("WebMCP execution returned an invalid page response");
    }
    if (!value.supported) throw new Error("WebMCP is unavailable in the current page");
    if (value.state === "failed") throw new Error("WebMCP tool registry lookup failed on the current page");
    if (value.found !== true) throw new Error(`No WebMCP tool named '${name}' is registered on the current page`);
    if (value.state === "timed-out") throw new Error(`WebMCP tool exceeded the ${timeoutMs}ms limit`);
    if (value.state !== "completed" || typeof value.result !== "string") {
      throw new Error("WebMCP tool execution failed on the current page");
    }
    return { result: value.result, truncated: value.truncated === true };
  }
}
