import { createDecipheriv, createHash } from "node:crypto";
import type { PromptArtifactRangeRequest, PromptArtifactRangeResult } from "@orvlet/contracts";
import { STORAGE_FILE_MAGIC, STORAGE_FILE_AAD, EncryptedStorageLockedError } from "@orvlet/shared/storage-encryption";
import { storageKeyForArtifactRange } from "./session-store/content-cipher.js";
import { withStoredArtifactFile } from "./stored-artifact-read.js";

/** Bounded scan, including authenticated sealed files. Only the requested decoded range is retained. */
export async function readPromptArtifactRange(root: string, directory: string, name: string,
  request: PromptArtifactRangeRequest, fallbackMime: string): Promise<PromptArtifactRangeResult> {
  if (!Number.isSafeInteger(request.offset) || request.offset < 0 || !Number.isSafeInteger(request.limit) || request.limit < 1 || request.limit > 512 * 1024) throw new Error("Invalid attachment range.");
  return withStoredArtifactFile(root, directory, name, async (file, stat) => {
    const binding = createHash("sha256").update(JSON.stringify([request.uri, stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs])).digest("hex");
    if (request.binding && request.binding !== binding) throw new Error("Stored attachment changed.");
    const header = Buffer.alloc(44);
    const head = await file.read(header, 0, header.length, 0);
    const sealed = head.bytesRead >= 8 && header.subarray(0, 8).equals(STORAGE_FILE_MAGIC);
    let decipher: ReturnType<typeof createDecipheriv> | undefined;
    if (sealed) {
      if (head.bytesRead !== 44) throw new EncryptedStorageLockedError();
      const key = await storageKeyForArtifactRange(header.subarray(8, 16).toString("hex"));
      if (!key) throw new EncryptedStorageLockedError();
      const gcm = createDecipheriv("aes-256-gcm", key.key, header.subarray(16, 28));
      gcm.setAAD(Buffer.from(STORAGE_FILE_AAD)); gcm.setAuthTag(header.subarray(28, 44)); decipher = gcm;
    }
    const selected = Buffer.alloc(request.limit);
    let written = 0; let totalBytes = 0; let prefix = Buffer.alloc(0); let mode: "pending" | "base64" | "raw" = "pending";
    let carry = ""; let mediaType = fallbackMime; let paddingSeen = false;
    const consume = (bytes: Buffer) => {
      const from = Math.max(0, request.offset - totalBytes);
      const to = Math.min(bytes.length, request.offset + request.limit - totalBytes);
      if (to > from) { bytes.copy(selected, written, from, to); written += to - from; }
      totalBytes += bytes.length;
    };
    const feed = (bytes: Buffer) => {
      if (mode === "pending") {
        prefix = Buffer.concat([prefix, bytes]);
        if (prefix.length < 5) return;
        if (prefix.subarray(0, 5).toString() !== "data:") { mode = "raw"; consume(prefix); prefix = Buffer.alloc(0); return; }
        const comma = prefix.indexOf(44);
        if (comma < 0) { if (prefix.length > 1024) throw new Error("Invalid stored attachment header."); return; }
        const match = /^data:([^;,]+);base64$/u.exec(prefix.subarray(0, comma).toString());
        if (!match || comma > 1024) throw new Error("Invalid stored attachment encoding.");
        mediaType = match[1]!; mode = "base64"; bytes = prefix.subarray(comma + 1); prefix = Buffer.alloc(0);
      }
      if (mode === "raw") { consume(bytes); return; }
      if (paddingSeen && bytes.length) throw new Error("Invalid trailing attachment data.");
      const text = carry + bytes.toString("latin1");
      if (!/^[A-Za-z0-9+/]*={0,2}$/u.test(text)) throw new Error("Invalid stored base64.");
      const length = text.length - text.length % 4;
      const ready = text.slice(0, length); carry = text.slice(length);
      if (ready.includes("=")) paddingSeen = true;
      consume(Buffer.from(ready, "base64"));
    };
    const buffer = Buffer.alloc(64 * 1024);
    let position = sealed ? 44 : 0;
    while (position < stat.size) {
      const chunk = await file.read(buffer, 0, Math.min(buffer.length, stat.size - position), position);
      if (!chunk.bytesRead) throw new Error("Stored attachment truncated.");
      position += chunk.bytesRead;
      const bytes = buffer.subarray(0, chunk.bytesRead);
      feed(decipher ? decipher.update(bytes) : bytes);
    }
    // GCM final verifies the entire file before selected bytes can leave the owner.
    if (decipher) feed(decipher.final());
    if (mode === "pending") consume(prefix);
    if (carry || request.offset > totalBytes) throw new Error("Invalid stored attachment range.");
    return { bytes: selected.subarray(0, written), totalBytes, mediaType, binding };
  });
}
