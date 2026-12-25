import { randomUUID } from "node:crypto";
import { lstat, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { currentOfflineModeState } from "@orvlet/shared/offline-guard";
import {
  datasetCatalogDownloadSchema,
  datasetCatalogResultSchema,
  type DatasetCatalogDownload,
  type DatasetCatalogRequest,
  type DatasetCatalogResult,
} from "@orvlet/shared/train-and-export";
import {
  assertContentRange,
  downloadIdentity,
  ensurePrivateDirectory,
  hashFile,
  hashGitBlob,
  isErrno,
  rangeTotal,
  regularFileSize,
  safeContentLength,
  safeFilename,
  strongETag,
  toPublicError,
  validCompletedFile,
} from "./datasetCatalogV153Row1418Storage.js";
import {
  datasetFileURL,
  fetchProvider,
  inspectDataset,
  responseError,
  searchDatasets,
  selectConfigFile,
  StaleTransferError,
} from "./datasetCatalogV153Row1418Providers.js";
import { previewDataset, previewLocalDataset } from "./datasetCatalogV153Row1418Preview.js";

const MAX_DATASET_BYTES = 256 * 1024 * 1024;
const DOWNLOAD_PROGRESS_BYTES = 1024 * 1024;

export interface DatasetCatalogNetwork {
  fetch: typeof fetch;
  disposeAndWait?(): Promise<void>;
}

export interface DatasetCatalogServiceOptions {
  root: string;
  createNetwork(): Promise<DatasetCatalogNetwork>;
  now?: () => number;
  isOffline?: () => boolean;
}

interface ActiveDownload {
  controller: AbortController;
  /** Resolves once this claim has discarded any stale partial and persisted its `downloading` record. */
  started: Promise<DatasetCatalogDownload>;
  promise: Promise<void>;
  /** Set once the transfer has published its terminal status and is only closing its network. */
  finishing: boolean;
}

export class DatasetCatalogServiceV153Row1418 {
  private readonly root: string;
  private readonly indexPath: string;
  private readonly now: () => number;
  private readonly isOffline: () => boolean;
  private readonly downloads = new Map<string, DatasetCatalogDownload>();
  private readonly active = new Map<string, ActiveDownload>();
  private loaded?: Promise<void>;
  private mutations: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(private readonly options: DatasetCatalogServiceOptions) {
    this.root = join(options.root, "downloads");
    this.indexPath = join(this.root, "downloads.json");
    this.now = options.now ?? Date.now;
    this.isOffline = options.isOffline ?? (() => currentOfflineModeState()?.isOffline() === true);
  }

  async handle(request: DatasetCatalogRequest): Promise<DatasetCatalogResult> {
    await this.load();
    if (request.op === "listDatasetDownloads") {
      return datasetCatalogResultSchema.parse({ op: request.op, downloads: [...this.downloads.values()].sort((a, b) => b.updatedAt - a.updatedAt) });
    }
    if (request.op === "cancelDatasetDownload") {
      return datasetCatalogResultSchema.parse({ op: request.op, download: await this.cancel(request.downloadId) });
    }
    if (request.op === "verifyDatasetDownload") {
      const record = this.downloads.get(request.downloadId);
      if (!record || record.status !== "completed" || !record.localPath) throw new Error("Only a completed local dataset download can enter preparation review.");
      if (!await validCompletedFile(record)) {
        const invalid = { ...record, status: "failed" as const, error: "The completed local dataset file changed or is missing; it cannot enter preparation review.", updatedAt: this.now() };
        await this.save(invalid);
        throw new Error(invalid.error);
      }
      return datasetCatalogResultSchema.parse({ op: request.op, download: record });
    }
    if (request.op === "previewDatasetSplit") {
      const local = this.findCompletedDownload(request);
      if (local?.localPath) {
        if (!await validCompletedFile(local)) throw new Error("The saved dataset file changed or is missing. Download the pinned file again before previewing it.");
        return datasetCatalogResultSchema.parse({ op: request.op, preview: await previewLocalDataset(local.localPath, request) });
      }
    }
    if (request.op === "downloadDatasetFile") {
      const id = downloadIdentity(request.provider, request.repoId, request.revision, request.filePath);
      const local = this.downloads.get(id);
      if (local?.status === "completed" && local.localPath && await validCompletedFile(local)) {
        return datasetCatalogResultSchema.parse({ op: request.op, download: local });
      }
    }
    this.assertOnline();
    const network = await this.options.createNetwork();
    try {
      switch (request.op) {
        case "searchDatasets":
          return datasetCatalogResultSchema.parse({ op: request.op, items: await searchDatasets(network.fetch, request.provider, request.query, request.page ?? 1) });
        case "inspectDatasetRevision":
          return datasetCatalogResultSchema.parse({ op: request.op, inspection: await inspectDataset(network.fetch, request.provider, request.repoId, request.revision) });
        case "previewDatasetSplit":
          return datasetCatalogResultSchema.parse({ op: request.op, preview: await previewDataset(network.fetch, request) });
        case "downloadDatasetFile":
          return datasetCatalogResultSchema.parse({ op: request.op, download: await this.startDownload(network.fetch, request) });
        default:
          throw new Error("Unsupported dataset catalog request.");
      }
    } finally {
      await network.disposeAndWait?.();
    }
  }

  /** Read a completed registered CSV download for the classical ML studio (row 1616): id-named, size/hash rechecked, bounded, no network. */
  async readCompletedDatasetCsv(downloadId: string): Promise<{ download: DatasetCatalogDownload; sha256: string; text: string }> {
    await this.load();
    const record = this.downloads.get(downloadId);
    if (!record || record.status !== "completed" || !record.localPath)
      throw new Error("Only a completed dataset download can be used as classical training data.");
    if (!record.filePath.toLowerCase().endsWith(".csv")) throw new Error("The classical ML studio reads registered .csv dataset files only.");
    if (record.receivedBytes > 8 * 1024 * 1024) throw new Error("The registered dataset file is larger than the classical ML studio can read.");
    if (!await validCompletedFile(record))
      throw new Error("The saved dataset file changed or is missing. Download the pinned file again before training on it.");
    const text = await readFile(record.localPath, "utf8");
    return { download: record, sha256: record.sha256 ?? await hashFile(record.localPath), text };
  }

  /** Stop transfers owned by this Main instance. Their last durable range remains resumable. */
  async dispose(): Promise<void> {
    this.disposed = true;
    const active = [...this.active.values()];
    for (const download of active) download.controller.abort(new Error("The dataset transfer was interrupted."));
    await Promise.allSettled(active.map((download) => download.promise));
  }

  private async load(): Promise<void> {
    if (!this.loaded) this.loaded = this.readIndex();
    return this.loaded;
  }

  private async readIndex(): Promise<void> {
    await ensurePrivateDirectory(this.root);
    let content: string;
    try {
      const info = await lstat(this.indexPath);
      if (info.isSymbolicLink() || !info.isFile() || info.size > 2 * 1024 * 1024) throw new Error("Dataset download state is not a regular bounded file.");
      content = await readFile(this.indexPath, "utf8");
    } catch (error) {
      if (isErrno(error, "ENOENT")) return;
      throw error;
    }
    const entries = JSON.parse(content) as unknown;
    if (!Array.isArray(entries) || entries.length > 1000) throw new Error("Dataset download state is invalid.");
    for (const raw of entries) {
      const record = datasetCatalogDownloadSchema.parse(raw);
      if (record.id !== downloadIdentity(record.provider, record.repoId, record.revision, record.filePath)) {
        throw new Error("Dataset download state does not match its source identity.");
      }
      if (record.localPath && resolve(record.localPath) !== resolve(this.finalPath(record))) {
        throw new Error("Dataset download state points outside its app-owned download directory.");
      }
      let restored = record;
      if (record.status === "downloading") restored = { ...record, status: "paused", updatedAt: this.now() };
      if (restored.status !== "completed") {
        const finalPath = this.finalPath(restored);
        const finalInfo = await lstat(finalPath).catch((error: unknown) => (isErrno(error, "ENOENT") ? undefined : Promise.reject(error)));
        if (finalInfo?.isSymbolicLink() || (finalInfo && !finalInfo.isFile())) throw new Error("Dataset completed download is not a regular file.");
        if (finalInfo && finalInfo.size === restored.expectedBytes && finalInfo.size > 0) {
          const sha256 = await hashFile(finalPath);
          const blobMatches = !restored.expectedGitBlobSHA1 || await hashGitBlob(finalPath) === restored.expectedGitBlobSHA1;
          if ((!restored.expectedSHA256 || sha256 === restored.expectedSHA256) && blobMatches) {
            restored = { ...restored, sha256, localPath: finalPath, receivedBytes: finalInfo.size, status: "completed", error: undefined, updatedAt: this.now() };
            this.downloads.set(restored.id, datasetCatalogDownloadSchema.parse(restored));
            continue;
          }
        }
        const partial = this.partialPath(restored.id);
        const info = await lstat(partial).catch((error: unknown) => (isErrno(error, "ENOENT") ? undefined : Promise.reject(error)));
        if (info?.isSymbolicLink() || (info && !info.isFile())) throw new Error("Dataset partial download is not a regular file.");
        const receivedBytes = info?.size ?? 0;
        if (receivedBytes > MAX_DATASET_BYTES || (restored.expectedBytes !== undefined && receivedBytes > restored.expectedBytes)) {
          restored = { ...restored, status: "stale", receivedBytes: 0, error: "Saved partial bytes do not match the pinned file size." };
        } else if (receivedBytes !== restored.receivedBytes || restored.status !== record.status) {
          restored = { ...restored, receivedBytes, status: restored.status === "downloading" ? "paused" : restored.status, updatedAt: this.now() };
        }
      } else if (record.localPath) {
        const finalInfo = await lstat(record.localPath).catch((error: unknown) => (isErrno(error, "ENOENT") ? undefined : Promise.reject(error)));
        if (!finalInfo || finalInfo.isSymbolicLink() || !finalInfo.isFile() || finalInfo.size !== record.receivedBytes) {
          const { localPath: _localPath, ...withoutLocalPath } = record;
          restored = { ...withoutLocalPath, status: "failed", error: "The saved file is missing or its size changed.", updatedAt: this.now() };
        }
      }
      this.downloads.set(restored.id, datasetCatalogDownloadSchema.parse(restored));
    }
    if (this.downloads.size) await this.persist();
  }

  private async startDownload(fetcher: typeof fetch, request: Extract<DatasetCatalogRequest, { op: "downloadDatasetFile" }>): Promise<DatasetCatalogDownload> {
    if (this.disposed) throw new Error("Dataset downloads are closing with the app. Try again after restart.");
    const inspection = await inspectDataset(fetcher, request.provider, request.repoId, request.revision);
    const file = selectConfigFile(inspection, request.config, request.split, request.filePath);
    if (file.sizeBytes === undefined) throw new Error("This provider did not report a file size. Choose a file with a known size before downloading.");
    if (file.sizeBytes <= 0) throw new Error("The selected dataset file is empty.");
    if (file.sizeBytes > MAX_DATASET_BYTES) throw new Error("This file exceeds the 256 MiB local training source limit.");
    const id = downloadIdentity(request.provider, request.repoId, inspection.revision, file.path);
    let existing = this.downloads.get(id);
    for (;;) {
      if (existing?.status === "completed" && existing.localPath && await validCompletedFile(existing)) return existing;
      const running = this.active.get(id);
      if (!running) break;
      if (!running.finishing) {
        // A concurrent caller shares the claimed transfer once its running record is durable.
        const claimed = await running.started;
        return this.downloads.get(id) ?? claimed;
      }
      // The earlier transfer already published paused, failed, stale or completed and is only closing its
      // network. Wait for it so an explicit Retry or Resume starts a new transfer instead of returning the old record.
      await running.promise.catch(() => undefined);
      if (this.disposed) throw new Error("Dataset downloads are closing with the app. Try again after restart.");
      existing = this.downloads.get(id);
    }
    if (!existing && this.downloads.size >= 1000) throw new Error("Dataset download history has reached its 1,000-file limit. Existing local files and records are preserved.");
    // From here until `this.active.set` nothing awaits: the claim is registered in the same turn that
    // found no running owner, so concurrent start, restart and Retry callers share this one transfer.
    const wasStale = existing?.status === "stale";
    const downloaded: DatasetCatalogDownload = datasetCatalogDownloadSchema.parse({
      id,
      provider: request.provider,
      repoId: request.repoId,
      revision: inspection.revision,
      config: request.config,
      split: request.split,
      filePath: file.path,
      expectedBytes: file.sizeBytes,
      ...(file.sha256 ? { expectedSHA256: file.sha256 } : {}),
      ...(file.gitBlobSHA1 ? { expectedGitBlobSHA1: file.gitBlobSHA1 } : {}),
      ...(!wasStale && existing?.resumeETag ? { resumeETag: existing.resumeETag } : {}),
      ...(!wasStale && existing?.lastModified ? { lastModified: existing.lastModified } : {}),
      receivedBytes: wasStale ? 0 : existing?.receivedBytes ?? 0,
      status: "downloading",
      updatedAt: this.now(),
    });
    const controller = new AbortController();
    const started = (async () => {
      if (wasStale) await rm(this.partialPath(id), { force: true });
      await this.save(downloaded);
      return downloaded;
    })();
    const active: ActiveDownload = { controller, started, promise: Promise.resolve(), finishing: false };
    this.active.set(id, active);
    active.promise = (async () => {
      await started;
      if (controller.signal.aborted) {
        active.finishing = true;
        await this.save({ ...downloaded, status: "paused", error: "The dataset download was paused before its first request.", updatedAt: this.now() });
        return;
      }
      await this.transfer(downloaded, controller.signal, active);
    })().finally(() => {
      if (this.active.get(id) === active) this.active.delete(id);
    });
    void active.promise.catch(() => undefined);
    return started;
  }

  private async transfer(starting: DatasetCatalogDownload, signal: AbortSignal, active: ActiveDownload): Promise<void> {
    let record = starting;
    let network: DatasetCatalogNetwork | undefined;
    try {
      this.assertOnline();
      network = await this.options.createNetwork();
      const partial = this.partialPath(record.id);
      const offset = await regularFileSize(partial);
      if (offset > MAX_DATASET_BYTES || (record.expectedBytes !== undefined && offset > record.expectedBytes)) throw new StaleTransferError("The saved partial file is larger than the selected pinned file.");
      const resumeValidator = record.resumeETag ?? record.lastModified;
      // A pinned digest binds the finished file to the immutable revision, so a partial without an
      // HTTP validator may still resume: any wrong byte fails the final digest check and is never published.
      const digestBound = record.expectedSHA256 !== undefined || record.expectedGitBlobSHA1 !== undefined;
      if (offset > 0 && !resumeValidator && !digestBound) throw new StaleTransferError("The provider did not supply a validator for this partial file. Start the selected pinned file again to download it from the beginning.");
      record = { ...record, receivedBytes: offset };
      const response = await fetchProvider(network.fetch, record.provider, datasetFileURL(record.provider, record.repoId, record.revision, record.filePath), {
        method: "GET",
        // Identity encoding keeps byte ranges, lengths and the strong validator about the stored bytes.
        headers: { "Accept-Encoding": "identity", ...(offset > 0 ? { Range: `bytes=${offset}-`, ...(resumeValidator ? { "If-Range": resumeValidator } : {}) } : {}) },
        signal: AbortSignal.any([signal, AbortSignal.timeout(30 * 60 * 1000)]),
      });
      if (offset > 0 && response.status === 206) {
        assertContentRange(response, offset, record.expectedBytes);
        const responseTag = strongETag(response);
        const responseModified = response.headers.get("last-modified")?.slice(0, 80);
        const validatorMatches = record.resumeETag ? responseTag === record.resumeETag : record.lastModified ? responseModified === record.lastModified : digestBound;
        if (!validatorMatches) throw new StaleTransferError("The provider changed or omitted the file validator; resolve the dataset again before resuming.");
      } else if (offset > 0 && response.status === 200) {
        // Servers without Range support still let the user's explicit retry start over cleanly.
        record = { ...record, receivedBytes: 0, resumeETag: undefined };
      } else if (response.status !== 200 && response.status !== 206) {
        throw await responseError(response, record.provider, "download");
      }
      if (offset > 0 && response.status === 206) record = { ...record, resumeETag: strongETag(response) ?? record.resumeETag };
      else record = { ...record, resumeETag: strongETag(response), lastModified: response.headers.get("last-modified")?.slice(0, 80) };
      const contentLength = safeContentLength(response.headers.get("content-length"));
      const totalBytes = response.status === 206 ? rangeTotal(response) : contentLength;
      if (totalBytes !== undefined && totalBytes > MAX_DATASET_BYTES) throw new Error("This file exceeds the 256 MiB local training source limit.");
      if (record.expectedBytes !== undefined && totalBytes !== undefined && record.expectedBytes !== totalBytes) throw new StaleTransferError("The provider returned a file size that does not match the selected revision.");
      if (totalBytes !== undefined) record = { ...record, expectedBytes: totalBytes };
      await this.save({ ...record, status: "downloading", receivedBytes: record.receivedBytes, error: undefined });
      const handle = await open(partial, response.status === 206 && offset > 0 ? "a" : "w", 0o600);
      try {
        let receivedBytes = response.status === 206 && offset > 0 ? offset : 0;
        let lastSaved = receivedBytes;
        if (!response.body) throw new Error("The provider returned an empty download stream.");
        for await (const chunk of response.body) {
          this.assertOnline();
          if (signal.aborted) throw signal.reason ?? new Error("The dataset download was paused.");
          const bytes = Buffer.from(chunk);
          receivedBytes += bytes.byteLength;
          if (receivedBytes > MAX_DATASET_BYTES || (record.expectedBytes !== undefined && receivedBytes > record.expectedBytes)) {
            await response.body.cancel().catch(() => undefined);
            throw new Error("The provider sent more bytes than the selected file allows.");
          }
          await handle.writeFile(bytes);
          if (receivedBytes - lastSaved >= DOWNLOAD_PROGRESS_BYTES) {
            record = { ...record, receivedBytes };
            await this.save(record);
            lastSaved = receivedBytes;
          }
        }
        await handle.sync();
        record = { ...record, receivedBytes };
      } finally {
        await handle.close();
      }
      if (record.expectedBytes !== undefined && record.receivedBytes !== record.expectedBytes) throw new Error(`The provider ended the download at ${record.receivedBytes} of ${record.expectedBytes} bytes. Resume the selected file.`);
      const sha256 = await hashFile(partial);
      if (record.expectedSHA256 && sha256 !== record.expectedSHA256) throw new StaleTransferError("The file checksum does not match the selected repository revision.");
      if (record.expectedGitBlobSHA1 && await hashGitBlob(partial) !== record.expectedGitBlobSHA1) throw new StaleTransferError("The file's git object id does not match the selected repository revision.");
      const localPath = this.finalPath(record);
      await ensurePrivateDirectory(join(this.root, record.id));
      const existingFinal = await lstat(localPath).catch((error: unknown) => (isErrno(error, "ENOENT") ? undefined : Promise.reject(error)));
      if (existingFinal) throw new Error("A file already exists at the download target. It was preserved; choose a different repository file path.");
      await rename(partial, localPath);
      record = { ...record, sha256, localPath, status: "completed", receivedBytes: record.receivedBytes, error: undefined, updatedAt: this.now() };
      active.finishing = true;
      await this.save(record);
    } catch (error) {
      const latest = this.downloads.get(record.id) ?? record;
      const paused = signal.aborted || (error instanceof Error && error.name === "AbortError");
      const stale = error instanceof StaleTransferError;
      // Report the bytes actually kept on disk; progress saves are only periodic.
      const kept = await regularFileSize(this.partialPath(record.id)).catch(() => latest.receivedBytes);
      const failed: DatasetCatalogDownload = {
        ...latest,
        receivedBytes: Math.min(kept, MAX_DATASET_BYTES),
        status: paused ? "paused" : stale ? "stale" : "failed",
        error: toPublicError(error).slice(0, 1000),
        updatedAt: this.now(),
      };
      active.finishing = true;
      await this.save(failed).catch(() => undefined);
    } finally {
      await network?.disposeAndWait?.().catch(() => undefined);
    }
  }

  private async cancel(id: string): Promise<DatasetCatalogDownload> {
    const active = this.active.get(id);
    if (active) {
      active.controller.abort(new Error("The dataset download was paused by the user."));
      await active.promise;
    }
    const record = this.downloads.get(id);
    if (!record) throw new Error("This dataset download is no longer available.");
    if (record.status === "downloading") {
      const paused = { ...record, status: "paused" as const, updatedAt: this.now() };
      await this.save(paused);
      return paused;
    }
    return record;
  }

  private async save(record: DatasetCatalogDownload): Promise<void> {
    const operation = this.mutations.then(async () => {
      this.downloads.set(record.id, datasetCatalogDownloadSchema.parse(record));
      await this.persist();
    });
    this.mutations = operation.catch(() => undefined);
    await operation;
  }

  private async persist(): Promise<void> {
    await ensurePrivateDirectory(this.root);
    const temp = `${this.indexPath}.${randomUUID()}.tmp`;
    await writeFile(temp, JSON.stringify([...this.downloads.values()]), { flag: "wx", mode: 0o600 });
    await rename(temp, this.indexPath);
  }

  private partialPath(id: string): string {
    return join(this.root, `${id}.partial`);
  }

  private findCompletedDownload(request: Extract<DatasetCatalogRequest, { op: "previewDatasetSplit" }>): DatasetCatalogDownload | undefined {
    const id = downloadIdentity(request.provider, request.repoId, request.revision, request.filePath);
    const record = this.downloads.get(id);
    return record?.status === "completed" && record.localPath ? record : undefined;
  }

  private finalPath(record: DatasetCatalogDownload): string {
    const filename = safeFilename(basename(record.filePath));
    return join(this.root, record.id, filename);
  }

  private assertOnline(): void {
    if (this.isOffline()) throw new Error("Dataset catalog requests are unavailable while Work offline is on.");
  }
}
