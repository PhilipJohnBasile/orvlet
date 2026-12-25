// Filesystem methods of the client protocol (specs/client-protocol-extensions.md, row 1793).
// `_orvlet/fs/*` lets a remote or embedded UI browse and edit a session's workspace without its own
// file access. Every path passes `resolveWorkspacePath` first; writes also need a session mode that
// allows edits without a per-change approval.
import { watch, type FSWatcher } from "node:fs";
import { cp, lstat, mkdir, readFile, readdir, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { isSecretFilePath } from "@orvlet/shared";
import { z } from "zod";
import { AcpError, AcpErrorCode, parseParams } from "../protocol.js";
import { matchDenyReadRules, type CompiledDenyReadRules } from "@orvlet/shared/deny-read-rules";
import { ruleBehavior, type PermissionRulesPort } from "./permission-rules.js";
import { assertSessionMayWrite, pathRefusal, resolveWorkspacePath, type PathAccess, type ResolvedWorkspacePath } from "./workspace-paths.js";

export const FS_MAX_FILE_BYTES = 16 * 1024 * 1024;
export const FS_MAX_WATCHES_PER_SESSION = 32;
export const FS_DEFAULT_DEBOUNCE_MS = 100;

const sessionId = z.string().min(1).max(512);
const clientPath = z.string().min(1).max(4096);
const encoding = z.enum(["utf8", "base64"]).default("utf8");

export const fsParamsSchemas = {
  readFile: z.object({ sessionId, path: clientPath, encoding }).strict(),
  writeFile: z.object({ sessionId, path: clientPath, content: z.string(), encoding }).strict(),
  createDirectory: z.object({ sessionId, path: clientPath, recursive: z.boolean().default(true) }).strict(),
  readDirectory: z.object({ sessionId, path: clientPath }).strict(),
  getMetadata: z.object({ sessionId, path: clientPath }).strict(),
  copy: z.object({ sessionId, from: clientPath, to: clientPath, recursive: z.boolean().default(false) }).strict(),
  remove: z
    .object({ sessionId, path: clientPath, recursive: z.boolean().default(false), force: z.boolean().default(false) })
    .strict(),
  watch: z
    .object({
      sessionId,
      path: clientPath,
      watchId: z.string().min(1).max(128),
      debounceMs: z.number().int().min(20).max(5000).default(FS_DEFAULT_DEBOUNCE_MS),
    })
    .strict(),
  unwatch: z.object({ sessionId, watchId: z.string().min(1).max(128) }).strict(),
};

/** What the filesystem methods need to know about a session. */
export interface FsSessionView {
  cwd: string;
  /** The ACP mode id (`build`, `edit`, `plan`, `yolo`). */
  modeId(): string;
}

/** The workspace's command sandbox policy as it bears on file access (specs/command-sandbox.md). */
export interface FsSandboxPolicy {
  /** `read-only`, `workspace-write` or `full-access`. */
  mode: string;
  /** Deny-read rules of the policy, compiled for this workspace. */
  denyRead?: CompiledDenyReadRules;
  /** The settings file is unusable: file access is refused rather than guessed. */
  settingsError?: string;
}

export interface ClientFilesystemDeps {
  requireSession(sessionId: string): FsSessionView;
  notify(method: string, params: unknown): void;
  /** The sandbox rules that apply to the workspace; absent means none beyond the path rules. */
  sandboxPolicy?(workspaceRoot: string): Promise<FsSandboxPolicy>;
  /** The project's permission rules (deny, ask, allow) for `Read`, `Write` and `Edit` of a path. */
  permissionRules?: PermissionRulesPort;
}

type EntryType = "file" | "directory" | "symlink" | "other";

function entryType(info: { isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean }): EntryType {
  if (info.isSymbolicLink()) return "symlink";
  if (info.isDirectory()) return "directory";
  if (info.isFile()) return "file";
  return "other";
}

function fsError(error: unknown, path: string): AcpError {
  if (error instanceof AcpError) return error;
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "ENOENT") return new AcpError(AcpErrorCode.ResourceNotFound, `No such file or folder: ${path}`, { reason: "not_found" });
  if (code === "EEXIST" || code === "ERR_FS_CP_EEXIST") return new AcpError(AcpErrorCode.InvalidParams, `Already exists: ${path}`, { reason: "already_exists" });
  if (code === "ERR_FS_EISDIR" || code === "ERR_FS_CP_DIR_TO_NON_DIR" || code === "ERR_FS_CP_NON_DIR_TO_DIR")
    return new AcpError(AcpErrorCode.InvalidParams, `${path}: the source and target differ in type`, { reason: "wrong_type" });
  if (code === "ENOTDIR" || code === "EISDIR" || code === "ENOTEMPTY")
    return new AcpError(AcpErrorCode.InvalidParams, `${path}: ${code === "ENOTEMPTY" ? "the folder is not empty" : code === "EISDIR" ? "is a folder" : "not a folder"}`, {
      reason: code === "ENOTEMPTY" ? "not_empty" : "wrong_type",
    });
  if (code === "EACCES" || code === "EPERM")
    return pathRefusal("approval_required", `The operating system denied access to ${path}.`, { os: code });
  return new AcpError(AcpErrorCode.InternalError, error instanceof Error ? error.message : "File operation failed.");
}

interface ActiveWatch {
  sessionId: string;
  watcher: FSWatcher;
  timer: ReturnType<typeof setTimeout> | undefined;
  pending: Set<string>;
}

export class ClientFilesystem {
  private readonly watches = new Map<string, ActiveWatch>();

  constructor(private readonly deps: ClientFilesystemDeps) {}

  /** The project's permission rules decide a client's file request as they decide the agent's: a deny rule refuses, an ask rule needs the user in the app. */
  private async enforceRules(workspaceRoot: string, target: ResolvedWorkspacePath, access: PathAccess): Promise<void> {
    const decision = await ruleBehavior(this.deps.permissionRules, workspaceRoot, access === "write" ? ["Write", "Edit"] : ["Read"], { file_path: target.path });
    if (decision.behavior === "deny")
      throw pathRefusal("permission_rule", `A project permission rule denies this (${decision.rule ?? "rule"}).`, { rule: decision.rule });
    if (decision.behavior === "ask")
      throw pathRefusal("approval_required", `A project permission rule asks before this (${decision.rule ?? "rule"}); the request cannot be answered here.`, { rule: decision.rule });
  }

  /**
   * The workspace's sandbox rules for one resolved path: a read-only sandbox forbids writes and a
   * deny-read entry forbids reads, exactly as they do for the agent's commands.
   */
  private async enforceSandbox(workspaceRoot: string, target: ResolvedWorkspacePath, access: PathAccess): Promise<void> {
    await this.enforceRules(workspaceRoot, target, access);
    const policy = await this.deps.sandboxPolicy?.(workspaceRoot);
    if (!policy) return;
    if (policy.settingsError)
      throw pathRefusal("sandbox_unavailable", `The command sandbox settings are unusable (${policy.settingsError}); file access is refused until they are fixed.`);
    if (access === "write" && policy.mode === "read-only")
      throw pathRefusal("sandbox_read_only", "The workspace's command sandbox is Read only, so files cannot be changed.", { mode: policy.mode });
    if (access === "read" && policy.denyRead) {
      const rule = matchDenyReadRules(policy.denyRead, target.path) ?? matchDenyReadRules(policy.denyRead, target.real);
      if (rule !== undefined) throw pathRefusal("sandbox_deny_read", `Reading ${target.path} is denied by the sandbox rule ${rule}.`, { rule });
    }
  }

  async readFile(rawParams: unknown) {
    const params = parseParams(fsParamsSchemas.readFile, rawParams);
    const session = this.deps.requireSession(params.sessionId);
    const target = await resolveWorkspacePath({ workspaceRoot: session.cwd, path: params.path, access: "read" });
    await this.enforceSandbox(session.cwd, target, "read");
    try {
      const info = await stat(target.real);
      if (!info.isFile()) throw new AcpError(AcpErrorCode.InvalidParams, `Not a file: ${target.path}`, { reason: "wrong_type" });
      if (info.size > FS_MAX_FILE_BYTES)
        throw pathRefusal("too_large", `The file is larger than ${FS_MAX_FILE_BYTES} bytes.`, { size: info.size, limit: FS_MAX_FILE_BYTES });
      const bytes = await readFile(target.real);
      return {
        content: params.encoding === "base64" ? bytes.toString("base64") : bytes.toString("utf8"),
        encoding: params.encoding,
        size: bytes.byteLength,
      };
    } catch (error) {
      throw fsError(error, target.path);
    }
  }

  async writeFile(rawParams: unknown) {
    const params = parseParams(fsParamsSchemas.writeFile, rawParams);
    const session = this.deps.requireSession(params.sessionId);
    assertSessionMayWrite(session.modeId());
    const target = await resolveWorkspacePath({ workspaceRoot: session.cwd, path: params.path, access: "write" });
    await this.enforceSandbox(session.cwd, target, "write");
    const bytes = params.encoding === "base64" ? decodeBase64(params.content) : Buffer.from(params.content, "utf8");
    if (bytes.byteLength > FS_MAX_FILE_BYTES)
      throw pathRefusal("too_large", `The content is larger than ${FS_MAX_FILE_BYTES} bytes.`, { size: bytes.byteLength, limit: FS_MAX_FILE_BYTES });
    try {
      const existing = await lstat(target.real).catch(() => undefined);
      if (existing?.isDirectory()) throw new AcpError(AcpErrorCode.InvalidParams, `Is a folder: ${target.path}`, { reason: "wrong_type" });
      const directory = dirname(target.real);
      const temporary = join(directory, `.${basename(target.real)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
      try {
        await writeFile(temporary, bytes, { mode: existing ? existing.mode & 0o777 : 0o644, flag: "wx" });
        await rename(temporary, target.real);
      } catch (error) {
        await unlink(temporary).catch(() => undefined);
        throw error;
      }
      return { size: bytes.byteLength };
    } catch (error) {
      throw fsError(error, target.path);
    }
  }

  async createDirectory(rawParams: unknown) {
    const params = parseParams(fsParamsSchemas.createDirectory, rawParams);
    const session = this.deps.requireSession(params.sessionId);
    assertSessionMayWrite(session.modeId());
    const target = await resolveWorkspacePath({ workspaceRoot: session.cwd, path: params.path, access: "write" });
    await this.enforceSandbox(session.cwd, target, "write");
    try {
      await mkdir(target.real, { recursive: params.recursive });
      return {};
    } catch (error) {
      throw fsError(error, target.path);
    }
  }

  async readDirectory(rawParams: unknown) {
    const params = parseParams(fsParamsSchemas.readDirectory, rawParams);
    const session = this.deps.requireSession(params.sessionId);
    const target = await resolveWorkspacePath({ workspaceRoot: session.cwd, path: params.path, access: "read" });
    await this.enforceSandbox(session.cwd, target, "read");
    try {
      const entries = await readdir(target.real, { withFileTypes: true });
      return {
        entries: entries
          .map((entry) => ({ name: entry.name, type: entryType(entry) }))
          .sort((left, right) => left.name.localeCompare(right.name)),
      };
    } catch (error) {
      throw fsError(error, target.path);
    }
  }

  async getMetadata(rawParams: unknown) {
    const params = parseParams(fsParamsSchemas.getMetadata, rawParams);
    const session = this.deps.requireSession(params.sessionId);
    const target = await resolveWorkspacePath({ workspaceRoot: session.cwd, path: params.path, access: "read" });
    await this.enforceSandbox(session.cwd, target, "read");
    try {
      const link = await lstat(resolve(params.path));
      const info = await stat(target.real);
      return {
        type: entryType(info),
        isSymlink: link.isSymbolicLink(),
        size: info.size,
        modifiedAt: info.mtime.toISOString(),
        createdAt: info.birthtime.toISOString(),
        readonly: (info.mode & 0o222) === 0,
      };
    } catch (error) {
      throw fsError(error, target.path);
    }
  }

  async copy(rawParams: unknown) {
    const params = parseParams(fsParamsSchemas.copy, rawParams);
    const session = this.deps.requireSession(params.sessionId);
    assertSessionMayWrite(session.modeId());
    const from = await resolveWorkspacePath({ workspaceRoot: session.cwd, path: params.from, access: "read" });
    const to = await resolveWorkspacePath({ workspaceRoot: session.cwd, path: params.to, access: "write" });
    await this.enforceSandbox(session.cwd, from, "read");
    await this.enforceSandbox(session.cwd, to, "write");
    try {
      const info = await stat(from.real);
      if (info.isDirectory() && !params.recursive)
        throw new AcpError(AcpErrorCode.InvalidParams, `${from.path} is a folder: pass recursive: true to copy it.`, { reason: "wrong_type" });
      if (to.real === from.real || to.real.startsWith(`${from.real}/`))
        throw new AcpError(AcpErrorCode.InvalidParams, "A folder cannot be copied into itself.", { reason: "invalid_target" });
      await cp(from.real, to.real, {
        recursive: params.recursive,
        errorOnExist: true,
        force: false,
        verbatimSymlinks: true,
        // Secret files are never copied, even from inside a copied folder.
        filter: (source) => !isSecretFilePath(source),
      });
      return {};
    } catch (error) {
      throw fsError(error, from.path);
    }
  }

  async remove(rawParams: unknown) {
    const params = parseParams(fsParamsSchemas.remove, rawParams);
    const session = this.deps.requireSession(params.sessionId);
    assertSessionMayWrite(session.modeId());
    const target = await resolveWorkspacePath({ workspaceRoot: session.cwd, path: params.path, access: "write" });
    await this.enforceSandbox(session.cwd, target, "write");
    if (target.real === target.workspaceReal)
      throw pathRefusal("protected_path", "The workspace folder itself cannot be removed.");
    try {
      // A symbolic link is removed as a link, never followed.
      const link = await lstat(resolve(params.path)).catch(() => undefined);
      await rm(link?.isSymbolicLink() ? resolve(params.path) : target.real, { recursive: params.recursive, force: params.force });
      return {};
    } catch (error) {
      throw fsError(error, target.path);
    }
  }

  async watch(rawParams: unknown) {
    const params = parseParams(fsParamsSchemas.watch, rawParams);
    const session = this.deps.requireSession(params.sessionId);
    const target = await resolveWorkspacePath({ workspaceRoot: session.cwd, path: params.path, access: "read" });
    await this.enforceSandbox(session.cwd, target, "read");
    const key = `${params.sessionId}\u0000${params.watchId}`;
    if (this.watches.has(key))
      throw new AcpError(AcpErrorCode.InvalidParams, `Watch id already in use: ${params.watchId}`, { reason: "watch_exists" });
    const inSession = [...this.watches.values()].filter((entry) => entry.sessionId === params.sessionId).length;
    if (inSession >= FS_MAX_WATCHES_PER_SESSION)
      throw new AcpError(AcpErrorCode.InvalidParams, `At most ${FS_MAX_WATCHES_PER_SESSION} watches per session.`, { reason: "too_many_watches" });
    let isDirectory: boolean;
    try {
      isDirectory = (await stat(target.real)).isDirectory();
    } catch (error) {
      throw fsError(error, target.path);
    }
    const active: ActiveWatch = {
      sessionId: params.sessionId,
      pending: new Set<string>(),
      timer: undefined,
      watcher: watch(target.real, { recursive: isDirectory, persistent: false }, (_event, filename) => {
        const changed = filename ? join(target.path, filename.toString()) : target.path;
        if (isSecretFilePath(changed)) return;
        active.pending.add(changed);
        active.timer ??= setTimeout(() => {
          active.timer = undefined;
          const paths = [...active.pending].sort();
          active.pending.clear();
          if (paths.length > 0) this.deps.notify("_orvlet/fs/changed", { sessionId: params.sessionId, watchId: params.watchId, paths });
        }, params.debounceMs);
        active.timer.unref?.();
      }),
    };
    active.watcher.on("error", () => this.stopWatch(key));
    this.watches.set(key, active);
    return { watchId: params.watchId };
  }

  async unwatch(rawParams: unknown) {
    const params = parseParams(fsParamsSchemas.unwatch, rawParams);
    this.deps.requireSession(params.sessionId);
    if (!this.stopWatch(`${params.sessionId}\u0000${params.watchId}`))
      throw new AcpError(AcpErrorCode.InvalidParams, `No such watch: ${params.watchId}`, { reason: "unknown_watch" });
    return {};
  }

  /** Removes the watches of one session (the session closed). */
  closeSession(sessionId: string): void {
    for (const [key, entry] of this.watches) if (entry.sessionId === sessionId) this.stopWatch(key);
  }

  dispose(): void {
    for (const key of [...this.watches.keys()]) this.stopWatch(key);
  }

  private stopWatch(key: string): boolean {
    const entry = this.watches.get(key);
    if (!entry) return false;
    this.watches.delete(key);
    if (entry.timer) clearTimeout(entry.timer);
    entry.watcher.close();
    return true;
  }
}

function decodeBase64(value: string): Buffer {
  if (!/^[A-Za-z0-9+/=\s]*$/u.test(value)) throw new AcpError(AcpErrorCode.InvalidParams, "Content must be base64.");
  return Buffer.from(value, "base64");
}
