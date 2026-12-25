// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The Local Host's record of plan-step reviews (specs/plan-step-review.md): memory only, the latest
// records per project, published to windows through `onDidChange`. The engine owns the work; this
// owns nothing but the list the Review pane reads when it opens.
import { Emitter } from "@orvlet/rpc";
import type { PlanStepReviewRecord } from "@orvlet/shared/plan-step-review";
import type { IPlanStepReviewService } from "./planStepReview.js";

const MAX_RECORDS_PER_PROJECT = 40;
const MAX_PROJECTS = 20;

function keyOf(workspace: { workspacePath: string; workspaceIdentity?: string }): string {
  return workspace.workspaceIdentity?.trim() || workspace.workspacePath;
}

export function createPlanStepReviewService(): { service: IPlanStepReviewService; publish(record: PlanStepReviewRecord): void } {
  const records = new Map<string, PlanStepReviewRecord[]>();
  const changes = new Emitter<PlanStepReviewRecord>();
  return {
    service: {
      async list(request) {
        const workspace = request?.workspace;
        if (!workspace?.workspacePath) return [];
        return [...(records.get(keyOf(workspace)) ?? [])];
      },
      onDidChange: changes.event,
    },
    publish(record) {
      const key = keyOf(record);
      const list = records.get(key) ?? [];
      const index = list.findIndex((entry) => entry.id === record.id);
      if (index >= 0) list[index] = record;
      else list.push(record);
      while (list.length > MAX_RECORDS_PER_PROJECT) list.shift();
      records.delete(key);
      records.set(key, list);
      while (records.size > MAX_PROJECTS) records.delete(records.keys().next().value as string);
      changes.fire(record);
    },
  };
}
