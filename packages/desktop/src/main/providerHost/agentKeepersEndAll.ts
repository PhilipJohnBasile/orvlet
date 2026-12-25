// End all for kept external agents (specs/external-agents.md, "Keep external agents running after
// quit"): the shared rules end each keeper through its socket and handle orphans safely.
import { endAllAgentKeepers } from "@orvlet/shared/agent-keeper-control";

interface Logger {
  info(message: string): void;
  warn(message: string): void;
}

/**
 * Ends every kept external agent of this desktop home; returns how many were ended and how many
 * are still running afterwards (reported to the user).
 */
export async function endAllKeptAgents(home: string, logger: Logger): Promise<{ ended: number; stillRunning: number }> {
  try {
    const result = await endAllAgentKeepers(home);
    if (result.ended + result.signalled + result.removed + result.skipped + result.failed > 0) {
      logger.info(
        `[agent-keepers] End all: ${result.ended} ended, ${result.signalled} orphan keepers signalled, ${result.removed} records removed, ${result.skipped} folders busy, ${result.failed} failed, ${result.stillRunning} still running`,
      );
    }
    return { ended: result.ended + result.signalled, stillRunning: result.stillRunning };
  } catch (error) {
    logger.warn(`[agent-keepers] End all failed: ${error instanceof Error ? error.message : String(error)}`);
    return { ended: 0, stillRunning: 0 };
  }
}
