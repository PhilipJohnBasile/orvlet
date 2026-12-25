import { memo } from "react";
import { SegmentedControl } from "@/components/ui/segmented-control.js";

export type ComposerIntentMode = "ask" | "plan" | "build";

export function resolveComposerIntentMode(
  permissionMode: string | undefined,
  planEnabled: boolean | undefined,
): ComposerIntentMode {
  if (planEnabled) return "plan";
  if (permissionMode === "edit" || permissionMode === "yolo" || permissionMode === "turbo") {
    return "build";
  }
  return "ask";
}

export function resolveSwitchCommandsForIntent(
  target: ComposerIntentMode,
  currentMode: string | undefined,
  planEnabled: boolean | undefined,
): string[] {
  if (target === "plan") {
    return planEnabled ? [] : ["plan"];
  }
  const commands: string[] = [];
  if (planEnabled) {
    commands.push("plan-off");
  }
  if (target === "ask") {
    if (currentMode !== "build") commands.push("build");
  } else if (target === "build") {
    if (currentMode !== "edit" && currentMode !== "yolo" && currentMode !== "turbo") {
      commands.push("edit");
    }
  }
  return commands;
}

interface ComposerModeSegmentedPillProps {
  currentMode: string | undefined;
  planEnabled: boolean | undefined;
  planAllowed: boolean;
  buildAllowed: boolean;
  disabled?: boolean;
  onSelectIntent: (target: ComposerIntentMode) => void;
}

const SEGMENTS: ReadonlyArray<{ id: ComposerIntentMode; label: string; title: string }> = [
  { id: "ask", label: "Discuss", title: "Discuss and confirm before editing files" },
  { id: "plan", label: "Plan", title: "Inspect and present a plan first" },
  { id: "build", label: "Build", title: "Edit workspace files automatically" },
];

function ComposerModeSegmentedPillImpl({
  currentMode,
  planEnabled,
  planAllowed,
  buildAllowed,
  disabled = false,
  onSelectIntent,
}: ComposerModeSegmentedPillProps) {
  const active = resolveComposerIntentMode(currentMode, planEnabled);

  return (
    <SegmentedControl
      value={active}
      onValueChange={onSelectIntent}
      label="Task mode"
      testId="v4-composer-intent-pill"
      dataAttributes={{ "data-active-intent": active }}
      className="hidden gap-0 @lg/composer:inline-flex"
      itemClassName="px-1.5"
      options={SEGMENTS.map((segment) => ({
        value: segment.id,
        label: segment.label,
        title: segment.title,
        disabled:
          disabled ||
          (segment.id === "plan" && !planAllowed) ||
          (segment.id === "build" && !buildAllowed),
        testId: `v4-composer-intent-${segment.id}`,
      }))}
    />
  );
}

export const ComposerModeSegmentedPill = memo(ComposerModeSegmentedPillImpl);
