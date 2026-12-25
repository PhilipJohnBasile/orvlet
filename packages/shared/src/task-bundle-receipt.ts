// Canonical, runtime-validated signed task export receipt. No process or credential ownership.
import { z } from "zod";
import { orvletWorkspaceRefSchema } from "./orvlet-protocol-legacy-types.js";
import type { TaskBundle } from "./task-bundle.js";

export const TASK_BUNDLE_RECEIPT_MAX_AUDIT_ENTRIES = 128;
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const keyId = z.string().regex(/^[a-f0-9]{16}$/u);
const ed25519Signature = /^[A-Za-z0-9+/]{86}==$/u;
// ASN.1 DER ECDSA P-256 (8 to 72 bytes), base64.
const p256Signature = /^(?=.{12,96}$)(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;
/** An audit entry signature: Ed25519 (software key) or ECDSA P-256 (Secure Enclave key). */
const signature = z.string().refine((value) => ed25519Signature.test(value) || p256Signature.test(value), "Invalid signature");
export const taskBundleReceiptSchema = z.strictObject({
  version: z.literal(1),
  /** `ecdsa-p256-sha256`: Secure Enclave key, signed over SHA-256 of SHA-256 of the payload. */
  algorithm: z.enum(["ed25519", "ecdsa-p256-sha256"]),
  keyId,
  sessionHash: digest,
  transcriptDiffHash: digest,
  auditExcerpt: z
    .array(z.strictObject({ seq: z.number().int().positive(), hash: digest, keyId, signature }))
    .min(1)
    .max(TASK_BUNDLE_RECEIPT_MAX_AUDIT_ENTRIES)
    .refine(
      (items) => items.every((item, i) => i === 0 || item.seq > items[i - 1]!.seq),
      "Audit excerpt must be ordered without duplicates",
    ),
  signature,
}).superRefine((receipt, context) => {
  const pattern = receipt.algorithm === "ed25519" ? ed25519Signature : p256Signature;
  if (!pattern.test(receipt.signature)) {
    context.addIssue({ code: "custom", path: ["signature"], message: "The signature does not fit the receipt algorithm" });
  }
});
export type TaskBundleReceipt = z.infer<typeof taskBundleReceiptSchema>;
export const taskBundleReceiptParamsSchema = z.strictObject({
  workspace: orvletWorkspaceRefSchema,
  sessionId: z.string().min(1).max(500),
  transcriptDiffHash: digest,
});
export type TaskBundleReceiptParams = z.infer<typeof taskBundleReceiptParamsSchema>;

export function taskBundleReceiptPayload(
  receipt: Omit<TaskBundleReceipt, "signature">,
): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify([
      "orvlet-task-receipt",
      receipt.version,
      receipt.algorithm,
      receipt.keyId,
      receipt.sessionHash,
      receipt.transcriptDiffHash,
      receipt.auditExcerpt.map((entry) => [entry.seq, entry.hash, entry.keyId, entry.signature]),
    ]),
  );
}

export async function taskBundleTranscriptDiffHash(
  bundle: Pick<TaskBundle, "entries" | "fileChanges">,
): Promise<string> {
  const entries = bundle.entries.map((entry) => {
    switch (entry.kind) {
      case "user":
      case "assistant":
        return [entry.kind, entry.text, entry.at ?? null];
      case "tool":
        return [
          entry.kind,
          entry.name,
          entry.subject,
          entry.status,
          entry.at ?? null,
          entry.file
            ? [
                entry.file.path,
                entry.file.change,
                entry.file.additions ?? null,
                entry.file.deletions ?? null,
              ]
            : null,
        ];
      case "subagent":
        return [entry.kind, entry.subagentType, entry.status, entry.text, entry.at ?? null];
    }
  });
  const data = new TextEncoder().encode(
    JSON.stringify([
      "orvlet-task-transcript-diff",
      1,
      entries,
      bundle.fileChanges.map((file) => [file.path, file.additions, file.deletions, file.toolCalls]),
    ]),
  );
  const bytes = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", data));
  return Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
}
