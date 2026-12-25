import type { PresentationSurface } from "@orvlet/core";
import type { SessionStorePort } from "@orvlet/contracts";

export interface ResolveLatestSessionOptions {
  directory: string;
  env?: NodeJS.ProcessEnv;
  sessionStore?: SessionStorePort;
}

export interface RunOrvletProtocolAgentOptions {
  /** The entrance has a time of departure; bootstrap Only discharge cancellation and resource cleaning, not directly out of the process. */
  lifecycle?: {
    readonly signal: AbortSignal;
    readonly deadlineAt: number | undefined;
    requestShutdown(error?: Error): void;
  };
  /** Desktop Internal command: Run only the original storage ready and out. */
  prepareStorageOnly?: boolean;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  presentationSurface?: PresentationSurface;
  version?: string;
  /**
   * Reads an explicitly imported Cursor conversation by its recorded id through the CLI's bounded
   * read-only reader (specs/imported-agent-chat-sync-v153-row-1395.md). Without it, resume never
   * refreshes imports.
   */
  readCursorImportSource?: (composerId: string) => Promise<unknown>;
}

export interface ListOrvletSessionsOptions {
  /** Archived sessions too (`/tasks --status`, specs/cli-task-commands.md). */
  includeArchived?: boolean;
  /** undefined: any; null: only sessions without a workspace identity; a string: exactly that identity. */
  workspaceID?: string | null;
  directory?: string;
  env?: NodeJS.ProcessEnv;
  limit?: number;
  sessionStore?: SessionStorePort;
}
