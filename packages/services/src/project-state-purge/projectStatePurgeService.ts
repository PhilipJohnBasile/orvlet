// The RPC side of the project state purge (specs/project-state-purge.md): adds the preview and
// purge methods to the Host's task output service.
import type { ITaskOutputService } from "../task-outputs/taskOutputs.js";
import {
  previewProjectStatePurge,
  purgeProjectState,
} from "./projectStatePurge.js";
import type { ProjectPurgePorts, ProjectPurgeTarget } from "./projectStatePurgeTypes.js";

export function withProjectStatePurge<T extends ITaskOutputService>(
  service: T,
  ports: () => ProjectPurgePorts,
): T & Required<Pick<ITaskOutputService, "previewProjectStatePurge" | "purgeProjectState">> {
  return Object.assign(service, {
    previewProjectStatePurge: (params: ProjectPurgeTarget) => previewProjectStatePurge(ports(), params),
    purgeProjectState: (params: ProjectPurgeTarget & { confirmedPlanId: string }) =>
      purgeProjectState(ports(), params, params.confirmedPlanId),
  });
}
