// One incremental index run of a knowledge collection (specs/knowledge-collections.md,
// "What is indexed" and "Incremental indexing"). The service owns scheduling; this module only
// turns sources plus the previous index into the next index, and never writes anything itself.
import { createHash } from "node:crypto";
import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, extname, join, relative, sep } from "node:path";
import ignoreFactory from "ignore";
import type { Ignore } from "ignore";
import { hardLinkMayExposeSecret, isSecretFilePath } from "@orvlet/shared";
import { officeDocumentKind, OFFICE_READ_MAX_INPUT_BYTES } from "@orvlet/shared/office-text";
import { extractOfficeTextOffThread } from "../extraction/officeExtraction.js";
import { chunkText, isMarkdownPath, KNOWLEDGE_CHUNKING_VERSION, type KnowledgeTextChunk } from "./knowledgeChunking.js";
import { KNOWLEDGE_EMBEDDING_BATCH_SIZE, type KnowledgeEmbeddingProvider } from "./knowledgeEmbeddings.js";
import type { KnowledgePdfExtractor } from "./knowledgePdf.js";
import { chunkOfficeDocumentWithAnchors, computeTextSpanAnchors, type AnchoredKnowledgeTextChunk } from "./verifiablePageCitations.js";
import { indexZimFileForKnowledge, ZIM_MAX_FILE_BYTES } from "./zimArchiveReader.js";
import {
  encodeVector,
  type StoredKnowledgeChunk,
  type StoredKnowledgeCollection,
  type StoredKnowledgeFile,
  type StoredKnowledgeIndex,
} from "./knowledgeStore.js";

export const KNOWLEDGE_MAX_FILES = 10_000;
export const KNOWLEDGE_MAX_CHUNKS = 100_000;
export const KNOWLEDGE_TEXT_MAX_BYTES = 5 * 1024 * 1024;
export const KNOWLEDGE_PDF_MAX_BYTES = 100 * 1024 * 1024;
export const KNOWLEDGE_OFFICE_MAX_BYTES = OFFICE_READ_MAX_INPUT_BYTES;
export const KNOWLEDGE_IMAGE_MAX_BYTES = 30 * 1024 * 1024;
const MAX_SKIPPED_RECORDED = 1_000;

export const SKIP_SECRET = "May contain secrets";
export const SKIP_PDF_UNAVAILABLE = "PDF text extraction is not available";
export const SKIP_IMAGE_UNAVAILABLE = "Image text recognition is not available";
export const SKIP_LIMIT = "Collection limit reached";

const TEXT_EXTENSIONS = new Set(
  (
    "md markdown mdx txt text rst adoc asciidoc org tex csv tsv json jsonl ndjson yaml yml toml ini cfg conf " +
    "xml html htm css scss sass less sql graphql gql proto ts tsx js jsx mjs cjs mts cts py pyi rb go rs java kt " +
    "kts swift m mm c h cc cpp cxx hpp hh cs php scala lua r jl dart ex exs erl hrl hs ml mli clj cljs edn vue svelte " +
    "sh bash zsh fish ps1 gradle cmake properties tf hcl nix zig"
  ).split(" "),
);
const TEXT_NAMES = new Set(
  ["readme", "license", "notice", "changelog", "makefile", "dockerfile", "gemfile", "rakefile", "procfile"],
);
const SKIPPED_FOLDERS = new Set(["node_modules", "__pycache__"]);
// The package's default export is callable at runtime; its typings describe a namespace.
const createIgnoreMatcher: () => Ignore = ignoreFactory as unknown as () => Ignore;

export type KnowledgeFileKind = "text" | "pdf" | "office" | "image" | "zim";

const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "heic", "heif", "tif", "tiff", "gif", "bmp", "webp"]);

export function knowledgeFileKind(path: string): KnowledgeFileKind | undefined {
  const extension = extname(path).slice(1).toLowerCase();
  if (extension === "pdf") return "pdf";
  if (extension === "zim") return "zim";
  if (officeDocumentKind(path)) return "office";
  if (IMAGE_EXTENSIONS.has(extension)) return "image";
  if (extension && TEXT_EXTENSIONS.has(extension)) return "text";
  if (!extension && TEXT_NAMES.has(basename(path).toLowerCase())) return "text";
  return undefined;
}

export interface KnowledgeIndexRunInput {
  collection: Pick<StoredKnowledgeCollection, "id" | "sources">;
  previous: StoredKnowledgeIndex | undefined;
  pdf?: KnowledgePdfExtractor;
  embedder?: KnowledgeEmbeddingProvider;
  signal: AbortSignal;
  onProgress?: (processedFiles: number, totalFiles: number) => void;
  now?: () => number;
  /** Automatic refresh must retain the prior complete index on I/O/permission errors. */
  strictReads?: boolean;
  /** Watch notifications can describe an edit whose writer restored its previous mtime. */
  forceHash?: boolean;
}

interface Candidate {
  path: string;
  kind: KnowledgeFileKind;
}

interface Enumeration {
  candidates: Candidate[];
  skipped: { path: string; reason: string }[];
  limitReached: boolean;
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("Indexing was cancelled.");
}

/**
 * A path is refused when it, or the file it links to, may contain secrets, or when it is a regular
 * file with several hard links (another name of a file such as `.env`; `hardLinkMayExposeSecret`,
 * shared with the agent's permission flow).
 */
function missingOrThrow(error: unknown, strict: boolean | undefined): undefined {
  if (strict && !["ENOENT", "ENOTDIR"].includes((error as { code?: string }).code ?? "")) throw error;
  return undefined;
}

async function secretOrReal(path: string, strict?: boolean): Promise<{ secret: boolean; real?: string }> {
  if (isSecretFilePath(path)) return { secret: true };
  const real = await realpath(path).catch((error) => missingOrThrow(error, strict));
  if (real !== undefined && isSecretFilePath(real)) return { secret: true, real };
  const info = await stat(path).catch((error) => missingOrThrow(error, strict));
  const hardLinked =
    info !== undefined && hardLinkMayExposeSecret(real ?? path, { isFile: info.isFile(), linkCount: info.nlink });
  return { secret: hardLinked, ...(real ? { real } : {}) };
}

async function readGitignore(folder: string, strict?: boolean): Promise<Ignore | undefined> {
  const text = await readFile(join(folder, ".gitignore"), "utf8").catch((error) => missingOrThrow(error, strict));
  return text === undefined ? undefined : createIgnoreMatcher().add(text);
}

async function enumerate(input: KnowledgeIndexRunInput): Promise<Enumeration> {
  const seen = new Set<string>();
  const result: Enumeration = { candidates: [], skipped: [], limitReached: false };
  const skip = (path: string, reason: string): void => {
    if (result.skipped.length < MAX_SKIPPED_RECORDED) result.skipped.push({ path, reason });
  };
  const addFile = async (path: string, reportUnsupported: boolean): Promise<void> => {
    if (seen.has(path)) return;
    seen.add(path);
    const { secret } = await secretOrReal(path, input.strictReads);
    if (secret) {
      skip(path, SKIP_SECRET);
      return;
    }
    const kind = knowledgeFileKind(path);
    if (!kind) {
      if (reportUnsupported) skip(path, "Unsupported file type");
      return;
    }
    if (result.candidates.length >= KNOWLEDGE_MAX_FILES) {
      result.limitReached = true;
      skip(path, SKIP_LIMIT);
      return;
    }
    result.candidates.push({ path, kind });
  };

  const walk = async (root: string, folder: string, ignored: Ignore | undefined): Promise<void> => {
    throwIfAborted(input.signal);
    const entries = await readdir(folder, { withFileTypes: true }).catch((error) => { missingOrThrow(error, input.strictReads); return []; });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const path = join(folder, entry.name);
      const relativePath = relative(root, path).split(sep).join("/");
      if (entry.isDirectory()) {
        if (entry.name.startsWith(".") || SKIPPED_FOLDERS.has(entry.name)) continue;
        if (ignored?.ignores(`${relativePath}/`)) continue;
        await walk(root, path, ignored);
        continue;
      }
      if (ignored?.ignores(relativePath)) continue;
      if (entry.isSymbolicLink()) {
        // Links to folders are not followed; a link to a file is checked on both ends.
        const target = await stat(path).catch((error) => missingOrThrow(error, input.strictReads));
        if (!target?.isFile()) continue;
      } else if (!entry.isFile()) {
        continue;
      }
      await addFile(path, false);
    }
  };

  for (const source of input.collection.sources) {
    throwIfAborted(input.signal);
    const info = await lstat(source.path).catch((error) => missingOrThrow(error, input.strictReads));
    if (!info) {
      skip(source.path, "Not found");
      continue;
    }
    if (info.isDirectory()) {
      await walk(source.path, source.path, await readGitignore(source.path, input.strictReads));
    } else if (info.isFile() || info.isSymbolicLink()) {
      const target = await stat(source.path).catch((error) => missingOrThrow(error, input.strictReads));
      if (target?.isDirectory()) {
        skip(source.path, "Links to folders are not followed");
        continue;
      }
      await addFile(source.path, true);
    }
  }
  return result;
}

const MAX_BYTES: Record<KnowledgeFileKind, number> = {
  text: KNOWLEDGE_TEXT_MAX_BYTES,
  pdf: KNOWLEDGE_PDF_MAX_BYTES,
  office: KNOWLEDGE_OFFICE_MAX_BYTES,
  image: KNOWLEDGE_IMAGE_MAX_BYTES,
  zim: ZIM_MAX_FILE_BYTES,
};

type FileOutcome =
  | { kind: "indexed"; file: StoredKnowledgeFile }
  | { kind: "skipped"; reason: string };

function toStoredChunks(chunks: readonly (KnowledgeTextChunk & Partial<AnchoredKnowledgeTextChunk>)[]): StoredKnowledgeChunk[] {
  return chunks.map((chunk) => ({
    text: chunk.text,
    startLine: chunk.startLine,
    endLine: chunk.endLine,
    ...(chunk.page !== undefined ? { page: chunk.page } : {}),
    ...(chunk.pageNumber !== undefined ? { pageNumber: chunk.pageNumber } : {}),
    ...(chunk.slideNumber !== undefined ? { slideNumber: chunk.slideNumber } : {}),
    ...(chunk.charStart !== undefined ? { charStart: chunk.charStart } : {}),
    ...(chunk.charEnd !== undefined ? { charEnd: chunk.charEnd } : {}),
    ...(chunk.byteStart !== undefined ? { byteStart: chunk.byteStart } : {}),
    ...(chunk.byteEnd !== undefined ? { byteEnd: chunk.byteEnd } : {}),
    ...(chunk.contentSha256 ? { contentSha256: chunk.contentSha256 } : {}),
    ...(chunk.heading ? { heading: chunk.heading } : {}),
  }));
}

async function indexFile(
  candidate: Candidate,
  previous: StoredKnowledgeFile | undefined,
  input: KnowledgeIndexRunInput,
): Promise<FileOutcome> {
  const info = await stat(candidate.path).catch((error) => missingOrThrow(error, input.strictReads));
  if (!info?.isFile()) return { kind: "skipped", reason: "Not found" };
  // Checked again at read time: a file may have gained a hard link since it was enumerated.
  if (hardLinkMayExposeSecret(candidate.path, { isFile: true, linkCount: info.nlink })) {
    return { kind: "skipped", reason: SKIP_SECRET };
  }
  const reusable = previous !== undefined && input.previous?.chunkingVersion === KNOWLEDGE_CHUNKING_VERSION;
  if (!input.forceHash && reusable && previous.size === info.size && previous.mtimeMs === info.mtimeMs) {
    return { kind: "indexed", file: previous };
  }
  const maxBytes = MAX_BYTES[candidate.kind];
  if (info.size > maxBytes) {
    return { kind: "skipped", reason: `Larger than ${Math.round(maxBytes / (1024 * 1024))} MiB` };
  }
  if (candidate.kind === "pdf" && !input.pdf) return { kind: "skipped", reason: SKIP_PDF_UNAVAILABLE };
  if (candidate.kind === "image" && !input.pdf?.ocrImage) return { kind: "skipped", reason: SKIP_IMAGE_UNAVAILABLE };
  if (candidate.kind === "zim") {
    return indexZimFileForKnowledge({ path: candidate.path, size: info.size, mtimeMs: info.mtimeMs, previous, reusable, signal: input.signal });
  }
  const bytes = await readFile(candidate.path);
  const hash = sha256(bytes);
  const base = { path: candidate.path, size: info.size, mtimeMs: info.mtimeMs, sha256: hash };
  if (reusable && previous.sha256 === hash) {
    return { kind: "indexed", file: { ...previous, ...base } };
  }
  if (candidate.kind === "pdf") {
    try {
      const extracted = await input.pdf!(candidate.path, input.signal);
      const chunks = extracted.pages.flatMap((page) => computeTextSpanAnchors(page.text, chunkText(page.text, { page: page.page }), { pageNumber: page.page }));
      return {
        kind: "indexed",
        file: {
          ...base,
          kind: "pdf",
          pageCount: extracted.pageCount,
          ocrPages: extracted.pages.filter((page) => page.method === "ocr").length,
          chunks: toStoredChunks(chunks),
        },
      };
    } catch (error) {
      throwIfAborted(input.signal);
      return { kind: "skipped", reason: error instanceof Error ? error.message : String(error) };
    }
  }
  if (candidate.kind === "image") {
    try {
      const recognized = await input.pdf!.ocrImage!(candidate.path, input.signal);
      const text = recognized.pages.map((page) => page.text).join("\n").trim();
      return {
        kind: "indexed",
        file: { ...base, kind: "image", ocrPages: text ? 1 : 0, chunks: toStoredChunks(computeTextSpanAnchors(text, chunkText(text))) },
      };
    } catch (error) {
      throwIfAborted(input.signal);
      return { kind: "skipped", reason: error instanceof Error ? error.message : String(error) };
    }
  }
  if (candidate.kind === "office") {
    const officeKind = officeDocumentKind(candidate.path)!;
    try {
      // Headings become Markdown headings; PPTX slides record deterministic slideNumber anchors.
      const text = await extractOfficeTextOffThread(bytes, officeKind, input.signal);
      return { kind: "indexed", file: { ...base, kind: "office", chunks: toStoredChunks(chunkOfficeDocumentWithAnchors(text, officeKind)) } };
    } catch (error) {
      throwIfAborted(input.signal);
      return { kind: "skipped", reason: error instanceof Error ? error.message : String(error) };
    }
  }
  if (bytes.subarray(0, 8192).includes(0)) return { kind: "skipped", reason: "Not a text file" };
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return { kind: "skipped", reason: "Not UTF-8 text" };
  }
  const cleanText = text.replace(/^﻿/u, "");
  const chunks = computeTextSpanAnchors(cleanText, chunkText(cleanText, { markdown: isMarkdownPath(candidate.path) }));
  return { kind: "indexed", file: { ...base, kind: "text", chunks: toStoredChunks(chunks) } };
}

function embeddingInput(file: StoredKnowledgeFile, chunk: StoredKnowledgeChunk): string {
  return [basename(file.path), chunk.heading, chunk.text].filter(Boolean).join("\n");
}

/** Embeds chunks without a vector of the provider's identity; a failure is reported, not thrown. */
export async function embedKnowledgeMissing(
  files: StoredKnowledgeFile[],
  embedder: KnowledgeEmbeddingProvider,
  signal: AbortSignal,
): Promise<string | undefined> {
  if (embedder.refreshIdentity) {
    // A rebuild first learns which vectors the encoder produces now, so stale ones are replaced.
    try {
      await embedder.refreshIdentity(signal);
    } catch (error) {
      throwIfAborted(signal);
      return error instanceof Error ? error.message : String(error);
    }
  }
  const pending: { file: StoredKnowledgeFile; chunk: StoredKnowledgeChunk }[] = [];
  for (const file of files) {
    for (const chunk of file.chunks) {
      if (chunk.vectorIdentity !== embedder.identity) pending.push({ file, chunk });
    }
  }
  for (let start = 0; start < pending.length; start += KNOWLEDGE_EMBEDDING_BATCH_SIZE) {
    throwIfAborted(signal);
    const batch = pending.slice(start, start + KNOWLEDGE_EMBEDDING_BATCH_SIZE);
    try {
      const vectors = await embedder.embed(batch.map((entry) => embeddingInput(entry.file, entry.chunk)), signal);
      batch.forEach((entry, index) => {
        entry.chunk.vector = encodeVector(vectors[index]!);
        entry.chunk.vectorIdentity = embedder.identity;
      });
    } catch (error) {
      throwIfAborted(signal);
      return error instanceof Error ? error.message : String(error);
    }
  }
  return undefined;
}

/** Builds the next index from the sources and the previous index; unchanged files are reused. */
export async function runKnowledgeIndex(input: KnowledgeIndexRunInput): Promise<StoredKnowledgeIndex> {
  const now = input.now ?? Date.now;
  const enumeration = await enumerate(input);
  const previousByPath = new Map((input.previous?.files ?? []).map((file) => [file.path, file]));
  const files: StoredKnowledgeFile[] = [];
  const skipped = [...enumeration.skipped];
  let limitReached = enumeration.limitReached;
  let chunkLimitReached = false;
  let chunkCount = 0;
  const total = enumeration.candidates.length;
  input.onProgress?.(0, total);
  for (const [position, candidate] of enumeration.candidates.entries()) {
    throwIfAborted(input.signal);
    if (chunkLimitReached) {
      skipped.push({ path: candidate.path, reason: SKIP_LIMIT });
    } else {
      const outcome = await indexFile(candidate, previousByPath.get(candidate.path), input);
      if (outcome.kind === "skipped") {
        skipped.push({ path: candidate.path, reason: outcome.reason });
      } else if (chunkCount + outcome.file.chunks.length > KNOWLEDGE_MAX_CHUNKS) {
        limitReached = true;
        chunkLimitReached = true;
        skipped.push({ path: candidate.path, reason: SKIP_LIMIT });
      } else {
        // Copies, so embedding never mutates the previous index that a search may be reading.
        files.push({ ...outcome.file, chunks: outcome.file.chunks.map((chunk) => ({ ...chunk })) });
        chunkCount += outcome.file.chunks.length;
      }
    }
    input.onProgress?.(position + 1, total);
  }
  const embeddingError = input.embedder ? await embedKnowledgeMissing(files, input.embedder, input.signal) : undefined;
  throwIfAborted(input.signal);
  return {
    schemaVersion: 1,
    chunkingVersion: KNOWLEDGE_CHUNKING_VERSION,
    collectionId: input.collection.id,
    indexedAt: now(),
    files,
    skipped: skipped.slice(0, MAX_SKIPPED_RECORDED),
    ...(limitReached ? { limitReached: true } : {}),
    ...(embeddingError ? { embeddingError } : {}),
  };
}
