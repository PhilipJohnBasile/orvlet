// Local Host owner for the self-hosted SSH runner profiles used by `orvlet env` and RemoteExec
// (specs/cloud-runner-environments-row944-v153.md). Every request is runtime-validated here; the
// validator, stores, scripts and ssh connection are the one shared implementation.
import { createHash } from "node:crypto";
import {
  isOrvletFileLockTimeoutError,
  RUNNER_ENVIRONMENTS_LOCAL_HOST_ONLY_MESSAGE,
  runnerEnvironmentSaveRequestSchema,
  runnerEnvironmentTargetSchema,
  type RunnerEnvironmentOperationResult,
  type RunnerEnvironmentProvisionReceipt,
  type RunnerEnvironmentSummary,
  type RunnerEnvironmentTarget,
} from "@orvlet/shared";
import {
  buildCheckScript,
  buildProvisionScript,
  findRunnerEnvironment,
  parseRunnerEnvironment,
  readProvisionStates,
  readRunnerEnvironments,
  recordProvisionState,
  runnerEnvironmentPaths,
  runnerIdentity,
  RunnerEnvironmentFileError,
  runScriptOnRunner,
  SSH_CONNECTION_FAILED_EXIT_CODE,
  updateRunnerEnvironments,
  withRunnerEnvironmentOperationLock,
  type ProvisionState,
  type RunnerEnvironment,
  type RunnerEnvironmentPaths,
} from "@orvlet/shared/node/runner-environments";
import type { z } from "zod";
import type { RunnerEnvironmentOperations } from "./environment.js";

export type RunnerEnvironmentManagementService = RunnerEnvironmentOperations;

export interface CreateRunnerEnvironmentManagementOptions {
  /** Host environment: `HOME` locates `~/.orvlet/cli`, and ssh runs with it. */
  env?: NodeJS.ProcessEnv;
  sshProgram?: string;
  now?: () => Date;
}

const CHECK_TIMEOUT_MS = 60_000;
const OUTPUT_LIMIT_BYTES = 64 * 1024;

function parseRequest<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.length > 0 ? `${issue.path.join(".")}: ` : ""}${issue.message}`)
      .join("; ");
    throw new RunnerEnvironmentFileError(`The runner environment request is not valid: ${detail}`);
  }
  return parsed.data;
}

/** Only the fields the transport defines reach the renderer; unknown receipt metadata stays on disk. */
function receipt(state: ProvisionState): RunnerEnvironmentProvisionReceipt {
  return {
    identity: state.identity,
    provisionedAt: state.provisionedAt,
    ...(state.setupSha256 !== undefined ? { setupSha256: state.setupSha256 } : {}),
    exitCode: state.exitCode,
  };
}

function summary(
  environment: RunnerEnvironment,
  states: Record<string, ProvisionState>,
): RunnerEnvironmentSummary {
  const identity = runnerIdentity(environment);
  const state = Object.hasOwn(states, environment.name) ? states[environment.name] : undefined;
  return {
    environment,
    identity,
    // A receipt recorded for an earlier host or folder of the same name is never shown.
    provision: state?.identity === identity ? receipt(state) : null,
  };
}

function assertIdentity(environment: RunnerEnvironment, expectedIdentity: string): string {
  const identity = runnerIdentity(environment);
  if (identity !== expectedIdentity) {
    throw new RunnerEnvironmentFileError(
      `Runner environment ${environment.name} changed while Settings was open. Reload it before continuing.`,
    );
  }
  return identity;
}

function operationResult(
  name: string,
  identity: string,
  result: Awaited<ReturnType<typeof runScriptOnRunner>>,
): RunnerEnvironmentOperationResult {
  return {
    name,
    identity,
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
    timedOut: result.timedOut,
    cancelled: result.cancelled,
    durationMs: result.durationMs,
  };
}

/**
 * Creates the Local Host service for the existing user-owned SSH runner contract. All paths are
 * resolved from the Host environment; renderer code never reads profile files or opens SSH. Nothing
 * connects until the user asks for a check or a provision.
 */
export function createRunnerEnvironmentManagementService(
  options: CreateRunnerEnvironmentManagementOptions = {},
): RunnerEnvironmentManagementService {
  const env = options.env ?? process.env;
  const paths: RunnerEnvironmentPaths = runnerEnvironmentPaths(env);
  const now = options.now ?? (() => new Date());
  const ssh = {
    env,
    ...(options.sshProgram ? { sshProgram: options.sshProgram } : {}),
    maxBytes: OUTPUT_LIMIT_BYTES,
  };

  /**
   * The per-name operation lock. Requests of this Host wait their turn; when another process (such as
   * `orvlet env provision`) still holds the runner after the shared lock's bounded wait, the refusal
   * names the runner instead of the lock file.
   */
  async function withOperationLock<T>(name: string, operation: () => Promise<T>): Promise<T> {
    let started = false;
    try {
      return await withRunnerEnvironmentOperationLock(paths.file, name, () => {
        started = true;
        return operation();
      });
    } catch (error) {
      if (!started && isOrvletFileLockTimeoutError(error)) {
        throw new RunnerEnvironmentFileError(
          `Runner environment ${name} is busy with another check, provision or edit (for example from orvlet env). Try again when it finishes.`,
        );
      }
      throw error;
    }
  }

  async function profileFor(request: RunnerEnvironmentTarget): Promise<RunnerEnvironment> {
    const environment = await findRunnerEnvironment(paths.file, request.name);
    assertIdentity(environment, request.expectedIdentity);
    return environment;
  }

  return {
    async listRunnerEnvironments() {
      const [environments, states] = await Promise.all([
        readRunnerEnvironments(paths.file),
        readProvisionStates(paths.state),
      ]);
      return environments.map((environment) => summary(environment, states));
    },

    async saveRunnerEnvironment(input) {
      const request = parseRequest(runnerEnvironmentSaveRequestSchema, input);
      const environment = parseRunnerEnvironment(request.environment);
      return withOperationLock(environment.name, async () => {
        const saved = await updateRunnerEnvironments(paths.file, (current) => {
          const existing = current.find((candidate) => candidate.name === environment.name);
          if (existing) {
            if (request.expectedIdentity !== undefined) {
              assertIdentity(existing, request.expectedIdentity);
            } else if (!request.replace) {
              throw new RunnerEnvironmentFileError(
                `An environment named ${environment.name} already exists. Review it before replacing it.`,
              );
            }
          } else if (request.expectedIdentity !== undefined) {
            throw new RunnerEnvironmentFileError(
              `Runner environment ${environment.name} was removed while Settings was open. Reload it before continuing.`,
            );
          }
          const environments = existing
            ? current.map((candidate) => (candidate.name === environment.name ? environment : candidate))
            : [...current, environment];
          return { environments, result: environment };
        });
        return summary(saved, await readProvisionStates(paths.state));
      });
    },

    async removeRunnerEnvironment(input) {
      const request = parseRequest(runnerEnvironmentTargetSchema, input);
      await withOperationLock(request.name, async () => {
        await updateRunnerEnvironments(paths.file, (current) => {
          const existing = current.find((candidate) => candidate.name === request.name);
          if (!existing) {
            throw new RunnerEnvironmentFileError(`No runner environment named ${request.name}.`);
          }
          assertIdentity(existing, request.expectedIdentity);
          // Only the local profile goes; nothing on the runner and no provisioning receipt changes.
          return {
            environments: current.filter((candidate) => candidate.name !== request.name),
            result: undefined,
          };
        });
      });
    },

    async checkRunnerEnvironment(input) {
      const request = parseRequest(runnerEnvironmentTargetSchema, input);
      return withOperationLock(request.name, async () => {
        const environment = await profileFor(request);
        const result = await runScriptOnRunner(environment, buildCheckScript(environment), {
          ...ssh,
          timeoutMs: CHECK_TIMEOUT_MS,
        });
        return operationResult(environment.name, request.expectedIdentity, result);
      });
    },

    async provisionRunnerEnvironment(input) {
      const request = parseRequest(runnerEnvironmentTargetSchema, input);
      return withOperationLock(request.name, async () => {
        const environment = await profileFor(request);
        const result = await runScriptOnRunner(environment, buildProvisionScript(environment), ssh);
        // A failed SSH connection says nothing about provisioning on the runner. Do not publish a
        // success-looking timestamp or overwrite the prior identity-bound receipt in that case.
        if (result.exitCode !== SSH_CONNECTION_FAILED_EXIT_CODE) {
          await recordProvisionState(paths.state, environment.name, {
            identity: request.expectedIdentity,
            provisionedAt: now().toISOString(),
            ...(environment.setup
              ? { setupSha256: createHash("sha256").update(environment.setup).digest("hex") }
              : {}),
            exitCode: result.exitCode,
          });
        }
        return operationResult(environment.name, request.expectedIdentity, result);
      });
    },
  };
}

/**
 * The runner operations `IEnvironmentService` exposes. Omitted (`undefined`): the Local Host manages
 * profiles with its own environment, created on first use. `null`: this Host does not own runner
 * profiles (a desktop-attached remote Host) and refuses every call.
 */
export function runnerEnvironmentOperations(
  configured: RunnerEnvironmentManagementService | null | undefined,
): RunnerEnvironmentOperations {
  if (configured === null) {
    const refuse = async (): Promise<never> => {
      throw new RunnerEnvironmentFileError(RUNNER_ENVIRONMENTS_LOCAL_HOST_ONLY_MESSAGE);
    };
    return {
      listRunnerEnvironments: refuse,
      saveRunnerEnvironment: refuse,
      removeRunnerEnvironment: refuse,
      checkRunnerEnvironment: refuse,
      provisionRunnerEnvironment: refuse,
    };
  }
  let service = configured;
  const owner = () => (service ??= createRunnerEnvironmentManagementService());
  return {
    listRunnerEnvironments: () => owner().listRunnerEnvironments(),
    saveRunnerEnvironment: (request) => owner().saveRunnerEnvironment(request),
    removeRunnerEnvironment: (request) => owner().removeRunnerEnvironment(request),
    checkRunnerEnvironment: (request) => owner().checkRunnerEnvironment(request),
    provisionRunnerEnvironment: (request) => owner().provisionRunnerEnvironment(request),
  };
}

/**
 * Adds the runner operations to the project environment service so `IEnvironmentService` is one
 * channel. The Host composition root passes `null` on a desktop-attached remote Host.
 */
export function withRunnerEnvironmentOperations<T extends object>(
  service: T,
  configured: RunnerEnvironmentManagementService | null | undefined,
): T & RunnerEnvironmentOperations {
  return Object.assign(service, runnerEnvironmentOperations(configured));
}
