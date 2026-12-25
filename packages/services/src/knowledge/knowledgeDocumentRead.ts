// `knowledge://<collection>/<path>` reads for the agent's Read tool (specs/internal-references.md).
// The Host resolves the collection visible from the runtime's workspace, finds the indexed document
// and returns its text: a text file is read again from disk (bounded), a PDF returns the text that
// was indexed, page by page. Files that may contain secrets are refused like the indexer refuses them.
import { open, readFile, realpath, stat } from "node:fs/promises";
import { officeDocumentKind } from "@orvlet/shared/office-text";
import { extractOfficeTextOffThread } from "../extraction/officeExtraction.js";
import {
  KNOWLEDGE_DOCUMENT_READ_MAX_CHARS,
  hardLinkMayExposeSecret,
  isSecretFilePath,
  type KnowledgeDocumentReadResult,
  type KnowledgeWorkspaceRef,
} from "@orvlet/shared";
import {
  KNOWLEDGE_LOCAL_ONLY,
  KnowledgeRequestError,
  resolveKnowledgeWorkspace,
  type ResolvedKnowledgeWorkspace,
} from "./knowledgeModel.js";
import type { StoredKnowledgeCollection, StoredKnowledgeIndex } from "./knowledgeStore.js";

type IndexedFile = StoredKnowledgeIndex["files"][number];

export function findKnowledgeCollection(
  visible: readonly StoredKnowledgeCollection[],
  wanted: string,
): StoredKnowledgeCollection {
  const key = wanted.trim().toLowerCase();
  const match = visible.find(
    (collection) => collection.id.toLowerCase() === key || collection.name.trim().toLowerCase() === key,
  );
  if (match) return match;
  const names = visible.map((collection) => collection.name).join(", ");
  throw new KnowledgeRequestError(
    `No knowledge collection "${wanted}" is visible from this project.${names ? ` Available: ${names}.` : ""}`,
  );
}

/** The indexed file at `path`, or the only one whose path ends with it (`knowledge://c/intro.md`). */
export function findKnowledgeDocument(index: StoredKnowledgeIndex, path: string): IndexedFile {
  const exact = index.files.find((file) => file.path === path);
  if (exact) return exact;
  const suffix = `/${path.replace(/^\/+/u, "")}`;
  const matches = index.files.filter((file) => file.path.endsWith(suffix));
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) {
    throw new KnowledgeRequestError(
      `Several documents match ${path}: ${matches.slice(0, 5).map((file) => file.path).join(", ")}. Use the full path.`,
    );
  }
  throw new KnowledgeRequestError(`The collection has no indexed document ${path}.`);
}

function bounded(text: string): { text: string; truncated: boolean } {
  return text.length > KNOWLEDGE_DOCUMENT_READ_MAX_CHARS
    ? { text: text.slice(0, KNOWLEDGE_DOCUMENT_READ_MAX_CHARS), truncated: true }
    : { text, truncated: false };
}

/** PDF text as indexed: chunks in page and line order, one heading per page. */
export function assembleIndexedPdfText(file: IndexedFile): string {
  const byPage = new Map<number, string[]>();
  for (const chunk of [...file.chunks].sort((a, b) => (a.page ?? 0) - (b.page ?? 0) || a.startLine - b.startLine)) {
    const page = chunk.page ?? 0;
    const texts = byPage.get(page) ?? [];
    texts.push(chunk.text);
    byPage.set(page, texts);
  }
  return [...byPage.entries()].map(([page, texts]) => `--- Page ${page} ---\n${texts.join("\n")}`).join("\n\n");
}

async function readTextPrefix(path: string, maxChars: number): Promise<{ text: string; truncated: boolean }> {
  const handle = await open(path, "r");
  try {
    // UTF-8 needs at most 4 bytes per character; read one character more to know about truncation.
    const buffer = Buffer.alloc((maxChars + 1) * 4);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const text = buffer.subarray(0, bytesRead).toString("utf8");
    return text.length > maxChars ? { text: text.slice(0, maxChars), truncated: true } : { text, truncated: bytesRead === buffer.length };
  } finally {
    await handle.close();
  }
}

export async function readKnowledgeDocument(input: {
  collection: StoredKnowledgeCollection;
  index: StoredKnowledgeIndex | undefined;
  path: string;
}): Promise<KnowledgeDocumentReadResult> {
  if (!input.index) throw new KnowledgeRequestError(`The collection ${input.collection.name} is not indexed yet.`);
  const file = findKnowledgeDocument(input.index, input.path);
  const real = await realpath(file.path).catch(() => undefined);
  // A file with several hard links may be another name of a secret file; the indexer skips it the
  // same way (specs/knowledge-collections.md, "What is indexed"; specs/tool-approvals.md).
  const info = await stat(real ?? file.path).catch(() => undefined);
  const hardLinked =
    info !== undefined && hardLinkMayExposeSecret(real ?? file.path, { isFile: info.isFile(), linkCount: info.nlink });
  if (isSecretFilePath(file.path) || (real !== undefined && isSecretFilePath(real)) || hardLinked) {
    throw new KnowledgeRequestError("This document may contain secrets and is not read through knowledge://.");
  }
  const base = { collectionId: input.collection.id, collectionName: input.collection.name, path: file.path };
  if (file.kind === "pdf") return { ...base, ...bounded(assembleIndexedPdfText(file)) };
  // Recognized image text and extracted ZIM article passages exist in the index.
  if (file.kind === "image") return { ...base, ...bounded(file.chunks.map((chunk) => chunk.text).join("\n")) };
  if (file.kind === "zim") {
    return {
      ...base,
      ...bounded(file.chunks.map((chunk) => (chunk.heading ? `## ${chunk.heading}\n${chunk.text}` : chunk.text)).join("\n\n")),
    };
  }
  if (file.kind === "office") {
    try {
      const officeKind = officeDocumentKind(file.path);
      if (!officeKind || (info?.size ?? 0) > 20 * 1024 * 1024) throw new Error("The document is larger than 20 MiB.");
      return { ...base, ...bounded(await extractOfficeTextOffThread(await readFile(real ?? file.path), officeKind)) };
    } catch (error) {
      throw new KnowledgeRequestError(
        `The document ${file.path} could not be read: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  try {
    return { ...base, ...(await readTextPrefix(file.path, KNOWLEDGE_DOCUMENT_READ_MAX_CHARS)) };
  } catch (error) {
    throw new KnowledgeRequestError(
      `The document ${file.path} could not be read: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export interface KnowledgeDocumentAgentReader {
  /** Read tool `knowledge://` reference from an agent runtime of `workspace` (specs/internal-references.md). */
  readDocumentForAgent(request: {
    workspace: KnowledgeWorkspaceRef;
    collection: string;
    path: string;
  }): Promise<KnowledgeDocumentReadResult>;
}

/** The service's read: only collections visible from the runtime's own local workspace. */
export async function readKnowledgeDocumentForAgent(
  request: { workspace: KnowledgeWorkspaceRef; collection: string; path: string },
  deps: {
    visible: (workspace: ResolvedKnowledgeWorkspace) => Promise<{ collections: StoredKnowledgeCollection[] }>;
    loadIndex: (id: string) => Promise<{ index: StoredKnowledgeIndex } | undefined>;
  },
): Promise<KnowledgeDocumentReadResult> {
  const workspace = resolveKnowledgeWorkspace(request.workspace);
  if (!workspace || workspace.remote) throw new KnowledgeRequestError(KNOWLEDGE_LOCAL_ONLY);
  const collection = findKnowledgeCollection((await deps.visible(workspace)).collections, request.collection);
  return readKnowledgeDocument({ collection, index: (await deps.loadIndex(collection.id))?.index, path: request.path });
}
