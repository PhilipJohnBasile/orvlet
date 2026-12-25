import {
  Emitter,
  VSBuffer,
  SocketProtocol,
  ChannelClient,
  type IMessagePassingProtocol,
  type ISocket,
} from "@orvlet/rpc";
import type { IServiceAccessor } from "@orvlet/services";
import { RemoteServiceAccess } from "./remoteServiceAccess.js";

export interface WebSocketConnectionCloseEvent {
  code: number;
  reason: string;
  wasClean: boolean;
}

export interface WebSocketConnectionOptions {
  onClose?: (event: WebSocketConnectionCloseEvent) => void;
  onOpenSocket?: (socket: WebSocket) => void;
}

export interface WebSocketServiceConnection {
  services: IServiceAccessor;
  dispose: (reason?: Error) => void;
}

const WS_OPEN_READY_STATE = 1;
const WS_CONNECTING_READY_STATE = 0;

function createConnectionClosedError(message: string): Error {
  const error = new Error(message);
  error.name = "ConnectionClosed";
  return error;
}

function formatCloseReasonError(event: WebSocketConnectionCloseEvent): Error {
  const detail = event.reason ? `${event.reason} (${event.code})` : `code ${event.code}`;
  return createConnectionClosedError(`WebSocket connection closed: ${detail}`);
}

function wrapBrowserWebSocket(ws: WebSocket): { socket: ISocket; detach: () => void } {
  const onData = new Emitter<VSBuffer>();
  const onClose = new Emitter<void>();
  const onEnd = new Emitter<void>();
  let closed = false;
  let disposed = false;

  const emitClose = () => {
    if (closed) {
      return;
    }
    closed = true;
    onClose.fire();
    onEnd.fire();
  };

  const handleMessage = (e: MessageEvent) => {
    if (closed || disposed) {
      return;
    }
    if (e.data instanceof ArrayBuffer) {
      onData.fire(VSBuffer.wrap(new Uint8Array(e.data)));
    } else if (ArrayBuffer.isView(e.data)) {
      onData.fire(
        VSBuffer.wrap(new Uint8Array(e.data.buffer, e.data.byteOffset, e.data.byteLength)),
      );
    }
  };
  const handleClose = () => {
    emitClose();
  };
  const handleError = () => {
    emitClose();
  };

  ws.binaryType = "arraybuffer";
  ws.addEventListener("message", handleMessage);
  ws.addEventListener("close", handleClose);
  ws.addEventListener("error", handleError);

  const openReadyState = typeof ws.OPEN === "number" ? ws.OPEN : WS_OPEN_READY_STATE;
  const connectingReadyState =
    typeof ws.CONNECTING === "number" ? ws.CONNECTING : WS_CONNECTING_READY_STATE;

  const closeSocket = () => {
    if (ws.readyState === openReadyState || ws.readyState === connectingReadyState) {
      try {
        ws.close();
      } catch {
        /* noop */
      }
    }
  };

  const detach = () => {
    if (disposed) {
      return;
    }
    disposed = true;
    closed = true;
    ws.removeEventListener("message", handleMessage);
    ws.removeEventListener("close", handleClose);
    ws.removeEventListener("error", handleError);
    onData.dispose();
    onClose.dispose();
    onEnd.dispose();
  };

  const socket: ISocket = {
    onData: onData.event,
    onClose: onClose.event,
    onEnd: onEnd.event,
    write(buffer: VSBuffer) {
      if (closed || disposed) {
        return;
      }
      if (ws.readyState !== openReadyState) {
        emitClose();
        return;
      }
      try {
        ws.send(buffer.buffer as Uint8Array<ArrayBuffer>);
      } catch {
        emitClose();
      }
    },
    end() {
      closeSocket();
    },
    drain() {
      return Promise.resolve();
    },
    dispose() {
      detach();
      closeSocket();
    },
  };

  return { socket, detach };
}

export function createWebSocketServiceConnection(
  wsUrl: string,
  options?: WebSocketConnectionOptions,
): Promise<WebSocketServiceConnection> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let settled = false;
    let closeNotified = false;
    let terminateConnection: ((reason: Error, closeSocket: boolean) => void) | null = null;

    const notifyClose = (event: WebSocketConnectionCloseEvent) => {
      if (closeNotified) {
        return;
      }
      closeNotified = true;
      options?.onClose?.(event);
    };

    const handleError = () => {
      if (!settled) {
        settled = true;
        reject(new Error(`WebSocket connection failed: ${wsUrl}`));
        return;
      }
      terminateConnection?.(createConnectionClosedError(`WebSocket transport error: ${wsUrl}`), false);
    };

    const handleClose = (event: CloseEvent) => {
      ws.removeEventListener("error", handleError);
      ws.removeEventListener("close", handleClose);
      const closeEvent: WebSocketConnectionCloseEvent = {
        code: event.code,
        reason: event.reason,
        wasClean: event.wasClean,
      };
      terminateConnection?.(formatCloseReasonError(closeEvent), false);
      notifyClose(closeEvent);

      if (!settled) {
        settled = true;
        reject(
          new Error(
            event.reason
              ? `WebSocket closed before ready: ${event.reason}`
              : `WebSocket closed before ready (${event.code})`,
          ),
        );
      }
    };

    ws.addEventListener("error", handleError);
    ws.addEventListener("close", handleClose);

    ws.addEventListener(
      "open",
      () => {
        if (settled) {
          return;
        }
        settled = true;
        const { socket, detach } = wrapBrowserWebSocket(ws);
        const protocol = new SocketProtocol(socket);
        const client = new ChannelClient(protocol);
        const services = new RemoteServiceAccess(client);

        let terminated = false;
        const terminate = (reason?: Error, shouldCloseSocket = true) => {
          if (terminated) {
            return;
          }
          terminated = true;
          ws.removeEventListener("error", handleError);
          protocolCloseListener.dispose();
          client.dispose(reason ?? createConnectionClosedError("WebSocket connection closed"));
          protocol.dispose();
          if (shouldCloseSocket) {
            socket.dispose();
          } else {
            detach();
          }
        };

        const protocolCloseListener = protocol.onClose(() => {
          terminate(createConnectionClosedError("WebSocket connection closed"), false);
        });

        terminateConnection = terminate;
        options?.onOpenSocket?.(ws);

        const openReadyState = typeof ws.OPEN === "number" ? ws.OPEN : WS_OPEN_READY_STATE;
        if (ws.readyState !== openReadyState) {
          terminate(createConnectionClosedError("WebSocket closed before RPC ready"), false);
        }

        resolve({
          services,
          dispose: (reason?: Error) => terminate(reason, true),
        });
      },
      { once: true },
    );
  });
}

export async function connectViaWebSocket(
  wsUrl: string,
  options?: WebSocketConnectionOptions,
): Promise<IServiceAccessor> {
  const connection = await createWebSocketServiceConnection(wsUrl, options);
  return connection.services;
}

export function connectViaProtocol(protocol: IMessagePassingProtocol): IServiceAccessor {
  const client = new ChannelClient(protocol);
  return new RemoteServiceAccess(client);
}
