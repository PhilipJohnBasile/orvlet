import { parseLocalInspectionSlashCommand } from "@orvlet/shared";
import type { TuiSubmitPromptResult } from "@orvlet/tui";
import type { CommandCenterDeps } from "../types.js";
import { handleContextCommand } from "./diagnostics.js";

export async function handleLocalInspectionCommand(
  text: string,
  deps: CommandCenterDeps,
  signal: AbortSignal,
): Promise<TuiSubmitPromptResult> {
  const command = parseLocalInspectionSlashCommand(text);
  if (!command || command.error)
    return { response: command?.error ?? "Unknown local command.", exitCode: 1 };
  if (command.name === "mention")
    return {
      response:
        "/mention opens the @ reference picker in the desktop or interactive TUI. Headless commands cannot open a picker. Use @path in a normal prompt to refer to a workspace file; this command has sent nothing.",
    };
  if (command.name !== "diff") return handleContextCommand("", deps);
  if (!deps.readWorkspaceDiff)
    return { response: "Git inspection is not available in this client.", exitCode: 1 };
  try {
    return { response: await deps.readWorkspaceDiff(command.source, signal) };
  } catch (error) {
    if (signal.aborted) throw error;
    return {
      response: error instanceof Error ? error.message : "Git inspection failed.",
      exitCode: 1,
    };
  }
}
