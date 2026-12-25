// Coding-agent panes restored after the Mac restarts (specs/agent-pane-restart-restore.md): the
// record file, the offer shape and the agents' resume commands. Pure.
import { z } from "zod";

export const AGENT_PANE_RESTORE_MAX_RECORDS = 32;
export const AGENT_PANE_RESTORE_SCROLLBACK_CHARS = 64 * 1024;
export const AGENT_SESSION_ID = /^[A-Za-z0-9-]{8,64}$/u;

export const agentPaneRestoreRecordSchema = z
  .object({
    /** The terminal host session the pane ran in. */
    hostSessionId: z.string().min(1).max(200),
    workspaceKey: z.string().min(1).max(4096),
    cwd: z.string().min(1).max(4096),
    agentId: z.string().regex(/^[a-z0-9-]{1,64}$/u),
    label: z.string().max(200),
    startedAt: z.number().int().nonnegative(),
    sessionId: z.string().regex(AGENT_SESSION_ID).optional(),
    scrollback: z.string().max(AGENT_PANE_RESTORE_SCROLLBACK_CHARS).optional(),
    savedAt: z.number().int().nonnegative().optional(),
    reason: z.enum(["started", "periodic", "shutdown", "quit"]).optional(),
  })
  .strict();
export type AgentPaneRestoreRecord = z.infer<typeof agentPaneRestoreRecordSchema>;

export const agentPaneRestoreFileSchema = z
  .object({ version: z.literal(1), records: z.array(agentPaneRestoreRecordSchema).max(AGENT_PANE_RESTORE_MAX_RECORDS) })
  .strict();

/** What the offer shows for one pane. */
export interface AgentPaneRestoreOffer {
  hostSessionId: string;
  agentId: string;
  label: string;
  cwd: string;
  /** The agent's own session can be resumed. */
  resumable: boolean;
  savedAt?: number;
}

export interface AgentPaneRestoreLaunch {
  hostSessionId: string;
  launchId: string;
  title: string;
  cwd: string;
}

export interface AgentPaneRestoreOutcome {
  launched: AgentPaneRestoreLaunch[];
  failed: Array<{ hostSessionId: string; label: string; message: string }>;
}

/** Agents Orvlet can resume by their session id, and how. */
export const AGENT_RESUME_ADAPTERS: Readonly<Record<string, (sessionId: string) => string[]>> = {
  "claude-code": (sessionId) => ["--resume", sessionId],
  codex: (sessionId) => ["resume", sessionId],
};

export function agentResumeArgs(agentId: string, sessionId: string | undefined): string[] | undefined {
  if (!sessionId || !AGENT_SESSION_ID.test(sessionId)) return undefined;
  return AGENT_RESUME_ADAPTERS[agentId]?.(sessionId);
}

/** The lines shown above a restored pane's live output. */
export function agentPaneRestorePrelude(input: { label: string; scrollback?: string; resumedSessionId?: string }): string {
  const notice = input.resumedSessionId
    ? `Resuming ${input.label} session ${input.resumedSessionId}.`
    : `${input.label} cannot resume a session; it started fresh.`;
  const scrollback = input.scrollback ? `${input.scrollback}\r\n` : "";
  return `${scrollback}\r\n[Restored after the Mac restarted. ${notice}]\r\n`;
}
