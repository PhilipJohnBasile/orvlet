// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Automatic attachment-to-CLI .txt sidecar handoff (row 3294, specs/document-text-extraction.md).
import { basename, extname, isAbsolute, resolve } from "node:path";
import { extractDocumentSidecar } from "./extract.js";

export const DOCUMENT_SIDECAR_EXTENSIONS = [
  ".docx",
  ".xlsx",
  ".pptx",
  ".odt",
  ".ods",
  ".odp",
  ".rtf",
  ".epub",
  ".ipynb",
] as const;

export type DocumentSidecarExtension = (typeof DOCUMENT_SIDECAR_EXTENSIONS)[number];

const DOCUMENT_SIDECAR_EXTENSION_SET = new Set<string>(DOCUMENT_SIDECAR_EXTENSIONS);
const NON_LOCAL_URI_PATTERN = /^(?:data:|https?:|orvlet-artifact:|blob:|file:)/iu;

export const DEFAULT_SIDECAR_HANDOFF_TIMEOUT_MS = 15_000;
export const MAX_SIDECAR_HANDOFF_TIMEOUT_MS = 30_000;
export const ATTACHMENT_SIDECAR_HANDOFF_HEADER = "[Attached document text sidecars]";

/** Structural attachment input accepted from OrvletPromptAttachment, V4 AttachmentRef, or CLI adapters. */
export interface DocumentSidecarHandoffAttachmentInput {
  readonly localPath?: unknown;
  readonly path?: unknown;
  readonly ref?: unknown;
  readonly filename?: unknown;
  readonly fileName?: unknown;
  readonly mimeType?: unknown;
  readonly mime?: unknown;
  readonly kind?: unknown;
}

export interface DocumentSidecarDescriptor {
  readonly index: number;
  readonly originalPath: string;
  readonly filename: string;
  readonly extension: DocumentSidecarExtension;
  readonly status: "extracted" | "fallback";
  readonly sidecarPath?: string;
  readonly reason?: string;
}

export type ExtractedDocumentSidecarDescriptor = DocumentSidecarDescriptor & {
  readonly status: "extracted";
  readonly sidecarPath: string;
};

export type FallbackDocumentSidecarDescriptor = DocumentSidecarDescriptor & {
  readonly status: "fallback";
  readonly reason: string;
};

export interface AttachmentSidecarHandoffResult {
  readonly descriptors: readonly DocumentSidecarDescriptor[];
  readonly extracted: readonly ExtractedDocumentSidecarDescriptor[];
  readonly failed: readonly FallbackDocumentSidecarDescriptor[];
  readonly handoffLines: readonly string[];
  readonly handoffBlock: string;
  readonly promptContent: string;
}

export interface PrepareAttachmentSidecarHandoffOptions {
  /** Per-document extraction timeout in milliseconds (bounded to 1..30_000; defaults to 15_000). */
  readonly timeoutMs?: number;
  /** Optional local workspace root used to resolve relative attachment paths. */
  readonly workspacePath?: string;
  /** Optional extractor override (tests); defaults to `extractDocumentSidecar`. */
  readonly extract?: (inputPath: string, timeoutMs: number) => Promise<string>;
  /** Original prompt text to augment with sidecar handoff lines when any sidecar is extracted. */
  readonly promptContent?: string;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function clampTimeoutMs(timeoutMs: number | undefined): number {
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs)) {
    return DEFAULT_SIDECAR_HANDOFF_TIMEOUT_MS;
  }
  return Math.min(MAX_SIDECAR_HANDOFF_TIMEOUT_MS, Math.max(1, Math.trunc(timeoutMs)));
}

export function isSupportedDocumentSidecarPath(filePath: string): boolean {
  const trimmed = filePath.trim();
  if (!trimmed || NON_LOCAL_URI_PATTERN.test(trimmed)) return false;
  return DOCUMENT_SIDECAR_EXTENSION_SET.has(extname(trimmed).toLowerCase());
}

export function resolveAttachmentSidecarLocalPath(
  attachment: DocumentSidecarHandoffAttachmentInput,
  workspacePath?: string,
): string | null {
  const candidate =
    nonEmptyString(attachment.localPath) ??
    nonEmptyString(attachment.path) ??
    nonEmptyString(attachment.ref);
  if (!candidate || NON_LOCAL_URI_PATTERN.test(candidate)) return null;
  if (isAbsolute(candidate)) return resolve(candidate);
  const root = workspacePath?.trim();
  return root ? resolve(root, candidate) : null;
}

export function formatAttachmentSidecarHandoffLine(
  descriptor: ExtractedDocumentSidecarDescriptor,
): string {
  return `- Extracted text sidecar for ${descriptor.filename} (${descriptor.originalPath}): ${descriptor.sidecarPath}`;
}

export function formatAttachmentSidecarHandoffBlock(
  descriptors: readonly DocumentSidecarDescriptor[],
): string {
  const lines = descriptors
    .filter((entry): entry is ExtractedDocumentSidecarDescriptor => entry.status === "extracted")
    .map(formatAttachmentSidecarHandoffLine);
  if (lines.length === 0) return "";
  return [ATTACHMENT_SIDECAR_HANDOFF_HEADER, ...lines].join("\n");
}

export function appendAttachmentSidecarHandoff(
  promptContent: string,
  handoffBlock: string,
): string {
  if (!handoffBlock) return promptContent;
  if (promptContent.includes(handoffBlock)) return promptContent;
  if (!promptContent.trim()) return handoffBlock;
  return `${promptContent}\n\n${handoffBlock}`;
}

export async function prepareAttachmentSidecarHandoff(
  attachments: readonly DocumentSidecarHandoffAttachmentInput[] | undefined,
  options: PrepareAttachmentSidecarHandoffOptions = {},
): Promise<AttachmentSidecarHandoffResult> {
  const promptContent = options.promptContent ?? "";
  if (!attachments || attachments.length === 0) {
    return {
      descriptors: [],
      extracted: [],
      failed: [],
      handoffLines: [],
      handoffBlock: "",
      promptContent,
    };
  }

  const timeoutMs = clampTimeoutMs(options.timeoutMs);
  const extract = options.extract ?? extractDocumentSidecar;
  const descriptors: DocumentSidecarDescriptor[] = [];
  const seen = new Map<string, { status: "extracted"; sidecarPath: string } | { status: "fallback"; reason: string }>();

  for (const [index, attachment] of attachments.entries()) {
    const resolvedPath = resolveAttachmentSidecarLocalPath(attachment, options.workspacePath);
    if (!resolvedPath) continue;
    const extension = extname(resolvedPath).toLowerCase();
    if (!DOCUMENT_SIDECAR_EXTENSION_SET.has(extension)) continue;

    const filename =
      nonEmptyString(attachment.filename) ??
      nonEmptyString(attachment.fileName) ??
      basename(resolvedPath);
    const typedExtension = extension as DocumentSidecarExtension;

    const cached = seen.get(resolvedPath);
    if (cached) {
      descriptors.push(
        cached.status === "extracted"
          ? { index, originalPath: resolvedPath, filename, extension: typedExtension, status: "extracted", sidecarPath: cached.sidecarPath }
          : { index, originalPath: resolvedPath, filename, extension: typedExtension, status: "fallback", reason: cached.reason },
      );
      continue;
    }

    try {
      const sidecarPath = await extract(resolvedPath, timeoutMs);
      seen.set(resolvedPath, { status: "extracted", sidecarPath });
      descriptors.push({
        index,
        originalPath: resolvedPath,
        filename,
        extension: typedExtension,
        status: "extracted",
        sidecarPath,
      });
    } catch (error) {
      const reason =
        error instanceof Error && error.message.trim()
          ? error.message.trim()
          : "Document text extraction failed.";
      seen.set(resolvedPath, { status: "fallback", reason });
      descriptors.push({
        index,
        originalPath: resolvedPath,
        filename,
        extension: typedExtension,
        status: "fallback",
        reason,
      });
    }
  }

  const extracted = descriptors.filter(
    (entry): entry is ExtractedDocumentSidecarDescriptor => entry.status === "extracted",
  );
  const failed = descriptors.filter(
    (entry): entry is FallbackDocumentSidecarDescriptor => entry.status === "fallback",
  );
  const handoffLines = extracted.map(formatAttachmentSidecarHandoffLine);
  const handoffBlock = formatAttachmentSidecarHandoffBlock(extracted);

  return {
    descriptors,
    extracted,
    failed,
    handoffLines,
    handoffBlock,
    promptContent: appendAttachmentSidecarHandoff(promptContent, handoffBlock),
  };
}
