// The workspace's graph snapshot file (specs/orvlet-brain-mcp.md, "Storage and cross-process concurrency"):
// serialized across processes via an exclusive lockfile (O_CREAT|O_EXCL with stale-lock recovery and backoff) so
// every write runs `reload -> validate -> mutate -> audit -> atomic commit` without losing concurrent updates.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { chmod, mkdir, open, readFile, rename, stat, unlink } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import { GraphMemory } from "@orvlet/shared/graph-memory";
import { verifyAudit, verifyRestorePoint, type AuditEvent, type RestorePoint } from "@orvlet/shared/memory-lifecycle";

export const DEFAULT_LOCK_TIMEOUT_MS = 30_000;
export const MAX_LOCK_TIMEOUT_MS = 300_000;
export const DEFAULT_STALE_LOCK_MS = 30_000;

export function brainFilePath(cwd: string, env: NodeJS.ProcessEnv = process.env): string {
  if (env.ORVLET_BRAIN_FILE?.trim()) return env.ORVLET_BRAIN_FILE.trim();
  return join(homedir(), ".orvlet", "brain", `${createHash("sha256").update(cwd).digest("hex").slice(0, 32)}.json`);
}

export function resolveLockTimeoutMs(env: NodeJS.ProcessEnv = process.env, explicit?: number): number {
  const raw = explicit !== undefined ? String(explicit) : env.ORVLET_BRAIN_LOCK_TIMEOUT_MS?.trim();
  if (!raw) return DEFAULT_LOCK_TIMEOUT_MS;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > MAX_LOCK_TIMEOUT_MS) {
    throw new Error(`ORVLET_BRAIN_LOCK_TIMEOUT_MS must be an integer between 0 and ${MAX_LOCK_TIMEOUT_MS}; got ${JSON.stringify(raw)}`);
  }
  return parsed;
}

export function resolveStaleLockMs(env: NodeJS.ProcessEnv = process.env, explicit?: number): number {
  const raw = explicit !== undefined ? String(explicit) : env.ORVLET_BRAIN_LOCK_STALE_MS?.trim();
  if (!raw) return DEFAULT_STALE_LOCK_MS;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 100 || parsed > 3_600_000) {
    throw new Error(`ORVLET_BRAIN_LOCK_STALE_MS must be an integer between 100 and 3600000; got ${JSON.stringify(raw)}`);
  }
  return parsed;
}

interface LockMetadata { pid?: number; host?: string; token?: string; createdAt?: number }

function isProcessMissing(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

async function isLockStale(lockPath: string, staleMs: number): Promise<boolean> {
  let info;
  try {
    info = await stat(lockPath);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
  const ageMs = Date.now() - info.mtimeMs;
  if (ageMs >= staleMs) return true;
  let content = "";
  try {
    content = await readFile(lockPath, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
  if (!content.trim()) return ageMs >= Math.min(staleMs, 1_000);
  try {
    const meta = JSON.parse(content) as LockMetadata;
    if (meta.host === hostname() && typeof meta.pid === "number" && isProcessMissing(meta.pid)) return true;
  } catch {
    return ageMs >= Math.min(staleMs, 1_000);
  }
  return false;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export interface BrainLockHandle {
  readonly lockPath: string;
  readonly token: string;
  release(): Promise<void>;
}

export async function acquireBrainLock(
  path: string,
  options: { timeoutMs?: number; staleMs?: number } = {},
): Promise<BrainLockHandle> {
  const timeoutMs = resolveLockTimeoutMs(process.env, options.timeoutMs);
  const staleMs = resolveStaleLockMs(process.env, options.staleMs);
  const lockPath = `${path}.lock`;
  const token = randomUUID();
  const payload = `${JSON.stringify({ pid: process.pid, host: hostname(), token, createdAt: Date.now() })}\n`;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });

  const deadline = Date.now() + timeoutMs;
  let delayMs = 5;
  while (true) {
    try {
      const handle = await open(lockPath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, 0o600);
      try {
        await handle.writeFile(payload, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      return {
        lockPath,
        token,
        async release() {
          try {
            const current = await readFile(lockPath, "utf8");
            const parsed = JSON.parse(current) as LockMetadata;
            if (parsed.token !== token) return;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
          }
          await unlink(lockPath).catch(() => {});
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (await isLockStale(lockPath, staleMs)) {
        await unlink(lockPath).catch(() => {});
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for brain file lock ${basename(lockPath)} after ${timeoutMs}ms.`);
      }
      const jitter = Math.floor(Math.random() * 5);
      await sleep(Math.min(delayMs + jitter, Math.max(1, deadline - Date.now())));
      delayMs = Math.min(50, Math.ceil(delayMs * 1.5));
    }
  }
}

export interface BrainState {
  graph: GraphMemory;
  audit: AuditEvent[];
  restorePoints: RestorePoint[];
}

export interface BrainFile extends BrainState {
  /** Set when the file exists but cannot be read as a snapshot: writes are refused. */
  readonly refusal: string | null;
  reload(): Promise<void>;
  save(): Promise<void>;
  transact<T>(
    fn: (state: BrainState) => Promise<T> | T,
    options?: { commitOnError?: (error: unknown) => boolean },
  ): Promise<T>;
}

async function readSnapshotFromDisk(path: string): Promise<BrainState & { refusal: string | null; diskHash: string | null }> {
  let graph = new GraphMemory();
  let audit: AuditEvent[] = [];
  let restorePoints: RestorePoint[] = [];
  let refusal: string | null = null;
  let text: string | null = null;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") refusal = `The brain file ${basename(path)} cannot be read: ${(error as Error).message}`;
  }
  const diskHash = text === null ? null : createHash("sha256").update(text, "utf8").digest("hex");
  if (text !== null) {
    try {
      const parsed = JSON.parse(text) as { version: number; graph?: ReturnType<GraphMemory["snapshot"]>; audit?: AuditEvent[]; restorePoints?: RestorePoint[] };
      // Version 1 was the bare graph snapshot; version 2 adds the audit log and the restore points.
      graph = GraphMemory.restore(parsed.version === 2 && parsed.graph ? parsed.graph : (parsed as unknown as ReturnType<GraphMemory["snapshot"]>));
      audit = parsed.version === 2 ? (parsed.audit ?? []) : [];
      restorePoints = parsed.version === 2 ? (parsed.restorePoints ?? []) : [];
      const chain = verifyAudit(audit);
      if (!chain.ok) refusal = `The audit log in ${basename(path)} is not intact (entry ${chain.brokenAt}: ${chain.reason}). Nothing was changed; fix or delete the file.`;
    } catch (error) {
      refusal = `The brain file ${basename(path)} is not a valid brain snapshot (${(error as Error).message}). Fix or delete it; nothing was changed.`;
    }
  }
  return { graph, audit, restorePoints, refusal, diskHash };
}

export async function openBrainFile(
  path: string,
  options: { lockTimeoutMs?: number; staleLockMs?: number } = {},
): Promise<BrainFile> {
  const lockTimeoutMs = resolveLockTimeoutMs(process.env, options.lockTimeoutMs);
  const staleLockMs = resolveStaleLockMs(process.env, options.staleLockMs);
  let state = await readSnapshotFromDisk(path);

  const saveUnlocked = async () => {
    if (state.refusal) throw new Error(state.refusal);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const temp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    const serialized = `${JSON.stringify({ version: 2, graph: state.graph.snapshot(), audit: state.audit, restorePoints: state.restorePoints.filter(verifyRestorePoint) })}\n`;
    const handle = await open(temp, fsConstants.O_CREAT | fsConstants.O_TRUNC | fsConstants.O_WRONLY, 0o600);
    try {
      await handle.writeFile(serialized, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await chmod(temp, 0o600);
    await rename(temp, path);
    state.diskHash = createHash("sha256").update(serialized, "utf8").digest("hex");
  };

  return {
    get graph() {
      return state.graph;
    },
    get audit() {
      return state.audit;
    },
    get restorePoints() {
      return state.restorePoints;
    },
    get refusal() {
      return state.refusal;
    },
    async reload() {
      let text: string | null = null;
      try {
        text = await readFile(path, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          state = await readSnapshotFromDisk(path);
          return;
        }
      }
      const nextHash = text === null ? null : createHash("sha256").update(text, "utf8").digest("hex");
      if (nextHash === state.diskHash) return;
      state = await readSnapshotFromDisk(path);
    },
    async save() {
      const lock = await acquireBrainLock(path, { timeoutMs: lockTimeoutMs, staleMs: staleLockMs });
      try {
        await saveUnlocked();
      } finally {
        await lock.release();
      }
    },
    async transact<T>(
      fn: (current: BrainState) => Promise<T> | T,
      txOptions?: { commitOnError?: (error: unknown) => boolean },
    ): Promise<T> {
      const lock = await acquireBrainLock(path, { timeoutMs: lockTimeoutMs, staleMs: staleLockMs });
      try {
        state = await readSnapshotFromDisk(path);
        if (state.refusal) throw new Error(state.refusal);
        try {
          const result = await fn({ graph: state.graph, audit: state.audit, restorePoints: state.restorePoints });
          await saveUnlocked();
          return result;
        } catch (error) {
          if (txOptions?.commitOnError?.(error) && !state.refusal) {
            await saveUnlocked().catch(() => {});
          }
          throw error;
        }
      } finally {
        await lock.release();
      }
    },
  };
}
