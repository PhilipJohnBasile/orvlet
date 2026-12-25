import type { OrvletPersistedMessage, OrvletTaskPersistStatus } from "@orvlet/shared";

/** Import source identity: an external-origin CLI (Claude Code), unrelated to the OrvletProvider agent runtime. */
export type ClaudeNativeImportSourceProvider = "claude";

export interface ClaudeNativeImportedSessionSource {
  provider: ClaudeNativeImportSourceProvider;
  sessionId: string;
  workspacePath: string;
  sourcePath: string;
  createdAt: number;
  updatedAt: number;
  title?: string;
  model?: string;
  status?: OrvletTaskPersistStatus;
  migrationSource?: "claudeCode";
  messages: OrvletPersistedMessage[];
}
