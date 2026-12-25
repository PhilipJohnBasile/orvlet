import {
  LIVE_ARTIFACT_ERRORS,
  METHOD_CAPABILITY,
  isRecord,
  parseLiveArtifactMessage,
  type LiveArtifactMethod,
  type LiveArtifactRequest,
  type LiveArtifactRequestId,
  type LiveArtifactResponse,
} from "./liveArtifactMessages.js";
import { parseLiveArtifactDownload, type LiveArtifactDownloadOutcome } from "./liveArtifactDownloads.js";
import { parsePromptInjectionNote } from "@orvlet/shared/prompt-injection";
import {
  LIVE_ARTIFACT_LIMITS,
  LIVE_ARTIFACT_RESPONSE_TYPE,
  estimateLiveArtifactModelTokens,
  isLiveArtifactStateKey,
  type LiveArtifactCapability,
  type LiveArtifactDeclaration,
  type LiveArtifactDecision,
  type LiveArtifactRecord,
  type LiveArtifactStateOperation,
  type LiveArtifactStateResult,
} from "@orvlet/shared/live-artifacts";

/**
 * Host side of the live artifact bridge (specs/live-artifacts.md). Pure: it validates every request
 * from the page, checks the declaration and the user's decision, applies the limits and decides the
 * answer. Side effects go through the injected ports: state and decisions live on the owning host,
 * the model call uses the task's model and tool calls go to the task's CLI, which asks for approval.
 */

export interface LiveArtifactToolResult {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}

export interface LiveArtifactBridgePorts {
  declaration: LiveArtifactDeclaration;
  readRecord(): Promise<LiveArtifactRecord>;
  /** Shows "This page wants to: …" and stores the user's answer; resolves with it. */
  requestConsent(capability: LiveArtifactCapability): Promise<LiveArtifactDecision>;
  state(operation: LiveArtifactStateOperation): Promise<LiveArtifactStateResult>;
  reserveModelTokens(tokens: number): Promise<{ ok: boolean; record: LiveArtifactRecord }>;
  settleModelTokens(reservedTokens: number, usedTokens: number): Promise<LiveArtifactRecord>;
  askModel(request: { prompt: string; maxOutputTokens: number }): Promise<{ text: string; usedTokens?: number }>;
  callTool(request: {
    name: string;
    arguments: Record<string, unknown>;
    allowedByArtifactRule: boolean;
  }): Promise<LiveArtifactToolResult>;
  /**
   * Opens the system save dialog for bytes the page generated (the user picks the location).
   * Absent when this window has no guarded save.
   */
  saveDownload?(file: { name: string; bytes: Uint8Array }): Promise<LiveArtifactDownloadOutcome>;
  /** A tool result for the page was flagged by the prompt-injection check. */
  onUntrustedContentWarning?(signals: string[]): void;
  post(message: LiveArtifactResponse): void;
  now?: () => number;
}

const RATE_WINDOW_MS = 10_000;
const RATE_MAX_MESSAGES = 60;
const MINUTE_MS = 60_000;
const TOOL_MAX_CALLS = 20;
const MODEL_MAX_CALLS = 10;
export {
  LIVE_ARTIFACT_ERRORS,
  LIVE_ARTIFACT_METHODS,
  parseLiveArtifactMessage,
  type LiveArtifactMethod,
  type LiveArtifactRequest,
  type LiveArtifactRequestId,
  type LiveArtifactResponse,
  type ParsedLiveArtifactMessage,
} from "./liveArtifactMessages.js";

class BridgeError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

const CAPABILITY_NAMES: Record<LiveArtifactCapability, string> = {
  state: "keep its own data",
  model: "ask the task's model",
  tools: "call tools",
  downloads: "save files it generates",
};

export class LiveArtifactBridgeHost {
  private readonly messageTimes: number[] = [];
  private readonly toolTimes: number[] = [];
  private readonly modelTimes: number[] = [];
  private readonly downloadTimes: number[] = [];
  private downloadInFlight = false;
  private toolInFlight = false;
  private modelInFlight = false;
  private readonly consentPrompts = new Map<LiveArtifactCapability, Promise<LiveArtifactDecision>>();
  private disposed = false;
  private readonly now: () => number;

  constructor(private readonly ports: LiveArtifactBridgePorts) {
    this.now = ports.now ?? Date.now;
  }

  /** Stops answering (the tab closed or the version changed). */
  dispose(): void {
    this.disposed = true;
  }

  /** Handles one relayed message. Returns the method for diagnostics, or null when dropped. */
  async receive(json: unknown): Promise<string | null> {
    if (this.disposed) return null;
    const parsed = parseLiveArtifactMessage(json);
    if (!parsed) return null;
    if (!parsed.ok) {
      if (parsed.id !== null) this.error(parsed.id, parsed.code, parsed.message);
      return null;
    }
    const { request } = parsed;
    if (!this.admit(this.messageTimes, RATE_WINDOW_MS, RATE_MAX_MESSAGES)) {
      this.error(request.id, LIVE_ARTIFACT_ERRORS.rateLimited, "Too many requests");
      return request.method;
    }
    try {
      const result = await this.dispatch(request);
      this.reply(request.id, result);
    } catch (error) {
      if (error instanceof BridgeError) this.error(request.id, error.code, error.message);
      else this.error(request.id, LIVE_ARTIFACT_ERRORS.internal, error instanceof Error ? error.message : "The request failed");
    }
    return request.method;
  }

  private async dispatch(request: LiveArtifactRequest): Promise<unknown> {
    const { method, params } = request;
    const capability = METHOD_CAPABILITY[method];
    if (capability === null) return this.describe();
    // A tool the page did not declare is refused before any consent prompt.
    if (method === "tools.call" && typeof params.name === "string" && this.ports.declaration.capabilities.includes("tools")) {
      if (!this.ports.declaration.tools.includes(params.name)) {
        throw new BridgeError(LIVE_ARTIFACT_ERRORS.toolNotDeclared, `This page did not declare the tool ${params.name.slice(0, 128)}`);
      }
    }
    await this.requireCapability(capability);
    switch (method) {
      case "state.get":
        return this.stateResult(await this.ports.state({ kind: "get", key: this.stateKey(params) }), "value");
      case "state.set": {
        if (!Object.hasOwn(params, "value") || params.value === undefined) {
          throw new BridgeError(LIVE_ARTIFACT_ERRORS.invalidParams, "state.set needs a JSON value");
        }
        return this.stateResult(await this.ports.state({ kind: "set", key: this.stateKey(params), value: params.value }), "bytes");
      }
      case "state.delete":
        return this.stateResult(await this.ports.state({ kind: "delete", key: this.stateKey(params) }), "bytes");
      case "state.keys":
        return this.stateResult(await this.ports.state({ kind: "keys" }), "keys");
      case "model.ask":
        return this.askModel(params);
      case "tools.call":
        return this.callTool(params);
      case "downloads.save":
        return this.saveDownload(params);
      default:
        throw new BridgeError(LIVE_ARTIFACT_ERRORS.methodNotFound, "Unknown method");
    }
  }

  private async describe() {
    const record = await this.ports.readRecord();
    return {
      declared: [...this.ports.declaration.capabilities],
      enabled: this.ports.declaration.capabilities.filter((capability) => this.decisionOf(record, capability) === "allowed"),
      tools: [...this.ports.declaration.tools],
      modelBudget: { ...record.modelBudget },
      stateLimits: {
        maxBytes: LIVE_ARTIFACT_LIMITS.stateMaxBytes,
        maxKeys: LIVE_ARTIFACT_LIMITS.stateMaxKeys,
        valueMaxBytes: LIVE_ARTIFACT_LIMITS.stateValueMaxBytes,
        bytesUsed: record.stateBytes,
      },
    };
  }

  private async requireCapability(capability: LiveArtifactCapability): Promise<void> {
    if (!this.ports.declaration.capabilities.includes(capability)) {
      throw new BridgeError(
        LIVE_ARTIFACT_ERRORS.notDeclared,
        `This page did not declare the "${capability}" capability`,
      );
    }
    const record = await this.ports.readRecord();
    let decision = this.decisionOf(record, capability);
    if (decision === undefined) {
      let prompt = this.consentPrompts.get(capability);
      if (!prompt) {
        prompt = this.ports.requestConsent(capability).finally(() => this.consentPrompts.delete(capability));
        this.consentPrompts.set(capability, prompt);
      }
      decision = await prompt;
    }
    if (decision !== "allowed") {
      throw new BridgeError(
        LIVE_ARTIFACT_ERRORS.notEnabled,
        `The user did not allow this page to ${CAPABILITY_NAMES[capability]}`,
      );
    }
  }

  /**
   * The user's decision as it applies to this version. "Allowed" for `tools` covers only the tools
   * named in the prompt the user answered; a version that declares another tool is undecided again,
   * so the new list is shown before it is used (a denial stays a denial).
   */
  private decisionOf(record: LiveArtifactRecord, capability: LiveArtifactCapability): LiveArtifactDecision | undefined {
    const decision = record.decisions[capability];
    if (capability !== "tools" || decision !== "allowed") return decision;
    const consented = record.toolsConsented ?? [];
    return this.ports.declaration.tools.every((tool) => consented.includes(tool)) ? decision : undefined;
  }

  private stateKey(params: Record<string, unknown>): string {
    const key = params.key;
    if (!isLiveArtifactStateKey(key)) {
      throw new BridgeError(LIVE_ARTIFACT_ERRORS.invalidParams, "The key must match [A-Za-z0-9_.:-]{1,128}");
    }
    return key;
  }

  private stateResult(result: LiveArtifactStateResult, shape: "value" | "bytes" | "keys") {
    if (!result.ok) throw new BridgeError(LIVE_ARTIFACT_ERRORS.stateLimit, result.reason);
    if (shape === "value") return { value: result.value ?? null };
    if (shape === "keys") return { keys: result.keys ?? [] };
    return { bytesUsed: result.bytesUsed };
  }

  private async askModel(params: Record<string, unknown>) {
    const prompt = params.prompt;
    if (typeof prompt !== "string" || prompt.trim().length === 0 || prompt.length > LIVE_ARTIFACT_LIMITS.modelPromptMaxChars) {
      throw new BridgeError(LIVE_ARTIFACT_ERRORS.invalidParams, "model.ask needs a prompt of at most 16,000 characters");
    }
    const requested = params.maxOutputTokens;
    if (
      requested !== undefined &&
      (typeof requested !== "number" || !Number.isInteger(requested) || requested < 1 || requested > LIVE_ARTIFACT_LIMITS.modelMaxOutputTokens)
    ) {
      throw new BridgeError(LIVE_ARTIFACT_ERRORS.invalidParams, "maxOutputTokens must be an integer from 1 to 2048");
    }
    const maxOutputTokens = typeof requested === "number" ? requested : LIVE_ARTIFACT_LIMITS.modelDefaultOutputTokens;
    if (this.modelInFlight) throw new BridgeError(LIVE_ARTIFACT_ERRORS.rateLimited, "Another model request is still running");
    if (!this.admit(this.modelTimes, MINUTE_MS, MODEL_MAX_CALLS)) {
      throw new BridgeError(LIVE_ARTIFACT_ERRORS.rateLimited, "Too many model requests");
    }
    const estimate = estimateLiveArtifactModelTokens(prompt, maxOutputTokens);
    this.modelInFlight = true;
    try {
      const reservation = await this.ports.reserveModelTokens(estimate);
      if (!reservation.ok) {
        const { limitTokens, usedTokens } = reservation.record.modelBudget;
        throw new BridgeError(
          LIVE_ARTIFACT_ERRORS.budgetExceeded,
          `The model budget for this page is used up (${usedTokens} of ${limitTokens} tokens)`,
        );
      }
      let answer: { text: string; usedTokens?: number };
      try {
        answer = await this.ports.askModel({ prompt, maxOutputTokens });
      } catch (error) {
        // A failed request is charged nothing.
        await this.ports.settleModelTokens(estimate, 0);
        throw error;
      }
      const used =
        typeof answer.usedTokens === "number" && Number.isFinite(answer.usedTokens) && answer.usedTokens >= 0
          ? answer.usedTokens
          : estimate;
      const record = await this.ports.settleModelTokens(estimate, used);
      return {
        text: answer.text,
        usedTokens: Math.ceil(used),
        remainingTokens: Math.max(0, record.modelBudget.limitTokens - record.modelBudget.usedTokens),
      };
    } finally {
      this.modelInFlight = false;
    }
  }

  private async callTool(params: Record<string, unknown>) {
    const name = params.name;
    const args = params.arguments === undefined ? {} : params.arguments;
    if (typeof name !== "string" || name.length === 0 || name.length > 128 || !isRecord(args)) {
      throw new BridgeError(LIVE_ARTIFACT_ERRORS.invalidParams, "tools.call needs a tool name and object arguments");
    }
    if (!this.ports.declaration.tools.includes(name)) {
      throw new BridgeError(LIVE_ARTIFACT_ERRORS.toolNotDeclared, `This page did not declare the tool ${name}`);
    }
    if (this.toolInFlight) throw new BridgeError(LIVE_ARTIFACT_ERRORS.rateLimited, "Another tool call is still running");
    if (!this.admit(this.toolTimes, MINUTE_MS, TOOL_MAX_CALLS)) {
      throw new BridgeError(LIVE_ARTIFACT_ERRORS.rateLimited, "Too many tool calls");
    }
    this.toolInFlight = true;
    try {
      const record = await this.ports.readRecord();
      const result = await this.ports.callTool({
        name,
        arguments: args,
        allowedByArtifactRule: record.alwaysAllowTools.includes(name),
      });
      const text = result.content.map((block) => block.text).join("\n");
      // The result is untrusted data for the page; a flagged result carries the warning.
      const note = parsePromptInjectionNote(text);
      if (note) this.ports.onUntrustedContentWarning?.(note.signals);
      return {
        content: [{ type: "text", text: note ? note.text : text }],
        ...(result.isError ? { isError: true } : {}),
        ...(note ? { promptInjectionWarning: { signals: note.signals } } : {}),
      };
    } finally {
      this.toolInFlight = false;
    }
  }

  private async saveDownload(params: Record<string, unknown>) {
    const parsed = parseLiveArtifactDownload(params);
    if (!parsed.ok) throw new BridgeError(LIVE_ARTIFACT_ERRORS.invalidParams, parsed.message);
    if (!this.ports.saveDownload) throw new BridgeError(LIVE_ARTIFACT_ERRORS.internal, "Saving files is not available in this window");
    if (this.downloadInFlight) throw new BridgeError(LIVE_ARTIFACT_ERRORS.rateLimited, "Another save dialog is still open");
    if (!this.admit(this.downloadTimes, MINUTE_MS, LIVE_ARTIFACT_LIMITS.downloadsPerMinute)) {
      throw new BridgeError(LIVE_ARTIFACT_ERRORS.rateLimited, "Too many save requests");
    }
    this.downloadInFlight = true;
    try {
      const outcome = await this.ports.saveDownload({ name: parsed.name, bytes: parsed.bytes });
      if (outcome === "stale") throw new BridgeError(LIVE_ARTIFACT_ERRORS.internal, "This page is no longer the one shown, so nothing was saved");
      if (outcome === "failed") throw new BridgeError(LIVE_ARTIFACT_ERRORS.internal, "The file could not be saved");
      return { status: outcome };
    } finally {
      this.downloadInFlight = false;
    }
  }

  private admit(times: number[], windowMs: number, max: number): boolean {
    const now = this.now();
    while (times.length > 0 && now - times[0]! >= windowMs) times.shift();
    if (times.length >= max) return false;
    times.push(now);
    return true;
  }

  private reply(id: LiveArtifactRequestId, result: unknown) {
    if (this.disposed) return;
    this.ports.post({ type: LIVE_ARTIFACT_RESPONSE_TYPE, id, result });
  }

  private error(id: LiveArtifactRequestId, code: number, message: string) {
    if (this.disposed) return;
    this.ports.post({ type: LIVE_ARTIFACT_RESPONSE_TYPE, id, error: { code, message } });
  }
}

/** Plain text for the consent prompt ("This page wants to: …"). */
export function describeLiveArtifactCapability(
  capability: LiveArtifactCapability,
  declaration: LiveArtifactDeclaration,
  budgetTokens: number,
): string {
  switch (capability) {
    case "state":
      return "keep its own data (up to 128 KiB)";
    case "model":
      return `ask the task's model (budget: ${budgetTokens.toLocaleString("en-US")} tokens)`;
    case "downloads":
      return "save files it generates (you choose where each file goes)";
    case "tools":
      return declaration.tools.length > 0
        ? `call these tools: ${declaration.tools.join(", ")}; each call asks for approval in the task`
        : "call tools (it named none, so every call is refused)";
  }
}
