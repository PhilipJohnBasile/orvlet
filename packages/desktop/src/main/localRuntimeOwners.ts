// Main's part of "The same local project in two windows" (specs/desktop-windows.md): it remembers which
// main-window Host runs the agent for each local workspace key and, for every later Host, creates a
// private port pair between that Host and the owner. When an owner goes away its keys drain until the
// old Host and every agent process it started have exited, so two agents never hold one project. Main
// holds no task or session state and never reads the traffic on those ports.
import { randomUUID } from "node:crypto";
import { HostMessageTypes, HostResponseTypes } from "@orvlet/shared";
import { localRuntimeOwnerRequestSchema } from "@orvlet/shared/local-runtime-owners";

interface PortLike {
  close(): void;
}

export interface LocalRuntimeOwnerChild {
  postMessage(message: unknown, transfer?: PortLike[]): void;
  on(event: "message", listener: (message: unknown) => void): unknown;
  off?(event: "message", listener: (message: unknown) => void): unknown;
  once(event: "exit", listener: () => void): unknown;
}

interface RegisteredHost {
  child: LocalRuntimeOwnerChild;
  onMessage: (message: unknown) => void;
}

export interface LocalRuntimeOwnersDeps {
  createChannel(): { port1: PortLike; port2: PortLike };
  log?(message: string, details: Record<string, unknown>): void;
  /** Whether a process still exists (default: signal 0). */
  isAlive?(pid: number): boolean;
  wait?(ms: number): Promise<void>;
  now?(): number;
}

/** Bounds of the drain (specs/desktop-windows.md, "Never two agents for one project"). */
export const LOCAL_RUNTIME_DRAIN = { hostExitMs: 8_000, agentExitMs: 4_000, pollMs: 100 } as const;

const defaultIsAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
};

type Waiting = { hostId: string; requestId: string };
interface Closing {
  child: LocalRuntimeOwnerChild;
  waiting: Waiting[];
  timedOut: boolean;
}

export class LocalRuntimeOwners {
  private readonly hosts = new Map<string, RegisteredHost>();
  private readonly owners = new Map<string, string>();
  /** workspace key → peer host ids that were handed a port to its owner. */
  private readonly peers = new Map<string, Set<string>>();
  /** Agent pids each Host reported, kept after the Host is unregistered until they are confirmed gone. */
  private readonly agentPids = new Map<LocalRuntimeOwnerChild, Set<number>>();
  private readonly exited = new WeakSet<LocalRuntimeOwnerChild>();
  private readonly draining = new Map<string, Closing>();

  constructor(private readonly deps: LocalRuntimeOwnersDeps) {}

  registerHost(hostId: string, child: LocalRuntimeOwnerChild): void {
    if (this.hosts.has(hostId)) this.unregisterHost(hostId);
    const onMessage = (message: unknown) => {
      if (this.hosts.get(hostId)?.child === child) this.handle(hostId, message);
    };
    this.hosts.set(hostId, { child, onMessage });
    this.agentPids.set(child, new Set());
    child.on("message", onMessage);
    child.once("exit", () => {
      this.exited.add(child);
      if (this.hosts.get(hostId)?.child === child) this.unregisterHost(hostId);
      if (![...this.draining.values()].some((closing) => closing.child === child)) this.agentPids.delete(child);
    });
  }

  /** Track late spawns between a close request and actual process exit. */
  agentSpawned(child: LocalRuntimeOwnerChild, pid: number): void {
    if (!this.exited.has(child) && Number.isSafeInteger(pid) && pid > 0) this.agentPids.get(child)?.add(pid);
  }

  /** A Host reported that one of its agent processes exited (`agent-process-exited`). */
  agentExited(child: LocalRuntimeOwnerChild, pid: number): void {
    this.agentPids.get(child)?.delete(pid);
  }

  unregisterHost(hostId: string): void {
    const host = this.hosts.get(hostId);
    if (!host) return;
    host.child.off?.("message", host.onMessage);
    this.hosts.delete(hostId);
    for (const peerIds of this.peers.values()) peerIds.delete(hostId);
    for (const { waiting: queue } of this.draining.values()) {
      for (let index = queue.length - 1; index >= 0; index -= 1) if (queue[index]!.hostId === hostId) queue.splice(index, 1);
    }
    const keys: string[] = [];
    for (const [key, owner] of [...this.owners]) {
      if (owner !== hostId) continue;
      this.owners.delete(key);
      this.draining.set(key, { child: host.child, waiting: [], timedOut: false });
      keys.push(key);
      for (const peerId of this.peers.get(key) ?? []) {
        this.post(peerId, { type: HostMessageTypes.LocalRuntimeOwnerLost, workspaceKey: key });
      }
      this.peers.delete(key);
      this.deps.log?.("[local-runtime] owner Host closing; its project waits until its agent has stopped", {});
    }
    if (keys.length > 0) void this.drain(host.child, keys);
  }

  /** Main is closing this Host's process: stop handing it out now; the keys drain until it has exited. */
  releaseHostProcess(child: LocalRuntimeOwnerChild): void {
    for (const [hostId, host] of this.hosts) if (host.child === child) this.unregisterHost(hostId);
  }

  /** For tests and diagnostics: key → owner host id. */
  ownersSnapshot(): Record<string, string> {
    return Object.fromEntries(this.owners);
  }

  /** For tests and diagnostics: keys still waiting for an old owner's agent. */
  drainingSnapshot(): string[] {
    return [...this.draining.keys()];
  }

  private stopped(child: LocalRuntimeOwnerChild): boolean {
    if (!this.exited.has(child)) return false;
    const alive = this.deps.isAlive ?? defaultIsAlive;
    const pids = this.agentPids.get(child);
    if (pids) for (const pid of pids) if (!alive(pid)) pids.delete(pid);
    return !pids?.size;
  }

  private finish(child: LocalRuntimeOwnerChild, keys: string[]): void {
    this.agentPids.delete(child);
    for (const key of keys) {
      const entry = this.draining.get(key);
      if (entry?.child !== child) continue;
      this.draining.delete(key);
      for (const { hostId, requestId } of entry.waiting) this.answer(hostId, requestId, key);
    }
  }

  private async drain(child: LocalRuntimeOwnerChild, keys: string[]): Promise<void> {
    const wait = this.deps.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref()));
    const now = this.deps.now ?? Date.now;
    const started = now();
    while (!this.exited.has(child) && now() - started < LOCAL_RUNTIME_DRAIN.hostExitMs) {
      await wait(LOCAL_RUNTIME_DRAIN.pollMs);
    }
    const deadline = now() + LOCAL_RUNTIME_DRAIN.agentExitMs;
    while (this.exited.has(child) && !this.stopped(child) && now() < deadline) {
      await wait(LOCAL_RUNTIME_DRAIN.pollMs);
    }
    if (this.stopped(child)) {
      this.deps.log?.("[local-runtime] old owner stopped, handing the project over", { waitedMs: now() - started });
      this.finish(child, keys);
      return;
    }
    // A timeout bounds the request, never the old writer's exclusion. Recheck on the next request.
    this.deps.log?.("[local-runtime] old owner still active, transfer deferred", { waitedMs: now() - started });
    for (const key of keys) {
      const entry = this.draining.get(key);
      if (entry?.child !== child) continue;
      entry.timedOut = true;
      for (const { hostId, requestId } of entry.waiting.splice(0)) this.unavailable(hostId, requestId, key);
    }
  }

  private unavailable(hostId: string, requestId: string, workspaceKey: string): void {
    this.post(hostId, { type: HostMessageTypes.LocalRuntimeOwnerResult, requestId, workspaceKey, role: "unavailable" });
  }

  private handle(hostId: string, message: unknown): void {
    if ((message as { type?: unknown } | null)?.type !== HostResponseTypes.LocalRuntimeOwnerRequest) return;
    const parsed = localRuntimeOwnerRequestSchema.safeParse(message);
    if (!parsed.success) return;
    const { requestId, workspaceKey } = parsed.data;
    const closing = this.draining.get(workspaceKey);
    if (closing) {
      if (!closing.timedOut) {
        closing.waiting.push({ hostId, requestId });
        return;
      }
      if (!this.stopped(closing.child)) return this.unavailable(hostId, requestId, workspaceKey);
      const keys = [...this.draining].filter(([, entry]) => entry.child === closing.child).map(([key]) => key);
      this.finish(closing.child, keys);
    }
    this.answer(hostId, requestId, workspaceKey);
  }

  private answer(hostId: string, requestId: string, workspaceKey: string): void {
    if (!this.hosts.has(hostId)) return;
    const owner = this.owners.get(workspaceKey);
    if (!owner || owner === hostId || !this.hosts.has(owner)) {
      this.owners.set(workspaceKey, hostId);
      this.post(hostId, { type: HostMessageTypes.LocalRuntimeOwnerResult, requestId, workspaceKey, role: "owner" });
      return;
    }
    let ports: ReturnType<LocalRuntimeOwnersDeps["createChannel"]>;
    try {
      ports = this.deps.createChannel();
    } catch {
      return this.unavailable(hostId, requestId, workspaceKey);
    }
    const { port1, port2 } = ports;
    const attached = this.post(
      owner,
      { type: HostMessageTypes.LocalRuntimePeerAttach, attachmentId: randomUUID(), workspaceKey },
      [port2],
    );
    if (!attached) {
      port1.close();
      port2.close();
      return this.unavailable(hostId, requestId, workspaceKey);
    }
    const peerIds = this.peers.get(workspaceKey) ?? new Set<string>();
    peerIds.add(hostId);
    this.peers.set(workspaceKey, peerIds);
    if (!this.post(hostId, { type: HostMessageTypes.LocalRuntimeOwnerResult, requestId, workspaceKey, role: "peer" }, [port1])) {
      port1.close();
    }
    this.deps.log?.("[local-runtime] connected a window's Host to the project's owner Host", {});
  }

  private post(hostId: string, message: unknown, transfer?: PortLike[]): boolean {
    const host = this.hosts.get(hostId);
    if (!host) return false;
    try {
      if (transfer) host.child.postMessage(message, transfer);
      else host.child.postMessage(message);
      return true;
    } catch {
      return false;
    }
  }
}
