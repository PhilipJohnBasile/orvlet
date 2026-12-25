import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import {
  ARTIFACT_LIMITS,
  ARTIFACT_SCHEME,
  SHA256_HEX_PATTERN,
  canonicalArtifactManifestJson,
  getArtifactMediaType,
  isAllowedCdnCandidateUrl,
  isSafeArtifactRelativePath,
  parseArtifactUrl,
  type ArtifactMcpAppMountRequest,
  type ArtifactMountRequest,
  type ArtifactMountResult,
} from "@orvlet/shared/artifacts";
import {
  isMcpAppHost,
  resolveArtifactScopeHost,
  resolveLiveArtifactHost,
  resolveMcpAppHost,
  type ArtifactDocumentMode,
} from "./artifactSandboxPolicy.js";
import { withArtifactFileHandoff } from "./artifactFileHandoff.js";
import type { ArtifactFileMountSources, ArtifactFileTicketMountResult } from "@orvlet/shared/artifact-file-mount";
import { buildMcpAppHostPage, injectMcpAppDocumentBootstrap } from "./mcpAppHostPage.js";

/**
 * Main-owned copies of artifact versions served by `orvlet-artifact:` (specs/artifacts.md). The
 * renderer hands Main the bytes of one version it read through the workspace's own services; Main
 * verifies the version hash, writes the files under `<root>/<host>/<versionHash>/` and serves only
 * files whose realpath stays inside that directory. Remote workspace paths are never mounted. A
 * version encrypted at rest is kept in memory only (specs/encrypted-storage.md, "Temporary
 * plaintext copies"): it is never written under the root.
 */

interface MountInfo {
  scriptless: boolean;
  approvedCdnUrls: string[];
  /** Files of a memory-only mount, by relative path; absent for a disk mount. */
  memory?: Map<string, Uint8Array>;
  memoryBytes?: number;
  /** A disk mount of a remote workspace's version; local encryption does not remove it. */
  remote?: boolean;
}

export interface ResolvedArtifactFile {
  /** The mounted copy on disk; null for a memory-only mount (it has no file to open elsewhere). */
  filePath: string | null;
  mediaType: string;
  mode: ArtifactDocumentMode;
  approvedCdnUrls: string[];
}

const MCP_APP_ENTRY = "app.html";
const MCP_HOST_ENTRY = "index.html";
/** All memory-only mounts together; the least recently mounted are dropped first beyond it. */
export const ARTIFACT_MEMORY_MOUNT_MAX_BYTES = 256 * 1024 * 1024;

function sha256Hex(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function isInside(root: string, candidate: string): boolean {
  return candidate.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

export class ArtifactMountStore {
  private readonly mounts = new Map<string, MountInfo>();
  private pending: Promise<void> = Promise.resolve();

  private enqueue<T>(run: () => Promise<T>): Promise<T> {
    const result = this.pending.then(run);
    this.pending = result.then(() => undefined, () => undefined);
    return result;
  }

  constructor(
    private readonly root: string,
    private readonly memoryMaxBytes = ARTIFACT_MEMORY_MOUNT_MAX_BYTES,
  ) {}

  /** Mounts are a cache of versions the renderer already holds; they never outlive a run. */
  reset(): Promise<void> { return this.enqueue(() => this.resetCache()); }

  private async resetCache(): Promise<void> {
    this.mounts.clear();
    await rm(this.root, { recursive: true, force: true });
    await mkdir(this.root, { recursive: true, mode: 0o700 });
  }

  mount(request: ArtifactMountRequest): Promise<ArtifactMountResult> {
    return this.enqueue(() => this.mountBytes(request));
  }

  private async mountBytes(request: ArtifactMountRequest): Promise<ArtifactMountResult> {
    const files = validateMountFiles(request);
    const manifestFiles = files.map((file) => ({
      path: file.path,
      sha256: sha256Hex(file.data),
      size: file.data.byteLength,
    }));
    const computed = sha256Hex(
      canonicalArtifactManifestJson({ entry: request.entry, files: manifestFiles }),
    );
    if (computed !== request.versionHash) {
      throw new Error("Artifact version hash does not match its files");
    }
    if (typeof request.scopeKey !== "string" || request.scopeKey.length === 0) {
      throw new Error("Artifact scope is missing");
    }
    if (request.live !== undefined && (request.scriptless === true || typeof request.live?.artifactId !== "string")) {
      throw new Error("Invalid live artifact mount");
    }
    const host = request.live
      ? resolveLiveArtifactHost(request.scopeKey, request.live.artifactId)
      : resolveArtifactScopeHost(request.scopeKey);
    const approvedCdnUrls = (request.approvedCdnUrls ?? [])
      .filter(isAllowedCdnCandidateUrl)
      .slice(0, ARTIFACT_LIMITS.maxApprovedCdnUrls);
    const key = `${host}/${request.versionHash}`;
    if (request.memoryOnly === true) {
      // Encrypted at rest: no plaintext copy on disk. An earlier one of this version is removed, and so
      // are the disk copies of every other task and live artifact (versions opened before encryption
      // was turned on), so no plaintext temporary lives on until the next start. MCP App mounts and
      // mounts of remote workspaces' versions are not covered by this machine's encryption.
      await this.removeDiskMounts();
      const memory = new Map(files.map((file) => [file.path, file.data] as const));
      const memoryBytes = files.reduce((total, file) => total + file.data.byteLength, 0);
      this.mounts.delete(key);
      this.mounts.set(key, { scriptless: request.scriptless === true, approvedCdnUrls, memory, memoryBytes });
      this.evictMemoryMounts(key);
    } else {
      await this.writeVersion(host, request.versionHash, files);
      this.mounts.set(key, {
        scriptless: request.scriptless === true,
        approvedCdnUrls,
        ...(request.remoteWorkspace === true ? { remote: true } : {}),
      });
    }
    return {
      host,
      url: `${ARTIFACT_SCHEME}://${host}/${request.versionHash}/${encodeArtifactPath(request.entry)}`,
    };
  }

  /** Private Host-authorized route; never accepts renderer filesystem paths. */
  mountFiles(request: ArtifactFileMountSources, current: () => boolean): Promise<ArtifactFileTicketMountResult> {
    return this.enqueue(async () => {
      if (!current()) throw new Error("Artifact Host is no longer current");
      const result = await withArtifactFileHandoff(request, this.root, async (staging, admitted) => {
        if (!current()) throw new Error("Artifact Host is no longer current");
        const host = admitted.live ? resolveLiveArtifactHost(admitted.scopeKey, admitted.live.artifactId)
          : resolveArtifactScopeHost(admitted.scopeKey);
        const directory = join(this.root, host); await mkdir(directory, { recursive: true, mode: 0o700 });
        const target = join(directory, admitted.versionHash);
        const existed = await lstat(target).then(file => file.isDirectory(), () => false);
        if (!existed) await rename(staging, target);
        if (!current()) {
          if (!existed) await rm(target, { recursive: true, force: true });
          throw new Error("Artifact Host is no longer current");
        }
        const approvedCdnUrls = admitted.approvedCdnUrls.filter(isAllowedCdnCandidateUrl);
        this.mounts.set(`${host}/${admitted.versionHash}`, { scriptless: false, approvedCdnUrls });
        return { host, url: `${ARTIFACT_SCHEME}://${host}/${admitted.versionHash}/${encodeArtifactPath(admitted.entry)}` };
      });
      return result.status === "pinned" ? { status: "mounted", mount: result.value } : result;
    });
  }

  mountMcpApp(request: ArtifactMcpAppMountRequest): Promise<ArtifactMountResult> {
    return this.enqueue(() => this.mountMcpBytes(request));
  }

  private async mountMcpBytes(request: ArtifactMcpAppMountRequest): Promise<ArtifactMountResult> {
    for (const [name, value] of [
      ["workspaceKey", request.workspaceKey],
      ["serverName", request.serverName],
      ["resourceUri", request.resourceUri],
    ] as const) {
      if (typeof value !== "string" || value.length === 0 || value.length > 2048) {
        throw new Error(`Invalid MCP App ${name}`);
      }
    }
    if (!request.resourceUri.startsWith("ui://")) throw new Error("MCP App resource is not ui://");
    if (typeof request.html !== "string") throw new Error("MCP App HTML is missing");
    const rawHtml = new TextEncoder().encode(request.html);
    if (rawHtml.byteLength > ARTIFACT_LIMITS.mcpAppHtmlMaxBytes) {
      throw new Error("MCP App HTML is too large");
    }
    const html = new TextEncoder().encode(injectMcpAppDocumentBootstrap(request.html));
    const host = resolveMcpAppHost(request);
    const hostPage = new TextEncoder().encode(
      buildMcpAppHostPage({ appPath: `./${MCP_APP_ENTRY}`, title: request.serverName }),
    );
    const versionHash = sha256Hex(
      canonicalArtifactManifestJson({
        entry: MCP_HOST_ENTRY,
        files: [
          { path: MCP_APP_ENTRY, sha256: sha256Hex(html), size: html.byteLength },
          { path: MCP_HOST_ENTRY, sha256: sha256Hex(hostPage), size: hostPage.byteLength },
        ],
      }),
    );
    await this.writeVersion(host, versionHash, [
      { path: MCP_APP_ENTRY, data: html },
      { path: MCP_HOST_ENTRY, data: hostPage },
    ]);
    this.mounts.set(`${host}/${versionHash}`, { scriptless: false, approvedCdnUrls: [] });
    return { host, url: `${ARTIFACT_SCHEME}://${host}/${versionHash}/${MCP_HOST_ENTRY}` };
  }

  /**
   * Ephemeral memory-only mount for offscreen `html_preview` rendering (specs/visual-replies.md, WS-1C).
   * Writes nothing to disk, allows zero CDN origins, and removes itself as soon as `release()` runs.
   */
  mountVisualReplyPreview(html: string): Promise<{ url: string; release: () => void }> {
    return this.enqueue(async () => {
      const data = new TextEncoder().encode(html);
      const entry = "index.html";
      const versionHash = sha256Hex(
        canonicalArtifactManifestJson({
          entry,
          files: [{ path: entry, sha256: sha256Hex(data), size: data.byteLength }],
        }),
      );
      const host = `vp-${randomUUID().replaceAll("-", "").slice(0, 24)}`;
      const key = `${host}/${versionHash}`;
      this.mounts.set(key, {
        scriptless: false,
        approvedCdnUrls: [],
        memory: new Map([[entry, data]]),
        memoryBytes: data.byteLength,
      });
      this.evictMemoryMounts(key);
      return {
        url: `${ARTIFACT_SCHEME}://${host}/${versionHash}/${entry}`,
        release: () => {
          this.mounts.delete(key);
        },
      };
    });
  }

  /**
   * Removes the plaintext disk copies of every task and live artifact origin. Memory-only mounts,
   * MCP App mounts (not task content) and remote workspaces' mounts stay.
   */
  private async removeDiskMounts(): Promise<void> {
    for (const host of await readdir(this.root).catch(() => [] as string[])) {
      if (isMcpAppHost(host)) continue;
      const dir = join(this.root, host);
      for (const name of await readdir(dir).catch(() => [] as string[])) {
        if (name.startsWith(".staging-")) continue;
        const key = `${host}/${name}`;
        const info = this.mounts.get(key);
        if (info?.memory || info?.remote) continue;
        await rm(join(dir, name), { recursive: true, force: true });
        this.mounts.delete(key);
      }
    }
  }

  /** Drops the least recently mounted memory-only versions beyond the byte bound (never `keep`). */
  private evictMemoryMounts(keep: string): void {
    let total = 0;
    for (const info of this.mounts.values()) total += info.memoryBytes ?? 0;
    for (const [key, info] of this.mounts) {
      if (total <= this.memoryMaxBytes) break;
      if (!info.memory || key === keep) continue;
      this.mounts.delete(key);
      total -= info.memoryBytes ?? 0;
    }
  }

  /** Every CDN URL approved by a mounted version; the partition proxy lets only these origins through. */
  allApprovedCdnUrls(): string[] {
    return [...this.mounts.values()].flatMap((info) => info.approvedCdnUrls);
  }

  approvedCdnUrls(host: string, versionHash: string): readonly string[] {
    return this.mounts.get(`${host}/${versionHash}`)?.approvedCdnUrls ?? [];
  }

  /** Resolves a request URL to a mounted regular file, or null (served as 404). */
  async resolve(url: string): Promise<ResolvedArtifactFile | null> {
    const parsed = parseArtifactUrl(url);
    if (!parsed) return null;
    const info = this.mounts.get(`${parsed.host}/${parsed.versionHash}`);
    if (!info) return null;
    if (info.memory) {
      if (!info.memory.has(parsed.path)) return null;
      return {
        filePath: null,
        mediaType: mediaTypeFor(parsed.host, parsed.path),
        mode: modeFor(parsed.host, parsed.path, info),
        approvedCdnUrls: info.approvedCdnUrls,
      };
    }
    let versionRoot: string;
    let candidate: string;
    try {
      const rootReal = await realpath(this.root);
      versionRoot = await realpath(join(rootReal, parsed.host, parsed.versionHash));
      if (!isInside(rootReal, versionRoot)) return null;
      candidate = await realpath(join(versionRoot, ...parsed.path.split("/")));
    } catch {
      return null;
    }
    if (!isInside(versionRoot, candidate)) return null;
    try {
      if (!(await stat(candidate)).isFile()) return null;
    } catch {
      return null;
    }
    return {
      filePath: candidate,
      mediaType: mediaTypeFor(parsed.host, parsed.path),
      mode: modeFor(parsed.host, parsed.path, info),
      approvedCdnUrls: info.approvedCdnUrls,
    };
  }

  async read(url: string): Promise<(ResolvedArtifactFile & { data: Buffer }) | null> {
    const resolved = await this.resolve(url);
    if (!resolved) return null;
    if (resolved.filePath === null) {
      const parsed = parseArtifactUrl(url);
      const data = parsed ? this.mounts.get(`${parsed.host}/${parsed.versionHash}`)?.memory?.get(parsed.path) : undefined;
      return data ? { ...resolved, data: Buffer.from(data) } : null;
    }
    try {
      return { ...resolved, data: await readFile(resolved.filePath) };
    } catch {
      return null;
    }
  }

  /** Response bodies borrow immutable mount bytes or own one file descriptor, never a full-file copy. */
  async openResponse(url: string, head = false): Promise<(ResolvedArtifactFile & { body: ReadableStream | null }) | null> {
    const resolved = await this.resolve(url);
    if (!resolved) return null;
    if (resolved.filePath === null) {
      const parsed = parseArtifactUrl(url);
      const data = parsed ? this.mounts.get(`${parsed.host}/${parsed.versionHash}`)?.memory?.get(parsed.path) : undefined;
      if (!data) return null;
      let offset = 0;
      // Do not use a byte stream: enqueue would transfer/detach the mount's backing ArrayBuffer.
      const body = head ? null : new ReadableStream<Uint8Array>({
        pull(controller) {
          if (offset === data.byteLength) { controller.close(); return; }
          const end = Math.min(offset + 64 * 1024, data.byteLength);
          controller.enqueue(data.subarray(offset, end));
          offset = end;
        },
      }, { highWaterMark: 0 });
      return { ...resolved, body };
    }
    try {
      const file = await open(resolved.filePath, "r");
      try {
        if (head) { await file.close(); return { ...resolved, body: null }; }
        // Native byte stream: bounded reads, with descriptor closure on EOF, error or cancellation.
        // Node and lib.dom disagree on BYOB reader generics; both expose the same WHATWG stream.
        const body = file.readableWebStream({ autoClose: true }) as unknown as ReadableStream;
        return { ...resolved, body };
      } catch (error) {
        await file.close();
        throw error;
      }
    } catch {
      return null;
    }
  }

  private async writeVersion(
    host: string,
    versionHash: string,
    files: ReadonlyArray<{ path: string; data: Uint8Array }>,
  ): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const hostDir = join(this.root, host);
    const target = join(hostDir, versionHash);
    // Content-addressed: an existing directory already holds exactly these bytes.
    if (await lstat(target).then((entry) => entry.isDirectory(), () => false)) return;
    const staging = join(hostDir, `.staging-${randomUUID()}`);
    try {
      for (const file of files) {
        const destination = join(staging, ...file.path.split("/"));
        if (!isInside(staging, destination)) throw new Error("Artifact path escapes its version");
        await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
        await writeFile(destination, file.data, { mode: 0o600, flag: "wx" });
      }
      await rename(staging, target).catch(async (error: unknown) => {
        if (await lstat(target).then((entry) => entry.isDirectory(), () => false)) return;
        throw error;
      });
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }
}

function validateMountFiles(request: ArtifactMountRequest): Array<{ path: string; data: Uint8Array }> {
  if (!SHA256_HEX_PATTERN.test(request.versionHash ?? "")) {
    throw new Error("Invalid artifact version hash");
  }
  if (!isSafeArtifactRelativePath(request.entry)) throw new Error("Invalid artifact entry path");
  if (!Array.isArray(request.files) || request.files.length === 0) {
    throw new Error("Artifact version has no files");
  }
  if (request.files.length > ARTIFACT_LIMITS.maxAssets + 1) {
    throw new Error("Artifact version has too many files");
  }
  const seen = new Set<string>();
  let total = 0;
  const files = request.files.map((file) => {
    if (!file || !isSafeArtifactRelativePath(file.path) || seen.has(file.path)) {
      throw new Error("Invalid artifact file path");
    }
    if (!(file.data instanceof Uint8Array)) throw new Error("Invalid artifact file data");
    seen.add(file.path);
    total += file.data.byteLength;
    return { path: file.path, data: file.data };
  });
  if (!seen.has(request.entry)) throw new Error("Artifact entry is not among its files");
  if (total > ARTIFACT_LIMITS.versionMaxBytes) throw new Error("Artifact version is too large");
  return files;
}

function mediaTypeFor(host: string, path: string): string {
  if (isMcpAppHost(host) && path === MCP_APP_ENTRY) return "text/html; charset=utf-8";
  return getArtifactMediaType(path);
}

function modeFor(host: string, path: string, info: MountInfo): ArtifactDocumentMode {
  if (isMcpAppHost(host)) return path === MCP_HOST_ENTRY ? "mcp-host" : "mcp-app";
  return info.scriptless ? "scriptless" : "artifact";
}

export function encodeArtifactPath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

