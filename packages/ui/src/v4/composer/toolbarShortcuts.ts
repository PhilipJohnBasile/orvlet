/**
 * V4 composer The keyboard keyboard ( composer parity).
 *
 * It is a pure logic (no store / Contract dependent, only consumption config Options of directory and rebounds).
 * Closing of the link only changed Composer:
 * - Ctrl+M        → Open the model menu ( openRequestKey to increase, ModelConfigSelect of consumption)
 * - Ctrl+Shift+M  → The next cycle Submission The model
 * - Ctrl+T        → The next cycle Submission The depth of thinking
 *
 * Three hot keys have been converted to the command table command ( openModelMenu / cycleSessionMode /
 * cycleThoughtLevel, window The channel’s overall functional field), the keyboard corresponds to the entry table, can be linked in the settings page;
 * The default keyboard keeps both behavior and zero change.
 */
import { useEffect, useRef } from "react";
import type { ShortcutCommandId, OrvletConfigOption } from "@orvlet/shared";
import {
  isShortcutRecordingActive,
  matchesShortcutBinding,
  type EffectiveShortcutBindings,
} from "@/shortcuts/bindings.js";
import { useEffectiveShortcutBindings } from "@/shortcuts/useShortcutBindings.js";
import { logger } from "@/logger.js";

type ChatToolbarShortcutKey = "m" | "ctrlShiftM" | "t" | null;

/** by config category Analyse tool heat keyboard. */
function getChatToolbarShortcutKey(
  category: OrvletConfigOption["category"],
): ChatToolbarShortcutKey {
  switch (category) {
    case "model":
      return "m";
    case "mode":
      return "ctrlShiftM";
    case "thought_level":
      return "t";
    default:
      return null;
  }
}

/** The calculation select The next cycle value of the option (model cycle use). */
export function getNextConfigSelectValue(
  option: Pick<OrvletConfigOption, "type" | "currentValue" | "options">,
): string | null {
  if (option.type !== "select" || !option.options?.length) {
    return null;
  }

  const currentValue = String(option.currentValue);
  const currentIndex = option.options.findIndex((candidate) => candidate.value === currentValue);
  const nextIndex = currentIndex === -1 ? 0 : (currentIndex + 1) % option.options.length;

  return option.options[nextIndex]?.value ?? null;
}

/** Full access is never reached by the mode-cycle shortcut; only an explicit menu choice selects it. */
export const MODE_CYCLE_EXCLUDED_VALUES: ReadonlySet<string> = new Set(["yolo"]);

/**
 * Next permission mode for the mode-cycle shortcut (⌃⇧M): cycles the modes before Full access and
 * wraps. From Full access it returns to the first mode, so the shortcut always moves away from it.
 */
export function getNextCycledModeValue(
  option: Pick<OrvletConfigOption, "type" | "currentValue" | "options">,
): string | null {
  if (option.type !== "select" || !option.options?.length) {
    return null;
  }
  return getNextConfigSelectValue({
    ...option,
    options: option.options.filter((candidate) => !MODE_CYCLE_EXCLUDED_VALUES.has(candidate.value)),
  });
}

interface ToolbarShortcutKeyboardEvent {
  key: string;
  code?: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  defaultPrevented: boolean;
  repeat: boolean;
  isComposing: boolean;
}

interface ToolbarShortcutState {
  hasAnyOption: boolean;
  toolbarDisabled: boolean;
  modelMenuDisabled: boolean;
  modelOption?: OrvletConfigOption;
  modeOption?: OrvletConfigOption;
  thoughtOption?: OrvletConfigOption;
}

type ToolbarShortcutAction = "openModelMenu" | "cycleSessionMode" | "cycleThoughtLevel";

/**
 * To analyze the toolbar according to the entering table (the toolbar hot key is converted to a configurable command).
 * Keyboard matching the inner core (command table) + matcher, It is perfectly matched, with the old matchesCtrlShortcut The series
 * Yes "Ctrl+m" / "Ctrl+Shift+m" / "Ctrl+t" The word is consistent; the original option It belongs to disabled
 * The door control remains unchanged. the event and entry tables are entered by the caller, and the pure function can be independently unified.
 */
function resolveToolbarShortcutAction(
  event: ToolbarShortcutKeyboardEvent,
  effective: EffectiveShortcutBindings,
  {
    hasAnyOption,
    toolbarDisabled,
    modelMenuDisabled,
    modelOption,
    modeOption,
    thoughtOption,
  }: ToolbarShortcutState,
): ToolbarShortcutAction | null {
  if (
    !hasAnyOption ||
    toolbarDisabled ||
    event.defaultPrevented ||
    event.repeat ||
    event.isComposing
  ) {
    return null;
  }

  const candidates: ReadonlyArray<{
    action: ToolbarShortcutAction;
    commandId: ShortcutCommandId;
    expectedKey: ChatToolbarShortcutKey;
    option?: OrvletConfigOption;
    disabled?: boolean;
  }> = [
    {
      action: "openModelMenu",
      commandId: "openModelMenu",
      expectedKey: "m",
      option: modelOption,
      disabled: modelMenuDisabled,
    },
    {
      action: "cycleSessionMode",
      commandId: "cycleSessionMode",
      expectedKey: "ctrlShiftM",
      option: modeOption,
    },
    {
      action: "cycleThoughtLevel",
      commandId: "cycleThoughtLevel",
      expectedKey: "t",
      option: thoughtOption,
    },
  ];

  for (const candidate of candidates) {
    if (candidate.disabled) {
      continue;
    }
    if (
      !candidate.option ||
      getChatToolbarShortcutKey(candidate.option.category) !== candidate.expectedKey
    ) {
      continue;
    }
    for (const binding of effective[candidate.commandId] ?? []) {
      if (matchesShortcutBinding(event, binding)) {
        return candidate.action;
      }
    }
  }

  return null;
}

export function useToolbarShortcutBindings(params: {
  hasAnyOption: boolean;
  toolbarDisabled: boolean;
  modelMenuDisabled: boolean;
  modelOption?: OrvletConfigOption;
  modeOption?: OrvletConfigOption;
  thoughtOption?: OrvletConfigOption;
  onOpenModelMenu: () => void;
  /** Ctrl+Shift+M: Reference thought level, Change the session mode quickly in the option order and do not open the menu. */
  onCycleSessionMode: () => void;
  /** Ctrl+T: retain thought level Quick shift, not default select Interaction of the menu. */
  onCycleThoughtLevel: () => void;
}) {
  const {
    hasAnyOption,
    toolbarDisabled,
    modelMenuDisabled,
    modelOption,
    modeOption,
    thoughtOption,
    onOpenModelMenu,
    onCycleSessionMode,
    onCycleThoughtLevel,
  } = params;
  // The toolbar hot key has been converted to the command table command, the keyboard matches the reading into force table — the setup page changes immediately after it comes into effect
  const effectiveBindings = useEffectiveShortcutBindings();
  const effectiveRef = useRef(effectiveBindings);
  effectiveRef.current = effectiveBindings;

  useEffect(() => {
    if (!hasAnyOption) {
      return;
    }

    function handleWindowKeydown(event: KeyboardEvent) {
      // The recording keyboard is exclusive to the recorder.This monitor listen before recording the monitoring registration (with capture The stage,
      // Not short, the recording time by pressing the key preview will actually trigger the toolbar movement.
      if (isShortcutRecordingActive()) {
        return;
      }
      // Windows/Linux on Cmd/Ctrl+P has been useAppKeyboard Used for “Search”
      // File, with the toolbar old version ⌃P Similar key conflict. Module change to Ctrl+Shift+M, Still respected
      // defaultPrevented, Avoid repeated processing with other capture phases.
      const state = {
        hasAnyOption,
        toolbarDisabled,
        modelMenuDisabled,
        modelOption,
        modeOption,
        thoughtOption,
      };
      const action = resolveToolbarShortcutAction(event, effectiveRef.current, state);
      if (!action) {
        // Diagnostic logs and entering into force — only the key is actually
        // connected openModelMenu time to beat
        // "Not opened the model menu (no mistake the old key after switching, the new key fail after switching no longer has logs).
        const openModelMenuBound = (effectiveRef.current.openModelMenu ?? []).some((binding) =>
          matchesShortcutBinding(event, binding),
        );
        if (openModelMenuBound) {
          logger.debug("[V4ComposerToolbar] Model menu hot key does not open the model menu", {
            hasModelOption: Boolean(modelOption),
            shortcutKey: getChatToolbarShortcutKey(modelOption?.category),
            modelMenuDisabled,
          });
        }
        return;
      }

      event.preventDefault();
      if (action === "openModelMenu") {
        logger.debug("[V4ComposerToolbar] Ctrl+M Open the model menu");
        onOpenModelMenu();
        return;
      }

      if (action === "cycleSessionMode") {
        onCycleSessionMode();
        return;
      }

      if (action === "cycleThoughtLevel") {
        onCycleThoughtLevel();
      }
    }

    window.addEventListener("keydown", handleWindowKeydown, true);
    return () => {
      window.removeEventListener("keydown", handleWindowKeydown, true);
    };
  }, [
    hasAnyOption,
    toolbarDisabled,
    modelMenuDisabled,
    modeOption,
    modelOption,
    onOpenModelMenu,
    onCycleSessionMode,
    onCycleThoughtLevel,
    thoughtOption,
  ]);
}
