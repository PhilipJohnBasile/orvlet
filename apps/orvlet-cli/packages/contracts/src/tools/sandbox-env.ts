// ============================================================
// SandboxEnv: a command in a portable sandbox environment the user approved for this task
// (specs/portable-sandbox-environments.md, "Agent tasks")
// ============================================================

import { z } from "zod";
import { contractInteger } from "../schema-integer.js";
import { lazyToolJsonSchema } from "./json-schema.js";

export const SANDBOX_ENV_TOOL_NAME = "SandboxEnv";
export const SANDBOX_ENV_MAX_COMMAND_CHARS = 16 * 1024;
/** Characters of output the model sees in total. */
export const SANDBOX_ENV_MAX_MODEL_CHARS = 60_000;
/** The approved manifest's time limit is at most this long; the tool call gets a little more. */
export const SANDBOX_ENV_MAX_TIMEOUT_MS = 86_400_000;

export const SandboxEnvInputSchema = z
  .object({
    environment: z.string().min(1).max(40).describe("Name of the sandbox environment (see the list above)."),
    command: z
      .string()
      .min(1)
      .max(SANDBOX_ENV_MAX_COMMAND_CHARS)
      .describe("Shell command, run with /bin/sh -c in the environment's work folder."),
    description: z
      .string()
      .max(200)
      .optional()
      .describe("What the command is for, in active voice and 5-10 words."),
  })
  .strict();
export type SandboxEnvInput = z.infer<typeof SandboxEnvInputSchema>;

export const SANDBOX_ENV_INSTANCE_ACTIONS = ["created", "warm", "rehydrated"] as const;
export type SandboxEnvInstanceAction = (typeof SANDBOX_ENV_INSTANCE_ACTIONS)[number];

export const SandboxEnvOutputSchema = z
  .object({
    environment: z.string(),
    /** How the instance was obtained for this call. */
    instance: z.enum(SANDBOX_ENV_INSTANCE_ACTIONS),
    lease_epoch: contractInteger(),
    effect_id: z.string(),
    exit_code: contractInteger(),
    stdout: z.string(),
    stderr: z.string(),
    timed_out: z.boolean(),
    stopped_processes: contractInteger(),
    /** Processes still running or using the instance after the run: its effect is uncertain. */
    lingering: z.array(contractInteger()),
    /** After a rehydration: effects whose outcome is unknown; they were not re-run. */
    uncertain_effects: z.array(z.string()),
  })
  .strict();
export type SandboxEnvOutput = z.infer<typeof SandboxEnvOutputSchema>;

export const SandboxEnvInputJsonSchema = lazyToolJsonSchema(SandboxEnvInputSchema);
export const SandboxEnvOutputJsonSchema = lazyToolJsonSchema(SandboxEnvOutputSchema);

/** What the tool may show about an environment: never a secret value or a host path. */
export interface SandboxEnvSummary {
  readonly name: string;
  readonly network: "off" | "allowlist";
  readonly timeoutSeconds: number;
}

export interface SandboxEnvRunResult {
  readonly instance: SandboxEnvInstanceAction;
  readonly leaseEpoch: number;
  readonly effectId: string;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly stoppedProcesses: number;
  readonly lingering: readonly number[];
  readonly uncertainEffects: readonly string[];
}

/** Creates, reuses or rehydrates the task's environment and runs one command in it. */
export interface SandboxEnvPort {
  environments(): readonly SandboxEnvSummary[];
  run(input: {
    readonly environment: string;
    readonly command: string;
    /** The calling session; its root session is the owner task. */
    readonly sessionId: string;
    readonly signal?: AbortSignal;
  }): Promise<SandboxEnvRunResult>;
}
