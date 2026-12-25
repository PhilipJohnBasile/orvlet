// Drives the user's installed Pi through its RPC mode (`pi --mode rpc`, JSON lines) when it is bound
// as an agent (specs/external-agents.md, "Providers and protocols"). Tool permission is enforced by a
// small extension Orvlet writes into its own temporary folder and loads with `-e`: it asks the host
// before any tool that is not a read, and Pi's confirm dialog carries the answer back. Orvlet never
// reads Pi's credentials; sign-in stays Pi's own.
import { randomUUID } from "node:crypto";
import { access, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ExternalAgentPromptBlock,
  ExternalAgentToolCallState,
  ExternalAgentTurnHandlers,
  ExternalAgentTurnResult,
} from "@orvlet/contracts";
import { asRecord, stringOf as text } from "./acp-wire.js";
import { ExternalAgentProcess, type ExternalAgentExit, type ExternalAgentTransport } from "./agent-process.js";
import { ExternalAgentError } from "./errors.js";
import type { NativeProtocolDriver, NativeProtocolSession } from "./native-agent.js";
import { PI_PERMISSION_EXTENSION, PI_TEXT_ONLY_EXTENSION, hasPiTextOnlyExtension } from "./pi-permission-extension.js";
export { PI_PERMISSION_EXTENSION } from "./pi-permission-extension.js";
import { PiNativeSessions, restorePiResetOptions } from "./pi-native-sessions.js";
import { NativeOptionsState } from "./native-options.js";
import { raceCancel } from "./race-cancel.js";
import { piToolKind as kindOf, piToolTitle as titleOf, piToolResultText as resultText, piCatalogFrom, piDialogFor, piDialogResponse, piAfterAgentChange, piModelKey, piOptionsFrom, piPromptFor, piTrustNotice, type PiCatalog } from "./pi-catalog.js";

const START_TIMEOUT_MS = 30_000;
const CANCEL_GRACE_MS = 10_000;

class PiSession implements NativeProtocolSession {
  private role: "text-only" | undefined;
  get textOnly(): boolean { return this.role === "text-only"; }
  readonly optionState = new NativeOptionsState();
  private readonly nativeSessions = new PiNativeSessions((body) => this.command(body, START_TIMEOUT_MS), () => this.close(), () => this.title);
  private catalog: PiCatalog = { models: [], commands: [] };
  private selected: Record<string, string> = {};
  private trustable = false;
  private optionGeneration = 0;
  private reconcilingReset = false;
  readonly supportsNativeResume = true;
  sessionId = "";
  private title = "Pi";
  private process!: ExternalAgentTransport;
  private buffer = "";
  private closed = false;
  private extensionDir: string | undefined;
  private readonly waiters = new Map<string, (response: Record<string, unknown>) => void>();
  private readonly toolCalls = new Map<string, ExternalAgentToolCallState>();
  private active:
    | { handlers: ExternalAgentTurnHandlers; controller: AbortController; done: (r: ExternalAgentTurnResult | Error) => void; error?: string }
    | undefined;

  get isAlive(): boolean {
    return !this.closed && !this.process.hasExited;
  }

  async open(input: Parameters<NativeProtocolDriver>[0]): Promise<void> {
    if (input.executionRole === "read-only") throw new ExternalAgentError("protocol", "Pi does not enforce the read-only execution role.");
    this.role = input.executionRole === "text-only" ? "text-only" : undefined;
    if (input.executionRole === "text-only" && input.launch.args.length) throw new ExternalAgentError("protocol", "Text-only Pi participants require the standard launch without custom arguments.");
    this.title = input.title;
    this.sessionId = input.resumeSessionId ?? randomUUID();
    this.extensionDir = join(tmpdir(), `orvlet-pi-${randomUUID()}`);
    await mkdir(this.extensionDir, { recursive: true, mode: 0o700 });
    const extensionPath = join(this.extensionDir, "permission.mjs");
    await writeFile(extensionPath, input.executionRole === "text-only" ? PI_TEXT_ONLY_EXTENSION : PI_PERMISSION_EXTENSION, { mode: 0o600 });
    this.process = new ExternalAgentProcess({
      command: input.launch.command,
      // Pi ignores a folder's own `.pi` files until the folder is trusted; Orvlet passes --approve only after the user chose it.
      args: [...input.launch.args, "--mode", "rpc", "--session-id", this.sessionId, "-e", extensionPath, ...(input.executionRole === "text-only" ? ["--no-approve", "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-themes"] : input.selectedOptions?.trust === "approve" ? ["--approve"] : ["--no-approve"])],
      cwd: input.cwd,
      env: input.launch.env,
      onStdout: (chunk) => this.receive(chunk),
      onExit: (exit) => this.onExit(exit),
    });
    const onAbort = () => void this.close();
    input.signal.addEventListener("abort", onAbort, { once: true });
    try {
      const state = await this.command({ type: "get_state" }, START_TIMEOUT_MS);
      if (state.success !== true) throw new ExternalAgentError("protocol", `${input.title} did not report its state.`);
      const reported = text(asRecord(asRecord(state).data).sessionId);
      if (reported) this.sessionId = reported;
      this.selected = { ...input.selectedOptions };
      // The catalog is read-only (no model call); a failure leaves the controls out instead of failing the task.
      const models = await this.command({ type: "get_available_models" }, START_TIMEOUT_MS).catch(() => ({}));
      const commands = await this.command({ type: "get_commands" }, START_TIMEOUT_MS).catch(() => ({}));
      if (this.textOnly && !hasPiTextOnlyExtension(commands)) {
        throw new ExternalAgentError("protocol", "Pi did not load the enforced text-only extension.");
      }
      this.catalog = piCatalogFrom(asRecord(asRecord(state).data), asRecord(asRecord(models).data), asRecord(asRecord(commands).data));
      this.trustable = await access(join(input.cwd, ".pi")).then(() => true, () => false);
      const note = piTrustNotice(this.trustable, input.selectedOptions?.trust === "approve");
      if (note) { input.notice(note); input.folderTrust?.({ trusted: input.selectedOptions?.trust === "approve" }); }
      await this.applySaved();
      this.publish();
    } catch (error) {
      const exit = this.process.exit;
      await this.close();
      if (exit && this.process.isCommandNotFound(exit)) {
        throw new ExternalAgentError("not_installed", `${input.title} is not installed on this computer. ${input.launch.installHint}`);
      }
      throw error instanceof ExternalAgentError ? error : new ExternalAgentError("protocol", `${input.title} did not answer.`);
    } finally {
      input.signal.removeEventListener("abort", onAbort);
    }
  }

  private async syncFromAgent(level?: string): Promise<void> {
    const generation = this.optionGeneration;
    try {
      const state = asRecord(asRecord(await this.command({ type: "get_state" }, START_TIMEOUT_MS)).data);
      const next = piAfterAgentChange(this.catalog, this.selected, state, level);
      if (this.closed || this.reconcilingReset || generation !== this.optionGeneration || !next) return;
      ({ catalog: this.catalog, selected: this.selected } = next);
      this.publish();
    } catch {
      // The menu keeps its last state when the agent cannot be asked.
    }
  }

  /** Earlier choices go to Pi again when it starts; a value Pi no longer offers is skipped, never an error. */
  private async applySaved(): Promise<void> {
    const model = this.selected.model && this.catalog.models.find((m) => piModelKey(m) === this.selected.model);
    if (model) await this.command({ type: "set_model", provider: model.provider, modelId: model.id }, START_TIMEOUT_MS).catch(() => undefined);
    const levels = (model || this.catalog.models.find((m) => this.catalog.current && m.provider === this.catalog.current.provider && m.id === this.catalog.current.modelId))?.levels ?? [];
    if (this.selected.thinking && levels.includes(this.selected.thinking)) await this.command({ type: "set_thinking_level", level: this.selected.thinking }, START_TIMEOUT_MS).catch(() => undefined);
  }

  private publish(): void {
    this.optionState.replace(piOptionsFrom(this.catalog, this.selected, this.trustable), this.catalog.commands.map(({ name, description }) => ({ name, description })));
  }

  /** Model and thinking level apply at once; folder trust restarts Pi (it reads it only at start). */
  async setOption(optionId: string, value: string): Promise<{ restart?: boolean }> {
    if (this.textOnly && optionId === "trust") throw new ExternalAgentError("protocol", "Text-only participants cannot change folder trust.");
    if (optionId === "trust") {
      if (value !== "approve" && value !== "ignore") throw new ExternalAgentError("protocol", `${this.title} does not offer the folder trust ${value}.`);
      this.selected = { ...this.selected, trust: value };
      return { restart: true };
    }
    if (optionId === "model") {
      const slash = value.indexOf("/");
      const known = this.catalog.models.find((m) => piModelKey(m) === value);
      const provider = known?.provider ?? (slash > 0 ? value.slice(0, slash) : undefined);
      const modelId = known?.id ?? (slash > 0 ? value.slice(slash + 1) : undefined);
      if (!provider || !modelId) throw new ExternalAgentError("protocol", `Choose a Pi model as provider/model, for example ${this.catalog.models[0] ? piModelKey(this.catalog.models[0]) : "provider/model"}.`);
      const response = await this.command({ type: "set_model", provider, modelId }, START_TIMEOUT_MS);
      if (response.success !== true) throw new ExternalAgentError("agent_error", `${this.title}: ${text(response.error) ?? "The model was not accepted."}`);
      if (!known) this.catalog = { ...this.catalog, models: [...this.catalog.models, { provider, id: modelId, name: value, reasoning: false, levels: [] }] };
      this.selected = { ...this.selected, model: value };
      delete this.selected.thinking;
    } else if (optionId === "thinking") {
      const response = await this.command({ type: "set_thinking_level", level: value }, START_TIMEOUT_MS);
      if (response.success !== true) throw new ExternalAgentError("agent_error", `${this.title}: ${text(response.error) ?? "The thinking level was not accepted."}`);
      this.selected = { ...this.selected, thinking: value };
    } else {
      throw new ExternalAgentError("protocol", `${this.title} offers no option named ${optionId}.`);
    }
    this.publish();
    return {};
  }

  async forkSession(): Promise<{ sessionId: string; parentSessionId: string }> {
    return this.nativeSessions.fork();
  }

  async resetSession(): Promise<{ sessionId: string }> {
    const retained = { ...this.selected };
    this.optionGeneration += 1;
    this.reconcilingReset = true;
    try {
      const identity = await this.nativeSessions.reset();
      const state = await restorePiResetOptions(
        (body) => this.command(body, START_TIMEOUT_MS), retained, identity.sessionId, this.title);
      const next = piAfterAgentChange(this.catalog, retained, state, text(state.thinkingLevel));
      if (!next) throw new ExternalAgentError("protocol", "Pi did not report its model after reset.");
      ({ catalog: this.catalog, selected: this.selected } = next);
      this.sessionId = identity.sessionId;
      this.publish();
      return identity;
    } catch (error) {
      await this.close();
      throw error;
    } finally {
      this.reconcilingReset = false;
    }
  }

  private write(message: Record<string, unknown>): void {
    this.process.write(`${JSON.stringify(message)}\n`);
  }

  private command(body: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown>> {
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(id);
        reject(new ExternalAgentError("timeout", `${this.title} did not answer.`));
      }, timeoutMs);
      timer.unref?.();
      this.waiters.set(id, (response) => {
        clearTimeout(timer);
        resolve(response);
      });
      this.write({ id, ...body });
    });
  }

  async prompt(input: { prompt: ExternalAgentPromptBlock[]; handlers: ExternalAgentTurnHandlers; signal: AbortSignal }): Promise<ExternalAgentTurnResult> {
    if (this.active) throw new ExternalAgentError("protocol", "A prompt is already running for this task.");
    const finished = new Promise<ExternalAgentTurnResult | Error>((resolve) => {
      this.active = { handlers: input.handlers, controller: new AbortController(), done: resolve };
    });
    const active = this.active!;
    const cancel = () => {
      active.controller.abort();
      try {
        this.write({ id: randomUUID(), type: "abort" });
      } catch {
        // The input is closed already.
      }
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
      const message = piPromptFor(input.prompt.filter((b): b is { type: "text"; text: string } => b.type === "text").map((b) => b.text).join("\n"), this.catalog.commands);
      const images = input.prompt.flatMap((b) => (b.type === "image" ? [{ type: "image", data: b.data, mimeType: b.mimeType }] : []));
      const acknowledgement = this.command({ type: "prompt", message, ...(images.length > 0 ? { images } : {}) }, START_TIMEOUT_MS);
      const accepted = asRecord(await raceCancel(acknowledgement, input.signal, () => finished));
      if (input.signal.aborted) {
        await finished;
        return { stopReason: "cancelled" };
      }
      if (accepted.success !== true) {
        throw new ExternalAgentError("agent_error", `${this.title}: ${text(accepted.error) ?? "The prompt was not accepted."}`);
      }
      if (asRecord(accepted.data).disposition === "handled") return { stopReason: "end_turn" };
      const outcome = await finished;
      if (input.signal.aborted) return { stopReason: "cancelled" };
      if (outcome instanceof Error) throw outcome;
      return outcome;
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
    await this.process.stop();
    if (this.extensionDir) await rm(this.extensionDir, { recursive: true, force: true });
  }

  private onExit(exit: ExternalAgentExit): void {
    for (const resolve of this.waiters.values()) resolve({ success: false, error: "exited" });
    this.waiters.clear();
    if (this.active && !this.closed) {
      const tail = this.process.stderrTail(800);
      this.active.done(new ExternalAgentError("crashed", `${this.title} stopped unexpectedly (exit code ${exit.code ?? "unknown"}).${tail ? ` Its last output: ${tail}` : ""}`));
    }
  }

  /** Strict LF framing: Pi's JSON strings may hold U+2028, which a generic line reader would split. */
  private receive(chunk: string): void {
    this.buffer += chunk;
    let index: number;
    while ((index = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, index).replace(/\r$/u, "");
      this.buffer = this.buffer.slice(index + 1);
      if (!line.trim()) continue;
      try {
        this.onMessage(asRecord(JSON.parse(line)));
      } catch {
        // One malformed record must not end the session.
      }
    }
  }

  private onMessage(message: Record<string, unknown>): void {
    if (message.type === "response") {
      const waiter = this.waiters.get(String(message.id));
      if (waiter) {
        this.waiters.delete(String(message.id));
        waiter(message);
      }
      return;
    }
    if (message.type === "extension_ui_request") {
      void this.onExtensionRequest(message);
      return;
    }
    // The agent changed its own thinking level (for example through an extension command): Pi announces it, and Orvlet's menu
    // follows what Pi says. Pi does not announce a model change, so its state is read again (row 3095).
    if (message.type === "thinking_level_changed" && !this.reconcilingReset) {
      void this.syncFromAgent(text(message.level));
      return;
    }
    const active = this.active;
    if (!active) return;
    const emit = active.handlers.onUpdate.bind(active.handlers);
    switch (message.type) {
      case "message_update": {
        const event = asRecord(message.assistantMessageEvent);
        if (event.type === "text_delta" && text(event.delta)) emit({ type: "text", text: event.delta as string });
        else if (event.type === "thinking_delta" && text(event.delta)) emit({ type: "reasoning", text: event.delta as string });
        return;
      }
      case "message_end": {
        const body = asRecord(message.message);
        if (body.role === "assistant" && body.stopReason === "error") active.error = text(body.errorMessage) ?? "The model request failed.";
        return;
      }
      case "tool_execution_start": {
        const id = text(message.toolCallId);
        const tool = text(message.toolName);
        if (!id || !tool) return;
        const args = asRecord(message.args);
        const path = text(args.path) ?? text(args.file_path);
        const content: ExternalAgentToolCallState["content"] = [];
        if (kindOf(tool) === "edit" && path) {
          const next = text(args.content) ?? text(args.newText) ?? text(args.new_string);
          if (next !== undefined) content.push({ type: "diff", path, oldText: text(args.oldText) ?? text(args.old_string) ?? null, newText: next });
        }
        const call: ExternalAgentToolCallState = { id, title: titleOf(tool, args), kind: kindOf(tool), status: "in_progress", content, locations: path ? [{ path }] : [], rawInput: message.args };
        this.toolCalls.set(id, call);
        emit({ type: "tool_call", toolCall: call });
        return;
      }
      case "tool_execution_end": {
        const known = this.toolCalls.get(String(message.toolCallId));
        if (!known) return;
        const output = resultText(message.result);
        const next: ExternalAgentToolCallState = { ...known, status: message.isError === true ? "failed" : "completed", content: output ? [...known.content, { type: "text", text: output }] : known.content };
        this.toolCalls.set(next.id, next);
        emit({ type: "tool_call", toolCall: next });
        return;
      }
      case "agent_settled": {
        if (message.aborted === true) active.done({ stopReason: "cancelled" });
        else if (active.error) {
          active.done(
            /limit|quota|rate/iu.test(active.error)
              ? new ExternalAgentError("agent_error", `${this.title}: ${active.error}`)
              : /api key|log ?in|authenticat/iu.test(active.error)
                ? new ExternalAgentError("auth_required", `${this.title} needs you to sign in. Sign in with its own command line tool, then try again. Orvlet does not sign in for other agents. (${active.error})`)
                : new ExternalAgentError("agent_error", `${this.title}: ${active.error}`),
          );
        } else active.done({ stopReason: "end_turn" });
        return;
      }
      default:
        return;
    }
  }

  private async onExtensionRequest(request: Record<string, unknown>): Promise<void> {
    const id = text(request.id);
    if (!id) return;
    const respond = (body: Record<string, unknown>) => this.write({ type: "extension_ui_response", id, ...body });
    const method = text(request.method);
    if (method === "notify") {
      this.active?.handlers.onNotice(`${this.title}: ${text(request.message) ?? ""}`.trim());
      return;
    }
    if (method !== "confirm" && method !== "select" && method !== "input" && method !== "editor") return; // fire-and-forget methods
    let permission: { toolName?: string; input?: unknown } | undefined;
    if (method === "confirm") {
      try {
        const parsed = asRecord(JSON.parse(text(request.message) ?? ""));
        if (parsed.orvletPermission === true) permission = { toolName: text(parsed.toolName), input: parsed.input };
      } catch {
        permission = undefined;
      }
    }
    const active = this.active;
    if (!permission) {
      // A dialog an extension raised for the user: shown in the composer as one question (row 3115).
      const dialog = piDialogFor(request);
      if (!dialog || !active?.handlers.requestElicitation || active.controller.signal.aborted) {
        active?.handlers.onNotice(`${this.title} asked a question (${text(request.title) ?? method}) that Orvlet cannot show; it was declined.`);
        respond(method === "confirm" ? { confirmed: false } : { cancelled: true });
        return;
      }
      let answer: import("@orvlet/contracts").ExternalAgentElicitationAnswer;
      try {
        answer = await active.handlers.requestElicitation({ mode: "form", elicitationId: id, message: dialog.message, requestedSchema: dialog.schema }, active.controller.signal);
      } catch {
        answer = { action: "cancel" };
      }
      respond(piDialogResponse(dialog, active.controller.signal.aborted ? { action: "cancel" } : answer));
      return;
    }
    const tool = permission.toolName ?? "tool";
    const args = asRecord(permission.input);
    const toolCall: ExternalAgentToolCallState = {
      id,
      title: titleOf(tool, args),
      kind: kindOf(tool),
      status: "pending",
      content: [],
      locations: [],
      rawInput: permission.input,
    };
    if (!active || active.controller.signal.aborted) {
      respond({ confirmed: false });
      return;
    }
    let answer: import("@orvlet/contracts").ExternalAgentPermissionAnswer;
    try {
      answer = await active.handlers.requestPermission({ toolCall, hasAllowOnce: true }, active.controller.signal);
    } catch {
      answer = "cancelled";
    }
    respond({ confirmed: answer === "allow_once" && !active.controller.signal.aborted });
  }
}

export const piRpcDriver: NativeProtocolDriver = async (input) => {
  const session = new PiSession();
  await session.open(input);
  return session;
};
