// The machine scheduler as the Local Host serves it (specs/machine-scheduler.md). The runner owns
// the queue and the spawned processes; this service is the window's read and cancel surface, and
// `orvlet machine` reaches the same queue through the data folder's inbox and state file.
import type { MachineSchedulerSnapshot } from "@orvlet/shared/machine-scheduler-snapshot";
import { ServiceChannels } from "@orvlet/shared";
import { createServiceDescriptor } from "../descriptors.js";

export interface IMachineSchedulerService {
  /** The current queue, slot use, memory guard and any deadlocked jobs. */
  getMachineScheduler(): Promise<MachineSchedulerSnapshot>;
  /** Stops one job (its whole process group) or removes it from the queue; a finished job is unchanged. */
  cancelMachineJob(params: { id: string }): Promise<MachineSchedulerSnapshot>;
  /** Removes every job that is not queued or running. */
  clearFinishedMachineJobs(): Promise<MachineSchedulerSnapshot>;
}

export const IMachineSchedulerService = createServiceDescriptor<IMachineSchedulerService>(ServiceChannels.MachineScheduler);
