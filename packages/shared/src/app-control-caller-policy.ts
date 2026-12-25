import { parseModelPickerValue } from "./model-selection.js";
import type { OrvletConfigOption } from "./orvlet-task-types-core.js";
import { z } from "zod";
import { orvletTaskModeSchema } from "./orvlet-task-mode-schema.js";

/** Runtime-owned authority metadata, never an app-control tool input or operation field. */
export const appControlCallerPolicySchema = z.object({
  models: z.array(z.object({
    providerId: z.string().min(1).max(256),
    modelId: z.string().min(1).max(512),
    reasoningLevels: z.array(z.string().min(1).max(64)).max(128),
  }).strict()).max(1000),
  modes: z.array(orvletTaskModeSchema).max(7),
}).strict();
export type AppControlCallerPolicy = z.infer<typeof appControlCallerPolicySchema>;

/** Permission ceilings follow the runtime modes; reserved Auto grants no write authority. */
export function appControlModesAtOrBelow(mode: string): AppControlCallerPolicy["modes"] {
  const ranks = { plan: 0, build: 1, edit: 2, autoEdit: 2, yolo: 3, turbo: 4 } as const;
  const rank = ranks[mode as keyof typeof ranks];
  if (rank === undefined) return [];
  return (Object.keys(ranks) as Array<keyof typeof ranks>).filter((candidate) => ranks[candidate] <= rank);
}

/** Pure whole-request preflight, shared by the two writers before they perform any mutation. */
export function validateAppControlTargetConfig(input: {
  taskId: string;
  options: OrvletConfigOption[];
  model?: { providerId: string; modelId: string; reasoningLevel?: string };
  mode?: string;
}): string | undefined {
  if (input.mode !== undefined) {
    const option = input.options.find((candidate) => candidate.id === "mode" && candidate.type === "select");
    const allowed = (option?.options ?? []).map((choice) => choice.value);
    if (!option || !allowed.includes(input.mode)) return `Task ${input.taskId} does not offer the permission mode "${input.mode}"; it offers: ${allowed.join(", ") || "nothing"}.`;
  }
  if (input.model) {
    const wanted = input.model;
    const option = input.options.find((candidate) => candidate.id === "model" && candidate.type === "select");
    const match = option?.options?.find((choice) => {
      if (choice.modelProviderId?.trim() !== wanted.providerId) return false;
      try { return parseModelPickerValue(choice.value).modelId === wanted.modelId; } catch { return false; }
    });
    if (!match) return `Task ${input.taskId} cannot use model ${wanted.providerId}/${wanted.modelId}; its own model list is the limit.`;
    if (wanted.reasoningLevel !== undefined && !(match.modelThoughtLevels ?? []).map((level) => level.trim()).includes(wanted.reasoningLevel)) return `Model ${wanted.providerId}/${wanted.modelId} does not offer reasoning level "${wanted.reasoningLevel}"; unknown levels accept none.`;
  }
  return undefined;
}
