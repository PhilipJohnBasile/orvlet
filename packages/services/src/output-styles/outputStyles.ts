// Output styles (specs/personalization.md, "Output styles"). Local Host only.
import { ServiceChannels } from "@orvlet/shared";
import { createServiceDescriptor } from "../descriptors.js";

export interface OutputStyleSummary {
  id: string;
  name: string;
  description: string;
  source: "built-in" | "user";
}

export interface OutputStyleList {
  styles: OutputStyleSummary[];
  /** Custom style files that cannot be used, with the reason. */
  invalidFiles: Array<{ fileName: string; error: string }>;
  /** `~/.orvlet/output-styles` on the Local Host. */
  directory: string;
  /** The global default from the settings file (`default` when unset or unknown). */
  defaultStyleId: string;
}

export interface TaskOutputStyleRef {
  taskId: string;
  workspacePath: string;
  workspaceIdentity?: string;
}

export interface IOutputStyleService {
  listOutputStyles(): Promise<OutputStyleList>;
  /** The task's own choice (null: it follows the default) and the style that applies. */
  getTaskOutputStyle(ref: TaskOutputStyleRef): Promise<{ styleId: string | null; effectiveStyleId: string }>;
  /**
   * Sets or clears (`styleId: null`) a task's style and tells the task's runtime when it is open.
   * An unknown id is refused.
   */
  setTaskOutputStyle(
    ref: TaskOutputStyleRef & { styleId: string | null },
  ): Promise<{ styleId: string | null; effectiveStyleId: string; appliedToOpenTask: boolean }>;
}

export const IOutputStyleService = createServiceDescriptor<IOutputStyleService>(
  ServiceChannels.OutputStyles,
);
