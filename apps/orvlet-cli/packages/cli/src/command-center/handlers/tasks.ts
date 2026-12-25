// `/tasks` (specs/cli-task-commands.md): the task dashboard. Lists root sessions of this workspace
// (or every workspace), filters by status and identity, opens, archives and unarchives. A session
// with a workspace identity (a desktop Host's remote workspace) is shown but never opened here.
import type { TuiSelection, TuiSelectionItem, TuiSubmitPromptResult } from "@orvlet/tui";
import type { CommandCenterDeps, CommandCenterTask, CommandCenterTaskListOptions } from "../types.js";
import { formatTime, shortId } from "../utils.js";

const TASKS_USAGE =
  "Usage: /tasks [--all] [--status active|archived|all] [--workspace <identity>] [text] | /tasks open|archive|unarchive <id> | /tasks delete <id> --confirm | /tasks new [title] | /tasks rename <id> <title> | /tasks stop [current-id]";
export const TASK_ID_MIN_PREFIX = 6;

export type TaskArgs =
  | { kind: "list"; options: CommandCenterTaskListOptions; query: string }
  | { kind: "open" | "archive" | "unarchive"; id: string }
  | { kind: "delete"; id: string }
  | { kind: "new"; title: string }
  | { kind: "rename"; id: string; title: string }
  | { kind: "stop"; id?: string }
  | { kind: "invalid" };

export function parseTaskArgs(args: string): TaskArgs {
  const words: string[] = [];
  let word = "";
  let quote: string | undefined;
  for (const character of args.trim()) {
    if (quote) {
      if (character === quote) quote = undefined;
      else word += character;
    } else if (character === '"' || character === "'") quote = character;
    else if (/\s/u.test(character)) {
      if (word) words.push(word);
      word = "";
    } else word += character;
  }
  if (quote) return { kind: "invalid" };
  if (word) words.push(word);
  const first = words[0]?.toLowerCase();
  if (first === "delete") return words.length === 3 && words[2] === "--confirm"
    ? { kind: "delete", id: words[1]! } : { kind: "invalid" };
  if (first === "new") return { kind: "new", title: words.slice(1).join(" ") || "New task" };
  if (first === "rename") return words.length >= 3
    ? { kind: "rename", id: words[1]!, title: words.slice(2).join(" ") }
    : { kind: "invalid" };
  if (first === "stop") return words.length <= 2
    ? { kind: "stop", ...(words[1] ? { id: words[1] } : {}) } : { kind: "invalid" };
  if (first === "open" || first === "archive" || first === "unarchive") {
    return words.length === 2 ? { kind: first, id: words[1]! } : { kind: "invalid" };
  }
  const options: CommandCenterTaskListOptions = {};
  const query: string[] = [];
  for (let index = first === "list" ? 1 : 0; index < words.length; index += 1) {
    const word = words[index]!;
    if (word === "--all") options.all = true;
    else if (word === "--status" || word === "--workspace") {
      const value = words[index + 1];
      if (!value) return { kind: "invalid" };
      index += 1;
      if (word === "--workspace") options.workspace = value;
      else if (value === "active" || value === "archived" || value === "all") options.status = value;
      else return { kind: "invalid" };
    } else if (word === "--archived") options.status = "archived";
    else if (word.startsWith("--")) return { kind: "invalid" };
    else query.push(word);
  }
  return { kind: "list", options, query: query.join(" ") };
}

/** The identity a task belongs to: `workspaceIdentity?.trim() || directory`. */
export const taskIdentity = (task: CommandCenterTask) => task.workspaceIdentity?.trim() || task.directory;

export function formatTaskLine(task: CommandCenterTask): string {
  const remote = task.workspaceIdentity?.trim() ? " (remote)" : "";
  return `${task.archived ? "archived" : "active  "}  ${shortId(task.id)}  ${task.title || task.id}  ·  ${taskIdentity(task)}${remote}  ·  updated ${formatTime(task.updatedAt)}`;
}

function taskItem(task: CommandCenterTask): TuiSelectionItem {
  const remote = task.workspaceIdentity?.trim() ? " (remote)" : "";
  return {
    command: `/tasks open ${task.id}`,
    id: task.id,
    keywords: [task.title, task.id, taskIdentity(task), task.archived ? "archived" : "active"],
    meta: `${task.archived ? "archived" : "active"} · updated ${formatTime(task.updatedAt)} · created ${formatTime(task.createdAt)}`,
    primary: task.title || task.id,
    secondary: `${shortId(task.id)} | ${taskIdentity(task)}${remote}`,
    ...(task.workspaceIdentity?.trim() ? { disabledReason: "Belongs to another workspace's window." } : {}),
  };
}

export function buildTaskSelection(tasks: CommandCenterTask[], options: CommandCenterTaskListOptions, query: string): TuiSelection {
  const needle = query.toLowerCase();
  const items = tasks
    .filter((task) => !needle || [task.title, task.id, taskIdentity(task)].some((value) => value.toLowerCase().includes(needle)))
    .sort((left, right) => right.updatedAt - left.updatedAt)
    .map(taskItem);
  const scope = options.all ? "all workspaces" : options.workspace ? options.workspace : "this workspace";
  return {
    emptyMessage: `No ${options.status === "archived" ? "archived " : ""}tasks found for ${scope}.`,
    filterable: true,
    help: "Type to filter, Up/Down choose, Enter opens, Esc cancels. /tasks archive <id> hides a task.",
    items,
    placement: "composer",
    prompt: `Tasks (${options.status ?? "active"}, ${scope}).`,
    title: "Tasks",
  };
}

/** A task by full id or unique prefix of at least 6 characters, among every workspace. */
export async function findTask(deps: CommandCenterDeps, id: string): Promise<CommandCenterTask | string> {
  const tasks = await deps.listTasks!({ all: true, status: "all", limit: 0 });
  const exact = tasks.find((task) => task.id === id);
  if (exact) return exact;
  if (id.length < TASK_ID_MIN_PREFIX) return `No task with the id ${id}. Give the full id or at least ${TASK_ID_MIN_PREFIX} characters.`;
  const matches = tasks.filter((task) => task.id.startsWith(id));
  if (matches.length === 1) return matches[0]!;
  return matches.length === 0 ? `No task with the id ${id}.` : `${matches.length} tasks start with ${id}. Give more of the id.`;
}

export function openRefusal(task: CommandCenterTask): string | undefined {
  if (task.workspaceIdentity?.trim()) {
    return `This task belongs to the workspace ${task.workspaceIdentity.trim()}. Open it from the Orvlet window that owns that workspace.`;
  }
  if (task.archived) return `This task is archived. Unarchive it first: /tasks unarchive ${task.id}.`;
  return undefined;
}

export async function handleTasksCommand(
  args: string,
  deps: CommandCenterDeps,
  openTask: (sessionId: string, workingDirectory?: string) => Promise<TuiSubmitPromptResult>,
): Promise<TuiSubmitPromptResult> {
  const mode = deps.getMode?.();
  const parsed = parseTaskArgs(args);
  if (parsed.kind === "invalid") return { mode, response: TASKS_USAGE, exitCode: 1 };
  if (parsed.kind === "stop") return { mode, response: "Stop the active turn in its owning terminal UI with /tasks stop.", exitCode: 1 };
  if (parsed.kind === "new" || parsed.kind === "rename") {
    if (!deps.interactive) return { mode, response: "This command is only available in the terminal UI.", exitCode: 1 };
    if (!parsed.title.trim() || parsed.title.length > 256 || /\p{Cc}/u.test(parsed.title)) {
      return { mode, response: "A task title must contain 1–256 characters and no control characters.", exitCode: 1 };
    }
    if (parsed.kind === "new") {
      if (!deps.newApp) return { mode, response: "Creating tasks is not available in this client.", exitCode: 1 };
      const app = await deps.newApp(parsed.title);
      return { mode, sessionId: app.sessionId, traceId: app.traceId, resetSessionProjection: true,
        locale: app.getLocale?.(), model: app.getModel?.(), theme: app.getTheme?.(), thoughtLevel: app.getThoughtLevel?.(),
        response: `Created ${parsed.title} (${app.sessionId}).` };
    }
  }
  if (!deps.listTasks) return { mode, response: "The task list is not available in this client.", exitCode: 1 };
  if (parsed.kind === "list") {
    const tasks = await deps.listTasks(parsed.options);
    if (!deps.interactive) {
      const selection = buildTaskSelection(tasks, parsed.options, parsed.query);
      const lines = selection.items.map((item) => formatTaskLine(tasks.find((task) => task.id === item.id)!));
      return { mode, response: lines.length > 0 ? lines.join("\n") : selection.emptyMessage };
    }
    return { mode, response: "Select a task to open.", selection: buildTaskSelection(tasks, parsed.options, parsed.query) };
  }
  const found = await findTask(deps, parsed.id);
  if (typeof found === "string") return { mode, response: found, exitCode: 1 };
  if (parsed.kind === "rename") {
    const refusal = openRefusal(found);
    if (refusal) return { mode, response: refusal, exitCode: 1 };
    if (deps.currentSessionId?.() !== found.id) return { mode, response: `Open this task before renaming it: /tasks open ${found.id}.`, exitCode: 1 };
    const app = await deps.getApp();
    if (!app.setCustomSessionTitle) return { mode, response: "Renaming is not available in this client.", exitCode: 1 };
    await app.setCustomSessionTitle({ title: parsed.title });
    return { mode, response: `Renamed ${found.id} to ${parsed.title}.` };
  }
  if (parsed.kind === "open") {
    if (!deps.interactive) return { mode, response: `Open it in the TUI with /tasks open ${found.id}.`, exitCode: 1 };
    const refusal = openRefusal(found);
    if (refusal) return { mode, response: refusal, exitCode: 1 };
    return await openTask(found.id, found.directory);
  }
  if (parsed.kind === "delete") {
    if (found.workspaceIdentity?.trim()) return { mode, response: "Delete this task in the window that owns its workspace.", exitCode: 1 };
    if (deps.currentSessionId?.() === found.id) return { mode, response: "Open another task before deleting this one.", exitCode: 1 };
    if (!deps.deleteTask) return { mode, response: "Task deletion is not available in this client.", exitCode: 1 };
    await deps.deleteTask(found.id);
    return { mode, response: `Deleted ${found.title || found.id}. Git worktrees and audit history were preserved.` };
  }
  if (!deps.setTaskArchived) return { mode, response: "Archiving is not available in this client.", exitCode: 1 };
  if (found.workspaceIdentity?.trim()) {
    return { mode, response: `This task belongs to ${found.workspaceIdentity.trim()}. Change its archive state in the window that owns that workspace.`, exitCode: 1 };
  }
  const archive = parsed.kind === "archive";
  if (archive && deps.currentSessionId?.() === found.id) {
    return { mode, response: "Open another task before archiving this one.", exitCode: 1 };
  }
  if (found.archived === archive) {
    return { mode, response: `The task ${found.title || found.id} is already ${archive ? "archived" : "active"}.` };
  }
  await deps.setTaskArchived(found.id, archive);
  return {
    mode,
    response: archive
      ? `Archived ${found.title || found.id}. /tasks --status archived lists it; /tasks unarchive ${found.id} restores it.`
      : `Unarchived ${found.title || found.id}.`,
  };
}
