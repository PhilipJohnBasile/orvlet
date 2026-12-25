// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Independent review of finished plan steps on the Local Host (specs/plan-step-review.md).
import type { Event } from "@orvlet/rpc";
import { ServiceChannels } from "@orvlet/shared";
import type { PlanStepReviewRecord } from "@orvlet/shared/plan-step-review";
import { createServiceDescriptor } from "../descriptors.js";

export interface PlanStepReviewWorkspaceRef {
  workspacePath: string;
  workspaceIdentity?: string;
}

export interface IPlanStepReviewService {
  /** The project's recent step reviews, oldest first. Reads nothing from disk and starts nothing. */
  list(request: { workspace: PlanStepReviewWorkspaceRef }): Promise<PlanStepReviewRecord[]>;
  /** A review of a step started or changed (the same `id` replaces the earlier record). */
  readonly onDidChange: Event<PlanStepReviewRecord>;
}

export const IPlanStepReviewService = createServiceDescriptor<IPlanStepReviewService>(ServiceChannels.PlanStepReview);
