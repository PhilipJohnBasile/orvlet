/**
 * Instructions applied every turn (specs/personalization.md, "Instructions applied every turn").
 * Pure: the agent runtime reads the files on its own host each turn and composes the reminder
 * with these helpers; the Local Host uses the same paths and caps for editing and the indicator.
 */

/** `~/.orvlet/always-instructions.md` on the machine that runs the agent. */
export const ALWAYS_INSTRUCTIONS_USER_PATH_SEGMENTS = [".orvlet", "always-instructions.md"] as const;
/** `<project root>/.orvlet/always-instructions.md`, used only in a trusted folder. */
export const ALWAYS_INSTRUCTIONS_PROJECT_PATH_SEGMENTS = [".orvlet", "always-instructions.md"] as const;
export const ALWAYS_INSTRUCTIONS_MAX_CHARS = 4_000;
/** Bytes read from each file; more than enough for the character cap. */
export const ALWAYS_INSTRUCTIONS_READ_MAX_BYTES = 64 * 1024;

const TRUNCATED_MARKER = "\n[truncated]";

/** Trims the text and cuts it at the cap (at a line boundary when possible), marked `[truncated]`. */
export function normalizeAlwaysInstructionsText(text: string | undefined): string | undefined {
  const trimmed = text?.replace(/\r\n/gu, "\n").trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= ALWAYS_INSTRUCTIONS_MAX_CHARS) return trimmed;
  const room = ALWAYS_INSTRUCTIONS_MAX_CHARS - TRUNCATED_MARKER.length;
  const slice = trimmed.slice(0, room);
  const lineEnd = slice.lastIndexOf("\n");
  return `${(lineEnd > room / 2 ? slice.slice(0, lineEnd) : slice).trimEnd()}${TRUNCATED_MARKER}`;
}

export interface AlwaysInstructionsFileView {
  path: string;
  exists: boolean;
  text: string;
  /** SHA-256 of the file as read; null when it does not exist. */
  sha256: string | null;
}

/** What the Local Host reports for the editor and the composer indicator. */
export interface AlwaysInstructionsView {
  user: AlwaysInstructionsFileView & { applied: boolean };
  /** Absent without a local project. */
  project?: AlwaysInstructionsFileView & {
    applied: boolean;
    /** Set when the file has text but is not used ("This folder is not trusted."). */
    skippedReason?: string;
  };
}

export interface SaveAlwaysInstructionsRequest {
  scope: "user" | "project";
  workspacePath?: string;
  workspaceIdentity?: string;
  text: string;
  /** The `sha256` the editor loaded; null when the file did not exist. */
  expectedSha256: string | null;
}

export interface AlwaysInstructionsTexts {
  user?: string;
  project?: string;
}

/** The body of the `always_instructions` reminder, or undefined when there is nothing to send. */
export function composeAlwaysInstructionsReminder(texts: AlwaysInstructionsTexts): string | undefined {
  const user = normalizeAlwaysInstructionsText(texts.user);
  const project = normalizeAlwaysInstructionsText(texts.project);
  if (!user && !project) return undefined;
  const parts = [
    "These instructions apply to every turn of this task. Follow them unless the user says otherwise in this conversation:",
  ];
  if (user) parts.push("", "Your instructions:", user);
  if (project) parts.push("", "This project's instructions:", project);
  return parts.join("\n");
}
