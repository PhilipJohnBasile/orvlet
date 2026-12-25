import type { SessionId, TurnId } from "@orvlet/contracts";

interface BrowserTurnScreenshotCandidate {
  browserGeneration: number;
  browserId: string;
}

interface BrowserTurnState {
  candidate?: BrowserTurnScreenshotCandidate;
}

const states = new Map<string, BrowserTurnState>();

function stateKey(sessionId: SessionId, turnId: TurnId): string {
  return `${sessionId}:${turnId}`;
}

export function recordBrowserTurnToolResult(_input: {
  output: unknown;
  sessionId: SessionId;
  toolName: string;
  turnId: TurnId;
}): void {
  // Row 1995: pixels are on demand only. No browser command, acting or read-only, marks the turn
  // for the end-of-turn screenshot, so the candidate is never set.
}

export function consumeBrowserTurnState(
  sessionId: SessionId,
  turnId: TurnId,
): BrowserTurnState | undefined {
  const key = stateKey(sessionId, turnId);
  const state = states.get(key);
  states.delete(key);
  return state;
}

export function clearBrowserTurnState(sessionId: SessionId, turnId: TurnId): void {
  states.delete(stateKey(sessionId, turnId));
}
