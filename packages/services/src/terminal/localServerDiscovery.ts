// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Local-server discovery (specs/browser-local-servers.md, row 3057): which TCP ports are held by processes
// this environment's terminals, agents or scripts started. Reads the process table (`ps`) and the kernel's
// listening-socket table (`lsof -iTCP -sTCP:LISTEN`); it never connects to a port and never scans the network.
import { execFile } from "node:child_process";

export interface LocalServerEntry {
  port: number;
  pid: number;
  /** Program name only (no arguments, so no secrets are shown). */
  process: string;
  /** Always `http://localhost:<port>`; a listed port may not be a web page. */
  url: string;
  /** Which kind of environment-owned process is an ancestor of the listener. */
  owner: "terminal" | "agent" | "script";
}

export interface LocalServerList {
  /** False when discovery is turned off (`ORVLET_PORT_DISCOVERY=0` or `T3CODE_PORT_DISCOVERY=0`). */
  enabled: boolean;
  servers: LocalServerEntry[];
}

export type LocalServerTableReader = (command: "/bin/ps" | "/usr/sbin/lsof", args: string[]) => Promise<string>;

const defaultReader: LocalServerTableReader = (command, args) =>
  new Promise((resolve) => {
    execFile(command, args, { timeout: 5_000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) =>
      resolve(error && !stdout ? "" : stdout),
    );
  });

/** `0`, `false` or `off` (any case) turns discovery off; the variable is read at call time. */
export function isPortDiscoveryEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  for (const name of ["ORVLET_PORT_DISCOVERY", "T3CODE_PORT_DISCOVERY"]) {
    const value = env[name]?.trim().toLowerCase();
    if (value === "0" || value === "false" || value === "off") return false;
  }
  return true;
}

export interface ListeningSocket {
  pid: number;
  command: string;
  port: number;
}

/** Pure: parses `lsof -nP -iTCP -sTCP:LISTEN -Fpcn` (field output: p<pid>, c<command>, n<address:port>). */
export function parseListeningSockets(output: string): ListeningSocket[] {
  const result: ListeningSocket[] = [];
  const seen = new Set<string>();
  let pid = 0;
  let command = "";
  for (const line of output.split(/\r?\n/u)) {
    const tag = line[0];
    const value = line.slice(1);
    if (tag === "p") {
      pid = Number.parseInt(value, 10);
      command = "";
    } else if (tag === "c") {
      command = value;
    } else if (tag === "n" && Number.isInteger(pid) && pid > 0) {
      const match = /:(\d{1,5})$/u.exec(value);
      const port = match ? Number.parseInt(match[1]!, 10) : 0;
      if (port < 1 || port > 65_535) continue;
      const key = `${pid}:${port}`;
      if (seen.has(key)) continue;
      seen.add(key);
      result.push({ pid, command, port });
    }
  }
  return result;
}

/** Pure: parses `ps -A -o pid=,ppid=` into a child -> parent map. */
export function parseParentTable(output: string): Map<number, number> {
  const parents = new Map<number, number>();
  for (const line of output.split(/\r?\n/u)) {
    const [pid, ppid] = line.trim().split(/\s+/u).map((value) => Number.parseInt(value, 10));
    if (pid !== undefined && ppid !== undefined && Number.isInteger(pid) && Number.isInteger(ppid) && pid > 0) {
      parents.set(pid, ppid);
    }
  }
  return parents;
}

export interface LocalServerRoots {
  terminal: number[];
  agent: number[];
  script: number[];
}

/** Pure: keeps listeners that descend from (or are) an environment-owned root process. */
export function selectEnvironmentListeners(
  sockets: readonly ListeningSocket[],
  parents: ReadonlyMap<number, number>,
  roots: LocalServerRoots,
): LocalServerEntry[] {
  const rootOwner = new Map<number, LocalServerEntry["owner"]>();
  for (const owner of ["script", "agent", "terminal"] as const) {
    for (const pid of roots[owner]) if (Number.isInteger(pid) && pid > 0) rootOwner.set(pid, owner);
  }
  const entries: LocalServerEntry[] = [];
  for (const socket of sockets) {
    let current = socket.pid;
    let owner: LocalServerEntry["owner"] | undefined;
    for (let depth = 0; depth < 64 && current > 1; depth += 1) {
      owner = rootOwner.get(current);
      if (owner) break;
      const parent = parents.get(current);
      if (parent === undefined || parent === current) break;
      current = parent;
    }
    if (!owner) continue;
    entries.push({
      port: socket.port,
      pid: socket.pid,
      process: socket.command.split("/").at(-1)?.trim() || "process",
      url: `http://localhost:${socket.port}`,
      owner,
    });
  }
  return entries.sort((a, b) => a.port - b.port || a.pid - b.pid);
}

export interface LocalServerDiscoveryDependencies {
  roots: () => Promise<LocalServerRoots> | LocalServerRoots;
  env?: () => NodeJS.ProcessEnv;
  read?: LocalServerTableReader;
}

/** Lists environment-owned listening ports. Empty (and never reads a table) when discovery is disabled. */
export async function discoverLocalServers(dependencies: LocalServerDiscoveryDependencies): Promise<LocalServerList> {
  const env = dependencies.env?.() ?? process.env;
  if (!isPortDiscoveryEnabled(env)) return { enabled: false, servers: [] };
  const roots = await dependencies.roots();
  if (roots.terminal.length + roots.agent.length + roots.script.length === 0) return { enabled: true, servers: [] };
  const read = dependencies.read ?? defaultReader;
  const [sockets, table] = await Promise.all([
    read("/usr/sbin/lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-Fpcn"]),
    read("/bin/ps", ["-A", "-o", "pid=,ppid="]),
  ]);
  return {
    enabled: true,
    servers: selectEnvironmentListeners(parseListeningSockets(sockets), parseParentTable(table), roots),
  };
}

export interface StopLocalServerResult {
  stopped: boolean;
  message: string;
}

/**
 * Stops one listed local server (row 3196). Only a pid that the environment-owned discovery lists on that port
 * right now can be stopped, so a stale card, another user's process or this app itself is never signalled.
 * Sends SIGTERM only; a server that ignores it stays listed.
 */
export async function stopLocalServer(
  input: { pid: number; port: number },
  discover: () => Promise<LocalServerList>,
  kill: (pid: number, signal: NodeJS.Signals) => void = (pid, signal) => process.kill(pid, signal),
  ownPid: number = process.pid,
): Promise<StopLocalServerResult> {
  if (!Number.isInteger(input.pid) || !Number.isInteger(input.port) || input.pid <= 1 || input.pid === ownPid) {
    return { stopped: false, message: "That process cannot be stopped from here." };
  }
  const list = await discover();
  if (!list.enabled) return { stopped: false, message: "Port discovery is turned off." };
  const entry = list.servers.find((server) => server.pid === input.pid && server.port === input.port);
  if (!entry) return { stopped: false, message: "That server is no longer listed, so it was left alone." };
  try {
    kill(entry.pid, "SIGTERM");
    return { stopped: true, message: `Asked ${entry.process} on port ${entry.port} to stop.` };
  } catch (error) {
    return { stopped: false, message: error instanceof Error ? error.message : "The server could not be stopped." };
  }
}
