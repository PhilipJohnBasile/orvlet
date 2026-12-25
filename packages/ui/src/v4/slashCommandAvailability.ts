// Slash-command availability projections for SessionPane
// (extracted from SessionPane.tsx, row 3494). Pure: only checks
// the CLI command-name set; no pane state is written.
export interface SlashCommandAvailabilityInput {
  sessionId: string | null;
  cliSlashCommandNames: ReadonlySet<string>;
}

export function resolveSlashCommandAvailability({
  sessionId,
  cliSlashCommandNames,
}: SlashCommandAvailabilityInput) {
  const costSlashCommandAvailable = Boolean(sessionId) && !cliSlashCommandNames.has("cost");
  const sessionInfoSlashCommandAvailable =
    Boolean(sessionId) && !cliSlashCommandNames.has("session");
  return { costSlashCommandAvailable, sessionInfoSlashCommandAvailable };
}
