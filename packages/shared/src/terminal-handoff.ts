/**
 * Open a task in the terminal (specs/terminal-handoff.md): the protocol shape shared by the agent
 * runtime (which answers `session/terminalHandoff`), the Host and the renderer.
 *
 * Pure: no file system or process access.
 */
import { z } from "zod";

export const TERMINAL_HANDOFF_METHOD = "session/terminalHandoff";
/** Environment variable that carries a handoff's token to the terminal program. */
export const SESSION_HANDOFF_TOKEN_ENV = "ORVLET_SESSION_HANDOFF_TOKEN";
/** v4 command failure reason while the terminal drives the task. */
export const SESSION_DRIVEN_FROM_TERMINAL_REASON = "guard.sessionDrivenFromTerminal";
export const SESSION_DRIVEN_FROM_TERMINAL_MESSAGE =
  "This task is being driven from the terminal. Hand it back to use it here.";

const sessionIdSchema = z.string().min(1).max(512);
const tokenSchema = z.string().regex(/^[A-Za-z0-9_-]{32,128}$/u);
const handoffIdSchema = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/u);
const pidSchema = z.number().int().positive().max(2_147_483_647);

/**
 * `grant` and `release` as before. `bind` (token required) records the handoff id and the process id
 * of the terminal program as soon as it exists, so the lease stays live while that program runs even
 * when the granting runtime has exited before the program claims it. `inspect` and
 * `releaseRecovered` are for a later Local Host that found a detached handoff in the terminal host
 * (specs/terminal-handoff-after-quit.md): they compare the exact handoff id and owner process and
 * never return or need the token.
 */
export const terminalHandoffParamsSchema = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("grant"), sessionId: sessionIdSchema }),
  z.strictObject({ op: z.literal("release"), sessionId: sessionIdSchema, token: tokenSchema }),
  z.strictObject({
    op: z.literal("bind"),
    sessionId: sessionIdSchema,
    token: tokenSchema,
    handoffId: handoffIdSchema,
    ownerPid: pidSchema,
  }),
  z.strictObject({ op: z.literal("inspect"), sessionId: sessionIdSchema, handoffId: handoffIdSchema, ownerPid: pidSchema }),
  z.strictObject({
    op: z.literal("releaseRecovered"),
    sessionId: sessionIdSchema,
    handoffId: handoffIdSchema,
    ownerPid: pidSchema,
  }),
]);
export type TerminalHandoffParams = z.infer<typeof terminalHandoffParamsSchema>;

export const terminalHandoffGrantResultSchema = z.strictObject({
  sessionId: sessionIdSchema,
  token: tokenSchema,
});
export type TerminalHandoffGrantResult = z.infer<typeof terminalHandoffGrantResultSchema>;

export const terminalHandoffReleaseResultSchema = z.strictObject({
  status: z.enum(["released", "stale", "stillRunning"]),
});
export type TerminalHandoffReleaseResult = z.infer<typeof terminalHandoffReleaseResultSchema>;

export const terminalHandoffBindResultSchema = z.strictObject({ status: z.enum(["bound", "stale"]) });
export type TerminalHandoffBindResult = z.infer<typeof terminalHandoffBindResultSchema>;

/** `owned`: the lease names exactly this handoff and this live owner process. Never carries the token. */
export const terminalHandoffInspectResultSchema = z.strictObject({ status: z.enum(["owned", "notOwned"]) });
export type TerminalHandoffInspectResult = z.infer<typeof terminalHandoffInspectResultSchema>;

/** Internal owner validation only; a recovery result never carries the lease token. */
/** The lease file of a handoff (`{session store folder}/session-drivers/<sessionId>.json`). */
export const sessionDriverLeaseSchema = z.strictObject({
  version: z.literal(1),
  sessionId: sessionIdSchema,
  driver: z.literal("terminal"),
  token: tokenSchema,
  grantedAt: z.number().int().nonnegative(),
  grantedByPid: z.number().int().positive(),
  claimedAt: z.number().int().nonnegative().optional(),
  claimedByPid: z.number().int().positive().optional(),
  /** Start times of the recorded processes (specs/terminal-handoff-after-quit.md, "Process identity"). */
  grantedByStart: z.string().max(64).optional(),
  claimedByStart: z.string().max(64).optional(),
  ownerStart: z.string().max(64).optional(),
  /** The handoff this lease was granted for, once bound. */
  handoffId: handoffIdSchema.optional(),
  /** The terminal program's process, bound as soon as it was created. */
  ownerPid: z.number().int().positive().optional(),
});
export type SessionDriverLease = z.infer<typeof sessionDriverLeaseSchema>;

/**
 * Whether a lease still binds its task, given a process liveness test. Process ids only; the
 * runtime's lease code also compares recorded start times (session-driver-identity.ts).
 */
export function isSessionDriverLeaseLive(lease: SessionDriverLease, isAlive: (pid: number) => boolean): boolean {
  if (lease.claimedByPid !== undefined) return isAlive(lease.claimedByPid);
  // Bound but not yet claimed: the terminal program keeps it live even after the grantor exited.
  if (lease.ownerPid !== undefined && isAlive(lease.ownerPid)) return true;
  return isAlive(lease.grantedByPid);
}

/** The process that drives the task under this lease: its claimant, else its bound owner. */
export function sessionDriverLeaseOwnerPid(lease: SessionDriverLease): number | undefined {
  return lease.claimedByPid ?? lease.ownerPid;
}

export type TerminalHandoffEntryState = "starting" | "active" | "returning";

/** What the renderer sees of a handoff (never the token). */
export interface TerminalHandoffEntry {
  handoffId: string;
  taskId: string;
  workspacePath: string;
  workspaceIdentity?: string;
  state: TerminalHandoffEntryState;
  /** Integrated terminal id once the program started. */
  terminalId?: string;
  startedAt: number;
  /** A plain message about the last problem (for example the program is still running). */
  message?: string;
}
