// Recoverable command for SessionPane (extracted
// from SessionPane.tsx, row 3494). Pure: only picks
// the first recoverable command; no pane state is written.
export interface RecoverableCommandInput<TCommand> {
  recoverableCommands: readonly TCommand[];
}

export function resolveRecoverableCommand<TCommand>({ recoverableCommands }: RecoverableCommandInput<TCommand>) {
  const recoverableCommand = recoverableCommands[0] ?? null;
  return { recoverableCommand };
}
