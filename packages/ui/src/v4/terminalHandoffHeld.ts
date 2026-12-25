// Terminal-handoff held flag for SessionPane (extracted
// from SessionPane.tsx, row 3494). Pure: only checks
// handoff presence; no pane state is written.
export interface TerminalHandoffHeldInput {
  terminalHandoff: unknown;
}

export function resolveTerminalHandoffHeld({ terminalHandoff }: TerminalHandoffHeldInput) {
  const terminalHandoffHeld = terminalHandoff !== null;
  return { terminalHandoffHeld };
}
