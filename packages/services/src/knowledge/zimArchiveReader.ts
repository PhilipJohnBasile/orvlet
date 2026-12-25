// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Pure-Node read-only local OpenZIM v5/v6 archive reader (specs/hybrid-document-rag.md, row #3278).
// Strictly local disk with O_NOFOLLOW, bounded reads, zero network egress, graceful error on unsupported codecs.
import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";
import { promisify } from "node:util";
import * as zlib from "node:zlib";
import { hardLinkMayExposeSecret, isSecretFilePath } from "@orvlet/shared";
import { chunkText } from "./knowledgeChunking.js";
import type { StoredKnowledgeFile } from "./knowledgeStore.js";
import { computeTextSpanAnchors, type AnchoredKnowledgeTextChunk } from "./verifiablePageCitations.js";
import {
  extractPlainTextFromHtml,
  isIndexableZimMime,
  parseZimHeader,
  readZimCString,
  toSafeZimOffset,
  zimZstdFrame,
  ZIM_COMPRESSION_NAMES,
  ZIM_HEADER_BYTES,
  ZIM_MAX_ARTICLE_BYTES,
  ZIM_MAX_CLUSTER_BYTES,
  ZIM_MAX_ENTRY_BYTES,
  ZIM_MAX_FILE_BYTES,
  ZIM_MAX_INDEXED_ARTICLES,
  ZIM_MAX_MIME_ENTRIES,
  ZIM_MAX_MIME_LIST_BYTES,
  ZimArchiveError,
  type ZimArticleEntry,
  type ZimDirectoryEntry,
  type ZimExtractedArticle,
  type ZimHeader,
} from "./zimArchiveFormat.js";

export * from "./zimArchiveFormat.js";

const inflateAsync = promisify(zlib.inflate);
const zstdAsync = typeof zlib.zstdDecompress === "function" ? promisify(zlib.zstdDecompress) : undefined;

export interface OpenZimArchiveOptions {
  maxFileBytes?: number;
  maxClusterBytes?: number;
  maxArticleBytes?: number;
}

export interface ZimArchiveHandle {
  readonly filePath: string;
  readonly fileSize: number;
  readonly header: ZimHeader;
  readonly mimeTypes: readonly string[];
  readDirectoryEntry(index: number): Promise<ZimDirectoryEntry>;
  readTitlePointer(titleIndex: number): Promise<number>;
  listTitleEntries(options?: { offset?: number; limit?: number }): Promise<ZimDirectoryEntry[]>;
  readBlob(clusterNumber: number, blobNumber: number): Promise<Buffer>;
  readArticleText(entry: ZimArticleEntry): Promise<string>;
  extractIndexableArticles(options?: {
    maxArticles?: number;
    signal?: AbortSignal;
  }): Promise<{ articles: ZimExtractedArticle[]; skipped: Array<{ url: string; reason: string }> }>;
  computeSha256(signal?: AbortSignal): Promise<string>;
  close(): Promise<void>;
}

async function readExactRange(handle: FileHandle, offset: number, length: number, fileSize: number): Promise<Buffer> {
  if (offset < 0 || length < 0 || offset + length > fileSize) {
    throw new ZimArchiveError("bounds_exceeded", `ZIM read [${offset}, ${offset + length}) exceeds file size ${fileSize}.`);
  }
  const out = Buffer.allocUnsafe(length);
  let received = 0;
  while (received < length) {
    const { bytesRead } = await handle.read(out, received, length - received, offset + received);
    if (bytesRead === 0) throw new ZimArchiveError("corrupt_archive", "Unexpected EOF while reading ZIM archive.");
    received += bytesRead;
  }
  return out;
}

/** Opens a local `.zim` archive read-only with O_NOFOLLOW and strict bounds. */
export async function openZimArchive(filePath: string, options: OpenZimArchiveOptions = {}): Promise<ZimArchiveHandle> {
  if (isSecretFilePath(filePath)) {
    throw new ZimArchiveError("secret_refused", "Refused to open a path that may contain secrets.");
  }
  const maxFileBytes = options.maxFileBytes ?? ZIM_MAX_FILE_BYTES;
  const maxClusterBytes = options.maxClusterBytes ?? ZIM_MAX_CLUSTER_BYTES;
  const maxArticleBytes = options.maxArticleBytes ?? ZIM_MAX_ARTICLE_BYTES;
  const hasNoFollow = typeof fsConstants.O_NOFOLLOW === "number" && fsConstants.O_NOFOLLOW !== 0;
  const preLinkInfo = hasNoFollow ? null : await lstat(filePath, { bigint: true });
  if (preLinkInfo?.isSymbolicLink()) {
    throw new ZimArchiveError("symlink_refused", `Refused symbolic link ZIM source: ${filePath}`);
  }
  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);

  let handle: FileHandle;
  try {
    handle = await open(filePath, openFlags);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ELOOP" || code === "EMLINK") {
      throw new ZimArchiveError("symlink_refused", `Refused symbolic link ZIM source: ${filePath}`);
    }
    throw error;
  }

  try {
    if (!hasNoFollow) {
      const [openedBig, postLinkInfo] = await Promise.all([
        handle.stat({ bigint: true }),
        lstat(filePath, { bigint: true }),
      ]);
      if (
        postLinkInfo.isSymbolicLink() ||
        openedBig.dev !== preLinkInfo!.dev ||
        openedBig.ino !== preLinkInfo!.ino ||
        openedBig.dev !== postLinkInfo.dev ||
        openedBig.ino !== postLinkInfo.ino
      ) {
        throw new ZimArchiveError("symlink_refused", `Refused symbolic link ZIM source: ${filePath}`);
      }
    }
    const info = await handle.stat();
    if (!info.isFile()) throw new ZimArchiveError("not_regular_file", `ZIM source is not a regular file: ${filePath}`);
    if (hardLinkMayExposeSecret(filePath, { isFile: true, linkCount: info.nlink })) {
      throw new ZimArchiveError("secret_refused", "Refused hard-linked ZIM file that may expose secrets.");
    }
    if (info.size > maxFileBytes) {
      throw new ZimArchiveError("file_too_large", `ZIM archive exceeds maximum size (${Math.round(maxFileBytes / (1024 * 1024))} MiB).`);
    }
    const fileSize = info.size;
    const header = parseZimHeader(await readExactRange(handle, 0, Math.min(ZIM_HEADER_BYTES, fileSize), fileSize), fileSize);
    const mimeBuf = await readExactRange(handle, header.mimeListPos, Math.min(ZIM_MAX_MIME_LIST_BYTES, fileSize - header.mimeListPos), fileSize);
    const mimeTypes: string[] = [];
    let cursor = 0;
    while (cursor < mimeBuf.length && mimeTypes.length < ZIM_MAX_MIME_ENTRIES) {
      const nul = mimeBuf.indexOf(0, cursor);
      if (nul < 0) throw new ZimArchiveError("corrupt_archive", "Unterminated ZIM MIME type list.");
      if (nul === cursor) break;
      mimeTypes.push(mimeBuf.subarray(cursor, nul).toString("utf8"));
      cursor = nul + 1;
    }

    let sortedClusterOffsets: number[] | null = null;
    const ensureClusterOffsets = async (): Promise<number[]> => {
      if (sortedClusterOffsets) return sortedClusterOffsets;
      if (header.clusterCount > 2_000_000) throw new ZimArchiveError("bounds_exceeded", "ZIM cluster pointer table exceeds the reader limit.");
      const ptrBuf = await readExactRange(handle, header.clusterPtrPos, header.clusterCount * 8, fileSize);
      const offsets: number[] = [];
      for (let i = 0; i < header.clusterCount; i += 1) {
        offsets.push(toSafeZimOffset(ptrBuf.readBigUInt64LE(i * 8), "clusterOffset"));
      }
      offsets.sort((a, b) => a - b);
      sortedClusterOffsets = offsets;
      return offsets;
    };

    const readDirectoryEntry = async (index: number): Promise<ZimDirectoryEntry> => {
      if (index < 0 || index >= header.articleCount) {
        throw new ZimArchiveError("bounds_exceeded", `Directory entry index ${index} out of range.`);
      }
      const ptrBuf = await readExactRange(handle, header.urlPtrPos + index * 8, 8, fileSize);
      const entryOffset = toSafeZimOffset(ptrBuf.readBigUInt64LE(0), "entryOffset");
      const entryBuf = await readExactRange(handle, entryOffset, Math.min(ZIM_MAX_ENTRY_BYTES, fileSize - entryOffset), fileSize);
      if (entryBuf.length < 12) throw new ZimArchiveError("corrupt_archive", "Truncated ZIM directory entry.");
      const mimeTypeIndex = entryBuf.readUInt16LE(0);
      const namespace = String.fromCharCode(entryBuf.readUInt8(3));
      const revision = entryBuf.readUInt32LE(4);
      if (mimeTypeIndex === 0xffff) {
        const redirectIndex = entryBuf.readUInt32LE(8);
        const url = readZimCString(entryBuf, 12);
        const title = readZimCString(entryBuf, url.nextOffset);
        return { kind: "redirect", index, namespace, revision, redirectIndex, url: url.value, title: title.value || url.value };
      }
      if (mimeTypeIndex === 0xfffe || mimeTypeIndex === 0xfffd) {
        const url = readZimCString(entryBuf, 8);
        const title = readZimCString(entryBuf, url.nextOffset);
        return { kind: mimeTypeIndex === 0xfffe ? "linktarget" : "deleted", index, namespace, revision, url: url.value, title: title.value || url.value };
      }
      if (entryBuf.length < 18) throw new ZimArchiveError("corrupt_archive", "Truncated ZIM content directory entry.");
      const clusterNumber = entryBuf.readUInt32LE(8);
      const blobNumber = entryBuf.readUInt32LE(12);
      const url = readZimCString(entryBuf, 16);
      const title = readZimCString(entryBuf, url.nextOffset);
      return {
        kind: "article",
        index,
        mimeTypeIndex,
        mimeType: mimeTypes[mimeTypeIndex] ?? "application/octet-stream",
        namespace,
        revision,
        clusterNumber,
        blobNumber,
        url: url.value,
        title: title.value || url.value,
      };
    };

    const readTitlePointer = async (titleIndex: number): Promise<number> => {
      if (titleIndex < 0 || titleIndex >= header.articleCount) {
        throw new ZimArchiveError("bounds_exceeded", `Title pointer index ${titleIndex} out of range.`);
      }
      if (header.titlePtrPos === null) throw new ZimArchiveError("bounds_exceeded", "This archive omits the legacy title pointer list.");
      return (await readExactRange(handle, header.titlePtrPos + titleIndex * 4, 4, fileSize)).readUInt32LE(0);
    };

    let lastCluster: { clusterNumber: number; payload: Buffer; offsetSize: number } | undefined;
    const readCluster = async (clusterNumber: number) => {
      if (lastCluster?.clusterNumber === clusterNumber) return lastCluster;
      if (clusterNumber < 0 || clusterNumber >= header.clusterCount) {
        throw new ZimArchiveError("bounds_exceeded", `Cluster index ${clusterNumber} out of range.`);
      }
      const start = toSafeZimOffset((await readExactRange(handle, header.clusterPtrPos + clusterNumber * 8, 8, fileSize)).readBigUInt64LE(0), "clusterOffset");
      const sorted = await ensureClusterOffsets();
      const sortedIdx = sorted.indexOf(start);
      const nextBoundary =
        sortedIdx >= 0 && sortedIdx + 1 < sorted.length
          ? sorted[sortedIdx + 1]!
          : Math.min(fileSize, header.checksumPos > start ? header.checksumPos : fileSize);
      const rawClusterLength = Math.max(0, nextBoundary - start);
      if (rawClusterLength < 2) throw new ZimArchiveError("corrupt_archive", `Cluster ${clusterNumber} is empty.`);
      const clusterInfo = (await readExactRange(handle, start, 1, fileSize)).readUInt8(0);
      const compression = clusterInfo & 0x0f;
      const extended = (clusterInfo & 0x10) !== 0;
      const offsetSize = extended ? 8 : 4;
      if (compression !== 0 && compression !== 1 && compression !== 2 && compression !== 5) {
        const label = ZIM_COMPRESSION_NAMES[compression] ?? `codec-${compression}`;
        throw new ZimArchiveError(
          "unsupported_compression",
          `Unsupported ZIM cluster compression (${label}) in cluster ${clusterNumber}.`,
        );
      }
      const lastZstd = compression === 5 && sortedIdx === sorted.length - 1;
      if (!lastZstd && rawClusterLength - 1 > maxClusterBytes) {
        throw new ZimArchiveError("bounds_exceeded", `Cluster ${clusterNumber} exceeds bounded cluster size limit.`);
      }
      const raw = await readExactRange(handle, start + 1, Math.min(rawClusterLength - 1, maxClusterBytes), fileSize);
      const rawPayload = lastZstd ? zimZstdFrame(raw) : raw;
      if (compression === 5 && !zstdAsync) throw new ZimArchiveError("unsupported_compression", "This Node runtime lacks native Zstandard decompression.");
      const decoder = compression === 5 ? zstdAsync : compression === 2 ? inflateAsync : undefined;
      const decodeOptions = compression === 5
        ? { maxOutputLength: maxClusterBytes, params: { [zlib.constants.ZSTD_d_windowLogMax]: Math.max(10, Math.ceil(Math.log2(maxClusterBytes))) } }
        : { maxOutputLength: maxClusterBytes };
      const payload =
        decoder
          ? await decoder(rawPayload, decodeOptions).catch((error: unknown) => {
              const code = (error as NodeJS.ErrnoException).code;
              if (code === "ERR_BUFFER_TOO_LARGE" || code === "ZSTD_error_frameParameter_windowTooLarge") {
                throw new ZimArchiveError("bounds_exceeded", `Decompressed cluster ${clusterNumber} exceeds the ${maxClusterBytes}-byte limit.`);
              }
              throw new ZimArchiveError("corrupt_archive", `Failed to decompress ${ZIM_COMPRESSION_NAMES[compression]} cluster ${clusterNumber}: ${error instanceof Error ? error.message : String(error)}`);
            })
          : rawPayload;
      if (payload.length < offsetSize * 2) {
        throw new ZimArchiveError("corrupt_archive", `Cluster ${clusterNumber} blob offset table is truncated.`);
      }
      lastCluster = { clusterNumber, payload, offsetSize };
      return lastCluster;
    };
    const readBlob = async (clusterNumber: number, blobNumber: number): Promise<Buffer> => {
      const { payload, offsetSize } = await readCluster(clusterNumber);
      const readOffsetAt = (slot: number): number =>
        offsetSize === 8 ? toSafeZimOffset(payload.readBigUInt64LE(slot * 8), "blobOffset") : payload.readUInt32LE(slot * 4);
      const firstOffset = readOffsetAt(0);
      if (firstOffset < offsetSize * 2 || firstOffset % offsetSize !== 0 || firstOffset > payload.length) {
        throw new ZimArchiveError("corrupt_archive", `Cluster ${clusterNumber} has an invalid blob offset table.`);
      }
      const blobCount = firstOffset / offsetSize - 1;
      if (blobNumber < 0 || blobNumber >= blobCount) {
        throw new ZimArchiveError("bounds_exceeded", `Blob ${blobNumber} out of range for cluster ${clusterNumber}.`);
      }
      const blobStart = readOffsetAt(blobNumber);
      const blobEnd = readOffsetAt(blobNumber + 1);
      if (blobStart < firstOffset || blobEnd < blobStart || blobEnd > payload.length) {
        throw new ZimArchiveError("corrupt_archive", `Blob ${blobNumber} span [${blobStart}, ${blobEnd}) is invalid.`);
      }
      if (blobEnd - blobStart > maxArticleBytes) {
        throw new ZimArchiveError("bounds_exceeded", `Article blob exceeds maximum size (${maxArticleBytes} bytes).`);
      }
      return Buffer.from(payload.subarray(blobStart, blobEnd));
    };

    const readArticleText = async (entry: ZimArticleEntry): Promise<string> => {
      const raw = (await readBlob(entry.clusterNumber, entry.blobNumber)).toString("utf8");
      const baseMime = entry.mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
      return baseMime === "text/html" ? extractPlainTextFromHtml(raw) : raw.trim();
    };

    return {
      filePath,
      fileSize,
      header,
      mimeTypes,
      readDirectoryEntry,
      readTitlePointer,
      async listTitleEntries(listOptions = {}) {
        const offset = Math.max(0, listOptions.offset ?? 0);
        const limit = Math.min(Math.max(1, listOptions.limit ?? 50), 500);
        const end = Math.min(header.articleCount, offset + limit);
        const entries: ZimDirectoryEntry[] = [];
        for (let i = offset; i < end; i += 1) {
          entries.push(await readDirectoryEntry(await readTitlePointer(i)));
        }
        return entries;
      },
      readBlob,
      readArticleText,
      async extractIndexableArticles(extractOptions = {}) {
        const maxArticles = Math.min(extractOptions.maxArticles ?? ZIM_MAX_INDEXED_ARTICLES, ZIM_MAX_INDEXED_ARTICLES);
        let textBytes = 0;
        const articles: ZimExtractedArticle[] = [];
        const skipped: Array<{ url: string; reason: string }> = [];
        for (let i = 0; i < header.articleCount && articles.length < maxArticles; i += 1) {
          if (extractOptions.signal?.aborted) throw new Error("ZIM extraction was cancelled.");
          const entry = await readDirectoryEntry(i);
          if (entry.kind !== "article" || (entry.namespace !== "A" && entry.namespace !== "C") || !isIndexableZimMime(entry.mimeType)) continue;
          try {
            const text = await readArticleText(entry);
            textBytes += Buffer.byteLength(text);
            if (textBytes > 32 * 1024 ** 2) break;
            if (text.trim()) articles.push({ index: entry.index, url: entry.url, title: entry.title, mimeType: entry.mimeType, text });
          } catch (error) {
            if (skipped.length < maxArticles) skipped.push({ url: entry.url, reason: error instanceof Error ? error.message : String(error) });
          }
        }
        return { articles, skipped };
      },
      async computeSha256(signal?: AbortSignal) {
        const hash = createHash("sha256");
        const chunk = Buffer.allocUnsafe(256 * 1024);
        let pos = 0;
        while (pos < fileSize) {
          if (signal?.aborted) throw new Error("ZIM hashing was cancelled.");
          const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, fileSize - pos), pos);
          if (bytesRead === 0) throw new ZimArchiveError("corrupt_archive", "Unexpected EOF while hashing ZIM archive.");
          hash.update(chunk.subarray(0, bytesRead));
          pos += bytesRead;
        }
        return hash.digest("hex");
      },
      close: () => handle.close(),
    };
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

/** Streams a local `.zim` archive into anchored chunks for Knowledge Collection indexing. */
export async function indexZimFileForKnowledge(input: {
  path: string;
  size: number;
  mtimeMs: number;
  previous: StoredKnowledgeFile | undefined;
  reusable: boolean;
  signal: AbortSignal;
}): Promise<{ kind: "indexed"; file: StoredKnowledgeFile } | { kind: "skipped"; reason: string }> {
  let archive: ZimArchiveHandle | undefined;
  try {
    archive = await openZimArchive(input.path);
    const hash = await archive.computeSha256(input.signal);
    const base = { path: input.path, size: input.size, mtimeMs: input.mtimeMs, sha256: hash };
    if (input.reusable && input.previous?.sha256 === hash) {
      return { kind: "indexed", file: { ...input.previous, ...base } };
    }
    const extracted = await archive.extractIndexableArticles({ signal: input.signal });
    if (extracted.articles.length === 0 && extracted.skipped.length > 0) {
      return { kind: "skipped", reason: extracted.skipped[0]!.reason };
    }
    const anchored: AnchoredKnowledgeTextChunk[] = extracted.articles.flatMap((article) =>
      computeTextSpanAnchors(article.text, chunkText(article.text)).map((chunk) => ({
        ...chunk,
        heading: article.title,
      })),
    );
    return {
      kind: "indexed",
      file: {
        ...base,
        kind: "zim",
        chunks: anchored.map((chunk) => ({
          text: chunk.text,
          startLine: chunk.startLine,
          endLine: chunk.endLine,
          charStart: chunk.charStart,
          charEnd: chunk.charEnd,
          byteStart: chunk.byteStart,
          byteEnd: chunk.byteEnd,
          contentSha256: chunk.contentSha256,
          ...(chunk.heading ? { heading: chunk.heading } : {}),
        })),
      },
    };
  } catch (error) {
    if (input.signal.aborted) throw error;
    return { kind: "skipped", reason: error instanceof Error ? error.message : String(error) };
  } finally {
    await archive?.close().catch(() => undefined);
  }
}
