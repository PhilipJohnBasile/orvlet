/**
 * Verifies exclusive loopback TCP listener ownership on `port` for `pid` (or its verified
 * descendants, supporting multi-worker Python servers cleanly while refusing foreign PIDs,
 * recycled PIDs via kernel process-identity tokens, and wildcard/LAN binds; row 3295).
 */
import { execFile } from "node:child_process";
import {
  createBackendRecoveryLease,
  loadPlatformProcessIdentity,
  verifyProcessIdentity,
  type BackendRecoveryLease,
  type BackendRecoveryLeaseOptions,
  type ProcessIdentityProvider,
} from "../processRecovery/index.js";

export type ListenerCommandRunner = (
  file: string,
  args: readonly string[],
) => Promise<string | null>;

const defaultRunner: ListenerCommandRunner = (file, args) =>
  new Promise((resolve) => {
    execFile(
      file,
      [...args],
      { encoding: "utf8", timeout: 1_000, maxBuffer: 64 * 1024 },
      (error, stdout) => {
        if (error) {
          resolve(null);
          return;
        }
        resolve(stdout);
      },
    );
  });

export interface ParsedListenerEntry {
  readonly pid: number;
  readonly name: string;
}

/** Parses `lsof -nP -iTCP:<port> -sTCP:LISTEN -Fpn` output into `(pid, address)` pairs. */
export function parseLsofListenerOutput(output: string): ParsedListenerEntry[] | null {
  const entries: ParsedListenerEntry[] = [];
  let currentPid: number | null = null;
  for (const rawLine of output.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line) continue;
    const tag = line[0];
    const value = line.slice(1);
    if (tag === "p") {
      if (!/^\d+$/u.test(value)) return null;
      const parsed = Number.parseInt(value, 10);
      if (!Number.isInteger(parsed) || parsed < 1) return null;
      currentPid = parsed;
    } else if (tag === "n") {
      if (currentPid === null || !value) return null;
      entries.push({ pid: currentPid, name: value });
    }
  }
  return entries;
}

function isExclusiveLoopbackAddress(name: string, port: number): boolean {
  return name === `127.0.0.1:${port}` || name === `[::1]:${port}`;
}

/** Cycle-guarded descendant set (including `rootPid`) from `ps -A -o pid=,ppid=`. */
export function collectOwnedProcessFamily(rootPid: number, psOutput: string): Set<number> {
  const children = new Map<number, number[]>();
  for (const line of psOutput.split(/\r?\n/u)) {
    const [pidText, ppidText] = line.trim().split(/\s+/u);
    const pid = Number.parseInt(pidText ?? "", 10);
    const ppid = Number.parseInt(ppidText ?? "", 10);
    if (!Number.isInteger(pid) || !Number.isInteger(ppid) || pid <= 1 || pid === ppid) continue;
    const list = children.get(ppid) ?? [];
    list.push(pid);
    children.set(ppid, list);
  }
  const family = new Set<number>([rootPid]);
  const stack = [rootPid];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const child of children.get(current) ?? []) {
      if (!family.has(child)) {
        family.add(child);
        stack.push(child);
      }
    }
  }
  return family;
}

export interface OwnsOllamaListenerOptions {
  /**
   * Optional 32-byte kernel audit token (macOS) or `/proc` start-tick token (Linux) recorded when
   * `pid` was spawned; refuses ownership if `pid` exited and was recycled to an unrelated listener.
   */
  readonly expectedToken?: string;
  readonly identityProvider?: ProcessIdentityProvider;
}

/** Captures the current kernel process identity token for a Main-owned listener `pid`, if supported. */
export async function captureManagedListenerIdentity(
  pid: number | undefined,
  identityProvider?: ProcessIdentityProvider,
): Promise<string | undefined> {
  if (!Number.isInteger(pid) || !pid || pid < 1) return undefined;
  try {
    const provider = identityProvider ?? (await loadPlatformProcessIdentity());
    return await provider.read(pid);
  } catch {
    return undefined;
  }
}

/** Creates an owner-only (`0o600`) boot-scoped orphan recovery lease for Main-owned local engines. */
export function createManagedListenerRecoveryLease(
  options: BackendRecoveryLeaseOptions,
): BackendRecoveryLease {
  return createBackendRecoveryLease(options);
}

export async function ownsOllamaListener(
  port: number,
  pid: number | undefined,
  run: ListenerCommandRunner = defaultRunner,
  options?: OwnsOllamaListenerOptions,
): Promise<boolean> {
  if (!Number.isInteger(pid) || !pid || pid < 1 || !Number.isInteger(port) || port < 1 || port > 65535) {
    return false;
  }
  if (options?.expectedToken !== undefined) {
    const matchesIdentity = await verifyProcessIdentity(
      pid,
      options.expectedToken,
      options.identityProvider,
    );
    if (!matchesIdentity) return false;
  }
  const lsofOutput = await run("/usr/sbin/lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fpn"]);
  if (lsofOutput === null) return false;
  const entries = parseLsofListenerOutput(lsofOutput);
  if (!entries || entries.length === 0) return false;
  // Every socket listening on this port must bind loopback exclusively (reject 0.0.0.0, *, [::], LAN).
  if (!entries.every((entry) => isExclusiveLoopbackAddress(entry.name, port))) {
    return false;
  }
  const listenerPids = new Set(entries.map((entry) => entry.pid));
  if (listenerPids.size === 1 && listenerPids.has(pid)) {
    return true;
  }
  // Multi-worker servers (e.g. Python/uvicorn workers) may listen from child processes of `pid`.
  const psOutput = await run("/bin/ps", ["-A", "-o", "pid=,ppid="]);
  if (psOutput === null) return false;
  const ownedFamily = collectOwnedProcessFamily(pid, psOutput);
  for (const listenerPid of listenerPids) {
    if (!ownedFamily.has(listenerPid)) return false;
  }
  return true;
}
