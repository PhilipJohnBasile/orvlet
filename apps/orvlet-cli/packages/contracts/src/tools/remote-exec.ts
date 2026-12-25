// ============================================================
// RemoteExec: a command in a runner environment the user registered
// (specs/remote-exec-environments.md, specs/cloud-environment-profiles.md)
// ============================================================

import { z } from "zod";
import { contractInteger } from "../schema-integer.js";
import { lazyToolJsonSchema } from "./json-schema.js";

export const REMOTE_EXEC_TOOL_NAME = "RemoteExec";
export const REMOTE_EXEC_MAX_COMMAND_CHARS = 16 * 1024;
export const REMOTE_EXEC_DEFAULT_TIMEOUT_MS = 120_000;
export const REMOTE_EXEC_MAX_TIMEOUT_MS = 1_800_000;
/** Standard output and standard error are each kept up to this many bytes (the end is kept). */
export const REMOTE_EXEC_MAX_STREAM_BYTES = 1024 * 1024;
/** Characters of output the model sees in total. */
export const REMOTE_EXEC_MAX_MODEL_CHARS = 60_000;

// Local models often send numbers as strings; accept the obvious spelling.
const lenientTimeout = z.preprocess((value) => {
  if (typeof value !== "string" || value.trim().length === 0) return value;
  const parsed = Number(value.trim());
  return Number.isFinite(parsed) ? parsed : value;
}, contractInteger().min(1_000).max(REMOTE_EXEC_MAX_TIMEOUT_MS));

export const RemoteExecInputSchema = z
  .object({
    environment: z.string().min(1).max(64).describe("Name of the runner environment (see the list above)."),
    command: z
      .string()
      .min(1)
      .max(REMOTE_EXEC_MAX_COMMAND_CHARS)
      .describe("Shell command, run with sh -c in the environment's folder on the runner."),
    description: z
      .string()
      .max(200)
      .optional()
      .describe("What the command is for, in active voice and 5-10 words."),
    timeout_ms: lenientTimeout
      .optional()
      .describe(`How long the command may run in milliseconds (default ${REMOTE_EXEC_DEFAULT_TIMEOUT_MS}, max ${REMOTE_EXEC_MAX_TIMEOUT_MS}).`),
  })
  .strict();
export type RemoteExecInput = z.infer<typeof RemoteExecInputSchema>;

export const RemoteExecOutputSchema = z
  .object({
    environment: z.string(),
    host: z.string(),
    /** The command's exit code; 255 is also what ssh returns when the connection failed. */
    exit_code: contractInteger().nullable(),
    stdout: z.string(),
    stderr: z.string(),
    timed_out: z.boolean(),
    duration_ms: z.number(),
  })
  .strict();
export type RemoteExecOutput = z.infer<typeof RemoteExecOutputSchema>;

export const RemoteExecInputJsonSchema = lazyToolJsonSchema(RemoteExecInputSchema);
export const RemoteExecOutputJsonSchema = lazyToolJsonSchema(RemoteExecOutputSchema);

/** What the tool may show about an environment: never a key or a variable value. */
export interface RemoteExecEnvironmentSummary {
  readonly name: string;
  readonly host: string;
  readonly directory: string;
  readonly description?: string;
}

export interface RemoteExecRunResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly durationMs: number;
}

/** Runs commands in the user's runner environments; implemented with the system ssh. */
export interface RemoteExecPort {
  environments(): readonly RemoteExecEnvironmentSummary[];
  run(input: {
    readonly environment: string;
    readonly command: string;
    readonly timeoutMs: number;
    readonly signal?: AbortSignal;
  }): Promise<RemoteExecRunResult>;
  /**
   * Runner environments the user opted in for remote code mode (`codeMode: true`,
   * specs/remote-code-mode.md); absent or empty means none.
   */
  codeModeEnvironments?(): readonly RemoteExecEnvironmentSummary[];
  /** How to start the code-mode program process on that runner over the user's ssh. */
  codeModeLaunch?(environment: string): RemoteCodeModeLaunch;
}

export const REMOTE_RUN_CODE_TOOL_NAME = "RemoteRunCode";

/**
 * The local `ssh` invocation of a code-mode host and the start of its remote shell command (`cd`
 * to the environment's folder and `exec` of its Node). The runtime appends the Node arguments and
 * the program process source, so the transport never sees or changes the program protocol.
 */
export interface RemoteCodeModeLaunch {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  /** Shell text run by the runner's login shell, ending with the Node command (no arguments yet). */
  readonly remotePrefix: string;
  readonly host: string;
}
