// One agent runtime per local project across main windows (specs/desktop-windows.md, "The same local
// project in two windows"). Each main window has its own Local Host. The first Host that needs a runtime
// for a local workspace key owns it; Main hands every later Host a private port to the owner, and this
// router sends that workspace's agent calls and events there, the same way a Host relays to a remote
// server (trusted-host-relay connection scope). Remote workspace identities are never routed here.
import { Emitter, ProxyChannel, type Event, type IServerChannel, type IDisposable } from "@orvlet/rpc";
import { isRemoteWorkspaceIdentity } from "@orvlet/shared";
import type {
  IOrvletAgentService,
  OrvletAgentRuntimeLifecycleEvent,
  OrvletAgentWorkspaceTarget,
} from "./orvletAgent.js";
import { withRelayedSubscriberScope } from "./orvletAgentConnectionScope.js";
import { agentInternalPorts, type OrvletAgentInternalPort } from "./orvletAgentInternalPorts.js";

/** A peer route: the owner Host's agent service, seen through a Main-created port. */
export interface LocalRuntimePeer {
  readonly service: IOrvletAgentService;
  /** Fires once when the owner Host or the port goes away. */
  readonly onLost: Event<void>;
  dispose(): void;
}

export type LocalRuntimeOwnership = { role: "owner" } | { role: "peer"; peer: LocalRuntimePeer };

/** Main's answer for one local workspace key (Host side: host/localRuntimePeers.ts). */
export interface LocalRuntimePeerBroker {
  acquire(workspaceKey: string): Promise<LocalRuntimeOwnership>;
}

type RouteState =
  | { kind: "pending"; ready: Promise<RouteState> }
  | { kind: "owner" }
  | { kind: "peer"; peer: LocalRuntimePeer; lost: IDisposable };

/** The local workspace key of a call's first argument, or null when it is not a local workspace call. */
export function localRuntimeRouteKey(params: unknown): string | null {
  if (typeof params !== "object" || params === null) return null;
  const target = params as { workspacePath?: unknown; workspaceIdentity?: unknown; remoteSessionId?: unknown };
  if (typeof target.workspacePath !== "string" || target.workspacePath.length === 0) return null;
  const identity = typeof target.workspaceIdentity === "string" ? target.workspaceIdentity.trim() : "";
  const key = identity || target.workspacePath;
  if (key.trim().startsWith("remote:") || isRemoteWorkspaceIdentity(key)) return null;
  if (typeof target.remoteSessionId === "string" && target.remoteSessionId.trim()) return null;
  return key;
}

// A peer port can expose only this Host's own service. Never serve the router to another Host.
const owners = new WeakMap<IOrvletAgentService, (key: string) => IOrvletAgentService | undefined>();
export function ownedAgentForPeer(router: IOrvletAgentService, key: string) {
  return owners.get(router)?.(key);
}

const readers = new WeakMap<IOrvletAgentService, Map<string, number>>();

export function retainPeerProject(router: IOrvletAgentService, key: string): IDisposable {
  const counts = readers.get(router) ?? new Map<string, number>();
  readers.set(router, counts);
  counts.set(key, (counts.get(key) ?? 0) + 1);
  let released = false;
  return { dispose() {
    if (released) return;
    released = true;
    const next = (counts.get(key) ?? 1) - 1;
    if (next) counts.set(key, next);
    else counts.delete(key);
  } };
}

export function isLocalRuntimeObserver(service: IOrvletAgentService, target: unknown): boolean {
  const key = localRuntimeRouteKey(target);
  return Boolean(key && owners.has(service) && !ownedAgentForPeer(service, key));
}

export function mayReleaseLocalPreparation(service: IOrvletAgentService, target: unknown): boolean {
  const key = localRuntimeRouteKey(target);
  return !key || (!isLocalRuntimeObserver(service, target) && !readers.get(service)?.has(key));
}

const PEER_HOST_CONNECTION_ID = "local-peer-host";
const RUNTIME_EVENTS = new Set(["onAgentRuntimeRestarted", "onAgentRuntimeLifecycle"]);

/**
 * Wraps a Host's agent service. Calls for a workspace another Host owns go to that Host; everything else,
 * and every call made while this Host owns the workspace, goes to `base` unchanged. When the owner goes
 * away the route is forgotten and a synthetic runtime restart for the workspace makes every subscriber
 * resubscribe; the next call asks Main again and usually makes this Host the owner.
 */
export function routeLocalRuntimeThroughPeers(
  base: IOrvletAgentService,
  broker: LocalRuntimePeerBroker | undefined,
  log?: (message: string, details: Record<string, unknown>) => void,
): IOrvletAgentService {
  if (!broker) return base;
  const routes = new Map<string, RouteState>();
  const restarted = new Emitter<{ workspaceKey: string; runtimeIdentity?: string }>();
  const peerAdded = new Emitter<LocalRuntimePeer>();
  // Lifecycle subscribers (task-index syncer, window observer) start ingesting on "available". The owner's
  // runtime announced itself before this Host joined, so the router replays it, and reports "unavailable"
  // when the owner goes away.
  const lifecycle = new Emitter<OrvletAgentRuntimeLifecycleEvent>();
  const lastLifecycle = new Map<string, OrvletAgentRuntimeLifecycleEvent>();
  const targets = new Map<string, OrvletAgentWorkspaceTarget>();
  // A settled route (owner or peer) for a key; per-workspace event subscriptions rebind to it.
  const routeSettled = new Emitter<{ key: string; state: RouteState }>();
  let lostGeneration = 0;

  const peerKeys = (peer: LocalRuntimePeer): Set<string> => {
    const keys = new Set<string>();
    for (const [key, state] of routes) if (state.kind === "peer" && state.peer === peer) keys.add(key);
    return keys;
  };

  const announcePeerRuntime = (key: string, peer: LocalRuntimePeer, target: OrvletAgentWorkspaceTarget) => {
    const query = (peer.service as Partial<IOrvletAgentService>).getWorkspaceRuntimeIdentity;
    if (typeof query !== "function") return;
    void query.call(peer.service, { workspacePath: target.workspacePath, ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}) }).then(
      (runtimeIdentity) => {
        const state = routes.get(key);
        if (state?.kind !== "peer" || state.peer !== peer || lastLifecycle.has(key)) return;
        const event: OrvletAgentRuntimeLifecycleEvent = { ...target, workspaceKey: key, runtimeIdentity, state: "available" };
        lastLifecycle.set(key, event);
        log?.("replayed the owner's running agent to this window", { generation: runtimeIdentity.generation });
        lifecycle.fire(event);
      },
      // No runtime at the owner yet: its own "available" arrives through the peer when it starts.
      () => log?.("the owner has no running agent yet for this project", {}),
    );
  };

  /** After the owner went away: ask Main again at once and, as the new owner, start this Host's runtime. */
  const takeOver = (key: string) => {
    const target = targets.get(key);
    if (!target) return;
    void settle(key, target)
      .then((state) => (state.kind === "owner" ? invoke(base, "initialize", [target]) : undefined))
      .catch(() => log?.("could not start this window's agent after the owner went away", {}));
  };

  const settle = (key: string, target?: OrvletAgentWorkspaceTarget): Promise<RouteState> => {
    if (target && !targets.has(key)) {
      targets.set(key, { workspacePath: target.workspacePath, ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}) });
    }
    const current = routes.get(key);
    if (current?.kind === "pending") return current.ready;
    if (current) return Promise.resolve(current);
    const ready = broker.acquire(key).then(
      (ownership): RouteState => {
        if (ownership.role === "owner") {
          const state: RouteState = { kind: "owner" };
          routes.set(key, state);
          routeSettled.fire({ key, state });
          return state;
        }
        const { peer } = ownership;
        const lost = peer.onLost(() => forget(key, peer));
        const state: RouteState = { kind: "peer", peer, lost };
        routes.set(key, state);
        routeSettled.fire({ key, state });
        log?.("local runtime routed to the owner window's Host", {});
        peerAdded.fire(peer);
        if (target) announcePeerRuntime(key, peer, target);
        return state;
      },
      (error: unknown): RouteState => {
        routes.delete(key);
        log?.("local runtime owner lookup failed, waiting for a fresh request", {});
        throw error;
      },
    );
    routes.set(key, { kind: "pending", ready });
    return ready;
  };

  const forget = (key: string, peer: LocalRuntimePeer) => {
    const state = routes.get(key);
    if (state?.kind !== "peer" || state.peer !== peer) return;
    state.lost.dispose();
    routes.delete(key);
    lostGeneration += 1;
    log?.("owner window's Host went away; the next call picks a new owner", {});
    const last = lastLifecycle.get(key);
    lastLifecycle.delete(key);
    if (last?.state === "available") lifecycle.fire({ ...last, state: "unavailable" });
    restarted.fire({ workspaceKey: key, runtimeIdentity: `peer-owner-lost:${lostGeneration}` });
    takeOver(key);
  };

  // In-process consumers (syncer, window observer) keep distinct connections on the owner's runtime.
  const toPeer = (peer: LocalRuntimePeer, name: string, args: unknown[]): unknown =>
    invoke(peer.service, name, [withRelayedSubscriberScope(args[0], PEER_HOST_CONNECTION_ID), ...args.slice(1)]);
  const invokeFor = (state: RouteState, name: string, args: unknown[]): unknown =>
    state.kind === "peer" ? toPeer(state.peer, name, args) : invoke(base, name, args);
  const serviceFor = (state: RouteState): IOrvletAgentService =>
    state.kind === "peer" ? state.peer.service : base;

  const call = (name: string, args: unknown[]): unknown => {
    if (name === "getAppUsageStats") {
      // App-wide totals come from the same profile database through any already running client.
      return base.getAppUsageStats(args[0] as Parameters<IOrvletAgentService["getAppUsageStats"]>[0]).catch((error: unknown) => {
        if (error instanceof Error && error.message === "no_active_workspace") {
          for (const [key, state] of routes) {
            const target = targets.get(key);
            if (target && state.kind === "peer" && lastLifecycle.get(key)?.state === "available") {
              return invoke(state.peer.service, name, [{ ...args[0] as object, ...target }]);
            }
          }
        }
        throw error;
      });
    }
    const key = localRuntimeRouteKey(args[0]);
    const known = key ? routes.get(key) : undefined;
    if (!key || known?.kind === "owner") return invoke(base, name, args);
    if (known?.kind === "peer") return toPeer(known.peer, name, args);
    return settle(key, args[0] as OrvletAgentWorkspaceTarget).then((state) => invokeFor(state, name, args));
  };

  const dynamicEvent = (name: string, args: unknown[]): Event<unknown> => {
    const key = localRuntimeRouteKey(args[0]);
    // A Host that owns the key keeps it until it closes, so its subscriptions never move.
    if (!key || routes.get(key)?.kind === "owner") return invoke(base, name, args) as Event<unknown>;
    // Peer or not yet known: follow the route, including the move to this Host when the owner goes away.
    return (listener) => {
      let inner: IDisposable | null = null;
      let disposed = false;
      const bind = (state: RouteState) => {
        if (disposed) return;
        try {
          inner?.dispose();
        } catch {
          // The old owner's port is already closed.
        }
        inner = (invoke(serviceFor(state), name, args) as Event<unknown>)(listener);
      };
      const settled = routeSettled.event((event) => {
        if (event.key === key) bind(event.state);
      });
      const current = routes.get(key);
      if (current && current.kind !== "pending") bind(current);
      else void settle(key, args[0] as OrvletAgentWorkspaceTarget).catch(() => undefined);
      return {
        dispose: () => {
          disposed = true;
          settled.dispose();
          inner?.dispose();
        },
      };
    };
  };

  /** Runtime events: this Host's own, plus each peer's for the workspaces routed to it, plus synthetic restarts. */
  const runtimeEvent = (name: string): ((listener: (event: unknown) => void) => IDisposable) | undefined => {
    const own = (base as unknown as Record<string, unknown>)[name];
    if (typeof own !== "function" && name !== "onAgentRuntimeRestarted") return undefined;
    return (listener) => {
      const disposables: IDisposable[] = [];
      if (typeof own === "function") disposables.push((own as (l: (e: unknown) => void) => IDisposable).call(base, listener));
      const subscriptions = new Map<LocalRuntimePeer, IDisposable>();
      const subscribePeer = (peer: LocalRuntimePeer) => {
        if (subscriptions.has(peer)) return;
        const source = (peer.service as unknown as Record<string, unknown>)[name];
        if (typeof source !== "function") return;
        const subscription = (source as (l: (e: unknown) => void) => IDisposable).call(peer.service, (event: unknown) => {
            const key = (event as { workspaceKey?: unknown } | null)?.workspaceKey;
            if (typeof key !== "string" || !peerKeys(peer).has(key)) return;
            if (name === "onAgentRuntimeLifecycle") lastLifecycle.set(key, event as OrvletAgentRuntimeLifecycleEvent);
            listener(event);
        });
        const lost = peer.onLost(() => {
          subscriptions.get(peer)?.dispose();
          subscriptions.delete(peer);
        });
        subscriptions.set(peer, { dispose: () => { lost.dispose(); subscription.dispose(); } });
      };
      for (const state of routes.values()) if (state.kind === "peer") subscribePeer(state.peer);
      disposables.push(peerAdded.event(subscribePeer), {
        dispose() {
          for (const subscription of subscriptions.values()) subscription.dispose();
          subscriptions.clear();
        },
      });
      if (name === "onAgentRuntimeRestarted") disposables.push(restarted.event(listener));
      if (name === "onAgentRuntimeLifecycle") disposables.push(lifecycle.event(listener));
      return { dispose: () => disposables.splice(0).forEach((disposable) => disposable.dispose()) };
    };
  };

  const router = new Proxy(base, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof property !== "string") return value;
      if (RUNTIME_EVENTS.has(property)) return runtimeEvent(property);
      if (typeof value !== "function") return value;
      if (property.startsWith("onDynamic")) return (...args: unknown[]) => dynamicEvent(property, args);
      return (...args: unknown[]) => call(property, args);
    },
  });

  owners.set(router, (key) => routes.get(key)?.kind === "owner" ? base : undefined);
  const basePort = agentInternalPorts.get(base);
  if (basePort) agentInternalPorts.set(router, routeInternalPort(basePort, settle));
  return router;
}

function invoke(service: IOrvletAgentService, name: string, args: unknown[]): unknown {
  const method = (service as unknown as Record<string, unknown>)[name];
  if (typeof method !== "function") throw new Error(`${name} is not available on this agent runtime`);
  return (method as (...values: unknown[]) => unknown).apply(service, args);
}

/** Host-only operations (terminal handoff tokens, profiled automations) never cross to another Host. */
function routeInternalPort(
  port: OrvletAgentInternalPort,
  settle: (key: string, target: OrvletAgentWorkspaceTarget) => Promise<RouteState>,
): OrvletAgentInternalPort {
  const refuseIfPeer = async (params: unknown) => {
    const key = localRuntimeRouteKey(params);
    if (key && (await settle(key, params as OrvletAgentWorkspaceTarget)).kind !== "owner") {
      throw new Error("This project's agent runs in another Orvlet window; use that window for this action.");
    }
  };
  const wrapped = {} as Record<string, unknown>;
  for (const name of Object.keys(port) as Array<keyof OrvletAgentInternalPort>) {
    const method = port[name] as (params: unknown) => unknown;
    wrapped[name] = async (params: unknown) => {
      await refuseIfPeer(params);
      return method.call(port, params);
    };
  }
  return wrapped as unknown as OrvletAgentInternalPort;
}

const HOST_ONLY = new Set([
  "disposeAll", "syncAppRuntimePreferences", "collectLocalRuntimeChildProcesses", "notifyPowerResumed",
  "helloConversationV4", "initializeConversationV4",
]);

/** Check before entering the owner's connection scope, including when a peer misroutes a request. */
export function createLocalRuntimePeerChannel(service: IOrvletAgentService, key: string): IServerChannel {
  const channel = ProxyChannel.fromService<string>(service);
  const check = (params: unknown) => {
    if (localRuntimeRouteKey(params) !== key) throw new Error("This connection only serves its assigned local project.");
  };
  return {
    async call<T>(ctx: string, command: string, args?: unknown[]): Promise<T> {
      if (!Array.isArray(args) || Object.hasOwn(Object.prototype, command) || HOST_ONLY.has(command) || /^on[A-Z]/u.test(command)) {
        throw new Error("Host-wide operations cannot be forwarded to another window.");
      }
      check(args[0]);
      return channel.call<T>(ctx, command, args);
    },
    listen<T>(ctx: string, event: string, params?: unknown): Event<T> {
      const source = () => channel.listen<T>(ctx, event, params);
      if (RUNTIME_EVENTS.has(event)) {
        return (listener) => source()((data) => {
          if ((data as { workspaceKey?: unknown } | null)?.workspaceKey === key) listener(data);
        });
      }
      if (!event.startsWith("onDynamic")) throw new Error("Unknown local project event.");
      check(params);
      return source();
    },
  };
}
