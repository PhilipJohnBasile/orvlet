// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

// Row 1525 (specs/continuing-education-records.md): local continuing-education activity records.
// This module is the pure domain model: states, validation, deterministic local export, reviewed
// handoff payloads, dedupe and reconciliation of authoritative provider receipts. It performs no
// I/O and no network access. A model output, a completed chat or an evaluation score never sets a
// credit amount; only a receipt from a registered provider with its own receipt identity can.

import { z } from "zod";

export const CE_RECORD_STATES = ["draft", "pending", "submitted", "confirmed", "rejected", "revoked"] as const;
export type ContinuingEducationRecordState = (typeof CE_RECORD_STATES)[number];

const isoTime = z.string().refine((value) => !Number.isNaN(Date.parse(value)), "Invalid timestamp.");

export const continuingEducationEvidenceSchema = z.object({
  id: z.string().min(1).max(200),
  label: z.string().min(1).max(500),
  // The evidence text itself (optional). Exported and submitted only when selected and free of
  // patient information.
  note: z.string().max(8000).optional(),
  // Source revision (for example a git commit or document revision) the evidence was taken from.
  sourceRevision: z.string().min(1).max(200),
  // Set only by an explicit user approval in the reviewed payload step.
  approvedForSubmission: z.boolean(),
  // Patient or other third-party health information. Excluded from any external payload unless
  // separately authorized (authorizedForExternalSubmission).
  containsPatientInformation: z.boolean(),
  authorizedForExternalSubmission: z.boolean(),
});
export type ContinuingEducationEvidence = z.infer<typeof continuingEducationEvidenceSchema>;

export const continuingEducationProviderSchema = z.object({
  // Stable identity of a provider that is genuinely supported and was selected by the user.
  id: z.string().min(1).max(200),
  name: z.string().min(1).max(200),
  // Only providers flagged as supported may receive a submission.
  supported: z.boolean(),
  // Whether the provider has published a receipt endpoint that can confirm credits.
  issuesAuthoritativeReceipts: z.boolean(),
  // Orvlet never marks a provider accredited; a test provider says so on every surface.
  accredited: z.literal(false).optional(),
  testOnly: z.boolean().optional(),
});
export type ContinuingEducationProvider = z.infer<typeof continuingEducationProviderSchema>;

export const CE_SUBMISSION_STATUSES = ["pending", "acknowledged", "rejected", "confirmed", "revoked", "cancelled"] as const;
export type ContinuingEducationSubmissionStatus = (typeof CE_SUBMISSION_STATUSES)[number];

const handoffPayloadSchema = z.object({
  recordId: z.string().min(1),
  providerId: z.string().min(1),
  question: z.string(),
  learningActivity: z.string(),
  evidence: z.array(z.object({ id: z.string(), label: z.string(), sourceRevision: z.string(), note: z.string().optional() })),
  digest: z.string().min(1),
  dedupeKey: z.string().min(1),
});

const submissionSchema = z.object({
  dedupeKey: z.string().min(1),
  providerId: z.string().min(1),
  submittedAt: isoTime,
  payloadDigest: z.string().min(1),
  receiptId: z.string().min(1).nullable(),
  // Fields below were added with the Local Host store; older entries default to an acknowledged
  // submission without a frozen payload.
  status: z.enum(CE_SUBMISSION_STATUSES).default("acknowledged"),
  payload: handoffPayloadSchema.nullable().default(null),
  providerSubmissionId: z.string().min(1).nullable().default(null),
  lastAttemptAt: isoTime.nullable().default(null),
  lastError: z.string().max(1000).nullable().default(null),
  rejectionReason: z.string().max(1000).nullable().default(null),
});
export type ContinuingEducationSubmission = z.infer<typeof submissionSchema>;

export const continuingEducationRecordSchema = z.object({
  id: z.string().min(1).max(200),
  question: z.string().min(1).max(4000),
  learningActivity: z.string().min(1).max(4000),
  createdAt: isoTime,
  updatedAt: isoTime,
  state: z.enum(CE_RECORD_STATES),
  evidence: z.array(continuingEducationEvidenceSchema).max(500),
  provider: continuingEducationProviderSchema.nullable(),
  // Submissions are immutable history entries. Each submission has a dedupe key.
  submissions: z.array(submissionSchema),
  history: z.array(
    z.object({
      at: isoTime,
      from: z.enum(CE_RECORD_STATES).nullable(),
      to: z.enum(CE_RECORD_STATES),
      reason: z.string().max(1000),
    }),
  ),
  credit: z
    .object({
      amount: z.number().nonnegative(),
      unit: z.string().min(1).max(50),
      receiptId: z.string().min(1),
      providerId: z.string().min(1),
      expiresAt: isoTime.nullable(),
      confirmedAt: isoTime,
      revokedAt: isoTime.nullable(),
    })
    .nullable(),
});
export type ContinuingEducationRecord = z.infer<typeof continuingEducationRecordSchema>;


export class ContinuingEducationError extends Error {
  constructor(
    readonly code:
      | "invalid_record"
      | "invalid_transition"
      | "provider_unsupported"
      | "evidence_not_approved"
      | "patient_information_excluded"
      | "receipt_not_authoritative"
      | "receipt_provider_mismatch"
      | "duplicate_receipt"
      | "stale_review"
      | "record_locked"
      | "not_found",
    message: string,
  ) {
    super(message);
    this.name = "ContinuingEducationError";
  }
}

const ALLOWED_TRANSITIONS: Record<ContinuingEducationRecordState, readonly ContinuingEducationRecordState[]> = {
  draft: ["pending", "submitted", "revoked"],
  // A queued submission is acknowledged, refused by the provider, or cancelled by the person.
  pending: ["submitted", "rejected", "draft"],
  submitted: ["confirmed", "rejected", "revoked"],
  confirmed: ["revoked"],
  rejected: ["pending", "submitted", "revoked"],
  revoked: [],
};

/** Records whose content can still change; everything else keeps what was sent. */
export function isEditableRecord(record: ContinuingEducationRecord): boolean {
  return record.state === "draft" || record.state === "rejected";
}

export function createContinuingEducationRecord(input: {
  id: string;
  question: string;
  learningActivity: string;
  now: string;
  evidence?: ContinuingEducationEvidence[];
}): ContinuingEducationRecord {
  return parseRecord({
    id: input.id,
    question: input.question,
    learningActivity: input.learningActivity,
    createdAt: input.now,
    updatedAt: input.now,
    state: "draft",
    evidence: input.evidence ?? [],
    provider: null,
    submissions: [],
    history: [{ at: input.now, from: null, to: "draft", reason: "Created locally." }],
    credit: null,
  });
}

export function parseRecord(value: unknown): ContinuingEducationRecord {
  const parsed = continuingEducationRecordSchema.safeParse(value);
  if (!parsed.success) {
    throw new ContinuingEducationError("invalid_record", `Invalid continuing-education record: ${parsed.error.issues[0]?.message ?? "unknown"}`);
  }
  return parsed.data;
}

// Appends a state transition. History is never rewritten; the previous entries are kept.
export function transitionRecord(
  record: ContinuingEducationRecord,
  to: ContinuingEducationRecordState,
  input: { now: string; reason: string },
): ContinuingEducationRecord {
  if (!ALLOWED_TRANSITIONS[record.state].includes(to)) {
    throw new ContinuingEducationError("invalid_transition", `Cannot move a ${record.state} record to ${to}.`);
  }
  return {
    ...record,
    state: to,
    updatedAt: input.now,
    history: [...record.history, { at: input.now, from: record.state, to, reason: input.reason }],
  };
}

/** Edits the question, activity or evidence of a draft or rejected record. */
export function editRecord(
  record: ContinuingEducationRecord,
  change: { question?: string; learningActivity?: string; evidence?: ContinuingEducationEvidence[] },
  now: string,
): ContinuingEducationRecord {
  if (!isEditableRecord(record)) {
    throw new ContinuingEducationError("record_locked", `A ${record.state} record keeps the evidence that was sent; it cannot be edited.`);
  }
  return parseRecord({
    ...record,
    ...(change.question !== undefined ? { question: change.question } : {}),
    ...(change.learningActivity !== undefined ? { learningActivity: change.learningActivity } : {}),
    ...(change.evidence !== undefined ? { evidence: change.evidence } : {}),
    updatedAt: now,
  });
}

// Patterns that suggest patient or other third-party identifying information. A match marks the
// evidence as containing patient information; it is a guard, not a classifier, so a miss is
// possible and the person also marks evidence themselves.
const PATIENT_PATTERNS: ReadonlyArray<{ kind: string; pattern: RegExp }> = [
  { kind: "medical record number", pattern: /\b(?:MRN|medical record(?: number| no\.?)?)\s*[:#]?\s*[A-Z0-9-]{4,}/iu },
  { kind: "date of birth", pattern: /\b(?:DOB|date of birth|born)\s*[:#]?\s*\d{1,4}[-/.]\d{1,2}[-/.]\d{1,4}/iu },
  { kind: "patient name", pattern: /\b[Pp]atient(?:'s)?\s+(?:[Nn]ame\s*[:#]?\s*[A-Z][a-z]+|(?:Mr|Mrs|Ms|Miss)\.?\s+[A-Z][a-z]+)/u },
  { kind: "national identifier", pattern: /\b\d{3}-\d{2}-\d{4}\b/u },
  { kind: "phone number", pattern: /(?:\+\d{1,3}[\s-]?)?\(?\d{3}\)?[\s-]\d{3}[\s-]\d{4}\b/u },
  { kind: "email address", pattern: /\b[\w.+-]+@[\w-]+\.[\w.-]+\b/u },
];

export function findPatientIdentifiers(text: string): string[] {
  return PATIENT_PATTERNS.filter(({ pattern }) => pattern.test(text)).map(({ kind }) => kind);
}

/** Evidence that may leave this Mac: selected and free of patient information (or separately authorized). */
function isShareableEvidence(item: ContinuingEducationEvidence): boolean {
  return !item.containsPatientInformation || item.authorizedForExternalSubmission;
}

// Deterministic local export. It needs no account and contains only the evidence the person chose
// (by default the evidence selected for submission); patient information is never exported, and
// what was left out is listed by count, never by content.
export function exportContinuingEducationRecord(
  record: ContinuingEducationRecord,
  options: { evidenceIds?: readonly string[] } = {},
): {
  format: "orvlet.continuing-education.v1";
  record: Omit<ContinuingEducationRecord, "evidence"> & { evidence: ContinuingEducationEvidence[] };
  omittedEvidenceCount: number;
} {
  const chosen = (item: ContinuingEducationEvidence) => (options.evidenceIds ? options.evidenceIds.includes(item.id) : item.approvedForSubmission);
  const exported = record.evidence.filter((item) => chosen(item) && !item.containsPatientInformation);
  return {
    format: "orvlet.continuing-education.v1",
    record: { ...record, evidence: exported },
    omittedEvidenceCount: record.evidence.length - exported.length,
  };
}

export type ContinuingEducationHandoffPayload = {
  recordId: string;
  providerId: string;
  question: string;
  learningActivity: string;
  evidence: Array<Pick<ContinuingEducationEvidence, "id" | "label" | "sourceRevision" | "note">>;
  digest: string;
  dedupeKey: string;
};

// Builds the exact payload a person reviews before a submission. Refuses unsupported providers,
// records without selected evidence, and patient information that was not separately authorized.
// Unselected evidence never enters the payload.
export function buildHandoffPayload(
  record: ContinuingEducationRecord,
  provider: ContinuingEducationProvider,
): ContinuingEducationHandoffPayload {
  if (!provider.supported) {
    throw new ContinuingEducationError("provider_unsupported", `Provider ${provider.name} is not a supported provider.`);
  }
  if (!isEditableRecord(record)) {
    throw new ContinuingEducationError("invalid_transition", `A ${record.state} record cannot be submitted again.`);
  }
  const selected = record.evidence.filter((item) => item.approvedForSubmission);
  for (const item of selected) {
    if (!isShareableEvidence(item)) {
      throw new ContinuingEducationError(
        "patient_information_excluded",
        `Evidence ${item.id} contains patient information and is not authorized for external submission.`,
      );
    }
  }
  const flagged = [...findPatientIdentifiers(record.question), ...findPatientIdentifiers(record.learningActivity)];
  if (flagged.length > 0) {
    throw new ContinuingEducationError(
      "patient_information_excluded",
      `The question or activity looks like it contains patient information (${[...new Set(flagged)].join(", ")}). Edit it first.`,
    );
  }
  if (selected.length === 0) {
    throw new ContinuingEducationError("evidence_not_approved", "At least one evidence item must be selected for submission.");
  }
  const body = {
    recordId: record.id,
    providerId: provider.id,
    question: record.question,
    learningActivity: record.learningActivity,
    evidence: selected.map((item) => ({
      id: item.id,
      label: item.label,
      sourceRevision: item.sourceRevision,
      ...(item.note ? { note: item.note } : {}),
    })),
  };
  const digest = canonicalDigest(body);
  return { ...body, digest, dedupeKey: `${provider.id}:${record.id}:${digest}` };
}

// Records a submission. An identical payload to the same provider is a duplicate and is refused
// rather than silently re-sent (a cancelled queued submission does not count). `status: "pending"`
// queues it before the provider is contacted; the default records an acknowledged submission.
export function recordSubmission(
  record: ContinuingEducationRecord,
  payload: ContinuingEducationHandoffPayload,
  now: string,
  options: { provider?: ContinuingEducationProvider; status?: "pending" | "acknowledged"; providerSubmissionId?: string } = {},
): ContinuingEducationRecord {
  if (record.submissions.some((entry) => entry.dedupeKey === payload.dedupeKey && entry.status !== "cancelled")) {
    throw new ContinuingEducationError("duplicate_receipt", "This exact payload was already submitted to this provider.");
  }
  const status = options.status ?? "acknowledged";
  const provider = options.provider ?? { id: payload.providerId, name: record.provider?.name ?? payload.providerId, supported: true, issuesAuthoritativeReceipts: true };
  const withSubmission: ContinuingEducationRecord = {
    ...record,
    provider,
    submissions: [
      ...record.submissions,
      {
        dedupeKey: payload.dedupeKey,
        providerId: payload.providerId,
        submittedAt: now,
        payloadDigest: payload.digest,
        receiptId: null,
        status,
        payload,
        providerSubmissionId: options.providerSubmissionId ?? null,
        lastAttemptAt: status === "acknowledged" ? now : null,
        lastError: null,
        rejectionReason: null,
      },
    ],
  };
  return status === "pending"
    ? transitionRecord(withSubmission, "pending", { now, reason: "Reviewed payload queued for the provider." })
    : transitionRecord(withSubmission, "submitted", { now, reason: "Reviewed payload submitted to provider." });
}

// Only an authoritative receipt from the same registered provider confirms credits. Model output,
// chat completions and evaluation scores are not accepted here by construction: the input type
// has no field for them. The caller sets `authoritative: true` only after verifying the
// provider's signature.
export function confirmCreditFromReceipt(
  record: ContinuingEducationRecord,
  receipt: {
    receiptId: string;
    providerId: string;
    dedupeKey: string;
    payloadDigest?: string;
    creditAmount: number;
    creditUnit: string;
    expiresAt: string | null;
    authoritative: true;
    receivedAt: string;
  },
  provider: ContinuingEducationProvider,
): ContinuingEducationRecord {
  if (receipt.authoritative !== true || !provider.issuesAuthoritativeReceipts) {
    throw new ContinuingEducationError("receipt_not_authoritative", "Only an authoritative provider receipt can confirm credits.");
  }
  if (receipt.providerId !== provider.id || record.provider?.id !== provider.id) {
    throw new ContinuingEducationError("receipt_provider_mismatch", "The receipt does not belong to this record's provider.");
  }
  const submission = record.submissions.find((entry) => entry.dedupeKey === receipt.dedupeKey && entry.status !== "cancelled");
  if (!submission) {
    throw new ContinuingEducationError("receipt_provider_mismatch", "The receipt does not match a submission of this record.");
  }
  if (receipt.payloadDigest !== undefined && receipt.payloadDigest !== submission.payloadDigest) {
    throw new ContinuingEducationError("receipt_provider_mismatch", "The receipt is for a different payload than the one submitted.");
  }
  if (record.credit?.receiptId === receipt.receiptId) {
    throw new ContinuingEducationError("duplicate_receipt", "This receipt is already recorded.");
  }
  if (!Number.isFinite(receipt.creditAmount) || receipt.creditAmount < 0) {
    throw new ContinuingEducationError("receipt_not_authoritative", "The receipt has an invalid credit amount.");
  }
  const withReceipt: ContinuingEducationRecord = {
    ...record,
    submissions: record.submissions.map((entry) =>
      entry === submission ? { ...entry, receiptId: receipt.receiptId, status: "confirmed" as const } : entry,
    ),
    credit: {
      amount: receipt.creditAmount,
      unit: receipt.creditUnit,
      receiptId: receipt.receiptId,
      providerId: receipt.providerId,
      expiresAt: receipt.expiresAt,
      confirmedAt: receipt.receivedAt,
      revokedAt: null,
    },
  };
  return transitionRecord(withReceipt, "confirmed", { now: receipt.receivedAt, reason: `Authoritative receipt ${receipt.receiptId}.` });
}

// Reconciles expiry without rewriting history: the credit stays recorded with its expiry.
export function creditStatusAt(record: ContinuingEducationRecord, nowIso: string): "none" | "active" | "expired" | "revoked" {
  if (!record.credit) return "none";
  if (record.credit.revokedAt) return "revoked";
  if (record.credit.expiresAt && Date.parse(record.credit.expiresAt) <= Date.parse(nowIso)) return "expired";
  return "active";
}

// Revocation by the provider keeps the original credit and adds a revocation timestamp.
export function revokeCredit(record: ContinuingEducationRecord, revokedAt: string, reason: string): ContinuingEducationRecord {
  if (!record.credit) {
    throw new ContinuingEducationError("invalid_transition", "There is no credit to revoke.");
  }
  const receiptId = record.credit.receiptId;
  const withRevocation: ContinuingEducationRecord = {
    ...record,
    credit: { ...record.credit, revokedAt },
    submissions: record.submissions.map((entry) => (entry.receiptId === receiptId ? { ...entry, status: "revoked" as const } : entry)),
  };
  return transitionRecord(withRevocation, "revoked", { now: revokedAt, reason });
}

function canonicalDigest(value: unknown): string {
  const text = continuingEducationCanonicalJson(value);
  // FNV-1a 64-bit over the canonical JSON text: a stable local fingerprint, not a security hash.
  let hash = 0xcbf29ce484222325n;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= BigInt(text.charCodeAt(index));
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return `fnv1a64:${hash.toString(16).padStart(16, "0")}`;
}

/** Canonical JSON (sorted keys, no undefined): the text a provider signs. */
export function continuingEducationCanonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(continuingEducationCanonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${continuingEducationCanonicalJson(entry)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}
