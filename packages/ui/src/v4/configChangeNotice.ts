// Timeline notices for model / reasoning level / mode changes during a task
// (specs/conversation-actions.md "Model picker: recent configurations and mid-task switches").

export interface ConfigChangeMarkerLike {
  fromProvider?: string;
  fromModel?: string;
  toProvider: string;
  toModel: string;
  toThought: string;
  fromThought?: string;
  fromMode?: string;
  toMode?: string;
}

export type ConfigChangeNoticePart =
  | { kind: "using"; model: string }
  | { kind: "model"; from: string; to: string }
  | { kind: "thought"; from: string; to: string }
  | { kind: "mode"; from: string; to: string };

/**
 * Which notices a modelChange marker carries. Model labels are resolved by the caller
 * (provider display names); levels and modes are returned raw for localization.
 */
export function resolveConfigChangeNoticeParts(
  marker: ConfigChangeMarkerLike,
  formatModel: (provider: string, model: string) => string,
): ConfigChangeNoticePart[] {
  const to = formatModel(marker.toProvider, marker.toModel);
  if (marker.fromProvider === undefined || marker.fromModel === undefined) {
    return [{ kind: "using", model: to }];
  }
  const parts: ConfigChangeNoticePart[] = [];
  const modelChanged =
    marker.fromProvider !== marker.toProvider || marker.fromModel !== marker.toModel;
  if (modelChanged) {
    parts.push({ kind: "model", from: formatModel(marker.fromProvider, marker.fromModel), to });
  }
  if (!modelChanged && marker.fromThought !== undefined && marker.fromThought !== marker.toThought) {
    parts.push({ kind: "thought", from: marker.fromThought, to: marker.toThought });
  }
  if (marker.fromMode !== undefined && marker.toMode !== undefined && marker.fromMode !== marker.toMode) {
    parts.push({ kind: "mode", from: marker.fromMode, to: marker.toMode });
  }
  // A marker from a build without the optional fields always meant a model switch.
  if (parts.length === 0) {
    parts.push({ kind: "model", from: formatModel(marker.fromProvider, marker.fromModel), to });
  }
  return parts;
}

/** "high" → "High", "xhigh" → "Xhigh"; empty levels read as "Default". */
export function formatReasoningLevelLabel(level: string): string {
  const trimmed = level.trim();
  if (!trimmed) return "Default";
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

const MODE_MESSAGE_IDS: Record<string, string> = {
  build: "mode.label.agent.build",
  edit: "mode.label.agent.edit",
  plan: "mode.plan",
  yolo: "mode.label.agent.yolo",
  turbo: "mode.label.agent.turbo",
};

/** Message id for a collaboration mode, or null for an unknown mode (shown raw). */
export function resolveModeMessageId(mode: string): string | null {
  return MODE_MESSAGE_IDS[mode] ?? null;
}
