// Council slash-command availability for SessionPane (extracted
// from SessionPane.tsx, row 3494). Pure: only checks desktop,
// read-only, side-chat and command names; no pane state is written.
export interface CouncilSlashCommandAvailableInput {
  isDesktop: boolean | undefined;
  readOnly: boolean;
  selectionSideChat: unknown;
  cliSlashCommandNames: ReadonlySet<string>;
}

export function resolveCouncilSlashCommandAvailable({ isDesktop, readOnly, selectionSideChat, cliSlashCommandNames }: CouncilSlashCommandAvailableInput) {
  const councilSlashCommandAvailable = Boolean(isDesktop) && !readOnly && !selectionSideChat && !cliSlashCommandNames.has("council");
  return { councilSlashCommandAvailable };
}
