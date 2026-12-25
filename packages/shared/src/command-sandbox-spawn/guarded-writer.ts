// File-tool mutations under the private-state guard (specs/tool-approvals.md, "Orvlet's private
// state"). A check in this process can always lose a race against a command that swaps a folder for a
// link between the check and the write. On macOS the write itself therefore runs in a small Node
// process under the same Seatbelt profile as the agent's shell commands, so the kernel refuses any
// write, rename, removal or folder creation that would land in Orvlet's storage, whatever the timing.
// The process is long-lived (one per profile), talks JSON lines over stdio, and every message is
// validated on both sides.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { access, constants, lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import { ORVLET_STORAGE_WRITABLE_SUBFOLDER_NAMES, isPathInside } from "../private-state-write-policy.js";
import { buildPrivateStateSeatbeltProfile, createPrivateStateRulesCache, orvletStorageRoots } from "./private-state-rules.js";
import { SANDBOX_EXEC_PATH, seatbeltCommandPrefix } from "./seatbelt-profile.js";
import { assertPrivateStateWriteAllowed } from "./private-state-write-guard.js";

export interface GuardedWriteOptions {
  /** Refuse an existing file (and a link in its place) instead of replacing it. */
  exclusive?: boolean;
  /** Replace the file with a new one (default); false writes in place (never a hard-linked file). */
  atomic?: boolean;
  createParents?: boolean;
  mode?: number;
}

export type GuardedFileRequest =
  | ({ op: "write"; path: string; data: string } & GuardedWriteOptions)
  | { op: "mkdir"; path: string; recursive: boolean }
  | { op: "remove"; path: string };

const responseSchema = z.union([
  z.object({ id: z.number().int(), ok: z.literal(true) }).strict(),
  z.object({ id: z.number().int(), ok: z.literal(false), code: z.string().max(64).optional(), message: z.string().max(4096) }).strict(),
]);

/** The writer's source, run with `node -e`; it validates each request itself. */
const WRITER_SOURCE = String.raw`
"use strict";
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const C = fs.constants;
const send = (message) => process.stdout.write(JSON.stringify(message) + "\n");
const fail = (code, message) => Object.assign(new Error(message), { code });
const text = (value) => typeof value === "string" && value.length > 0 && value.length < 8192 && path.isAbsolute(value) && !value.includes("\0");
async function write(r) {
  if (typeof r.data !== "string") throw fail("EINVAL", "data must be base64 text");
  const data = Buffer.from(r.data, "base64");
  const mode = Number.isInteger(r.mode) ? r.mode & 0o7777 : 0o644;
  if (r.createParents === true) await fsp.mkdir(path.dirname(r.path), { recursive: true });
  if (r.exclusive === true) {
    const temp = r.path + ".tmp." + process.pid + "." + crypto.randomBytes(6).toString("hex");
    const handle = await fsp.open(temp, C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, mode);
    try {
      try { await handle.writeFile(data); await handle.sync(); } finally { await handle.close(); }
      await fsp.link(temp, r.path);
    } finally {
      await fsp.unlink(temp).catch(() => {});
    }
    return;
  }
  let existingMode;
  try {
    const info = await fsp.lstat(r.path);
    if (info.isSymbolicLink()) throw fail("ELOOP", "Refusing to write through symlink: " + r.path);
    if (r.atomic === false && info.isFile() && info.nlink > 1) throw fail("EMLINK", "Refusing to rewrite " + r.path + " in place: it has " + info.nlink + " hard links.");
    existingMode = info.mode;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (r.atomic === false) {
    const handle = await fsp.open(r.path, C.O_WRONLY | C.O_CREAT | C.O_TRUNC | C.O_NOFOLLOW, mode);
    try { await handle.writeFile(data); await handle.sync(); } finally { await handle.close(); }
    return;
  }
  const temp = r.path + ".tmp." + process.pid + "." + crypto.randomBytes(6).toString("hex");
  const handle = await fsp.open(temp, C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, mode);
  try {
    await handle.writeFile(data);
    if (existingMode !== undefined) await handle.chmod(existingMode & 0o7777);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try { await fsp.rename(temp, r.path); } catch (error) { await fsp.unlink(temp).catch(() => {}); throw error; }
}
async function handle(r) {
  if (!r || typeof r !== "object" || !Number.isInteger(r.id) || !text(r.path)) throw fail("EINVAL", "invalid request");
  if (r.op === "write") return write(r);
  if (r.op === "mkdir") return void (await fsp.mkdir(r.path, { recursive: r.recursive === true }));
  if (r.op === "remove") return fsp.unlink(r.path);
  throw fail("EINVAL", "unknown operation");
}
const lines = require("node:readline").createInterface({ input: process.stdin });
lines.on("line", (line) => {
  let request;
  try { request = JSON.parse(line); } catch { return send({ id: -1, ok: false, code: "EINVAL", message: "invalid JSON" }); }
  const id = Number.isInteger(request && request.id) ? request.id : -1;
  handle(request).then(
    () => send({ id, ok: true }),
    (error) => send({ id, ok: false, code: typeof error.code === "string" ? error.code.slice(0, 64) : undefined, message: String(error.message || error).slice(0, 4000) }),
  );
});
lines.on("close", () => process.exit(0));
`;

const IDLE_EXIT_MS = 30_000;
const RULES = createPrivateStateRulesCache();

class SandboxedWriter {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, { resolve: () => void; reject: (error: Error) => void }>();
  private nextId = 1;
  private idleTimer: NodeJS.Timeout | undefined;
  dead = false;

  constructor(prefix: readonly string[]) {
    const env = { ...process.env, ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}) };
    this.child = spawn(SANDBOX_EXEC_PATH, [...prefix, process.execPath, "-e", WRITER_SOURCE], { stdio: ["pipe", "pipe", "pipe"], env });
    this.child.stderr.resume();
    createInterface({ input: this.child.stdout }).on("line", (line) => this.onLine(line));
    this.child.once("exit", () => this.onExit());
    this.child.once("error", () => this.onExit());
    this.release();
  }

  request(request: GuardedFileRequest): Promise<void> {
    if (this.dead) return Promise.reject(new Error("The guarded file writer stopped."));
    const id = this.nextId++;
    const done = new Promise<void>((resolve, reject) => this.pending.set(id, { resolve, reject }));
    this.hold();
    this.child.stdin.write(`${JSON.stringify({ id, ...request })}\n`);
    return done;
  }

  private onLine(line: string): void {
    let parsed: z.infer<typeof responseSchema>;
    try {
      parsed = responseSchema.parse(JSON.parse(line));
    } catch {
      this.stop(new Error("The guarded file writer sent an invalid message."));
      return;
    }
    const waiter = this.pending.get(parsed.id);
    if (!waiter) return;
    this.pending.delete(parsed.id);
    if (parsed.ok) waiter.resolve();
    else waiter.reject(Object.assign(new Error(parsed.message), parsed.code ? { code: parsed.code } : {}));
    if (this.pending.size === 0) this.release();
  }

  private onExit(): void {
    this.dead = true;
    clearTimeout(this.idleTimer);
    for (const waiter of this.pending.values()) waiter.reject(new Error("The guarded file writer stopped."));
    this.pending.clear();
  }

  private stop(error: Error): void {
    for (const waiter of this.pending.values()) waiter.reject(error);
    this.pending.clear();
    this.dead = true;
    this.child.kill();
  }

  /** Keeps this process alive while a request is pending. */
  private hold(): void {
    clearTimeout(this.idleTimer);
    this.child.ref();
    (this.child.stdout as unknown as { ref?: () => void }).ref?.();
    (this.child.stdin as unknown as { ref?: () => void }).ref?.();
  }

  /** Idle: the writer never keeps this process alive, and exits after a while. */
  private release(): void {
    this.child.unref();
    (this.child.stdout as unknown as { unref?: () => void }).unref?.();
    (this.child.stdin as unknown as { unref?: () => void }).unref?.();
    (this.child.stderr as unknown as { unref?: () => void }).unref?.();
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.child.stdin.end(), IDLE_EXIT_MS);
    this.idleTimer.unref();
  }
}

const writers = new Map<string, SandboxedWriter>();

async function writerFor(env: NodeJS.ProcessEnv): Promise<SandboxedWriter> {
  const available = await access(SANDBOX_EXEC_PATH, constants.X_OK).then(
    () => true,
    () => false,
  );
  if (!available) {
    throw Object.assign(new Error("The private-state guard is required on this Mac but sandbox-exec is not available; the file was not written."), {
      code: "EACCES",
    });
  }
  const rules = await RULES.get(env, env.HOME?.trim() || homedir());
  const prefix = seatbeltCommandPrefix(buildPrivateStateSeatbeltProfile(rules, { offline: true }));
  const key = prefix.join("\u0000");
  const existing = writers.get(key);
  if (existing && !existing.dead) return existing;
  const writer = new SandboxedWriter(prefix);
  writers.set(key, writer);
  return writer;
}

/**
 * Whether a mutation of `path` goes through the guarded writer: on macOS, every path that is not a
 * direct path into Orvlet's storage outside its writable subfolders. Orvlet's own writes of its
 * storage (memory, settings) and a file tool call the user approved for a named storage path keep the
 * direct path; the guard's whole-storage write deny would refuse them.
 */
export function usesGuardedWriter(path: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== "darwin") return false;
  const roots = orvletStorageRoots(env, env.HOME?.trim() || homedir());
  const root = roots.find((candidate) => isPathInside(path, candidate));
  if (!root) return true;
  return ORVLET_STORAGE_WRITABLE_SUBFOLDER_NAMES.some((name) => isPathInside(path, `${root.replace(/[\\/]+$/u, "")}/${name}`));
}

/** Runs one file mutation in the guarded writer (macOS). */
export async function guardedFileRequest(request: GuardedFileRequest, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const writer = await writerFor(env);
  await writer.request(request);
}

export async function guardedWriteFile(path: string, content: Uint8Array | string, options: GuardedWriteOptions = {}, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const data = Buffer.from(typeof content === "string" ? Buffer.from(content, "utf8") : content).toString("base64");
  await guardedFileRequest({ op: "write", path, data, ...options }, env);
}

/**
 * A file mutation for code outside the file system adapter (tool handlers that write workflow drafts
 * and routines): through the guarded writer where it applies, otherwise with the same semantics
 * directly (other platforms, and direct storage paths).
 */
export async function writeFileGuarded(path: string, content: string, options: GuardedWriteOptions = {}): Promise<void> {
  await assertPrivateStateWriteAllowed(path);
  if (usesGuardedWriter(path)) {
    await guardedWriteFile(path, content, options);
    return;
  }
  if (options.createParents) await mkdir(dirname(path), { recursive: true });
  if (options.exclusive) {
    const handle = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, options.mode ?? 0o644);
    try {
      await handle.writeFile(content, "utf8");
    } finally {
      await handle.close();
    }
    return;
  }
  const info = await lstat(path).catch(() => undefined);
  if (info?.isSymbolicLink()) throw Object.assign(new Error(`Refusing to write through symlink: ${path}`), { code: "ELOOP" });
  const temp = `${path}.tmp.${process.pid}.${Date.now()}`;
  const handle = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, options.mode ?? 0o644);
  try {
    await handle.writeFile(content, "utf8");
  } finally {
    await handle.close();
  }
  await rename(temp, path).catch(async (error: unknown) => {
    await unlink(temp).catch(() => undefined);
    throw error;
  });
}

export async function mkdirGuarded(path: string, recursive = true): Promise<void> {
  await assertPrivateStateWriteAllowed(path);
  if (usesGuardedWriter(path)) await guardedFileRequest({ op: "mkdir", path, recursive });
  else await mkdir(path, { recursive });
}
