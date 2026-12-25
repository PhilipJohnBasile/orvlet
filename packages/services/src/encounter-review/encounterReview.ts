// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Clinician-reviewed encounter feedback (specs/encounter-review.md, row 1535). The window's Local Host
// owns the read-only FHIR connectors and the advisory reviews of its local projects. Nothing here
// writes to a record server, diagnoses, prescribes or orders; a clinician decides on every finding.
import { ServiceChannels } from "@orvlet/shared";
import type { DecisionAction, EncounterDecision, EncounterReviewFile, QuarantineReason, ReviewOutcome, ReviewStatus } from "@orvlet/shared/encounter-review";
import { createServiceDescriptor } from "../descriptors.js";

export interface EncounterProjectRef {
  workspacePath: string;
  workspaceIdentity?: string;
}

export type EncounterReviewRef = EncounterProjectRef & { reviewId: string };

export interface EncounterConnectorView {
  id: string;
  title: string;
  baseUrl: string;
  enabled: boolean;
  addedAt: number;
}

/** What the clinician selects from: the encounter and its notes, without note bodies. */
export interface EncounterSelectionView {
  connectorId: string;
  patient: { reference: string; display?: string; birthDate?: string };
  encounter: { reference: string; versionId: string; start?: string; end?: string; status?: string };
  notes: Array<{ reference: string; versionId: string; title: string; docStatus?: string; date?: string }>;
  /** Resources the server returned for this encounter that name another patient or encounter. */
  excluded: Array<{ reference: string; reason: string }>;
}

export interface EncounterGuidelineView {
  path: string;
  id: string;
  version: string;
  title: string;
  citation: string;
  checkpoints: Array<{ id: string; title: string; noteStatuses?: string[]; rules: number }>;
}

export interface EncounterReviewSummary {
  id: string;
  createdAt: number;
  patient: { reference: string; display?: string };
  encounter: { reference: string; start?: string };
  guideline: { id: string; version: string; checkpointTitle: string };
  status: ReviewStatus;
  quarantine?: QuarantineReason;
  outcome?: ReviewOutcome;
  concerns: number;
}

export interface EncounterReviewView {
  /** Evidence excerpts are withheld (null) while the connector is disabled or removed. */
  review: EncounterReviewFile;
  access: "enabled" | "revoked";
  /** Only for a complete review; never a safety verdict. */
  outcome?: ReviewOutcome;
  outcomeSentence?: string;
  /** The latest decision per finding id. */
  current: Record<string, EncounterDecision>;
  /** Whether decisions can be recorded now (complete, not quarantined, connector enabled). */
  actionable: boolean;
  notice: string;
}

export interface StartEncounterReviewInput extends EncounterProjectRef {
  connectorId: string;
  patientId: string;
  encounterId: string;
  /** `DocumentReference/<id>` or `Composition/<id>`, explicitly selected. */
  noteRefs: string[];
  /** A guideline JSON file inside the project (relative path). */
  guidelinePath: string;
  checkpointId: string;
}

export interface IEncounterReviewService {
  listConnectors(): Promise<EncounterConnectorView[]>;
  addConnector(input: { title: string; baseUrl: string }): Promise<EncounterConnectorView[]>;
  /** Disabling revokes access: running reviews stop and excerpts are withheld. */
  setConnectorEnabled(input: { connectorId: string; enabled: boolean }): Promise<EncounterConnectorView[]>;
  removeConnector(input: { connectorId: string }): Promise<EncounterConnectorView[]>;
  loadEncounter(input: { connectorId: string; patientId: string; encounterId: string }): Promise<EncounterSelectionView>;
  /** Reads a guideline file of the project: its identity and checkpoints, or why it is invalid. */
  describeGuideline(ref: EncounterProjectRef & { path: string }): Promise<EncounterGuidelineView>;
  listReviews(ref: EncounterProjectRef): Promise<{ reviews: EncounterReviewSummary[]; damaged: number }>;
  /** `waitMs` (at most 30 000) waits for a running review to settle. */
  getReview(ref: EncounterReviewRef & { waitMs?: number }): Promise<EncounterReviewView>;
  /** Returns at once; the review runs on the Host. */
  startReview(input: StartEncounterReviewInput): Promise<{ reviewId: string }>;
  cancelReview(ref: EncounterReviewRef): Promise<EncounterReviewView>;
  /** Re-reads the record's versions; a change quarantines the review as stale. */
  checkRevision(ref: EncounterReviewRef): Promise<EncounterReviewView>;
  decideFinding(ref: EncounterReviewRef & { findingId: string; action: DecisionAction; text?: string; revisionKey: string }): Promise<EncounterReviewView>;
  deleteReview(ref: EncounterReviewRef): Promise<{ deleted: true }>;
}

export const IEncounterReviewService = createServiceDescriptor<IEncounterReviewService>(ServiceChannels.EncounterReview);
