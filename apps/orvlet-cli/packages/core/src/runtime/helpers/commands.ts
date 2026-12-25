import { RewindScope } from "../deps.js";
import type { MessageId } from "../deps.js";
import type { ParsedRewindCommand } from "../types.js";

/** `/compact --up-to=<messageId>`: "Summarize up to here" (specs/partial-compaction.md). */
const COMPACT_UP_TO_PREFIX = "--up-to=";
/** `/compact --mode=clear` or `/clear`: in-place fresh provider context cut. */
const COMPACT_CLEAR_MODE_FLAG = "--mode=clear";

export function parseCompactCommand(input: string): string | undefined | null {
  const trimmed = input.trim();
  if (trimmed === "/compact" || trimmed === "/clear") {
    return undefined;
  }
  if (trimmed.startsWith("/compact ")) {
    let instructions = trimmed.slice("/compact ".length).trim();
    if (instructions.startsWith(COMPACT_UP_TO_PREFIX)) instructions = instructions.replace(/^\S+\s*/u, "");
    if (instructions.startsWith(COMPACT_CLEAR_MODE_FLAG)) instructions = instructions.replace(/^\S+\s*/u, "");
    return instructions.length > 0 ? instructions : undefined;
  }
  return null;
}

/** Whether a `/compact` or `/clear` command requests an in-place fresh-context clear. */
export function parseCompactMode(input: string): "summarize" | "clear" {
  const trimmed = input.trim();
  if (trimmed === "/clear") return "clear";
  if (/^\/compact(?:\s+\S+)*\s+--mode=clear(?:\s|$)/u.test(trimmed)) return "clear";
  return "summarize";
}

/** The message id of `/compact --up-to=<messageId> [instructions]`, else null. */
export function parseCompactUpToMessageId(input: string): MessageId | null {
  const match = /^\/compact\s+--up-to=(\S+)/u.exec(input.trim());
  return match ? (match[1] as MessageId) : null;
}

export function formatCompactUpToCommand(messageId: string): string {
  return `/compact ${COMPACT_UP_TO_PREFIX}${messageId}`;
}

export function parseRewindCommand(input: string): ParsedRewindCommand | null {
  const trimmed = input.trim();
  if (trimmed === "/fork") {
    return { action: "fork" };
  }
  if (trimmed.startsWith("/fork ")) {
    const args = trimmed.slice("/fork ".length).trim();
    return parseForkCommandArgs(args);
  }
  if (trimmed === "/rewind") {
    return { action: "status" };
  }
  if (!trimmed.startsWith("/rewind ")) {
    return null;
  }

  const args = trimmed.slice("/rewind ".length).trim();
  if (args.length === 0 || args === "status" || args === "help" || args === "-h") {
    return { action: "status" };
  }
  if (args === "fork") {
    return { action: "fork" };
  }
  if (args.startsWith("fork ")) {
    return parseForkCommandArgs(args.slice("fork ".length).trim());
  }
  if (args.startsWith("cascade ")) {
    const cascadeCommand = parseMessageRewindArgs(args.slice("cascade ".length).trim());
    if (cascadeCommand?.action === "message") {
      return {
        ...cascadeCommand,
        action: "cascade-message",
      };
    }
  }
  const messageCommand = parseMessageRewindArgs(args);
  if (messageCommand) {
    return messageCommand;
  }
  if (args === "latest") {
    return { action: "apply" };
  }

  return {
    action: "apply",
    targetCheckpointId: args,
  };
}

function parseMessageRewindArgs(args: string): ParsedRewindCommand | null {
  const parts = args.split(/\s+/).filter(Boolean);
  if (parts.length !== 2) return null;

  const scope = rewindScopeFromCommand(parts[0]!);
  if (!scope) return null;

  return {
    action: "message",
    scope,
    targetMessageId: parts[1]! as MessageId,
  };
}

function rewindScopeFromCommand(value: string): RewindScope | undefined {
  switch (value) {
    case "conversation":
    case "message":
      return RewindScope.Conversation;
    case "code":
    case "workspace":
      return RewindScope.Workspace;
    case "both":
      return RewindScope.Both;
    default:
      return undefined;
  }
}

function parseForkCommandArgs(args: string): ParsedRewindCommand {
  if (args.length === 0 || args === "latest") {
    return { action: "fork" };
  }
  return {
    action: "fork",
    targetCheckpointId: args,
  };
}

/** `/reload` re-reads the task's instructions, skills and memory index (specs/reload-command.md). */
export function isReloadCommand(input: string): boolean {
  return input.trim() === "/reload";
}

/** `/reset-cache` starts a fresh provider prompt cache (specs/provider-neutral-models.md). */
export function isResetCacheCommand(input: string): boolean {
  return input.trim() === "/reset-cache";
}

export interface ParsedHandoffFileCommand {
  readonly relativeFilePath?: string;
  readonly note?: string;
}

/**
 * `/handoff-file [--file=<path>] [note]`: opt-in explicit Markdown state-file fresh-session
 * handoff command (specs/compact-prompt-profiles-and-state-handoff.md, ledger row #3280).
 */
export function parseHandoffFileCommand(input: string): ParsedHandoffFileCommand | null {
  const trimmed = input.trim();
  if (trimmed === "/handoff-file") return {};
  if (!trimmed.startsWith("/handoff-file ")) return null;
  let rest = trimmed.slice("/handoff-file ".length).trim();
  if (!rest) return {};
  let relativeFilePath: string | undefined;
  const fileFlag = /^--file=(\S+)(?:\s+([\s\S]*))?$/u.exec(rest);
  if (fileFlag) {
    relativeFilePath = fileFlag[1]!.trim();
    rest = (fileFlag[2] ?? "").trim();
  }
  return {
    ...(relativeFilePath ? { relativeFilePath } : {}),
    ...(rest ? { note: rest } : {}),
  };
}
