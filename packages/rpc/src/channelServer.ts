import { VSBuffer } from "./buffer.js";
import { type IDisposable, CancellationTokenSource, toDisposable } from "./foundation.js";
import { BufferReader, BufferWriter, deserialize, serialize } from "./serialization.js";
import type { IMessagePassingProtocol } from "./protocol.js";
import {
  type IChannelServer,
  type IRawResponse,
  type IRpcSerializedError,
  type IServerChannel,
  RequestType,
  ResponseType,
  serializeRpcError,
} from "./channels.shared.js";

interface PendingChannelRequestBase<TType extends RequestType.Promise | RequestType.EventListen> {
  type: TType;
  id: number;
  channelName: string;
  name: string;
  arg: any;
}

type PendingPromiseRequest = PendingChannelRequestBase<RequestType.Promise>;
type PendingEventListenRequest = PendingChannelRequestBase<RequestType.EventListen>;
type PendingChannelRequest = PendingPromiseRequest | PendingEventListenRequest;
type PendingRequestState = "pending" | "dispatched" | "timed_out" | "cancelled" | "disposed";

interface PendingRequestEntry {
  readonly request: PendingChannelRequest;
  readonly timer: ReturnType<typeof setTimeout>;
  state: PendingRequestState;
}

export class ChannelServer<TContext = string> implements IChannelServer<TContext>, IDisposable {
  private channels = new Map<string, IServerChannel<TContext>>();
  private activeRequests = new Map<number, IDisposable>();
  private pendingRequestsByChannel = new Map<string, Set<PendingRequestEntry>>();
  private pendingRequestsById = new Map<number, PendingRequestEntry>();
  private flushTimers = new Set<ReturnType<typeof setTimeout>>();
  private protocolListener: IDisposable | null;
  private isDisposed = false;

  constructor(
    private protocol: IMessagePassingProtocol,
    private ctx: TContext,
    private timeoutDelay = 1000,
    private deferInit = false,
  ) {
    this.protocolListener = this.protocol.onMessage((msg) => this.onRawMessage(msg));
    if (!this.deferInit) {
      this.sendResponse({ type: ResponseType.Initialize });
    }
  }

  ready(): void {
    if (this.isDisposed) {
      return;
    }
    this.sendResponse({ type: ResponseType.Initialize });
  }

  registerChannel(channelName: string, channel: IServerChannel<TContext>): void {
    if (this.isDisposed) {
      return;
    }
    this.channels.set(channelName, channel);
    const timer = setTimeout(() => {
      this.flushTimers.delete(timer);
      this.flushPendingRequests(channelName);
    }, 0);
    this.flushTimers.add(timer);
  }

  private sendResponse(response: IRawResponse): void {
    switch (response.type) {
      case ResponseType.Initialize:
        this.send([response.type]);
        return;
      case ResponseType.PromiseSuccess:
      case ResponseType.PromiseError:
      case ResponseType.EventFire:
      case ResponseType.EventError:
      case ResponseType.PromiseErrorObj:
        this.send([response.type, response.id], response.data);
        return;
    }
  }

  private send(header: any, body: any = undefined): void {
    const writer = new BufferWriter();
    serialize(writer, header);
    serialize(writer, body);
    try {
      this.protocol.send(writer.buffer);
    } catch {
      /* noop */
    }
  }

  private onRawMessage(message: VSBuffer): void {
    if (this.isDisposed) {
      return;
    }
    // On bidirectional transports a sibling ChannelClient shares this protocol, so response frames
    // arrive here too. Decode only the header first and deserialize the body only for request types.
    const reader = new BufferReader(message);
    const header = deserialize(reader);
    const type = header[0] as RequestType;

    switch (type) {
      case RequestType.Promise:
        this.onPromise({
          type,
          id: header[1],
          channelName: header[2],
          name: header[3],
          arg: deserialize(reader),
        });
        return;
      case RequestType.EventListen:
        this.onEventListen({
          type,
          id: header[1],
          channelName: header[2],
          name: header[3],
          arg: deserialize(reader),
        });
        return;
      case RequestType.PromiseCancel:
      case RequestType.EventDispose:
        this.cancelOrDisposeRequest(header[1]);
        return;
    }
  }

  private onPromise(request: PendingPromiseRequest): void {
    if (this.isDisposed) return;
    const channel = this.channels.get(request.channelName);
    if (!channel) {
      this.collectPendingRequest(request);
      return;
    }

    const cts = new CancellationTokenSource();
    let promise: Promise<any>;

    try {
      promise = channel.call(this.ctx, request.name, request.arg, cts.token);
    } catch (error) {
      promise = Promise.reject(error);
    }

    const disposable = toDisposable(() => {
      cts.cancel();
      cts.dispose();
    });
    this.activeRequests.set(request.id, disposable);

    promise
      .then(
        (data) => {
          if (this.isDisposed) {
            return;
          }
          this.sendResponse({
            id: request.id,
            data,
            type: ResponseType.PromiseSuccess,
          });
        },
        (error) => {
          if (this.isDisposed) {
            return;
          }
          if (error instanceof Error) {
            this.sendResponse({
              id: request.id,
              data: serializeRpcError(error),
              type: ResponseType.PromiseError,
            });
            return;
          }

          this.sendResponse({
            id: request.id,
            data: error,
            type: ResponseType.PromiseErrorObj,
          });
        },
      )
      .finally(() => {
        if (this.activeRequests.get(request.id) === disposable) {
          this.activeRequests.delete(request.id);
        }
        cts.dispose();
      });
  }

  private onEventListen(request: PendingEventListenRequest): void {
    if (this.isDisposed) return;
    const channel = this.channels.get(request.channelName);
    if (!channel) {
      this.collectPendingRequest(request);
      return;
    }

    this.disposeActiveRequest(request.id);

    let disposable: IDisposable | undefined;
    let disposedEarly = false;
    const pendingDisposable = toDisposable(() => {
      disposedEarly = true;
      disposable?.dispose();
    });
    this.activeRequests.set(request.id, pendingDisposable);

    try {
      const event = channel.listen(this.ctx, request.name, request.arg);
      if (typeof event !== "function") {
        throw new TypeError(
          `Channel '${request.channelName}' event '${request.name}' is not subscribable`,
        );
      }
      disposable = event((data) => {
        if (this.isDisposed) {
          return;
        }
        this.sendResponse({
          id: request.id,
          data,
          type: ResponseType.EventFire,
        });
      });
      if (disposedEarly || this.isDisposed) {
        try {
          disposable?.dispose();
        } catch {
          /* noop */
        }
        this.activeRequests.delete(request.id);
        return;
      }
      if (!disposable || typeof disposable.dispose !== "function") {
        throw new TypeError(
          `Channel '${request.channelName}' event '${request.name}' did not return a disposable`,
        );
      }
      this.activeRequests.set(request.id, disposable);
    } catch (error) {
      // Late subscriptions against ended resources (such as closed terminals) may throw
      // synchronously; release any partially-acquired listener/disposable and return structured
      // EventError details instead of crashing the Host event loop.
      this.activeRequests.delete(request.id);
      try {
        disposable?.dispose();
      } catch {
        /* noop */
      }
      if (this.isDisposed) {
        return;
      }
      const serialized = serializeRpcError(error);
      try {
        this.sendResponse({
          id: request.id,
          type: ResponseType.EventError,
          data: serialized,
        });
      } catch {
        this.sendResponse({
          id: request.id,
          type: ResponseType.EventError,
          data: {
            name: serialized.name,
            message: serialized.message,
            ...(serialized.stack ? { stack: serialized.stack } : {}),
          },
        });
      }
    }
  }

  private cancelOrDisposeRequest(id: number): void {
    const pending = this.pendingRequestsById.get(id);
    if (pending) {
      this.removePendingEntry(pending, "cancelled");
    }
    this.disposeActiveRequest(id);
  }

  private disposeActiveRequest(id: number): void {
    const disposable = this.activeRequests.get(id);
    if (!disposable) {
      return;
    }
    this.activeRequests.delete(id);
    try {
      disposable.dispose();
    } catch {
      /* noop */
    }
  }

  private removePendingEntry(
    entry: PendingRequestEntry,
    nextState: Exclude<PendingRequestState, "pending">,
  ): boolean {
    if (entry.state !== "pending") {
      return false;
    }
    entry.state = nextState;
    clearTimeout(entry.timer);
    if (this.pendingRequestsById.get(entry.request.id) === entry) {
      this.pendingRequestsById.delete(entry.request.id);
    }
    const channelQueue = this.pendingRequestsByChannel.get(entry.request.channelName);
    if (channelQueue) {
      channelQueue.delete(entry);
      if (channelQueue.size === 0) {
        this.pendingRequestsByChannel.delete(entry.request.channelName);
      }
    }
    return true;
  }

  private collectPendingRequest(request: PendingChannelRequest): void {
    if (this.isDisposed) {
      return;
    }
    const existing = this.pendingRequestsById.get(request.id);
    if (existing) {
      this.removePendingEntry(existing, "cancelled");
    }

    const entry: PendingRequestEntry = {
      request,
      state: "pending",
      timer: setTimeout(() => {
        if (!this.removePendingEntry(entry, "timed_out")) {
          return;
        }
        console.error(`Unknown channel: ${request.channelName}`);
        const timeoutError: IRpcSerializedError = {
          name: "Unknown channel",
          message: `Channel name '${request.channelName}' timed out after ${this.timeoutDelay}ms`,
          stack: undefined,
        };
        if (request.type === RequestType.Promise) {
          this.sendResponse({
            id: request.id,
            data: timeoutError,
            type: ResponseType.PromiseError,
          });
          return;
        }
        if (request.type === RequestType.EventListen) {
          this.sendResponse({
            id: request.id,
            data: timeoutError,
            type: ResponseType.EventError,
          });
        }
      }, this.timeoutDelay),
    };

    let channelQueue = this.pendingRequestsByChannel.get(request.channelName);
    if (!channelQueue) {
      channelQueue = new Set();
      this.pendingRequestsByChannel.set(request.channelName, channelQueue);
    }
    channelQueue.add(entry);
    this.pendingRequestsById.set(request.id, entry);
  }

  private flushPendingRequests(channelName: string): void {
    if (this.isDisposed) {
      return;
    }
    const queue = this.pendingRequestsByChannel.get(channelName);
    if (!queue || queue.size === 0) {
      return;
    }

    for (const entry of [...queue]) {
      if (this.isDisposed) {
        return;
      }
      if (!this.removePendingEntry(entry, "dispatched")) {
        continue;
      }
      switch (entry.request.type) {
        case RequestType.Promise:
          this.onPromise(entry.request);
          break;
        case RequestType.EventListen:
          this.onEventListen(entry.request);
          break;
      }
    }
  }

  dispose(): void {
    if (this.isDisposed) {
      return;
    }
    this.isDisposed = true;
    this.protocolListener?.dispose();
    this.protocolListener = null;

    for (const timer of this.flushTimers) {
      clearTimeout(timer);
    }
    this.flushTimers.clear();

    for (const entry of [...this.pendingRequestsById.values()]) {
      this.removePendingEntry(entry, "disposed");
    }
    this.pendingRequestsById.clear();
    this.pendingRequestsByChannel.clear();

    const active = [...this.activeRequests.values()];
    this.activeRequests.clear();
    for (const disposable of active) {
      try {
        disposable.dispose();
      } catch {
        /* noop */
      }
    }
  }
}
