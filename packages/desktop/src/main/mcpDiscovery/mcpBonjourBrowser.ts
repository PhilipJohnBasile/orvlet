// Local MCP server discovery (specs/bonjour-mcp-discovery.md). Main runs the system `dns-sd` tool
// as bounded child processes (argument arrays, no shell), browses `_mcp._tcp` and `_mcp-sse._tcp`,
// resolves each instance and returns the list. It never connects to a discovered server and never
// saves one; the user sets one up in the new-server form.
import { spawn, type ChildProcess } from "node:child_process";
import { lookup } from "node:dns/promises";
import { access, constants } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import {
  MCP_BONJOUR_BROWSE_MS,
  MCP_BONJOUR_DOMAIN,
  MCP_BONJOUR_MAX_INSTANCES,
  MCP_BONJOUR_RESOLVE_CONCURRENCY,
  MCP_BONJOUR_RESOLVE_MS,
  MCP_BONJOUR_SERVICE_TYPES,
  buildMcpBonjourServer,
  collectDnsSdBrowseInstances,
  isOwnAddress,
  mcpBonjourBrowseResultSchema,
  parseDnsSdLookupOutput,
  type McpBonjourBrowseEvent,
  type McpBonjourBrowseResult,
  type McpBonjourServer,
} from "@orvlet/shared/mcp-bonjour";

export const DEFAULT_DNS_SD_PATH = "/usr/bin/dns-sd";
const KILL_GRACE_MS = 1_000;
const MAX_OUTPUT_BYTES = 256 * 1024;

type Logger = { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };

export interface McpBonjourBrowserOptions {
  dnsSdPath?: string;
  browseMs?: number;
  resolveMs?: number;
  /** Addresses a host name resolves to (default `dns.lookup` with all addresses, 1 s limit). */
  resolveAddresses?: (host: string) => Promise<string[]>;
  /** This Mac's own interface addresses (default `os.networkInterfaces()`). */
  ownAddresses?: () => readonly string[];
  logger?: Logger;
  now?: () => number;
}

export class McpBonjourBrowser {
  private readonly dnsSdPath: string;
  private readonly browseMs: number;
  private readonly resolveMs: number;
  private readonly children = new Set<ChildProcess>();
  private running: Promise<McpBonjourBrowseResult> | null = null;
  private disposed = false;

  constructor(private readonly options: McpBonjourBrowserOptions = {}) {
    this.dnsSdPath = options.dnsSdPath ?? DEFAULT_DNS_SD_PATH;
    this.browseMs = options.browseMs ?? MCP_BONJOUR_BROWSE_MS;
    this.resolveMs = options.resolveMs ?? MCP_BONJOUR_RESOLVE_MS;
  }

  /** One bounded browse. A request while one runs gets the running browse's result. */
  browse(): Promise<McpBonjourBrowseResult> {
    if (this.disposed) return Promise.resolve(emptyResult(0, "Discovery has stopped."));
    if (!this.running) {
      this.running = this.runBrowse().finally(() => {
        this.running = null;
      });
    }
    return this.running;
  }

  /** Kills every running `dns-sd` process (Main quitting). */
  dispose(): void {
    this.disposed = true;
    for (const child of this.children) terminate(child);
    this.children.clear();
  }

  /** Number of `dns-sd` processes still running (tests). */
  get activeProcessCount(): number {
    return this.children.size;
  }

  private async runBrowse(): Promise<McpBonjourBrowseResult> {
    const now = this.options.now ?? Date.now;
    const started = now();
    try {
      await access(this.dnsSdPath, constants.X_OK);
    } catch {
      return emptyResult(0, "Bonjour discovery is not available on this Mac (dns-sd was not found).");
    }
    const outputs = await Promise.all(
      MCP_BONJOUR_SERVICE_TYPES.map((type) =>
        this.run(["-B", type, MCP_BONJOUR_DOMAIN], this.browseMs, () => false),
      ),
    );
    const events = outputs.flatMap((output) => collectDnsSdBrowseInstances(output));
    const truncated = events.length > MCP_BONJOUR_MAX_INSTANCES;
    const selected = events.slice(0, MCP_BONJOUR_MAX_INSTANCES);
    const ownAddresses = (this.options.ownAddresses ?? defaultOwnAddresses)();
    const resolveAddresses = this.options.resolveAddresses ?? defaultResolveAddresses;
    const servers: McpBonjourServer[] = [];
    const seen = new Set<string>();
    let unresolved = 0;
    await runPool(selected, MCP_BONJOUR_RESOLVE_CONCURRENCY, async (event) => {
      if (this.disposed) return;
      const resolved = await this.resolve(event);
      // "This Mac" only when a resolved address is one of this Mac's own, never from the name.
      const addresses = resolved ? await resolveAddresses(resolved.host).catch(() => []) : [];
      const local = addresses.some((address) => isOwnAddress(address, ownAddresses));
      const server = resolved ? buildMcpBonjourServer({ event, resolved, local }) : null;
      if (!server) {
        unresolved += 1;
        return;
      }
      if (seen.has(server.id)) return;
      seen.add(server.id);
      servers.push(server);
    });
    // Keep the browse order, not the order resolves finished in.
    const order = new Map(selected.map((event, index) => [`${event.serviceType}/${event.instance}`, index]));
    servers.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
    const durationMs = Math.max(0, Math.round(now() - started));
    this.options.logger?.info(
      `[mcp-discovery] browse found ${servers.length} server(s), ${unresolved} unresolved, in ${durationMs} ms`,
    );
    return mcpBonjourBrowseResultSchema.parse({ servers, truncated, unresolved, durationMs });
  }

  private async resolve(event: McpBonjourBrowseEvent) {
    const output = await this.run(
      ["-L", event.instance, event.serviceType, event.domain || MCP_BONJOUR_DOMAIN],
      this.resolveMs,
      // Stop early once the TXT line after the answer has arrived.
      (text) => /can be reached at[^\n]*\n[^\n]*\n/.test(text),
    );
    return parseDnsSdLookupOutput(output);
  }

  /** Runs `dns-sd` for at most `timeoutMs` and returns what it printed. Never rejects. */
  private run(args: string[], timeoutMs: number, done: (output: string) => boolean): Promise<string> {
    return new Promise((resolve) => {
      let output = "";
      let settled = false;
      let child: ChildProcess;
      try {
        child = spawn(this.dnsSdPath, args, { stdio: ["ignore", "pipe", "ignore"], shell: false });
      } catch (error) {
        this.options.logger?.warn("[mcp-discovery] dns-sd could not start", error instanceof Error ? error.message : String(error));
        resolve("");
        return;
      }
      this.children.add(child);
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        terminate(child);
        resolve(output);
      };
      const timer = setTimeout(finish, timeoutMs);
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        if (output.length < MAX_OUTPUT_BYTES) output += chunk.slice(0, MAX_OUTPUT_BYTES - output.length);
        if (done(output)) finish();
      });
      child.once("error", finish);
      child.once("exit", () => {
        this.children.delete(child);
        finish();
      });
    });
  }
}

function terminate(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  const force = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }, KILL_GRACE_MS);
  force.unref();
  child.once("exit", () => clearTimeout(force));
}

async function runPool<T>(items: readonly T[], concurrency: number, worker: (item: T) => Promise<void>): Promise<void> {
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

function emptyResult(durationMs: number, error?: string): McpBonjourBrowseResult {
  return { servers: [], truncated: false, unresolved: 0, durationMs, ...(error ? { error } : {}) };
}

function defaultOwnAddresses(): string[] {
  return Object.values(networkInterfaces()).flatMap((entries) => (entries ?? []).map((entry) => entry.address));
}

async function defaultResolveAddresses(host: string): Promise<string[]> {
  const timeout = new Promise<string[]>((resolve) => setTimeout(() => resolve([]), 1_000).unref());
  const found = lookup(host, { all: true }).then((entries) => entries.map((entry) => entry.address));
  return Promise.race([found, timeout]);
}
