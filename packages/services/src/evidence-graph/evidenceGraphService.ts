// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

// The task evidence projection on the Local Host that owns the workspace (specs/evidence-graph.md).
// It reads through the existing owners only: the task's repair receipts from the agent (the
// receipt owner), the workspace's Git observation (the same producer the task loop records) and
// the project's memory folder listing (the memory owner). Nothing is written, cached or admitted.
import { createHash } from "node:crypto";
import { isRemoteWorkspaceIdentity } from "@orvlet/shared";
import { projectTaskEvidence, type TaskEvidenceResult } from "@orvlet/shared/evidence-graph-projection";
import type { RepairReceipt, RepairSourceObservation } from "@orvlet/shared";
import type { IEvidenceGraphService, TaskEvidenceRequest } from "./evidenceGraph.js";

export interface EvidenceGraphSources {
  /** The task's repair receipts, oldest first (the receipt owner). */
  receipts(request: TaskEvidenceRequest): Promise<{ receipts: RepairReceipt[]; hasMore: boolean }>;
  /** The workspace's current Git observation. */
  observeSource(request: TaskEvidenceRequest): Promise<RepairSourceObservation>;
  /** Project memory folders: id `<slug>-<16 hex of SHA-256(workspace key)>` and their files. */
  listProjectMemories(): Promise<{ id: string; files: { name: string; kind: "index" | "item"; updatedAt: number }[] }[]>;
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** The memory folder suffix the CLI memory store derives from the workspace key. */
export function projectMemoryKeySuffix(request: { workspacePath: string; workspaceIdentity?: string }, resolvePath: (path: string) => string): string {
  const identity = request.workspaceIdentity?.trim();
  return sha256(identity || resolvePath(request.workspacePath)).slice(0, 16);
}

export function createEvidenceGraphService(sources: EvidenceGraphSources, options: { resolvePath: (path: string) => string }): IEvidenceGraphService {
  return {
    async getTaskEvidence(request): Promise<TaskEvidenceResult> {
      if (!request.taskId?.trim() || !request.workspacePath?.trim()) throw new Error("A task and its workspace are required.");
      const identity = request.workspaceIdentity?.trim();
      if (identity && (identity.startsWith("remote:") || isRemoteWorkspaceIdentity(identity))) {
        throw new Error("Task evidence is built by the Host that owns the workspace; this is a remote workspace.");
      }
      const [history, source, memories] = await Promise.all([sources.receipts(request), sources.observeSource(request), sources.listProjectMemories().catch(() => [])]);
      const suffix = `-${projectMemoryKeySuffix(request, options.resolvePath)}`;
      const memory = memories.filter((profile) => profile.id.endsWith(suffix)).flatMap((profile) => profile.files.filter((file) => file.kind === "item").map((file) => ({ name: file.name, updatedAt: Math.trunc(file.updatedAt) })));
      const result = projectTaskEvidence({
        taskId: request.taskId,
        workspacePath: request.workspacePath,
        ...(identity ? { workspaceIdentity: identity } : {}),
        receipts: history.receipts,
        source,
        memory,
        hashText: sha256,
      });
      return history.hasMore ? { ...result, unavailable: [...result.unavailable, "Only the newest repair receipts were read; older ones exist."] } : result;
    },
  };
}
