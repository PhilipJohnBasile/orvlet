// Spec: specs/worktrees.md, "Explicit Park and original-checkout restore".
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { AsyncLocalStorage } from "node:async_hooks";
import { realpath } from "node:fs/promises";
import { assertPathNotParked } from "./worktreeParkingReclaim.js";
import { dirname, basename, join, isAbsolute, relative, resolve } from "node:path";
import type { WorktreeParkingUseAdmission, WorktreeParkingUseTarget, WorktreeParkingUsePermit } from "@orvlet/shared";
import { createServiceLogger } from "../logger/serviceLogger.js";

const log = createServiceLogger("worktree-admission");

function overlaps(a: string, b: string): boolean {
  const inside = (root: string, path: string) => { const part = relative(root, path); return part === "" || (part !== ".." && !part.startsWith("../") && !isAbsolute(part)); };
  return inside(a, b) || inside(b, a);
}
/** One instance per Local Host, owned by its existing worktree service composition. */
export function createWorktreeParkingAdmission(): WorktreeParkingUseAdmission & {
  acquireExclusive(target: WorktreeParkingUseTarget, repositoryPath?: string, report?: boolean): WorktreeParkingUsePermit & { run<T>(operation: () => Promise<T>): Promise<T> };
} {
  const ownerContext = new AsyncLocalStorage<{ path: string; identity: string; repositoryPath?: string }>();
  let resolving = 0;
  const uses = new Set<{ path: string; identity: string; resource?: "git" }>();
  const exclusive = new Set<{ path: string; identity: string; resource?: "git"; repositoryPath?: string }>();
  function key(target: WorktreeParkingUseTarget) {
    if (!target.workspacePath || !isAbsolute(target.workspacePath)) throw new Error("Worktree admission requires an absolute local path.");
    return { path: resolve(target.workspacePath), identity: target.workspaceIdentity?.trim() || target.workspacePath, ...(target.resource ? { resource: target.resource } : {}) };
  }
  const conflict = (a: ReturnType<typeof key> & { repositoryPath?: string }, b: ReturnType<typeof key> & { repositoryPath?: string }) => a.identity === b.identity || overlaps(a.path, b.path) || Boolean(a.repositoryPath && b.resource === "git" && overlaps(a.repositoryPath, b.path)) || Boolean(b.repositoryPath && a.resource === "git" && overlaps(b.repositoryPath, a.path));
  function blockers(entry: ReturnType<typeof key> & { repositoryPath?: string }, write: boolean) {
    return {
      resolving: write ? resolving : 0,
      exclusive: [...exclusive].filter((active) => active !== ownerContext.getStore() && conflict(entry, active)).length,
      gitUses: write ? [...uses].filter((active) => active.resource === "git" && conflict(entry, active)).length : 0,
      otherUses: write ? [...uses].filter((active) => active.resource !== "git" && conflict(entry, active)).length : 0,
    };
  }
  function reserve(target: WorktreeParkingUseTarget, write: boolean, repositoryPath?: string, report = true): WorktreeParkingUsePermit & { run<T>(operation: () => Promise<T>): Promise<T> } {
    const entry = { ...key(target), ...(repositoryPath ? { repositoryPath: resolve(repositoryPath) } : {}) };
    const blocked = blockers(entry, write);
    if (blocked.resolving || blocked.exclusive || blocked.gitUses || blocked.otherUses) {
      // Counts only: never paths or identities (AGENTS.md logging rules).
      if (report) log.info("Worktree admission refused", blocked);
      throw new Error("The checkout is in use or reserved for parking. Retry after its work finishes.");
    }
    const collection = write ? exclusive : uses;
    collection.add(entry);
    return { release: () => { collection.delete(entry); }, run: (operation) => ownerContext.run(entry, operation) };
  }
  async function acquireUse(target: WorktreeParkingUseTarget): Promise<WorktreeParkingUsePermit> {
    // Reserve before asynchronous realpath/journal reads. An unresolved alias refuses exclusive admission.
    const initial = reserve(target, false); resolving += 1;
    try {
      let existing = resolve(target.workspacePath); const missing: string[] = [];
      for (;;) {
        try { existing = await realpath(existing); break; }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(existing) === existing) throw error;
          missing.unshift(basename(existing)); existing = dirname(existing);
        }
      }
      const path = join(existing, ...missing);
      await assertPathNotParked(path);
      const canonical = reserve({ ...target, workspacePath: path }, false);
      initial.release(); return canonical;
    } catch (error) { initial.release(); throw error; }
    finally { resolving -= 1; }
  }
  return { acquireUse, acquireExclusive: (target, repositoryPath, report) => reserve(target, true, repositoryPath, report) };
}

/** Non-filesystem methods retain their shape; async filesystem entries release after settlement. */
export function withWorktreeOperationAdmission<T extends object>(service: T, admission: WorktreeParkingUseAdmission | undefined,
  target: (method: string, args: unknown[]) => WorktreeParkingUseTarget | WorktreeParkingUseTarget[] | null): T {
  if (!admission) return service;
  return new Proxy(service, { get(object, property, receiver) {
    const value: unknown = Reflect.get(object, property, receiver);
    if (typeof value !== "function" || typeof property !== "string") return value;
    // Match ProxyChannel's event contract: dynamic factories return Event synchronously.
    // Their workspace key scopes observation; watcher/job owners retain lifetime admission.
    if (/^on[A-Z]/.test(property)) return value.bind(object);
    return (...args: unknown[]) => {
      const scope = target(property, args);
      if (!scope) return Reflect.apply(value, object, args);
      return (async () => {
        const permits: WorktreeParkingUsePermit[] = [];
        try {
          for (const item of Array.isArray(scope) ? scope : [scope]) permits.push(await admission.acquireUse(item));
          return await Reflect.apply(value, object, args);
        } finally { for (const permit of permits) permit.release(); }
      })();
    };
  } });
}
/** Only explicit path fields identify filesystem scope; arbitrary strings are not identities. */
export function worktreeOperationTarget(args: unknown[]): WorktreeParkingUseTarget | null {
  const value = args[0];
  if (typeof value === "string" && isAbsolute(value)) return { workspacePath: value };
  if (!value || typeof value !== "object") return null;
  const fields = value as Record<string, unknown>;
  const path = [fields.worktreePath, fields.rootPath, fields.workspacePath, fields.filePath, fields.path, fields.cwd].find((field) => typeof field === "string" && isAbsolute(field));
  if (typeof path !== "string") return [fields.project, fields.workspace, fields.ref].reduce<WorktreeParkingUseTarget | null>((found, nested) => found ?? (nested && typeof nested === "object" ? worktreeOperationTarget([nested]) : null), null);
  return { workspacePath: path, ...(typeof fields.workspaceIdentity === "string" ? { workspaceIdentity: fields.workspaceIdentity } : {}) };
}

export function worktreeFileOperationTargets(args: unknown[]): WorktreeParkingUseTarget | WorktreeParkingUseTarget[] | null {
  const target = worktreeOperationTarget(args);
  if (target) return target;
  const fields = args[0] as { paths?: unknown } | undefined;
  if (Array.isArray(fields?.paths)) return fields.paths.filter((path): path is string => typeof path === "string" && isAbsolute(path)).map((path) => ({ workspacePath: path }));
  return null;
}

/** Watchers retain their permit until the public close/dispose path succeeds. Unknown internal closure stays conservatively held. */
export function withWorktreeWatcherAdmission<T extends { watch(params: { path: string; recursive?: boolean }): Promise<{ id: string }>; unwatch(params: { id: string }): Promise<void>; disposeAll(): void }>(service: T, admission: WorktreeParkingUseAdmission): T {
  const permits = new Map<string, WorktreeParkingUsePermit>();
  return new Proxy(service, { get(object, property, receiver) {
    if (property === "watch") return async (params: { path: string; recursive?: boolean }) => {
      const permit = await admission.acquireUse({ workspacePath: params.path });
      try { const result = await object.watch(params); permits.set(result.id, permit); return result; }
      catch (error) { permit.release(); throw error; }
    };
    if (property === "unwatch") return async (params: { id: string }) => {
      await object.unwatch(params); permits.get(params.id)?.release(); permits.delete(params.id);
    };
    if (property === "disposeAll") return () => { object.disposeAll(); for (const permit of permits.values()) permit.release(); permits.clear(); };
    const value: unknown = Reflect.get(object, property, receiver);
    return typeof value === "function" ? value.bind(object) : value;
  } });
}

/** A stop request is not closure; terminal permits leave only on their backend exit observation. */
export function createWorktreeProcessPermit(permit: WorktreeParkingUsePermit | undefined) {
  let closed = false;
  return {
    requestStop() {},
    observeExit() { if (!closed) { closed = true; permit?.release(); } },
  };
}
/** Called only after the owning GroupProcess has joined and attempted its existing cleanup. */
export async function requireWorktreeProcessGroupClosed(pid: number | undefined): Promise<void> {
  // Explicit reclaim is unsupported on Windows; retain its existing job cleanup semantics.
  if (pid === undefined || process.platform === "win32") return;
  const deadline = Date.now() + 1000;
  for (;;) {
    try { process.kill(-pid, 0); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ESRCH") return;
      if (code === "EPERM" && process.platform === "darwin") {
        // Darwin may refuse the signal probe after the group has gone. EPERM itself is never closure.
        const { stdout } = await promisify(execFile)("/bin/ps", ["-axo", "pid=,pgid="], { timeout: 5000, maxBuffer: 1024 * 1024 });
        const rows = stdout.trim().split("\n").map((line) => line.trim().split(/\s+/));
        if (!rows.length || rows.some((row) => row.length !== 2 || row.some((value) => !/^[0-9]+$/.test(value)))) throw new Error("Owned job group census is invalid; parking admission retained.");
        if (!rows.some((row) => Number(row[1]) === pid)) return;
      } else {
        const safeCode = typeof code === "string" && /^[A-Z_]{1,40}$/.test(code) ? code : "UNKNOWN";
        throw new Error(`Owned job group closure is uncertain (${safeCode}); parking admission retained.`, { cause: error });
      }
    }
    if (Date.now() >= deadline) throw new Error("Owned job group remains; parking admission retained.");
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
}
