// Runner environments over IEnvironmentService (specs/cloud-runner-environments-row944-v153.md,
// "Transport"): transport types and the runtime request schemas only. Nothing here reads a file or
// opens SSH; the one Node implementation is `@orvlet/shared/node/runner-environments`.
import { z } from "zod";

/** A saved SSH runner profile as the Local Host returns it (`runner-environments.json`, version 1). */
export interface RunnerEnvironmentProfile {
  name: string;
  host: string;
  directory: string;
  port?: number;
  identityFile?: string;
  sshConfigFile?: string;
  repository?: string;
  ref?: string;
  setup?: string;
  env?: Record<string, string>;
  orvletCommand?: string;
  /** Remote code mode (specs/remote-code-mode.md): RunCode programs may run on this runner. */
  codeMode?: boolean;
  /** The runner's Node for code mode (default `node`). */
  nodeCommand?: string;
  description?: string;
}

/** The last provisioning result recorded for a runner identity (`environments-state.json`). */
export interface RunnerEnvironmentProvisionReceipt {
  identity: string;
  provisionedAt: string;
  setupSha256?: string;
  exitCode: number | null;
}

export interface RunnerEnvironmentSummary {
  environment: RunnerEnvironmentProfile;
  /** `ssh://<host>[:<port>]/<directory>`. */
  identity: string;
  /** Only a receipt recorded for the current identity; null otherwise. */
  provision: RunnerEnvironmentProvisionReceipt | null;
}

/** What a check or provision connection returned; never synthesized on failure. */
export interface RunnerEnvironmentOperationResult {
  name: string;
  identity: string;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  cancelled: boolean;
  durationMs: number;
}

const identitySchema = z.string().min(1).max(8192);
const nameSchema = z.string().min(1).max(63);

/**
 * `saveRunnerEnvironment` request. The profile itself is checked on the Host by the one runtime
 * validator (`runnerEnvironmentSchema`), so its fields are not repeated here.
 */
export const runnerEnvironmentSaveRequestSchema = z
  .object({
    environment: z.record(z.string(), z.unknown()),
    replace: z.boolean().optional(),
    expectedIdentity: identitySchema.optional(),
  })
  .strict();

export interface RunnerEnvironmentSaveRequest {
  environment: RunnerEnvironmentProfile;
  /** Replace an existing profile of the same name (`--replace`). */
  replace?: boolean;
  /** The identity the user edited; the save is refused when the stored profile changed since. */
  expectedIdentity?: string;
}

/** `removeRunnerEnvironment`, `checkRunnerEnvironment` and `provisionRunnerEnvironment` request. */
export const runnerEnvironmentTargetSchema = z
  .object({ name: nameSchema, expectedIdentity: identitySchema })
  .strict();
export type RunnerEnvironmentTarget = z.infer<typeof runnerEnvironmentTargetSchema>;

export const RUNNER_ENVIRONMENTS_LOCAL_HOST_ONLY_MESSAGE =
  "Runner environments are managed by the Local Host on this Mac.";
