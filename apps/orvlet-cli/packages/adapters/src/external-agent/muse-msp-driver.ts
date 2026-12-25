// Drives the installed Muse Code command line tool through `muse serve`, its own session protocol
// (MSP) over stdio (specs/external-agents.md, "Providers and protocols"). Sign-in stays `muse login`
// on this computer; Orvlet never reads Muse's credentials.
import { randomBytes } from "node:crypto";
import type {
  ExternalAgentPromptBlock,
  ExternalAgentToolCallState,
  ExternalAgentToolKind,
  ExternalAgentTurnHandlers,
  ExternalAgentTurnResult,
} from "@orvlet/contracts";
import { asRecord } from "./acp-wire.js";
import { translateAgentError } from "./acp-connection-errors.js";
import { ExternalAgentProcess, type ExternalAgentExit, type ExternalAgentTransport } from "./agent-process.js";
import { ExternalAgentError } from "./errors.js";
import { JsonRpcClosedError, JsonRpcPeer, JsonRpcResponseError } from "./json-rpc-peer.js";
import { NativeOptionsState } from "./native-options.js";
import {
  MUSE_EFFORT_OPTION_ID,
  MUSE_MODEL_OPTION_ID,
  museCatalogFromResult,
  museModelSelection,
  museOptionsFromCatalog,
  type MuseCatalogSnapshot,
} from "./muse-options.js";
import type { NativeProtocolDriver, NativeProtocolSession } from "./native-agent.js";

const INIT_TIMEOUT_MS = 30_000;
const SETUP_TIMEOUT_MS = 120_000;
const CANCEL_GRACE_MS = 10_000;

/** A UUIDv7, which MSP requires for command ids. */
export function uuidV7(now: number = Date.now()): string {
  const bytes = randomBytes(16);
  const time = BigInt(now);
  for (let i = 0; i < 6; i += 1) bytes[i] = Number((time >> BigInt(8 * (5 - i))) & 0xffn);
  bytes[6] = (bytes[6]! & 0x0f) | 0x70;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function toolKind(tool: string): ExternalAgentToolKind {
  const name = tool.toLowerCase();
  if (/(^|_)(bash|shell|exec|command|terminal)/u.test(name)) return "execute";
  if (/(edit|write|patch|apply)/u.test(name)) return "edit";
  if (/(read|view|cat|list|ls)/u.test(name)) return "read";
  if (/(grep|glob|search|find)/u.test(name)) return "search";
  if (/(fetch|web|http)/u.test(name)) return "fetch";
  return "other";
}

class MuseSession implements NativeProtocolSession {
  readonly supportsNativeResume = true;
  sessionId = "";
  readonly optionState = new NativeOptionsState();
  private catalog: MuseCatalogSnapshot = { models: [] };
  private selected: Record<string, string> = {};
  private title = "Muse Code";
  private installHint = "";
  private process!: ExternalAgentTransport;
  private peer!: JsonRpcPeer;
  private closed = false;
  private readonly toolCalls = new Map<string, ExternalAgentToolCallState>();
  private readonly itemKinds = new Map<string, string>();
  private active:
    | { turnId?: string; handlers: ExternalAgentTurnHandlers; controller: AbortController; done: (r: ExternalAgentTurnResult | Error) => void; early: Array<[string, Record<string, unknown>]> }
    | undefined;

  get isAlive(): boolean {
    return !this.closed && !this.process.hasExited && !this.peer.isClosed;
  }

  async open(input: Parameters<NativeProtocolDriver>[0]): Promise<void> {
    this.title = input.title;
    this.installHint = input.launch.installHint;
    this.peer = new JsonRpcPeer((line) => this.process.write(line), {
      onRequest: async (method) => {
        throw new JsonRpcResponseError(-32601, `Method not found: ${method}`);
      },
      onNotification: (method, params) => this.onNotification(method, asRecord(params)),
      onInvalidLine: (length) => input.logger?.warn("External agent sent an invalid line", { agentId: input.agentId, length }),
    });
    this.process = new ExternalAgentProcess({
      command: input.launch.command,
      args: input.launch.args,
      cwd: input.cwd,
      env: input.launch.env,
      onStdout: (chunk) => this.peer.receive(chunk),
      onExit: (exit) => this.onExit(exit),
    });
    const onAbort = () => void this.close();
    input.signal.addEventListener("abort", onAbort, { once: true });
    try {
      await this.peer.request("initialize", { clientInfo: { name: "orvlet", title: "Orvlet", version: input.clientVersion } }, { timeoutMs: INIT_TIMEOUT_MS });
      this.peer.notify("initialized", {});
      this.sessionId = await this.openSession(input);
      this.selected = { ...input.selectedOptions };
      await this.refreshCatalog().catch(() => undefined);
      await this.applySelectedOptions();
    } catch (error) {
      const translated = await translateAgentError({
        error,
        method: "initialize",
        title: input.title,
        installHint: input.launch.installHint,
        process: this.process,
        closed: this.closed,
      });
      await this.close();
      throw translated;
    } finally {
      input.signal.removeEventListener("abort", onAbort);
    }
  }

  private async openSession(input: Parameters<NativeProtocolDriver>[0]): Promise<string> {
    if (input.resumeSessionId) {
      try {
        await this.peer.request("session/resume", { sessionId: input.resumeSessionId, commandId: uuidV7(), excludeItems: true }, { timeoutMs: SETUP_TIMEOUT_MS });
        return input.resumeSessionId;
      } catch (error) {
        if (!(error instanceof JsonRpcResponseError)) throw error;
      }
      input.notice(`${input.title} could not resume its previous session; it starts without the earlier conversation.`);
    }
    const started = asRecord(
      await this.peer.request("session/start", { commandId: uuidV7(), workspaceRoot: input.cwd }, { timeoutMs: SETUP_TIMEOUT_MS }),
    );
    const id = text(asRecord(started.session).sessionId);
    if (!id) throw new ExternalAgentError("protocol", `${input.title} did not return a session id.`);
    return id;
  }

  private async refreshCatalog(): Promise<void> {
    this.catalog = museCatalogFromResult(await this.peer.request("model/list", { sessionId: this.sessionId }, { timeoutMs: SETUP_TIMEOUT_MS }));
    this.optionState.replace(museOptionsFromCatalog(this.catalog, this.selected));
  }

  private async applySelectedOptions(): Promise<void> {
    const model = this.selected[MUSE_MODEL_OPTION_ID];
    if (model && this.catalog.models.some((row) => row.modelId === model)) {
      try {
        await this.setOption(MUSE_MODEL_OPTION_ID, model);
      } catch {
        // The tool no longer offers that model; the catalog's active row stays.
      }
    }
    const effort = this.selected[MUSE_EFFORT_OPTION_ID];
    if (effort && this.optionState.find(MUSE_EFFORT_OPTION_ID)?.values.some((value) => value.id === effort)) {
      try {
        await this.setOption(MUSE_EFFORT_OPTION_ID, effort);
      } catch {
        // The selected model no longer offers that tier; its default stays.
      }
    }
  }

  async setOption(optionId: string, value: string): Promise<{ restart?: boolean }> {
    if (this.active) throw new ExternalAgentError("protocol", "Stop the running turn before changing the agent's options.");
    if (optionId === MUSE_MODEL_OPTION_ID) {
      const row = this.catalog.models.find((candidate) => candidate.modelId === value);
      if (!row) throw new ExternalAgentError("protocol", `${this.title} does not offer the model ${value}.`);
      await this.peer.request(
        "session/setModel",
        { commandId: uuidV7(), sessionId: this.sessionId, model: museModelSelection(row) },
        { timeoutMs: SETUP_TIMEOUT_MS },
      );
      this.selected = { ...this.selected, [MUSE_MODEL_OPTION_ID]: value };
      await this.refreshCatalog();
      return {};
    }
    if (optionId === MUSE_EFFORT_OPTION_ID) {
      const option = this.optionState.find(MUSE_EFFORT_OPTION_ID);
      if (!option?.values.some((candidate) => candidate.id === value)) {
        throw new ExternalAgentError("protocol", `${this.title} does not offer the reasoning effort ${value} for this model.`);
      }
      await this.peer.request(
        "session/setReasoningEffort",
        { commandId: uuidV7(), sessionId: this.sessionId, reasoningEffort: value },
        { timeoutMs: SETUP_TIMEOUT_MS },
      );
      this.selected = { ...this.selected, [MUSE_EFFORT_OPTION_ID]: value };
      this.optionState.replace(museOptionsFromCatalog(this.catalog, this.selected));
      return {};
    }
    throw new ExternalAgentError("protocol", `${this.title} offers no option named ${optionId}.`);
  }

  /** Row 3102/3113: branches the session and continues on the fork. */
  async forkSession(): Promise<{ sessionId: string }> {
    if (this.active) throw new ExternalAgentError("protocol", "Stop the running turn before forking the agent's session.");
    const forked = asRecord(await this.peer.request("session/fork", { commandId: uuidV7(), sessionId: this.sessionId }, { timeoutMs: SETUP_TIMEOUT_MS }));
    const sessionId = text(asRecord(forked.session).sessionId);
    if (!sessionId) throw new ExternalAgentError("protocol", `${this.title} did not return a forked session id.`);
    await this.peer.request("session/resume", { sessionId, commandId: uuidV7(), excludeItems: true }, { timeoutMs: SETUP_TIMEOUT_MS });
    this.sessionId = sessionId;
    await this.refreshCatalog();
    return { sessionId };
  }

  async prompt(input: { prompt: ExternalAgentPromptBlock[]; handlers: ExternalAgentTurnHandlers; signal: AbortSignal }): Promise<ExternalAgentTurnResult> {
    if (this.active) throw new ExternalAgentError("protocol", "A prompt is already running for this task.");
    const finished = new Promise<ExternalAgentTurnResult | Error>((resolve) => {
      this.active = { handlers: input.handlers, controller: new AbortController(), done: resolve, early: [] };
    });
    const active = this.active!;
    let cancelled = false;
    const interrupt = () => {
      if (!active.turnId) return;
      void this.peer.request("turn/interrupt", { commandId: uuidV7(), sessionId: this.sessionId, turnId: active.turnId }).catch(() => undefined);
    };
    const cancel = () => {
      cancelled = true;
      active.controller.abort();
      interrupt();
      const grace = setTimeout(() => {
        active.done({ stopReason: "cancelled" });
        void this.close();
      }, CANCEL_GRACE_MS);
      grace.unref?.();
      void finished.finally(() => clearTimeout(grace));
    };
    if (input.signal.aborted) {
      this.active = undefined;
      return { stopReason: "cancelled" };
    }
    input.signal.addEventListener("abort", cancel, { once: true });
    try {
      const started = asRecord(
        await this.peer.request("turn/start", {
          commandId: uuidV7(),
          sessionId: this.sessionId,
          input: input.prompt.map((block) =>
            block.type === "text" ? { type: "text", text: block.text } : { type: "image", base64Data: block.data, mediaType: block.mimeType },
          ),
        }),
      );
      active.turnId = text(started.turnId);
      if (cancelled) interrupt();
      const queued = active.early.splice(0);
      for (const [method, params] of queued) this.onNotification(method, params);
      const outcome = await finished;
      if (outcome instanceof Error) {
        if (cancelled) return { stopReason: "cancelled" };
        throw outcome;
      }
      return cancelled ? { stopReason: "cancelled" } : outcome;
    } catch (error) {
      if (cancelled) return { stopReason: "cancelled" };
      throw error instanceof ExternalAgentError
        ? error
        : await translateAgentError({ error, method: "turn/start", title: this.title, installHint: this.installHint, process: this.process, closed: this.closed });
    } finally {
      input.signal.removeEventListener("abort", cancel);
      active.controller.abort();
      if (this.active === active) this.active = undefined;
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.active?.controller.abort();
    this.active?.done({ stopReason: "cancelled" });
    this.peer.close(new JsonRpcClosedError("The agent was stopped."));
    await this.process.stop();
  }

  private onExit(exit: ExternalAgentExit): void {
    if (this.active && !this.closed) {
      const tail = this.process.stderrTail(800);
      this.active.done(new ExternalAgentError("crashed", `${this.title} stopped unexpectedly (exit code ${exit.code ?? "unknown"}).${tail ? ` Its last output: ${tail}` : ""}`));
    }
    this.peer.close(new JsonRpcClosedError("The agent exited."));
  }

  private toolCallOf(item: Record<string, unknown>): ExternalAgentToolCallState | null {
    const id = text(item.itemId);
    const tool = text(item.tool);
    if (!id || !tool) return null;
    const status = item.status === "completed" ? "completed" : item.status === "inProgress" ? "in_progress" : item.status === undefined ? "pending" : "failed";
    const known = this.toolCalls.get(id);
    return {
      id,
      title: text(item.commandText) ?? text(asRecord(item.displayLabel).text) ?? tool,
      kind: toolKind(tool),
      status,
      content: known?.content ?? [],
      locations: known?.locations ?? [],
      ...(text(item.args) ? { rawInput: text(item.args) } : {}),
      ...(typeof item.exitCode === "number" ? { rawOutput: { exitCode: item.exitCode } } : {}),
    };
  }

  private onNotification(method: string, params: Record<string, unknown>): void {
    const active = this.active;
    if (params.sessionId !== undefined && params.sessionId !== this.sessionId) return;
    if (!active) return;
    // Events can arrive before the turn/start response names the turn: replay them once it is known.
    if (!active.turnId && method !== "approval/requested") {
      active.early.push([method, params]);
      return;
    }
    const emit = active.handlers.onUpdate.bind(active.handlers);
    switch (method) {
      case "item/started":
      case "item/completed":
      case "item/updated": {
        const item = asRecord(params.item);
        const id = text(item.itemId);
        if (id && text(item.kind)) this.itemKinds.set(id, item.kind as string);
        if (item.kind === "toolCall") {
          const call = this.toolCallOf(item);
          if (call) {
            this.toolCalls.set(call.id, call);
            emit({ type: "tool_call", toolCall: call });
          }
        }
        return;
      }
      case "item/delta": {
        const delta = text(params.delta);
        const kind = this.itemKinds.get(String(params.itemId));
        if (!delta) return;
        if (kind === "agentMessage") emit({ type: "text", text: delta });
        else if (kind === "reasoning") emit({ type: "reasoning", text: delta });
        return;
      }
      case "session/contextUsage": {
        const used = params.usedTokens ?? params.used;
        const size = params.windowTokens;
        if (typeof used === "number" && typeof size === "number" && size > 0) emit({ type: "usage", used, size });
        return;
      }
      case "approval/requested":
        void this.onApproval(params);
        return;
      case "turn/completed": {
        if (active.turnId && text(params.turnId) && params.turnId !== active.turnId) return;
        const terminal = params.terminal;
        if (terminal === "failed") {
          const error = asRecord(params.error);
          const detail = text(error.message) ?? text(params.reason) ?? "The turn failed.";
          active.done(
            error.kind === "authRequired"
              ? new ExternalAgentError("auth_required", `${this.title} needs you to sign in. Sign in with its own command line tool, then try again. Orvlet does not sign in for other agents. (${detail})`)
              : new ExternalAgentError("agent_error", `${this.title}: ${detail}`),
          );
        } else {
          const usage = asRecord(params.usage);
          const input = typeof usage.inputTokens === "number" ? usage.inputTokens : undefined;
          const output = typeof usage.outputTokens === "number" ? usage.outputTokens : undefined;
          active.done({
            stopReason: terminal === "cancelled" ? "cancelled" : "end_turn",
            ...(input !== undefined || output !== undefined
              ? { usage: { ...(input !== undefined ? { inputTokens: input } : {}), ...(output !== undefined ? { outputTokens: output } : {}), ...(input !== undefined && output !== undefined ? { totalTokens: input + output } : {}) } }
              : {}),
          });
        }
        return;
      }
      default:
        return;
    }
  }

  private async onApproval(params: Record<string, unknown>): Promise<void> {
    const active = this.active;
    const approvalId = text(params.approvalId);
    if (!approvalId) return;
    const choices = (Array.isArray(params.availableChoices) ? params.availableChoices : []).map(asRecord);
    const decide = (choice: Record<string, unknown> | undefined) => {
      if (!choice) return;
      void this.peer
        .request("approval/decide", {
          approvalId,
          choiceId: choice.choiceId,
          commandId: uuidV7(),
          requirementId: params.currentRequirementId,
          sessionId: this.sessionId,
        })
        .catch(() => undefined);
    };
    const onceApproved = choices.find((c) => c.decision === "approved" && c.scope === "once");
    const denied = choices.find((c) => c.decision === "denied" && c.scope !== "localPersistent") ?? choices.find((c) => c.decision === "denied");
    if (!active || active.controller.signal.aborted) {
      decide(denied);
      return;
    }
    const itemId = text(params.itemId) ?? approvalId;
    const toolCall: ExternalAgentToolCallState = this.toolCalls.get(itemId) ?? {
      id: itemId,
      title: "Muse action",
      kind: "other",
      status: "pending",
      content: [],
      locations: [],
    };
    let answer: import("@orvlet/contracts").ExternalAgentPermissionAnswer;
    try {
      answer = await active.handlers.requestPermission({ toolCall: { ...toolCall, status: "pending" }, hasAllowOnce: Boolean(onceApproved) }, active.controller.signal);
    } catch {
      answer = "cancelled";
    }
    decide(answer === "allow_once" && onceApproved && !active.controller.signal.aborted ? onceApproved : denied);
  }
}

export const museMspDriver: NativeProtocolDriver = async (input) => {
  const session = new MuseSession();
  await session.open(input);
  return session;
};
