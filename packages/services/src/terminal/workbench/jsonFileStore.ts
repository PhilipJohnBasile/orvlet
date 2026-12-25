// A small JSON file store for the terminal workbench (specs/terminal-workbench.md): private file
// (0600), atomic writes (temporary file, then rename), one write at a time, and an unreadable or
// invalid file set aside as `<name>.invalid-<time>` instead of being overwritten. Every window has its
// own Local Host, so updates also take a lock file (`<name>.lock`, exclusive create, holding the
// writer's pid) shared across processes. A lock whose holder process is gone (or, without a
// readable holder, older than 30 seconds) is stale and reclaimed by an atomic rename.
import { randomBytes } from "node:crypto";
import { chmod, mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const LOCK_WAIT_MS = 5_000;
/** A lock whose holder cannot be read (written by nothing, or cut short) is stale after this. */
const LOCK_STALE_MS = 30_000;

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Stale when its holder process is gone; a lock without a readable holder only after 30 s. */
async function lockIsStale(lockPath: string): Promise<boolean> {
  const holder = await readFile(lockPath, "utf8").catch(() => null);
  if (holder === null) return false;
  const pid = /^\d+$/.test(holder.trim()) ? Number(holder.trim()) : null;
  if (pid !== null && pid > 0) return !processIsAlive(pid);
  const info = await stat(lockPath).catch(() => null);
  return Boolean(info && Date.now() - info.mtimeMs > LOCK_STALE_MS);
}

export interface JsonFileStore<T> {
  read(): Promise<T>;
  /** Reads, applies `change` and writes the result; changes are serialized. */
  update<R>(change: (current: T) => { next: T; result: R }): Promise<R>;
}

export function createJsonFileStore<T>(params: {
  path: string;
  empty: () => T;
  /** Returns the parsed value, or null when the content is invalid. */
  parse: (value: unknown) => T | null;
  onWarning?: (message: string, details?: Record<string, unknown>) => void;
}): JsonFileStore<T> {
  let queue: Promise<unknown> = Promise.resolve();

  async function setAside(reason: string): Promise<void> {
    const aside = `${params.path}.invalid-${Date.now()}`;
    await rename(params.path, aside).catch(() => undefined);
    params.onWarning?.("[terminal-workbench] set an invalid store file aside", { reason, file: aside });
  }

  async function load(): Promise<T> {
    let raw: string;
    try {
      raw = await readFile(params.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return params.empty();
      throw error;
    }
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      await setAside("not JSON");
      return params.empty();
    }
    const parsed = params.parse(value);
    if (parsed === null) {
      await setAside("unexpected shape");
      return params.empty();
    }
    return parsed;
  }

  async function save(value: T): Promise<void> {
    await mkdir(dirname(params.path), { recursive: true, mode: 0o700 });
    const temporary = `${params.path}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    await chmod(temporary, 0o600);
    await rename(temporary, params.path);
  }

  function serialize<R>(task: () => Promise<R>): Promise<R> {
    const run = queue.then(task, task);
    queue = run.catch(() => undefined);
    return run;
  }

  const lockPath = `${params.path}.lock`;
  async function withFileLock<R>(task: () => Promise<R>): Promise<R> {
    await mkdir(dirname(params.path), { recursive: true, mode: 0o700 });
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      try {
        const handle = await open(lockPath, "wx", 0o600);
        try {
          await handle.writeFile(String(process.pid));
        } finally {
          await handle.close();
        }
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        if (await lockIsStale(lockPath)) {
          // Atomic reclaim: only one waiter can rename the stale lock away.
          const aside = `${lockPath}.stale-${process.pid}-${randomBytes(4).toString("hex")}`;
          const reclaimed = await rename(lockPath, aside).then(
            () => true,
            () => false,
          );
          if (reclaimed) await rm(aside, { force: true });
          continue;
        }
        if (Date.now() > deadline) throw new Error("Another Orvlet window is saving this file. Try again.");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
    try {
      return await task();
    } finally {
      await rm(lockPath, { force: true });
    }
  }

  return {
    read: () => serialize(load),
    update: (change) =>
      serialize(() =>
        withFileLock(async () => {
          const { next, result } = change(await load());
          await save(next);
          return result;
        }),
      ),
  };
}
