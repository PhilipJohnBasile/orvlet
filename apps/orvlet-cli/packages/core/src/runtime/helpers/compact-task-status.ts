import {
  systemReminderAttachmentEntry,
  type RuntimeAttachmentEntry,
} from "../../agent/message-history.js";
import type { RuntimeTaskSnapshot } from "../../runtime-task/registry.js";

/** Recently finished subagents are restated within this window so the model does not lose them. */
const ENDED_AGENT_RESTATE_WINDOW_MS = 30_000;
const SHELL_DESCRIPTION_MAX_CHARS = 200;
const SHELL_COMMAND_MAX_CHARS = 500;
const STOPPED_STATUSES = new Set<RuntimeTaskSnapshot["status"]>(["killed", "cancelled", "stopped"]);
// Invisible/non-printable Unicode classes: lone surrogates, format chars, private-use, unassigned, and Default_Ignorable.
const INVISIBLE_CHARS = /[\p{Cs}\p{Cf}\p{Co}\p{Cn}\p{Default_Ignorable_Code_Point}]/gu;

export type CompactTaskStatusSnapshot = RuntimeTaskSnapshot & {
  /** Optional raw shell command associated with a backgrounded `local_bash` task. */
  command?: string;
};

/**
 * Re-announces currently running background subagents, recently ended subagents (within 30s),
 * and running background shells after compaction so the model never spawns duplicate jobs.
 * Agents are listed first, followed by shells, preserving registration order within each group.
 */
export function buildCompactTaskStatusEntries(input: {
  tasks: readonly CompactTaskStatusSnapshot[];
  branchGeneration: number;
  now: Date;
  /** True when the continuation tool list includes `SendMessage`. */
  canContinueAgent: boolean;
  /** True when the continuation tool list includes `Read` or `Bash` to inspect output files. */
  canReadOutputFile: boolean;
}): RuntimeAttachmentEntry[] {
  const current = input.tasks.filter(
    (task) => (task.branchGeneration ?? input.branchGeneration) === input.branchGeneration,
  );
  const agents = current.flatMap((task) => {
    const text = agentStatusText(task, input);
    return text === undefined ? [] : [text];
  });
  const shells = current.flatMap((task) => {
    const text = shellStatusText(task, input.canReadOutputFile);
    return text === undefined ? [] : [text];
  });
  return [...agents, ...shells].map((text) => systemReminderAttachmentEntry("task_status", text));
}

function agentStatusText(
  task: CompactTaskStatusSnapshot,
  input: { now: Date; canContinueAgent: boolean },
): string | undefined {
  if (task.type !== "local_agent") return undefined;
  const id = escapeText(task.taskId);
  const description = escapeText(task.description ?? "");
  if (task.status === "running") {
    return [
      `Background agent "${description}" (${id}) is still running.`,
      `Do NOT spawn a duplicate. You will be notified when it completes.${
        input.canContinueAgent
          ? " Send it a message with SendMessage if you need a progress report before then."
          : ""
      }`,
    ].join(" ");
  }
  const completedAt = task.completedAt?.getTime();
  if (
    completedAt === undefined ||
    input.now.getTime() - completedAt >= ENDED_AGENT_RESTATE_WINDOW_MS
  ) {
    return undefined;
  }
  if (STOPPED_STATUSES.has(task.status)) {
    return `Task "${description}" (${id}) was stopped.`;
  }
  return [
    `Task ${id}`,
    "(type: local_agent)",
    `(status: ${escapeText(task.status)})`,
    `(description: ${description})`,
    ...(task.error ? [`Delta: ${escapeText(task.error)}`] : []),
    ...(input.canContinueAgent
      ? ["Send it a message with SendMessage to retrieve its result."]
      : []),
  ].join(" ");
}

function shellStatusText(
  task: CompactTaskStatusSnapshot,
  canReadOutputFile: boolean,
): string | undefined {
  if (task.type !== "local_bash" || task.status !== "running" || task.isBackgrounded !== true) {
    return undefined;
  }
  const description = escapeText(
    truncate(oneLine(task.description ?? ""), SHELL_DESCRIPTION_MAX_CHARS),
  );
  const command =
    task.command === undefined
      ? ""
      : ` (command, shown on one line: \`${escapeText(truncate(oneLine(task.command), SHELL_COMMAND_MAX_CHARS))}\`)`;
  return [
    `Background shell ${escapeText(task.taskId)} ("${description}") is still running${command}.`,
    "Do not start it again; to restart it, stop it with TaskStop first.",
    ...(canReadOutputFile && task.outputFile
      ? [`You can read its output at ${escapePath(task.outputFile)}.`]
      : []),
  ].join(" ");
}

function oneLine(text: string): string {
  const visible = Array.from(text.replace(INVISIBLE_CHARS, ""))
    .filter((char) => !isControlChar(char) || isWhitespaceControl(char))
    .join("");
  return visible.replace(/\s+/gu, " ").trim();
}

function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let kept = text.slice(0, maxChars);
  // Never split a UTF-16 surrogate pair at the truncation boundary.
  const last = kept.charCodeAt(kept.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) kept = kept.slice(0, -1);
  return `${kept}\u2026 [+${text.length - kept.length} chars]`;
}

function escapeText(text: string): string {
  return escapeControlChars(
    text
      .replace(INVISIBLE_CHARS, "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;"),
  );
}

function escapePath(path: string): string {
  return escapeControlChars(path.replaceAll("<", "&lt;").replaceAll(">", "&gt;"));
}

function escapeControlChars(text: string): string {
  return Array.from(text, (char) =>
    isControlChar(char) || char === "\u2028" || char === "\u2029"
      ? `&#${char.charCodeAt(0)};`
      : char,
  ).join("");
}

function isControlChar(char: string): boolean {
  const code = char.charCodeAt(0);
  return code <= 0x1f || (code >= 0x7f && code <= 0x9f);
}

function isWhitespaceControl(char: string): boolean {
  const code = char.charCodeAt(0);
  return code >= 0x09 && code <= 0x0d;
}
