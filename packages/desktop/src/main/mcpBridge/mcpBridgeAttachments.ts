// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Main-owned private attachment staging directory for `orvlet mcp serve` (specs/mcp-server-mode.md,
// WS-2A): validates file names, MIME types, size bounds, strict per-session ownership, non-symlink
// mode-0600 files, TTL sweep, and atomic discard/claim transitions. Electron-free.
import { randomBytes, randomUUID } from "node:crypto";
import { chmod, lstat, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  MCP_BRIDGE_ATTACHMENT_INLINE_MAX_BYTES,
  MCP_BRIDGE_ATTACHMENT_MAX_BYTES,
  MCP_BRIDGE_ATTACHMENT_PENDING_TTL_MS,
  MCP_BRIDGE_MAX_ATTACHMENTS_PER_SEND,
  MCP_BRIDGE_MAX_ATTACHMENTS_TOTAL_BYTES,
  inferAttachmentKind,
  mcpBridgeError,
  normalizeAttachmentMimeType,
  sanitizeAttachmentFileName,
  type McpBridgeAttachmentKind,
  type McpBridgeParams,
  type McpBridgeResolvedAttachment,
  type McpBridgeResult,
} from "@orvlet/shared/mcp-bridge";
import { ensurePrivateDir } from "./mcpBridgeFiles.js";
import { McpBridgeRequestError } from "./mcpBridgeServer.js";

const MAX_PENDING_PER_OWNER = 32;
const MAX_PENDING_TOTAL = 128;
const CLAIMED_RETENTION_MS = 24 * 60 * 60 * 1000;
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/u;

interface StagedAttachmentRecord {
  attachmentId: string;
  ownerId: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  type: McpBridgeAttachmentKind;
  dirPath: string;
  dataPath: string;
  metaPath: string;
  state: "pending" | "sending" | "claimed";
  createdAt: number;
  expiresAt: number;
  claimedAt?: number;
}

function fail(code: Parameters<typeof mcpBridgeError>[0], message: string): never {
  throw new McpBridgeRequestError(mcpBridgeError(code, message));
}

function currentUid(): number | undefined {
  return typeof process.getuid === "function" ? process.getuid() : undefined;
}

function decodeStrictBase64(encoded: string): Buffer {
  const compact = encoded.replace(/\s+/gu, "");
  if (compact.length === 0 || compact.length % 4 !== 0 || !BASE64_PATTERN.test(compact)) {
    fail("invalid_params", "contentBase64 is not valid base64.");
  }
  const buffer = Buffer.from(compact, "base64");
  if (buffer.byteLength > MCP_BRIDGE_ATTACHMENT_INLINE_MAX_BYTES) {
    fail("invalid_params", "Inline contentBase64 exceeds the 512 KiB limit.");
  }
  return buffer;
}

async function writePrivateFileAtomic(path: string, data: Buffer | string): Promise<void> {
  const temporary = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await writeFile(temporary, data, { mode: 0o600, flag: "wx" });
    await chmod(temporary, 0o600);
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

export class McpBridgeAttachmentStore {
  private readonly records = new Map<string, StagedAttachmentRecord>();

  constructor(
    private readonly root: string,
    private readonly now: () => number = Date.now,
    private readonly pendingTtlMs: number = MCP_BRIDGE_ATTACHMENT_PENDING_TTL_MS,
  ) {}

  async prepareUpload(
    params: McpBridgeParams<"attachments.prepareUpload">,
  ): Promise<McpBridgeResult<"attachments.prepareUpload">> {
    await this.sweepExpired();
    const name = sanitizeAttachmentFileName(params.name);
    if (!name) fail("invalid_params", "Invalid attachment file name.");
    const mimeType = normalizeAttachmentMimeType(params.mimeType);
    if (!mimeType) fail("invalid_params", "Unsupported or invalid attachment MIME type.");
    const type = params.type ?? inferAttachmentKind(mimeType);
    if (type === "image" && !mimeType.startsWith("image/")) {
      fail("invalid_params", 'Attachment type "image" requires an image/* MIME type.');
    }
    let pendingForOwner = 0;
    let pendingTotal = 0;
    for (const record of this.records.values()) {
      if (record.state !== "pending") continue;
      pendingTotal += 1;
      if (record.ownerId === params.ownerId) pendingForOwner += 1;
    }
    if (pendingForOwner >= MAX_PENDING_PER_OWNER) {
      fail("busy", `Too many pending staged attachments for this session (max ${MAX_PENDING_PER_OWNER}). Discard unused uploads first.`);
    }
    if (pendingTotal >= MAX_PENDING_TOTAL) {
      fail("busy", `Too many pending staged attachments in Orvlet (max ${MAX_PENDING_TOTAL}). Try again after pending uploads are sent or discarded.`);
    }
    let inlineBytes: Buffer | null = null;
    if (params.contentBase64 !== undefined) {
      inlineBytes = decodeStrictBase64(params.contentBase64);
      if (inlineBytes.byteLength !== params.sizeBytes) {
        fail("invalid_params", "Decoded contentBase64 byte length does not match sizeBytes.");
      }
    }
    await ensurePrivateDir(this.root);
    const attachmentId = randomUUID();
    const dirPath = join(this.root, attachmentId);
    const dataPath = join(dirPath, "data.bin");
    const metaPath = join(dirPath, "meta.json");
    const createdAt = this.now();
    const expiresAt = createdAt + this.pendingTtlMs;
    await ensurePrivateDir(dirPath);
    try {
      await writePrivateFileAtomic(dataPath, inlineBytes ?? Buffer.alloc(0));
      await writePrivateFileAtomic(
        metaPath,
        `${JSON.stringify({ attachmentId, name, mimeType, sizeBytes: params.sizeBytes, type, createdAt, expiresAt })}\n`,
      );
    } catch (error) {
      await rm(dirPath, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
    this.records.set(attachmentId, {
      attachmentId,
      ownerId: params.ownerId,
      name,
      mimeType,
      sizeBytes: params.sizeBytes,
      type,
      dirPath,
      dataPath,
      metaPath,
      state: "pending",
      createdAt,
      expiresAt,
    });
    return {
      attachmentId,
      uploadPath: dataPath,
      name,
      mimeType,
      sizeBytes: params.sizeBytes,
      type,
      expiresAt,
      uploaded: inlineBytes !== null,
    };
  }

  async discard(
    params: McpBridgeParams<"attachments.discard">,
  ): Promise<McpBridgeResult<"attachments.discard">> {
    await this.sweepExpired();
    const record = this.records.get(params.attachmentId);
    if (!record) fail("not_found", "Pending attachment was not found.");
    if (record.ownerId !== params.ownerId) {
      fail("refused", "Only the caller that prepared a pending upload can discard it.");
    }
    if (record.state !== "pending") {
      fail("refused", "Sent or in-flight attachments cannot be discarded.");
    }
    this.records.delete(record.attachmentId);
    await rm(record.dirPath, { recursive: true, force: true });
    return { attachmentId: record.attachmentId, discarded: true };
  }

  async validateForSend(
    refs: McpBridgeParams<"tasks.sendAttachments">["attachments"],
    ownerId: string,
  ): Promise<McpBridgeResolvedAttachment[]> {
    await this.sweepExpired();
    if (refs.length === 0 || refs.length > MCP_BRIDGE_MAX_ATTACHMENTS_PER_SEND) {
      fail("invalid_params", `Pass between 1 and ${MCP_BRIDGE_MAX_ATTACHMENTS_PER_SEND} attachments.`);
    }
    const uid = currentUid();
    const resolved: McpBridgeResolvedAttachment[] = [];
    const seen = new Set<string>();
    let totalBytes = 0;
    const now = this.now();
    for (const ref of refs) {
      if (seen.has(ref.attachmentId)) fail("invalid_params", `Duplicate attachmentId: ${ref.attachmentId}`);
      seen.add(ref.attachmentId);
      const record = this.records.get(ref.attachmentId);
      if (!record) fail("not_found", `Pending attachment ${ref.attachmentId} was not found or has expired.`);
      if (record.ownerId !== ownerId) {
        fail("refused", "Only the caller that prepared a pending upload can send it.");
      }
      if (record.state !== "pending") {
        fail("refused", `Attachment ${ref.attachmentId} has already been sent or is in flight.`);
      }
      if (now > record.expiresAt) {
        this.records.delete(record.attachmentId);
        await rm(record.dirPath, { recursive: true, force: true }).catch(() => undefined);
        fail("refused", `Pending attachment ${ref.attachmentId} has expired.`);
      }
      if (ref.name !== undefined && sanitizeAttachmentFileName(ref.name) !== record.name) {
        fail("invalid_params", `Attachment ${ref.attachmentId} name does not match the prepared upload.`);
      }
      if (ref.mimeType !== undefined && normalizeAttachmentMimeType(ref.mimeType) !== record.mimeType) {
        fail("invalid_params", `Attachment ${ref.attachmentId} MIME type does not match the prepared upload.`);
      }
      let info;
      try {
        info = await lstat(record.dataPath);
      } catch {
        fail("not_found", `Staged file for attachment ${ref.attachmentId} is missing.`);
      }
      if (!info.isFile() || info.isSymbolicLink()) {
        fail("refused", `Staged attachment ${ref.attachmentId} is not a regular file.`);
      }
      if (uid !== undefined && info.uid !== uid) {
        fail("refused", `Staged attachment ${ref.attachmentId} does not belong to the current user.`);
      }
      if ((info.mode & 0o077) !== 0) {
        fail("refused", `Staged attachment ${ref.attachmentId} permissions must be owner-only (0600).`);
      }
      if (info.size < 1 || info.size > MCP_BRIDGE_ATTACHMENT_MAX_BYTES || info.size !== record.sizeBytes) {
        fail(
          "invalid_params",
          `Staged attachment ${ref.attachmentId} size on disk (${info.size} bytes) does not match declared sizeBytes (${record.sizeBytes}).`,
        );
      }
      totalBytes += info.size;
      if (totalBytes > MCP_BRIDGE_MAX_ATTACHMENTS_TOTAL_BYTES) {
        fail("invalid_params", "Combined attachment size exceeds the 64 MiB limit.");
      }
      resolved.push({
        attachmentId: record.attachmentId,
        path: record.dataPath,
        fileName: record.name,
        mime: record.mimeType,
        bytes: record.sizeBytes,
      });
    }
    return resolved;
  }

  /** Atomically transitions pending records to `sending` so two concurrent sends cannot double-claim. */
  beginSendClaim(attachmentIds: readonly string[], ownerId: string): void {
    const targets: StagedAttachmentRecord[] = [];
    for (const id of attachmentIds) {
      const record = this.records.get(id);
      if (!record || record.ownerId !== ownerId || record.state !== "pending") {
        fail("refused", `Attachment ${id} is no longer pending.`);
      }
      targets.push(record);
    }
    for (const record of targets) record.state = "sending";
  }

  finalizeSendClaim(attachmentIds: readonly string[]): void {
    const now = this.now();
    for (const id of attachmentIds) {
      const record = this.records.get(id);
      if (record && record.state === "sending") {
        record.state = "claimed";
        record.claimedAt = now;
      }
    }
  }

  releaseSendClaim(attachmentIds: readonly string[]): void {
    for (const id of attachmentIds) {
      const record = this.records.get(id);
      if (record && record.state === "sending") {
        record.state = "pending";
      }
    }
  }

  /** Sweeps expired pending uploads and old claimed records beyond retention. */
  async sweepExpired(): Promise<number> {
    const now = this.now();
    let removed = 0;
    for (const [id, record] of [...this.records.entries()]) {
      const expiredPending = record.state === "pending" && now > record.expiresAt;
      const expiredClaimed =
        record.state === "claimed" && record.claimedAt !== undefined && now - record.claimedAt > CLAIMED_RETENTION_MS;
      if (!expiredPending && !expiredClaimed) continue;
      this.records.delete(id);
      await rm(record.dirPath, { recursive: true, force: true }).catch(() => undefined);
      removed += 1;
    }
    return removed;
  }

  /** Removes all unclaimed pending staging directories when the bridge stops or quits. */
  async cleanupPending(): Promise<void> {
    for (const [id, record] of [...this.records.entries()]) {
      if (record.state !== "pending") continue;
      this.records.delete(id);
      await rm(record.dirPath, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
