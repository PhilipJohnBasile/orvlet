// The Learned shortcuts settings view (specs/learned-shortcut-replay.md): the recorded requests
// of a local project, their resolved steps and the approval scope each replay will offer again.
// Read-only apart from Forget; replay runs through the runtime, never from this panel.
import { ServiceChannels } from "@orvlet/shared";
import { createServiceDescriptor } from "../descriptors.js";
import type { LearnedShortcut } from "@orvlet/shared/learned-shortcuts";
import type { ILearnedShortcutService } from "./learnedShortcutService.js";

export interface LearnedShortcutPanelEntry {
  id: string;
  trigger: string;
  source: "voice" | "desktop";
  recordedAt: number;
  steps: Array<{
    number: number;
    tool: string;
    detail: string;
    approvalScope: "once" | "project";
  }>;
}

export interface ILearnedShortcutPanelService {
  list(params: { workspacePath: string }): Promise<LearnedShortcutPanelEntry[]>;
  forget(params: { workspacePath: string; id: string }): Promise<boolean>;
}

export const ILearnedShortcutPanelService = createServiceDescriptor<ILearnedShortcutPanelService>(
  ServiceChannels.LearnedShortcuts,
);

function detailOf(step: LearnedShortcut["steps"][number]): string {
  const input = step.input;
  const app = typeof input["app"] === "string" ? ` in ${input["app"]}` : "";
  const url = typeof input["url"] === "string" ? ` ${input["url"]}` : "";
  const text = typeof input["text"] === "string" ? ` ${input["text"]}` : "";
  const code = typeof input["code"] === "string" ? ` ${input["code"]}` : "";
  return `${step.tool}${app}${url}${text}${code}`.slice(0, 300);
}

export function createLearnedShortcutPanelService(
  service: ILearnedShortcutService,
): ILearnedShortcutPanelService {
  return {
    async list({ workspacePath }) {
      const shortcuts = await service.list(workspacePath);
      return shortcuts.map((shortcut) => ({
        id: shortcut.id,
        trigger: shortcut.trigger,
        source: shortcut.source,
        recordedAt: shortcut.recordedAt,
        steps: shortcut.steps.map((step, index) => ({
          number: index + 1,
          tool: step.tool,
          detail: detailOf(step),
          approvalScope: step.approvalScope,
        })),
      }));
    },
    forget({ workspacePath, id }) {
      return service.forget(workspacePath, id);
    },
  };
}
