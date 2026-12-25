// One run of `orvlet serve`: its ACP session, event log, queued messages and pending approvals
// (specs/headless-server.md). The run is the single owner of this state; the API only sends it
// commands. Messages are delivered one turn at a time, in the order they were accepted.
import { randomBytes } from "node:crypto";
import type { AcpCommand } from "./acp-process.js";
import { AcpSessionClient, type AcpPermissionAnswer, type AcpPermissionRequest } from "./acp-session.js";
import { ServeApiError } from "./errors.js";
import { resumeNotices } from "./serve-run-notices.js";
import type { MessageState, PendingApprovalView, RunStatus, RunSummary, ServeEvent, ServeEventType } from "./run-types.js";

const MAX_EVENTS = 5_000;
const MAX_EVENT_DATA_CHARS = 32_000;
const MAX_QUEUED_MESSAGES = 50;
/** Message ids and states a run remembers (oldest finished ones are forgotten first). */
const MAX_TRACKED_MESSAGES = 1_000;
const MESSAGE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

/** How a host sends a message (specs/sdk-host-control.md, row 1768). */
export interface SendOptions {
  /** The host's id for the message; a unique id is made when absent. */
  messageId?: string;
  /** `queue` (default): a turn of its own, in order. `steer`: joins the running turn (starts one when none runs). */
  mode?: "queue" | "steer";
  /** Queued messages that follow each other and all allow it are answered by one turn. */
  merge?: boolean;
}

interface QueuedMessage {
  id: string;
  text: string;
  merge: boolean;
}

export interface ServeRunInit {
  id: string;
  agentId: string;
  cwd: string;
  mode: "build" | "edit" | "plan";
  environment?: string;
  owner: { deviceId: string; name: string };
  version: string;
}

export interface ServeRunLaunch {
  command: AcpCommand;
  agentProfile?: string;
  permissionProfile?: string;
  resumeSessionId?: string;
  /** Runs before the session opens (an environment's setup script). */
  setup?: () => Promise<{ code: number; output: string }>;
}

type Listener = (event: ServeEvent) => void;

interface PendingApproval extends PendingApprovalView {
  resolve(answer: AcpPermissionAnswer): void;
}

function bounded(data: Record<string, unknown>): Record<string, unknown> {
  const text = JSON.stringify(data);
  if (text.length <= MAX_EVENT_DATA_CHARS) return data;
  return { truncated: true, preview: text.slice(0, MAX_EVENT_DATA_CHARS) };
}

export class ServeRun {
  status: RunStatus = "starting";
  sessionId: string | undefined;
  readonly createdAt = new Date().toISOString();
  updatedAt = this.createdAt;
  private readonly events: ServeEvent[] = [];
  private nextSeq = 1;
  private readonly listeners = new Set<Listener>();
  private readonly queue: QueuedMessage[] = [];
  /** The state of every message the run accepted or refused, by id. */
  private readonly messages = new Map<string, MessageState>();
  /** The ids the running turn answers, and its id once the agent reported it. */
  private turn: { messageIds: string[]; turnId?: string; firstReplySent: boolean } | undefined;
  private readonly approvals = new Map<string, PendingApproval>();
  private client: AcpSessionClient | undefined;
  private prompting = false;
  private closing = false;
  private lastStopReason: string | undefined;
  private lastTerminalReason: string | undefined;
  private error: string | undefined;
  private shuttingDown = false;

  constructor(readonly init: ServeRunInit) {}

  get id(): string {
    return this.init.id;
  }

  get live(): boolean {
    return this.status !== "closed" && this.status !== "failed";
  }

  summary(): RunSummary {
    return {
      id: this.id,
      agentId: this.init.agentId,
      cwd: this.init.cwd,
      mode: this.init.mode,
      ...(this.init.environment ? { environment: this.init.environment } : {}),
      status: this.status,
      ...(this.sessionId ? { sessionId: this.sessionId } : {}),
      owner: this.init.owner,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
      queuedMessages: this.queue.length,
      queuedMessageIds: this.queue.map((message) => message.id),
      pendingApprovals: [...this.approvals.values()].map(({ resolve: _resolve, ...view }) => view),
      ...(this.lastStopReason ? { lastStopReason: this.lastStopReason } : {}),
      ...(this.lastTerminalReason ? { lastTerminalReason: this.lastTerminalReason } : {}),
      ...(this.error ? { error: this.error } : {}),
    };
  }

  eventsAfter(after: number): ServeEvent[] {
    return this.events.filter((event) => event.seq > after);
  }

  /** The sequence number of the oldest event still kept; 0 while nothing was dropped (row 1824). */
  get firstRetainedSeq(): number {
    return this.events[0]?.seq ?? this.nextSeq;
  }

  /** The sequence number of the newest event (0 before the first). */
  get lastSeq(): number {
    return this.nextSeq - 1;
  }

  /**
   * What a client that resumes its stream sees besides the events after `after` (row 1824): a
   * notice when events it never saw have been dropped from the log, and, when it re-initializes, the
   * run's state and every approval that is still waiting, delivered again. These are not log
   * entries: they carry the newest sequence number and are shown to that client only.
   */
  resumeNotices(after: number, reinit: boolean): ServeEvent[] {
    return resumeNotices({
      after,
      reinit,
      first: this.firstRetainedSeq,
      last: this.lastSeq,
      state: {
        status: this.status,
        ...(this.sessionId ? { sessionId: this.sessionId } : {}),
        queuedMessageIds: this.queue.map((message) => message.id),
        runningMessageIds: this.turn?.messageIds ?? [],
      },
      approvals: this.approvals.values(),
    });
  }

  /** The state of a message this run accepted or refused. */
  messageState(messageId: string): MessageState | undefined {
    return this.messages.get(messageId);
  }

  /** From now on the run accepts no new messages (the server is stopping). */
  beginShutdown(): void {
    this.shuttingDown = true;
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(type: ServeEventType, data: Record<string, unknown> = {}): void {
    const event: ServeEvent = { seq: this.nextSeq++, type, at: new Date().toISOString(), data: bounded(data) };
    this.events.push(event);
    if (this.events.length > MAX_EVENTS) this.events.splice(0, this.events.length - MAX_EVENTS);
    this.updatedAt = event.at;
    for (const listener of this.listeners) listener(event);
  }

  private setStatus(status: RunStatus): void {
    if (this.status === status) return;
    this.status = status;
    this.emit("status", { status });
  }

  /** Opens the session and queues the first prompt; failures end the run as `failed`. */
  async start(launch: ServeRunLaunch, firstPrompt: string): Promise<void> {
    this.emit("status", { status: "starting" });
    const first: QueuedMessage = { id: this.newMessageId(), text: firstPrompt, merge: false };
    this.queue.push(first);
    this.setMessageState(first.id, "queued");
    try {
      if (launch.setup) {
        const setup = await launch.setup();
        this.emit("setup_output", { exitCode: setup.code, output: setup.output.slice(-20_000) });
        if (setup.code !== 0) throw new Error(`The environment setup script exited with ${setup.code}.`);
      }
      this.client = await AcpSessionClient.open(
        launch.command,
        {
          cwd: this.init.cwd,
          clientName: "orvlet serve",
          version: this.init.version,
          ...(launch.agentProfile ? { agentProfile: launch.agentProfile } : {}),
          ...(launch.permissionProfile ? { permissionProfile: launch.permissionProfile } : {}),
          ...(launch.resumeSessionId ? { resumeSessionId: launch.resumeSessionId } : {}),
        },
        {
          update: (update) => this.onUpdate(update),
          turnStarted: (turnId) => this.onTurnStarted(turnId),
          permission: (request, signal) => this.onPermission(request, signal),
          exit: () => this.onExit(),
        },
      );
      this.sessionId = this.client.sessionId;
      this.emit("session_info", { sessionId: this.sessionId });
      if (this.init.mode !== "build" && this.client.currentModeId !== this.init.mode) await this.client.setMode(this.init.mode);
      if (this.closing) return;
      // Straight to running with the first prompt; `idle` means a turn has ended.
      this.deliver();
      if (!this.prompting) this.setStatus("idle");
    } catch (error) {
      this.fail(error instanceof Error ? error.message : String(error));
      await this.client?.close().catch(() => undefined);
    }
  }

  /**
   * Accepts a message (specs/sdk-host-control.md, row 1768). Every message reports lifecycle states
   * through `message_state` events: queued, started, completed, cancelled, discarded or refused.
   */
  send(text: string, options: SendOptions = {}): { messageId: string; state: MessageState } {
    const messageId = options.messageId ?? this.newMessageId();
    if (!MESSAGE_ID.test(messageId)) throw new ServeApiError("invalid_params", "messageId must be 1 to 128 letters, digits, dots, colons, dashes or underscores.");
    if (this.messages.has(messageId)) throw new ServeApiError("conflict", `The message id ${messageId} is already used in this run.`);
    const refuse = (error: ServeApiError): never => {
      this.setMessageState(messageId, "refused", { reason: error.code });
      throw error;
    };
    if (this.shuttingDown) refuse(new ServeApiError("shutting_down", "The server is stopping and accepts no new messages."));
    if (!this.live || this.closing) refuse(new ServeApiError("conflict", `The run is ${this.status}.`));
    if (options.mode === "steer" && this.prompting && this.client && this.turn) {
      this.steerRunningTurn(messageId, text);
      return { messageId, state: "started" };
    }
    if (this.queue.length >= MAX_QUEUED_MESSAGES) refuse(new ServeApiError("conflict", "Too many queued messages."));
    this.queue.push({ id: messageId, text, merge: options.merge === true });
    this.setMessageState(messageId, "queued");
    if (this.status === "idle") this.deliver();
    return { messageId, state: this.messages.get(messageId) ?? "queued" };
  }

  /** Cancels a message that has not started; a started or finished message cannot be cancelled this way. */
  cancelMessage(messageId: string): { messageId: string; state: MessageState } {
    const state = this.messages.get(messageId);
    if (state === undefined) throw new ServeApiError("not_found", `No message ${messageId} in this run.`);
    const index = this.queue.findIndex((message) => message.id === messageId);
    if (state !== "queued" || index < 0)
      throw new ServeApiError("conflict", `The message ${messageId} is ${state} and can no longer be cancelled while queued.`);
    this.queue.splice(index, 1);
    this.setMessageState(messageId, "cancelled", { reason: "cancelled_by_host" });
    return { messageId, state: "cancelled" };
  }

  answer(approvalId: string, optionId: string | null): void {
    const approval = this.approvals.get(approvalId);
    if (!approval) throw new ServeApiError("not_found", `No pending approval ${approvalId}.`);
    if (optionId !== null && !approval.options.some((option) => option.optionId === optionId))
      throw new ServeApiError("invalid_params", `Unknown option ${optionId}.`);
    approval.resolve(optionId === null ? "cancelled" : { optionId });
  }

  /**
   * Interrupts the running turn. Queued messages stay queued and run next; with `cancelQueued` they
   * are cancelled too (row 1768).
   */
  cancel(options: { cancelQueued?: boolean } = {}): void {
    if (options.cancelQueued === true) {
      for (const message of this.queue.splice(0)) this.setMessageState(message.id, "cancelled", { reason: "cancelled_by_host" });
    }
    if (!this.client || !this.prompting) return;
    this.client.cancel();
  }

  async close(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    this.discardQueued("run_closed");
    for (const approval of this.approvals.values()) approval.resolve("cancelled");
    await this.client?.close().catch(() => undefined);
    if (this.status !== "failed") this.setStatus("closed");
  }

  private deliver(): void {
    if (this.prompting || !this.client || this.closing) return;
    const first = this.queue.shift();
    if (first === undefined) return;
    // Queued messages that all allow it are answered by one turn.
    const taken = [first];
    while (taken[taken.length - 1]!.merge && this.queue[0]?.merge) taken.push(this.queue.shift()!);
    const text = taken.map((message) => message.text).join("\n\n");
    const ids = taken.map((message) => message.id);
    this.prompting = true;
    this.turn = { messageIds: ids, firstReplySent: false };
    this.emit("user_message", { text, messageIds: ids });
    this.setStatus("running");
    for (const id of ids) this.setMessageState(id, "started");
    const client = this.client;
    void client
      .promptDetailed(text, ids.length === 1 ? ids[0] : undefined)
      .then(
        ({ stopReason, summary }) => {
          this.lastStopReason = stopReason;
          this.lastTerminalReason = summary.terminalReason;
          const interrupted = stopReason === "cancelled";
          for (const id of ids) this.setMessageState(id, interrupted ? "cancelled" : "completed", interrupted ? { reason: "interrupted" } : {});
          this.emit("turn_end", {
            stopReason,
            ...(summary.terminalReason ? { terminalReason: summary.terminalReason } : {}),
            ...(summary.turnId ? { turnId: summary.turnId } : {}),
            ...(summary.usage ? { usage: summary.usage } : {}),
            ...(summary.timings ? { timings: summary.timings } : {}),
            ...(summary.partial ? { partial: true } : {}),
            answeredMessageIds: this.turn?.messageIds ?? ids,
            queuedRemaining: this.queue.length,
          });
        },
        (error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          const data = (error as { data?: { terminalReason?: unknown } }).data;
          const terminalReason = typeof data?.terminalReason === "string" ? data.terminalReason : "api_error";
          this.lastStopReason = "error";
          this.lastTerminalReason = terminalReason;
          for (const id of this.turn?.messageIds ?? ids) this.setMessageState(id, "cancelled", { reason: "turn_failed" });
          this.emit("turn_end", {
            stopReason: "error",
            error: message,
            terminalReason,
            answeredMessageIds: this.turn?.messageIds ?? ids,
            queuedRemaining: this.queue.length,
          });
        },
      )
      .finally(() => {
        this.prompting = false;
        this.turn = undefined;
        if (!this.live || this.closing) return;
        this.setStatus("idle");
        this.deliver();
      });
  }

  /** Joins a message to the running turn; with no turn to join it queues like any other message. */
  private steerRunningTurn(messageId: string, text: string): void {
    const turn = this.turn;
    if (!turn || !this.client) return;
    this.setMessageState(messageId, "started", { steered: true });
    turn.messageIds.push(messageId);
    this.emit("user_message", { text, messageIds: [messageId], steered: true });
    void this.client.steer(text, turn.turnId).catch((error: unknown) => {
      // The turn ended before the input could join it: the message is refused, not lost silently.
      const index = turn.messageIds.indexOf(messageId);
      if (index >= 0) turn.messageIds.splice(index, 1);
      this.setMessageState(messageId, "refused", { reason: error instanceof Error ? error.message : "steer_failed" });
    });
  }

  private onTurnStarted(turnId: string): void {
    if (!this.turn) return;
    this.turn.turnId = turnId;
    this.emit("turn_started", { turnId, messageIds: [...this.turn.messageIds] });
  }

  private newMessageId(): string {
    return `msg_${randomBytes(9).toString("base64url")}`;
  }

  /** Records a message's state and tells the stream; the log keeps the last states only. */
  private setMessageState(messageId: string, state: MessageState, extra: Record<string, unknown> = {}): void {
    this.messages.set(messageId, state);
    if (this.messages.size > MAX_TRACKED_MESSAGES) {
      for (const [id, known] of this.messages) {
        if (this.messages.size <= MAX_TRACKED_MESSAGES) break;
        if (known !== "queued" && known !== "started") this.messages.delete(id);
      }
    }
    this.emit("message_state", {
      messageId,
      state,
      ...(this.turn?.turnId && state !== "queued" ? { turnId: this.turn.turnId } : {}),
      ...extra,
    });
  }

  private discardQueued(reason: string): void {
    for (const message of this.queue.splice(0)) this.setMessageState(message.id, "discarded", { reason });
  }

  private onUpdate(update: Record<string, unknown>): void {
    const kind = String(update.sessionUpdate ?? "");
    const { sessionUpdate: _kind, ...data } = update;
    switch (kind) {
      case "agent_message_chunk":
      case "agent_thought_chunk": {
        const content = update.content as { text?: unknown } | undefined;
        // The first reply of a turn names every user message the turn answers (row 1768).
        const answers = this.turn && !this.turn.firstReplySent && kind === "agent_message_chunk" ? { answers: [...this.turn.messageIds] } : {};
        if (answers.answers) this.turn!.firstReplySent = true;
        this.emit(kind, { text: typeof content?.text === "string" ? content.text : "", ...answers });
        return;
      }
      case "tool_call":
      case "tool_call_update":
      case "plan":
        this.emit(kind, data);
        return;
      case "session_info_update":
        this.emit("session_info", data);
        return;
      default:
        return;
    }
  }

  private onPermission(request: AcpPermissionRequest, signal: AbortSignal): Promise<AcpPermissionAnswer> {
    const approvalId = randomBytes(9).toString("base64url");
    return new Promise<AcpPermissionAnswer>((resolve) => {
      const finish = (answer: AcpPermissionAnswer) => {
        if (!this.approvals.delete(approvalId)) return;
        signal.removeEventListener("abort", onAbort);
        this.emit("approval_resolved", {
          approvalId,
          outcome: answer === "cancelled" ? "cancelled" : "selected",
          ...(answer === "cancelled" ? {} : { optionId: answer.optionId }),
        });
        resolve(answer);
      };
      const onAbort = () => finish("cancelled");
      const view: PendingApprovalView = {
        approvalId,
        toolCallId: request.toolCallId,
        title: request.title,
        ...(request.kind ? { kind: request.kind } : {}),
        ...(request.rawInput !== undefined ? { rawInput: request.rawInput } : {}),
        options: request.options,
        requestedAt: new Date().toISOString(),
      };
      this.approvals.set(approvalId, { ...view, resolve: finish });
      this.emit("approval_requested", { ...view });
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  private onExit(): void {
    for (const approval of this.approvals.values()) approval.resolve("cancelled");
    if (!this.closing && this.live) this.fail("The agent process ended.");
  }

  private fail(message: string): void {
    this.discardQueued("run_failed");
    this.error = message;
    this.emit("error", { message });
    this.setStatus("failed");
  }
}
