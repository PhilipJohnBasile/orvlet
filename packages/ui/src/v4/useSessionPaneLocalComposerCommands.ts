// Local composer-command dispatch for SessionPane (extracted from
// SessionPane.tsx, row 3494). The pair only forwards composer text to the
// pane's local command sources in a fixed fallthrough order; no pane state
// is written.
import { useCallback } from "react";
import type { LocalComposerCommandResult } from "@/v4/useCoreSlashCommands.js";

export interface SessionPaneLocalCommandSource {
  isLocalCommand: (text: string) => boolean;
  handleCommandText: (text: string) => LocalComposerCommandResult;
}

export interface SessionPaneLocalCommandHandler {
  handleCommandText: (text: string) => LocalComposerCommandResult;
}

export interface SessionPaneLocalComposerCommandsInput {
  coreSlashCommands: SessionPaneLocalCommandSource;
  presetCommands: SessionPaneLocalCommandSource;
  readCouncilSlashCommand: (text: string, contextAttachmentCount: number) => unknown;
  handleCouncilSlashCommand: (text: string, contextAttachmentCount: number) => LocalComposerCommandResult;
  sessionRecap: SessionPaneLocalCommandHandler;
  taskColorCommand: SessionPaneLocalCommandHandler;
  taskNameCommand: SessionPaneLocalCommandHandler;
}

export function useSessionPaneLocalComposerCommands({
  coreSlashCommands,
  presetCommands,
  readCouncilSlashCommand,
  handleCouncilSlashCommand,
  sessionRecap,
  taskColorCommand,
  taskNameCommand,
}: SessionPaneLocalComposerCommandsInput) {
  const isLocalComposerCommand = useCallback(
    (text: string, hasAttachmentsOrContext: boolean) =>
      coreSlashCommands.isLocalCommand(text) || presetCommands.isLocalCommand(text) ||
      Boolean(readCouncilSlashCommand(text, Number(hasAttachmentsOrContext))),
    [coreSlashCommands.isLocalCommand, presetCommands.isLocalCommand, readCouncilSlashCommand],
  );
  const handleLocalComposerCommand = useCallback(
    (text: string, hasAttachmentsOrContext: boolean) =>
      handleCouncilSlashCommand(text, Number(hasAttachmentsOrContext)) ??
      presetCommands.handleCommandText(text) ??
      sessionRecap.handleCommandText(text) ??
      taskColorCommand.handleCommandText(text) ??
      taskNameCommand.handleCommandText(text) ??
      coreSlashCommands.handleCommandText(text),
    [
      coreSlashCommands.handleCommandText,
      presetCommands.handleCommandText,
      handleCouncilSlashCommand,
      sessionRecap.handleCommandText,
      taskColorCommand.handleCommandText,
      taskNameCommand.handleCommandText,
    ],
  );
  return { isLocalComposerCommand, handleLocalComposerCommand };
}
