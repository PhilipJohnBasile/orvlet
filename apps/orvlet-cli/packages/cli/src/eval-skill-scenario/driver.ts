// Skill and workflow scenario harness (specs/skill-scenario-eval.md): the real agent runtime.
// One driver run is one simulated-user message: the same `runPrompt` the CLI uses for
// `orvlet -p`, in `edit` permission mode, with the persona answering questions, streaming every
// session event into a capturing context. Nothing about the agent is stubbed. A driver is built
// per scenario, after that scenario's fixture repository exists.
import type { PermissionBrokerPort } from "@orvlet/contracts";
import type { GlobalOptions, RunContext } from "@orvlet/shared-types";
import { CLI_VERSION } from "../cli-version.js";
import type { CliPermissionMode, RunDependencies } from "../cli-types.js";
import type { RunCapsBudget } from "./budgets.js";
import { runPrompt } from "../prompt-command.js";

/**
 * `edit` is what evaluation cases already run as (`specs/evaluations.md`): file edits are allowed,
 * and everything else that would ask is denied by the headless broker rules — the persona answers
 * clarification questions only, so a scenario cannot widen the run's permissions.
 */
export const SCENARIO_PERMISSION_MODE: CliPermissionMode = "edit";

export interface DriverRunInput {
  message: string;
  /** Turn 1 creates the session; later messages continue it. */
  continueSession: boolean;
  /** What the scenario has left; the run stops itself when it exceeds one of them. */
  caps: RunCapsBudget;
  /** Model of the first message only: a continued session keeps the model it was created with. */
  model?: string;
}

export interface DriverRunOutcome {
  /** Every NDJSON line the run wrote, kept as the scenario's event log. */
  lines: string[];
  stderr: string;
  exitCode: number;
}

export interface AgentDriver {
  run(input: DriverRunInput): Promise<DriverRunOutcome>;
}

/** What a driver needs from the scenario: the repository to work in and who answers questions. */
export interface ScenarioDriverContext {
  workspacePath: string;
  permissionBroker: PermissionBrokerPort;
}

export type ScenarioDriverFactory = (context: ScenarioDriverContext) => AgentDriver;

export interface HeadlessDriverOptions {
  deps: RunDependencies;
  options: GlobalOptions;
}

/** A RunContext that only records what the run writes (runPrompt never reads `argv` or `stdin`). */
function capturingContext(): { ctx: RunContext; lines: string[]; errors: string[] } {
  const lines: string[] = [];
  const errors: string[] = [];
  const ctx = {
    argv: [] as string[],
    stdout: {
      write: (chunk: string | Uint8Array): boolean => {
        lines.push(String(chunk));
        return true;
      },
    },
    stderr: {
      write: (chunk: string | Uint8Array): boolean => {
        errors.push(String(chunk));
        return true;
      },
    },
    stdin: process.stdin,
  } as unknown as RunContext;
  return { ctx, lines, errors };
}

/** Builds the driver of one scenario: the headless prompt run, wired to that scenario's persona. */
export function createHeadlessDriver(options: HeadlessDriverOptions): ScenarioDriverFactory {
  return (context) => ({
    async run(input: DriverRunInput): Promise<DriverRunOutcome> {
      const { ctx, lines, errors } = capturingContext();
      const exitCode = await runPrompt(
        ctx,
        input.message,
        [],
        // stream-json: one session event per line, the evidence every score is built on.
        { ...options.options, outputFormat: "stream-json" },
        { ...options.deps, cwd: () => context.workspacePath },
        CLI_VERSION,
        SCENARIO_PERMISSION_MODE,
        { continueSession: input.continueSession },
        undefined,
        false,
        "terminal",
        input.model === undefined ? {} : { model: input.model },
        {
          permissionBroker: context.permissionBroker,
          verbatim: true,
          caps: {
            maxTurns: input.caps.maxTurns,
            maxToolCalls: input.caps.maxToolCalls,
            wallTimeMs: input.caps.wallTimeMs,
          },
        },
      );
      return { lines, stderr: errors.join(""), exitCode };
    },
  });
}
