import type { ArtifactFileMountSources } from "@orvlet/shared/artifact-file-mount";
import { parseLiveArtifactDeclaration } from "@orvlet/shared/live-artifacts";
import { createHash } from "node:crypto";
import { lstat, mkdir, open, readFile, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  ARTIFACT_LIMITS,
  canonicalArtifactManifestJson,
  getArtifactKindForPath,
  getArtifactMediaType,
  isAllowedCdnCandidateUrl,
} from "@orvlet/shared/artifacts";
import {
  LIVE_ARTIFACT_LIMITS,
  LIVE_ARTIFACT_TOOL_NAME_PATTERN,
  type LiveArtifactRecord,
} from "@orvlet/shared/live-artifacts";
import type {
  ArtifactSummary,
  ArtifactVersionContent,
  ArtifactVersionBinaryContent,
  ArtifactVersionReadRequest,
  ArtifactVersionSummary,
  IArtifactService,
} from "./artifact.js";
import {
  artifactManifestSchema,
  readArtifactIndex,
  writeBytesAtomically,
  writeJsonAtomically,
  type ArtifactIndex,
  type ArtifactIndexEntry,
  type ArtifactManifest,
} from "./artifactIndex.js";
import {
  plaintextArtifactCipher,
  storedArtifactFileKind,
  type ArtifactStorageCipher,
} from "../encryptedStorage/artifactEnvelope.js";
import { withFileLock } from "@orvlet/shared/node";
import { extractCdnCandidates } from "./artifactReferences.js";
import { readEntryFiles, writeContainedFile, type CapturedFile } from "./artifactWorkspaceFiles.js";
import {
  applyLiveArtifactDecision,
  applyLiveArtifactStateOperation,
  readLiveArtifactFile,
  summarizeLiveArtifact,
  writeLiveArtifactFile,
  type LiveArtifactFile,
} from "./liveArtifactRecord.js";

/** Content-addressed artifact version store (specs/artifacts.md). */

const TASK_KEY_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const THUMBNAIL_FILE = "thumbnail.png";

function sha256Hex(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

export function resolveArtifactTaskKey(taskId: string): string {
  if (typeof taskId !== "string" || taskId.length === 0) throw new Error("Task id is missing");
  return TASK_KEY_PATTERN.test(taskId) ? taskId : `h${sha256Hex(`task\0${taskId}`).slice(0, 48)}`;
}

export function createArtifactStore(options: {
  /** Resolved per call: the data base directory can change after startup. */
  rootDir: string | (() => string);
  now?: () => number;
  fileMountDataRoot?: () => string;
  registerFileMount?: (source: ArtifactFileMountSources) => Promise<string>;
  onWarning?: (message: string) => void;
  /**
   * Encryption at rest of every file under the task's folder (specs/encrypted-storage.md, "Artifact
   * and review encryption"), handed over by the encrypted-storage service. Without it the store
   * writes plaintext and reports sealed files as locked.
   */
  cipher?: ArtifactStorageCipher;
}): IArtifactService {
  const now = options.now ?? Date.now;
  const warn = options.onWarning ?? (() => {});
  const locks = new Map<string, Promise<void>>();
  const cipher = options.cipher ?? plaintextArtifactCipher("artifacts");
  // Paths relative to the store root: the additional data that binds a sealed file to its place.
  const relIndex = (taskKey: string) => `${taskKey}/index.json`;
  const relObject = (taskKey: string, sha: string) => `${taskKey}/objects/${sha}`;
  const relManifest = (taskKey: string, hash: string) => `${taskKey}/versions/${hash}.json`;
  const relLive = (taskKey: string, artifactId: string) => `${taskKey}/live/${artifactId}.json`;
  const relThumbnail = (taskKey: string, artifactId: string) =>
    `${taskKey}/thumbnails/${artifactId}-${THUMBNAIL_FILE}`;
  const decodeAt = (relativePath: string) => (stored: Buffer) => cipher.decode(relativePath, stored);
  const encodeAt = (relativePath: string) => (plaintext: Buffer) => cipher.encode(relativePath, plaintext);

  const rootDir = () => (typeof options.rootDir === "string" ? options.rootDir : options.rootDir());
  const taskDir = (taskKey: string) => join(rootDir(), taskKey);
  const indexPath = (taskKey: string) => join(taskDir(taskKey), "index.json");
  const objectPath = (taskKey: string, sha: string) => join(taskDir(taskKey), "objects", sha);
  const manifestPath = (taskKey: string, hash: string) =>
    join(taskDir(taskKey), "versions", `${hash}.json`);

  /**
   * Calls for one task run one at a time in this process. A call that changes the task's files
   * (`write`) also holds the index's file lock, because every window's Host has its own store on
   * the same data folder. The queue keeps only a settled placeholder, never a call's result, and
   * forgets the task once it is idle.
   */
  function withTask<T>(
    taskId: string,
    run: (taskKey: string, index: ArtifactIndex) => Promise<T>,
    access: "read" | "write" = "read",
  ): Promise<T> {
    const taskKey = resolveArtifactTaskKey(taskId);
    const previous = locks.get(taskKey) ?? Promise.resolve();
    const step = async () =>
      run(taskKey, await readArtifactIndex(indexPath(taskKey), warn, decodeAt(relIndex(taskKey))));
    const next = previous.then(() => (access === "write" ? withFileLock(indexPath(taskKey), step) : step()));
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    locks.set(taskKey, tail);
    void tail.then(() => {
      if (locks.get(taskKey) === tail) locks.delete(taskKey);
    });
    return next;
  }

  const livePath = (taskKey: string, artifactId: string) =>
    join(taskDir(taskKey), "live", `${artifactId}.json`);

  /** Reads, changes and (when `write` is true) stores one artifact's live data under the task lock. */
  function withLive<T>(
    taskId: string,
    artifactId: string,
    run: (file: LiveArtifactFile) => { result: T; write: boolean },
  ): Promise<T> {
    return withTask(taskId, async (taskKey, index) => {
      if (typeof artifactId !== "string" || !/^[a-f0-9]{24}$/.test(artifactId)) {
        throw new Error("Unknown artifact");
      }
      requireEntry(index, artifactId);
      const path = livePath(taskKey, artifactId);
      const relative = relLive(taskKey, artifactId);
      const file = await readLiveArtifactFile(path, warn, decodeAt(relative));
      const { result, write } = run(file);
      if (write) await writeLiveArtifactFile(path, file, encodeAt(relative));
      return result;
    }, "write");
  }

  const saveIndex = (taskKey: string, index: ArtifactIndex) =>
    writeJsonAtomically(indexPath(taskKey), index, encodeAt(relIndex(taskKey)));

  /** An object's plaintext, checked against its name; also whether it was stored sealed. */
  async function readObject(taskKey: string, sha: string): Promise<{ data: Buffer; sealed: boolean }> {
    const stored = await readFile(objectPath(taskKey, sha));
    const data = await cipher.decode(relObject(taskKey, sha), stored);
    if (sha256Hex(data) !== sha) throw new Error("Artifact version data is damaged");
    return { data, sealed: storedArtifactFileKind(stored) === "sealed" };
  }

  function requireEntry(index: ArtifactIndex, artifactId: string): ArtifactIndexEntry {
    const entry = typeof artifactId === "string" ? index.artifacts[artifactId] : undefined;
    if (!entry) throw new Error("Unknown artifact");
    return entry;
  }

  function summarize(taskKey: string, artifactId: string, entry: ArtifactIndexEntry): ArtifactSummary {
    const latest = entry.versions[entry.versions.length - 1]!;
    return {
      artifactId,
      taskKey,
      path: entry.path,
      kind: entry.kind,
      title: entry.title,
      starred: entry.starred,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
      latestVersionHash: latest.hash,
      versionCount: entry.versions.length,
      hasThumbnail: entry.hasThumbnail,
      approvedCdnUrls: [...entry.approvedCdnUrls],
      cdnCandidates: entry.cdnCandidates.map((candidate) => ({ ...candidate })),
    };
  }

  async function storeVersion(taskKey: string, entry: string, files: CapturedFile[]) {
    const manifest: ArtifactManifest = {
      v: 1,
      entry,
      files: files
        .map((file) => ({
          path: file.path,
          sha256: sha256Hex(file.data),
          size: file.data.byteLength,
          mediaType: getArtifactMediaType(file.path),
        }))
        .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0)),
    };
    const hash = sha256Hex(canonicalArtifactManifestJson(manifest));
    await mkdir(join(taskDir(taskKey), "objects"), { recursive: true, mode: 0o700 });
    for (const file of files) {
      // Content-addressed: an existing object already holds these bytes (in either stored form).
      const sha = sha256Hex(file.data);
      const path = objectPath(taskKey, sha);
      if (await lstat(path).then(() => true, () => false)) continue;
      await writeBytesAtomically(path, await cipher.encode(relObject(taskKey, sha), file.data));
    }
    await writeJsonAtomically(manifestPath(taskKey, hash), manifest, encodeAt(relManifest(taskKey, hash)));
    return { hash, manifest };
  }

  async function readManifest(taskKey: string, hash: string): Promise<ArtifactManifest> {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error("Unknown artifact version");
    const stored = await readFile(manifestPath(taskKey, hash));
    return artifactManifestSchema.parse(
      JSON.parse((await cipher.decode(relManifest(taskKey, hash), stored)).toString("utf8")),
    );
  }

  function appendVersion(
    entry: ArtifactIndexEntry,
    version: ArtifactVersionSummary,
  ): { version: ArtifactVersionSummary; created: boolean } {
    const latest = entry.versions[entry.versions.length - 1];
    if (latest?.hash === version.hash) return { version: latest, created: false };
    entry.versions.push(version);
    while (entry.versions.length > ARTIFACT_LIMITS.maxVersionsPerArtifact) entry.versions.shift();
    entry.updatedAt = version.createdAt;
    return { version, created: true };
  }

  function readVersion(params: ArtifactVersionReadRequest & { encoding: "binary-v1" }): Promise<ArtifactVersionContent | ArtifactVersionBinaryContent>;
  function readVersion(params: ArtifactVersionReadRequest): Promise<ArtifactVersionContent>;
  function readVersion({ taskId, artifactId, versionHash, encoding, fileMount, allowLive }: ArtifactVersionReadRequest & { encoding?: "binary-v1" }): Promise<ArtifactVersionContent | ArtifactVersionBinaryContent> {
    return withTask(taskId, async (taskKey, index) => {
      if (encoding !== undefined && encoding !== "binary-v1") throw new Error("Unsupported artifact response encoding");
      const entry = requireEntry(index, artifactId);
      if (!entry.versions.some((version) => version.hash === versionHash)) throw new Error("Unknown artifact version");
      const manifest = await readManifest(taskKey, versionHash);
      if (encoding === "binary-v1" && fileMount === true && options.registerFileMount && options.fileMountDataRoot
        && !(await cipher.encryptsNow())) {
        let plain = true;
        for (const file of manifest.files) {
          const path = objectPath(taskKey, file.sha256);
          const info = await lstat(path);
          if (!info.isFile() || info.size !== file.size) { plain = false; break; }
          const handle = await open(path, "r");
          try {
            const header = Buffer.alloc(8); const { bytesRead } = await handle.read(header, 0, 8, 0);
            if (storedArtifactFileKind(header.subarray(0, bytesRead)) !== "plaintext") { plain = false; break; }
          } finally { await handle.close(); }
        }
        if (plain) {
          const entryFile = manifest.files.find(file => file.path === manifest.entry);
          if (!entryFile) throw new Error("Artifact entry is missing");
          const entryBytes = (await readObject(taskKey, entryFile.sha256)).data;
          const declaration = entry.kind === "html" && allowLive !== false ? parseLiveArtifactDeclaration(entryBytes.toString("utf8")) : null;
          const ticket = await options.registerFileMount({ dataRoot: options.fileMountDataRoot(), scopeKey: taskKey,
            versionHash, entry: manifest.entry, files: manifest.files.map(({ path, sha256, size }) => ({ path, sha256, size })),
            approvedCdnUrls: [...entry.approvedCdnUrls], ...(declaration ? { live: { artifactId } } : {}) });
          return [{ artifactId, versionHash, entry: manifest.entry, encryptedAtRest: false, fileTicket: ticket },
            [[entryFile.path, entryFile.mediaType, entryBytes]]];
        }
      }
      const files: ArtifactVersionBinaryContent[1] = [];
      let encryptedAtRest = await cipher.encryptsNow();
      for (const file of manifest.files) {
        const { data, sealed } = await readObject(taskKey, file.sha256);
        encryptedAtRest ||= sealed;
        files.push([file.path, file.mediaType, data]);
      }
      const metadata = { artifactId, versionHash, entry: manifest.entry, encryptedAtRest };
      if (encoding === "binary-v1") return [metadata, files];
      return { ...metadata, files: files.map(([path, mediaType, data]) => ({ path, mediaType,
        dataBase64: Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("base64") })) };
    });
  }

  return {
    captureVersion: ({ taskId, path }) =>
      withTask(taskId, async (taskKey, index) => {
        const { entryReal, files } = await readEntryFiles(path);
        const kind = getArtifactKindForPath(entryReal) ?? getArtifactKindForPath(path)!;
        const { hash } = await storeVersion(taskKey, files[0]!.path, files);
        const artifactId = sha256Hex(`${taskId}\0${entryReal}`).slice(0, 24);
        const at = now();
        const entry: ArtifactIndexEntry = index.artifacts[artifactId] ?? {
          path: entryReal,
          kind,
          title: basename(entryReal),
          starred: false,
          createdAt: at,
          updatedAt: at,
          versions: [],
          hasThumbnail: false,
          approvedCdnUrls: [],
          cdnCandidates: [],
        };
        const result = appendVersion(entry, {
          hash,
          createdAt: at,
          source: "capture",
          entryBytes: files[0]!.data.byteLength,
          fileCount: files.length,
        });
        if (kind === "html") {
          entry.cdnCandidates = extractCdnCandidates(files[0]!.data.toString("utf8"));
          const offered = new Set(entry.cdnCandidates.map((candidate) => candidate.url));
          entry.approvedCdnUrls = entry.approvedCdnUrls.filter((url) => offered.has(url));
        }
        index.artifacts[artifactId] = entry;
        await saveIndex(taskKey, index);
        return { artifact: summarize(taskKey, artifactId, entry), ...result };
      }, "write"),

    listArtifacts: ({ taskId }) =>
      withTask(taskId, async (taskKey, index) =>
        Object.entries(index.artifacts)
          .map(([artifactId, entry]) => summarize(taskKey, artifactId, entry))
          .sort((left, right) =>
            left.starred !== right.starred ? (left.starred ? -1 : 1) : right.updatedAt - left.updatedAt,
          ),
      ),

    listVersions: ({ taskId, artifactId }) =>
      withTask(taskId, async (_taskKey, index) =>
        [...requireEntry(index, artifactId).versions].reverse().map((version) => ({ ...version })),
      ),

    readVersion,

    restoreVersion: ({ taskId, artifactId, versionHash }) =>
      withTask(taskId, async (taskKey, index) => {
        const entry = requireEntry(index, artifactId);
        const known = entry.versions.find((version) => version.hash === versionHash);
        if (!known) throw new Error("Unknown artifact version");
        const manifest = await readManifest(taskKey, versionHash);
        const directory = await realpath(dirname(entry.path));
        for (const file of manifest.files) {
          const { data } = await readObject(taskKey, file.sha256);
          await writeContainedFile(directory, file.path, data);
        }
        const { version } = appendVersion(entry, {
          ...known,
          createdAt: now(),
          source: "restore",
        });
        await saveIndex(taskKey, index);
        return { artifact: summarize(taskKey, artifactId, entry), version };
      }, "write"),

    setStarred: ({ taskId, artifactId, starred }) =>
      withTask(taskId, async (taskKey, index) => {
        const entry = requireEntry(index, artifactId);
        entry.starred = starred === true;
        await saveIndex(taskKey, index);
        return summarize(taskKey, artifactId, entry);
      }, "write"),

    setThumbnail: ({ taskId, artifactId, pngBase64 }) =>
      withTask(taskId, async (taskKey, index) => {
        const entry = requireEntry(index, artifactId);
        const data = Buffer.from(typeof pngBase64 === "string" ? pngBase64 : "", "base64");
        const isPng = data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
        if (!isPng || data.byteLength > ARTIFACT_LIMITS.thumbnailMaxBytes) {
          throw new Error("Invalid artifact thumbnail");
        }
        // A derived preview: stored like the version it shows (sealed while encryption is on).
        const path = join(taskDir(taskKey), "thumbnails", `${artifactId}-${THUMBNAIL_FILE}`);
        await writeBytesAtomically(path, await cipher.encode(relThumbnail(taskKey, artifactId), data));
        entry.hasThumbnail = true;
        await saveIndex(taskKey, index);
      }, "write"),

    readThumbnail: ({ taskId, artifactId }) =>
      withTask(taskId, async (taskKey, index) => {
        requireEntry(index, artifactId);
        const path = join(taskDir(taskKey), "thumbnails", `${artifactId}-${THUMBNAIL_FILE}`);
        const stored = await readFile(path).catch(() => null);
        // A locked thumbnail throws like its index; a missing one is simply absent.
        const data = stored ? await cipher.decode(relThumbnail(taskKey, artifactId), stored) : null;
        return { pngBase64: data ? data.toString("base64") : null };
      }),

    setApprovedCdnUrls: ({ taskId, artifactId, urls }) =>
      withTask(taskId, async (taskKey, index) => {
        const entry = requireEntry(index, artifactId);
        const offered = new Set(entry.cdnCandidates.map((candidate) => candidate.url));
        entry.approvedCdnUrls = (Array.isArray(urls) ? urls : [])
          .filter((url) => typeof url === "string" && offered.has(url) && isAllowedCdnCandidateUrl(url))
          .slice(0, ARTIFACT_LIMITS.maxApprovedCdnUrls);
        await saveIndex(taskKey, index);
        return summarize(taskKey, artifactId, entry);
      }, "write"),

    readLiveArtifact: ({ taskId, artifactId }) =>
      withLive(taskId, artifactId, (file) => ({ result: summarizeLiveArtifact(file), write: false })),

    setLiveArtifactDecision: ({ taskId, artifactId, capability, decision, tools }) =>
      withLive(taskId, artifactId, (file) => {
        applyLiveArtifactDecision(file, capability, decision, tools);
        return { result: summarizeLiveArtifact(file), write: true };
      }),

    setLiveArtifactToolRule: ({ taskId, artifactId, toolName, alwaysAllow }) =>
      withLive(taskId, artifactId, (file) => {
        if (typeof toolName !== "string" || !LIVE_ARTIFACT_TOOL_NAME_PATTERN.test(toolName)) {
          throw new Error("Invalid tool name");
        }
        const others = file.alwaysAllowTools.filter((name) => name !== toolName);
        file.alwaysAllowTools =
          alwaysAllow === true ? [...others, toolName].slice(-LIVE_ARTIFACT_LIMITS.maxTools) : others;
        return { result: summarizeLiveArtifact(file), write: true };
      }),

    reserveLiveArtifactModelTokens: ({ taskId, artifactId, tokens }) =>
      withLive<{ ok: boolean; record: LiveArtifactRecord }>(taskId, artifactId, (file) => {
        const amount = Number.isFinite(tokens) ? Math.max(0, Math.ceil(tokens)) : Number.POSITIVE_INFINITY;
        const { limitTokens, usedTokens } = file.modelBudget;
        if (usedTokens + amount > limitTokens) {
          return { result: { ok: false, record: summarizeLiveArtifact(file) }, write: false };
        }
        file.modelBudget.usedTokens = usedTokens + amount;
        return { result: { ok: true, record: summarizeLiveArtifact(file) }, write: true };
      }),

    settleLiveArtifactModelTokens: ({ taskId, artifactId, reservedTokens, usedTokens }) =>
      withLive(taskId, artifactId, (file) => {
        const reserved = Number.isFinite(reservedTokens) ? Math.max(0, Math.ceil(reservedTokens)) : 0;
        const used = Number.isFinite(usedTokens) ? Math.max(0, Math.ceil(usedTokens)) : reserved;
        file.modelBudget.usedTokens = Math.max(0, file.modelBudget.usedTokens - reserved + used);
        return { result: summarizeLiveArtifact(file), write: true };
      }),

    resetLiveArtifactModelUsage: ({ taskId, artifactId }) =>
      withLive(taskId, artifactId, (file) => {
        file.modelBudget.usedTokens = 0;
        return { result: summarizeLiveArtifact(file), write: true };
      }),

    liveArtifactState: ({ taskId, artifactId, operation }) =>
      withLive(taskId, artifactId, (file) => {
        const result = applyLiveArtifactStateOperation(file, operation);
        return { result, write: result.ok && result.changed };
      }),
  };
}
