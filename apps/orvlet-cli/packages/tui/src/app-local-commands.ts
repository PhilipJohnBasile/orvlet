import { parseConfigProvenanceArgs } from "@orvlet/contracts";
import { parseLocalInspectionSlashCommand } from "@orvlet/shared";
import type { DraftAttachment } from "./app-model.js";

/** TUI attachments are represented by editor tokens; retain those tokens when replacing a command. */
export function localComposerCommand(text: string, attachments: readonly DraftAttachment[]) {
  let commandText = text;
  const retained = attachments.filter((attachment) => text.includes(attachment.placeholder));
  for (const attachment of retained)
    commandText = commandText.replaceAll(attachment.placeholder, "");
  const debug = /^\s*\/debug-config(?:\s+(.*))?\s*$/isu.exec(commandText);
  const command = debug
    ? { name: "debug-config" as const, ...parseConfigProvenanceArgs(debug[1] ?? "") }
    : parseLocalInspectionSlashCommand(commandText);
  if (!command) return null;
  const prefix = retained.map((attachment) => attachment.placeholder).join(" ");
  return {
    ...command,
    commandText: commandText.trim(),
    replacement: command.name === "mention" ? `${prefix ? `${prefix} ` : ""}@` : prefix,
  };
}
