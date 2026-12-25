// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Browser-safe descriptors for record-review services (continuing education, encounter review).
// Kept apart from index.ts so the main barrel stays within the max-lines limit.
export {
  IEncounterReviewService,
  type EncounterConnectorView,
  type EncounterGuidelineView,
  type EncounterProjectRef,
  type EncounterReviewRef,
  type EncounterReviewSummary,
  type EncounterReviewView,
  type EncounterSelectionView,
  type StartEncounterReviewInput,
} from "./encounter-review/encounterReview.js";
export {
  IContinuingEducationService,
  type ContinuingEducationEvidenceInput,
  type ContinuingEducationProviderView,
  type ContinuingEducationRecordView,
  type ContinuingEducationRefreshResult,
  type ContinuingEducationSendResult,
  type ContinuingEducationStateView,
} from "./continuing-education/continuingEducation.js";
