// Short-lived, one-use codes that let an already allowlisted chat join an existing task.
// The registry stays in Main memory; it carries only a session id, never conversation content.
import { randomInt } from "node:crypto";

const CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const CODE_LENGTH = 8;
export const AGENT_CONTEXT_LINK_TTL_MS = 10 * 60_000;
export const AGENT_CONTEXT_LINK_MAX_PENDING = 64;

export interface AgentContextLinkCode {
  code: string;
  expiresAt: number;
}

export interface AgentContextLinkTarget {
  taskId: string;
  workspace: string;
}

interface PendingLink extends AgentContextLinkTarget {
  expiresAt: number;
}

export interface AgentContextLinkCodeOptions {
  now?: () => number;
  pick?: (max: number) => number;
}

/** Owns one-use, expiring task-link codes in the desktop Main process. */
export class AgentContextLinkCodes {
  private readonly pending = new Map<string, PendingLink>();
  private readonly now: () => number;
  private readonly pick: (max: number) => number;

  constructor(options: AgentContextLinkCodeOptions = {}) {
    this.now = options.now ?? Date.now;
    this.pick = options.pick ?? ((max) => randomInt(max));
  }

  issue(taskId: string, workspace: string): AgentContextLinkCode | null {
    this.prune();
    if (!taskId || taskId.length > 128 || !workspace || workspace.length > 4_096 || this.pending.size >= AGENT_CONTEXT_LINK_MAX_PENDING) return null;
    for (let attempt = 0; attempt < 16; attempt += 1) {
      const code = this.makeCode();
      if (this.pending.has(code)) continue;
      const expiresAt = this.now() + AGENT_CONTEXT_LINK_TTL_MS;
      this.pending.set(code, { taskId, workspace, expiresAt });
      return { code, expiresAt };
    }
    return null;
  }

  /** Consumes a code atomically. A stale or unresolvable task cannot replay it. */
  consume(input: string): AgentContextLinkTarget | null {
    this.prune();
    const code = normalizeAgentContextLinkCode(input);
    if (!code) return null;
    const pending = this.pending.get(code);
    if (!pending) return null;
    this.pending.delete(code);
    return { taskId: pending.taskId, workspace: pending.workspace };
  }

  clear(): void {
    this.pending.clear();
  }

  private makeCode(): string {
    let code = "";
    for (let index = 0; index < CODE_LENGTH; index += 1) {
      code += CODE_ALPHABET[this.pick(CODE_ALPHABET.length)] ?? CODE_ALPHABET[0];
    }
    return code;
  }

  private prune(): void {
    const now = this.now();
    for (const [code, pending] of this.pending) if (pending.expiresAt <= now) this.pending.delete(code);
  }
}

export function normalizeAgentContextLinkCode(input: string): string | null {
  const normalized = input.trim().replaceAll("-", "").toUpperCase();
  if (normalized.length !== CODE_LENGTH || [...normalized].some((character) => !CODE_ALPHABET.includes(character))) return null;
  return normalized;
}
