// Host side of "The same local project in two windows" (specs/desktop-windows.md). It asks Main which
// Host runs the agent for a local project, turns a `peer` answer into a client of the owner's agent
// channel, and, on the owner, serves a peer Host through a trusted-host-relay connection scope.
import { randomUUID } from "node:crypto";
import type { MessagePortMain } from "electron";
import { ChannelClient, ChannelServer, Emitter, MessagePortProtocol, ProxyChannel } from "@orvlet/rpc";
import { HostResponseTypes } from "@orvlet/shared/channels";
import type {
  LocalRuntimeOwnerLost,
  LocalRuntimeOwnerResult,
  LocalRuntimePeerAttach,
} from "@orvlet/shared/local-runtime-owners";
import { IOrvletAgentService } from "@orvlet/services/orvlet-agent/orvletAgent";
import { createOrvletAgentConnectionScope } from "@orvlet/services/orvlet-agent/orvletAgentConnectionScope";
import {
  createLocalRuntimePeerChannel,
  ownedAgentForPeer,
  retainPeerProject,
  type LocalRuntimeOwnership,
  type LocalRuntimePeer,
  type LocalRuntimePeerBroker,
} from "@orvlet/services/orvlet-agent/localRuntimePeerRouting";
import { wrapElectronPort } from "./electronPort.js";
import { traceLocalRuntimePeerPort } from "./localRuntimePeerTraffic.js";

// The Host waits longer than Main's bounded exit check (specs/desktop-windows.md).
const OWNER_ANSWER_TIMEOUT_MS = 30_000;

interface PendingRequest {
  workspaceKey: string;
  resolve(ownership: LocalRuntimeOwnership): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

interface PeerConnection extends LocalRuntimePeer {
  lose(): void;
}

export interface HostLocalRuntimePeers {
  readonly broker: LocalRuntimePeerBroker;
  handleOwnerResult(message: LocalRuntimeOwnerResult, port: MessagePortMain | undefined): void;
  handleOwnerLost(message: LocalRuntimeOwnerLost): void;
  /** On the owner: serve another window's Host on `port` with this Host's agent service. */
  servePeer(message: LocalRuntimePeerAttach, port: MessagePortMain, agentService: IOrvletAgentService | undefined): void;
  dispose(): void;
}

export function createHostLocalRuntimePeers(deps: {
  postToMain(message: unknown): void;
  log(message: string, details?: Record<string, unknown>): void;
}): HostLocalRuntimePeers {
  let disposed = false;
  const pending = new Map<string, PendingRequest>();
  const peersByKey = new Map<string, Set<PeerConnection>>();
  const served = new Set<{ dispose(): void }>();

  const connectPeer = (workspaceKey: string, port: MessagePortMain): PeerConnection => {
    const traced = traceLocalRuntimePeerPort(wrapElectronPort(port), "peer", workspaceKey, deps.log);
    port.once("close", () => traced.close());
    const protocol = new MessagePortProtocol(traced);
    const client = new ChannelClient(protocol);
    const lost = new Emitter<void>();
    let gone = false;
    const lose = () => {
      if (gone) return;
      gone = true;
      const peers = peersByKey.get(workspaceKey);
      peers?.delete(connection);
      if (!peers?.size) peersByKey.delete(workspaceKey);
      lost.fire();
      lost.dispose();
      client.dispose();
      protocol.disconnect();
    };
    const connection: PeerConnection = {
      service: ProxyChannel.toService<IOrvletAgentService>(client.getChannel(IOrvletAgentService.channelName)),
      onLost: lost.event,
      dispose: lose,
      lose,
    };
    port.once("close", lose);
    port.start();
    const set = peersByKey.get(workspaceKey) ?? new Set<PeerConnection>();
    set.add(connection);
    peersByKey.set(workspaceKey, set);
    return connection;
  };

  const broker: LocalRuntimePeerBroker = {
    acquire(workspaceKey) {
      if (disposed) return Promise.reject(new Error("This window is closing."));
      const requestId = randomUUID();
      return new Promise<LocalRuntimeOwnership>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(requestId);
          reject(new Error("Main did not answer which window runs this project's agent."));
        }, OWNER_ANSWER_TIMEOUT_MS);
        timer.unref?.();
        pending.set(requestId, { workspaceKey, resolve, reject, timer });
        try {
          deps.postToMain({ type: HostResponseTypes.LocalRuntimeOwnerRequest, requestId, workspaceKey });
        } catch (error) {
          clearTimeout(timer);
          pending.delete(requestId);
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
    },
  };

  return {
    broker,
    handleOwnerResult(message, port) {
      const request = pending.get(message.requestId);
      if (!request || request.workspaceKey !== message.workspaceKey) {
        port?.close();
        return;
      }
      pending.delete(message.requestId);
      clearTimeout(request.timer);
      if (message.role === "unavailable") {
        port?.close();
        request.reject(new Error("The other window's agent has not released this project. Try again after it closes."));
        return;
      }
      if (message.role === "owner") {
        port?.close();
        request.resolve({ role: "owner" });
        return;
      }
      if (!port) {
        request.reject(new Error("The owner window's port is missing."));
        return;
      }
      deps.log("[local-runtime] this window relays the project's agent to the window that runs it");
      request.resolve({ role: "peer", peer: connectPeer(message.workspaceKey, port) });
    },
    handleOwnerLost(message) {
      for (const peer of [...(peersByKey.get(message.workspaceKey) ?? [])]) peer.lose();
    },
    servePeer(message, port, agentService) {
      const owned = agentService && ownedAgentForPeer(agentService, message.workspaceKey);
      if (disposed || !agentService || !owned) {
        port.close();
        return;
      }
      const traced = traceLocalRuntimePeerPort(wrapElectronPort(port), "owner", message.workspaceKey, deps.log);
      port.once("close", () => traced.close());
      const protocol = new MessagePortProtocol(traced);
      const server = new ChannelServer(protocol, "host-peer", 1000, false);
      const scope = createOrvletAgentConnectionScope(owned, {
        connectionId: `peer-host-${message.attachmentId}`,
        clientMode: "desktop-continuous",
        role: "trusted-host-relay",
      });
      // Only the agent channel: a peer Host gets nothing else from this Host.
      server.registerChannel(IOrvletAgentService.channelName, createLocalRuntimePeerChannel(scope.service, message.workspaceKey));
      // Flow control of the peer port reaches the owner's subscriptions like any other attachment's.
      const flow = protocol.onFlowState((state) => {
        void scope.setTransportFlowState(state).catch(() => undefined);
      });
      const project = retainPeerProject(agentService, message.workspaceKey);
      let closed = false;
      const handle = {
        dispose: () => {
          if (closed) return;
          closed = true;
          served.delete(handle);
          project.dispose();
          flow.dispose();
          void scope.dispose().catch(() => undefined);
          server.dispose();
          protocol.disconnect();
        },
      };
      served.add(handle);
      port.once("close", handle.dispose);
      port.start();
      deps.log("[local-runtime] serving another window's Host for this project");
    },
    dispose() {
      disposed = true;
      for (const request of pending.values()) {
        clearTimeout(request.timer);
        request.reject(new Error("This window's Host is closing."));
      }
      pending.clear();
      for (const peers of peersByKey.values()) for (const peer of [...peers]) peer.lose();
      for (const handle of [...served]) handle.dispose();
    },
  };
}
