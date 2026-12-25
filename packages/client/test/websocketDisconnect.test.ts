// Run with: pnpm exec tsx --test packages/client/test/websocketDisconnect.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  ChannelServer,
  Emitter,
  Event,
  SocketProtocol,
  VSBuffer,
  type ISocket,
} from "@orvlet/rpc";
import {
  connectViaWebSocket,
  createWebSocketServiceConnection,
  type WebSocketConnectionCloseEvent,
} from "../src/websocket.js";

type Listener = (event: any) => void;

class FakeBrowserWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;

  readyState = FakeBrowserWebSocket.CONNECTING;
  binaryType = "blob";
  readonly sent: Uint8Array[] = [];
  private listeners = new Map<string, Set<Listener>>();

  constructor(readonly url: string) {
    createdSockets.push(this);
  }

  addEventListener(type: string, listener: Listener, options?: { once?: boolean }): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    if (options?.once) {
      const wrapped: Listener = (event) => {
        this.removeEventListener(type, wrapped);
        listener(event);
      };
      set.add(wrapped);
      return;
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: Listener): void {
    this.listeners.get(type)?.delete(listener);
  }

  send(data: ArrayBufferView | ArrayBuffer): void {
    if (this.readyState !== FakeBrowserWebSocket.OPEN) {
      throw new Error("WebSocket is not open");
    }
    const bytes =
      data instanceof ArrayBuffer
        ? new Uint8Array(data)
        : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    const copy = bytes.slice();
    this.sent.push(copy);
    this.onClientSend?.(copy);
  }

  close(code = 1000, reason = ""): void {
    if (this.readyState === FakeBrowserWebSocket.CLOSED) {
      return;
    }
    this.readyState = FakeBrowserWebSocket.CLOSED;
    this.emit("close", { code, reason, wasClean: code === 1000 });
  }

  onClientSend?: (bytes: Uint8Array) => void;

  emit(type: string, event: any): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      listener(event);
    }
  }

  open(): void {
    this.readyState = FakeBrowserWebSocket.OPEN;
    this.emit("open", {});
  }

  deliverFromServer(bytes: Uint8Array): void {
    const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    this.emit("message", { data: ab });
  }

  triggerError(): void {
    this.emit("error", {});
  }

  triggerClose(code: number, reason: string, wasClean = false): void {
    this.readyState = FakeBrowserWebSocket.CLOSED;
    this.emit("close", { code, reason, wasClean });
  }
}

const createdSockets: FakeBrowserWebSocket[] = [];

function latestSocket(): FakeBrowserWebSocket {
  const socket = createdSockets.at(-1);
  assert.ok(socket);
  return socket;
}

function withFakeWebSocket<T>(fn: () => Promise<T>): Promise<T> {
  const original = globalThis.WebSocket;
  createdSockets.length = 0;
  (globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeBrowserWebSocket;
  return fn().finally(() => {
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = original;
    createdSockets.length = 0;
  });
}

function attachFakeServer(ws: FakeBrowserWebSocket, deferInit = false) {
  const onData = new Emitter<VSBuffer>();
  const onClose = new Emitter<void>();
  const onEnd = new Emitter<void>();
  const serverSocket: ISocket = {
    onData: onData.event,
    onClose: onClose.event,
    onEnd: onEnd.event,
    write(buffer: VSBuffer) {
      if (ws.readyState === FakeBrowserWebSocket.OPEN) {
        ws.deliverFromServer(buffer.buffer);
      }
    },
    end() {
      onEnd.fire();
      onClose.fire();
    },
    drain: async () => {},
    dispose() {
      onData.dispose();
      onClose.dispose();
      onEnd.dispose();
    },
  };
  ws.onClientSend = (bytes) => {
    onData.fire(VSBuffer.wrap(bytes));
  };
  const protocol = new SocketProtocol(serverSocket);
  const server = new ChannelServer(protocol, "ws-test", 1000, deferInit);
  return {
    server,
    dispose() {
      server.dispose();
      protocol.dispose();
      serverSocket.dispose();
    },
  };
}

test("ASTRA-09: WebSocket disconnect before RPC Initialize rejects pending and subsequent calls", async () => {
  await withFakeWebSocket(async () => {
    const closedEvents: WebSocketConnectionCloseEvent[] = [];
    const connectPromise = connectViaWebSocket("ws://127.0.0.1:3030/ws", {
      onClose: (event) => closedEvents.push(event),
    });
    const ws = latestSocket();
    ws.open();

    // Server never sends ResponseType.Initialize (deferInit = true).
    const services = await connectPromise;
    const pendingBeforeInit = services.settingService.getAll();

    ws.triggerClose(1006, "server dropped", false);

    await assert.rejects(
      pendingBeforeInit,
      (error: unknown) =>
        error instanceof Error &&
        error.name === "ConnectionClosed" &&
        /server dropped \(1006\)/.test(error.message),
    );
    assert.deepEqual(closedEvents, [{ code: 1006, reason: "server dropped", wasClean: false }]);

    // Call attempted after disconnect rejects immediately without sending.
    const sentBefore = ws.sent.length;
    await assert.rejects(
      services.settingService.getAll(),
      (error: unknown) => error instanceof Error && error.name === "ConnectionClosed",
    );
    assert.equal(ws.sent.length, sentBefore);
  });
});

test("ASTRA-09: WebSocket error + close during in-flight RPC call rejects promptly and idempotently", async () => {
  await withFakeWebSocket(async () => {
    const closedEvents: WebSocketConnectionCloseEvent[] = [];
    const connectPromise = connectViaWebSocket("ws://127.0.0.1:3030/ws", {
      onClose: (event) => closedEvents.push(event),
    });
    const ws = latestSocket();
    ws.open();

    const services = await connectPromise;
    const fakeServer = attachFakeServer(ws, false);

    let enteredResolve!: () => void;
    const entered = new Promise<void>((resolve) => {
      enteredResolve = resolve;
    });
    fakeServer.server.registerChannel("setting", {
      call: async () => {
        enteredResolve();
        return new Promise(() => {});
      },
      listen: () => Event.None,
    });

    try {
      const inFlight = services.settingService.getAll();
      await entered;

      // Mirror real browser sequence: error event followed by close event.
      ws.triggerError();
      ws.triggerClose(1006, "abnormal closure", false);

      await assert.rejects(
        inFlight,
        (error: unknown) => error instanceof Error && error.name === "ConnectionClosed",
      );
      assert.equal(closedEvents.length, 1);
      assert.equal(closedEvents[0]!.code, 1006);

      // Subsequent call after disconnect rejects immediately with zero socket writes.
      const sentBefore = ws.sent.length;
      await assert.rejects(
        services.settingService.getAll(),
        (error: unknown) => error instanceof Error && error.name === "ConnectionClosed",
      );
      assert.equal(ws.sent.length, sentBefore);
    } finally {
      fakeServer.dispose();
    }
  });
});

test("ASTRA-09: createWebSocketServiceConnection.dispose tears down connection idempotently", async () => {
  await withFakeWebSocket(async () => {
    const connectPromise = createWebSocketServiceConnection("ws://127.0.0.1:3030/ws");
    const ws = latestSocket();
    ws.open();

    const connection = await connectPromise;
    const pending = connection.services.settingService.getAll();

    const reason = new Error("manual teardown");
    connection.dispose(reason);
    connection.dispose(new Error("second dispose ignored"));

    await assert.rejects(pending, (error: unknown) => error === reason);
    await assert.rejects(connection.services.settingService.getAll(), (error: unknown) => error === reason);
    assert.equal(ws.readyState, FakeBrowserWebSocket.CLOSED);
  });
});
