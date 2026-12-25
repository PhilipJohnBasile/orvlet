// ============================================================
// Formatter port - format after edits (specs/auto-format.md)
// ============================================================

export interface FormatterWorkspaceRef {
  workspaceRoot: string;
  /** Project key is `workspaceIdentity?.trim() || workspaceRoot`. */
  workspaceIdentity?: string;
}

/** A detected formatter run: an argv command, never a shell line. */
export interface FormatterCommand {
  /** Display name, for example "Prettier". */
  formatter: string;
  file: string;
  args: string[];
  cwd: string;
}

export interface FormatterPort {
  /** The user's per-project opt-in; false when the settings file is missing or invalid. */
  autoFormatEnabled(workspace: FormatterWorkspaceRef): Promise<boolean>;
  /**
   * The user's per-project opt-in to security guidance after edits (specs/live-security-guidance.md);
   * absent in ports that do not implement it, false when the settings file is missing or invalid.
   */
  securityGuidanceEnabled?(workspace: FormatterWorkspaceRef): Promise<boolean>;
  /** The formatter for a file inside the workspace, when its configuration and program exist. */
  resolveFormatter(workspace: FormatterWorkspaceRef, filePath: string): Promise<FormatterCommand | undefined>;
}
