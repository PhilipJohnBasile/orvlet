import { VSBuffer } from "./buffer.js";
import { CancellationToken, Event, Emitter, type IDisposable } from "./foundation.js";
import { BufferReader, BufferWriter, deserialize, serialize } from "./serialization.js";
import type { IMessagePassingProtocol } from "./protocol.js";
import {
  type IChannel,
  type IChannelClient,
  type IHandler,
  type IRawResponse,
  type IRpcSerializedError,
  RPC_ERROR_PASSTHROUGH_KEYS,
  RequestType,
  ResponseType,
} from "./channels.shared.js";

function deserializeRpcError(payload: IRpcSerializedError): Error & Record<string, unknown> {
  const error = new Error(payload.message) as Error & Record<string, unknown>;
  error.name = payload.name;
  if (payload.stack) {
    error.stack = payload.stack.join("\n");
  }
  for (const key of RPC_ERROR_PASSTHROUGH_KEYS) {
    const value = payload[key];
    if (value !== undefined) {
      error[key] = value;
    }
  }
  return error;
}

enum State {
  Uninitialized,
  Idle,
}

export class ChannelClient implements IChannelClient, IDisposable {
  private state = State.Uninitialized;
  private isDisposed = false;
  private disposeReason: Error | null = null;
  private activeRequests = new Set<IDisposable>();
  private handlers = new Map<number, IHandler>();
  // Promise requests and event listeners share handlers, but only the former needs to reject when the connection ends.
  // Keep a separate reject map so that dispose events don't interfere with RPC requests.
  private pendingRejections = new Map<number, (error: Error) => void>();
  private lastRequestId = 0;
  private protocolListener: IDisposable | null;
  private protocolCloseListener: IDisposable | null;

  private readonly _onDidInitialize = new Emitter<void>();
  readonly onDidInitialize = this._onDidInitialize.event;

  constructor(private protocol: IMessagePassingProtocol) {
    this.protocolListener = this.protocol.onMessage((msg) => this.onBuffer(msg));
    this.protocolCloseListener =
      this.protocol.onClose?.(() => {
        const error = new Error("ChannelClient disposed: transport closed");
        error.name = "ConnectionClosed";
        this.dispose(error);
      }) ?? null;
  }

  getChannel<T extends IChannel>(channelName: string): T {
    return {
      call: (command: string, arg?: any, cancellationToken?: CancellationToken) => {
        if (this.isDisposed) {
          return Promise.reject(this.disposeReason ?? new Error("ChannelClient is disposed"));
        }
        return this.requestPromise(channelName, command, arg, cancellationToken);
      },
      listen: (event: string, arg?: any) => {
        if (this.isDisposed) {
          return Event.None;
        }
        return this.requestEvent(channelName, event, arg);
      },
    } as T;
  }

  private requestPromise(
    channelName: string,
    name: string,
    arg?: any,
    cancellationToken = CancellationToken.None,
  ): Promise<any> {
    const id = this.lastRequestId++;

    if (cancellationToken.isCancellationRequested) {
      return Promise.reject(new Error("Cancelled"));
    }

    let disposable: IDisposable | undefined;
    const result = new Promise<any>((resolve, reject) => {
      this.pendingRejections.set(id, reject);
      const doRequest = () => {
        // dispose/cancel may happen before initialization; the rejected value can no longer be used
        // The request is sent on a new connection, or the transmission is aborted.
        if (this.isDisposed || !this.pendingRejections.has(id)) {
          return;
        }

        const handler: IHandler = (response) => {
          switch (response.type) {
            case ResponseType.PromiseSuccess:
              this.handlers.delete(id);
              this.pendingRejections.delete(id);
              resolve(response.data);
              return;
            case ResponseType.PromiseError: {
              this.handlers.delete(id);
              this.pendingRejections.delete(id);
              reject(deserializeRpcError(response.data));
              return;
            }
            case ResponseType.PromiseErrorObj:
              this.handlers.delete(id);
              this.pendingRejections.delete(id);
              reject(response.data);
              return;
          }
        };

        this.handlers.set(id, handler);
        this.sendRequest(RequestType.Promise, id, channelName, name, arg);
      };

      if (this.state === State.Idle) {
        doRequest();
      } else {
        this.whenInitialized().then(doRequest);
      }

      disposable = cancellationToken.onCancellationRequested(() => {
        if (!this.pendingRejections.has(id)) {
          return;
        }
        this.sendCancelOrDispose(RequestType.PromiseCancel, id);
        this.handlers.delete(id);
        this.pendingRejections.delete(id);
        reject(new Error("Cancelled"));
      });
      this.activeRequests.add(disposable);
    });

    return result.finally(() => {
      disposable?.dispose();
      if (disposable) {
        this.activeRequests.delete(disposable);
      }
    });
  }

  private requestEvent(channelName: string, name: string, arg?: any): Event<any> {
    const id = this.lastRequestId++;
    const emitter = new Emitter<any>({
      onWillAddFirstListener: () => {
        if (this.isDisposed) {
          return;
        }
        this.activeRequests.add(emitter);
        const doRequest = () => {
          if (this.isDisposed || !this.activeRequests.has(emitter)) {
            return;
          }
          this.sendRequest(RequestType.EventListen, id, channelName, name, arg);
        };

        if (this.state === State.Idle) {
          doRequest();
        } else {
          this.whenInitialized().then(doRequest);
        }
      },
      onDidRemoveLastListener: () => {
        this.activeRequests.delete(emitter);
        if (!this.isDisposed) {
          this.sendCancelOrDispose(RequestType.EventDispose, id);
        }
        this.handlers.delete(id);
      },
    });

    this.handlers.set(id, (response) => {
      if (response.type === ResponseType.EventFire) {
        emitter.fire(response.data);
      } else if (response.type === ResponseType.EventError) {
        // Subscription failures terminate the listener cleanly instead of feeding an error payload
        // into the normal event stream or retaining a dead subscription entry.
        this.handlers.delete(id);
        this.activeRequests.delete(emitter);
        emitter.dispose();
        console.error(
          `RPC event subscription failed: ${channelName}.${name}`,
          deserializeRpcError(response.data),
        );
      }
    });

    return emitter.event;
  }

  private sendRequest(
    type: RequestType,
    id: number,
    channelName: string,
    name: string,
    arg?: any,
  ): void {
    const writer = new BufferWriter();
    serialize(writer, [type, id, channelName, name]);
    serialize(writer, arg);
    try {
      this.protocol.send(writer.buffer);
    } catch {
      /* noop */
    }
  }

  private sendCancelOrDispose(
    type: RequestType.PromiseCancel | RequestType.EventDispose,
    id: number,
  ): void {
    const writer = new BufferWriter();
    serialize(writer, [type, id]);
    serialize(writer, undefined);
    try {
      this.protocol.send(writer.buffer);
    } catch {
      /* noop */
    }
  }

  private onBuffer(message: VSBuffer): void {
    // Protocols deliver complete storage they never mutate, detach or recycle after delivery.
    // Only binary response bodies may borrow it; headers and ordinary reads remain isolated.
    // On bidirectional transports a sibling ChannelServer shares this protocol, so request frames
    // arrive here too; decode only the header first and deserialize the body only for response types.
    const reader = new BufferReader(message, { borrowBinaryPayloads: true });
    const header = deserialize({ read: (bytes) => reader.read(bytes) });
    const type = header[0] as ResponseType;

    switch (type) {
      case ResponseType.Initialize:
        this.onResponse({ type: ResponseType.Initialize });
        return;
      case ResponseType.PromiseSuccess:
      case ResponseType.PromiseError:
      case ResponseType.EventFire:
      case ResponseType.EventError:
      case ResponseType.PromiseErrorObj:
        this.onResponse({
          type,
          id: header[1],
          data: deserialize(reader),
        } as IRawResponse);
        return;
    }
  }

  private onResponse(response: IRawResponse): void {
    if (response.type === ResponseType.Initialize) {
      this.state = State.Idle;
      this._onDidInitialize.fire();
      return;
    }

    this.handlers.get(response.id)?.(response);
  }

  private whenInitialized(): Promise<void> {
    if (this.state === State.Idle) {
      return Promise.resolve();
    }
    return Event.toPromise(this.onDidInitialize);
  }

  dispose(reason?: Error): void {
    if (this.isDisposed) {
      return;
    }
    this.isDisposed = true;
    this.protocolListener?.dispose();
    this.protocolListener = null;
    this.protocolCloseListener?.dispose();
    this.protocolCloseListener = null;

    const rejection = reason ?? new Error("ChannelClient disposed");
    if (!reason) {
      rejection.name = "ConnectionClosed";
    }
    this.disposeReason = rejection;
    // When the transmission is finished, every request waiting for initialization of the Promise must already be sent
    // fail-closed. Otherwise the top in-flight promise will permanently occupy the workspace key.
    for (const [id, reject] of this.pendingRejections) {
      this.pendingRejections.delete(id);
      this.handlers.delete(id);
      reject(rejection);
    }
    for (const disposable of this.activeRequests) {
      disposable.dispose();
    }
    this.activeRequests.clear();
    this.handlers.clear();
    this.pendingRejections.clear();
    this._onDidInitialize.dispose();
  }
}
