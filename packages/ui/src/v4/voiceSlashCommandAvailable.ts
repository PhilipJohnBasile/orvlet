// Voice slash-command availability for SessionPane (extracted
// from SessionPane.tsx, row 3494). Pure: only checks the
// session, platform voice support and read-only state; no
// pane state is written.
export interface VoiceSlashCommandAvailableInput {
  sessionId: string | null | undefined;
  platform: { startVoiceConversation?: unknown } | null | undefined;
  readOnly: boolean;
  cliSlashCommandNames: ReadonlySet<string>;
}

export function resolveVoiceSlashCommandAvailable({ sessionId, platform, readOnly, cliSlashCommandNames }: VoiceSlashCommandAvailableInput) {
  const voiceSlashCommandAvailable =
    Boolean(sessionId && platform?.startVoiceConversation) &&
    !readOnly &&
    !cliSlashCommandNames.has("voice");
  return { voiceSlashCommandAvailable };
}
