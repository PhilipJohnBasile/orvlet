import type { IOrvletTaskService } from "./orvletTaskService.js";
import {
  createCrossSessionMessageHost,
  type CrossSessionMessageTaskPort,
} from "./crossSessionMessageHost.js";

type CrossSessionTaskMethods = Partial<
  Pick<
    IOrvletTaskService,
    | "setCrossSessionMessagePolicy"
    | "deliverCrossSessionMessage"
    | "listPendingCrossSessionMessages"
    | "resolvePendingCrossSessionMessage"
    | "waitForCrossSessionTaskIdle"
  >
>;

function assertCrossSessionMethods(service: CrossSessionTaskMethods): asserts service is Required<CrossSessionTaskMethods> {
  if (
    !service.setCrossSessionMessagePolicy ||
    !service.deliverCrossSessionMessage ||
    !service.listPendingCrossSessionMessages ||
    !service.resolvePendingCrossSessionMessage ||
    !service.waitForCrossSessionTaskIdle
  ) {
    throw new Error("Cross-session task messaging is unavailable on this Host.");
  }
}

/** Adapter from the Host's task service into the cross-session message boundary. */
export function createAppControlCrossSessionHost(options: {
  tasks: () => CrossSessionTaskMethods;
  listTasks: CrossSessionMessageTaskPort["listTasks"];
}) {
  const taskPort: CrossSessionMessageTaskPort = {
    listTasks: options.listTasks,
    async setInboundPolicy(input) {
      const service = options.tasks();
      assertCrossSessionMethods(service);
      await service.setCrossSessionMessagePolicy(input);
    },
    async deliver(input) {
      const service = options.tasks();
      assertCrossSessionMethods(service);
      return await service.deliverCrossSessionMessage(input);
    },
    async listPending(input) {
      const service = options.tasks();
      assertCrossSessionMethods(service);
      return await service.listPendingCrossSessionMessages(input);
    },
    async resolvePending(input) {
      const service = options.tasks();
      assertCrossSessionMethods(service);
      return await service.resolvePendingCrossSessionMessage(input);
    },
    async waitUntilIdle(input) {
      const service = options.tasks();
      assertCrossSessionMethods(service);
      return await service.waitForCrossSessionTaskIdle(input);
    },
  };
  return createCrossSessionMessageHost({ tasks: taskPort });
}
