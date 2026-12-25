// Resumable uploads from a paired device (specs/remote-control.md, "Attachments from a paired
// device"; ledger row 2683). A phone names a file once, sends it in chunks at explicit offsets, and
// can ask for the committed offset after a dropped connection and continue from there. Files are
// staged under the app's data folder per paired device; nothing is sent to a service.
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

/** One uploaded file may be at most 1 GiB (the row's limit). */
export const MAX_REMOTE_UPLOAD_BYTES = 1024 * 1024 * 1024;
/** A single body is bounded so a dropped connection loses little work and memory stays small. */
export const MAX_REMOTE_UPLOAD_CHUNK_BYTES = 8 * 1024 * 1024;
const MAX_FILE_NAME_CHARS = 200;
const MAX_MIME_CHARS = 200;
const STALE_UPLOAD_MS = 24 * 60 * 60 * 1000;
const FILE_PARTS = /^[0-9a-f-]{36}$/u;
const DEVICE_ID = /^[0-9A-Za-z][0-9A-Za-z-]{0,63}$/u;

export interface RemoteUploadBeginInput {
  fileName: string;
  mime: string;
  size: number;
}

export interface RemoteUploadBeginOptions {
  /** Monotonic answer-questions grant revision at upload start, when answering is enabled. */
  answerGrantVersion?: number;
}

export interface RemoteUploadStatus {
  uploadId: string;
  fileName: string;
  mime: string;
  size: number;
  offset: number;
  complete: boolean;
}

export interface RemoteUploadFiles {
  uploadId: string;
  path: string;
  fileName: string;
  mime: string;
  bytes: number;
}

interface UploadMeta extends RemoteUploadStatus {
  /** A digest keeps task and question identifiers out of the public upload status. */
  answerBinding?: string;
  /** The device's answer-questions grant revision at upload start, when answering was enabled. */
  answerGrantVersion?: number;
  deviceId: string;
  createdAt: number;
  updatedAt: number;
}

function isValidGrantVersion(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export type RemoteUploadAppendResult =
  | { ok: true; offset: number; complete: boolean }
  | { ok: false; reason: "missing" | "offset" | "tooLarge" | "complete"; offset?: number };

function safeFileName(value: string): string | null {
  const name = basename(value.replace(/\\/gu, "/")).trim();
  if (!name || name === "." || name === ".." || name.length > MAX_FILE_NAME_CHARS) return null;
  if (/[\u0000-\u001f\u007f]/u.test(name)) return null;
  return name;
}

function safeMime(value: string): string {
  const mime = value.trim().toLowerCase();
  if (!mime || mime.length > MAX_MIME_CHARS || !/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/u.test(mime)) {
    return "application/octet-stream";
  }
  return mime;
}

/** Per-device, per-upload serialization so two retries cannot interleave at one offset. */
export class RemoteControlUploads {
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(
    private readonly root: string,
    private readonly now: () => number = Date.now,
  ) {}

  private deviceDir(deviceId: string): string | null {
    return DEVICE_ID.test(deviceId) ? join(this.root, deviceId) : null;
  }

  private answerGrantPath(deviceId: string): string | null {
    const dir = this.deviceDir(deviceId);
    return dir ? join(dir, "answer-grant.json") : null;
  }

  private paths(deviceId: string, uploadId: string): { dir: string; part: string; meta: string } | null {
    const dir = this.deviceDir(deviceId);
    if (!dir || !FILE_PARTS.test(uploadId)) return null;
    return {
      dir: join(dir, uploadId),
      part: join(dir, uploadId, "data.part"),
      meta: join(dir, uploadId, "upload.json"),
    };
  }

  private async withLock<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(task);
    this.locks.set(key, run);
    try {
      return await run;
    } finally {
      if (this.locks.get(key) === run) this.locks.delete(key);
    }
  }

  private async readMeta(deviceId: string, uploadId: string): Promise<UploadMeta | null> {
    const paths = this.paths(deviceId, uploadId);
    if (!paths) return null;
    try {
      const parsed = JSON.parse(await readFile(paths.meta, "utf8")) as UploadMeta;
      if (parsed.uploadId !== uploadId || parsed.deviceId !== deviceId) return null;
      if (parsed.answerGrantVersion !== undefined && !isValidGrantVersion(parsed.answerGrantVersion)) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  private async writeMeta(paths: { meta: string }, meta: UploadMeta): Promise<void> {
    const temporary = `${paths.meta}.${randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify(meta), { mode: 0o600 });
    await rename(temporary, paths.meta);
  }

  /** Reads the device's persisted monotonic answer-access revision, or 0 when none was saved. */
  async readAnswerGrantVersion(deviceId: string): Promise<number> {
    const path = this.answerGrantPath(deviceId);
    if (!path) return 0;
    try {
      const parsed = JSON.parse(await readFile(path, "utf8")) as { version?: unknown };
      return isValidGrantVersion(parsed?.version) ? parsed.version : 0;
    } catch {
      return 0;
    }
  }

  /** Persists a monotonic answer-access revision under the device's staged folder. */
  async saveAnswerGrantVersion(deviceId: string, version: number): Promise<void> {
    const dir = this.deviceDir(deviceId);
    const path = this.answerGrantPath(deviceId);
    if (!dir || !path || !isValidGrantVersion(version)) return;
    await this.withLock("resolve:" + deviceId, async () => {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const existing = await this.readAnswerGrantVersion(deviceId);
      const next = Math.max(existing, version);
      const temporary = `${path}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, JSON.stringify({ version: next }), { mode: 0o600 });
        await rename(temporary, path);
      } catch (error) {
        await rm(temporary, { force: true }).catch(() => undefined);
        throw error;
      }
    });
  }

  /** Names a new upload; an interrupted one is resumed by uploadId, never restarted silently. */
  async begin(
    deviceId: string,
    input: RemoteUploadBeginInput,
    options?: RemoteUploadBeginOptions,
  ): Promise<RemoteUploadStatus | null> {
    const dir = this.deviceDir(deviceId);
    const fileName = safeFileName(input.fileName);
    if (!dir || !fileName) return null;
    if (!Number.isSafeInteger(input.size) || input.size < 1 || input.size > MAX_REMOTE_UPLOAD_BYTES) return null;
    const answerGrantVersion = options?.answerGrantVersion;
    if (answerGrantVersion !== undefined && !isValidGrantVersion(answerGrantVersion)) return null;
    const uploadId = randomUUID();
    const paths = this.paths(deviceId, uploadId);
    if (!paths) return null;
    const now = this.now();
    const meta: UploadMeta = {
      uploadId,
      deviceId,
      fileName,
      mime: safeMime(input.mime),
      size: input.size,
      offset: 0,
      complete: false,
      ...(answerGrantVersion !== undefined ? { answerGrantVersion } : {}),
      createdAt: now,
      updatedAt: now,
    };
    await mkdir(paths.dir, { recursive: true, mode: 0o700 });
    await writeFile(paths.part, "", { mode: 0o600 });
    await this.writeMeta(paths, meta);
    void this.removeStale(deviceId).catch(() => undefined);
    return this.publicStatus(meta);
  }

  private publicStatus(meta: UploadMeta): RemoteUploadStatus {
    return {
      uploadId: meta.uploadId,
      fileName: meta.fileName,
      mime: meta.mime,
      size: meta.size,
      offset: meta.offset,
      complete: meta.complete,
    };
  }

  /** The committed offset for a dropped connection. */
  async status(deviceId: string, uploadId: string): Promise<RemoteUploadStatus | null> {
    const meta = await this.readMeta(deviceId, uploadId);
    return meta ? this.publicStatus(meta) : null;
  }

  /**
   * Appends one chunk at `offset`. A retry after a dropped connection sends the same offset again;
   * an offset the Mac already has is refused with the current offset so the phone can resume.
   */
  async append(
    deviceId: string,
    uploadId: string,
    offset: number,
    bytes: Uint8Array,
  ): Promise<RemoteUploadAppendResult> {
    return this.withLock(`${deviceId}:${uploadId}`, async () => {
      const paths = this.paths(deviceId, uploadId);
      const meta = await this.readMeta(deviceId, uploadId);
      if (!paths || !meta) return { ok: false, reason: "missing" };
      if (meta.complete) return { ok: false, reason: "complete", offset: meta.offset };
      if (!Number.isSafeInteger(offset) || offset < 0 || offset !== meta.offset) {
        return { ok: false, reason: "offset", offset: meta.offset };
      }
      if (bytes.byteLength === 0 || bytes.byteLength > MAX_REMOTE_UPLOAD_CHUNK_BYTES) {
        return { ok: false, reason: "tooLarge", offset: meta.offset };
      }
      if (offset + bytes.byteLength > meta.size) {
        return { ok: false, reason: "tooLarge", offset: meta.offset };
      }
      const handle = await open(paths.part, "r+");
      try {
        await handle.write(bytes, 0, bytes.byteLength, offset);
        await handle.sync();
      } finally {
        await handle.close();
      }
      const next: UploadMeta = {
        ...meta,
        offset: offset + bytes.byteLength,
        complete: offset + bytes.byteLength === meta.size,
        updatedAt: this.now(),
      };
      await this.writeMeta(paths, next);
      return { ok: true, offset: next.offset, complete: next.complete };
    });
  }

  /** Revoking a device removes everything it staged. */
  async removeDevice(deviceId: string): Promise<void> {
    const dir = this.deviceDir(deviceId);
    if (dir) await this.withLock("resolve:" + deviceId, () => rm(dir, { recursive: true, force: true }).catch(() => undefined));
  }

  async abort(deviceId: string, uploadId: string): Promise<boolean> {
    return this.removeUpload(deviceId, uploadId);
  }

  private async removeUpload(deviceId: string, uploadId: string, cutoff?: number): Promise<boolean> {
    return this.withLock("resolve:" + deviceId, () => this.withLock(`${deviceId}:${uploadId}`, async () => {
      const paths = this.paths(deviceId, uploadId);
      const meta = await this.readMeta(deviceId, uploadId);
      if (!paths || !meta || (cutoff !== undefined && !(meta.updatedAt <= cutoff))) return false;
      await rm(paths.dir, { recursive: true, force: true });
      return true;
    }));
  }

  /** Serialize claims per device so concurrent questions cannot both obtain the same file. */
  async resolveCompleted(
    deviceId: string,
    uploadIds: readonly string[],
    answer?: { taskId: string; interactionId: string; grantVersion?: number },
  ): Promise<RemoteUploadFiles[] | null> {
    if (answer?.grantVersion !== undefined && !isValidGrantVersion(answer.grantVersion)) return null;
    const binding = answer
      ? createHash("sha256")
          .update(
            JSON.stringify(
              answer.grantVersion !== undefined
                ? [answer.taskId, answer.interactionId, answer.grantVersion]
                : [answer.taskId, answer.interactionId],
            ),
          )
          .digest("hex")
      : "non-answer";
    const uniqueIds = [...new Set(uploadIds)];
    return this.withLock("resolve:" + deviceId, () =>
      this.resolveFiles(deviceId, uniqueIds, binding, answer !== undefined, answer?.grantVersion),
    );
  }

  private async resolveFiles(
    deviceId: string,
    uploadIds: readonly string[],
    binding: string,
    forAnswer: boolean,
    grantVersion?: number,
  ): Promise<RemoteUploadFiles[] | null> {
    const files: RemoteUploadFiles[] = [];
    const claims: Array<{ paths: { meta: string }; meta: UploadMeta }> = [];
    for (const uploadId of uploadIds) {
      const paths = this.paths(deviceId, uploadId);
      const meta = await this.readMeta(deviceId, uploadId);
      if (!paths || !meta || !meta.complete) return null;
      if (forAnswer && meta.answerGrantVersion !== grantVersion) return null;
      if (meta.answerBinding !== undefined && meta.answerBinding !== binding) return null;
      claims.push({ paths, meta: { ...meta, answerBinding: binding, updatedAt: this.now() } });
      try {
        const info = await stat(paths.part);
        if (!info.isFile() || info.size !== meta.size) return null;
      } catch {
        return null;
      }
      files.push({
        uploadId,
        path: paths.part,
        fileName: meta.fileName,
        mime: meta.mime,
        bytes: meta.size,
      });
    }
    // Validate every file before recording any claim. A retry can finish an interrupted batch.
    for (const { paths, meta } of claims) await this.writeMeta(paths, meta);
    return files;
  }

  /** Check the device that just started an upload, or all devices for housekeeping. */
  async removeStale(deviceId?: string): Promise<number> {
    const cutoff = this.now() - STALE_UPLOAD_MS;
    let devices: string[] = [];
    try {
      devices = deviceId === undefined
        ? (await readdir(this.root)).filter((entry) => DEVICE_ID.test(entry))
        : [deviceId].filter((entry) => DEVICE_ID.test(entry));
    } catch {
      return 0;
    }
    let removed = 0;
    for (const device of devices) {
      const directory = join(this.root, device);
      let uploads: string[] = [];
      try {
        uploads = (await readdir(directory)).filter((entry) => FILE_PARTS.test(entry));
      } catch {
        continue;
      }
      for (const upload of uploads) {
        if (await this.removeUpload(device, upload, cutoff).catch(() => false)) removed += 1;
      }
    }
    return removed;
  }
}

/** Streams bytes of one completed upload for a test or a future download; product code never serves them. */
export async function readRemoteUpload(path: string): Promise<Buffer> {
  return readFile(path);
}

/** A read stream for large files (bounded 1 GiB by the metadata check above). */
export function streamRemoteUpload(path: string) {
  return createReadStream(path);
}

/** Makes sure the parent of an upload root exists (the controller owns the folder). */
export async function ensureRemoteUploadRoot(root: string): Promise<void> {
  await mkdir(dirname(root), { recursive: true, mode: 0o700 });
}
