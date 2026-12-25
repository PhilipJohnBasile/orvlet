// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

// Task evidence (specs/evidence-graph.md): a read-only, derived evidence graph of one local task.
import { ServiceChannels } from "@orvlet/shared";
import type { TaskEvidenceResult } from "@orvlet/shared/evidence-graph-projection";
import { createServiceDescriptor } from "../descriptors.js";

export interface TaskEvidenceRequest {
  taskId: string;
  workspacePath: string;
  workspaceIdentity?: string;
}

export interface IEvidenceGraphService {
  /** Projects the task's receipts, workspace revision and project memory; stores and admits nothing. */
  getTaskEvidence(request: TaskEvidenceRequest): Promise<TaskEvidenceResult>;
}

export const IEvidenceGraphService = createServiceDescriptor<IEvidenceGraphService>(ServiceChannels.EvidenceGraph);
