// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
import { isAbsolute, relative, resolve, sep } from "node:path";
import { isSecretFilePath, type KnowledgeRelationshipsResponse } from "@orvlet/shared";
import { KnowledgeRequestError } from "./knowledgeModel.js";
import type {
  StoredKnowledgeChunk,
  StoredKnowledgeCollection,
  StoredKnowledgeFile,
  StoredKnowledgeIndex,
  StoredKnowledgeSource,
} from "./knowledgeStore.js";

export function knowledgeSourceContains(source: StoredKnowledgeSource, path: string): boolean {
  if (source.kind === "file") return resolve(source.path) === resolve(path);
  const child = relative(resolve(source.path), resolve(path));
  return child !== "" && child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}

export function knowledgeFileSnapshot(file: StoredKnowledgeFile) {
  return {
    path: file.path,
    kind: file.kind,
    sha256: file.sha256,
    chunks: file.chunks.length,
    ...(file.pageCount === undefined ? {} : { pageCount: file.pageCount }),
    ...(file.ocrPages === undefined ? {} : { ocrPages: file.ocrPages }),
  };
}

export function knowledgeChunkLocation(chunk: StoredKnowledgeChunk, ordinal: number) {
  return {
    ordinal,
    startLine: chunk.startLine,
    endLine: chunk.endLine,
    ...(chunk.page === undefined ? {} : { page: chunk.page }),
    ...(chunk.pageNumber === undefined ? {} : { pageNumber: chunk.pageNumber }),
    ...(chunk.slideNumber === undefined ? {} : { slideNumber: chunk.slideNumber }),
    ...(chunk.charStart === undefined ? {} : { charStart: chunk.charStart }),
    ...(chunk.charEnd === undefined ? {} : { charEnd: chunk.charEnd }),
    ...(chunk.byteStart === undefined ? {} : { byteStart: chunk.byteStart }),
    ...(chunk.byteEnd === undefined ? {} : { byteEnd: chunk.byteEnd }),
    ...(chunk.contentSha256 === undefined ? {} : { contentSha256: chunk.contentSha256 }),
    ...(chunk.heading === undefined
      ? {}
      : {
          heading:
            chunk.heading.length > 1_600 ? `${chunk.heading.slice(0, 1_599)}…` : chunk.heading,
        }),
  };
}

const recordedDate = (at: number | undefined): at is number =>
  at !== undefined && Number.isFinite(at) && at > 0 && at <= 8_640_000_000_000_000;

type Projection = Pick<
  KnowledgeRelationshipsResponse,
  | "scope"
  | "workspaceKey"
  | "sources"
  | "file"
  | "files"
  | "chunks"
  | "timeline"
  | "undatedFiles"
  | "undatedSources"
  | "unindexedSources"
  | "total"
  | "nextOffset"
>;

/** Projects already-authorized, recorded index relationships; never reads a source or infers dates. */
export function projectKnowledgeRelationships(input: {
  collection: StoredKnowledgeCollection;
  index: StoredKnowledgeIndex;
  files: StoredKnowledgeFile[];
  filePath?: string;
  filter?: string;
  offset: number;
  limit: number;
}): Projection {
  const { collection, index, files, offset, limit } = input;
  const roots = collection.sources
    .map((source, i) => ({ source, id: `source_${i}` }))
    .filter(({ source }) => !isSecretFilePath(source.path));
  const sources = roots.map(({ source, id }) => {
    const members = files.filter((file) => knowledgeSourceContains(source, file.path));
    const at = index.sourceRefreshes?.find((entry) => entry.path === source.path)?.at;
    return {
      id,
      path: source.path,
      kind: source.kind,
      files: members.length,
      chunks: members.reduce((n, file) => n + file.chunks.length, 0),
      ...(members.length > 0 && recordedDate(at) ? { refreshedAt: at } : {}),
    };
  });
  const fileView = (file: StoredKnowledgeFile) => ({
    ...knowledgeFileSnapshot(file),
    sourceIds: roots
      .filter(({ source }) => knowledgeSourceContains(source, file.path))
      .map(({ id }) => id),
  });
  const hasDate = files.length > 0 && recordedDate(index.indexedAt);
  const timeline: Projection["timeline"] = sources.flatMap((source) =>
    source.refreshedAt === undefined
      ? []
      : [
          {
            kind: "source" as const,
            at: source.refreshedAt,
            sourceId: source.id,
            files: source.files,
            chunks: source.chunks,
          },
        ],
  );
  if (hasDate)
    timeline.push({
      kind: "snapshot",
      at: index.indexedAt,
      files: files.length,
      chunks: files.reduce((n, file) => n + file.chunks.length, 0),
    });
  timeline.sort(
    (a, b) =>
      a.at - b.at ||
      a.kind.localeCompare(b.kind) ||
      (a.sourceId ?? "").localeCompare(b.sourceId ?? ""),
  );
  const common = {
    scope: collection.scope,
    ...(collection.workspaceKey ? { workspaceKey: collection.workspaceKey } : {}),
    sources,
    timeline,
    undatedFiles: hasDate ? 0 : files.length,
    undatedSources: sources.filter((source) => source.files > 0 && source.refreshedAt === undefined)
      .length,
    unindexedSources: sources.filter((source) => source.files === 0).length,
  };
  const nextOffset = (total: number) => (offset + limit < total ? offset + limit : null);
  if (input.filePath !== undefined) {
    const file = files.find((entry) => entry.path === input.filePath);
    if (!file)
      throw new KnowledgeRequestError(
        "This file is not in the collection's current index. Refresh the index view.",
      );
    return {
      ...common,
      file: fileView(file),
      files: [],
      total: file.chunks.length,
      nextOffset: nextOffset(file.chunks.length),
      chunks: file.chunks.slice(offset, offset + limit).map((chunk, i) => {
        const ordinal = offset + i + 1;
        return {
          ...knowledgeChunkLocation(chunk, ordinal),
          ...(ordinal > 1 ? { previousOrdinal: ordinal - 1 } : {}),
          ...(ordinal < file.chunks.length ? { nextOrdinal: ordinal + 1 } : {}),
        };
      }),
    };
  }
  const needle = input.filter?.trim().toLowerCase() ?? "";
  const selected = files
    .filter((file) => file.path.toLowerCase().includes(needle))
    .sort((a, b) => a.path.localeCompare(b.path));
  return {
    ...common,
    files: selected.slice(offset, offset + limit).map(fileView),
    chunks: [],
    total: selected.length,
    nextOffset: nextOffset(selected.length),
  };
}
