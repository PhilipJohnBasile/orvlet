// Drives the installed Codex command line tool through `codex app-server` (its own JSON-RPC
// protocol) when no ACP adapter is present (specs/external-agents.md, "Providers and protocols").
// Orvlet never reads Codex's credentials: the app-server uses its own login.
import type {
  ExternalAgentOption,
  ExternalAgentToolCallState,
  ExternalAgentToolKind,
  ExternalAgentTurnHandlers,
  ExternalAgentTurnResult,
} from "@orvlet/contracts";
import { asRecord } from "./acp-wire.js";
import { ExternalAgentProcess, type ExternalAgentExit, type ExternalAgentTransport } from "./agent-process.js";
import { translateAgentError } from "./acp-connection-errors.js";
import { ExternalAgentError } from "./errors.js";
import { JsonRpcClosedError, JsonRpcPeer, JsonRpcResponseError } from "./json-rpc-peer.js";
import { codexItemToChildStates } from "./codex-subagent.js";
import type { NativeProtocolDriver, NativeProtocolSession } from "./native-agent.js";
import { NativeOptionsState } from "./native-options.js";

const INIT_TIMEOUT_MS = 30_000;
const SETUP_TIMEOUT_MS = 120_000;
const CANCEL_GRACE_MS = 10_000;

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** Maps a Codex thread item to the shared tool-call state; null for items that are not tools. */
export function codexItemToToolCall(raw: unknown): ExternalAgentToolCallState | null {
  const item = asRecord(raw);
  const id = text(item.id);
  const type = text(item.type);
  if (!id || !type) return null;
  const status = (value: unknown): ExternalAgentToolCallState["status"] =>
    value === "completed" ? "completed" : value === "failed" || value === "declined" ? "failed" : "in_progress";
  if (type === "commandExecution") {
    const output = text(item.aggregatedOutput);
    return {
      id,
      title: text(item.command) ?? "Run command",
      kind: "execute",
      status: status(item.status),
      content: output ? [{ type: "text", text: output }] : [],
      locations: [],
      rawInput: { command: item.command, cwd: item.cwd },
      ...(item.exitCode !== undefined && item.exitCode !== null ? { rawOutput: { exitCode: item.exitCode } } : {}),
    };
  }
  if (type === "fileChange") {
    const changes = Array.isArray(item.changes) ? item.changes : [];
    const content: ExternalAgentToolCallState["content"] = [];
    const locations: ExternalAgentToolCallState["locations"] = [];
    for (const change of changes) {
      const record = asRecord(change);
      const path = text(record.path);
      if (!path) continue;
      locations.push({ path });
      content.push({ type: "diff", path, oldText: null, newText: text(record.diff) ?? "" });
    }
    const kind: ExternalAgentToolKind = changes.length > 0 && changes.every((c) => asRecord(asRecord(c).kind).type === "delete") ? "delete" : "edit";
    return { id, title: locations.length === 1 ? `Edit ${locations[0]!.path}` : `Edit ${locations.length} files`, kind, status: status(item.status), content, locations };
  }
  if (type === "mcpToolCall" || type === "dynamicToolCall") {
    return {
      id,
      title: [text(item.server), text(item.tool)].filter(Boolean).join(" · ") || "Tool call",
      kind: "other",
      status: status(item.status),
      content: [],
      locations: [],
      rawInput: item.arguments,
    };
  }
  if (type === "webSearch") {
    return { id, title: `Search the web: ${text(item.query) ?? ""}`.trim(), kind: "fetch", status: status(item.status ?? "completed"), content: [], locations: [] };
  }
  return null;
}

/** Model and reasoning-effort options from Codex's own `model/list` catalog. */
export function codexOptionsFrom(
  response: Record<string, unknown>,
  selected: Record<string, string> = {},
  threadModel?: string,
): ExternalAgentOption[] {
  const models = (Array.isArray(response.data) ? response.data : []).map(asRecord).filter((m) => text(m.model) && m.hidden !== true);
  if (models.length === 0) return [];
  // A custom model id the catalog does not list is kept as chosen, without efforts of its own.
  const custom: Record<string, unknown> | undefined = selected.model && !models.some((m) => m.model === selected.model) ? { model: selected.model } : undefined;
  const current: Record<string, unknown> = custom ?? models.find((m) => m.model === selected.model) ?? models.find((m) => m.model === threadModel) ?? models.find((m) => m.isDefault === true) ?? models[0]!;
  const options: ExternalAgentOption[] = [
    {
      id: "model",
      name: "Model",
      category: "model",
      currentValue: current.model as string,
      values: models.map((m) => ({ id: m.model as string, name: text(m.displayName) ?? (m.model as string), ...(text(m.description) ? { description: text(m.description)! } : {}) })),
      allowCustom: true,
    },
  ];
  const efforts = (Array.isArray(current.supportedReasoningEfforts) ? current.supportedReasoningEfforts : [])
    .map(asRecord)
    .flatMap((e) => (text(e.reasoningEffort) ? [{ id: e.reasoningEffort as string, name: e.reasoningEffort as string, ...(text(e.description) ? { description: text(e.description)! } : {}) }] : []));
  if (efforts.length > 0) {
    const preferred = [selected.effort, text(current.defaultReasoningEffort), "medium"].find((value) => value && efforts.some((e) => e.id === value));
    options.push({ id: "effort", name: "Reasoning effort", category: "thought_level", currentValue: preferred ?? efforts[0]!.id, values: efforts });
  }
  // Fast mode: only the service tiers the selected model reports (a custom id has none), plus the standard speed.
  const tiers = (Array.isArray(current.serviceTiers) ? current.serviceTiers : [])
    .map(asRecord)
    .flatMap((t) => (text(t.id) ? [{ id: t.id as string, name: text(t.name) ?? (t.id as string), ...(text(t.description) ? { description: text(t.description)! } : {}) }] : []));
  if (tiers.length > 0) {
    const values = [{ id: "standard", name: "Standard" }, ...tiers];
    options.push({ id: "speed", name: "Speed", category: "other", currentValue: values.some((v) => v.id === selected.speed) ? selected.speed! : "standard", values });
  }
  return options;
}

class CodexSession implements NativeProtocolSession {
  readonly optionState = new NativeOptionsState();
  private catalog: Record<string, unknown> = {};
  private readonly toolCalls = new Map<string, ExternalAgentToolCallState>();
  private active:
    | { turnId?: string; handlers: ExternalAgentTurnHandlers; controller: AbortController; done: (result: ExternalAgentTurnResult | Error) => void; sawText: boolean }
    | undefined;
  private closed = false;
  readonly supportsNativeResume = true;
  sessionId = "";
  private threadModel: string | undefined;
  private title = "Codex";
  private installHint = "";
  private process!: ExternalAgentTransport;
  private peer!: JsonRpcPeer;

  get isAlive(): boolean {
    return !this.closed && !this.process.hasExited && !this.peer.isClosed;
  }

  async open(input: Parameters<NativeProtocolDriver>[0]): Promise<void> {
    this.title = input.title;
    this.installHint = input.launch.installHint;
    this.peer = new JsonRpcPeer((line) => this.process.write(line), {
      acceptMissingVersion: true,
      onRequest: (method, params) => this.onServerRequest(method, params),
      onNotification: (method, params) => this.onNotification(method, params),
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
      await this.peer.request(
        "initialize",
        { clientInfo: { name: "orvlet", title: "Orvlet", version: input.clientVersion }, capabilities: { experimentalApi: false } },
        { timeoutMs: INIT_TIMEOUT_MS },
      );
      this.peer.notify("initialized", undefined);
      this.sessionId = await this.startThread(input);
      // The catalog is read-only; a failure here leaves the controls out rather than the turn failing.
      this.catalog = asRecord(await this.peer.request("model/list", {}, { timeoutMs: SETUP_TIMEOUT_MS }).catch(() => ({})));
      this.optionState.replace(codexOptionsFrom(this.catalog, input.selectedOptions, this.threadModel));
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

  private async startThread(input: Parameters<NativeProtocolDriver>[0]): Promise<string> {
    const base = { cwd: input.cwd, approvalPolicy: "on-request", sandbox: "workspace-write" };
    if (input.resumeSessionId) {
      try {
        const resumed = asRecord(await this.peer.request("thread/resume", { threadId: input.resumeSessionId, ...base }, { timeoutMs: SETUP_TIMEOUT_MS }));
        const id = text(asRecord(resumed.thread).id);
        this.threadModel = text(resumed.model) ?? text(asRecord(resumed.thread).model);
        if (id) return id;
      } catch (error) {
        if (!(error instanceof JsonRpcResponseError)) throw error;
      }
      input.notice(`${input.title} could not resume its previous session; it starts without the earlier conversation.`);
    }
    const started = asRecord(await this.peer.request("thread/start", base, { timeoutMs: SETUP_TIMEOUT_MS }));
    this.threadModel = text(started.model) ?? text(asRecord(started.thread).model);
    const id = text(asRecord(started.thread).id);
    if (!id) throw new ExternalAgentError("protocol", `${input.title} did not return a thread id.`);
    return id;
  }

  async prompt(input: {
    prompt: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>;
    handlers: ExternalAgentTurnHandlers;
    signal: AbortSignal;
  }): Promise<ExternalAgentTurnResult> {
    if (this.active) throw new ExternalAgentError("protocol", "A prompt is already running for this task.");
    const finished = new Promise<ExternalAgentTurnResult | Error>((resolve) => {
      this.active = { handlers: input.handlers, controller: new AbortController(), done: resolve, sawText: false };
    });
    const active = this.active!;
    let cancelled = false;
    const cancel = () => {
      cancelled = true;
      active.controller.abort();
      if (active.turnId) void this.peer.request("turn/interrupt", { threadId: this.sessionId, turnId: active.turnId }).catch(() => undefined);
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
          threadId: this.sessionId,
          // The user's choices apply to this turn; Codex remembers them for the thread.
          ...(this.optionState.value("model") ? { model: this.optionState.value("model") } : {}),
          ...(this.optionState.value("effort") ? { effort: this.optionState.value("effort") } : {}),
          ...(this.optionState.value("speed") && this.optionState.value("speed") !== "standard" ? { serviceTier: this.optionState.value("speed") } : {}),
          input: input.prompt.map((block) =>
            block.type === "text" ? { type: "text", text: block.text, text_elements: [] } : { type: "image", url: `data:${block.mimeType};base64,${block.data}` },
          ),
        }),
      );
      active.turnId = text(asRecord(started.turn).id);
      if (cancelled && active.turnId) void this.peer.request("turn/interrupt", { threadId: this.sessionId, turnId: active.turnId }).catch(() => undefined);
      const outcome = await finished;
      if (outcome instanceof Error) throw outcome;
      return cancelled ? { stopReason: "cancelled" } : outcome;
    } catch (error) {
      if (cancelled) return { stopReason: "cancelled" };
      throw error instanceof ExternalAgentError
        ? error
        : await translateAgentError({
            error,
            method: "turn/start",
            title: this.title,
            installHint: this.installHint,
            process: this.process,
            closed: this.closed,
          });
    } finally {
      input.signal.removeEventListener("abort", cancel);
      active.controller.abort();
      if (this.active === active) this.active = undefined;
    }
  }

  /** Model and effort are sent with the next turn; no restart. A new model re-reads the efforts it supports. */
  async setOption(optionId: string, value: string): Promise<{ restart?: boolean }> {
    const selected = { model: this.optionState.value("model") ?? "", effort: this.optionState.value("effort") ?? "", speed: this.optionState.value("speed") ?? "", [optionId]: value };
    this.optionState.replace(codexOptionsFrom(this.catalog, selected, this.threadModel));
    return {};
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const active = this.active;
    active?.controller.abort();
    active?.done({ stopReason: "cancelled" });
    this.peer.close(new JsonRpcClosedError("The agent was stopped."));
    await this.process.stop();
  }

  private onExit(exit: ExternalAgentExit): void {
    this.active?.controller.abort();
    this.active?.done(
      new ExternalAgentError(
        "crashed",
        `${this.title} stopped unexpectedly (exit code ${exit.code ?? "unknown"}).${this.process.stderrTail(800) ? `\n${this.process.stderrTail(800)}` : ""}`,
      ),
    );
    this.peer.close(new JsonRpcClosedError("The agent exited."));
  }

  private async onServerRequest(method: string, params: unknown): Promise<unknown> {
    const active = this.active;
    const record = asRecord(params);
    if (method !== "item/commandExecution/requestApproval" && method !== "item/fileChange/requestApproval") {
      throw new JsonRpcResponseError(-32601, `Method not found: ${method}`);
    }
    if (!active || active.controller.signal.aborted) return { decision: "cancel" };
    const itemId = text(record.itemId) ?? "";
    const known = this.toolCalls.get(itemId);
    const fallback: ExternalAgentToolCallState =
      method === "item/commandExecution/requestApproval"
        ? { id: itemId, title: text(record.command) ?? "Run command", kind: "execute", status: "pending", content: [], locations: [], rawInput: { command: record.command, cwd: record.cwd } }
        : { id: itemId, title: text(record.reason) ?? "Edit files", kind: "edit", status: "pending", content: [], locations: [] };
    const toolCall = known ?? fallback;
    let answer: import("@orvlet/contracts").ExternalAgentPermissionAnswer;
    try {
      answer = await active.handlers.requestPermission({ toolCall, hasAllowOnce: true }, active.controller.signal);
    } catch {
      answer = "cancelled";
    }
    if (answer === "cancelled" || active.controller.signal.aborted) return { decision: "cancel" };
    return { decision: answer === "allow_once" ? "accept" : "decline" };
  }

  private onNotification(method: string, params: unknown): void {
    const active = this.active;
    const record = asRecord(params);
    if (!active || (record.threadId !== undefined && record.threadId !== this.sessionId)) return;
    if (active.controller.signal.aborted || (active.turnId && record.turnId !== undefined && record.turnId !== active.turnId)) return;
    const emit = active.handlers.onUpdate.bind(active.handlers);
    switch (method) {
      case "item/agentMessage/delta": {
        const delta = text(record.delta);
        if (delta) emit({ type: "text", text: delta });
        return;
      }
      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta": {
        const delta = text(record.delta);
        if (delta) emit({ type: "reasoning", text: delta });
        return;
      }
      case "item/started":
      case "item/completed": {
        const childStates = codexItemToChildStates(record.item);
        if (childStates) {
          for (const child of childStates) emit({ type: "child", child });
          return;
        }
        const toolCall = codexItemToToolCall(record.item);
        if (!toolCall) return;
        this.toolCalls.set(toolCall.id, toolCall);
        emit({ type: "tool_call", toolCall });
        return;
      }
      case "turn/plan/updated": {
        const plan = Array.isArray(record.plan) ? record.plan : [];
        emit({
          type: "plan",
          entries: plan.flatMap((step) => {
            const s = asRecord(step);
            const content = text(s.step);
            if (!content) return [];
            const status = s.status === "completed" ? "completed" : s.status === "inProgress" ? "in_progress" : "pending";
            return [{ content, priority: "medium" as const, status }];
          }),
        });
        return;
      }
      case "thread/tokenUsage/updated": {
        const usage = asRecord(record.tokenUsage);
        const used = asRecord(usage.total).totalTokens;
        const size = usage.modelContextWindow;
        if (typeof used === "number" && typeof size === "number" && size > 0) emit({ type: "usage", used, size });
        return;
      }
      case "warning":
      case "deprecationNotice":
        return;
      case "turn/completed": {
        const turn = asRecord(record.turn);
        if (active.turnId && text(turn.id) && turn.id !== active.turnId) return;
        const status = turn.status;
        if (status === "failed") {
          const error = asRecord(turn.error);
          active.done(new ExternalAgentError("agent_error", `${this.title}: ${text(error.message) ?? "The turn failed."}`));
        } else {
          active.done({ stopReason: status === "interrupted" ? "cancelled" : "end_turn" });
        }
        return;
      }
      default:
        return;
    }
  }
}

export const codexAppServerDriver: NativeProtocolDriver = async (input) => {
  const session = new CodexSession();
  await session.open(input);
  return session;
};
