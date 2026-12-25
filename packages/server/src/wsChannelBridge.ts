import { randomUUID } from "node:crypto";
import type { WebSocket } from "ws";
import type { ISocket, VSBuffer } from "@orvlet/rpc";
import type { ServiceCollection } from "@orvlet/services";
import { webRpcAdmission } from "./webRpcAdmission.js";

export type ServicesModule = typeof import("@orvlet/services");
export type RpcModule = typeof import("@orvlet/rpc");
export type LazyServicesSource =
  | ServiceCollection
  | Promise<ServiceCollection>
  | (() => Promise<ServiceCollection>);
export type WebSocketClientMode = "desktop-continuous" | "web-remote-replayable";

interface WsRuntimeModules {
  readonly servicesMod: ServicesModule;
  readonly rpcMod: RpcModule;
}

let cachedRuntimeModules: WsRuntimeModules | null = null;
let pendingRuntimeModules: Promise<WsRuntimeModules> | null = null;

export function loadServicesModule(): Promise<ServicesModule> {
  return loadWsRuntimeModules().then((mods) => mods.servicesMod);
}

function loadWsRuntimeModules(): Promise<WsRuntimeModules> {
  if (cachedRuntimeModules) {
    return Promise.resolve(cachedRuntimeModules);
  }
  if (!pendingRuntimeModules) {
    pendingRuntimeModules = Promise.all([import("@orvlet/services"), import("@orvlet/rpc")]).then(
      ([servicesMod, rpcMod]) => {
        cachedRuntimeModules = { servicesMod, rpcMod };
        return cachedRuntimeModules;
      },
    );
  }
  return pendingRuntimeModules;
}

type RawWsMessage = Buffer | ArrayBuffer | Buffer[];

function toUint8Array(raw: RawWsMessage): Uint8Array {
  return Buffer.isBuffer(raw) ? new Uint8Array(raw) : new Uint8Array(Buffer.from(raw as ArrayBuffer));
}

function wrapWebSocket(
  ws: WebSocket,
  rpcMod: RpcModule,
): { socket: ISocket; replay: (messages: readonly RawWsMessage[]) => void } {
  const onData = new rpcMod.Emitter<VSBuffer>();
  const onClose = new rpcMod.Emitter<void>();
  const onEnd = new rpcMod.Emitter<void>();

  ws.on("message", (raw: RawWsMessage) => {
    onData.fire(rpcMod.VSBuffer.wrap(toUint8Array(raw)));
  });
  ws.on("close", () => {
    onClose.fire();
    onEnd.fire();
  });
  ws.on("error", () => {
    onClose.fire();
    onEnd.fire();
  });

  const socket: ISocket = {
    onData: onData.event,
    onClose: onClose.event,
    onEnd: onEnd.event,
    write(buffer: VSBuffer) {
      if (ws.readyState === ws.OPEN) {
        ws.send(buffer.buffer);
      }
    },
    end() {
      ws.close();
    },
    drain() {
      return Promise.resolve();
    },
    dispose() {
      ws.close();
    },
  };

  return {
    socket,
    replay(messages) {
      for (const raw of messages) {
        onData.fire(rpcMod.VSBuffer.wrap(toUint8Array(raw)));
      }
    },
  };
}

function mountChannelServer(
  ws: WebSocket,
  services: ServiceCollection,
  runtime: WsRuntimeModules,
  clientMode: WebSocketClientMode,
  log: (...args: unknown[]) => void,
  bufferedMessages: readonly RawWsMessage[],
): void {
  const { servicesMod, rpcMod } = runtime;
  const { socket, replay } = wrapWebSocket(ws, rpcMod);
  const protocol = new rpcMod.SocketProtocol(socket);
  const rawServer = new rpcMod.ChannelServer(protocol, "server");
  const server = new rpcMod.LoggingChannelServer(rawServer, log);
  const agentService = services.getOptional(servicesMod.IOrvletAgentService);
  const connectionScope = agentService
    ? servicesMod.createOrvletAgentConnectionScope(agentService, {
        connectionId: `server-ws-${randomUUID()}`,
        clientMode,
        role: clientMode === "desktop-continuous" ? "trusted-host-relay" : "terminal-client",
      })
    : undefined;
  const overrides = new Map<string, unknown>();
  if (connectionScope) {
    overrides.set(servicesMod.IOrvletAgentService.channelName, connectionScope.service);
  }
  if (
    clientMode !== "desktop-continuous" &&
    services.getOptional(servicesMod.IProviderProvisioningTargetService)
  ) {
    overrides.set(servicesMod.IProviderProvisioningTargetService.channelName, {
      apply: async () => {
        throw new Error("Provider Provisioning Only supported Desktop Host");
      },
    });
  }
  services.exposeOnChannelServer(
    clientMode === "web-remote-replayable" ? webRpcAdmission(server) : server,
    overrides,
  );
  socket.onClose(() => {
    void connectionScope?.dispose();
    rawServer.dispose();
  });
  if (bufferedMessages.length > 0) {
    replay(bufferedMessages);
  }
}

function isPromiseLike<T>(value: T | Promise<T>): value is Promise<T> {
  return typeof value === "object" && value !== null && "then" in value && typeof value.then === "function";
}

/**
 * Attaches an RPC ChannelServer to a WebSocket, supporting both already-ready ServiceCollection
 * instances and lazily-booted async ServiceCollection promises without dropping early frames.
 */
export function attachChannelServer(
  ws: WebSocket,
  servicesSource: LazyServicesSource,
  clientMode: WebSocketClientMode,
  log: (...args: unknown[]) => void,
): void {
  const resolvedOrPromise = typeof servicesSource === "function" ? servicesSource() : servicesSource;
  if (!isPromiseLike(resolvedOrPromise) && cachedRuntimeModules) {
    mountChannelServer(ws, resolvedOrPromise, cachedRuntimeModules, clientMode, log, []);
    return;
  }

  const bufferedMessages: RawWsMessage[] = [];
  let closedEarly = false;
  const onEarlyMessage = (raw: RawWsMessage) => {
    bufferedMessages.push(raw);
  };
  const onEarlyClose = () => {
    closedEarly = true;
  };
  ws.on("message", onEarlyMessage);
  ws.once("close", onEarlyClose);

  void Promise.all([Promise.resolve(resolvedOrPromise), loadWsRuntimeModules()])
    .then(([resolvedServices, runtime]) => {
      ws.off("message", onEarlyMessage);
      ws.off("close", onEarlyClose);
      if (closedEarly || ws.readyState !== ws.OPEN) {
        return;
      }
      mountChannelServer(ws, resolvedServices, runtime, clientMode, log, bufferedMessages);
    })
    .catch((error: unknown) => {
      ws.off("message", onEarlyMessage);
      ws.off("close", onEarlyClose);
      log("failed to initialize services for websocket:", error);
      if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) {
        ws.close(1011, "Local services initialization failed");
      }
    });
}
