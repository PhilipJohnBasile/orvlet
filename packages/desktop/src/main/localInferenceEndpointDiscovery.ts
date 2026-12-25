import type { ChildProcess } from "node:child_process";
import {
  LOCAL_INFERENCE_DISCOVERY_MAX_CANDIDATES,
  LOCAL_INFERENCE_SERVICE_TYPES,
  buildLocalInferenceCandidate,
  collectLocalInferenceInstances,
  localInferenceDiscoveryResultSchema,
  localInferenceDiscoveryUnavailableResult,
  parseLocalInferenceResolveOutput,
  type LocalInferenceBrowseEvent,
  type LocalInferenceDiscoveryResult,
} from "@orvlet/shared/local-inference-discovery";
import {
  ORVLET_CLUSTER_BROWSE_MS,
  ORVLET_CLUSTER_DNS_SD_PATH,
  ORVLET_CLUSTER_RESOLVE_CONCURRENCY,
  ORVLET_CLUSTER_RESOLVE_MS,
  runBoundedDiscoveryCommand,
  runDiscoveryPool,
  terminateDiscoveryChild,
  type ClusterDiscoveryCommandRunner,
} from "./orvletEngineClusterDiscovery.v153Row583.js";

export interface LocalInferenceEndpointDiscoveryOptions {
  dnsSdPath?: string;
  browseMs?: number;
  resolveMs?: number;
  runCommand?: ClusterDiscoveryCommandRunner;
  now?: () => number;
}

/**
 * One explicit, bounded Bonjour browse for `_ollama._tcp` and `_orvlet._tcp`
 * (specs/ollama-endpoint-pools.md, "Discovery and enrollment"). Main owns the `dns-sd` children
 * and their shutdown. The result lists announcements only; nothing is probed, trusted or saved.
 */
export class LocalInferenceEndpointDiscovery {
  private readonly children = new Set<ChildProcess>();
  private readonly runCommand: ClusterDiscoveryCommandRunner;
  private running: Promise<LocalInferenceDiscoveryResult> | null = null;
  private disposed = false;

  constructor(private readonly options: LocalInferenceEndpointDiscoveryOptions = {}) {
    this.runCommand =
      options.runCommand ??
      ((executable, args, timeoutMs, done) =>
        runBoundedDiscoveryCommand(this.children, executable, args, timeoutMs, done));
  }

  /** Repeated clicks while a browse is running share one bounded result. */
  browse(): Promise<LocalInferenceDiscoveryResult> {
    if (this.disposed) {
      return Promise.resolve(localInferenceDiscoveryUnavailableResult("Endpoint discovery has stopped."));
    }
    if (!this.running) {
      this.running = this.runBrowse().finally(() => {
        this.running = null;
      });
    }
    return this.running;
  }

  dispose(): void {
    this.disposed = true;
    for (const child of this.children) terminateDiscoveryChild(child);
    this.children.clear();
  }

  private async runBrowse(): Promise<LocalInferenceDiscoveryResult> {
    const now = this.options.now ?? Date.now;
    const started = now();
    const dnsSd = this.options.dnsSdPath ?? ORVLET_CLUSTER_DNS_SD_PATH;
    const browses = await Promise.all(
      LOCAL_INFERENCE_SERVICE_TYPES.map((serviceType) =>
        this.runCommand(dnsSd, ["-B", serviceType, "local."], this.options.browseMs ?? ORVLET_CLUSTER_BROWSE_MS, () => false),
      ),
    );
    if (this.disposed) return localInferenceDiscoveryUnavailableResult("Endpoint discovery has stopped.");
    if (browses.some((output) => !output.available || (output.exitCode !== null && output.exitCode !== 0))) {
      return localInferenceDiscoveryUnavailableResult("Bonjour discovery is not available on this Mac.");
    }
    if (browses.some((output) => output.truncated)) {
      return localInferenceDiscoveryUnavailableResult("Bonjour returned too much discovery data.");
    }
    const events: LocalInferenceBrowseEvent[] = [];
    const seenInstances = new Set<string>();
    for (const output of browses) {
      for (const event of collectLocalInferenceInstances(output.output)) {
        const key = `${event.serviceType}/${event.instance}`;
        if (seenInstances.has(key)) continue;
        seenInstances.add(key);
        events.push(event);
      }
    }
    const truncated = events.length > LOCAL_INFERENCE_DISCOVERY_MAX_CANDIDATES;
    const selected = events.slice(0, LOCAL_INFERENCE_DISCOVERY_MAX_CANDIDATES);
    const candidates: LocalInferenceDiscoveryResult["candidates"] = [];
    const seen = new Set<string>();
    let unresolved = 0;
    await runDiscoveryPool(selected, ORVLET_CLUSTER_RESOLVE_CONCURRENCY, async (event) => {
      if (this.disposed) return;
      const resolvedOutput = await this.runCommand(
        dnsSd,
        ["-L", event.instance, event.serviceType, event.domain || "local."],
        this.options.resolveMs ?? ORVLET_CLUSTER_RESOLVE_MS,
        (text) => /can be reached at[^\n]*\n\s*[^\n]*\n/u.test(text),
      );
      // A record without TXT data prints only its "can be reached at" line, so the early stop never
      // fires and the bounded resolve times out with a complete answer: that answer counts (with no
      // TXT facts). A timeout without that line is unresolved.
      const answered = /can be reached at[^\n]*\n/u.test(resolvedOutput.output);
      if (!resolvedOutput.available || resolvedOutput.truncated || (resolvedOutput.timedOut && !answered)) {
        unresolved += 1;
        return;
      }
      const resolved = parseLocalInferenceResolveOutput(resolvedOutput.output);
      if (!resolved) {
        unresolved += 1;
        return;
      }
      const candidate = buildLocalInferenceCandidate({ event, resolved });
      if (!candidate || seen.has(candidate.id)) return;
      candidates.push(candidate);
      seen.add(candidate.id);
    });
    const order = new Map(selected.map((event, index) => [`${event.serviceType}/${event.instance}`, index]));
    candidates.sort((left, right) => (order.get(left.id) ?? 0) - (order.get(right.id) ?? 0));
    return localInferenceDiscoveryResultSchema.parse({
      candidates,
      source: "available",
      truncated,
      unresolved,
      durationMs: Math.max(0, Math.round(now() - started)),
    });
  }
}
