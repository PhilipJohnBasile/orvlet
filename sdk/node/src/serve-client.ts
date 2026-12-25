// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
//
// OrvletServeClient: the HTTP API of a running `orvlet serve` (loopback, or through an SSH tunnel).
// Every call carries a device token; calls that change a run carry that run's signed grant.

/** A message's lifecycle (specs/sdk-host-control.md, row 1768). */
export type ServeMessageState = "queued" | "started" | "completed" | "cancelled" | "discarded" | "refused";

export interface ServeRun {
  id: string;
  agentId: string;
  cwd: string;
  mode: string;
  status: "starting" | "running" | "idle" | "closed" | "failed";
  sessionId?: string;
  owner: { deviceId: string; name: string };
  pendingApprovals: Array<{ approvalId: string; title: string; options: Array<{ optionId: string; name: string; kind: string }> }>;
  queuedMessages: number;
  /** Ids of the messages waiting for a turn, in order. */
  queuedMessageIds?: string[];
  lastStopReason?: string;
  /** Why the last turn ended (row 1785): completed, interrupted, max_turns, budget_exhausted, ... */
  lastTerminalReason?: string;
  error?: string;
}

export interface ServeEvent {
  seq: number;
  type: string;
  at: string;
  data: Record<string, unknown>;
}

/** Options of {@link OrvletServeClient.send}. */
export interface ServeSendOptions {
  /** Your id for the message; unique in the run. A unique id is made when absent. */
  messageId?: string;
  /** `steer` joins the running turn; the default `queue` gives the message a turn of its own, in order. */
  mode?: "queue" | "steer";
  /** Consecutive queued messages that allow it are answered by one turn. */
  merge?: boolean;
}

export class OrvletServeError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "OrvletServeError";
  }
}

export class OrvletServeClient {
  private readonly url: string;

  constructor(private readonly options: { url: string; token: string }) {
    this.url = options.url.replace(/\/+$/u, "");
  }

  private async call<T>(method: string, path: string, body?: unknown, grant?: string): Promise<T> {
    const response = await fetch(`${this.url}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.options.token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(grant ? { "x-orvlet-run-grant": grant } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const data = (await response.json().catch(() => ({}))) as { error?: { code: string; message: string } };
    if (!response.ok) throw new OrvletServeError(response.status, data.error?.code ?? "unknown", data.error?.message ?? response.statusText);
    return data as T;
  }

  health(): Promise<{ ok: boolean; version: string }> {
    return this.call("GET", "/v1/health");
  }

  async agents(): Promise<Array<{ id: string; name: string; description: string }>> {
    return (await this.call<{ agents: Array<{ id: string; name: string; description: string }> }>("GET", "/v1/agents")).agents;
  }

  /** Starts a run; keep the grant to change the run later. */
  startRun(agentId: string, input: { prompt: string; cwd?: string; mode?: "build" | "edit" | "plan"; environment?: string; sessionId?: string }): Promise<{ run: ServeRun; grant: string }> {
    return this.call("POST", `/v1/agents/${encodeURIComponent(agentId)}/run`, input);
  }

  async runs(): Promise<ServeRun[]> {
    return (await this.call<{ runs: ServeRun[] }>("GET", "/v1/runs")).runs;
  }

  async run(runId: string): Promise<ServeRun> {
    return (await this.call<{ run: ServeRun }>("GET", `/v1/runs/${encodeURIComponent(runId)}`)).run;
  }

  /** Replayed and live events (server-sent events) until the signal aborts or the run ends. */
  async *events(runId: string, options: { after?: number; signal?: AbortSignal; reinit?: boolean } = {}): AsyncGenerator<ServeEvent> {
    const response = await fetch(`${this.url}/v1/runs/${encodeURIComponent(runId)}/events?after=${options.after ?? 0}${options.reinit ? "&reinit=1" : ""}`, {
      headers: { authorization: `Bearer ${this.options.token}`, accept: "text/event-stream" },
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (!response.ok || !response.body) throw new OrvletServeError(response.status, "stream", `Cannot follow run ${runId}.`);
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      buffer += decoder.decode(chunk, { stream: true });
      let index: number;
      while ((index = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        const data = block
          .split("\n")
          .filter((line) => line.startsWith("data: "))
          .map((line) => line.slice(6))
          .join("\n");
        if (!data) continue;
        const event = JSON.parse(data) as ServeEvent;
        yield event;
        if (event.type === "status" && (event.data.status === "closed" || event.data.status === "failed")) return;
      }
    }
  }

  /**
   * Sends a message. Its lifecycle (queued, started, completed, cancelled, discarded, refused)
   * arrives as `message_state` events; the answer names the id and the state it is in now.
   */
  send(runId: string, text: string, grant: string, options: ServeSendOptions = {}): Promise<{ accepted: boolean; messageId: string; state: ServeMessageState; run: ServeRun }> {
    return this.call("POST", `/v1/runs/${encodeURIComponent(runId)}/messages`, { text, ...options }, grant);
  }

  /** Cancels a message that is still queued; a started or finished message answers a conflict. */
  cancelMessage(runId: string, messageId: string, grant: string): Promise<{ messageId: string; state: ServeMessageState; run: ServeRun }> {
    return this.call("DELETE", `/v1/runs/${encodeURIComponent(runId)}/messages/${encodeURIComponent(messageId)}`, undefined, grant);
  }

  /**
   * A stream of a run's events that survives a dropped connection: it can be suspended and resumed
   * without ending the run, continues after the last sequence number it saw, reports truncated
   * history, and after a resume asks the server to deliver pending approvals again.
   */
  stream(runId: string, options: { after?: number; retryMs?: number } = {}): OrvletServeStream {
    return new OrvletServeStream(this, runId, options);
  }

  /** Answers a pending approval with one of its options, or null to deny. */
  approve(runId: string, approvalId: string, optionId: string | null, grant: string): Promise<unknown> {
    return this.call("POST", `/v1/runs/${encodeURIComponent(runId)}/approvals/${encodeURIComponent(approvalId)}`, { optionId }, grant);
  }

  /** Interrupts the running turn. Queued messages run next unless `cancelQueued` is true. */
  cancel(runId: string, grant: string, options: { cancelQueued?: boolean } = {}): Promise<unknown> {
    return this.call("POST", `/v1/runs/${encodeURIComponent(runId)}/cancel`, options.cancelQueued ? { cancelQueued: true } : {}, grant);
  }

  close(runId: string, grant: string): Promise<{ run: ServeRun }> {
    return this.call("DELETE", `/v1/runs/${encodeURIComponent(runId)}`, undefined, grant);
  }
}

/**
 * A resumable view of a run's events (ledger row 1824, specs/sdk-host-control.md). Iterate it with
 * `for await`; `suspend()` closes the connection without ending the run and `resume()` continues
 * after the last sequence number seen. A resumed connection is re-initialized: the server sends the
 * run state and every approval that is still pending again (`approval_requested` with
 * `redelivered: true`), and a `history_truncated` event says when events were dropped from the
 * server's log in the meantime.
 */
export class OrvletServeStream implements AsyncIterable<ServeEvent> {
  private last: number;
  private suspended = false;
  private stopped = false;
  private finished = false;
  private connection: AbortController | undefined;
  private wake: (() => void) | undefined;
  private readonly retryMs: number;

  constructor(
    private readonly client: OrvletServeClient,
    private readonly runId: string,
    options: { after?: number; retryMs?: number },
  ) {
    this.last = options.after ?? 0;
    this.retryMs = options.retryMs ?? 1000;
  }

  /** The newest sequence number delivered; a new stream with `after` set to it continues from here. */
  get lastSeq(): number {
    return this.last;
  }

  get isSuspended(): boolean {
    return this.suspended;
  }

  /** Closes the connection but keeps the position; the run goes on. */
  suspend(): void {
    this.suspended = true;
    this.connection?.abort();
  }

  /** Reconnects after the last sequence number seen, re-initialized. */
  resume(): void {
    this.suspended = false;
    this.wake?.();
  }

  /** Ends the iteration; the run goes on. */
  stop(): void {
    this.stopped = true;
    this.connection?.abort();
    this.wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<ServeEvent> {
    let reconnecting = false;
    while (!this.stopped && !this.finished) {
      if (this.suspended) {
        await new Promise<void>((resolve) => (this.wake = resolve));
        this.wake = undefined;
        continue;
      }
      const connection = new AbortController();
      this.connection = connection;
      try {
        for await (const event of this.client.events(this.runId, { after: this.last, reinit: reconnecting, signal: connection.signal })) {
          // Notices carry the newest sequence number; only real progress moves the position.
          if (event.seq > this.last) this.last = event.seq;
          yield event;
          if (event.type === "status" && (event.data.status === "closed" || event.data.status === "failed")) this.finished = true;
        }
      } catch (error) {
        if (this.stopped) return;
        if (!connection.signal.aborted && error instanceof OrvletServeError) throw error;
      }
      reconnecting = true;
      if (!this.suspended && !this.finished && !this.stopped) await new Promise((resolve) => setTimeout(resolve, this.retryMs));
    }
  }
}
