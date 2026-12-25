// `/model <name> [effort] [speed]` (ledger row 1761, specs/tui-v537-cli-refresh.md): resolves the
// words after /model to a catalog model, a reasoning effort of that model and a processing speed,
// without a picker. Every word is checked before anything changes; an unknown one is reported with
// the valid values. Pure.
import type { TaskServiceTierSelection } from "@orvlet/contracts";
import type { ModelSelection } from "@orvlet/shared/model-selection";
import type { CommandCenterModelOption } from "./types.js";

/** Speed words and the per-task processing tier each selects (specs/session-fast-mode.md). */
export const MODEL_SPEED_CHOICES: Readonly<Record<string, TaskServiceTierSelection>> = {
  fast: "priority",
  standard: "default",
  flex: "flex",
  auto: "inherit",
};
const SPEED_WORDS = Object.keys(MODEL_SPEED_CHOICES);

export type InlineModelChoice =
  | { ok: true; selection: ModelSelection; option: CommandCenterModelOption; speed?: { word: string; tier: TaskServiceTierSelection } }
  | { ok: false; message: string };

const id = (option: CommandCenterModelOption): string => `${option.ref.providerId}/${option.ref.modelId}`;

function resolveModel(name: string, options: readonly CommandCenterModelOption[]): CommandCenterModelOption | string {
  const wanted = name.toLowerCase();
  const exact = options.find((option) => id(option).toLowerCase() === wanted);
  if (exact) return exact;
  const byName = options.filter(
    (option) => option.ref.modelId.toLowerCase() === wanted || option.label.toLowerCase() === wanted,
  );
  const candidates = byName.length > 0 ? byName : options.filter((option) =>
    [id(option), option.label].some((text) => text.toLowerCase().includes(wanted)),
  );
  if (candidates.length === 1) return candidates[0]!;
  if (candidates.length > 1) {
    return `Several models match "${name}": ${candidates.map(id).join(", ")}. Use provider/model.`;
  }
  const available = options.map(id).join(", ") || "none";
  return `Unknown model: ${name}. Available models: ${available}.`;
}

/** Parses the text after `/model`. The first word is the model; the rest are an effort and a speed in either order. */
export function parseInlineModelArgs(args: string, options: readonly CommandCenterModelOption[]): InlineModelChoice {
  const [name, ...rest] = args.trim().split(/\s+/u);
  if (!name) return { ok: false, message: "Usage: /model <model> [effort] [speed]" };
  const model = resolveModel(name, options);
  if (typeof model === "string") return { ok: false, message: model };
  if (model.disabledReason) return { ok: false, message: model.disabledReason };
  const levels = model.reasoning?.levels ?? [];
  let effort: string | undefined;
  let speed: { word: string; tier: TaskServiceTierSelection } | undefined;
  for (const word of rest) {
    const lower = word.toLowerCase();
    const level = levels.find((candidate) => candidate.value.toLowerCase() === lower || candidate.label.toLowerCase() === lower);
    if (level && effort === undefined) {
      effort = level.value;
    } else if (SPEED_WORDS.includes(lower) && speed === undefined) {
      speed = { word: lower, tier: MODEL_SPEED_CHOICES[lower]! };
    } else {
      const efforts = levels.length > 0 ? levels.map((candidate) => candidate.value).join(", ") : "none for this model";
      const kind = level || SPEED_WORDS.includes(lower) ? "Repeated" : "Unknown effort or speed";
      return {
        ok: false,
        message: `${kind}: ${word}. Valid efforts for ${id(model)}: ${efforts}. Valid speeds: ${SPEED_WORDS.join(", ")}.`,
      };
    }
  }
  const reasoningLevel = effort ?? model.reasoning?.defaultLevel;
  if (!reasoningLevel || !levels.some((level) => level.value === reasoningLevel)) {
    return {
      ok: false,
      message: `Select a supported reasoning effort: ${levels.map((level) => level.value).join(", ") || "none available"}`,
    };
  }
  return {
    ok: true,
    option: model,
    selection: { providerId: model.ref.providerId, modelId: model.ref.modelId, options: { reasoningLevel } },
    ...(speed ? { speed } : {}),
  };
}
