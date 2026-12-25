// Composer wiring of `/presets` and `/presets <n>` (specs/prompt-presets.md). The slots live in the
// `promptPresets` application setting; this hook keeps no copy of them.
import { useCallback, useMemo, useState, type ReactNode } from "react";
import {
  TENFOLD_PROMPT,
  composeWithPromptPreset,
  normalizePromptPresets,
  parsePresetsCommand,
  promptPresetSlotKey,
} from "@orvlet/shared/prompt-presets";
import { toast } from "@/components/ui/toast.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { normalizeSlashCommandValue, type AppSlashCommand } from "@/slashCommandHelpers.js";
import type { LocalComposerCommandResult } from "@/v4/useCoreSlashCommands.js";
import { PromptPresetsDialog } from "./PromptPresetsDialog.js";

export function usePromptPresetCommands(input: {
  cliSlashCommandNames: ReadonlySet<string>;
  externalCommands?: readonly { name: string }[] | undefined;
  /** The composer's current text. */
  draftText: string;
  /** Replaces the composer's text and focuses it. */
  setComposerText: (text: string) => void;
}): {
  appCommands: AppSlashCommand[];
  isLocalCommand: (text: string) => boolean;
  handleCommandText: (text: string) => LocalComposerCommandResult;
  dialog: ReactNode;
} {
  const { cliSlashCommandNames, draftText, setComposerText } = input;
  const { settings, update } = useSettings();
  const [open, setOpen] = useState(false);
  const claimed = (name: string) => cliSlashCommandNames.has(name) ||
    input.externalCommands?.some((cmd) => normalizeSlashCommandValue(cmd.name).toLowerCase() === name);
  const available = !claimed("presets");
  const favoriteAvailable = !claimed(TENFOLD_PROMPT.command);
  const readCommand = useCallback((text: string) => {
    const trimmed = text.trim();
    const favorite = "/" + TENFOLD_PROMPT.command;
    if (favoriteAvailable && trimmed.split(/\s/u, 1)[0]?.toLowerCase() === favorite) {
      return { kind: "favorite" as const, instructions: trimmed.slice(favorite.length).trim() };
    }
    return available ? parsePresetsCommand(text) : null;
  }, [available, favoriteAvailable]);
  const isLocalCommand = useCallback((text: string) => readCommand(text) !== null, [readCommand]);

  const insertSlot = useCallback(
    (slot: number, baseText: string) => {
      const text = normalizePromptPresets(settings?.promptPresets)[slot - 1];
      if (!text) return false;
      setComposerText(composeWithPromptPreset(baseText, text));
      return true;
    },
    [setComposerText, settings?.promptPresets],
  );

  const handleCommandText = useCallback(
    (text: string): LocalComposerCommandResult => {
      const command = readCommand(text);
      if (!command) return null;
      if (command.kind === "favorite") {
        const draft = command.instructions ? composeWithPromptPreset(TENFOLD_PROMPT.text, command.instructions) : TENFOLD_PROMPT.text;
        return { kind: "local", run: () => setComposerText(draft) };
      }
      if (command.kind === "usage") {
        toast("Usage: /presets [1-10]");
        return "blocked";
      }
      if (command.kind === "open") {
        return { kind: "local", run: () => setOpen(true) };
      }
      if (!normalizePromptPresets(settings?.promptPresets)[command.slot - 1]) {
        toast(`Preset ${promptPresetSlotKey(command.slot)} is empty. Open /presets to save one.`);
        return "blocked";
      }
      // The composer clears the command first, then this inserts the preset into the empty composer.
      return { kind: "local", run: () => void insertSlot(command.slot, "") };
    },
    [readCommand, insertSlot, setComposerText, settings?.promptPresets],
  );

  const appCommands = useMemo<AppSlashCommand[]>(() => {
    const commands: AppSlashCommand[] = [];
    if (available) {
      commands.push({
        value: "presets",
        description: "Insert an Orvlet favorite or one of your ten saved prompts",
        keywords: ["presets", "preset", "saved prompts", "favorites", "snippets", "templates", "slots"],
        run: () => setOpen(true),
      });
    }
    if (favoriteAvailable) {
      commands.push({
        value: TENFOLD_PROMPT.command,
        description: TENFOLD_PROMPT.title,
        keywords: ["10x", "10×", "tenfold", "performance", "bottleneck", "favorite", "improvement"],
        insertText: TENFOLD_PROMPT.text,
        run: () => {}, // The slash plugin inserts this text at the selected token.
      });
    }
    return commands;
  }, [available, favoriteAvailable]);

  const dialog = (
    <PromptPresetsDialog
      open={open}
      onOpenChange={setOpen}
      presets={settings?.promptPresets}
      draftText={draftText}
      showFavoriteShortcut={favoriteAvailable}
      onInsertFavorite={(text) => {
        setComposerText(composeWithPromptPreset(draftText, text));
        setOpen(false);
      }}
      onInsert={(slot) => {
        if (insertSlot(slot, draftText)) setOpen(false);
      }}
      onChange={(presets) => {
        void update({ promptPresets: presets }).catch((error: unknown) => {
          toast(`Could not save the presets: ${error instanceof Error ? error.message : String(error)}`);
        });
      }}
    />
  );

  return { appCommands, isLocalCommand, handleCommandText, dialog };
}
