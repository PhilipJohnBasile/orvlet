/* oxlint-disable eslint(max-lines) -- The three adapters (this Mac, SFTP, WebDAV) implement one interface and share its atomic-write helpers. */
/**
 * File system adapters for Remote Files (specs/remote-files.md): this Mac, SFTP and WebDAV behind
 * one interface. Writes are atomic: data goes to a temporary name in the destination folder and is
 * renamed into place only when complete.
 */
import { randomUUID } from "node:crypto";
import { constants as fsConstants, createReadStream } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rename, rm, stat, utimes } from "node:fs/promises";
import {
  posix,
  join as joinNative,
  dirname as dirnameNative,
  basename as basenameNative,
  isAbsolute,
  relative as relativeNative,
  resolve as resolveNative,
  sep,
} from "node:path";
import { homedir } from "node:os";
import { PassThrough, Readable, Transform, type Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Client as SSHClient, SFTPWrapper, Stats as SftpStats } from "ssh2";
import {
  isPrivateNetworkHost,
  isSafeEntryName,
  isSafeRelativePath,
  matchesIgnoreRule,
  type RemoteFileEntry,
  type SyncFileState,
} from "@orvlet/shared";

export interface WriteOptions {
  signal?: AbortSignal;
  onBytes?: (bytes: number) => void;
  /** Bytes per second; absent = unlimited. */
  bandwidthBytesPerSecond?: number;
  /** Modification time to set on the written file (ignored where the protocol cannot set it). */
  mtimeMs?: number;
  /** The source's size when known (S3 refuses too-large uploads before reading them). */
  sizeBytes?: number;
}

export interface FileSystemAdapter {
  readonly kind: "local" | "sftp" | "webdav" | "s3" | "ftp";
  home(): Promise<string>;
  list(path: string): Promise<RemoteFileEntry[]>;
  stat(path: string): Promise<RemoteFileEntry | null>;
  openRead(path: string, signal?: AbortSignal): Promise<Readable>;
  /** Writes `source` to `path` atomically (temporary name, then rename over the destination). */
  writeAtomic(path: string, source: Readable, options?: WriteOptions): Promise<void>;
  mkdirp(path: string): Promise<void>;
  /** Removes a file or (recursively) a folder. */
  remove(path: string): Promise<void>;
  /** Renames; replaces an existing file at `to` when `replace` is set. */
  rename(from: string, to: string, replace?: boolean): Promise<void>;
  join(...parts: string[]): string;
  dirname(path: string): string;
  basename(path: string): string;
  close(): void;
}

export class TransferCancelledError extends Error {
  constructor() {
    super("The transfer was cancelled");
    this.name = "AbortError";
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new TransferCancelledError();
}

/** Token-bucket throttle and byte counter. */
export function createMeter(options: WriteOptions): Transform {
  const rate = options.bandwidthBytesPerSecond;
  let allowance = rate ?? 0;
  let last = Date.now();
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      if (options.signal?.aborted) {
        callback(new TransferCancelledError());
        return;
      }
      const forward = () => {
        options.onBytes?.(chunk.length);
        callback(null, chunk);
      };
      if (!rate) {
        forward();
        return;
      }
      const now = Date.now();
      allowance = Math.min(rate, allowance + ((now - last) / 1000) * rate);
      last = now;
      allowance -= chunk.length;
      if (allowance >= 0) {
        forward();
        return;
      }
      setTimeout(forward, Math.ceil((-allowance / rate) * 1000));
    },
  });
}

function partialName(path: string, join: (...parts: string[]) => string, dirname: (p: string) => string, basename: (p: string) => string): string {
  return join(dirname(path), `.${basename(path)}.orvlet-partial-${randomUUID().slice(0, 8)}`);
}

/** Lists every file under `root` (relative POSIX paths), skipping ignored paths and symlinks. */
export async function walkFiles(fs: FileSystemAdapter, root: string, ignore: readonly string[]): Promise<SyncFileState[]> {
  const files: SyncFileState[] = [];
  const visit = async (dir: string, relative: string): Promise<void> => {
    for (const entry of await fs.list(dir)) {
      // Listings are untrusted: a name that is not a single safe segment never becomes a path.
      if (!isSafeEntryName(entry.name)) continue;
      const childRelative = relative ? `${relative}/${entry.name}` : entry.name;
      if (matchesIgnoreRule(childRelative, ignore) || entry.name.includes(".orvlet-partial-")) continue;
      if (entry.type === "directory") await visit(entry.path, childRelative);
      else if (entry.type === "file") files.push({ path: childRelative, size: entry.size, mtimeMs: entry.mtimeMs });
    }
  };
  if (await fs.stat(root)) await visit(root, "");
  return files;
}

/** Joins a POSIX relative path onto an adapter path. */
export function resolveRelative(fs: FileSystemAdapter, root: string, relative: string): string {
  if (!isSafeRelativePath(relative)) throw new Error(`Refused an unsafe path from a listing: ${JSON.stringify(relative)}`);
  return fs.join(root, ...relative.split("/"));
}

/**
 * Makes sure a write, rename or delete at `target` on this Mac stays inside `root`
 * (specs/remote-files.md, "Untrusted servers"): creates missing folders one level at a time,
 * refuses symbolic links on the way or at the target, and checks the real parent is inside the
 * real root.
 */
export async function prepareLocalPathInside(root: string, target: string): Promise<void> {
  const absoluteRoot = resolveNative(root);
  const absoluteTarget = resolveNative(target);
  const relativePath = relativeNative(absoluteRoot, absoluteTarget);
  if (!relativePath || relativePath === ".." || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) {
    throw new Error(`Refused a path outside ${absoluteRoot}: ${absoluteTarget}`);
  }
  const segments = relativePath.split(sep);
  let current = absoluteRoot;
  for (const segment of segments.slice(0, -1)) {
    current = joinNative(current, segment);
    let info: Awaited<ReturnType<typeof lstat>> | null = null;
    try {
      info = await lstat(current);
    } catch {
      info = null;
    }
    if (!info) {
      await mkdir(current).catch(async (error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
      info = await lstat(current);
    }
    if (info.isSymbolicLink()) throw new Error(`Refused to follow the symbolic link ${current}`);
    if (!info.isDirectory()) throw new Error(`${current} is not a folder`);
  }
  try {
    if ((await lstat(absoluteTarget)).isSymbolicLink()) throw new Error(`Refused to replace the symbolic link ${absoluteTarget}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const realRoot = await realpath(absoluteRoot);
  const realParent = await realpath(dirnameNative(absoluteTarget));
  if (realParent !== realRoot && !realParent.startsWith(`${realRoot}${sep}`)) {
    throw new Error(`Refused a path outside ${realRoot}: ${absoluteTarget}`);
  }
}

// ---------------------------------------------------------------------------------------------
// This Mac
// ---------------------------------------------------------------------------------------------

export class LocalFileSystem implements FileSystemAdapter {
  readonly kind = "local" as const;
  async home(): Promise<string> {
    return process.env.HOME?.trim() || homedir();
  }
  private toEntry(path: string, info: Awaited<ReturnType<typeof lstat>>): RemoteFileEntry {
    return {
      name: basenameNative(path),
      path,
      type: info.isDirectory() ? "directory" : info.isFile() ? "file" : info.isSymbolicLink() ? "symlink" : "other",
      size: Number(info.size),
      mtimeMs: Math.round(Number(info.mtimeMs)),
    };
  }
  async list(path: string): Promise<RemoteFileEntry[]> {
    const names = await readdir(path);
    const entries: RemoteFileEntry[] = [];
    for (const name of names.filter(isSafeEntryName)) {
      try {
        entries.push(this.toEntry(joinNative(path, name), await lstat(joinNative(path, name))));
      } catch {
        // Removed while listing.
      }
    }
    return entries.sort(compareEntries);
  }
  async stat(path: string): Promise<RemoteFileEntry | null> {
    try {
      return this.toEntry(path, await lstat(path));
    } catch {
      return null;
    }
  }
  async openRead(path: string): Promise<Readable> {
    return createReadStream(path);
  }
  async writeAtomic(path: string, source: Readable, options: WriteOptions = {}): Promise<void> {
    throwIfAborted(options.signal);
    await mkdir(dirnameNative(path), { recursive: true });
    const parentReal = await realpath(dirnameNative(path));
    const temp = partialName(path, joinNative, dirnameNative, basenameNative);
    try {
      // Created exclusively and never through a link (a link planted at the temporary name fails).
      const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW;
      const handle = await open(temp, flags, 0o644);
      await pipeline(source, createMeter(options), handle.createWriteStream(), { signal: options.signal });
      if (options.mtimeMs !== undefined) {
        const seconds = options.mtimeMs / 1000;
        await utimes(temp, seconds, seconds);
      }
      // Re-check right before the rename: the folder must not have been swapped for a link, and the
      // destination must not be a link.
      if ((await realpath(dirnameNative(path))) !== parentReal) throw new Error(`The folder of ${path} changed during the write`);
      try {
        if ((await lstat(path)).isSymbolicLink()) throw new Error(`Refused to replace the symbolic link ${path}`);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      await rename(temp, path);
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      throw options.signal?.aborted ? new TransferCancelledError() : error;
    }
  }
  async mkdirp(path: string): Promise<void> {
    await mkdir(path, { recursive: true });
  }
  async remove(path: string): Promise<void> {
    await rm(path, { recursive: true, force: false });
  }
  async rename(from: string, to: string, replace = false): Promise<void> {
    if (!replace && (await this.stat(to))) throw new Error(`${to} already exists`);
    await mkdir(dirnameNative(to), { recursive: true });
    await rename(from, to);
  }
  join(...parts: string[]): string {
    return joinNative(...parts);
  }
  dirname(path: string): string {
    return dirnameNative(path);
  }
  basename(path: string): string {
    return basenameNative(path);
  }
  close(): void {}
}

export function compareEntries(a: RemoteFileEntry, b: RemoteFileEntry): number {
  if ((a.type === "directory") !== (b.type === "directory")) return a.type === "directory" ? -1 : 1;
  return a.name.localeCompare(b.name);
}

// ---------------------------------------------------------------------------------------------
// SFTP
// ---------------------------------------------------------------------------------------------

function sftpCall<T>(run: (callback: (error: Error | null | undefined, value?: T) => void) => void): Promise<T> {
  return new Promise((resolve, reject) => run((error, value) => (error ? reject(error) : resolve(value as T))));
}

function sftpType(attrs: SftpStats): RemoteFileEntry["type"] {
  if (attrs.isDirectory()) return "directory";
  if (attrs.isFile()) return "file";
  if (attrs.isSymbolicLink()) return "symlink";
  return "other";
}

export class SftpFileSystem implements FileSystemAdapter {
  readonly kind = "sftp" as const;
  private homePath: string | undefined;
  constructor(
    private readonly sftp: SFTPWrapper,
    private readonly client: SSHClient,
    private readonly onClose: () => void,
  ) {}

  static async open(client: SSHClient, onClose: () => void): Promise<SftpFileSystem> {
    const sftp = await sftpCall<SFTPWrapper>((callback) => client.sftp(callback));
    return new SftpFileSystem(sftp, client, onClose);
  }

  get sshClient(): SSHClient {
    return this.client;
  }

  async home(): Promise<string> {
    this.homePath ??= await sftpCall<string>((callback) => this.sftp.realpath(".", callback));
    return this.homePath;
  }
  async list(path: string): Promise<RemoteFileEntry[]> {
    const items = await sftpCall<Array<{ filename: string; attrs: SftpStats }>>((callback) => this.sftp.readdir(path, callback));
    return items
      // A hostile server may send "..", "a/../b" or NUL; only single safe segments are listed.
      .filter((item) => isSafeEntryName(item.filename))
      .map((item) => ({
        name: item.filename,
        path: posix.join(path, item.filename),
        type: sftpType(item.attrs),
        size: item.attrs.size,
        mtimeMs: item.attrs.mtime * 1000,
      }))
      .sort(compareEntries);
  }
  async stat(path: string): Promise<RemoteFileEntry | null> {
    try {
      const attrs = await sftpCall<SftpStats>((callback) => this.sftp.lstat(path, callback));
      return { name: posix.basename(path), path, type: sftpType(attrs), size: attrs.size, mtimeMs: attrs.mtime * 1000 };
    } catch {
      return null;
    }
  }
  async openRead(path: string): Promise<Readable> {
    return this.sftp.createReadStream(path);
  }
  async writeAtomic(path: string, source: Readable, options: WriteOptions = {}): Promise<void> {
    throwIfAborted(options.signal);
    await this.mkdirp(posix.dirname(path));
    const temp = partialName(path, posix.join, posix.dirname, posix.basename);
    try {
      await pipeline(source, createMeter(options), this.sftp.createWriteStream(temp, { mode: 0o644 }) as Writable, { signal: options.signal });
      if (options.mtimeMs !== undefined) {
        const seconds = Math.round(options.mtimeMs / 1000);
        await sftpCall<void>((callback) => this.sftp.utimes(temp, seconds, seconds, callback));
      }
      await this.rename(temp, path, true);
    } catch (error) {
      await sftpCall<void>((callback) => this.sftp.unlink(temp, callback)).catch(() => undefined);
      throw options.signal?.aborted ? new TransferCancelledError() : error;
    }
  }
  async mkdirp(path: string): Promise<void> {
    if (!path || path === "/" || path === ".") return;
    const existing = await this.stat(path);
    if (existing?.type === "directory") return;
    if (existing) throw new Error(`${path} exists and is not a folder`);
    await this.mkdirp(posix.dirname(path));
    await sftpCall<void>((callback) => this.sftp.mkdir(path, callback)).catch(async (error: unknown) => {
      if ((await this.stat(path))?.type !== "directory") throw error;
    });
  }
  async remove(path: string): Promise<void> {
    const entry = await this.stat(path);
    if (!entry) throw new Error(`${path} does not exist`);
    if (entry.type === "directory") {
      for (const child of await this.list(path)) await this.remove(child.path);
      await sftpCall<void>((callback) => this.sftp.rmdir(path, callback));
    } else {
      await sftpCall<void>((callback) => this.sftp.unlink(path, callback));
    }
  }
  async rename(from: string, to: string, replace = false): Promise<void> {
    const exists = Boolean(await this.stat(to));
    if (exists && !replace) throw new Error(`${to} already exists`);
    await this.mkdirp(posix.dirname(to));
    if (exists) {
      // posix-rename@openssh.com replaces atomically; plain SFTP v3 rename refuses an existing target.
      try {
        await sftpCall<void>((callback) => this.sftp.ext_openssh_rename(from, to, callback));
        return;
      } catch {
        await sftpCall<void>((callback) => this.sftp.unlink(to, callback));
      }
    }
    await sftpCall<void>((callback) => this.sftp.rename(from, to, callback));
  }
  join(...parts: string[]): string {
    return posix.join(...parts);
  }
  dirname(path: string): string {
    return posix.dirname(path);
  }
  basename(path: string): string {
    return posix.basename(path);
  }
  close(): void {
    this.sftp.end();
    this.onClose();
  }
}

// ---------------------------------------------------------------------------------------------
// WebDAV
// ---------------------------------------------------------------------------------------------

function decodeXml(value: string): string {
  return value
    .replace(/&lt;/gu, "<")
    .replace(/&gt;/gu, ">")
    .replace(/&quot;/gu, '"')
    .replace(/&apos;/gu, "'")
    .replace(/&#(\d+);/gu, (_m, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&amp;/gu, "&");
}

/** Minimal PROPFIND multistatus parser (namespace prefixes vary by server). */
export function parsePropfind(xml: string): Array<{ href: string; collection: boolean; size: number; mtimeMs: number }> {
  const responses = xml.match(/<(?:[\w-]+:)?response\b[\s\S]*?<\/(?:[\w-]+:)?response>/gu) ?? [];
  return responses.map((block) => {
    const tag = (name: string) => new RegExp(`<(?:[\\w-]+:)?${name}\\b[^>]*>([\\s\\S]*?)</(?:[\\w-]+:)?${name}>`, "u").exec(block)?.[1];
    const href = decodeXml((tag("href") ?? "").trim());
    const collection = /<(?:[\w-]+:)?collection\b/u.test(block);
    const size = Number(tag("getcontentlength") ?? 0) || 0;
    const modified = tag("getlastmodified");
    return { href, collection, size, mtimeMs: modified ? Date.parse(modified.trim()) || 0 : 0 };
  });
}

export class WebDavFileSystem implements FileSystemAdapter {
  readonly kind = "webdav" as const;
  private readonly base: URL;
  private readonly authorization?: string;

  constructor(url: string, credentials?: { username?: string; password?: string }) {
    const base = new URL(url);
    if (base.protocol !== "https:" && !(base.protocol === "http:" && isPrivateNetworkHost(base.hostname))) {
      throw new Error("Plain http:// WebDAV is allowed only for this Mac and private network addresses; use https://.");
    }
    if (!base.pathname.endsWith("/")) base.pathname += "/";
    this.base = base;
    if (credentials?.username) {
      this.authorization = `Basic ${Buffer.from(`${credentials.username}:${credentials.password ?? ""}`).toString("base64")}`;
    }
  }

  private url(path: string): string {
    const encoded = path
      .split("/")
      .map((segment) => encodeURIComponent(segment))
      .join("/");
    return new URL(encoded, `${this.base.origin}/`).toString();
  }

  private async request(method: string, path: string, init: { headers?: Record<string, string>; body?: RequestInit["body"]; signal?: AbortSignal; duplex?: "half" } = {}): Promise<Response> {
    const response = await fetch(this.url(path), {
      method,
      redirect: "manual",
      headers: { ...(this.authorization ? { authorization: this.authorization } : {}), ...init.headers },
      ...(init.body !== undefined ? { body: init.body } : {}),
      ...(init.signal ? { signal: init.signal } : {}),
      ...(init.duplex ? { duplex: init.duplex } : {}),
    } as RequestInit);
    return response;
  }

  private async expectOk(response: Response, what: string, allowed: number[] = []): Promise<void> {
    if (response.ok || allowed.includes(response.status)) return;
    const text = await response.text().catch(() => "");
    throw new Error(`WebDAV ${what} failed: HTTP ${response.status}${text ? ` ${text.replace(/<[^>]+>/gu, " ").replace(/\s+/gu, " ").trim().slice(0, 200)}` : ""}`);
  }

  async home(): Promise<string> {
    return decodeURIComponent(this.base.pathname).replace(/\/$/u, "") || "/";
  }
  async list(path: string): Promise<RemoteFileEntry[]> {
    const response = await this.request("PROPFIND", path.endsWith("/") ? path : `${path}/`, { headers: { depth: "1", "content-type": "application/xml" } });
    await this.expectOk(response, `listing ${path}`);
    const own = posix.normalize(path).replace(/\/$/u, "") || "/";
    const ownSegments = own.split("/").filter(Boolean);
    const decodeSegments = (rawPath: string): string[] | null => {
      try {
        return rawPath.split("/").filter(Boolean).map((segment) => decodeURIComponent(segment));
      } catch {
        return null;
      }
    };
    const entries: RemoteFileEntry[] = [];
    for (const item of parsePropfind(await response.text())) {
      let rawPath: string;
      try {
        rawPath = item.href.startsWith("http") ? new URL(item.href).pathname : item.href;
      } catch {
        continue;
      }
      // Only direct children of the listed folder, compared segment by segment after decoding.
      const segments = decodeSegments(rawPath);
      if (!segments || segments.length !== ownSegments.length + 1) continue;
      if (!ownSegments.every((segment, index) => segments[index] === segment)) continue;
      const name = segments.at(-1)!;
      if (!isSafeEntryName(name)) continue;
      entries.push({
        name,
        path: posix.join(own, name),
        type: item.collection ? "directory" : "file",
        size: item.size,
        mtimeMs: item.mtimeMs,
      });
    }
    return entries
      .sort(compareEntries);
  }
  async stat(path: string): Promise<RemoteFileEntry | null> {
    const response = await this.request("PROPFIND", path, { headers: { depth: "0", "content-type": "application/xml" } });
    if (response.status === 404) return null;
    await this.expectOk(response, `reading ${path}`);
    const item = parsePropfind(await response.text())[0];
    if (!item) return null;
    const clean = path.replace(/\/$/u, "") || "/";
    return { name: posix.basename(clean), path: clean, type: item.collection ? "directory" : "file", size: item.size, mtimeMs: item.mtimeMs };
  }
  async openRead(path: string, signal?: AbortSignal): Promise<Readable> {
    const response = await this.request("GET", path, signal ? { signal } : {});
    await this.expectOk(response, `downloading ${path}`);
    if (!response.body) return Readable.from([]);
    return Readable.fromWeb(response.body as never);
  }
  async writeAtomic(path: string, source: Readable, options: WriteOptions = {}): Promise<void> {
    throwIfAborted(options.signal);
    await this.mkdirp(posix.dirname(path));
    const temp = partialName(path, posix.join, posix.dirname, posix.basename);
    const metered = new PassThrough();
    const piping = pipeline(source, createMeter(options), metered, { signal: options.signal });
    try {
      const response = await this.request("PUT", temp, {
        body: Readable.toWeb(metered) as never,
        duplex: "half",
        headers: { "content-type": "application/octet-stream" },
        ...(options.signal ? { signal: options.signal } : {}),
      });
      await piping;
      await this.expectOk(response, `uploading ${path}`);
      await this.rename(temp, path, true);
    } catch (error) {
      piping.catch(() => undefined);
      await this.request("DELETE", temp).catch(() => undefined);
      throw options.signal?.aborted ? new TransferCancelledError() : error;
    }
  }
  async mkdirp(path: string): Promise<void> {
    const clean = posix.normalize(path).replace(/\/$/u, "");
    if (!clean || clean === "/" || clean === ".") return;
    const existing = await this.stat(clean);
    if (existing?.type === "directory") return;
    if (existing) throw new Error(`${clean} exists and is not a folder`);
    await this.mkdirp(posix.dirname(clean));
    const response = await this.request("MKCOL", `${clean}/`);
    await this.expectOk(response, `creating ${clean}`, [405]);
  }
  async remove(path: string): Promise<void> {
    const entry = await this.stat(path);
    if (!entry) throw new Error(`${path} does not exist`);
    const response = await this.request("DELETE", entry.type === "directory" ? `${entry.path}/` : entry.path);
    await this.expectOk(response, `deleting ${path}`);
  }
  async rename(from: string, to: string, replace = false): Promise<void> {
    await this.mkdirp(posix.dirname(to));
    const response = await this.request("MOVE", from, { headers: { destination: this.url(to), overwrite: replace ? "T" : "F" } });
    if (response.status === 412) throw new Error(`${to} already exists`);
    await this.expectOk(response, `moving ${from}`);
  }
  join(...parts: string[]): string {
    return posix.join(...parts);
  }
  dirname(path: string): string {
    return posix.dirname(path);
  }
  basename(path: string): string {
    return posix.basename(path);
  }
  close(): void {}
}

/** Copies one file between adapters atomically; returns the bytes written. */
export async function copyFileBetween(
  from: FileSystemAdapter,
  fromPath: string,
  to: FileSystemAdapter,
  toPath: string,
  options: WriteOptions = {},
): Promise<void> {
  const source = await from.openRead(fromPath, options.signal);
  // A copy that stops for any reason destroys the source, so an unread download (FTP holds its
  // connection until the data is read) never stays open (specs/remote-files.md, "Cancelling").
  const stop = () => source.destroy(new TransferCancelledError());
  options.signal?.addEventListener("abort", stop, { once: true });
  try {
    await to.writeAtomic(toPath, source, options);
  } catch (error) {
    if (!source.destroyed) source.destroy();
    throw error;
  } finally {
    options.signal?.removeEventListener("abort", stop);
  }
}

/** Creates the sync/delete trash path and moves `path` there (same adapter, same root). */
export async function moveToTrash(fs: FileSystemAdapter, path: string, trashPath: string): Promise<void> {
  await fs.mkdirp(fs.dirname(trashPath));
  await fs.rename(path, trashPath, false);
}

/** Local move that also works across volumes. */
export async function moveLocalAcrossVolumes(from: string, to: string): Promise<void> {
  await mkdir(dirnameNative(to), { recursive: true });
  try {
    await rename(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    const { cp } = await import("node:fs/promises");
    await cp(from, to, { recursive: true, preserveTimestamps: true, errorOnExist: true, force: false });
    await rm(from, { recursive: true, force: true });
  }
}

export async function localPathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}
