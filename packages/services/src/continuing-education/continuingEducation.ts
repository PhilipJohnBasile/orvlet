// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Continuing-education activity records (specs/continuing-education-records.md, row 1525). The
// Local Host owns the records of the person on this Mac; the window reads and changes them only
// through this contract. Credits come only from a provider receipt verified against the pinned key.
import { ServiceChannels } from "@orvlet/shared";
import type {
  ContinuingEducationHandoffPayload,
  ContinuingEducationRecord,
} from "@orvlet/shared/continuing-education-records";
import { createServiceDescriptor } from "../descriptors.js";

export interface ContinuingEducationProviderView {
  id: string;
  name: string;
  adapter: string;
  /** For example "Local test provider (not accredited, credits are not real)". */
  adapterLabel: string;
  baseUrl: string;
  accredited: false;
  testOnly: boolean;
  /** Short fingerprint of the pinned signing key. */
  keyFingerprint: string;
  addedAt: string;
}

export interface ContinuingEducationRecordView {
  record: ContinuingEducationRecord;
  creditStatus: "none" | "active" | "expired" | "revoked";
  /** Patient-identifier kinds found in the question or activity (they block submission). */
  textFlags: string[];
  providerName: string | null;
  testOnlyProvider: boolean;
}

export interface ContinuingEducationStateView {
  records: ContinuingEducationRecordView[];
  providers: ContinuingEducationProviderView[];
  adapters: Array<{ kind: string; label: string; testOnly: boolean }>;
  now: string;
}

export interface ContinuingEducationEvidenceInput {
  /** Omit to add a new item. */
  id?: string;
  label: string;
  note?: string;
  sourceRevision: string;
  approvedForSubmission: boolean;
  containsPatientInformation: boolean;
}

export interface ContinuingEducationSendResult {
  record: ContinuingEducationRecordView;
  outcome: "submitted" | "pending" | "rejected";
  message: string;
}

export interface ContinuingEducationRefreshResult {
  record: ContinuingEducationRecordView;
  outcome: "unchanged" | "confirmed" | "rejected" | "revoked" | "unreachable" | "refused";
  message: string;
}

export interface IContinuingEducationService {
  getState(): Promise<ContinuingEducationStateView>;
  /** A local record; no account, no network. */
  createRecord(params: { question: string; learningActivity: string }): Promise<ContinuingEducationRecordView>;
  editRecord(params: { recordId: string; question?: string; learningActivity?: string }): Promise<ContinuingEducationRecordView>;
  /** Adds or replaces one evidence item of a draft or rejected record. */
  saveEvidence(params: { recordId: string; evidence: ContinuingEducationEvidenceInput }): Promise<{ record: ContinuingEducationRecordView; flags: string[] }>;
  /** The export document with only the chosen evidence (never patient information). The window saves it. */
  exportRecord(params: { recordId: string; evidenceIds: string[] }): Promise<{ fileName: string; text: string; omittedEvidenceCount: number }>;
  /** Pins a provider's key. Only the local test provider adapter exists. */
  addProvider(params: { baseUrl: string }): Promise<ContinuingEducationProviderView>;
  /** The exact payload the person reviews before sending. */
  previewSubmission(params: { recordId: string; providerId: string }): Promise<{ payload: ContinuingEducationHandoffPayload }>;
  /** Sends the reviewed payload once; refused when the record changed since the review. */
  submit(params: { recordId: string; providerId: string; reviewedDigest: string }): Promise<ContinuingEducationSendResult>;
  /** Sends a queued submission again with the same dedupe key. */
  retryPending(params: { recordId: string }): Promise<ContinuingEducationSendResult>;
  cancelPending(params: { recordId: string }): Promise<ContinuingEducationRecordView>;
  /** Asks the provider once for the submission's status, receipt or revocation. */
  refreshStatus(params: { recordId: string }): Promise<ContinuingEducationRefreshResult>;
}

export const IContinuingEducationService = createServiceDescriptor<IContinuingEducationService>(ServiceChannels.ContinuingEducation);
