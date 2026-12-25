// Row 3366: the same local project in two main windows uses one agent runtime (specs/desktop-windows.md).
import assert from "node:assert/strict";
import test from "node:test";
import { Emitter, type Event } from "@orvlet/rpc";
import type { IOrvletAgentService } from "../src/orvlet-agent/orvletAgent.js";
import {
  createOrvletAgentConnectionScope,
  readTrustedOrvletAgentV4Connection,
} from "../src/orvlet-agent/orvletAgentConnectionScope.js";
import { agentInternalPorts, getOrvletAgentInternalPort, type OrvletAgentInternalPort } from "../src/orvlet-agent/orvletAgentInternalPorts.js";
import {
  createLocalRuntimePeerChannel,
  isLocalRuntimeObserver,
  mayReleaseLocalPreparation,
  retainPeerProject,
  ownedAgentForPeer,
  localRuntimeRouteKey,
  routeLocalRuntimeThroughPeers,
  type LocalRuntimeOwnership,
  type LocalRuntimePeer,
  type LocalRuntimePeerBroker,
} from "../src/orvlet-agent/localRuntimePeerRouting.js";

const K = "/Users/dev/project";

/** A fake Host agent service: records calls, exposes per-call frame emitters and runtime restarts. */
function fakeRuntime(name: string) {
  const calls: Array<{ method: string; params: unknown }> = [];
  const frames = new Emitter<string>();
  const restarts = new Emitter<{ workspaceKey: string }>();
  const service = {
    sendConversationCommandV4: async (params: unknown) => {
      calls.push({ method: "sendConversationCommandV4", params });
      return { runtime: name, order: calls.length };
    },
    listSessions: async (params: unknown) => {
      calls.push({ method: "listSessions", params });
      return [name];
    },
    onDynamicConversationFrame: (params: unknown): Event<string> => {
      calls.push({ method: "onDynamicConversationFrame", params });
      return frames.event;
    },
    onAgentRuntimeRestarted: (listener: (event: { workspaceKey: string }) => void) => restarts.event(listener),
    disposeAll: () => calls.push({ method: "disposeAll", params: null }),
  } as unknown as IOrvletAgentService;
  return { service, calls, frames, restarts, name };
}

function fakePeer(service: IOrvletAgentService): LocalRuntimePeer & { lose(): void } {
  const lost = new Emitter<void>();
  return { service, onLost: lost.event, dispose: () => undefined, lose: () => lost.fire() };
}

/** Main's broker, shared by every Host: the first Host to ask for a key owns it. */
function fakeMain() {
  const owners = new Map<string, { service: IOrvletAgentService; hostName: string }>();
  const requests: Array<{ hostName: string; key: string }> = [];
  const peers: Array<ReturnType<typeof fakePeer>> = [];
  return {
    requests,
    peers,
    brokerFor(hostName: string, own: IOrvletAgentService): LocalRuntimePeerBroker {
      return {
        acquire: async (key): Promise<LocalRuntimeOwnership> => {
          requests.push({ hostName, key });
          const owner = owners.get(key);
          if (!owner || owner.hostName === hostName) {
            owners.set(key, { service: own, hostName });
            return { role: "owner" };
          }
          const peer = fakePeer(owner.service);
          peers.push(peer);
          return { role: "peer", peer };
        },
      };
    },
    ownerLost(key: string) {
      owners.delete(key);
      for (const peer of peers) peer.lose();
    },
  };
}

test("route key: local path or local identity; remote identities and non-workspace calls are never routed", () => {
  assert.equal(localRuntimeRouteKey({ workspacePath: K }), K);
  assert.equal(localRuntimeRouteKey({ workspacePath: K, workspaceIdentity: " local-id " }), "local-id");
  assert.equal(localRuntimeRouteKey({ workspacePath: "/srv/x", workspaceIdentity: "remote:ssh:alpha:22:dev:/srv/x" }), null);
  assert.equal(localRuntimeRouteKey({ operationId: "op" }), null);
  assert.equal(localRuntimeRouteKey(undefined), null);
});

test("two windows: commands from both reach the owner's single runtime in order; no second runtime starts", async () => {
  const main = fakeMain();
  const a = fakeRuntime("A");
  const b = fakeRuntime("B");
  const windowA = routeLocalRuntimeThroughPeers(a.service, main.brokerFor("A", a.service));
  const windowB = routeLocalRuntimeThroughPeers(b.service, main.brokerFor("B", b.service));
  await windowA.listSessions({ workspacePath: K } as never);
  // Both windows send at the same moment.
  const [fromA, fromB] = await Promise.all([
    windowA.sendConversationCommandV4({ workspacePath: K, command: "a" } as never),
    windowB.sendConversationCommandV4({ workspacePath: K, command: "b" } as never),
  ]);
  assert.deepEqual([fromA, fromB].map((ack) => (ack as unknown as { runtime: string }).runtime), ["A", "A"]);
  assert.deepEqual(
    a.calls.filter((entry) => entry.method === "sendConversationCommandV4").map((entry) => (entry.params as { command: string }).command),
    ["a", "b"],
    "one ordered command stream",
  );
  assert.equal(b.calls.length, 0, "window B's Host never touched its own runtime for the shared project");
  assert.deepEqual(main.requests, [{ hostName: "A", key: K }, { hostName: "B", key: K }]);
});

test("without the router each window drives its own runtime (the row 3366 defect)", async () => {
  const a = fakeRuntime("A");
  const b = fakeRuntime("B");
  const windowA = routeLocalRuntimeThroughPeers(a.service, undefined);
  const windowB = routeLocalRuntimeThroughPeers(b.service, undefined);
  await windowA.sendConversationCommandV4({ workspacePath: K } as never);
  await windowB.sendConversationCommandV4({ workspacePath: K } as never);
  assert.equal(a.calls.length, 1);
  assert.equal(b.calls.length, 1, "two runtimes hold the same task, so neither window sees the other's turn");
});

test("concurrent first calls ask Main once; other projects and remote ones stay on this Host", async () => {
  const main = fakeMain();
  const a = fakeRuntime("A");
  const b = fakeRuntime("B");
  routeLocalRuntimeThroughPeers(a.service, main.brokerFor("A", a.service));
  await main.brokerFor("A", a.service).acquire(K);
  const windowB = routeLocalRuntimeThroughPeers(b.service, main.brokerFor("B", b.service));
  await Promise.all([
    windowB.listSessions({ workspacePath: K } as never),
    windowB.listSessions({ workspacePath: K } as never),
    windowB.listSessions({ workspacePath: "/Users/dev/other" } as never),
    windowB.listSessions({ workspacePath: "/srv/x", workspaceIdentity: "remote:ssh:alpha:22:dev:/srv/x" } as never),
  ]);
  assert.equal(main.requests.filter((entry) => entry.hostName === "B" && entry.key === K).length, 1);
  assert.equal(a.calls.filter((entry) => entry.method === "listSessions").length, 2);
  assert.deepEqual(
    b.calls.map((entry) => (entry.params as { workspacePath: string }).workspacePath).sort(),
    ["/Users/dev/other", "/srv/x"],
  );
});

test("live frames: a subscription made before the route is known attaches to the owner; one disposed early never does", async () => {
  const main = fakeMain();
  const a = fakeRuntime("A");
  const b = fakeRuntime("B");
  await main.brokerFor("A", a.service).acquire(K);
  const windowB = routeLocalRuntimeThroughPeers(b.service, main.brokerFor("B", b.service));
  const seen: string[] = [];
  const subscription = windowB.onDynamicConversationFrame({ workspacePath: K } as never)((frame) => seen.push(frame as unknown as string));
  const early = windowB.onDynamicConversationFrame({ workspacePath: K, subscriptionId: "early" } as never)(() => assert.fail("disposed"));
  early.dispose();
  await new Promise((resolve) => setImmediate(resolve));
  a.frames.fire("delta-1");
  a.frames.fire("delta-2");
  assert.deepEqual(seen, ["delta-1", "delta-2"]);
  subscription.dispose();
  a.frames.fire("delta-3");
  assert.deepEqual(seen, ["delta-1", "delta-2"]);
});

test("owner lost mid-turn: a synthetic restart makes subscribers resync, and the next call makes this Host the owner", async () => {
  const main = fakeMain();
  const a = fakeRuntime("A");
  const b = fakeRuntime("B");
  await main.brokerFor("A", a.service).acquire(K);
  const windowB = routeLocalRuntimeThroughPeers(b.service, main.brokerFor("B", b.service));
  const restarts: Array<{ workspaceKey: string }> = [];
  windowB.onAgentRuntimeRestarted((event) => restarts.push(event));
  await windowB.listSessions({ workspacePath: K } as never);
  // The owner's own restarts for the routed project reach window B; its other projects do not.
  a.restarts.fire({ workspaceKey: K });
  a.restarts.fire({ workspaceKey: "/Users/dev/only-in-a" });
  assert.deepEqual(restarts.map((event) => event.workspaceKey), [K]);
  const initialized: unknown[] = [];
  (b.service as unknown as { initialize: (params: unknown) => Promise<void> }).initialize = async (params) => {
    initialized.push(params);
  };
  const requestsBefore = main.requests.length;
  main.ownerLost(K);
  assert.equal(restarts.length, 2);
  assert.equal(restarts[1]!.workspaceKey, K);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(main.requests.slice(requestsBefore), [{ hostName: "B", key: K }], "window B asked Main again at once");
  assert.deepEqual(initialized, [{ workspacePath: K }], "as the new owner, window B started its own runtime");
  const after = await windowB.listSessions({ workspacePath: K } as never);
  assert.deepEqual(after, ["B"], "window B now owns the project and runs it itself");
});

test("Main unreachable: requests fail closed and can retry after a new decision", async () => {
  const b = fakeRuntime("B");
  let calls = 0;
  const windowB = routeLocalRuntimeThroughPeers(b.service, {
    acquire: async () => {
      if (++calls === 1) throw new Error("closed");
      return { role: "owner" };
    },
  });
  await assert.rejects(windowB.listSessions({ workspacePath: K } as never), /closed/u);
  assert.equal(b.calls.length, 0);
  assert.equal(ownedAgentForPeer(windowB, K), undefined);
  assert.deepEqual(await windowB.listSessions({ workspacePath: K } as never), ["B"]);
  assert.equal(ownedAgentForPeer(windowB, K), b.service);
  assert.equal(calls, 2);
});

test("Host-only operations refuse a project whose runtime is in another window", async () => {
  const main = fakeMain();
  const a = fakeRuntime("A");
  const b = fakeRuntime("B");
  const granted: unknown[] = [];
  agentInternalPorts.set(b.service, {
    terminalHandoffGrant: async (params: unknown) => {
      granted.push(params);
      return { ok: true } as never;
    },
  } as unknown as OrvletAgentInternalPort);
  await main.brokerFor("A", a.service).acquire(K);
  const windowB = routeLocalRuntimeThroughPeers(b.service, main.brokerFor("B", b.service));
  const port = getOrvletAgentInternalPort(windowB);
  assert.ok(port);
  await assert.rejects(port.terminalHandoffGrant({ workspacePath: K, sessionId: "s" } as never), /another Orvlet window/u);
  await port.terminalHandoffGrant({ workspacePath: "/Users/dev/other", sessionId: "s" } as never);
  assert.equal(granted.length, 1);
});

/** An owner runtime behind the real trusted-host-relay scope; records the connection each subscription lands on. */
function relayedOwner() {
  const subscriptions: Array<{ subscriptionId: string; connectionId: string }> = [];
  const base = {
    subscribeSessionsIndexV4: async (params: unknown) => {
      const connectionId = readTrustedOrvletAgentV4Connection(params)?.connectionId ?? "none";
      const subscriptionId = `sub-${subscriptions.length + 1}`;
      subscriptions.push({ subscriptionId, connectionId });
      return { ack: { subscriptionId } };
    },
    onDynamicSessionsIndexFrame: () => new Emitter<unknown>().event,
    onAgentRuntimeRestarted: () => ({ dispose: () => undefined }),
  } as unknown as IOrvletAgentService;
  const scope = createOrvletAgentConnectionScope(base, {
    connectionId: "peer-port-1",
    clientMode: "desktop-continuous",
    role: "trusted-host-relay",
  });
  return { scope, subscriptions };
}

test("a peer Host's in-process consumers keep separate subscriptions on the owner's runtime", async () => {
  // Without the router's subscriber naming, the relay strips subscriberScope and both consumers share one connection.
  const direct = relayedOwner();
  for (const subscriberScope of ["task-index", "window-controller"]) {
    await direct.scope.service.subscribeSessionsIndexV4({ workspacePath: K, subscriberScope } as never);
  }
  assert.equal(new Set(direct.subscriptions.map((entry) => entry.connectionId)).size, 1, "the defect: one shared connection");

  const owner = relayedOwner();
  const peer = fakePeer(owner.scope.service);
  const ownCalls: unknown[] = [];
  const own = { subscribeSessionsIndexV4: async (params: unknown) => ownCalls.push(params) } as unknown as IOrvletAgentService;
  const routed = routeLocalRuntimeThroughPeers(own, { acquire: async () => ({ role: "peer", peer }) });
  for (const subscriberScope of ["task-index", "window-controller"]) {
    await routed.subscribeSessionsIndexV4({ workspacePath: K, subscriberScope } as never);
  }
  const connections = owner.subscriptions.map((entry) => entry.connectionId);
  assert.equal(new Set(connections).size, 2, "each consumer has its own connection on the owner");
  assert.ok(connections.every((id) => id.startsWith("relay:")), "both stay inside the relay's namespace");
  assert.equal(ownCalls.length, 0, "nothing ran on window B's own runtime");
});

test("a window that joins a running owner learns its runtime is available, and unavailable when the owner goes", async () => {
  const ownerLifecycle = new Emitter<unknown>();
  const ownerService = {
    getWorkspaceRuntimeIdentity: async () => ({ generation: 4, identity: "owner-runtime", workspaceKey: K }),
    listSessions: async () => ["A"],
    getAppUsageStats: async (params: unknown) => params,
    onAgentRuntimeLifecycle: (listener: (event: unknown) => void) => ownerLifecycle.event(listener),
  } as unknown as IOrvletAgentService;
  const peer = fakePeer(ownerService);
  const own = {
    listSessions: async () => ["B"],
    getAppUsageStats: async () => { throw new Error("no_active_workspace"); },
    onAgentRuntimeLifecycle: () => ({ dispose: () => undefined }),
    onAgentRuntimeRestarted: () => ({ dispose: () => undefined }),
  } as unknown as IOrvletAgentService;
  const routed = routeLocalRuntimeThroughPeers(own, { acquire: async () => ({ role: "peer", peer }) });
  const seen: Array<{ state: string; generation: number; workspaceKey: string }> = [];
  routed.onAgentRuntimeLifecycle!((event) => seen.push({ state: event.state, generation: event.runtimeIdentity.generation, workspaceKey: event.workspaceKey }));
  const restarts: string[] = [];
  routed.onAgentRuntimeRestarted((event) => restarts.push(event.workspaceKey));
  assert.deepEqual(await routed.listSessions({ workspacePath: K } as never), ["A"]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(seen, [{ state: "available", generation: 4, workspaceKey: K }], "the owner's running runtime is replayed once");
  assert.deepEqual(await routed.getAppUsageStats({ range: "week" } as never), { range: "week", workspacePath: K });
  peer.lose();
  assert.deepEqual(seen.at(-1), { state: "unavailable", generation: 4, workspaceKey: K });
  assert.deepEqual(restarts, [K]);
});

test("a frame subscription made while relaying follows the project to this window when the owner goes away", async () => {
  const main = fakeMain();
  const a = fakeRuntime("A");
  const b = fakeRuntime("B");
  (b.service as unknown as { initialize: () => Promise<void> }).initialize = async () => undefined;
  await main.brokerFor("A", a.service).acquire(K);
  const windowB = routeLocalRuntimeThroughPeers(b.service, main.brokerFor("B", b.service));
  await windowB.listSessions({ workspacePath: K } as never);
  const frames: string[] = [];
  windowB.onDynamicConversationFrame({ workspacePath: K } as never)((frame) => frames.push(String(frame)));
  a.frames.fire("from A");
  main.ownerLost(K);
  await new Promise((resolve) => setImmediate(resolve));
  a.frames.fire("late from A");
  b.frames.fire("from B");
  assert.deepEqual(frames, ["from A", "from B"], "after the takeover, frames come from window B's own runtime only");
});

test("the owner serves only the assigned key and never another router, a Host-wide call or remote target", async () => {
  const a = fakeRuntime("A");
  const b = fakeRuntime("B");
  const main = fakeMain();
  const own = routeLocalRuntimeThroughPeers(a.service, main.brokerFor("A", a.service));
  const peer = routeLocalRuntimeThroughPeers(b.service, main.brokerFor("B", b.service));
  await own.listSessions({ workspacePath: K } as never);
  await peer.listSessions({ workspacePath: K } as never);
  assert.equal(ownedAgentForPeer(peer, K), undefined);
  assert.equal(ownedAgentForPeer(own, K), a.service);
  const first = retainPeerProject(own, K);
  const second = retainPeerProject(own, K);
  assert.equal(isLocalRuntimeObserver(own, {workspacePath: K}), false);
  assert.equal(isLocalRuntimeObserver(peer, {workspacePath: K}), true);
  assert.equal(mayReleaseLocalPreparation(peer, {workspacePath: K}), false);
  first.dispose();
  first.dispose();
  assert.equal(mayReleaseLocalPreparation(own, {workspacePath: K}), false);
  second.dispose();
  assert.equal(mayReleaseLocalPreparation(own, {workspacePath: K}), true);
  const channel = createLocalRuntimePeerChannel(a.service, K);
  const target = { workspacePath: K };
  assert.deepEqual(await channel.call("p", "listSessions", [target]), ["A"]);
  for (const params of [
    { workspacePath: "/other" }, { ...target, workspaceIdentity: "remote:ssh:elsewhere" },
    { ...target, remoteSessionId: "other" }, { ...target, workspaceIdentity: "other" },
  ]) {
    await assert.rejects(channel.call("p", "listSessions", [params]), /assigned local project/u);
    assert.throws(() => channel.listen("p", "onDynamicConversationFrame", params), /assigned local project/u);
  }
  for (const command of ["disposeAll", "toString", "notifyPowerResumed", "onAgentRuntimeRestarted"]) {
    await assert.rejects(channel.call("p", command, [target]), /Host-wide/u);
  }
  assert.equal(a.calls.length, 3);
  const keys: string[] = [];
  const subscription = channel.listen<{workspaceKey: string}>("p", "onAgentRuntimeRestarted")((e) => keys.push(e.workspaceKey));
  a.restarts.fire({ workspaceKey: "/elsewhere" });
  a.restarts.fire({ workspaceKey: K });
  subscription.dispose();
  a.restarts.fire({ workspaceKey: K });
  assert.deepEqual(keys, [K]);
});
