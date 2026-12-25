// The tool shows only Composer's choice for the next submission; Session is not the source of persisted editors.
import type { OrvletConfigOption } from "@orvlet/shared";
import type { ModelSelectionView } from "@orvlet/services";
import type { SessionConfigState } from "@orvlet/shared/orvlet-protocol-v4";
import { resolveModelThoughtOption } from "@/lib/modelThoughtOption.js";
/** Only the structured choice is projected onto the existing display controls; do not borrow the old Snapshot or fill the name with an empty choice. */
export function resolveDraftDisplayedConfig(
  composer: Partial<SessionConfigState>,
): SessionConfigState | null {
  const selection = composer.modelSelection;
  if (!selection) return null;
  return {
    modelSelection: selection,
    provider: selection.providerId,
    model: selection.modelId,
    thought: selection.options?.reasoningLevel ?? "",
    thoughtLevels: [],
    followupMode: composer.followupMode ?? "queue",
    mode: composer.mode ?? "build",
  };
}

export function resolveDraftModelThoughtOption(
  providerId: string,
  modelId: string,
  modelSelectionView: ModelSelectionView | null,
): OrvletConfigOption | null {
  if (!modelSelectionView) return null;
  return resolveModelThoughtOption({
    modelSelectionView,
    providerId,
    modelId,
  });
}

export function resolveDraftThoughtCurrentValue(params: {
  thought: string | null | undefined;
  thoughtLevels: readonly string[];
}): string {
  const explicitThought = params.thought?.trim() ?? "";
  if (explicitThought && params.thoughtLevels.includes(explicitThought)) {
    return explicitThought;
  }

  // The display layer's directory defaults/initial empty values make an unlinked old session appear to have selected the file.
  // The current value is selected only; the new construction/completion initialization Selection entry is responsible, and the restored empty value must be retained.
  return "";
}
