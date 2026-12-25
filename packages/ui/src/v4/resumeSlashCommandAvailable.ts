// Resume slash-command availability for SessionPane (extracted
// from SessionPane.tsx, row 3494). Pure: only checks the
// CLI command names; no pane state is written.
import { isResumeSlashCommandAvailable } from "@/session-resume/resumeSessionModel.js";

export interface ResumeSlashCommandAvailableInput {
  cliSlashCommandNames: ReadonlySet<string>;
}

export function resolveResumeSlashCommandAvailable({ cliSlashCommandNames }: ResumeSlashCommandAvailableInput) {
  const resumeSlashCommandAvailable = isResumeSlashCommandAvailable(cliSlashCommandNames);
  return { resumeSlashCommandAvailable };
}
