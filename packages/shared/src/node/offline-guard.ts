// Work offline in a Node process (specs/offline-mode.md). The switch lives in the desktop settings
// file (`offlineMode`); every Orvlet Node process (Main, the Local Host, agents) watches that file
// and, while it is on, refuses every TCP/TLS connection, UDP send and DNS lookup that is not
// loopback. Refusals (and, when the user turned on the network audit log, every outbound
// connection) are appended to the audit file. Nothing is retried after a refusal.

import { ChildProcess } from "node:child_process";
import dgram from "node:dgram";
import dns from "node:dns";
import { existsSync, watch, type FSWatcher } from "node:fs";
import { appendFile, readFile, rename, stat } from "node:fs/promises";
import net from "node:net";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  buildOfflineSeatbeltProfile,
  SANDBOX_EXEC_PATH,
  seatbeltCommandPrefix,
} from "../command-sandbox-spawn/seatbelt-profile.js";
import { PARENT_DEATH_WATCHDOG_NAME } from "../parent-death-watchdog.js";
import {
  isLoopbackHost,
  NETWORK_AUDIT_FILE_NAME,
  NETWORK_AUDIT_MAX_BYTES,
  OFFLINE_ERROR_CODE,
  OFFLINE_ERROR_MESSAGE,
  type NetworkAuditEntry,
} from "../offline-mode.js";

/** Set by a parent Orvlet process so a child starts in the right state before its first read. */
export const OFFLINE_MODE_ENV = "ORVLET_OFFLINE_MODE";
/**
 * Formerly the marker of a self-guarded child. It is no longer honoured: a child is exempt only as
 * the exact spawn its parent registered (`exemptSpawnFromOfflineWrap`), and this variable is removed
 * from every child's environment and from the guarded process's own.
 */
export const OFFLINE_SELF_GUARDED_ENV = "ORVLET_OFFLINE_SELF_GUARDED";

export interface OfflineModeState {
  isOffline(): boolean;
  auditEnabled(): boolean;
  /** Resolves after the first read of the settings file. */
  ready: Promise<void>;
  /** Called with the new value whenever `offlineMode` changes. */
  onChange(listener: (offline: boolean) => void): () => void;
  refresh(): Promise<void>;
  close(): void;
}

export function createOfflineModeState(options: {
  settingsFile: string;
  env?: NodeJS.ProcessEnv;
}): OfflineModeState {
  let offline = (options.env ?? process.env)[OFFLINE_MODE_ENV] === "1";
  let audit = false;
  const listeners = new Set<(offline: boolean) => void>();
  let watcher: FSWatcher | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  const refresh = async () => {
    let next = false;
    let nextAudit = false;
    try {
      const parsed = JSON.parse(await readFile(options.settingsFile, "utf8")) as Record<string, unknown>;
      next = parsed.offlineMode === true;
      nextAudit = parsed.networkAuditLog === true;
    } catch (error) {
      // A missing file means the defaults; an unreadable one keeps the current state.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
    }
    audit = nextAudit;
    if (next !== offline) {
      offline = next;
      for (const listener of listeners) listener(offline);
    }
  };

  try {
    // The settings file is replaced by rename, so the folder is watched.
    watcher = watch(dirname(options.settingsFile), { persistent: false }, (_event, name) => {
      if (closed || (name && name.toString() !== basename(options.settingsFile))) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => void refresh(), 30);
      timer.unref?.();
    });
    watcher.on("error", () => undefined);
  } catch {
    watcher = undefined;
  }

  return {
    isOffline: () => offline,
    auditEnabled: () => audit,
    ready: refresh(),
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    refresh,
    close() {
      closed = true;
      watcher?.close();
      if (timer) clearTimeout(timer);
    },
  };
}

// ── Audit file ───────────────────────────────────────────────────────────────────────────────────

export function createNetworkAuditWriter(file: string) {
  let pending: Promise<void> = Promise.resolve();
  let writes = 0;
  const recent = new Map<string, number>();
  return {
    record(entry: NetworkAuditEntry): void {
      // One line per host, process and decision per second bounds a retry loop; a change-of-AI transfer (row 3230) is never collapsed.
      const key = `${entry.process}|${entry.host}|${entry.port ?? ""}|${entry.decision}|${entry.marketplace ?? ""}`;
      const last = recent.get(key);
      if (!entry.handoff && last !== undefined && entry.time - last < 1_000) return;
      if (!entry.handoff) recent.set(key, entry.time);
      if (recent.size > 500) recent.clear();
      pending = pending
        .then(async () => {
          writes += 1;
          if (writes % 100 === 1) {
            const size = await stat(file).then((info) => info.size, () => 0);
            if (size > NETWORK_AUDIT_MAX_BYTES) await rename(file, `${file}.1`).catch(() => undefined);
          }
          await appendFile(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
        })
        .catch(() => undefined);
    },
    flush: () => pending,
  };
}

export function networkAuditFilePath(settingsFile: string): string {
  return join(dirname(settingsFile), NETWORK_AUDIT_FILE_NAME);
}

// ── Child processes ──────────────────────────────────────────────────────────────────────────────

const BUBBLEWRAP_CANDIDATES = ["/usr/bin/bwrap", "/usr/local/bin/bwrap", "/bin/bwrap"];

interface OfflineChildWrapper {
  isSandbox(file: string): boolean;
  /** The sandboxed command, or null when the child cannot be kept off the network. */
  wrap(file: string, args: string[]): { file: string; args: string[] } | null;
}

/** How a child is kept off the network while offline; null where children are not wrapped. */
export function offlineChildWrapper(
  platform: NodeJS.Platform,
  bubblewrapPath: string | null = platform === "linux" ? (BUBBLEWRAP_CANDIDATES.find((path) => existsSync(path)) ?? null) : null,
): OfflineChildWrapper | null {
  if (platform === "darwin") {
    return {
      isSandbox: (file) => file === SANDBOX_EXEC_PATH,
      wrap: (file, args) => ({ file: SANDBOX_EXEC_PATH, args: [...seatbeltCommandPrefix(buildOfflineSeatbeltProfile()), file, ...args] }),
    };
  }
  if (platform === "linux") {
    return {
      isSandbox: (file) => file !== "" && (file === bubblewrapPath || BUBBLEWRAP_CANDIDATES.includes(file)),
      wrap: (file, args) =>
        bubblewrapPath
          ? { file: bubblewrapPath, args: ["--dev-bind", "/", "/", "--unshare-net", "--die-with-parent", "--", file, ...args] }
          : null,
    };
  }
  return null;
}

// ── Guard ────────────────────────────────────────────────────────────────────────────────────────

function offlineError(): NodeJS.ErrnoException {
  return Object.assign(new Error(OFFLINE_ERROR_MESSAGE), { code: OFFLINE_ERROR_CODE });
}

interface ConnectTarget {
  path?: string;
  host?: string;
  port?: number;
}

function connectTarget(args: unknown[]): ConnectTarget {
  let first = args[0];
  // net.connect() passes its normalized arguments as an array to Socket#connect.
  if (Array.isArray(first)) first = first[0];
  if (first && typeof first === "object") {
    const options = first as { path?: unknown; host?: unknown; port?: unknown };
    if (typeof options.path === "string") return { path: options.path };
    return {
      host: typeof options.host === "string" ? options.host : "localhost",
      ...(options.port !== undefined ? { port: Number(options.port) } : {}),
    };
  }
  if (typeof first === "string" && !/^\d+$/u.test(first)) return { path: first };
  return { host: typeof args[1] === "string" ? args[1] : "localhost", port: Number(first) };
}

const DNS_QUERY_METHODS = [
  "resolve",
  "resolve4",
  "resolve6",
  "resolveAny",
  "resolveCaa",
  "resolveCname",
  "resolveMx",
  "resolveNaptr",
  "resolveNs",
  "resolvePtr",
  "resolveSoa",
  "resolveSrv",
  "resolveTlsa",
  "resolveTxt",
  "reverse",
] as const;

let installed:
  | {
      state: OfflineModeState;
      record: (host: string, port: number | undefined, decision: NetworkAuditEntry["decision"], label?: string) => void;
      recordEntry: (entry: NetworkAuditEntry) => void;
    }
  | undefined;

/** Spawns registered as self-guarded, by exact file and arguments; each is used once. */
const exemptSpawns = new Set<string>();
const spawnKey = (file: string, args: readonly string[]) => JSON.stringify([file, ...args]);

/**
 * Registers the next spawn of exactly `file` with exactly `args` (without argv0) as a child that
 * installs this guard itself (the Host's own Orvlet agent): it is not wrapped in the offline
 * Seatbelt profile, so its own command sandbox keeps working (Seatbelt cannot be nested). Nothing
 * a child presents (environment, token) exempts it. Returns a function that withdraws the
 * registration if the spawn did not happen.
 */
export function exemptSpawnFromOfflineWrap(spawn: { file: string; args: readonly string[] }): () => void {
  const key = spawnKey(spawn.file, spawn.args);
  exemptSpawns.add(key);
  return () => exemptSpawns.delete(key);
}

/**
 * Installs the guard once per process. Returns the state it follows; a second call returns the
 * first state.
 */
export function installNodeOfflineGuard(options: {
  state: OfflineModeState;
  processLabel: string;
  auditFile?: string;
}): OfflineModeState {
  if (installed) return installed.state;
  const { state } = options;
  const audit = options.auditFile ? createNetworkAuditWriter(options.auditFile) : undefined;
  const record = (
    host: string,
    port: number | undefined,
    decision: NetworkAuditEntry["decision"],
    label: string = options.processLabel,
  ) => {
    if (!audit || (decision === "allowed" && !state.auditEnabled())) return;
    audit.record({
      time: Date.now(),
      process: label,
      pid: process.pid,
      host: host.slice(0, 300),
      ...(port !== undefined && Number.isInteger(port) && port >= 0 && port <= 65_535 ? { port } : {}),
      decision,
    });
  };

  // A legacy marker in this process's environment is not passed on.
  delete process.env[OFFLINE_SELF_GUARDED_ENV];
  const recordEntry = (entry: NetworkAuditEntry) => audit?.record(entry);
  installed = { state, record, recordEntry };
  const originalConnect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function guardedConnect(this: net.Socket, ...args: unknown[]) {
    const target = connectTarget(args);
    if (target.path === undefined && !isLoopbackHost(target.host)) {
      if (state.isOffline()) {
        record(target.host ?? "unknown", target.port, "blocked");
        process.nextTick(() => this.destroy(offlineError()));
        return this;
      }
      record(target.host ?? "unknown", target.port, "allowed");
    }
    // A custom lookup can turn a loopback name into an outside address: its answers are checked too.
    const options = (Array.isArray(args[0]) ? args[0][0] : args[0]) as { lookup?: unknown } | undefined;
    if (options && typeof options === "object" && typeof options.lookup === "function" && target.path === undefined) {
      options.lookup = guardedCustomLookup(options.lookup as CustomLookup, target.port);
    }
    return (originalConnect as (...rest: unknown[]) => net.Socket).apply(this, args);
  } as typeof net.Socket.prototype.connect;

  type CustomLookup = (hostname: string, options: unknown, callback: (...result: unknown[]) => void) => void;
  const guardedCustomLookup = (lookup: CustomLookup, port: number | undefined): CustomLookup =>
    function checkedLookup(hostname, lookupOptions, callback) {
      lookup(hostname, lookupOptions, (error: unknown, address: unknown, family: unknown) => {
        const addresses = Array.isArray(address)
          ? address.map((entry) => String((entry as { address?: unknown }).address ?? ""))
          : [String(address ?? "")];
        const outside = addresses.find((value) => !isLoopbackHost(value));
        if (!error && state.isOffline() && outside !== undefined) {
          record(outside, port, "blocked");
          callback(offlineError());
          return;
        }
        callback(error, address, family);
      });
    };

  const originalSend = dgram.Socket.prototype.send;
  dgram.Socket.prototype.send = function guardedSend(this: dgram.Socket, ...args: unknown[]) {
    // send(msg, [offset, length,] port, address, callback): the address is the first string after the port.
    let address = args.find((value, index) => index > 0 && typeof value === "string") as string | undefined;
    // A connected socket sends to its peer without an address.
    if (address === undefined) {
      try {
        address = this.remoteAddress().address;
      } catch {
        // Not connected: Node itself refuses the send.
      }
    }
    if (state.isOffline() && !isLoopbackHost(address ?? "localhost")) {
      const callback = args.find((value) => typeof value === "function") as ((error: Error) => void) | undefined;
      record(address ?? "unknown", undefined, "blocked");
      process.nextTick(() => (callback ? callback(offlineError()) : this.emit("error", offlineError())));
      return;
    }
    return (originalSend as (...rest: unknown[]) => void).apply(this, args);
  } as typeof dgram.Socket.prototype.send;

  const originalUdpConnect = dgram.Socket.prototype.connect;
  dgram.Socket.prototype.connect = function guardedUdpConnect(this: dgram.Socket, ...args: unknown[]) {
    // connect(port[, address][, callback]); without an address Node connects to loopback.
    const address = typeof args[1] === "string" ? args[1] : "localhost";
    if (state.isOffline() && !isLoopbackHost(address)) {
      record(address, Number(args[0]), "blocked");
      process.nextTick(() => this.emit("error", offlineError()));
      return;
    }
    return (originalUdpConnect as (...rest: unknown[]) => void).apply(this, args);
  } as typeof dgram.Socket.prototype.connect;

  // c-ares queries (dns.resolve*, dns.reverse and Resolver objects) ask a DNS server directly, even
  // for a loopback name, so all of them are refused while offline.
  const refuseQuery = (target: Record<string, unknown>, name: string, promises: boolean) => {
    const original = target[name];
    if (typeof original !== "function") return;
    target[name] = function guardedQuery(this: unknown, ...args: unknown[]) {
      if (state.isOffline()) {
        record(typeof args[0] === "string" ? args[0] : "dns", undefined, "blocked");
        if (promises) return Promise.reject(offlineError());
        const callback = args.find((value) => typeof value === "function") as ((error: Error) => void) | undefined;
        if (callback) process.nextTick(() => callback(offlineError()));
        return undefined;
      }
      return (original as (...rest: unknown[]) => unknown).apply(this, args);
    };
  };
  for (const name of DNS_QUERY_METHODS) {
    refuseQuery(dns as unknown as Record<string, unknown>, name, false);
    refuseQuery(dns.Resolver.prototype as unknown as Record<string, unknown>, name, false);
    refuseQuery(dns.promises as unknown as Record<string, unknown>, name, true);
    refuseQuery(dns.promises.Resolver.prototype as unknown as Record<string, unknown>, name, true);
  }

  // Reverse lookups (getnameinfo) ask the resolver about an address; refused unless it is loopback.
  const originalLookupService = dns.lookupService;
  dns.lookupService = function guardedLookupService(address: string, ...rest: unknown[]) {
    if (state.isOffline() && !isLoopbackHost(address)) {
      record(address, typeof rest[0] === "number" ? rest[0] : undefined, "blocked");
      const callback = rest.find((value) => typeof value === "function") as ((error: Error) => void) | undefined;
      if (callback) process.nextTick(() => callback(offlineError()));
      return undefined as unknown as ReturnType<typeof dns.lookupService>;
    }
    return (originalLookupService as (...args: unknown[]) => unknown).call(dns, address, ...rest);
  } as typeof dns.lookupService;
  const originalPromiseLookupService = dns.promises.lookupService;
  dns.promises.lookupService = async function guardedPromiseLookupService(address: string, port: number) {
    if (state.isOffline() && !isLoopbackHost(address)) {
      record(address, port, "blocked");
      throw offlineError();
    }
    return originalPromiseLookupService.call(dns.promises, address, port);
  } as typeof dns.promises.lookupService;

  const originalLookup = dns.lookup;
  // An IP literal needs no query (and listening on 0.0.0.0 looks it up), so only names are refused.
  const needsQuery = (hostname: string) => !isLoopbackHost(hostname) && net.isIP(hostname) === 0;
  dns.lookup = function guardedLookup(hostname: string, ...rest: unknown[]) {
    if (state.isOffline() && needsQuery(hostname)) {
      const callback = rest.find((value) => typeof value === "function") as ((error: Error) => void) | undefined;
      record(hostname, undefined, "blocked");
      if (callback) process.nextTick(() => callback(offlineError()));
      return undefined as unknown as ReturnType<typeof dns.lookup>;
    }
    return (originalLookup as (...args: unknown[]) => unknown).call(dns, hostname, ...rest);
  } as typeof dns.lookup;

  const originalPromiseLookup = dns.promises.lookup;
  dns.promises.lookup = async function guardedPromiseLookup(hostname: string, ...rest: unknown[]) {
    if (state.isOffline() && needsQuery(hostname)) {
      record(hostname, undefined, "blocked");
      throw offlineError();
    }
    return (originalPromiseLookup as (...args: unknown[]) => Promise<unknown>).call(dns.promises, hostname, ...rest);
  } as typeof dns.promises.lookup;

  // Child processes (git, ssh, MCP servers, formatters, commands that are not sandboxed): on macOS
  // they start under a Seatbelt profile that refuses network traffic leaving this Mac; on Linux under
  // bubblewrap in a new network namespace, which has no network at all (not even the host's
  // loopback). A command that already runs in that sandbox and a child that guards itself are left
  // as they are. On Linux without bubblewrap a child is not started while offline.
  const wrapper = offlineChildWrapper(process.platform);
  if (wrapper) {
    // `ChildProcess#spawn(options)` is Node's internal entry of spawn, execFile and fork; its
    // options carry the resolved file, argv and environment pairs. It is not in the public types.
    type SpawnOptions = { file: string; args?: string[]; envPairs?: string[] };
    const prototype = ChildProcess.prototype as unknown as { spawn: (this: ChildProcess, options: SpawnOptions) => unknown };
    const originalSpawn = prototype.spawn;
    prototype.spawn = function guardedSpawn(this: ChildProcess, spawnOptions: SpawnOptions) {
      // No child inherits the old marker variable.
      if (spawnOptions.envPairs?.some((pair) => pair.startsWith(`${OFFLINE_SELF_GUARDED_ENV}=`))) {
        spawnOptions = {
          ...spawnOptions,
          envPairs: spawnOptions.envPairs.filter((pair) => !pair.startsWith(`${OFFLINE_SELF_GUARDED_ENV}=`)),
        };
      }
      // args[0] is the child's argv0; the registration names the arguments after it.
      const key = spawnKey(spawnOptions.file, (spawnOptions.args ?? []).slice(1));
      const selfGuarded = exemptSpawns.delete(key);
      // The parent-death watchdog's shell may start the sandbox itself (argv: sh -c <script> <name>
      // <file> ...); sandboxes are not nested, so such a spawn is left to the sandbox it starts.
      const argv = spawnOptions.args ?? [];
      const alreadySandboxed =
        wrapper.isSandbox(spawnOptions.file) || (argv[3] === PARENT_DEATH_WATCHDOG_NAME && wrapper.isSandbox(argv[4] ?? ""));
      if (state.isOffline() && !alreadySandboxed && !selfGuarded) {
        // args[0] is the child's argv0; the rest are its arguments.
        const rest = (spawnOptions.args ?? [spawnOptions.file]).slice(1);
        const wrapped = wrapper.wrap(spawnOptions.file, rest);
        if (!wrapped) {
          record(`spawn:${basename(spawnOptions.file)}`, undefined, "blocked");
          throw offlineError();
        }
        spawnOptions = { ...spawnOptions, file: wrapped.file, args: [wrapped.file, ...wrapped.args] };
      }
      return originalSpawn.call(this, spawnOptions);
    };
  }

  return state;
}

/** The desktop settings file, as Main resolves it (`ORVLET_DESKTOP_HOME_DIR` or the home folder). */
export function desktopSettingsFileFromEnv(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.ORVLET_DESKTOP_HOME_DIR?.trim() || homedir(), ".orvlet", "v2", "setting.json");
}

/**
 * Installs the guard for an Orvlet process that follows the desktop settings file (Main, the Local
 * Host, agents and the plain CLI), after the first read, so nothing connects before the state is
 * known.
 */
export async function installOfflineGuardForProcess(
  processLabel: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<OfflineModeState> {
  const settingsFile = desktopSettingsFileFromEnv(env);
  const state = installNodeOfflineGuard({
    state: createOfflineModeState({ settingsFile, env }),
    processLabel,
    auditFile: networkAuditFilePath(settingsFile),
  });
  await state.ready;
  return state;
}

/**
 * Records a connection decided outside Node's own network stack (Chromium requests in Main) in the
 * audit file of the installed guard.
 */
export function recordNetworkDecision(
  url: string,
  decision: NetworkAuditEntry["decision"],
  processLabel: string,
): void {
  if (!installed) return;
  try {
    const parsed = new URL(url);
    const port = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" || parsed.protocol === "wss:" ? 443 : 80;
    installed.record(parsed.hostname, port, decision, processLabel);
  } catch {
    // Not a URL: nothing to record.
  }
}

/** Appends one prepared entry to this process's audit file (change-of-AI transfers, row 3230); false without one. */
export const recordNetworkAuditEntry = (entry: NetworkAuditEntry): boolean => (installed ? (installed.recordEntry(entry), true) : false);

/** The state this process follows, when the guard is installed. */
export function currentOfflineModeState(): OfflineModeState | undefined {
  return installed?.state;
}
