// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import type { Event } from "@orvlet/rpc";
import { ServiceChannels } from "@orvlet/shared/channels";
import type {
  WorkflowCommand, WorkflowInspection, WorkflowProjection, WorkflowScope, WorkflowSubagent,
} from "@orvlet/shared/server-workflows";
import { createServiceDescriptor } from "../descriptors.js";

/** Only the interactive desktop port to the window's Local Host can use this channel. */
export interface IServerWorkflowService {
  read(scope: WorkflowScope): Promise<WorkflowProjection>;
  execute(input: { scope: WorkflowScope; command: WorkflowCommand }): Promise<void>;
  inspectSubagent(input: WorkflowInspection): Promise<WorkflowSubagent>;
  onDynamicChange(scope: WorkflowScope): Event<void>;
}

export const IServerWorkflowService = createServiceDescriptor<IServerWorkflowService>(ServiceChannels.ServerWorkflow);
