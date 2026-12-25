import type {
  OrvletProtocolError,
  OrvletProtocolMessage,
  OrvletProtocolNotification,
  OrvletProtocolRequest,
  OrvletProtocolRequestId,
  OrvletProtocolResponse,
} from "@orvlet/shared";
import { orvletProtocolMessageSchema, orvletProtocolMethods } from "@orvlet/shared";
import { V4_METHODS } from "@orvlet/shared/orvlet-protocol-v4";
import type { Logger } from "@orvlet/contracts";

type OrvletProtocolOutgoingMessage =
  | OrvletProtocolError
  | OrvletProtocolNotification
  | OrvletProtocolRequest
  | OrvletProtocolResponse;

type OrvletProtocolMessageHandler = (
  message: OrvletProtocolMessage,
) => Promise<OrvletProtocolOutgoingMessage | undefined>;

const PROTOCOL_EOF_DRAIN_MS = 100;

interface OrvletProtocolNdjsonConnectionOptions {
  signal?: AbortSignal;
  clearPostResponseMessages?: () => void;
  handleMessage: OrvletProtocolMessageHandler;
  input: NodeJS.ReadableStream;
  logger?: Logger;
  onTransportClosed?: (error: Error) => void;
  output: NodeJS.WritableStream;
  takePostResponseMessages?: (
    requestId: OrvletProtocolRequestId,
  ) => readonly OrvletProtocolOutgoingMessage[];
  takePostResponseBatch?: (requestId: OrvletProtocolRequestId) => {
    readonly messages: readonly OrvletProtocolOutgoingMessage[];
    commit(): boolean;
  } | null;
}

export class OrvletProtocolNdjsonConnection {
  private buffer = "";
  private processing: Promise<void> = Promise.resolve();
  private lastQueuedMessageStarted: Promise<void> = Promise.resolve();
  private readonly closedPromise: Promise<void>;
  private resolveClosed!: () => void;
  private rejectClosed!: (error: Error) => void;
  private terminal = false;
  private transportCloseNotified = false;
  private draining = false;
  private drainTimer?: ReturnType<typeof setTimeout>;

  constructor(private readonly options: OrvletProtocolNdjsonConnectionOptions) {
    this.closedPromise = new Promise((resolve, reject) => {
      this.resolveClosed = resolve;
      this.rejectClosed = reject;
    });
  }

  start(): void {
    this.options.input.on("data", this.onData);
    this.options.input.once("end", this.onClose);
    this.options.input.once("close", this.onClose);
    this.options.input.on("error", this.onError);
    this.options.output.on("error", this.onError);
    this.options.signal?.addEventListener("abort", this.onAbort, { once: true });
    if (this.options.signal?.aborted) this.onAbort();
  }

  waitForClose(): Promise<void> {
    return this.closedPromise;
  }

  send(message: OrvletProtocolOutgoingMessage): void {
    if (this.terminal) return;
    try {
      this.options.output.write(`${JSON.stringify(message)}\n`);
    } catch (error) {
      this.onError(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private readonly onData = (chunk: Buffer | string): void => {
    if (this.terminal || this.draining) return;
    this.buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    let newlineIndex = this.buffer.indexOf("\n");
    while (newlineIndex >= 0) {
      const line = this.buffer.slice(0, newlineIndex).trim();
      this.buffer = this.buffer.slice(newlineIndex + 1);
      if (line.length > 0) {
        this.dispatchLine(line);
      }
      newlineIndex = this.buffer.indexOf("\n");
    }
  };

  private readonly onClose = (): void => {
    if (this.terminal || this.draining) return;
    const trailing = this.buffer.trim();
    if (trailing.length > 0) {
      this.dispatchLine(trailing);
      this.buffer = "";
    }
    this.draining = true;
    this.notifyTransportClosed(new Error("Orvlet Protocol client connection closed"));
    // EOF Keep a short request half closed, but hanged handler The process cannot be kept permanent.
    this.drainTimer = setTimeout(() => this.finish(), PROTOCOL_EOF_DRAIN_MS);
    void this.processing.then(
      () => this.finish(),
      (error: Error) => this.fail(error),
    );
  };

  private readonly onAbort = (): void => {
    this.notifyTransportClosed(new Error("Orvlet Protocol runtime stopping"));
    this.finish();
  };

  private readonly onError = (error: Error): void => {
    this.notifyTransportClosed(error);
    this.fail(error);
  };

  private notifyTransportClosed(error: Error): void {
    if (this.transportCloseNotified) return;
    this.transportCloseNotified = true;
    this.options.onTransportClosed?.(error);
  }

  private finish(): void {
    if (this.terminal) return;
    this.terminal = true;
    this.detachInput();
    this.options.clearPostResponseMessages?.();
    this.resolveClosed();
  }

  private fail(error: Error): void {
    if (this.terminal) return;
    this.terminal = true;
    this.notifyTransportClosed(error);
    this.detachInput();
    this.options.clearPostResponseMessages?.();
    this.rejectClosed(error);
  }

  private detachInput(): void {
    if (this.drainTimer) clearTimeout(this.drainTimer);
    this.options.input.off("data", this.onData);
    this.options.input.off("end", this.onClose);
    this.options.input.off("close", this.onClose);
    this.options.signal?.removeEventListener("abort", this.onAbort);
    // error listener Keep until the flow itself ends, absorption has been put into the event cycle delayed stream error.
  }

  private dispatchLine(line: string): void {
    if (this.terminal) return;
    const message = this.decodeLine(line);
    if (!message) {
      return;
    }
    if ("id" in message && ("result" in message || "error" in message)) {
      // Registers reverse requests before awaiting pending responses to avoid deadlocks.
      void this.handleMessage(message).catch((error: unknown) => {
        this.fail(error instanceof Error ? error : new Error(String(error)));
      });
      return;
    }
    if (this.isImmediateControlRequest(message)) {
      void this.handleMessage(message).catch((error: unknown) => {
        this.fail(error instanceof Error ? error : new Error(String(error)));
      });
      return;
    }
    if (this.shouldBypassProcessingQueue(message)) {
      // Legacy session/stop waits until every earlier request has entered its handler (and created its
      // abort controller), so it cannot overtake the turn it is meant to stop.
      void this.lastQueuedMessageStarted
        .then(() => this.handleMessage(message))
        .catch((error: unknown) => {
          this.fail(error instanceof Error ? error : new Error(String(error)));
        });
      return;
    }
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    this.lastQueuedMessageStarted = started;
    this.processing = this.processing
      .then(async () => {
        const handling = this.handleMessage(message);
        markStarted();
        await handling;
      })
      .catch((error: unknown) => {
        markStarted();
        this.fail(error instanceof Error ? error : new Error(String(error)));
      });
  }

  private decodeLine(line: string): OrvletProtocolMessage | null {
    let decoded: unknown;
    try {
      decoded = JSON.parse(line);
    } catch (error) {
      this.options.logger?.warn("Orvlet Protocol JSON parse failed", {
        error: error instanceof Error ? error.message : String(error),
        event: "orvlet_protocol.parse.failed",
        module: "bootstrap.orvlet_protocol",
        status: "failed",
      });
      this.sendError("parse-error", -32700, "Parse error");
      return null;
    }

    const parsed = orvletProtocolMessageSchema.safeParse(decoded);
    if (!parsed.success) {
      this.sendError("invalid-message", -32600, "Invalid Orvlet Protocol message", {
        issues: parsed.error.issues,
      });
      return null;
    }

    return parsed.data;
  }

  private shouldBypassProcessingQueue(message: OrvletProtocolMessage): boolean {
    // Legacy session/stop must reach the server while a model request occupies the queue, so its
    // AbortSignal reaches the real model request. Ordinary requests stay in the queue.
    // Room turns (specs/model-rooms.md) are self-contained and long: they start in order but run
    // alongside other requests, so a room never holds the project's task requests, and the
    // speakers of a live room can generate at the same time.
    return (
      "id" in message &&
      "method" in message &&
      (message.method === orvletProtocolMethods.sessionStop ||
        message.method === orvletProtocolMethods.workspaceRoomTurn)
    );
  }

  /**
   * The v4 `stop` command (the desktop's Stop, specs/stop.md) and `workspace/cancelGenerateText` are
   * dispatched as soon as they arrive. They must not wait for earlier requests to finish or even to
   * start: one of them may be waiting for a busy local model server, and ordinary requests queued
   * behind it would hold the cancel until the Host's request timeout. Stop names the execution it
   * ends (`expectedForegroundExecutionId`), so it cannot end work the user has not seen, and it still
   * passes through the CommandInbox session gate. A text cancel that arrives before its request has
   * started is remembered by the server (bounded, expiring) and applied when the request starts.
   */
  private isImmediateControlRequest(message: OrvletProtocolMessage): boolean {
    if (!("id" in message) || !("method" in message)) return false;
    if (message.method === orvletProtocolMethods.workspaceCancelGenerateText) return true;
    // A room turn waits for this answer (specs/model-rooms.md, "Tools"); queued behind the turn it
    // would never arrive.
    if (message.method === orvletProtocolMethods.workspaceRoomTurnApproval) return true;
    return (
      message.method === V4_METHODS.command &&
      typeof message.params === "object" &&
      message.params !== null &&
      (message.params as { type?: unknown }).type === "stop"
    );
  }

  private async handleMessage(message: OrvletProtocolMessage): Promise<void> {
    if (this.terminal) return;
    const response = await this.options.handleMessage(message);
    if (response) {
      // Time of determination: first one time take current request of outbox, Continue to write response
      // and notification. Prohibited queueMicrotask/setTimeout or to the bottom of the package.
      const postResponseBatch =
        "id" in response && ("result" in response || "error" in response)
          ? (this.options.takePostResponseBatch?.(response.id) ?? {
              messages: this.options.takePostResponseMessages?.(response.id) ?? [],
              commit: () => true,
            })
          : { messages: [], commit: () => true };
      // output EPIPE It may happen subscribe handler during the journey. fail() has been cleaned
      // At that time outbox, But late handler Possible new construction request entry; here first take dispose precisely,
      // terminal No time to write response/initial, avoid close After citing the leak or continuing to write the bad stream.
      if (this.terminal) return;
      this.send(response);
      for (const postResponseMessage of postResponseBatch.messages) {
        this.send(postResponseMessage);
      }
      // Handles outbox backpressure and stream write errors.
      if (!this.terminal) postResponseBatch.commit();
    }
  }

  private sendError(id: string, code: number, message: string, data?: unknown): void {
    this.send({
      error: {
        code,
        data,
        message,
      },
      id,
    });
  }
}
