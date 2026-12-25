import { spawn, type ChildProcess } from "node:child_process";
import { networkInterfaces } from "node:os";
import {
  ORVLET_CLUSTER_WORKER_SERVICE_TYPE,
  ORVLET_ENGINE_CLUSTER_DISCOVERY_MAX_PEERS,
  buildOrvletBonjourPeer,
  buildOrvletClusterWorker,
  orvletEngineClusterWorkerDiscoveryResultSchema,
  type OrvletEngineClusterWorker,
  type OrvletEngineClusterWorkerDiscoveryResult,
  collectOrvletDnsSdInstances,
  orvletEngineClusterDiscoveryResultSchema,
  parseOrvletDnsSdResolveOutput,
  parseTailscaleStatusPeers,
  type OrvletEngineClusterDiscoveryResult,
} from "@orvlet/shared/orvlet-engine-cluster-discovery";

export const ORVLET_CLUSTER_DNS_SD_PATH = "/usr/bin/dns-sd";
export const ORVLET_CLUSTER_TAILSCALE_PATH = "tailscale";
export const ORVLET_CLUSTER_BROWSE_MS = 2_000;
export const ORVLET_CLUSTER_RESOLVE_MS = 1_000;
export const ORVLET_CLUSTER_TAILSCALE_MS = 1_500;
export const ORVLET_CLUSTER_RESOLVE_CONCURRENCY = 4;
const CHILD_KILL_GRACE_MS = 500;
const MAX_PROCESS_OUTPUT_BYTES = 256 * 1024;

export interface ClusterDiscoveryCommandResult {
  available: boolean;
  output: string;
  exitCode: number | null;
  timedOut: boolean;
  truncated: boolean;
}

export type ClusterDiscoveryCommandRunner = (
  executable: string,
  args: readonly string[],
  timeoutMs: number,
  done: (output: string) => boolean,
) => Promise<ClusterDiscoveryCommandResult>;

export interface OrvletEngineClusterDiscoveryOptions {
  dnsSdPath?: string;
  tailscalePath?: string;
  browseMs?: number;
  resolveMs?: number;
  tailscaleMs?: number;
  runCommand?: ClusterDiscoveryCommandRunner;
  ownAddresses?: () => readonly string[];
  now?: () => number;
}

/**
 * A single explicit, bounded browse. It lists public discovery facts only; it never
 * connects to a peer, authenticates, or saves a discovered address.
 */
export class OrvletEngineClusterDiscovery {
  private readonly children = new Set<ChildProcess>();
  private readonly runCommand: ClusterDiscoveryCommandRunner;
  private running: Promise<OrvletEngineClusterDiscoveryResult> | null = null;
  private runningLocalOnly: Promise<OrvletEngineClusterDiscoveryResult> | null = null;
  private disposed = false;

  constructor(private readonly options: OrvletEngineClusterDiscoveryOptions = {}) {
    this.runCommand =
      options.runCommand ??
      ((executable, args, timeoutMs, done) => this.run(executable, args, timeoutMs, done));
  }

  /**
   * Repeated clicks while a browse is running share one bounded result. `localOnly` (row 1198)
   * browses and resolves on mDNSResponder's local-only interface (`dns-sd -lo`), where a second
   * engine advertised on this Mac with `dns-sd -lo -R` is visible without touching a network
   * interface; it shares the same parser, TXT gate, bounds and no-probe rule as the normal browse.
   */
  browse(options: { localOnly?: boolean } = {}): Promise<OrvletEngineClusterDiscoveryResult> {
    if (this.disposed)
      return Promise.resolve(
        orvletEngineClusterDiscoveryUnavailableResult("Peer discovery has stopped."),
      );
    if (options.localOnly === true) {
      if (!this.runningLocalOnly) {
        this.runningLocalOnly = this.runBrowse(true).finally(() => {
          this.runningLocalOnly = null;
        });
      }
      return this.runningLocalOnly;
    }
    if (!this.running) {
      this.running = this.runBrowse(false).finally(() => {
        this.running = null;
      });
    }
    return this.running;
  }

  /**
   * One bounded browse for GGUF cluster workers (`_orvlet-cluster._tcp`, row 583). `localOnly`
   * browses mDNSResponder's local-only interface (`dns-sd -lo`), where a 127.0.0.1 test worker
   * announces itself; it is the only mode that accepts a loopback worker address and it never
   * touches a network interface. Like `browse`, it never connects to a worker or reads a key.
   */
  async browseClusterWorkers(
    options: { localOnly?: boolean } = {},
  ): Promise<OrvletEngineClusterWorkerDiscoveryResult> {
    const localOnly = options.localOnly === true;
    const now = this.options.now ?? Date.now;
    const started = now();
    const unavailable = (error: string): OrvletEngineClusterWorkerDiscoveryResult => ({
      workers: [],
      source: "unavailable",
      localOnly,
      truncated: false,
      unresolved: 0,
      durationMs: Math.max(0, Math.round(now() - started)),
      error,
    });
    if (this.disposed) return unavailable("Peer discovery has stopped.");
    const scope = localOnly ? ["-lo"] : [];
    const dnsSd = this.options.dnsSdPath ?? ORVLET_CLUSTER_DNS_SD_PATH;
    const output = await this.runCommand(
      dnsSd,
      [...scope, "-B", ORVLET_CLUSTER_WORKER_SERVICE_TYPE, "local."],
      this.options.browseMs ?? ORVLET_CLUSTER_BROWSE_MS,
      () => false,
    );
    if (!output.available || (output.exitCode !== null && output.exitCode !== 0))
      return unavailable("Bonjour discovery is not available on this Mac.");
    if (output.truncated) return unavailable("Bonjour returned too much discovery data.");
    const events = collectOrvletDnsSdInstances(output.output, ORVLET_CLUSTER_WORKER_SERVICE_TYPE);
    const truncated = events.length > ORVLET_ENGINE_CLUSTER_DISCOVERY_MAX_PEERS;
    const selected = events.slice(0, ORVLET_ENGINE_CLUSTER_DISCOVERY_MAX_PEERS);
    const workers: OrvletEngineClusterWorker[] = [];
    const seen = new Set<string>();
    let unresolved = 0;
    await runDiscoveryPool(selected, ORVLET_CLUSTER_RESOLVE_CONCURRENCY, async (event) => {
      if (this.disposed) return;
      const resolvedOutput = await this.runCommand(
        dnsSd,
        [...scope, "-L", event.instance, event.serviceType, event.domain || "local."],
        this.options.resolveMs ?? ORVLET_CLUSTER_RESOLVE_MS,
        (text) => /can be reached at[^\n]*\n\s*[^\n]*\n/.test(text),
      );
      if (!resolvedOutput.available || resolvedOutput.timedOut || resolvedOutput.truncated) {
        unresolved += 1;
        return;
      }
      const resolved = parseOrvletDnsSdResolveOutput(resolvedOutput.output);
      const worker = resolved
        ? buildOrvletClusterWorker({ event, resolved, allowLoopback: localOnly })
        : null;
      if (!worker) {
        unresolved += 1;
        return;
      }
      if (seen.has(worker.id)) return;
      workers.push(worker);
      seen.add(worker.id);
    });
    if (this.disposed) return unavailable("Peer discovery has stopped.");
    const order = new Map(
      selected.map((event, index) => [`${event.serviceType}/${event.instance}`, index]),
    );
    workers.sort((left, right) => (order.get(left.id) ?? 0) - (order.get(right.id) ?? 0));
    return orvletEngineClusterWorkerDiscoveryResultSchema.parse({
      workers,
      source: "available",
      localOnly,
      truncated,
      unresolved,
      durationMs: Math.max(0, Math.round(now() - started)),
    });
  }

  /** Main owns these child processes and disposes them with its other discovery services. */
  dispose(): void {
    this.disposed = true;
    for (const child of this.children) terminateDiscoveryChild(child);
    this.children.clear();
  }

  private async runBrowse(localOnly: boolean): Promise<OrvletEngineClusterDiscoveryResult> {
    const now = this.options.now ?? Date.now;
    const started = now();
    const [bonjour, tailscale] = await Promise.all([
      this.browseBonjour(localOnly),
      this.readTailscalePeers(),
    ]);
    if (this.disposed)
      return orvletEngineClusterDiscoveryUnavailableResult("Peer discovery has stopped.");
    const durationMs = Math.max(0, Math.round(now() - started));
    return orvletEngineClusterDiscoveryResultSchema.parse({
      bonjourPeers: bonjour.peers,
      tailscalePeers: tailscale.peers,
      sources: {
        bonjour: bonjour.available ? "available" : "unavailable",
        tailscale: tailscale.available ? "available" : "unavailable",
      },
      truncated: bonjour.truncated,
      unresolved: bonjour.unresolved,
      durationMs,
      errors: {
        ...(bonjour.error ? { bonjour: bonjour.error } : {}),
        ...(tailscale.error ? { tailscale: tailscale.error } : {}),
      },
    });
  }

  private async browseBonjour(localOnly: boolean): Promise<{
    available: boolean;
    peers: OrvletEngineClusterDiscoveryResult["bonjourPeers"];
    truncated: boolean;
    unresolved: number;
    error?: string;
  }> {
    const output = await this.runCommand(
      this.options.dnsSdPath ?? ORVLET_CLUSTER_DNS_SD_PATH,
      [...(localOnly ? ["-lo"] : []), "-B", "_orvlet._tcp", "local."],
      this.options.browseMs ?? ORVLET_CLUSTER_BROWSE_MS,
      () => false,
    );
    if (!output.available || (output.exitCode !== null && output.exitCode !== 0)) {
      return {
        available: false,
        peers: [],
        truncated: false,
        unresolved: 0,
        error: "Bonjour discovery is not available on this Mac.",
      };
    }
    if (output.truncated) {
      return {
        available: false,
        peers: [],
        truncated: false,
        unresolved: 0,
        error: "Bonjour returned too much discovery data.",
      };
    }
    const events = collectOrvletDnsSdInstances(output.output);
    const truncated = events.length > ORVLET_ENGINE_CLUSTER_DISCOVERY_MAX_PEERS;
    const selected = events.slice(0, ORVLET_ENGINE_CLUSTER_DISCOVERY_MAX_PEERS);
    const peers: OrvletEngineClusterDiscoveryResult["bonjourPeers"] = [];
    const seen = new Set<string>();
    let unresolved = 0;
    await runDiscoveryPool(selected, ORVLET_CLUSTER_RESOLVE_CONCURRENCY, async (event) => {
      if (this.disposed) return;
      const resolvedOutput = await this.runCommand(
        this.options.dnsSdPath ?? ORVLET_CLUSTER_DNS_SD_PATH,
        [
          ...(localOnly ? ["-lo"] : []),
          "-L",
          event.instance,
          event.serviceType,
          event.domain || "local.",
        ],
        this.options.resolveMs ?? ORVLET_CLUSTER_RESOLVE_MS,
        (text) => /can be reached at[^\n]*\n\s*[^\n]*\n/.test(text),
      );
      if (!resolvedOutput.available || resolvedOutput.timedOut || resolvedOutput.truncated) {
        unresolved += 1;
        return;
      }
      const resolved = parseOrvletDnsSdResolveOutput(resolvedOutput.output);
      if (!resolved) {
        unresolved += 1;
        return;
      }
      const peer = buildOrvletBonjourPeer({ event, resolved });
      if (!peer || seen.has(peer.id)) return;
      peers.push(peer);
      seen.add(peer.id);
    });
    const order = new Map(
      selected.map((event, index) => [`${event.serviceType}/${event.instance}`, index]),
    );
    peers.sort((left, right) => (order.get(left.id) ?? 0) - (order.get(right.id) ?? 0));
    return { available: true, peers, truncated, unresolved };
  }

  private async readTailscalePeers(): Promise<{
    available: boolean;
    peers: OrvletEngineClusterDiscoveryResult["tailscalePeers"];
    error?: string;
  }> {
    const result = await this.runCommand(
      this.options.tailscalePath ?? ORVLET_CLUSTER_TAILSCALE_PATH,
      ["status", "--json"],
      this.options.tailscaleMs ?? ORVLET_CLUSTER_TAILSCALE_MS,
      () => false,
    );
    if (!result.available) {
      return {
        available: false,
        peers: [],
        error: "Tailscale peer status is not available on this Mac.",
      };
    }
    if (result.exitCode !== 0 || result.timedOut || result.truncated) {
      return { available: false, peers: [], error: "Tailscale peer status could not be read." };
    }
    return {
      available: true,
      peers: parseTailscaleStatusPeers(
        result.output,
        (this.options.ownAddresses ?? defaultOwnAddresses)(),
      ),
    };
  }

  private run(
    executable: string,
    args: readonly string[],
    timeoutMs: number,
    done: (output: string) => boolean,
  ): Promise<ClusterDiscoveryCommandResult> {
    return runBoundedDiscoveryCommand(this.children, executable, args, timeoutMs, done);
  }
}

/**
 * Runs one discovery helper (`dns-sd`, `tailscale`) with an argument array and no shell, bounded
 * in time and output; the caller's child set owns termination on dispose. Shared with the local
 * inference endpoint discovery (specs/ollama-endpoint-pools.md).
 */
export function runBoundedDiscoveryCommand(
  children: Set<ChildProcess>,
  executable: string,
  args: readonly string[],
  timeoutMs: number,
  done: (output: string) => boolean,
): Promise<ClusterDiscoveryCommandResult> {
    return new Promise((resolve) => {
      let settled = false;
      let outputBytes = 0;
      const chunks: string[] = [];
      let child: ChildProcess;
      try {
        child = spawn(executable, [...args], { stdio: ["ignore", "pipe", "ignore"], shell: false });
      } catch {
        resolve({
          available: false,
          output: "",
          exitCode: null,
          timedOut: false,
          truncated: false,
        });
        return;
      }
      children.add(child);
      const readOutput = () => chunks.join("");
      const finish = (result: Omit<ClusterDiscoveryCommandResult, "output">, stopChild = false) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (stopChild || result.timedOut || result.truncated) terminateDiscoveryChild(child);
        resolve({ ...result, output: readOutput() });
      };
      const timer = setTimeout(
        () => finish({ available: true, exitCode: null, timedOut: true, truncated: false }),
        timeoutMs,
      );
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        outputBytes += Buffer.byteLength(chunk, "utf8");
        if (outputBytes > MAX_PROCESS_OUTPUT_BYTES) {
          finish({ available: true, exitCode: null, timedOut: false, truncated: true });
          return;
        }
        chunks.push(chunk);
        const current = readOutput();
        if (done(current))
          finish({ available: true, exitCode: null, timedOut: false, truncated: false }, true);
      });
      child.once("error", () => {
        children.delete(child);
        finish({ available: false, exitCode: null, timedOut: false, truncated: false });
      });
      child.once("exit", (code) => {
        children.delete(child);
        finish({ available: true, exitCode: code, timedOut: false, truncated: false });
      });
    });
}

export async function runDiscoveryPool<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const lanes = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next] as T;
      next += 1;
      await worker(item);
    }
  });
  await Promise.all(lanes);
}

export function terminateDiscoveryChild(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  const force = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }, CHILD_KILL_GRACE_MS);
  force.unref();
  child.once("exit", () => clearTimeout(force));
}

function defaultOwnAddresses(): string[] {
  return Object.values(networkInterfaces()).flatMap((entries) =>
    (entries ?? []).map((entry) => entry.address),
  );
}

export function orvletEngineClusterDiscoveryUnavailableResult(
  error: string,
): OrvletEngineClusterDiscoveryResult {
  return {
    bonjourPeers: [],
    tailscalePeers: [],
    sources: { bonjour: "unavailable", tailscale: "unavailable" },
    truncated: false,
    unresolved: 0,
    durationMs: 0,
    errors: { bonjour: error, tailscale: error },
  };
}
