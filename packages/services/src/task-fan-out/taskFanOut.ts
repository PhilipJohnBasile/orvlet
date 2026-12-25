// One ordinary task per selected model from the new-task composer (specs/task-fan-out-row3141.md).
import type { TaskFanOutRequest, TaskFanOutResult } from "@orvlet/shared";
import { createServiceDescriptor } from "../descriptors.js";
import { ServiceChannels } from "@orvlet/shared";

export interface ITaskFanOutService {
  /**
   * Starts or resumes one batch. A retry sends the same batch id and entries: entries already
   * created are returned from the Host record, and only failed ones are attempted again.
   */
  startFanOut(request: TaskFanOutRequest): Promise<TaskFanOutResult>;
}

export const ITaskFanOutService = createServiceDescriptor<ITaskFanOutService>(
  ServiceChannels.TaskFanOut,
);
