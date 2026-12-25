// Tracks nested Claude Code subagent turns (`Agent` / `Task` tool_use + `parent_tool_use_id` messages)
// and answers control-channel tool permission prompts (specs/external-agents.md, rows 3236 & 3103).
import type {
  ExternalAgentChildState,
  ExternalAgentChildStep,
} from "@orvlet/contracts";
import { MAX_EXTERNAL_AGENT_CHILD_STEPS } from "@orvlet/shared/external-agent-children";
import { asRecord } from "./acp-wire.js";
import { claudeToolUseToToolCall } from "./claude-tools.js";

const CLAUDE_SUBAGENT_TOOLS = new Set(["Agent", "Task", "subagent"]);

function trimmed(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const next = value.trim();
  return next.length > 0 ? next : undefined;
}

export function claudeResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      const record = asRecord(part);
      return record.type === "text" && typeof record.text === "string" ? record.text : "";
    })
    .filter(Boolean)
    .join("\n");
}

export class ClaudeSubagentTracker {
  private readonly children = new Map<string, ExternalAgentChildState>();
  private readonly childGenerations = new Map<string, number>();
  private generation = 0;

  beginPrompt(): void {
    this.generation++;
  }

  has(toolUseId: string): boolean {
    return this.childGenerations.get(toolUseId) === this.generation;
  }

  /** Starts tracking an `Agent` or `Task` tool_use block on the parent assistant turn. */
  onParentToolUse(block: Record<string, unknown>): ExternalAgentChildState[] | null {
    const id = wireId(block.id);
    const name = trimmed(block.name);
    if (!name || !CLAUDE_SUBAGENT_TOOLS.has(name)) return null;
    if (!id || this.children.has(id)) return [];
    const input = asRecord(block.input);
    const role =
      trimmed(input.subagent_type) ??
      trimmed(input.role) ??
      trimmed(input.agentType) ??
      trimmed(input.agent);
    const title = trimmed(input.description) ?? trimmed(input.title);
    const prompt = trimmed(input.prompt) ?? trimmed(input.task);
    const nativeSessionId = wireId(input.session_id) ?? wireId(input.childSessionId);
    const child: ExternalAgentChildState = {
      id,
      rawChildId: id,
      sourceKind: nativeSessionId ? "native_child_session" : "task_tool",
      ...(nativeSessionId ? { nativeSessionId } : {}),
      ...(role ? { role } : {}),
      ...(title ? { title } : {}),
      ...(prompt ? { prompt } : {}),
      status: "in_progress",
      steps: [],
    };
    this.children.set(id, child);
    this.childGenerations.set(id, this.generation);
    return [child];
  }

  /** Records nested `assistant` blocks carrying `parent_tool_use_id` inside the owning child. */
  onNestedAssistant(parentToolUseId: string, message: Record<string, unknown>, sessionId?: string): ExternalAgentChildState | null {
    let current = this.children.get(parentToolUseId);
    if (!this.has(parentToolUseId) || !current || current.status !== "in_progress") return null;
    if (sessionId && !current.nativeSessionId) {
      current = { ...current, nativeSessionId: sessionId };
    }
    const content = Array.isArray(message.content) ? message.content : [];
    const steps = [...current.steps];
    let stepsTruncated = current.stepsTruncated === true;
    for (const raw of content) {
      const block = asRecord(raw);
      if (block.type !== "tool_use") continue;
      const mapped = claudeToolUseToToolCall(block);
      if (!mapped) continue;
      const existingIdx = steps.findIndex((s) => s.id === mapped.id);
      const step: ExternalAgentChildStep = {
        id: mapped.id,
        title: mapped.title,
        status: "running",
      };
      if (existingIdx >= 0) {
        steps[existingIdx] = step;
      } else if (steps.length < MAX_EXTERNAL_AGENT_CHILD_STEPS) {
        steps.push(step);
      } else {
        stepsTruncated = true;
      }
    }
    const next: ExternalAgentChildState = {
      ...current,
      status: "in_progress",
      steps,
      ...(stepsTruncated ? { stepsTruncated: true } : {}),
    };
    this.children.set(parentToolUseId, next);
    return next;
  }

  /** Records nested `user` tool_result blocks carrying `parent_tool_use_id` inside the owning child. */
  onNestedToolResults(parentToolUseId: string, message: Record<string, unknown>): ExternalAgentChildState | null {
    const current = this.children.get(parentToolUseId);
    if (!this.has(parentToolUseId) || !current || current.status !== "in_progress" || !Array.isArray(message.content)) return null;
    const steps = [...current.steps];
    let changed = false;
    for (const raw of message.content) {
      const block = asRecord(raw);
      if (block.type !== "tool_result") continue;
      const stepId = wireId(block.tool_use_id);
      if (!stepId) continue;
      const idx = steps.findIndex((s) => s.id === stepId);
      if (idx < 0) continue;
      const detail = claudeResultText(block.content).trim();
      steps[idx] = {
        ...steps[idx]!,
        status: block.is_error === true ? "failed" : "completed",
        ...(detail ? { detail } : {}),
      };
      changed = true;
    }
    if (!changed) return null;
    const next: ExternalAgentChildState = { ...current, steps };
    this.children.set(parentToolUseId, next);
    return next;
  }

  /** Finalizes a tracked child when the parent receives its `tool_result`. */
  onParentToolResult(block: Record<string, unknown>): ExternalAgentChildState | null {
    const toolUseId = wireId(block.tool_use_id);
    if (!toolUseId) return null;
    const current = this.children.get(toolUseId);
    if (!this.has(toolUseId) || !current || current.status !== "in_progress") return null;
    const output = claudeResultText(block.content).trim();
    const next: ExternalAgentChildState = {
      ...current,
      status: block.is_error === true ? "failed" : "completed",
      ...(output ? { result: output } : {}),
    };
    this.children.set(toolUseId, next);
    return next;
  }
}

/** Opaque protocol IDs are never normalized or derived from display text. */
function wireId(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}
