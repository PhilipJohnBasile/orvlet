import { createAppControlHostHelperEntries } from "./app-control-host-helpers.js";
import type { ToolEntry } from "../types.js";
import { withProject, entry } from "./app-control-entry.js";
import { createAppControlTrainingEntries } from "./app-control-training-entries.js";
import { createAppControlTaskEntries } from "./app-control-task-entries.js";
import { createAppControlWorkerEntries } from "./app-control-worker-entries.js";
import { createAppControlWorkspaceEntries } from "./app-control-workspace-entries.js";

export function createAppControlToolEntries(): ToolEntry[] {
  return [
    ...createAppControlTaskEntries(),
    ...createAppControlWorkerEntries(),
    ...createAppControlWorkspaceEntries(),
    ...createAppControlTrainingEntries(),
    ...createAppControlHostHelperEntries({ createEntry: entry, withProject }),
  ];
}
export { formatAppControlModelContent } from "./app-control-entry.js";
