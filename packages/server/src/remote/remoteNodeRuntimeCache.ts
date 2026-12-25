import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { chmod, lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { currentOfflineModeState } from "@orvlet/shared/offline-guard";
import {
  REMOTE_NODE_RUNTIME_MANIFEST,
  buildRemoteNodeRuntimeArchiveUrl,
  isAllowedRemoteNodeDistBaseUrl,
  isRemoteNodeRuntimePlatform,
  parseRemoteNodeRuntimeManifest,
  type RemoteNodeRuntimeManifest,
  type RemoteNodeRuntimePlatform,
} from "@orvlet/server/remote/remoteNodeRuntimeManifest.js";
import {
  RUNTIME_REVISIONS_DIR,
  linkRuntimeRevision,
  migrateRuntimeRevision,
  recordDigest,
  remoteNodeRuntimeRevisionDir,
  removeCachedRuntimeAt,
  removeRemoteNodeRuntimeRevision,
  type CachedRuntimeRecord,
} from "@orvlet/server/remote/remoteNodeRuntimeRevisions.js";

export {
  remoteNodeRuntimeManifestDigest,
  remoteNodeRuntimeRevisionDir,
  removeRemoteNodeRuntimeRevision,
  type CachedRuntimeRecord,
} from "@orvlet/server/remote/remoteNodeRuntimeRevisions.js";

/**
 * This computer's cache of the pinned Node.js runtimes for remote hosts
 * (specs/ssh-remote-workspaces.md, "Node.js runtime on demand"):
 * `<cacheDir>/node/<version>/<platform>` is a symbolic link to
 * `<cacheDir>/node/.revisions/<sha256 of the runtime manifest>` (row 2286). Two manifests have two
 * revisions and coexist; removing a revision removes only its own directory and the links that point
 * at it.
 */

export class RemoteNodeRuntimeOfflineError extends Error {
  readonly code = "EOFFLINE";
  constructor(version: string, platform: string) {
    super(
      `Work offline is on, so Orvlet did not download Node.js ${version} for ${platform}, which this remote host needs. ` +
        "Turn off Work offline to download it once; Orvlet keeps it on this Mac for later connections.",
    );
    this.name = "RemoteNodeRuntimeOfflineError";
  }
}

export interface RemoteNodeRuntimeDownloadProgress {
  receivedBytes: number;
  totalBytes: number;
}

export interface EnsureRemoteNodeRuntimeOptions {
  platformArch: string;
  cacheDir: string;
  manifest?: RemoteNodeRuntimeManifest;
  /** Replaces the manifest's distribution base URL (tests and unpackaged runs only; hashes still apply). */
  distBaseUrl?: string;
  fetch?: typeof fetch;
  /** Defaults to this process's Work offline state. */
  isOffline?: () => boolean;
  signal?: AbortSignal;
  log?: (message: string) => void;
  /** System tar used to unpack the `.tar.xz` archive. */
  tarCommand?: string;
}

export interface RemoteNodeRuntimeResult {
  binaryPath: string;
  version: string;
  platform: RemoteNodeRuntimePlatform;
  source: "cache" | "download";
  url?: string;
}

const PROGRESS_INTERVAL_MS = 1_000;
const inFlight = new Map<string, Promise<RemoteNodeRuntimeResult>>();

export function remoteNodeRuntimeDir(cacheDir: string, version: string, platform: string): string {
  return join(cacheDir, "node", version, platform);
}

async function sha256OfFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(createReadStream(path), hash);
  return hash.digest("hex");
}

function formatMegabytes(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(1);
}

function resolveManifest(options: EnsureRemoteNodeRuntimeOptions): RemoteNodeRuntimeManifest {
  return parseRemoteNodeRuntimeManifest(options.manifest ?? REMOTE_NODE_RUNTIME_MANIFEST);
}

function resolvePlatform(platformArch: string): RemoteNodeRuntimePlatform {
  if (!isRemoteNodeRuntimePlatform(platformArch)) {
    throw new Error(`Orvlet has no pinned Node.js runtime for remote platform ${platformArch}.`);
  }
  return platformArch;
}

/** Returns the verified cached binary, or null (a copy that does not verify is removed). */
export async function readVerifiedCachedRemoteNodeRuntime(
  options: Pick<EnsureRemoteNodeRuntimeOptions, "platformArch" | "cacheDir" | "manifest" | "log">,
): Promise<RemoteNodeRuntimeResult | null> {
  const manifest = resolveManifest(options);
  const platform = resolvePlatform(options.platformArch);
  const pin = manifest.platforms[platform];
  const dir = remoteNodeRuntimeDir(options.cacheDir, manifest.version, platform);
  const binaryPath = join(dir, "node");
  let record: CachedRuntimeRecord;
  try {
    record = JSON.parse(await readFile(join(dir, "runtime.json"), "utf8")) as CachedRuntimeRecord;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    options.log?.(`Cached Node.js ${manifest.version} for ${platform} has an unreadable record; it will be downloaded again.`);
    await removeCachedRuntimeAt(options.cacheDir, dir);
    return null;
  }
  const matchesPin =
    record?.schemaVersion === 1 &&
    record.version === manifest.version &&
    record.platform === platform &&
    record.archiveSha256 === pin.archiveSha256 &&
    record.binarySha256 === pin.binarySha256;
  let binarySha256: string | null = null;
  if (matchesPin) {
    try {
      binarySha256 = await sha256OfFile(binaryPath);
    } catch {
      binarySha256 = null;
    }
  }
  if (!matchesPin || binarySha256 !== pin.binarySha256) {
    options.log?.(
      `Cached Node.js ${manifest.version} for ${platform} does not match the pinned SHA-256; it will be downloaded again.`,
    );
    await removeCachedRuntimeAt(options.cacheDir, dir);
    return null;
  }
  const digest = recordDigest(record);
  const stats = await lstat(dir).catch(() => null);
  if (stats?.isDirectory()) {
    options.log?.(`Moving cached Node.js ${manifest.version} for ${platform} into the content-addressed revisions store`);
    await migrateRuntimeRevision(options.cacheDir, dir, manifest.version, platform, digest);
  }
  return { binaryPath, version: manifest.version, platform, source: "cache" };
}

function runTar(tarCommand: string, args: string[], signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(tarCommand, args, { stdio: ["ignore", "ignore", "pipe"], signal });
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 4096) stderr += chunk.toString("utf8");
    });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`tar exited with code ${String(code)}: ${stderr.trim()}`));
    });
  });
}

async function downloadArchive(params: {
  url: string;
  destination: string;
  expectedBytes: number;
  fetchImpl: typeof fetch;
  signal?: AbortSignal;
  onProgress: (progress: RemoteNodeRuntimeDownloadProgress) => void;
}): Promise<string> {
  // One request; redirects are not followed and nothing is retried (the next attempt is the user's).
  const response = await params.fetchImpl(params.url, { redirect: "manual", signal: params.signal });
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`Downloading ${params.url} failed: HTTP ${response.status}${response.status >= 300 && response.status < 400 ? " (redirects are not followed)" : ""}.`);
  }
  const announced = Number(response.headers.get("content-length") ?? Number.NaN);
  if (Number.isFinite(announced) && announced !== params.expectedBytes) {
    await response.body.cancel().catch(() => undefined);
    throw new Error(
      `Downloading ${params.url} failed: the server announced ${announced} bytes, the pinned size is ${params.expectedBytes}.`,
    );
  }
  const hash = createHash("sha256");
  let received = 0;
  let lastReport = 0;
  const source = Readable.fromWeb(response.body as import("node:stream/web").ReadableStream<Uint8Array>);
  source.on("data", (chunk: Buffer) => {
    received += chunk.length;
    if (received > params.expectedBytes) {
      source.destroy(new Error(`Downloading ${params.url} failed: more than the pinned ${params.expectedBytes} bytes arrived.`));
      return;
    }
    hash.update(chunk);
    const now = Date.now();
    if (now - lastReport >= PROGRESS_INTERVAL_MS || received === params.expectedBytes) {
      lastReport = now;
      params.onProgress({ receivedBytes: received, totalBytes: params.expectedBytes });
    }
  });
  await pipeline(source, createWriteStream(params.destination, { flags: "wx", mode: 0o600 }));
  if (received !== params.expectedBytes) {
    throw new Error(`Downloading ${params.url} failed: received ${received} bytes, the pinned size is ${params.expectedBytes}.`);
  }
  return hash.digest("hex");
}

async function downloadAndInstall(
  options: EnsureRemoteNodeRuntimeOptions,
  manifest: RemoteNodeRuntimeManifest,
  platform: RemoteNodeRuntimePlatform,
): Promise<RemoteNodeRuntimeResult> {
  const log = options.log ?? (() => undefined);
  const pin = manifest.platforms[platform];
  const isOffline = options.isOffline ?? (() => currentOfflineModeState()?.isOffline() === true);
  if (isOffline()) {
    throw new RemoteNodeRuntimeOfflineError(manifest.version, platform);
  }
  const distBaseUrl = options.distBaseUrl?.trim() || manifest.distBaseUrl;
  if (!isAllowedRemoteNodeDistBaseUrl(distBaseUrl)) {
    throw new Error(`The Node.js download address must be https (or http to this computer): ${distBaseUrl}`);
  }
  const url = buildRemoteNodeRuntimeArchiveUrl(manifest, platform, distBaseUrl);
  const stagingDir = join(options.cacheDir, "node", `.staging-${platform}-${randomUUID()}`);
  await mkdir(stagingDir, { recursive: true, mode: 0o700 });
  try {
    log(`Downloading Node.js ${manifest.version} for ${platform} from ${url} (${formatMegabytes(pin.archiveBytes)} MB, needed once for this kind of remote host)`);
    const archivePath = join(stagingDir, pin.archive);
    const archiveSha256 = await downloadArchive({
      url,
      destination: archivePath,
      expectedBytes: pin.archiveBytes,
      fetchImpl: options.fetch ?? fetch,
      signal: options.signal,
      onProgress: ({ receivedBytes, totalBytes }) => {
        log(
          `download progress: Node.js ${manifest.version} ${platform} ${formatMegabytes(receivedBytes)}/${formatMegabytes(totalBytes)} MB (${Math.floor((receivedBytes / totalBytes) * 100)}%)`,
        );
      },
    });
    if (archiveSha256 !== pin.archiveSha256) {
      throw new Error(
        `The Node.js ${manifest.version} archive for ${platform} from ${url} does not match the pinned SHA-256 (expected ${pin.archiveSha256}, received ${archiveSha256}); it was discarded.`,
      );
    }
    const member = `node-v${manifest.version}-${platform}`;
    const extractDir = join(stagingDir, "extract");
    await mkdir(extractDir);
    await runTar(
      options.tarCommand ?? (process.platform === "darwin" ? "/usr/bin/tar" : "tar"),
      ["-xJf", archivePath, "-C", extractDir, `${member}/bin/node`, `${member}/LICENSE`],
      options.signal,
    );
    const installDir = join(stagingDir, "install");
    await mkdir(installDir);
    await rename(join(extractDir, member, "bin", "node"), join(installDir, "node"));
    await rename(join(extractDir, member, "LICENSE"), join(installDir, "LICENSE"));
    await chmod(join(installDir, "node"), 0o755);
    const binarySha256 = await sha256OfFile(join(installDir, "node"));
    if (binarySha256 !== pin.binarySha256) {
      throw new Error(
        `bin/node in the Node.js ${manifest.version} archive for ${platform} does not match the pinned SHA-256 (expected ${pin.binarySha256}, received ${binarySha256}).`,
      );
    }
    const record: CachedRuntimeRecord = {
      schemaVersion: 1,
      version: manifest.version,
      platform,
      url,
      archiveSha256,
      binarySha256,
      installedAt: new Date().toISOString(),
    };
    await writeFile(join(installDir, "runtime.json"), `${JSON.stringify(record, null, 2)}\n`);
    const digest = recordDigest(record);
    const revisionDir = remoteNodeRuntimeRevisionDir(options.cacheDir, digest);
    await mkdir(join(options.cacheDir, "node", RUNTIME_REVISIONS_DIR), { recursive: true, mode: 0o700 });
    try {
      await rename(installDir, revisionDir);
    } catch {
      // Another Host wrote this revision meanwhile; keep it only when it is the same manifest and binary.
      let existingDigest: string | null = null;
      try {
        existingDigest = recordDigest(JSON.parse(await readFile(join(revisionDir, "runtime.json"), "utf8")) as CachedRuntimeRecord);
      } catch {
        existingDigest = null;
      }
      const existingBinary = await sha256OfFile(join(revisionDir, "node")).catch(() => null);
      if (existingDigest !== digest || existingBinary !== pin.binarySha256) {
        await rm(revisionDir, { recursive: true, force: true });
        await rename(installDir, revisionDir);
      } else {
        await rm(installDir, { recursive: true, force: true });
      }
    }
    const finalDir = await linkRuntimeRevision(options.cacheDir, manifest.version, platform, digest);
    log(`Node.js ${manifest.version} for ${platform} verified (SHA-256 ${archiveSha256}) and kept in ${revisionDir}`);
    return { binaryPath: join(finalDir, "node"), version: manifest.version, platform, source: "download", url };
  } finally {
    await rm(stagingDir, { recursive: true, force: true });
  }
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Cross-process lock for one runtime version and platform: an atomically created directory that records
 * the owner's pid. A lock whose owner has died (for example a killed first run) is reclaimed.
 */
export async function withInstallLock<T>(
  cacheDir: string,
  version: string,
  platform: string,
  signal: AbortSignal | undefined,
  body: () => Promise<T>,
  pollMs = 200,
): Promise<T> {
  const lockDir = join(cacheDir, "node", `.lock-${version}-${platform}`);
  await mkdir(join(cacheDir, "node"), { recursive: true, mode: 0o700 });
  for (;;) {
    signal?.throwIfAborted();
    try {
      await mkdir(lockDir, { mode: 0o700 });
      await writeFile(join(lockDir, "pid"), String(process.pid));
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const owner = Number.parseInt(await readFile(join(lockDir, "pid"), "utf8").catch(() => ""), 10);
      if (Number.isInteger(owner) && owner > 0 && !processIsAlive(owner)) {
        await rm(lockDir, { recursive: true, force: true });
        continue;
      }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }
  try {
    return await body();
  } finally {
    await rm(lockDir, { recursive: true, force: true });
  }
}

/**
 * Returns the verified pinned Node.js runtime for a remote platform, downloading it once when it is
 * not cached. Concurrent calls in one process share one download.
 */
export async function ensureRemoteNodeRuntime(options: EnsureRemoteNodeRuntimeOptions): Promise<RemoteNodeRuntimeResult> {
  const manifest = resolveManifest(options);
  const platform = resolvePlatform(options.platformArch);
  const cached = await readVerifiedCachedRemoteNodeRuntime({ ...options, manifest });
  if (cached) {
    options.log?.(`Using Node.js ${manifest.version} for ${platform} cached on this computer`);
    return cached;
  }
  const key = `${options.cacheDir}\0${manifest.version}\0${platform}`;
  const pending = inFlight.get(key);
  if (pending) return pending;
  const task = withInstallLock(options.cacheDir, manifest.version, platform, options.signal, async () => {
    const again = await readVerifiedCachedRemoteNodeRuntime({ ...options, manifest });
    return again ?? downloadAndInstall(options, manifest, platform);
  }).finally(() => inFlight.delete(key));
  inFlight.set(key, task);
  return task;
}

