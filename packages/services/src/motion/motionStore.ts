// Versioned storage for motion documents on the Host (specs/editable-motion.md): immutable
// versions addressed by sha-256, an undo/redo head, content-addressed PNG assets and the export
// records. One writer per document at a time.
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  applyMotionOperations,
  canonicalMotionJson,
  motionDurationMs,
  motionOperationsSchema,
  motionRebaseConflicts,
  parseMotionDocument,
  MOTION_CONFLICT_PREFIX,
  MOTION_LIMITS,
  MOTION_STALE_PREFIX,
  type MotionDocument,
  type MotionExportRecord,
  type MotionOperation,
  type MotionState,
  type MotionSummary,
  type MotionVersionEntry,
} from "@orvlet/shared/motion";
import { writeBytesAtomically, writeJsonAtomically } from "../artifacts/artifactIndex.js";
import { decodePng, type RasterAsset } from "./motionRaster.js";

const sha256 = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");
const DOC_ID = /^[a-f0-9]{24}$/;
const HASH = /^[a-f0-9]{64}$/;

export class MotionStaleError extends Error {
  readonly code: "stale" | "conflict";
  readonly headHash: string;
  readonly conflicts: string[];
  /** The operations that were not applied, returned so the caller's draft is never lost. */
  readonly draft: MotionOperation[];
  constructor(code: "stale" | "conflict", message: string, headHash: string, conflicts: string[], draft: MotionOperation[]) {
    super(message);
    this.name = "MotionStaleError";
    this.code = code;
    this.headHash = headHash;
    this.conflicts = conflicts;
    this.draft = draft;
  }
}

interface MetaFile {
  schema: 1;
  docId: string;
  requestId: string;
  createdAt: number;
  updatedAt: number;
  head: string;
  redo: string[];
  versions: MotionVersionEntry[];
  exports: MotionExportRecord[];
}

export interface MotionStoreOptions {
  rootDir: string | (() => string);
  now?: () => number;
}

export interface MotionStore {
  create(params: {
    taskKey: string;
    requestId: string;
    document: unknown;
    assets?: Record<string, string>;
  }): Promise<MotionState>;
  read(params: { taskKey: string; docId: string; versionHash?: string }): Promise<MotionState>;
  list(params: { taskKey: string }): Promise<MotionSummary[]>;
  edit(params: {
    taskKey: string;
    docId: string;
    baseVersionHash: string;
    operations: unknown;
    rebase?: boolean;
    assets?: Record<string, string>;
    /** Runs under the document lock immediately before the new version is committed. */
    beforeCommit?: () => Promise<void>;
  }): Promise<MotionState>;
  undo(params: { taskKey: string; docId: string; expectedHeadHash: string }): Promise<MotionState>;
  redo(params: { taskKey: string; docId: string; expectedHeadHash: string }): Promise<MotionState>;
  readAssets(params: { taskKey: string; docId: string; versionHash: string }): Promise<Map<string, RasterAsset>>;
  readAssetBytes(params: { taskKey: string; docId: string; assetId: string }): Promise<Buffer>;
  recordExport(params: { taskKey: string; docId: string; record: MotionExportRecord }): Promise<void>;
}

export function createMotionStore(options: MotionStoreOptions): MotionStore {
  const now = options.now ?? Date.now;
  const root = () => (typeof options.rootDir === "function" ? options.rootDir() : options.rootDir);
  const locks = new Map<string, Promise<unknown>>();

  const docDir = (taskKey: string, docId: string) => {
    if (!DOC_ID.test(docId)) throw new Error("Unknown motion document.");
    return join(root(), taskKey, docId);
  };
  const metaPath = (taskKey: string, docId: string) => join(docDir(taskKey, docId), "meta.json");
  const versionPath = (taskKey: string, docId: string, hash: string) => {
    if (!HASH.test(hash)) throw new Error("Unknown motion version.");
    return join(docDir(taskKey, docId), "versions", `${hash}.json`);
  };
  const assetPath = (taskKey: string, docId: string, hash: string) => join(docDir(taskKey, docId), "assets", `${hash}.png`);

  const withLock = async <T>(key: string, work: () => Promise<T>): Promise<T> => {
    const previous = locks.get(key) ?? Promise.resolve();
    const run = previous.then(work, work);
    const tail = run.catch(() => undefined);
    locks.set(key, tail);
    try {
      return await run;
    } finally {
      if (locks.get(key) === tail) locks.delete(key);
    }
  };

  async function readMeta(taskKey: string, docId: string): Promise<MetaFile> {
    let text: string;
    try {
      text = await readFile(metaPath(taskKey, docId), "utf8");
    } catch {
      throw new Error("Unknown motion document.");
    }
    return JSON.parse(text) as MetaFile;
  }
  async function readVersion(taskKey: string, docId: string, hash: string): Promise<MotionDocument> {
    let text: string;
    try {
      text = await readFile(versionPath(taskKey, docId, hash), "utf8");
    } catch {
      throw new Error("Unknown motion version.");
    }
    if (sha256(text) !== hash) throw new Error("A stored motion version failed its integrity check.");
    return parseMotionDocument(text);
  }
  async function writeVersion(taskKey: string, docId: string, document: MotionDocument): Promise<string> {
    const text = canonicalMotionJson(document);
    const hash = sha256(text);
    await writeBytesAtomically(versionPath(taskKey, docId, hash), Buffer.from(text, "utf8"));
    return hash;
  }
  const state = (docId: string, meta: MetaFile, versionHash: string, document: MotionDocument, created?: boolean): MotionState => ({
    docId,
    versionHash,
    headHash: meta.head,
    document,
    versions: meta.versions,
    canUndo: Boolean(meta.versions.find((entry) => entry.hash === meta.head)?.parent),
    canRedo: meta.redo.length > 0,
    exports: meta.exports,
    ...(created === undefined ? {} : { created }),
  });

  /** Verifies each declared asset's bytes against the document, then stores them. */
  async function ingestAssets(
    taskKey: string,
    docId: string,
    document: MotionDocument,
    supplied: Record<string, string> | undefined,
    onlyIds?: string[],
  ): Promise<void> {
    const wanted = onlyIds ?? Object.keys(document.assets);
    for (const assetId of wanted) {
      const declared = document.assets[assetId];
      if (!declared) throw new Error(`Asset ${assetId} is not declared.`);
      const encoded = supplied?.[assetId];
      if (encoded === undefined) {
        // Already stored for an earlier version of this document?
        try {
          await readFile(assetPath(taskKey, docId, declared.sha256));
          continue;
        } catch {
          throw new Error(`Asset ${assetId} was declared without its image data.`);
        }
      }
      const bytes = Buffer.from(encoded, "base64");
      if (bytes.length > MOTION_LIMITS.assetMaxBytes) throw new Error(`Asset ${assetId} is too large.`);
      if (bytes.length !== declared.bytes || sha256(bytes) !== declared.sha256)
        throw new Error(`Asset ${assetId} does not match its declared hash and size.`);
      const decoded = await decodePng(bytes);
      if (decoded.width !== declared.width || decoded.height !== declared.height)
        throw new Error(`Asset ${assetId} does not match its declared dimensions.`);
      await writeBytesAtomically(assetPath(taskKey, docId, declared.sha256), bytes);
    }
  }

  return {
    async create({ taskKey, requestId, document: raw, assets }) {
      if (typeof requestId !== "string" || requestId.length === 0 || requestId.length > 128)
        throw new Error("A request id is required.");
      const docId = sha256(`motion\0${taskKey}\0${requestId}`).slice(0, 24);
      return withLock(`${taskKey}/${docId}`, async () => {
        try {
          const existing = await readMeta(taskKey, docId);
          return state(docId, existing, existing.head, await readVersion(taskKey, docId, existing.head), false);
        } catch (error) {
          if (!(error instanceof Error) || error.message !== "Unknown motion document.") throw error;
        }
        const document = parseMotionDocument(raw);
        await ingestAssets(taskKey, docId, document, assets);
        const hash = await writeVersion(taskKey, docId, document);
        const timestamp = now();
        const meta: MetaFile = {
          schema: 1,
          docId,
          requestId,
          createdAt: timestamp,
          updatedAt: timestamp,
          head: hash,
          redo: [],
          versions: [{ hash, parent: null, createdAt: timestamp, reason: "create" }],
          exports: [],
        };
        await writeJsonAtomically(metaPath(taskKey, docId), meta);
        return state(docId, meta, hash, document, true);
      });
    },

    async read({ taskKey, docId, versionHash }) {
      const meta = await readMeta(taskKey, docId);
      const hash = versionHash ?? meta.head;
      if (!meta.versions.some((entry) => entry.hash === hash)) throw new Error("Unknown motion version.");
      return state(docId, meta, hash, await readVersion(taskKey, docId, hash));
    },

    async list({ taskKey }) {
      let names: string[];
      try {
        names = await readdir(join(root(), taskKey));
      } catch {
        return [];
      }
      const result: MotionSummary[] = [];
      for (const name of names.filter((item) => DOC_ID.test(item))) {
        try {
          const meta = await readMeta(taskKey, name);
          const document = await readVersion(taskKey, name, meta.head);
          result.push({ docId: name, title: document.title, headHash: meta.head, updatedAt: meta.updatedAt, durationMs: motionDurationMs(document) });
        } catch {
          // A damaged document is skipped rather than failing the listing.
        }
      }
      return result.sort((a, b) => b.updatedAt - a.updatedAt || a.docId.localeCompare(b.docId));
    },

    async edit({ taskKey, docId, baseVersionHash, operations, rebase, assets, beforeCommit }) {
      const ops = motionOperationsSchema.parse(operations);
      return withLock(`${taskKey}/${docId}`, async () => {
        const meta = await readMeta(taskKey, docId);
        const head = await readVersion(taskKey, docId, meta.head);
        let target = head;
        if (baseVersionHash !== meta.head) {
          if (!rebase)
            throw new MotionStaleError(
              "stale",
              `${MOTION_STALE_PREFIX}: it was made on a version that is no longer current. Reload or rebase.`,
              meta.head,
              [],
              ops,
            );
          if (!meta.versions.some((entry) => entry.hash === baseVersionHash))
            throw new MotionStaleError("stale", `${MOTION_STALE_PREFIX}: its base version is unknown.`, meta.head, [], ops);
          const base = await readVersion(taskKey, docId, baseVersionHash);
          const conflicts = motionRebaseConflicts(base, head, ops);
          if (conflicts.length > 0)
            throw new MotionStaleError(
              "conflict",
              `${MOTION_CONFLICT_PREFIX}: ${conflicts.join(", ")} changed since the version it was made on.`,
              meta.head,
              conflicts,
              ops,
            );
          target = head;
        }
        const next = applyMotionOperations(target, ops);
        const addedAssets = ops.flatMap((op) => (op.op === "addAsset" ? [op.assetId] : []));
        await ingestAssets(taskKey, docId, next, assets, addedAssets);
        const hash = sha256(canonicalMotionJson(next));
        if (hash === meta.head) return state(docId, meta, meta.head, head, false);
        if (beforeCommit) await beforeCommit();
        // Re-check under the lock: a concurrent change cannot have slipped in, but a replaced
        // meta file would mean another Host process wrote it.
        const fresh = await readMeta(taskKey, docId);
        if (fresh.head !== meta.head)
          throw new MotionStaleError("stale", `${MOTION_STALE_PREFIX}: the document changed while it was applied.`, fresh.head, [], ops);
        await writeVersion(taskKey, docId, next);
        const timestamp = now();
        const known = meta.versions.some((entry) => entry.hash === hash);
        const updated: MetaFile = {
          ...meta,
          head: hash,
          redo: [],
          updatedAt: timestamp,
          versions: known ? meta.versions : [...meta.versions, { hash, parent: meta.head, createdAt: timestamp, reason: "edit" }],
        };
        await writeJsonAtomically(metaPath(taskKey, docId), updated);
        return state(docId, updated, hash, next, true);
      });
    },

    async undo({ taskKey, docId, expectedHeadHash }) {
      return withLock(`${taskKey}/${docId}`, async () => {
        const meta = await readMeta(taskKey, docId);
        if (expectedHeadHash !== meta.head)
          throw new MotionStaleError("stale", `${MOTION_STALE_PREFIX}: reload before undoing.`, meta.head, [], []);
        const parent = meta.versions.find((entry) => entry.hash === meta.head)?.parent;
        if (!parent) throw new Error("There is nothing to undo.");
        const updated: MetaFile = { ...meta, head: parent, redo: [...meta.redo, meta.head], updatedAt: now() };
        await writeJsonAtomically(metaPath(taskKey, docId), updated);
        return state(docId, updated, parent, await readVersion(taskKey, docId, parent));
      });
    },

    async redo({ taskKey, docId, expectedHeadHash }) {
      return withLock(`${taskKey}/${docId}`, async () => {
        const meta = await readMeta(taskKey, docId);
        if (expectedHeadHash !== meta.head)
          throw new MotionStaleError("stale", `${MOTION_STALE_PREFIX}: reload before redoing.`, meta.head, [], []);
        const next = meta.redo[meta.redo.length - 1];
        if (!next) throw new Error("There is nothing to redo.");
        const updated: MetaFile = { ...meta, head: next, redo: meta.redo.slice(0, -1), updatedAt: now() };
        await writeJsonAtomically(metaPath(taskKey, docId), updated);
        return state(docId, updated, next, await readVersion(taskKey, docId, next));
      });
    },

    async readAssets({ taskKey, docId, versionHash }) {
      const document = await readVersion(taskKey, docId, versionHash);
      const result = new Map<string, RasterAsset>();
      for (const [assetId, declared] of Object.entries(document.assets))
        result.set(assetId, await decodePng(await readFile(assetPath(taskKey, docId, declared.sha256))));
      return result;
    },

    async readAssetBytes({ taskKey, docId, assetId }) {
      const meta = await readMeta(taskKey, docId);
      const document = await readVersion(taskKey, docId, meta.head);
      const declared = document.assets[assetId];
      if (!declared) throw new Error("Unknown asset.");
      return readFile(assetPath(taskKey, docId, declared.sha256));
    },

    async recordExport({ taskKey, docId, record }) {
      await withLock(`${taskKey}/${docId}`, async () => {
        const meta = await readMeta(taskKey, docId);
        await mkdir(docDir(taskKey, docId), { recursive: true });
        await writeJsonAtomically(metaPath(taskKey, docId), { ...meta, exports: [...meta.exports, record].slice(-50) });
      });
    },
  };
}
