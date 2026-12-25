// `session/terminalHandoff` (specs/terminal-handoff.md): grants the terminal the task's session
// driver lease and drops this runtime's in-memory copy of the task, or releases the lease again.
// The lease file is the single source of truth every runtime reads.
import { dirname } from "node:path";
import type { SessionId } from "@orvlet/contracts";
import { leaseDriver, readProcessStart, recordedProcessRuns } from "../app/session-driver-identity.js";
import {
  terminalHandoffParamsSchema,
  type TerminalHandoffBindResult,
  type TerminalHandoffGrantResult,
  type TerminalHandoffInspectResult,
  type TerminalHandoffReleaseResult,
} from "@orvlet/shared/terminal-handoff";
import {
  bindSessionDriverLease,
  grantSessionDriverLease,
  removeRecoveredSessionDriverLease,
  isProcessAlive,
  readSessionDriverLease,
  removeSessionDriverLease,
  type SessionDriverLeaseOptions,
} from "../app/session-driver-lease.js";
import type { OrvletProtocolAgentServerContext } from "./server-types.js";

const HANDOFF_TASK_TYPES = new Set(["interactive", "fork"]);
const SETTLE_WAIT_MS = 5_000;
const SETTLE_POLL_MS = 100;

export class TerminalHandoffRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TerminalHandoffRefusedError";
  }
}

/** Lease options for this runtime's session store, or null without a file-backed store. */
export function sessionDriverLeaseOptionsFor(
  context: Pick<OrvletProtocolAgentServerContext, "deps">,
): SessionDriverLeaseOptions | null {
  const store = context.deps.sessionStore as Partial<{ getDatabasePath(): string }> | undefined;
  if (!store || typeof store.getDatabasePath !== "function") return null;
  return { storeDirectory: dirname(store.getDatabasePath()) };
}

function busyMessage(reason: string): string {
  switch (reason) {
    case "interaction":
      return "The task is waiting for your answer. Answer it first.";
    case "queued":
      return "The task has queued messages. Send or remove them first.";
    default:
      return "The task is still working. Wait for it to finish or stop it first.";
  }
}

async function grant(
  context: OrvletProtocolAgentServerContext,
  sessionId: string,
): Promise<TerminalHandoffGrantResult> {
  const options = sessionDriverLeaseOptionsFor(context);
  const store = context.deps.sessionStore;
  if (!options || !store) throw new TerminalHandoffRefusedError("This runtime cannot hand tasks to the terminal.");
  const session = await store.getSession(sessionId as SessionId);
  if (!session) throw new TerminalHandoffRefusedError("This task has no saved history yet.");
  const record = context.sessions.get(sessionId);
  if (record?.temporary || session.parentID || !HANDOFF_TASK_TYPES.has(session.taskType)) {
    throw new TerminalHandoffRefusedError("Only a regular task can be opened in the terminal.");
  }
  // The lease first: from here on new commands and loads of this task are refused.
  const lease = await grantSessionDriverLease(options, sessionId);
  try {
    if (context.sessions.has(sessionId)) {
      const pool = context.sessionResidentPool;
      if (!pool) throw new TerminalHandoffRefusedError("This runtime cannot hand tasks to the terminal.");
      // A turn that just ended may still be finishing (title, memory, persistence): wait briefly for
      // that work; a pending answer or queued message refuses at once.
      const deadline = Date.now() + SETTLE_WAIT_MS;
      for (;;) {
        const outcome = await pool.deactivateForHandoff(sessionId);
        if (typeof outcome !== "object") break;
        const settling = outcome.busy === "work" || outcome.busy === "operation" || outcome.busy === "deactivation";
        if (!settling || Date.now() >= deadline) throw new TerminalHandoffRefusedError(busyMessage(outcome.busy));
        await new Promise((resolve) => setTimeout(resolve, SETTLE_POLL_MS));
      }
    }
  } catch (error) {
    await removeSessionDriverLease(options, sessionId, lease.token).catch(() => false);
    throw error;
  }
  context.logger?.info("Task handed to the terminal", {
    event: "orvlet_protocol.session.terminal_handoff_granted",
    sessionId,
  });
  return { sessionId, token: lease.token };
}

async function release(
  context: OrvletProtocolAgentServerContext,
  sessionId: string,
  token: string,
  isAlive: (pid: number) => boolean,
): Promise<TerminalHandoffReleaseResult> {
  const options = sessionDriverLeaseOptionsFor(context);
  if (!options) return { status: "stale" };
  const lease = await readSessionDriverLease(options, sessionId);
  if (!lease || lease.token !== token) return { status: "stale" };
  if (
    lease.claimedByPid !== undefined &&
    lease.claimedByPid !== process.pid &&
    (await recordedProcessRuns(lease.claimedByPid, lease.claimedByStart, { isAlive, processStart: readProcessStart }))
  ) {
    return { status: "stillRunning" };
  }
  const removed = await removeSessionDriverLease(options, sessionId, token);
  context.logger?.info("Task handed back from the terminal", {
    event: "orvlet_protocol.session.terminal_handoff_released",
    sessionId,
    removed,
  });
  return { status: removed ? "released" : "stale" };
}

async function inspect(
  context: OrvletProtocolAgentServerContext,
  sessionId: string,
  binding: { handoffId: string; ownerPid: number },
  isAlive: (pid: number) => boolean,
): Promise<TerminalHandoffInspectResult> {
  const options = sessionDriverLeaseOptionsFor(context);
  if (!options) return { status: "notOwned" };
  const lease = await readSessionDriverLease(options, sessionId);
  const driver = lease ? leaseDriver(lease) : null;
  const owned =
    lease !== null &&
    lease.handoffId === binding.handoffId &&
    lease.ownerPid === binding.ownerPid &&
    driver !== null &&
    (await recordedProcessRuns(driver.pid, driver.start, { isAlive, processStart: readProcessStart }));
  return { status: owned ? "owned" : "notOwned" };
}

export async function handleTerminalHandoff(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
  isAlive: (pid: number) => boolean = isProcessAlive,
): Promise<TerminalHandoffGrantResult | TerminalHandoffReleaseResult | TerminalHandoffBindResult | TerminalHandoffInspectResult> {
  const params = terminalHandoffParamsSchema.parse(rawParams);
  switch (params.op) {
    case "grant":
      return await grant(context, params.sessionId);
    case "release":
      return await release(context, params.sessionId, params.token, isAlive);
    case "bind": {
      const options = sessionDriverLeaseOptionsFor(context);
      const bound = options
        ? await bindSessionDriverLease(options, params.sessionId, params.token, params)
        : false;
      return { status: bound ? "bound" : "stale" };
    }
    case "inspect":
      return await inspect(context, params.sessionId, params, isAlive);
    case "releaseRecovered": {
      const options = sessionDriverLeaseOptionsFor(context);
      if (!options) return { status: "stale" };
      const status = await removeRecoveredSessionDriverLease({ ...options, isAlive }, params.sessionId, params);
      context.logger?.info("Detached terminal handoff taken back", {
        event: "orvlet_protocol.session.terminal_handoff_recovered_release",
        sessionId: params.sessionId,
        released: status === "released",
      });
      return { status };
    }
  }
}
