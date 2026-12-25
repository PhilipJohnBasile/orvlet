// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

// Row 1525 (specs/continuing-education-records.md, "Providers" and "Authoritative receipts"): the
// Local Host store file of continuing-education records and the documents a provider sends
// (descriptor, submission answer, status, signed receipt and revocation), and the lifecycle of a
// queued submission (acknowledged, failed attempt, rejected, cancelled). Pure; no I/O.

import { z } from "zod";
import {
  ContinuingEducationError,
  continuingEducationRecordSchema,
  transitionRecord,
  type ContinuingEducationProvider,
  type ContinuingEducationRecord,
  type ContinuingEducationSubmission,
} from "./continuing-education-records.js";

const isoTime = z.string().refine((value) => !Number.isNaN(Date.parse(value)), "Invalid timestamp.");

export const CE_TEST_PROVIDER_PROTOCOL = "orvlet.ce-test-provider.v1";

export const continuingEducationStoredProviderSchema = z.object({
  id: z.string().min(1).max(200),
  name: z.string().min(1).max(200),
  /** The adapter kind that talks to this provider. */
  adapter: z.string().min(1).max(100),
  baseUrl: z.string().url().max(500),
  /** Ed25519 public key (base64 SPKI DER) pinned when the provider was added. */
  publicKey: z.string().min(1).max(2000),
  /** Never true: Orvlet does not claim accreditation for any provider. */
  accredited: z.literal(false),
  testOnly: z.boolean(),
  addedAt: isoTime,
});
export type ContinuingEducationStoredProvider = z.infer<typeof continuingEducationStoredProviderSchema>;

export const continuingEducationStoreSchema = z.object({
  version: z.literal(1),
  records: z.array(continuingEducationRecordSchema).max(5000),
  providers: z.array(continuingEducationStoredProviderSchema).max(50),
});
export type ContinuingEducationStore = z.infer<typeof continuingEducationStoreSchema>;

export function emptyContinuingEducationStore(): ContinuingEducationStore {
  return { version: 1, records: [], providers: [] };
}

/** The domain view of a stored provider: supported because it has an adapter and a pinned key. */
export function domainProvider(stored: ContinuingEducationStoredProvider): ContinuingEducationProvider {
  return { id: stored.id, name: stored.name, supported: true, issuesAuthoritativeReceipts: true, accredited: false, testOnly: stored.testOnly };
}

export const ceProviderDescriptorSchema = z.object({
  protocol: z.literal(CE_TEST_PROVIDER_PROTOCOL),
  id: z.string().min(1).max(200),
  name: z.string().min(1).max(200),
  publicKey: z.string().min(1).max(2000),
});

export const ceReceiptBodySchema = z.object({
  kind: z.literal("receipt"),
  receiptId: z.string().min(1).max(200),
  providerId: z.string().min(1).max(200),
  dedupeKey: z.string().min(1).max(1000),
  payloadDigest: z.string().min(1).max(200),
  creditAmount: z.number().nonnegative().finite(),
  creditUnit: z.string().min(1).max(50),
  expiresAt: isoTime.nullable(),
  issuedAt: isoTime,
});
export type CeReceiptBody = z.infer<typeof ceReceiptBodySchema>;

export const ceRevocationBodySchema = z.object({
  kind: z.literal("revocation"),
  receiptId: z.string().min(1).max(200),
  providerId: z.string().min(1).max(200),
  dedupeKey: z.string().min(1).max(1000),
  revokedAt: isoTime,
  reason: z.string().max(1000),
});
export type CeRevocationBody = z.infer<typeof ceRevocationBodySchema>;

export const ceSignedSchema = <T extends z.ZodTypeAny>(body: T) => z.object({ body, signature: z.string().min(1).max(500) });

export const ceProviderStatusSchema = z.object({
  submissionId: z.string().min(1).max(200),
  status: z.enum(["received", "rejected", "confirmed", "revoked"]),
  reason: z.string().max(1000).optional(),
  receipt: ceSignedSchema(ceReceiptBodySchema).optional(),
  revocation: ceSignedSchema(ceRevocationBodySchema).optional(),
});
export type CeProviderStatus = z.infer<typeof ceProviderStatusSchema>;

export const ceSubmitAnswerSchema = z.object({
  submissionId: z.string().min(1).max(200),
  status: z.literal("received"),
  duplicate: z.boolean().optional(),
});

// ---- Submission lifecycle (specs/continuing-education-records.md, "Submission state machine") ----

/** The submission a pending or submitted record is waiting on. */
export function openSubmission(record: ContinuingEducationRecord): ContinuingEducationSubmission | null {
  if (record.state !== "pending" && record.state !== "submitted") return null;
  const wanted = record.state === "pending" ? "pending" : "acknowledged";
  return [...record.submissions].reverse().find((entry) => entry.status === wanted) ?? null;
}

function updateSubmission(
  record: ContinuingEducationRecord,
  dedupeKey: string,
  change: Partial<ContinuingEducationSubmission>,
): ContinuingEducationRecord {
  let found = false;
  const submissions = record.submissions.map((entry) => {
    if (entry.dedupeKey !== dedupeKey || entry.status === "cancelled" || found) return entry;
    found = true;
    return { ...entry, ...change };
  });
  if (!found) throw new ContinuingEducationError("not_found", "The record has no such submission.");
  return { ...record, submissions };
}

/** The provider acknowledged the queued payload (also when it answered that it already had it). */
export function acknowledgeSubmission(record: ContinuingEducationRecord, dedupeKey: string, providerSubmissionId: string, now: string): ContinuingEducationRecord {
  if (openSubmission(record)?.dedupeKey !== dedupeKey || record.state !== "pending") {
    throw new ContinuingEducationError("invalid_transition", "This record is not waiting for that submission.");
  }
  const next = updateSubmission(record, dedupeKey, { status: "acknowledged", providerSubmissionId, lastAttemptAt: now, lastError: null });
  return transitionRecord(next, "submitted", { now, reason: `The provider acknowledged submission ${providerSubmissionId}.` });
}

/** A send attempt did not reach the provider; the submission stays queued. */
export function noteSubmissionAttemptFailed(record: ContinuingEducationRecord, dedupeKey: string, error: string, now: string): ContinuingEducationRecord {
  if (openSubmission(record)?.dedupeKey !== dedupeKey || record.state !== "pending") {
    throw new ContinuingEducationError("invalid_transition", "This record is not waiting for that submission.");
  }
  return { ...updateSubmission(record, dedupeKey, { lastAttemptAt: now, lastError: error.slice(0, 1000) }), updatedAt: now };
}

/** The provider refused the payload, either when it arrived or after review. */
export function rejectSubmission(record: ContinuingEducationRecord, dedupeKey: string, reason: string, now: string): ContinuingEducationRecord {
  if (openSubmission(record)?.dedupeKey !== dedupeKey) {
    throw new ContinuingEducationError("invalid_transition", "This record is not waiting for that submission.");
  }
  const next = updateSubmission(record, dedupeKey, { status: "rejected", rejectionReason: reason.slice(0, 1000), lastAttemptAt: now, lastError: null });
  return transitionRecord(next, "rejected", { now, reason: `The provider rejected the submission: ${reason.slice(0, 900)}` });
}

/** The person withdraws a queued submission before the provider acknowledged it. */
export function cancelPendingSubmission(record: ContinuingEducationRecord, now: string): ContinuingEducationRecord {
  const open = openSubmission(record);
  if (record.state !== "pending" || !open) {
    throw new ContinuingEducationError("invalid_transition", "Only a queued submission can be cancelled.");
  }
  const next = updateSubmission(record, open.dedupeKey, { status: "cancelled" });
  return transitionRecord(next, "draft", { now, reason: "The queued submission was cancelled on this Mac." });
}
