// Local Host implementation of IMachineSchedulerService (specs/machine-scheduler.md): one runner per
// data folder, started when the Host starts so an agent's job runs without the queue view open.
import type { MachineSchedulerSnapshot } from "@orvlet/shared/machine-scheduler-snapshot";
import type { MachineSchedulerLimits } from "@orvlet/shared/machine-scheduler";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import { getOrvletDataRootDir } from "../paths.js";
import type { IMachineSchedulerService } from "./machineScheduler.js";
import { createMachineSchedulerRunner } from "./machineSchedulerRunner.js";

export function createMachineSchedulerService(options: {
  dataRoot?: string;
  limits?: MachineSchedulerLimits;
  onSnapshot?: (snapshot: MachineSchedulerSnapshot) => void;
} = {}): IMachineSchedulerService & { disposeAll(): void } {
  const log = createServiceLogger("machine-scheduler");
  const runner = createMachineSchedulerRunner({
    dataRoot: options.dataRoot ?? getOrvletDataRootDir(),
    ...(options.limits ? { limits: options.limits } : {}),
    ...(options.onSnapshot ? { onSnapshot: options.onSnapshot } : {}),
    logger: { warn: (message: string) => log.warn(undefined, message) },
  });
  void runner.start().catch((error: unknown) => {
    log.warn(`[machine-scheduler] the runner did not start: ${error instanceof Error ? error.message : String(error)}`);
  });
  return {
    getMachineScheduler: () => runner.getSnapshot(),
    cancelMachineJob: ({ id }) => runner.cancel(id),
    clearFinishedMachineJobs: () => runner.clearFinished(),
    disposeAll: () => runner.dispose(),
  };
}
