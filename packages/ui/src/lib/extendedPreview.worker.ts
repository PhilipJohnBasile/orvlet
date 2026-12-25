// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import {
  inspectArchivePreview,
  parseEpubPreview,
  parseFontPreview,
  parseOpenDocumentPreview,
  parseRtfPreview,
  parseTiffPreview,
  type ExtendedFilePreviewKind,
} from "@orvlet/shared/extended-file-preview";
import { inspectSqliteDatabase } from "@orvlet/shared/sqlite-readonly-reader";

export type ExtendedPreviewWorkerRequest = {
  id: number;
  kind: ExtendedFilePreviewKind | "archive-entry";
  bytes: Uint8Array;
  fileName: string;
  /** Archive entry to read when `kind` is "archive-entry". */
  entryPath?: string;
};

export async function decodeExtendedPreview(request: ExtendedPreviewWorkerRequest): Promise<unknown> {
  const { kind, bytes, fileName } = request;
  if (kind === "odt" || kind === "ods" || kind === "odp") return parseOpenDocumentPreview(bytes, kind);
  if (kind === "epub") return parseEpubPreview(bytes);
  if (kind === "rtf") return parseRtfPreview(bytes);
  if (kind === "tiff") return parseTiffPreview(bytes);
  if (kind === "font") return parseFontPreview(bytes, fileName);
  // A Worker reply is structured-cloned, so the archive listing travels without its readEntry closure; the caller reads
  // entries through a further "archive-entry" request.
  if (kind === "archive") {
    const bundle = await inspectArchivePreview(bytes, fileName);
    return { format: bundle.format, entries: bundle.entries };
  }
  if (kind === "archive-entry") {
    if (!request.entryPath) throw new Error("Archive entry path is missing.");
    return (await inspectArchivePreview(bytes, fileName)).readEntry(request.entryPath);
  }
  if (kind === "sqlite") return inspectSqliteDatabase(bytes);
  throw new Error("Unsupported extended preview type.");
}

const workerScope = globalThis as typeof globalThis & {
  importScripts?: (...urls: string[]) => void;
  postMessage?: (message: unknown) => void;
};
if (typeof workerScope.importScripts === "function" && typeof workerScope.postMessage === "function") {
  workerScope.addEventListener("message", (event: MessageEvent<ExtendedPreviewWorkerRequest | { id: number; cancel: true }>) => {
    const request = event.data;
    if ("cancel" in request) return;
    void decodeExtendedPreview(request).then(
      (result) => workerScope.postMessage?.({ id: request.id, result }),
      (error: unknown) => workerScope.postMessage?.({ id: request.id, error: error instanceof Error ? error.message : "Could not preview this file." }),
    );
  });
}
