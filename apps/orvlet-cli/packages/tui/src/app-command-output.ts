// How much command output the transcript shows (ledger row 1858, specs/tui-v537-cli-refresh.md).
// The preferences controller owns the setting and writes the running value here during render, the
// same way it does for the look, so changing it re-renders every command already in the transcript.
import {
  DEFAULT_TUI_COMMAND_OUTPUT,
  TUI_COMMAND_OUTPUT_LINES,
  type TuiCommandOutputLevel,
} from "@orvlet/contracts";
import { truncateDisplay } from "./app-terminal-width.js";

let activeLevel: TuiCommandOutputLevel = DEFAULT_TUI_COMMAND_OUTPUT;

export function setActiveTuiCommandOutput(level: TuiCommandOutputLevel): void {
  activeLevel = level;
}

export function activeTuiCommandOutput(): TuiCommandOutputLevel {
  return activeLevel;
}

/** The output lines to draw under a command for `level`; empty when hidden or blank. */
export function commandOutputLines(
  output: string,
  width: number,
  level: TuiCommandOutputLevel = activeLevel,
): string[] {
  const limit = TUI_COMMAND_OUTPUT_LINES[level];
  if (limit <= 0) return [];
  const lines = output.split(/\r?\n/u);
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === "") lines.pop();
  const visible = lines.slice(0, limit).map((line) => truncateDisplay(line, width));
  if (lines.length > limit) visible.push(`[truncated ${lines.length - limit} lines]`);
  return visible.filter((line) => line.trim().length > 0);
}

/** Shell commands keep their text output on the part; the `commandOutput` setting decides how much shows (row 1858). */
const COMMAND_OUTPUT_TOOLS = new Set(["Bash"]);
const COMMAND_OUTPUT_MAX_CHARS = 20_000;

export function commandOutputPatch(toolName: string, payload: Record<string, unknown>): { output?: string } {
  if (!COMMAND_OUTPUT_TOOLS.has(toolName)) return {};
  const result = payload.result;
  const content =
    result && typeof result === "object" ? (result as Record<string, unknown>).content : undefined;
  if (typeof content !== "string" || content.trim().length === 0) return {};
  return { output: content.length > COMMAND_OUTPUT_MAX_CHARS ? content.slice(0, COMMAND_OUTPUT_MAX_CHARS) : content };
}
