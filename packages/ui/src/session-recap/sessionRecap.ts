// Session recap (specs/session-recap.md): a short, local summary of the rows a task produced since
// the user last looked. Pure: no model call and no I/O.
import type { ConversationRow, ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";

export interface SessionRecap {
  since: number;
  turnCount: number;
  toolCallCount: number;
  /** The three most used tools, busiest first. */
  topTools: Array<{ name: string; count: number }>;
  filesChanged: number;
  failedToolCalls: number;
  subagentsStarted: number;
  /** The latest turn brief, else the first line of the latest assistant message; absent when private. */
  latest?: string;
  waiting?: "approval" | "answer" | "working";
}

const LATEST_MAX_CHARS = 200;

function firstLine(text: string): string {
  const line = text.trim().split(/\r?\n/u, 1)[0]?.trim() ?? "";
  return line.length > LATEST_MAX_CHARS ? `${line.slice(0, LATEST_MAX_CHARS - 1)}…` : line;
}

function changedFiles(row: Extract<ConversationRow, { kind: "toolCall" }>): string[] {
  const displays = [row.display, row.output?.display] as Array<{ kind?: string; filePath?: string; files?: Array<{ filePath: string }> } | undefined>;
  return displays.flatMap((display) => {
    if (display?.kind === "file_diff" && display.filePath) return [display.filePath];
    if (display?.kind === "file_diffs" && Array.isArray(display.files)) return display.files.map((file) => file.filePath);
    return [];
  });
}

export function buildSessionRecap(
  rows: readonly ConversationRow[],
  since: number,
  snapshot?: Pick<ConversationSnapshot, "pendingInteractions" | "control"> | null,
): SessionRecap | null {
  const fresh = rows.filter((row) => row.createdAt > since);
  if (fresh.length === 0) return null;
  const turns = new Set<string>();
  const tools = new Map<string, number>();
  const files = new Set<string>();
  let toolCallCount = 0;
  let failedToolCalls = 0;
  let subagentsStarted = 0;
  let latestText: string | undefined;
  let latestBrief: string | undefined;
  for (const row of fresh) {
    turns.add(row.turnId);
    if (row.kind === "toolCall") {
      toolCallCount += 1;
      tools.set(row.toolName, (tools.get(row.toolName) ?? 0) + 1);
      if (row.status === "error") failedToolCalls += 1;
      for (const path of changedFiles(row)) files.add(path);
    } else if (row.kind === "subagent") {
      subagentsStarted += 1;
    } else if (row.kind === "assistantText") {
      // Private rows are counted, never quoted.
      if (!row.privateShell && row.text.trim()) latestText = firstLine(row.text);
    } else if (row.kind === "turnHeader") {
      if (row.brief?.status === "ready" && row.brief.text && !row.privateShell) latestBrief = firstLine(row.brief.text);
    }
  }
  const topTools = [...tools.entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .slice(0, 3)
    .map(([name, count]) => ({ name, count }));
  const pending = snapshot?.pendingInteractions ?? [];
  const waiting = pending.some((item) => item.kind === "permission")
    ? ("approval" as const)
    : pending.some((item) => item.kind === "userInput")
      ? ("answer" as const)
      : snapshot?.control.phase === "running"
        ? ("working" as const)
        : undefined;
  const latest = latestBrief ?? latestText;
  return {
    since,
    turnCount: turns.size,
    toolCallCount,
    topTools,
    filesChanged: files.size,
    failedToolCalls,
    subagentsStarted,
    ...(latest ? { latest } : {}),
    ...(waiting ? { waiting } : {}),
  };
}

const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

/** The recap's lines, as the card shows them. */
export function formatSessionRecap(recap: SessionRecap, formatTime: (epochMs: number) => string): { heading: string; facts: string[]; latest?: string; waiting?: string } {
  const facts: string[] = [plural(recap.turnCount, "turn")];
  if (recap.toolCallCount > 0) {
    facts.push(`${plural(recap.toolCallCount, "tool call")}: ${recap.topTools.map((tool) => `${tool.name} ${tool.count}`).join(", ")}`);
  }
  if (recap.filesChanged > 0) facts.push(`${plural(recap.filesChanged, "file")} changed`);
  if (recap.failedToolCalls > 0) facts.push(`${plural(recap.failedToolCalls, "failed tool call")}`);
  if (recap.subagentsStarted > 0) facts.push(`${plural(recap.subagentsStarted, "subagent")} started`);
  const waiting =
    recap.waiting === "approval"
      ? "Waiting for your approval"
      : recap.waiting === "answer"
        ? "Waiting for your answer"
        : recap.waiting === "working"
          ? "Still working"
          : undefined;
  return {
    heading: `While you were away (since ${formatTime(recap.since)})`,
    facts,
    ...(recap.latest ? { latest: recap.latest } : {}),
    ...(waiting ? { waiting } : {}),
  };
}

/** Whether the only new rows are the user's own input (nothing to recap). */
export function recapHasAgentActivity(rows: readonly ConversationRow[], since: number): boolean {
  return rows.some((row) => row.createdAt > since && row.kind !== "userInput" && row.kind !== "turnHeader");
}
