// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Plan-step reviews in the Review pane (specs/plan-step-review.md): reads the Local Host's records for
// the project, follows its change events and files them in the change review store under the project's
// plan-step key. The Host owns the reviews; this keeps only the last records it saw.
import { useEffect, useMemo, useState } from "react";
import type { PlanStepReviewRecord } from "@orvlet/shared/plan-step-review";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { buildPlanStepReviewEntry, getPlanStepReviewKey, latestPlanStepRecords } from "@/lib/planStepReviewEntry.js";
import { useChangeReviewStore } from "@/lib/changeReviewStore.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { logger } from "@/logger.js";

const MAX_RECORDS = 80;

export function usePlanStepReviews(params: {
  workspacePath: string;
  workspaceIdentity?: string;
  workspaceRemoteSessionId?: string;
}): { key: string; latest: PlanStepReviewRecord[]; all: PlanStepReviewRecord[] } {
  const { workspacePath, workspaceIdentity, workspaceRemoteSessionId } = params;
  const resolution = useWorkspaceServicesResolution(workspacePath, workspaceRemoteSessionId, workspaceIdentity);
  // Reviews run on the Local Host for local projects only.
  const remote = resolution.isRemoteTarget || Boolean(workspaceRemoteSessionId);
  const service = remote ? null : (resolution.services.planStepReviewService ?? null);
  const key = getPlanStepReviewKey({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) });
  const [records, setRecords] = useState<PlanStepReviewRecord[]>([]);

  useEffect(() => {
    setRecords([]);
    if (!service) return;
    let active = true;
    const apply = (incoming: readonly PlanStepReviewRecord[]) =>
      setRecords((current) => {
        const next = new Map(current.map((record) => [record.id, record]));
        for (const record of incoming) next.set(record.id, record);
        return [...next.values()].slice(-MAX_RECORDS);
      });
    // Events that arrive while the list is loading are kept; the list fills in what was missed.
    const subscription = service.onDidChange((record) => {
      if (!active) return;
      const sameProject = (record.workspaceIdentity?.trim() || record.workspacePath) === (workspaceIdentity?.trim() || workspacePath);
      if (sameProject) apply([record]);
    });
    service.list({ workspace: { workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) } }).then(
      (listed) => {
        if (active) apply(listed);
      },
      (error: unknown) => logger.warn("[plan-step-review] reading the reviews failed", { error: getErrorMessage(error) }),
    );
    return () => {
      active = false;
      subscription.dispose();
    };
  }, [service, workspaceIdentity, workspacePath]);

  useEffect(() => {
    if (records.length === 0) return;
    const previous = useChangeReviewStore.getState().entries[key] ?? null;
    useChangeReviewStore.getState().replace(buildPlanStepReviewEntry({ key, records, previous, now: Date.now() }));
  }, [key, records]);

  const latest = useMemo(() => latestPlanStepRecords(records), [records]);
  return { key, latest, all: records };
}
