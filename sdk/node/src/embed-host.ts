// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
//
// OrvletEmbedHost: the host application's authority over an untrusted embedded chat UI
// (specs/embedded-chat-ui.md). The host writes the policy; the embed can only call the declared
// methods, sees reduced updates and never receives an option that would persist a permission.
import { randomUUID } from "node:crypto";
import {
  OrvletAcpClient,
  type ApprovalHandler,
  type OrvletAcpClientOptions,
  type PermissionOption,
  type PermissionRequest,
  type PromptContent,
  type PromptResult,
  type SessionUpdate,
} from "./acp-client.js";
import {
  EMBED_PROTOCOL_VERSION,
  EmbedRequestError,
  expectNoParams,
  inputPreview,
  parseEmbedRequest,
  promptContent,
  reduceUpdate,
  stringParams,
  type EmbedAttachmentPolicy,
  type EmbedErrorCode,
  type EmbedEvent,
  type EmbedRequest,
  type EmbedResponse,
} from "./embed-protocol.js";
import { memoryEmbedSessionStore, type EmbedSessionStore } from "./embed-session-store.js";

export interface OrvletEmbedPolicy {
  cwd: string;
  workspaceIdentity?: string;
  agentProfile?: string;
  permissionProfile?: string;
  approvals: "host" | "embed" | "deny";
  attachments: false | EmbedAttachmentPolicy;
  sessions: "single" | "resume";
  cancel: boolean;
  showToolInput: boolean;
}

/** The part of `OrvletAcpClient` the embed host uses. */
export interface EmbedAgentClient {
  newSession(input: { cwd: string; agentProfile?: string; permissionProfile?: string }): Promise<{ sessionId: string }>;
  loadSession(sessionId: string, cwd: string, onUpdate?: (update: SessionUpdate) => void): Promise<void>;
  prompt(sessionId: string, input: readonly PromptContent[], onUpdate?: (update: SessionUpdate) => void): Promise<PromptResult>;
  cancel(sessionId: string): void;
  close?(): Promise<void>;
}

export interface OrvletEmbedHostOptions {
  policy: OrvletEmbedPolicy;
  store?: EmbedSessionStore;
  /** Decides approvals when `policy.approvals` is "host"; null denies. Without it, requests are denied. */
  hostApproval?: (request: PermissionRequest & { approvalId: string }) => string | null | Promise<string | null>;
  /** Called for every refused embed request, without its params. */
  onRejected?: (rejection: { method: string; code: EmbedErrorCode }) => void;
}

interface PendingApproval {
  sessionId: string;
  embedOptions: PermissionOption[];
  decide(optionId: string | null): void;
}

const EMBED_OPTION_KINDS = new Set(["allow_once", "reject_once"]);
const MAX_STAGED_HISTORY_EVENTS = 10_000;
const MAX_STAGED_HISTORY_BYTES = 8 * 1024 * 1024;

function estimateEventBytes(data: Record<string, unknown>): number {
  let bytes = 64;
  for (const value of Object.values(data)) {
    if (typeof value === "string") {
      bytes += value.length * 2;
    } else if (Array.isArray(value)) {
      for (const entry of value) {
        if (entry && typeof entry === "object") {
          for (const nested of Object.values(entry as Record<string, unknown>)) {
            if (typeof nested === "string") bytes += nested.length * 2;
          }
        }
      }
    }
  }
  return bytes;
}

export class OrvletEmbedHost {
  readonly policy: Readonly<OrvletEmbedPolicy>;
  readonly identity: string;
  private client?: EmbedAgentClient;
  private readonly store: EmbedSessionStore;
  private readonly listeners = new Set<(event: EmbedEvent) => void>();
  private readonly pending = new Map<string, PendingApproval>();
  private sessionId?: string;
  private running = false;
  private switching = false;

  constructor(private readonly options: OrvletEmbedHostOptions) {
    if (!options.policy.cwd.startsWith("/")) throw new Error("The embed policy needs an absolute cwd.");
    this.policy = Object.freeze({ ...options.policy });
    this.identity = options.policy.workspaceIdentity?.trim() || options.policy.cwd;
    this.store = options.store ?? memoryEmbedSessionStore();
  }

  /** Starts `orvlet acp` with this host's approval handler and attaches it. */
  static async start(options: OrvletEmbedHostOptions & { acp?: Omit<OrvletAcpClientOptions, "approvalHandler"> }): Promise<OrvletEmbedHost> {
    const host = new OrvletEmbedHost(options);
    host.attach(await OrvletAcpClient.start({ ...options.acp, approvalHandler: host.approvalHandler }));
    return host;
  }

  /** Attaches the agent client; build it with `approvalHandler` from this host. */
  attach(client: EmbedAgentClient): void {
    this.client = client;
  }

  /** Embed events (the host relays them to its frame). Returns the unsubscribe function. */
  subscribe(listener: (event: EmbedEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  get currentSessionId(): string | undefined {
    return this.sessionId;
  }

  async close(): Promise<void> {
    for (const approval of this.pending.values()) approval.decide(null);
    this.pending.clear();
    await this.client?.close?.();
  }

  /** Handles one message from the embed. Never throws; refusals are responses. */
  async handle(message: unknown): Promise<EmbedResponse> {
    let request: EmbedRequest | undefined;
    try {
      request = parseEmbedRequest(message);
      return { id: request.id, ok: true, result: await this.dispatch(request) };
    } catch (error) {
      const code: EmbedErrorCode = error instanceof EmbedRequestError ? error.code : "failed";
      const text = error instanceof EmbedRequestError ? error.message : "The request failed.";
      this.options.onRejected?.({ method: request?.method ?? "(invalid)", code });
      return { id: request?.id ?? null, ok: false, error: { code, message: text } };
    }
  }

  /** The approval handler to give `OrvletAcpClient.start`. */
  readonly approvalHandler: ApprovalHandler = (request) => this.approve(request);

  private emit(event: EmbedEvent["event"], data: Record<string, unknown>): void {
    for (const listener of this.listeners) {
      try {
        listener({ event, data });
      } catch {
        // A failing listener does not stop the others.
      }
    }
  }

  private agent(): EmbedAgentClient {
    if (!this.client) throw new EmbedRequestError("failed", "The agent is not connected.");
    return this.client;
  }

  private async dispatch(request: EmbedRequest): Promise<unknown> {
    switch (request.method) {
      case "hello":
        expectNoParams(request);
        return {
          protocol: EMBED_PROTOCOL_VERSION,
          capabilities: {
            approvals: this.policy.approvals,
            attachments: this.policy.attachments ? { ...this.policy.attachments } : false,
            sessions: this.policy.sessions,
            cancel: this.policy.cancel,
          },
          sessionId: this.sessionId ?? null,
          running: this.running,
        };
      case "session.new":
        expectNoParams(request);
        return this.newSession();
      case "session.list":
        expectNoParams(request);
        this.requireResume();
        return { sessions: (await this.ownRecords()).map(({ sessionId, title, updatedAt }) => ({ sessionId, title, updatedAt })) };
      case "session.resume":
        return this.resume(stringParams(request, ["sessionId"]).sessionId);
      case "prompt":
        return this.prompt(request);
      case "cancel":
        expectNoParams(request);
        if (!this.policy.cancel) throw new EmbedRequestError("not_permitted", "This host does not allow cancelling from the embed.");
        if (!this.sessionId || !this.running) throw new EmbedRequestError("no_session", "No turn is running.");
        this.agent().cancel(this.sessionId);
        return { cancelling: true };
      case "approval.answer":
        return this.answer(stringParams(request, ["approvalId", "optionId"]));
      default:
        throw new EmbedRequestError("undeclared", "This method is not available to the embed.");
    }
  }

  private requireResume(): void {
    if (this.policy.sessions !== "resume") throw new EmbedRequestError("not_permitted", "This host does not allow reopening sessions.");
  }

  private async ownRecords() {
    return (await this.store.list()).filter((record) => record.workspaceIdentity === this.identity);
  }

  private async exclusive<T>(work: () => Promise<T>): Promise<T> {
    if (this.running || this.switching) throw new EmbedRequestError("busy", "A turn or session change is in progress.");
    this.switching = true;
    try {
      return await work();
    } finally {
      this.switching = false;
    }
  }

  private newSession() {
    return this.exclusive(async () => {
      const { sessionId } = await this.agent().newSession({
        cwd: this.policy.cwd,
        ...(this.policy.agentProfile ? { agentProfile: this.policy.agentProfile } : {}),
        ...(this.policy.permissionProfile ? { permissionProfile: this.policy.permissionProfile } : {}),
      });
      const now = new Date().toISOString();
      await this.store.put({ sessionId, cwd: this.policy.cwd, workspaceIdentity: this.identity, createdAt: now, updatedAt: now });
      this.sessionId = sessionId;
      this.emit("session", { sessionId, resumed: false });
      return { sessionId };
    });
  }

  private resume(sessionId: string) {
    this.requireResume();
    return this.exclusive(async () => {
      const record = (await this.ownRecords()).find((entry) => entry.sessionId === sessionId);
      if (!record) throw new EmbedRequestError("not_found", "No stored session with that id belongs to this host.");
      const staged: Array<{ data: Record<string, unknown>; bytes: number }> = [];
      let stagedBytes = 0;
      let stagedHead = 0;
      await this.agent().loadSession(sessionId, record.cwd, (update) => {
        const reduced = reduceUpdate(update, this.policy.showToolInput);
        if (!reduced) return;
        const bytes = estimateEventBytes(reduced);
        staged.push({ data: reduced, bytes });
        stagedBytes += bytes;
        while (
          staged.length - stagedHead > MAX_STAGED_HISTORY_EVENTS ||
          (stagedBytes > MAX_STAGED_HISTORY_BYTES && staged.length - stagedHead > 1)
        ) {
          stagedBytes -= staged[stagedHead]!.bytes;
          stagedHead += 1;
        }
      });
      this.sessionId = sessionId;
      this.emit("session", { sessionId, resumed: true });
      for (let index = stagedHead; index < staged.length; index += 1) {
        this.emit("history", staged[index]!.data);
      }
      return { sessionId };
    });
  }

  private async prompt(request: EmbedRequest) {
    if (!this.sessionId) throw new EmbedRequestError("no_session", "Start or resume a session first.");
    const content = promptContent(request, this.policy.attachments);
    if (this.running || this.switching) throw new EmbedRequestError("busy", "A turn is already running.");
    const sessionId = this.sessionId;
    this.running = true;
    const firstText = content.find((block) => block.type === "text");
    void this.agent()
      .prompt(sessionId, content, (update) => {
        const reduced = reduceUpdate(update, this.policy.showToolInput);
        if (reduced) this.emit("update", reduced);
      })
      .then(
        (result) => this.endTurn(sessionId, result.stopReason, firstText?.type === "text" ? firstText.text : undefined),
        () => {
          this.emit("error", { message: "The turn failed." });
          return this.endTurn(sessionId, "error");
        },
      );
    return { accepted: true };
  }

  private async endTurn(sessionId: string, stopReason: string, firstText?: string): Promise<void> {
    try {
      const record = (await this.ownRecords()).find((entry) => entry.sessionId === sessionId);
      if (record) {
        await this.store.put({ ...record, title: record.title ?? (firstText ? firstText.slice(0, 80) : undefined), updatedAt: new Date().toISOString() });
      }
    } catch {
      // The store is the host's; a failed update does not end the conversation.
    } finally {
      this.running = false;
      this.emit("turn_end", { stopReason });
    }
  }

  private answer({ approvalId, optionId }: Record<string, string>) {
    if (this.policy.approvals !== "embed") throw new EmbedRequestError("not_permitted", "Approvals are decided by the host.");
    const approval = this.pending.get(approvalId!);
    if (!approval || approval.sessionId !== this.sessionId) throw new EmbedRequestError("not_pending", "That approval is not pending.");
    if (!approval.embedOptions.some((option) => option.optionId === optionId)) {
      throw new EmbedRequestError("not_permitted", "That option was not offered to the embed.");
    }
    approval.decide(optionId!);
    return { answered: true };
  }

  private async approve(request: PermissionRequest): Promise<string | null> {
    if (request.sessionId !== this.sessionId || this.policy.approvals === "deny") {
      this.emit("approval_resolved", { toolCallId: request.toolCallId, outcome: "denied", decidedBy: "policy" });
      return null;
    }
    const approvalId = randomUUID();
    const embedOptions = this.policy.approvals === "embed" ? request.options.filter((option) => EMBED_OPTION_KINDS.has(option.kind)) : [];
    let decide!: (optionId: string | null) => void;
    const decision = new Promise<string | null>((resolve) => (decide = resolve));
    let settled = false;
    const settle = (optionId: string | null, outcome: string) => {
      if (settled) return;
      settled = true;
      this.pending.delete(approvalId);
      const kind = optionId ? request.options.find((option) => option.optionId === optionId)?.kind : undefined;
      this.emit("approval_resolved", { approvalId, toolCallId: request.toolCallId, outcome, ...(kind ? { optionKind: kind } : {}) });
      decide(optionId);
    };
    this.pending.set(approvalId, { sessionId: request.sessionId, embedOptions, decide: (optionId) => settle(optionId, optionId ? "selected" : "denied") });
    request.signal.addEventListener("abort", () => settle(null, "withdrawn"), { once: true });
    const input = this.policy.showToolInput ? inputPreview(request.rawInput) : undefined;
    this.emit("approval", {
      approvalId,
      toolCallId: request.toolCallId,
      title: request.title,
      ...(request.kind ? { toolKind: request.kind } : {}),
      ...(input ? { input } : {}),
      decidedBy: this.policy.approvals,
      options: embedOptions.map(({ optionId, name, kind }) => ({ optionId, name, kind })),
    });
    if (this.policy.approvals === "host") {
      void Promise.resolve()
        .then(() => this.options.hostApproval?.({ ...request, approvalId }) ?? null)
        .then(
          (optionId) => {
            const valid = optionId && request.options.some((option) => option.optionId === optionId) ? optionId : null;
            settle(valid, valid ? "selected" : "denied");
          },
          () => settle(null, "denied"),
        );
    }
    if (request.signal.aborted) settle(null, "withdrawn");
    return decision;
  }
}
