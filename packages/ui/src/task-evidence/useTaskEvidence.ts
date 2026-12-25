// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

// Reads a task's evidence graph through the Local Host that owns the workspace
// (specs/evidence-graph.md). Read-only; the result is kept only while the dialog is open and a
// stale answer for another task or project is dropped.
import { useCallback, useEffect, useRef, useState } from "react";
import type { IEvidenceGraphService } from "@orvlet/services";
import type { TaskEvidenceResult } from "@orvlet/shared/evidence-graph-projection";
import { logger } from "@/logger.js";

export interface TaskEvidenceScope {
  taskId: string;
  workspacePath: string;
  workspaceIdentity?: string;
}

export interface TaskEvidenceState {
  result: TaskEvidenceResult | null;
  error: string | null;
  loading: boolean;
  refresh(): Promise<void>;
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error)).replace(/^Error:\s*/u, "");

export function useTaskEvidence(service: IEvidenceGraphService | null | undefined, scope: TaskEvidenceScope | null): TaskEvidenceState {
  const [result, setResult] = useState<TaskEvidenceResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const seq = useRef(0);
  const taskId = scope?.taskId ?? "";
  const workspacePath = scope?.workspacePath ?? "";
  const workspaceIdentity = scope?.workspaceIdentity?.trim() || undefined;
  useEffect(() => () => { seq.current += 1; }, [service, taskId, workspacePath, workspaceIdentity]);
  const refresh = useCallback(async () => {
    if (!taskId || !workspacePath) return;
    if (!service) {
      setError("This host cannot show task evidence.");
      return;
    }
    const current = ++seq.current;
    setLoading(true);
    setError(null);
    try {
      const next = await service.getTaskEvidence({ taskId, workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) });
      if (current === seq.current) setResult(next);
    } catch (caught) {
      logger.warn("[task-evidence] read failed");
      if (current === seq.current) setError(errorText(caught));
    } finally {
      if (current === seq.current) setLoading(false);
    }
  }, [service, taskId, workspacePath, workspaceIdentity]);
  return { result, error, loading, refresh };
}
