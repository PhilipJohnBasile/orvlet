// MCP tools through the Orvlet Engine API (specs/engine-api-mcp-tools.md): Main's part. The engine
// asks (`apiTools` list, call or cancel); Main checks the key, keeps the per-key limits and asks the
// windows in focus order. A window runs the project's rules and the user's approval, and must claim a
// call before running anything, which Main grants only while the call is still pending. Every answer
// to the engine fits its control line. Electron-free.
import { randomUUID } from "node:crypto";
import {
  API_TOOL_APPROVAL_TIMEOUT_MS,
  API_TOOL_DESCRIPTION_CHARS,
  API_TOOL_MAX_CALLS_PER_MINUTE,
  API_TOOL_MAX_WAITING_PER_KEY,
  API_TOOL_RESULT_LINE_BYTES,
  API_TOOL_RUN_TIMEOUT_MS,
  API_TOOL_MAX_ARTIFACTS,
  API_TOOL_MAX_SOURCES,
  apiToolArtifactSchema,
  apiToolSourceSchema,
  type ApiToolArtifact,
  type ApiToolSource,
  type ApiToolDefinition,
  type ApiToolWindowRequest,
  type ApiToolWindowResponse,
  type OrvletEngineApiToolsEvent,
} from "@orvlet/shared/engine-api-tools";
import type { ApiToolAccess } from "./orvletEngineApiKeys.js";

export interface ApiToolsKeys {
  toolAccess(id: string): Promise<ApiToolAccess | null>;
  rememberToolRule(id: string, server: string, tool: string, fingerprint: string): Promise<void>;
  dropToolRule(id: string, server: string, tool: string): Promise<void>;
  blockTools(id: string): Promise<void>;
}

/** Main → window delivery: the ready main windows in focus order, and one send. */
export interface ApiToolsWindows {
  order(): number[];
  send(windowId: number, request: ApiToolWindowRequest): boolean;
  /** Tells a window to drop a request it no longer needs to answer (an approval it shows). */
  cancel(windowId: number, requestId: string): void;
}

export interface ApiToolsResult {
  id: string;
  tools?: ApiToolDefinition[];
  output?: string;
  sources?: ApiToolSource[];
  artifacts?: ApiToolArtifact[];
  refused?: string;
}

export const API_TOOL_OUTCOME_UNKNOWN = "The tool did not finish in time in Orvlet; it may have run, so its outcome is unknown.";
const CUT_MARK = "\n… (cut: the tool's output was longer)";

/** The control line Main writes for a result, in bytes (the engine's reader counts the whole line). */
function lineBytes(result: ApiToolsResult): number {
  return Buffer.byteLength(
    JSON.stringify({ type: "request", id: "00000000-0000-0000-0000-000000000000", method: "apiToolsResult", params: { apiToolsResult: result } }),
  ) + 1;
}

/**
 * A result that fits the engine's control line: an output is cut (and marked), a tool list keeps
 * its tools in order, with short descriptions, while they fit.
 */
export function fitApiToolsResult(
  result: ApiToolsResult,
  limit = API_TOOL_RESULT_LINE_BYTES,
  onDropped?: (names: string[]) => void,
): ApiToolsResult {
  if (result.refused !== undefined) return { id: result.id, refused: result.refused.slice(0, 1_024) };
  if (result.tools) {
    const kept: ApiToolDefinition[] = [];
    const dropped: string[] = [];
    for (const tool of result.tools) {
      const short: ApiToolDefinition = {
        name: tool.name,
        ...(tool.description ? { description: tool.description.slice(0, API_TOOL_DESCRIPTION_CHARS) } : {}),
        inputSchema: tool.inputSchema,
      };
      // A tool that does not fit is left out; the ones after it may still fit.
      if (lineBytes({ id: result.id, tools: [...kept, short] }) > limit) dropped.push(tool.name);
      else kept.push(short);
    }
    if (dropped.length > 0) onDropped?.(dropped);
    return { id: result.id, tools: kept };
  }
  const output = result.output ?? "";
  const sources = [...(result.sources ?? [])];
  const artifacts = (result.artifacts ?? []).map((artifact) => ({ ...artifact }));
  const build = (text: string): ApiToolsResult => ({
    id: result.id,
    output: text,
    ...(sources.length > 0 ? { sources } : {}),
    ...(artifacts.length > 0 ? { artifacts } : {}),
  });
  if (lineBytes(build(output)) <= limit) return build(output);
  // 1. Artifact data goes first, the largest artifact first; the hash and size stay.
  const bySize = artifacts.map((artifact, index) => ({ artifact, index })).filter((item) => item.artifact.data !== undefined)
    .sort((left, right) => (right.artifact.data?.length ?? 0) - (left.artifact.data?.length ?? 0));
  for (const { artifact } of bySize) {
    delete artifact.data;
    artifact.dataOmitted = true;
    if (lineBytes(build(output)) <= limit) return build(output);
  }
  // 2. The output text is cut and marked; 3. then sources are dropped from the end.
  const cut = (): ApiToolsResult => {
    if (lineBytes(build(output)) <= limit) return build(output);
    if (lineBytes(build(CUT_MARK)) > limit) return build("");
    let low = 0;
    let high = output.length;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (lineBytes(build(output.slice(0, middle) + CUT_MARK)) <= limit) low = middle;
      else high = middle - 1;
    }
    return build(output.slice(0, low) + CUT_MARK);
  };
  // Sources go only once the output is already as short as the cut mark alone would let it be.
  while (sources.length > 0 && lineBytes(build(CUT_MARK)) > limit) sources.pop();
  while (artifacts.length > 0 && lineBytes(build(CUT_MARK)) > limit) artifacts.pop();
  return cut();
}

interface Pending {
  engineId: string;
  keyId: string;
  windowId: number;
  claimed: boolean;
  /** Milliseconds since 1970 after which an unclaimed call is refused. */
  deadline: number;
  timer: ReturnType<typeof setTimeout>;
  resolve(response: ApiToolWindowResponse | null): void;
}

export class OrvletEngineApiTools {
  private readonly pending = new Map<string, Pending>();
  /** Engine call ids still wanted (a `cancel` or an engine restart removes them). */
  private readonly live = new Set<string>();
  private readonly calls = new Map<string, number[]>();
  private readonly waiting = new Map<string, number>();

  constructor(
    private readonly deps: {
      keys: ApiToolsKeys;
      windows: ApiToolsWindows;
      reply(result: ApiToolsResult): Promise<void>;
      notify(keyName: string, server: string, tool: string, windowId: number): void;
      logger: { info(message: string): void; warn(message: string): void };
      now?: () => number;
      timeoutMs?: number;
      runTimeoutMs?: number;
    },
  ) {}

  private get now() {
    return this.deps.now ?? Date.now;
  }

  /** One engine event. Its answer goes back through `reply`; nothing is thrown. */
  async handle(event: OrvletEngineApiToolsEvent): Promise<void> {
    if (event.op === "cancel") {
      this.cancelEngineCall(event.id);
      return;
    }
    this.live.add(event.id);
    const result = await this.answer(event).catch((error: unknown) => ({
      id: event.id,
      refused: error instanceof Error ? error.message : String(error),
    }));
    if (!this.live.delete(event.id)) return; // cancelled meanwhile: the engine no longer waits
    const fitted = fitApiToolsResult(result, API_TOOL_RESULT_LINE_BYTES, (names) =>
      this.deps.logger.warn(`[orvlet-engine] ${names.length} MCP tool(s) left out of the list: too large to send (${names.slice(0, 5).join(", ")})`),
    );
    await this.deps.reply(fitted).catch((error: unknown) =>
      this.deps.logger.warn(`[orvlet-engine] apiTools answer not delivered: ${error instanceof Error ? error.message : String(error)}`),
    );
  }

  private async answer(event: Exclude<OrvletEngineApiToolsEvent, { op: "cancel" }>): Promise<ApiToolsResult> {
    const access = await this.deps.keys.toolAccess(event.keyId);
    if (!access) return { id: event.id, refused: "This API key may not use MCP tools." };
    if (event.op === "call" && access.blocked) return { id: event.id, refused: "Tool calls from this key are blocked in Orvlet." };
    // Lists count toward the rate like calls; only calls count as waiting.
    const minute = this.now() - 60_000;
    const recent = (this.calls.get(event.keyId) ?? []).filter((time) => time > minute);
    if (recent.length >= API_TOOL_MAX_CALLS_PER_MINUTE || (event.op === "call" && (this.waiting.get(event.keyId) ?? 0) >= API_TOOL_MAX_WAITING_PER_KEY)) {
      return { id: event.id, refused: "Too many tool calls from this key." };
    }
    recent.push(this.now());
    this.calls.set(event.keyId, recent);
    let parsedArguments: Record<string, unknown> | undefined;
    if (event.op === "call") {
      try {
        const value: unknown = JSON.parse(event.arguments || "{}");
        if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
        parsedArguments = value as Record<string, unknown>;
      } catch {
        return { id: event.id, refused: "The tool's arguments are not a JSON object." };
      }
    }
    const rule = event.op === "call" ? access.allowRule(event.server, event.tool) : null;
    if (event.op === "call") this.waiting.set(event.keyId, (this.waiting.get(event.keyId) ?? 0) + 1);
    try {
      for (const windowId of this.deps.windows.order()) {
        if (!this.live.has(event.id)) return { id: event.id, refused: "The request was cancelled." };
        const response = await this.ask(windowId, event, {
          requestId: randomUUID(),
          op: event.op,
          keyId: event.keyId,
          keyName: access.name,
          workspace: access.workspace,
          server: event.server,
          ...(event.op === "call" ? { tool: event.tool, arguments: parsedArguments } : {}),
          allowForKey: rule !== null,
          ...(rule ? { ruleFingerprint: rule.fingerprint } : {}),
          useProjectRules: access.useProjectRules,
          expiresAt: this.now() + (this.deps.timeoutMs ?? API_TOOL_APPROVAL_TIMEOUT_MS),
        });
        if (!response) return { id: event.id, refused: "Nobody approved it in time." };
        if (response.outcome === "not-here") continue;
        if (event.op === "call") {
          if (response.dropRule) await this.deps.keys.dropToolRule(event.keyId, event.server, event.tool);
          if (response.remember === "allow" && response.outcome === "done" && response.ruleFingerprint) {
            await this.deps.keys.rememberToolRule(event.keyId, event.server, event.tool, response.ruleFingerprint);
          }
          this.deps.logger.info(`[orvlet-engine] API tool call by ${event.keyId}: ${event.server}/${event.tool} ${response.outcome}`);
        }
        if (response.remember === "block") await this.deps.keys.blockTools(event.keyId);
        if (response.outcome === "refused") return { id: event.id, refused: response.message ?? "Refused." };
        return event.op === "list" ? { id: event.id, tools: response.tools ?? [] } : { id: event.id, output: response.output ?? "", ...passThrough(response) };
      }
      return { id: event.id, refused: `Open ${access.workspace.name} in Orvlet to use its MCP servers from the API.` };
    } finally {
      if (event.op === "call") this.waiting.set(event.keyId, Math.max(0, (this.waiting.get(event.keyId) ?? 1) - 1));
    }
  }

  /** Asks one window; null when the call timed out, was cancelled or the window went away. */
  private ask(windowId: number, event: Exclude<OrvletEngineApiToolsEvent, { op: "cancel" }>, request: ApiToolWindowRequest) {
    return new Promise<ApiToolWindowResponse | null>((resolve) => {
      const settle = (response: ApiToolWindowResponse | null) => {
        const entry = this.pending.get(request.requestId);
        if (!entry) return;
        clearTimeout(entry.timer);
        this.pending.delete(request.requestId);
        if (!response || response.message === API_TOOL_OUTCOME_UNKNOWN) this.deps.windows.cancel(windowId, request.requestId);
        resolve(response);
      };
      const timer = setTimeout(() => settle(null), Math.max(0, request.expiresAt - this.now()));
      this.pending.set(request.requestId, {
        engineId: event.id, keyId: event.keyId, windowId, claimed: false, deadline: request.expiresAt, timer, resolve: settle,
      });
      if (!this.deps.windows.send(windowId, request)) {
        settle({ requestId: request.requestId, outcome: "not-here" });
        return;
      }
      if (event.op === "call" && !request.allowForKey) {
        this.deps.notify(request.keyName, event.server, event.tool, windowId);
      }
    });
  }

  /**
   * A window is about to run something for a call: granted only while the call is pending in that
   * window, before its deadline and still wanted by the engine. A claimed call gets its own time to
   * finish; after that its outcome is unknown.
   */
  claim(windowId: number, requestId: string): boolean {
    const entry = this.pending.get(requestId);
    if (!entry || entry.windowId !== windowId || entry.claimed || !this.live.has(entry.engineId) || this.now() >= entry.deadline) {
      return false;
    }
    entry.claimed = true;
    clearTimeout(entry.timer);
    entry.timer = setTimeout(
      () => entry.resolve({ requestId, outcome: "refused", message: API_TOOL_OUTCOME_UNKNOWN }),
      this.deps.runTimeoutMs ?? API_TOOL_RUN_TIMEOUT_MS,
    );
    return true;
  }

  /** The window's rules asked instead of running: the call waits for the user again, until its deadline. */
  unclaim(windowId: number, requestId: string): void {
    const entry = this.pending.get(requestId);
    if (!entry || entry.windowId !== windowId || !entry.claimed) return;
    entry.claimed = false;
    clearTimeout(entry.timer);
    const left = entry.deadline - this.now();
    if (left <= 0 || !this.live.has(entry.engineId)) {
      entry.resolve(null);
      return;
    }
    entry.timer = setTimeout(() => entry.resolve(null), left);
  }

  /** A window's answer; unknown, late or foreign answers are ignored. */
  resolve(windowId: number, response: ApiToolWindowResponse): void {
    const entry = this.pending.get(response.requestId);
    if (!entry || entry.windowId !== windowId) return;
    entry.resolve(response);
  }

  /** The engine cancelled a call (its API request ended): nothing more starts for it. */
  private cancelEngineCall(engineId: string): void {
    this.live.delete(engineId);
    for (const entry of this.pending.values()) if (entry.engineId === engineId && !entry.claimed) entry.resolve(null);
  }

  /** A window closed or reloaded: its pending calls are refused. */
  forgetWindow(windowId: number): void {
    for (const entry of this.pending.values()) if (entry.windowId === windowId) entry.resolve(null);
  }

  /** The engine stopped or restarted: every pending call belongs to a request that is gone. */
  reset(): void {
    this.live.clear();
    for (const entry of this.pending.values()) entry.resolve(null);
  }
}

/** The response's sources and artifacts that pass the schemas; an invalid entry is dropped, the output stays. */
function passThrough(response: ApiToolWindowResponse): Pick<ApiToolsResult, "sources" | "artifacts"> {
  const sources = (response.sources ?? []).filter((item) => apiToolSourceSchema.safeParse(item).success).slice(0, API_TOOL_MAX_SOURCES);
  const artifacts = (response.artifacts ?? []).filter((item) => apiToolArtifactSchema.safeParse(item).success).slice(0, API_TOOL_MAX_ARTIFACTS);
  return { ...(sources.length > 0 ? { sources } : {}), ...(artifacts.length > 0 ? { artifacts } : {}) };
}

/** A window's answer before validation: invalid or surplus sources and artifacts are dropped, the rest stays. */
export function dropInvalidApiToolExtras(payload: unknown): unknown {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return payload;
  const record = { ...(payload as Record<string, unknown>) };
  if ("sources" in record) {
    record.sources = Array.isArray(record.sources)
      ? record.sources.filter((item) => apiToolSourceSchema.safeParse(item).success).slice(0, API_TOOL_MAX_SOURCES)
      : undefined;
  }
  if ("artifacts" in record) {
    record.artifacts = Array.isArray(record.artifacts)
      ? record.artifacts.filter((item) => apiToolArtifactSchema.safeParse(item).success).slice(0, API_TOOL_MAX_ARTIFACTS)
      : undefined;
  }
  return record;
}
