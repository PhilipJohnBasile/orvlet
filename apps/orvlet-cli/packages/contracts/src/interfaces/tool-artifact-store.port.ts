// ============================================================
// Tool Artifact Store Port - large tool result storage boundary
// ============================================================

import type { SessionId, ToolCallId, TurnId } from "./shared.js";
import type { TraceContext } from "../tracing/tracer.js";

export type ToolArtifactRetention = "session" | "project" | "temporary";

export interface ToolArtifactWriteRequest {
  sessionId: SessionId;
  turnId?: TurnId;
  toolCallId: ToolCallId | string;
  toolName: string;
  content: string;
  contentType?: string;
  retention?: ToolArtifactRetention;
  trace?: TraceContext;
  /**
   * The model reads this file by its path (a large tool output). It stays plaintext in encrypted
   * storage, because the Read and shell tools open it directly (specs/encrypted-storage.md).
   */
  readByPath?: boolean;
}

export interface ToolBinaryArtifactWriteRequest {
  sessionId: SessionId;
  turnId?: TurnId;
  toolCallId: ToolCallId | string;
  toolName: string;
  content: Uint8Array;
  contentType: string;
  extension?: string;
  retention?: ToolArtifactRetention;
  trace?: TraceContext;
}

export interface ToolArtifactWriteResult {
  id: string;
  uri: string;
  path?: string;
  bytes: number;
  contentType: string;
  createdAt: Date;
}

export interface ToolArtifactReadRequest {
  uri: string;
  /** Maximum encoded bytes read from storage; checked before allocation and during reads. */
  maxBytes?: number;
  trace?: TraceContext;
}

export interface ToolArtifactReadResult {
  uri: string;
  content: string;
  contentType: string;
  bytes: number;
  path?: string;
}

/**
 * The secondary read: **the raw bytes**, with no text/base64 or encoding.
 *
 * {@link ToolArtifactStorePort.readToolResultArtifact}
 * encodes again by contentType: text goes utf8, the rest go base64, and it
 * only recognizes txt/md/png/jpg/gif/webp/pdf/bin; `.xlsx` / `.docx` / `.pptx` fall back to the default
 * `application/json`, which is treated as utf8-decoded — the bytes the consumer gets are damaged and cannot be restored
 * (v4 block query, viewers) require the bytes themselves; encoding is used for model text; the two are separate methods.
 * `contentType` is still inferred from the file name, only for callers lacking a better source (dwf uses the journal recording).
 */
export interface ToolBinaryArtifactReadResult {
  uri: string;
  bytes: Uint8Array;
  contentType: string;
  path?: string;
}

export interface PromptArtifactRangeRequest {
  uri: string; offset: number; limit: number; binding?: string;
}
export interface PromptArtifactRangeResult {
  bytes: Uint8Array; totalBytes: number; mediaType: string; binding: string;
}

export interface ToolArtifactStatRequest {
  uri: string;
  trace?: TraceContext;
}

export interface ToolArtifactStatResult {
  uri: string;
  bytes: number;
  contentType: string;
  path?: string;
  mtimeMs?: number;
}

export interface ImageAttachmentPathPrimeRequest {
  uri: string;
  bytes: Uint8Array;
  mediaType: string;
}

export interface MediaAttachmentPathPrimeRequest {
  uri: string;
  bytes: Uint8Array;
  mediaType: string;
}

export interface MediaAttachmentPathEnsureRequest {
  uri: string;
  mediaType: string;
}

export type MediaAttachmentPathResult =
  | { status: "ready"; path: string }
  | { status: "unsupported" };

export interface ToolArtifactStorePort {
  writeToolResultArtifact(
    request: ToolArtifactWriteRequest,
    options?: { signal?: AbortSignal },
  ): Promise<ToolArtifactWriteResult>;
  writeToolResultBinaryArtifact?(
    request: ToolBinaryArtifactWriteRequest,
    options?: { signal?: AbortSignal },
  ): Promise<ToolArtifactWriteResult>;
  /** Stored prompt data URL/binary range only; never resolves a filesystem path. */
  readPromptArtifactRange?(request: PromptArtifactRangeRequest): Promise<PromptArtifactRangeResult>;
  readToolResultArtifact(
    request: ToolArtifactReadRequest,
    options?: { signal?: AbortSignal },
  ): Promise<ToolArtifactReadResult>;
  /**
   * Read the raw bytes back (see {@link ToolBinaryArtifactReadResult}). Options: same as
   * {@link writeToolResultBinaryArtifact}; with no binary-capable store it does not need to run;
   * if the consumer's `typeof` is absent, the store is absent, so it cannot hand out the bits — you cannot fall back to the text reader.
   */
  readToolResultBinaryArtifact?(
    request: ToolArtifactReadRequest,
    options?: { signal?: AbortSignal },
  ): Promise<ToolBinaryArtifactReadResult>;
  statToolResultArtifact?(
    request: ToolArtifactStatRequest,
    options?: { signal?: AbortSignal },
  ): Promise<ToolArtifactStatResult>;
  primeImageAttachmentPath?(
    request: ImageAttachmentPathPrimeRequest,
  ): Promise<MediaAttachmentPathResult>;
  primeMediaAttachmentPath?(
    request: MediaAttachmentPathPrimeRequest,
  ): Promise<MediaAttachmentPathResult>;
  ensureMediaAttachmentPath?(
    request: MediaAttachmentPathEnsureRequest,
  ): Promise<MediaAttachmentPathResult>;
  /**
   * The folders that hold this task's pasted and attached image, PDF and video files (row 2772).
   * The Read tool may open files inside them without an "outside this project" ask; no other
   * session's folder is included.
   */
  mediaAttachmentDirectories?(sessionId: string): string[];
}
