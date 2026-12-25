// Exact owner-scoped attachment recovery for read-only task links
// (specs/task-share-read-only-link-row3152.md, "Attachment size identity, prepared copies and
// exact legacy recovery"). The owner reads only references already persisted on the exact
// session/message FilePart, derives the advertised byte count from the artifact it will actually
// serve, and turns a readable legacy original into a durable task-owned artifact. Callers never
// supply a path, URI or replacement copy, and no reader surface receives either.
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import type {
  FilePart,
  FileSystemPort,
  MessagePart,
  SessionId,
  ToolArtifactStorePort,
  TraceContext,
} from "@orvlet/contracts";
import { TASK_SHARE_MAX_ATTACHMENT_BYTES } from "@orvlet/shared/taskShare";
import { storedTaskShareRef } from "@orvlet/shared/task-share-history";

const MAX_ENCODED_ARTIFACT_BYTES =
  Math.ceil(TASK_SHARE_MAX_ATTACHMENT_BYTES / 3) * 4 + 64 * 1024;
const SHA256_PATTERN = /^[a-f0-9]{64}$/iu;

export type TaskShareAttachmentProvenance = "stored" | "recovered-legacy";

export type TaskShareStoredAttachmentResolution =
  | {
      attachmentIndex: number;
      available: true;
      ref: string;
      mime: string;
      bytes: number;
      provenance: TaskShareAttachmentProvenance;
      prepared: boolean;
    }
  | {
      attachmentIndex: number;
      available: false;
      mime: string;
      bytes?: number;
    };

export interface TaskShareAttachmentReadCopy {
  ref: string;
  mime: string;
}

export interface TaskShareAttachmentRecoveryPorts {
  sessionId: SessionId;
  messageWithParts(input: {
    sessionID: SessionId;
    messageID: string;
  }): Promise<{ parts: MessagePart[] } | null>;
  artifactStore: Pick<
    ToolArtifactStorePort,
    "readPromptArtifactRange" | "statToolResultArtifact" | "writeToolResultArtifact"
  >;
  fileSystemPort: Pick<FileSystemPort, "readBinaryFile">;
  traceContext: TraceContext;
}

interface RecoveredCopy {
  ref: string;
  mime: string;
  bytes: number;
}

interface CanonicalCopy {
  ref: string;
  mime: string;
  bytes: number;
  prepared: boolean;
}

function isFilePart(part: MessagePart): part is FilePart {
  return part.type === "file";
}

function safeSize(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function trustworthyDigest(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const digest = value.replace(/^sha256:/iu, "");
  return SHA256_PATTERN.test(digest) ? digest.toLowerCase() : undefined;
}

function hasScheme(value: string): boolean {
  return /^[a-z][a-z0-9+.-]*:/iu.test(value);
}

type ClassifiedReference = { kind: "canonical" | "legacy"; ref: string };

/** One policy for discovery and reads: conflicting fields never authorize a fallback. */
function classifyReference(part: FilePart, sessionId: SessionId): ClassifiedReference | null {
  const sourcePath = (part.source?.type === "file" || part.source?.type === "symbol")
    ? part.source.path : undefined;
  const references = [part.metadata?.artifactUri, part.url, sourcePath, part.metadata?.originalUrl]
    .filter((value): value is string => typeof value === "string" && value.length > 0);
  if (references.some((value) => /^orvlet-artifact:/iu.test(value) && !storedTaskShareRef(value, sessionId))) return null;
  const artifact = part.metadata?.artifactUri;
  if (artifact && !storedTaskShareRef(artifact, sessionId)) return null;
  const canonical = [artifact, part.url].find((value): value is string =>
    typeof value === "string" && storedTaskShareRef(value, sessionId));
  if (canonical) {
    // originalUrl is provenance for a canonical copy, never permission to read that source.
    if ([part.url, sourcePath].some((value) => typeof value === "string" && hasScheme(value) &&
      !storedTaskShareRef(value, sessionId))) return null;
    return { kind: "canonical", ref: canonical };
  }
  if (references.some(hasScheme) || part.metadata?.storageKind === "inline" ||
    part.metadata?.storageKind === "artifact" || part.metadata?.storageKind === "remote_ref") return null;
  const path = [sourcePath, part.metadata?.originalUrl, part.url].find((value): value is string =>
    typeof value === "string" && isAbsolute(value));
  return path ? { kind: "legacy", ref: path } : null;
}

function canonicalRefOf(part: FilePart, sessionId: SessionId): string | null {
  const reference = classifyReference(part, sessionId);
  return reference?.kind === "canonical" ? reference.ref : null;
}

/** Only an exact local reference already persisted on this FilePart may be recovered. */
export function legacyAttachmentReference(part: FilePart): string | null {
  const reference = classifyReference(part, part.sessionID);
  return reference?.kind === "legacy" ? reference.ref : null;
}

function preparedCopy(part: FilePart, actualBytes: number): boolean {
  const originalBytes = safeSize(part.metadata?.sizeBytes);
  return Boolean(part.metadata?.image) ||
    (originalBytes !== undefined && originalBytes !== actualBytes);
}

function recoveryKey(part: FilePart, path: string): string {
  return [
    part.sessionID,
    part.messageID,
    part.id,
    path,
    safeSize(part.metadata?.sizeBytes) ?? "",
    trustworthyDigest(part.metadata?.sha256) ?? "",
  ].join("\u0000");
}

export class TaskShareAttachmentRecovery {
  private readonly recovered = new Map<string, RecoveredCopy>();

  constructor(private readonly ports: TaskShareAttachmentRecoveryPorts) {}

  async resolveStoredReferences(
    messageId: string,
    attachmentIndices: readonly number[],
  ): Promise<TaskShareStoredAttachmentResolution[]> {
    const parts = await this.fileParts(messageId);
    const results: TaskShareStoredAttachmentResolution[] = [];
    for (const attachmentIndex of attachmentIndices) {
      const part = parts[attachmentIndex];
      if (!part || !this.belongsToMessage(part, messageId)) continue;
      const resolved = await this.resolvePart(part, attachmentIndex);
      if (resolved) results.push(resolved);
    }
    return results;
  }

  /** One authorized read must name exactly the reference discovery advertised. */
  async resolveRead(
    messageId: string,
    attachmentIndex: number,
    requestedRef: string,
  ): Promise<TaskShareAttachmentReadCopy> {
    const parts = await this.fileParts(messageId);
    const part = parts[attachmentIndex];
    if (!part || !this.belongsToMessage(part, messageId)) {
      throw new Error("This attachment has no stored sharing copy.");
    }
    const canonical = canonicalRefOf(part, this.ports.sessionId);
    if (canonical) {
      if (canonical !== requestedRef) throw new Error("Stored attachment changed during read.");
      return { ref: canonical, mime: part.mime };
    }
    const path = legacyAttachmentReference(part);
    if (!path) throw new Error("This attachment has no stored sharing copy.");
    const copy = await this.recover(part, path);
    if (!copy) throw new Error("This attachment has no stored sharing copy.");
    if (copy.ref !== requestedRef) throw new Error("Stored attachment changed during read.");
    return { ref: copy.ref, mime: copy.mime };
  }

  private async fileParts(messageId: string): Promise<FilePart[]> {
    const message = await this.ports.messageWithParts({
      sessionID: this.ports.sessionId,
      messageID: messageId,
    });
    return message?.parts.filter(isFilePart) ?? [];
  }

  private belongsToMessage(part: FilePart, messageId: string): boolean {
    return Boolean(part.id) &&
      part.sessionID === this.ports.sessionId &&
      part.messageID === messageId;
  }

  private async resolvePart(
    part: FilePart,
    attachmentIndex: number,
  ): Promise<TaskShareStoredAttachmentResolution | null> {
    const canonical = canonicalRefOf(part, this.ports.sessionId);
    if (canonical) {
      const inspected = await this.inspectCanonical(part, canonical);
      if (!inspected) return { attachmentIndex, available: false, mime: part.mime };
      return {
        attachmentIndex,
        available: true,
        ref: inspected.ref,
        mime: inspected.mime,
        bytes: inspected.bytes,
        provenance: "stored",
        prepared: inspected.prepared,
      };
    }
    const path = legacyAttachmentReference(part);
    if (!path) return null;
    const copy = await this.recover(part, path);
    if (copy) {
      return {
        attachmentIndex,
        available: true,
        ref: copy.ref,
        mime: copy.mime,
        bytes: copy.bytes,
        provenance: "recovered-legacy",
        prepared: false,
      };
    }
    const knownBytes = safeSize(part.metadata?.sizeBytes);
    return {
      attachmentIndex,
      available: false,
      mime: part.mime,
      ...(knownBytes === undefined ? {} : { bytes: knownBytes }),
    };
  }

  private async inspectCanonical(part: FilePart, ref: string): Promise<CanonicalCopy | null> {
    const range = this.ports.artifactStore.readPromptArtifactRange;
    if (!range) return null;
    try {
      const stat = this.ports.artifactStore.statToolResultArtifact
        ? await this.ports.artifactStore.statToolResultArtifact({
            uri: ref,
            trace: this.ports.traceContext,
          })
        : null;
      if (stat && stat.bytes > MAX_ENCODED_ARTIFACT_BYTES) return null;
      const inspected = await range.call(this.ports.artifactStore, { uri: ref, offset: 0, limit: 1 });
      if (inspected.totalBytes > TASK_SHARE_MAX_ATTACHMENT_BYTES) return null;
      return {
        ref,
        mime: inspected.mediaType || part.mime,
        bytes: inspected.totalBytes,
        prepared: preparedCopy(part, inspected.totalBytes),
      };
    } catch {
      return null;
    }
  }

  private async recover(part: FilePart, path: string): Promise<RecoveredCopy | null> {
    const expectedSize = safeSize(part.metadata?.sizeBytes);
    if (part.metadata?.sizeBytes !== undefined && expectedSize === undefined) return null;
    const expectedDigest = trustworthyDigest(part.metadata?.sha256);
    if (part.metadata?.sha256 !== undefined && expectedDigest === undefined) return null;
    const key = recoveryKey(part, path);
    const cached = this.recovered.get(key);
    if (cached) return cached;
    let bytes: Uint8Array;
    try {
      const read = await this.ports.fileSystemPort.readBinaryFile({
        path,
        maxBytes: TASK_SHARE_MAX_ATTACHMENT_BYTES,
        requireStableIdentity: true,
        trace: this.ports.traceContext,
      });
      if (read.stableIdentityVerified !== true) return null;
      bytes = read.content;
    } catch {
      return null;
    }
    if (bytes.byteLength === 0 || bytes.byteLength > TASK_SHARE_MAX_ATTACHMENT_BYTES) return null;
    if (expectedSize !== undefined && bytes.byteLength !== expectedSize) return null;
    if (
      expectedDigest &&
      createHash("sha256").update(bytes).digest("hex") !== expectedDigest
    ) {
      return null;
    }
    try {
      const written = await this.ports.artifactStore.writeToolResultArtifact({
        content: `data:${part.mime || "application/octet-stream"};base64,${Buffer.from(bytes).toString("base64")}`,
        contentType: "text/plain",
        retention: "session",
        sessionId: this.ports.sessionId,
        toolCallId: `task-share-recovery-${part.id}`,
        toolName: "task-share:recovery",
        trace: this.ports.traceContext,
      });
      if (!storedTaskShareRef(written.uri, this.ports.sessionId)) return null;
      const copy: RecoveredCopy = {
        ref: written.uri,
        mime: part.mime || "application/octet-stream",
        bytes: bytes.byteLength,
      };
      this.recovered.set(key, copy);
      return copy;
    } catch {
      return null;
    }
  }
}

export function createTaskShareAttachmentRecovery(
  ports: TaskShareAttachmentRecoveryPorts,
): TaskShareAttachmentRecovery {
  return new TaskShareAttachmentRecovery(ports);
}
