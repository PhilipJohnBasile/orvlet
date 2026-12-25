// `/import <path>` and `/import cursor [id]` (specs/cli-task-commands.md): a conversation from a
// file or from Cursor's local chat history becomes a new task of this workspace and opens. Nothing
// is run or sent; the record starts with a notice that it is not instructions.
import { readTaskImportFile, type TaskImportFileResult } from "@orvlet/shared/task-bundle-converters";
import type { TuiSelection, TuiSubmitPromptResult } from "@orvlet/tui";
import type { CommandCenterDeps } from "../types.js";
import { formatTime, shortId } from "../utils.js";
import { TUI_ONLY_RESPONSE } from "./tui-preferences.js";

const IMPORT_USAGE = "Usage: /import <path> | /import cursor [conversation id]";
const SOURCE_NAMES: Record<string, string> = {
  "orvlet-task": "an Orvlet task bundle",
  "claude-code": "Claude Code",
  codex: "Codex",
  cursor: "Cursor",
};

function cursorSelection(items: Awaited<ReturnType<NonNullable<CommandCenterDeps["listCursorConversations"]>>>["items"]): TuiSelection {
  return {
    emptyMessage: "No Cursor conversations were found.",
    filterable: true,
    help: "Type to filter, Up/Down choose, Enter imports as a new task, Esc cancels",
    items: [...items]
      .sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0))
      .map((item) => ({
        command: `/import cursor ${item.composerId}`,
        id: item.composerId,
        keywords: [item.title, item.composerId],
        meta: `${item.messageCount} message${item.messageCount === 1 ? "" : "s"}${item.updatedAt ? ` · updated ${formatTime(item.updatedAt)}` : ""}`,
        primary: item.title,
        secondary: shortId(item.composerId),
      })),
    placement: "composer",
    prompt: "Choose a Cursor conversation to import.",
    title: "Import from Cursor",
  };
}

export async function handleImportCommand(
  args: string,
  deps: CommandCenterDeps,
  openTask: (sessionId: string) => Promise<TuiSubmitPromptResult>,
): Promise<TuiSubmitPromptResult> {
  const mode = deps.getMode?.();
  if (!deps.interactive) return { mode, response: TUI_ONLY_RESPONSE, exitCode: 1 };
  const trimmed = args.trim();
  if (!trimmed) return { mode, response: IMPORT_USAGE, exitCode: 1 };
  if (!deps.importTaskBundle || !deps.readImportFile) {
    return { mode, response: "Importing is not available in this client.", exitCode: 1 };
  }
  let converted: TaskImportFileResult;
  let fileName: string;
  const cursor = /^cursor(?:\s+(\S+))?$/iu.exec(trimmed);
  if (cursor) {
    if (!deps.listCursorConversations || !deps.readCursorConversation) {
      return { mode, response: "Importing from Cursor is not available in this client.", exitCode: 1 };
    }
    if (!cursor[1]) {
      const listed = await deps.listCursorConversations();
      if (!listed.found) return { mode, response: `No Cursor chat history was found at ${listed.dbPath}.` };
      return { mode, response: "Select a Cursor conversation to import.", selection: cursorSelection(listed.items) };
    }
    converted = await deps.readCursorConversation(cursor[1]);
    fileName = `Cursor conversation ${cursor[1]}`;
  } else {
    const file = await deps.readImportFile(trimmed.replace(/^["']|["']$/gu, ""));
    converted = readTaskImportFile(file.text);
    fileName = file.fileName;
  }
  if (!converted.ok) return { mode, response: converted.error, exitCode: 1 };
  const created = await deps.importTaskBundle(converted.bundle, fileName, cursor?.[1] ? { composerId: cursor[1] } : undefined);
  const opened = await openTask(created.sessionId);
  const summary = [
    `Imported ${created.messageCount} messages from ${SOURCE_NAMES[converted.format] ?? converted.format} (${fileName}) as a new task: ${created.title}.`,
    "Nothing was run or sent; your next message continues it.",
    ...converted.warnings,
  ].join("\n");
  return { ...opened, response: `${summary}\n${opened.response}` };
}
