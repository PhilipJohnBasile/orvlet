// Run with: pnpm exec tsx --test packages/rpc/test/channelLifecycleAndTransportClose.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { VSBuffer } from "../src/buffer.js";
import { ChannelClient } from "../src/channelClient.js";
import { ChannelServer } from "../src/channelServer.js";
import { CancellationTokenSource, Emitter, Event } from "../src/foundation.js";
import { SocketProtocol, createQueuePair, type ISocket } from "../src/protocol.js";

function createInMemorySocketPair(): {
  clientSocket: ISocket;
  serverSocket: ISocket;
  closeClientSide: () => void;
  endClientSide: () => void;
  getClientWrites: () => number;
} {
  const clientData = new Emitter<VSBuffer>();
  const clientClose = new Emitter<void>();
  const clientEnd = new Emitter<void>();
  const serverData = new Emitter<VSBuffer>();
  const serverClose = new Emitter<void>();
  const serverEnd = new Emitter<void>();
  let clientClosed = false;
  let clientWrites = 0;

  const clientSocket: ISocket = {
    onData: clientData.event,
    onClose: clientClose.event,
    onEnd: clientEnd.event,
    write(buffer: VSBuffer) {
      if (clientClosed) {
        return;
      }
      clientWrites += 1;
      setTimeout(() => serverData.fire(buffer), 0);
    },
    end() {
      clientClosed = true;
      clientEnd.fire();
      clientClose.fire();
    },
    drain: async () => {},
    dispose() {
      clientClosed = true;
      clientData.dispose();
      clientClose.dispose();
      clientEnd.dispose();
    },
  };

  const serverSocket: ISocket = {
    onData: serverData.event,
    onClose: serverClose.event,
    onEnd: serverEnd.event,
    write(buffer: VSBuffer) {
      if (clientClosed) {
        return;
      }
      setTimeout(() => clientData.fire(buffer), 0);
    },
    end() {
      serverEnd.fire();
      serverClose.fire();
    },
    drain: async () => {},
    dispose() {
      serverData.dispose();
      serverClose.dispose();
      serverEnd.dispose();
    },
  };

  return {
    clientSocket,
    serverSocket,
    closeClientSide: () => {
      clientClosed = true;
      clientClose.fire();
    },
    endClientSide: () => {
      clientClosed = true;
      clientEnd.fire();
    },
    getClientWrites: () => clientWrites,
  };
}

test("ASTRA-02: late channel registration after timeout does not invoke timed-out handler", async () => {
  const [clientProto, serverProto] = createQueuePair();
  const client = new ChannelClient(clientProto);
  const server = new ChannelServer(serverProto, "host", 40);

  const originalConsoleError = console.error;
  const logged: unknown[][] = [];
  console.error = (...args: unknown[]) => {
    if (String(args[0] ?? "").includes("Unknown channel")) {
      logged.push(args);
    }
  };

  let mutations = 0;
  try {
    const channel = client.getChannel("late-mutations");
    await assert.rejects(
      channel.call("mutate", { op: "timed-out" }),
      (error: unknown) =>
        error instanceof Error &&
        error.name === "Unknown channel" &&
        /timed out after 40ms/.test(error.message),
    );

    server.registerChannel("late-mutations", {
      call: async (_ctx, command) => {
        if (command === "mutate") {
          mutations += 1;
          return { ok: true, count: mutations };
        }
        throw new Error(`Unknown command: ${command}`);
      },
      listen: () => Event.None,
    });

    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(mutations, 0, "timed-out request must not execute on late channel registration");

    const fresh = await channel.call<{ ok: boolean; count: number }>("mutate", { op: "retry" });
    assert.deepEqual(fresh, { ok: true, count: 1 });
    assert.equal(mutations, 1);
    assert.equal(logged.length, 1);
  } finally {
    console.error = originalConsoleError;
    client.dispose();
    server.dispose();
  }
});

test("ASTRA-02: late channel registration after client cancellation or event dispose does not invoke handler", async () => {
  const [clientProto, serverProto] = createQueuePair();
  const client = new ChannelClient(clientProto);
  const server = new ChannelServer(serverProto, "host", 70);

  const originalConsoleError = console.error;
  const logged: unknown[][] = [];
  console.error = (...args: unknown[]) => {
    if (String(args[0] ?? "").includes("Unknown channel")) {
      logged.push(args);
    }
  };

  let mutations = 0;
  let listenCount = 0;
  try {
    const channel = client.getChannel("late-cancel");
    const cts = new CancellationTokenSource();
    const pendingCall = channel.call("mutate", undefined, cts.token);
    const pendingSub = channel.listen("onTick")(() => {});

    // Allow Initialize and queued request frames to reach ChannelServer before cancelling.
    await new Promise((resolve) => setTimeout(resolve, 15));
    cts.cancel();
    pendingSub.dispose();
    await assert.rejects(pendingCall, /Cancelled/);

    // Allow PromiseCancel and EventDispose frames to reach ChannelServer.
    await new Promise((resolve) => setTimeout(resolve, 15));

    server.registerChannel("late-cancel", {
      call: async () => {
        mutations += 1;
        return "mutated";
      },
      listen: () => {
        listenCount += 1;
        return Event.None;
      },
    });

    // Wait well past timeoutDelay to confirm cleared timers never fire either.
    await new Promise((resolve) => setTimeout(resolve, 110));
    assert.equal(mutations, 0, "cancelled pending call must not execute on late registration");
    assert.equal(listenCount, 0, "disposed pending event subscription must not subscribe late");
    assert.deepEqual(logged, [], "cancelled pending requests must clear their timeout timers");
  } finally {
    console.error = originalConsoleError;
    client.dispose();
    server.dispose();
  }
});

test("ASTRA-02: ChannelServer.dispose clears pending/flush timers, blocks late execution, and cleans up event subscriptions", async () => {
  const [clientProto, serverProto] = createQueuePair();
  const client = new ChannelClient(clientProto);
  const server = new ChannelServer(serverProto, "host", 50);

  const originalConsoleError = console.error;
  const logged: unknown[][] = [];
  console.error = (...args: unknown[]) => {
    if (String(args[0] ?? "").includes("Unknown channel")) {
      logged.push(args);
    }
  };

  let throwingSubDisposed = false;
  let healthySubDisposed = false;
  let flushedAfterDispose = 0;
  let registeredAfterDispose = 0;

  try {
    const throwingEvent = (_listener: (v: string) => void) => ({
      dispose() {
        throwingSubDisposed = true;
        throw new Error("disposable failure");
      },
    });
    const healthyEmitter = new Emitter<string>({
      onDidRemoveLastListener: () => {
        healthySubDisposed = true;
      },
    });

    server.registerChannel("events", {
      call: async () => "pong",
      listen: (_ctx, name) => (name === "throwing" ? throwingEvent : healthyEmitter.event),
    });

    const eventsChannel = client.getChannel("events");
    eventsChannel.listen("throwing")(() => {});
    eventsChannel.listen("healthy")(() => {});
    // Round-trip orders both EventListen frames before disposal.
    assert.equal(await eventsChannel.call("ping"), "pong");

    // Enqueue requests for unregistered channels before dispose().
    const neverReadyCall = client.getChannel("never-ready").call("mutate");
    const flushRaceCall = client.getChannel("flush-race").call("mutate");
    neverReadyCall.catch(() => {});
    flushRaceCall.catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 15));

    // Register flush-race (schedules setTimeout(..., 0)) and immediately dispose server.
    server.registerChannel("flush-race", {
      call: async () => {
        flushedAfterDispose += 1;
        return "unexpected";
      },
      listen: () => Event.None,
    });
    server.dispose();

    // Registering a channel after dispose must not flush anything.
    server.registerChannel("never-ready", {
      call: async () => {
        registeredAfterDispose += 1;
        return "unexpected";
      },
      listen: () => Event.None,
    });

    await new Promise((resolve) => setTimeout(resolve, 90));

    assert.equal(throwingSubDisposed, true);
    assert.equal(
      healthySubDisposed,
      true,
      "a throwing subscription disposable must not prevent cleaning up remaining subscriptions",
    );
    assert.equal(flushedAfterDispose, 0, "pending flush timer must be cleared on dispose");
    assert.equal(registeredAfterDispose, 0, "post-dispose channel registration must not run queued calls");
    assert.deepEqual(logged, [], "pending timeout timers must be cleared on dispose");
    healthyEmitter.dispose();
  } finally {
    console.error = originalConsoleError;
    client.dispose();
    server.dispose();
  }
});

test("ASTRA-09 (RPC layer): SocketProtocol disconnect rejects pre-init, in-flight, and post-disconnect calls promptly", async () => {
  // (a) Disconnect before RPC Initialize.
  {
    const pair = createInMemorySocketPair();
    const clientProtocol = new SocketProtocol(pair.clientSocket);
    const client = new ChannelClient(clientProtocol);

    const pendingBeforeInit = client.getChannel("svc").call("ping");
    pair.closeClientSide();

    await assert.rejects(
      pendingBeforeInit,
      (error: unknown) => error instanceof Error && error.name === "ConnectionClosed",
    );
    // (c) Subsequent call after disconnect rejects immediately without writing.
    const writesBefore = pair.getClientWrites();
    await assert.rejects(
      client.getChannel("svc").call("pingAgain"),
      (error: unknown) => error instanceof Error && error.name === "ConnectionClosed",
    );
    assert.equal(pair.getClientWrites(), writesBefore);
    assert.equal(client.getChannel("svc").listen("events"), Event.None);

    client.dispose();
    clientProtocol.dispose();
    pair.clientSocket.dispose();
    pair.serverSocket.dispose();
  }

  // (b) Disconnect during an in-flight call after initialization.
  {
    const pair = createInMemorySocketPair();
    const clientProtocol = new SocketProtocol(pair.clientSocket);
    const serverProtocol = new SocketProtocol(pair.serverSocket);
    const client = new ChannelClient(clientProtocol);
    const server = new ChannelServer(serverProtocol, "host");

    let enteredResolve!: () => void;
    const entered = new Promise<void>((resolve) => {
      enteredResolve = resolve;
    });
    server.registerChannel("svc", {
      call: async () => {
        enteredResolve();
        return new Promise(() => {});
      },
      listen: () => Event.None,
    });

    const inFlight = client.getChannel("svc").call("hang");
    await entered;

    // Trigger both onEnd and onClose to verify idempotent termination.
    pair.endClientSide();
    pair.closeClientSide();

    await assert.rejects(
      inFlight,
      (error: unknown) => error instanceof Error && error.name === "ConnectionClosed",
    );
    // (c) Call attempted after disconnect rejects immediately.
    const writesBefore = pair.getClientWrites();
    await assert.rejects(
      client.getChannel("svc").call("afterClose"),
      (error: unknown) => error instanceof Error && error.name === "ConnectionClosed",
    );
    assert.equal(pair.getClientWrites(), writesBefore);

    client.dispose();
    server.dispose();
    clientProtocol.dispose();
    serverProtocol.dispose();
    pair.clientSocket.dispose();
    pair.serverSocket.dispose();
  }
});
