// Host-side reads shared by the insights report, memory reorganization and Second look
// (specs/task-history-insights.md, specs/memory-reorganize.md, specs/second-look.md): the project's
// saved tasks through the workspace agent, the project memory folder exactly as the CLI derives it,
// the user's memory exclusions, and a completion on the model the user chose.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import type { ModelSelection, OrvletMessageWithParts, OrvletSessionInfo } from "@orvlet/shared";
import type { IOrvletAgentService } from "../orvlet-agent/orvletAgent.js";

export interface ProjectTarget {
  workspacePath: string;
  workspaceIdentity?: string;
}

export type HistoryAgent = Pick<IOrvletAgentService, "listSessions" | "readSession" | "generateWorkspaceText">;

const CHILD_KINDS = new Set(["workflow_child", "subagent_child", "nested_workflow_child", "selection_side_chat"]);

export function projectKey(target: ProjectTarget): string {
  return target.workspaceIdentity?.trim() || target.workspacePath;
}

export function agentTarget(target: ProjectTarget): ProjectTarget {
  return {
    workspacePath: target.workspacePath,
    ...(target.workspaceIdentity?.trim() ? { workspaceIdentity: target.workspaceIdentity.trim() } : {}),
  };
}

/** `<data root>/cli/memories/projects/<slug>-<hash>/memory`, as `resolveProjectMemoryRoot` in the CLI core. */
export function projectMemoryDir(dataRoot: string, target: ProjectTarget): string {
  const identity = target.workspaceIdentity?.trim();
  const normalized = resolve(target.workspacePath);
  const hash = createHash("sha256").update(identity || normalized).digest("hex").slice(0, 16);
  const slug = identity
    ? "project"
    : basename(normalized).toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "project";
  return join(dataRoot, "cli", "memories", "projects", `${slug}-${hash}`, "memory");
}

/** The user's phrase and task exclusions from `.memory-state.json`; none when the file is absent or unreadable. */
export async function readMemoryExclusions(memoryDir: string): Promise<{ phrases: string[]; taskIds: Set<string> }> {
  const phrases: string[] = [];
  const taskIds = new Set<string>();
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(join(memoryDir, ".memory-state.json"), "utf8"));
  } catch {
    return { phrases, taskIds };
  }
  const list = (parsed as { exclusions?: unknown }).exclusions;
  for (const entry of Array.isArray(list) ? list : []) {
    const value = entry as { kind?: unknown; phrase?: unknown; taskId?: unknown };
    if (value.kind === "phrase" && typeof value.phrase === "string" && value.phrase.trim()) phrases.push(value.phrase.trim());
    if ((value.kind === "task" || value.kind === "sourceDeleted") && typeof value.taskId === "string") taskIds.add(value.taskId);
  }
  return { phrases, taskIds };
}

/** The project's saved main tasks, newest first (temporary chats are never listed by the agent). */
export async function listProjectTasks(agent: HistoryAgent, target: ProjectTarget, limit: number): Promise<OrvletSessionInfo[]> {
  const sessions = await agent.listSessions({ ...agentTarget(target), limit: Math.max(limit * 2, limit) });
  return sessions
    .filter((session) => !CHILD_KINDS.has(session.sessionKind))
    .sort((left, right) => right.updatedAt - left.updatedAt)
    .slice(0, limit);
}

/** One task's messages; the user asked for this, so the read may start the project's agent. */
export async function readTaskMessages(
  agent: HistoryAgent,
  target: ProjectTarget,
  sessionId: string,
  runtimePolicy: "start-if-needed" | "existing-only" = "start-if-needed",
): Promise<OrvletMessageWithParts[]> {
  const snapshot = await agent.readSession({ ...agentTarget(target), sessionId, runtimePolicy });
  return snapshot.messages;
}

/** Plain text of a task's conversation: user and assistant text, in order. */
export function taskConversationText(messages: readonly OrvletMessageWithParts[]): string {
  const lines: string[] = [];
  for (const message of messages) {
    const text = message.parts
      .map((part) => (part.type === "text" && typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : ""))
      .filter(Boolean)
      .join("\n")
      .trim();
    if (text) lines.push(`${message.info.role === "user" ? "User" : "Assistant"}: ${text}`);
  }
  return lines.join("\n");
}

export type PlainCompletion = (request: { system: string; user: string; signal?: AbortSignal; maxOutputTokens?: number }) => Promise<{
  text: string;
  selection: ModelSelection;
  attemptedToolCall: boolean;
  usage?: { promptTokens: number; completionTokens: number };
}>;

/**
 * A completion on the model the user chose, through the workspace agent's `generateWorkspaceText`
 * with system and user messages only: no tools are offered (the same path as commit messages).
 */
export function createWorkspaceCompletion(options: {
  agent: Pick<IOrvletAgentService, "generateWorkspaceText">;
  target: ProjectTarget;
  readSelection: () => Promise<ModelSelection | null | undefined>;
  querySource: string;
  requestTimeoutMs?: number;
}): PlainCompletion {
  return async ({ system, user, signal, maxOutputTokens }) => {
    const selection = await options.readSelection();
    if (!selection) throw new Error("Choose a model first: there is no model selected for this project.");
    const result = await options.agent.generateWorkspaceText({
      ...agentTarget(options.target),
      selection,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      querySource: options.querySource,
      maxOutputTokens: maxOutputTokens ?? 1_200,
      requestTimeoutMs: options.requestTimeoutMs ?? 600_000,
      ...(signal ? { signal } : {}),
    });
    const input = result.usage?.inputTokens;
    const output = result.usage?.outputTokens;
    return {
      text: result.text,
      selection: result.selection,
      attemptedToolCall: (result.toolCalls?.length ?? 0) > 0,
      ...(input !== undefined || output !== undefined ? { usage: { promptTokens: input ?? 0, completionTokens: output ?? 0 } } : {}),
    };
  };
}
