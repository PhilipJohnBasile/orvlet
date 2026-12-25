// ============================================================
// RemoteRunCode (specs/remote-code-mode.md; ledger row 1668)
// ============================================================
//
// RunCode with its program process on a runner environment the user opted in for code mode. The
// process is the same contained program process (same protocol, Node permission model, no network
// API in the program), started over the user's own ssh; its `tools.*` calls come back over that
// connection to this session's executor, so every call is checked and approved here exactly like a
// direct call. The program additionally gets read-only `host.readFile/listFiles/info` inside the
// runner folder. Starting a program on a runner asks like RemoteExec, with its own rule key. When
// the runner cannot be reached or stops, the result is an error: nothing ever runs locally instead.

import {
  REMOTE_RUN_CODE_TOOL_NAME,
  type JsonSchema,
  type PermissionRuleValue,
  type RemoteCodeModeLaunch,
  type RemoteExecPort,
  type ToolPermissionSpec,
} from "@orvlet/contracts";
import type { ToolEntry, ToolInputValidationResult, ToolPermissionRulePolicy } from "../types.js";
import { PROGRAM_HEAP_LIMIT_MB, runProgram, type ProgramProcessCommand, type ProgramRunOutcome, type RunProgramOptions } from "../run-code/program-runner.js";
import { PROGRAM_PROCESS_SOURCE } from "../run-code/child-source.js";
import { createRunCodeToolEntry } from "./run-code.js";
import { CLEANUP_GRACE_MS, RUN_CODE_DEFAULT_TIMEOUT_MS, RUN_CODE_INPUT_SCHEMA, RUN_CODE_MAX_TIMEOUT_MS, RUN_CODE_TOOL_DESCRIPTION } from "./run-code-contracts.js";

const INVALID_INPUT_CODE = 1;
/** ssh's own exit code when the connection failed or was lost. */
const SSH_FAILED_EXIT = 255;
const HOST_FLAG = "--orvlet-code-host";
/** Evaluates the base64 program process source; Node allows vm compilation under the string-code ban. */
const HOST_BOOTSTRAP = 'require("node:vm").runInThisContext(Buffer.from(process.argv[1],"base64").toString("utf8"),{filename:"run-code-host.js"})';

export const REMOTE_RUN_CODE_PERMISSION: ToolPermissionSpec = {
  permission: "remote_run_code",
  reason: "Runs a program on another machine the user registered as a code-mode runner",
  riskLevel: "high",
  sideEffectScope: "system",
  needsApproval: true,
  patternSources: ["input"],
  alwaysAllowPatternSources: ["input"],
  denyPriority: "beforeAsk",
  ruleKey: REMOTE_RUN_CODE_TOOL_NAME,
};

/** Rules name the environment only (`RemoteRunCode(<environment>)`): code differs every call. */
export function resolveRemoteRunCodeRulePolicy(input: unknown): ToolPermissionRulePolicy {
  const environment = (input as { environment?: unknown } | null)?.environment;
  const name = typeof environment === "string" ? environment : "";
  return {
    evaluateRules: (_behavior, rules: readonly PermissionRuleValue[]) => Boolean(name) && rules.some((rule) => rule.ruleContent === name),
    suggestedPermissionUpdates: name ? [{ type: "addRules", behavior: "allow", rules: [{ toolName: REMOTE_RUN_CODE_TOOL_NAME, ruleContent: name }] }] : [],
  };
}

function shQuote(value: string): string {
  return `'${value.replace(/'/gu, `'\\''`)}'`;
}

/** The ssh command that starts the program process on the runner. */
export function remoteProgramCommand(launch: RemoteCodeModeLaunch): ProgramProcessCommand {
  const source = Buffer.from(PROGRAM_PROCESS_SOURCE, "utf8").toString("base64");
  const node = [
    "--permission",
    '--allow-fs-read="$PWD"',
    "--disallow-code-generation-from-strings",
    `--max-old-space-size=${PROGRAM_HEAP_LIMIT_MB}`,
    "-e",
    shQuote(HOST_BOOTSTRAP),
    source,
    HOST_FLAG,
  ].join(" ");
  return { command: launch.command, args: [...launch.args, `${launch.remotePrefix} ${node}`], env: { ...launch.env } };
}

/**
 * A program process that ended without reporting is the runner or the connection, not the program:
 * ssh's own failure (exit code 255) or the remote process being stopped.
 */
export function explainRemoteOutcome(outcome: ProgramRunOutcome, environment: string, host: string): ProgramRunOutcome {
  if (outcome.status !== "failed" || !outcome.error) return outcome;
  const ended = /The program process ended unexpectedly \(([^)]*)\)\.?\s*(.*)$/su.exec(outcome.error.message);
  if (!ended) return outcome;
  const detail = [ended[1] === `exit code ${SSH_FAILED_EXIT}` ? "" : ended[1], ended[2]?.trim()].filter(Boolean).join("; ");
  return {
    ...outcome,
    error: {
      name: "RemoteHostError",
      message: `The code-mode runner ${environment} (${host}) could not be reached or stopped${detail ? `: ${detail}` : ""}. Nothing was run on this computer instead.`,
    },
  };
}

const INPUT_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    environment: { type: "string", description: "Name of the code-mode runner environment (see the list above)." },
    code: (RUN_CODE_INPUT_SCHEMA as { properties: Record<string, JsonSchema> }).properties.code!,
    description: (RUN_CODE_INPUT_SCHEMA as { properties: Record<string, JsonSchema> }).properties.description!,
    timeout_ms: (RUN_CODE_INPUT_SCHEMA as { properties: Record<string, JsonSchema> }).properties.timeout_ms!,
  },
  required: ["environment", "code"],
  additionalProperties: false,
};

export function describeRemoteRunCodeTool(port: RemoteExecPort): string {
  const list = (port.codeModeEnvironments?.() ?? [])
    .map((environment) => `- ${environment.name} (${environment.host}, folder ${environment.directory})${environment.description ? `: ${environment.description}` : ""}`)
    .join("\n");
  return [
    "Run a RunCode program on a code-mode runner: another machine the user registered, so the program runs next to the files there.",
    RUN_CODE_TOOL_DESCRIPTION,
    "On the runner the program also has read-only `await host.readFile(path)` (text, at most 1 MiB), `await host.listFiles(path?)` (names; folders end in /) and `await host.info()`, with paths inside the runner folder.",
    "`tools.*` calls still run in this session and are approved here. No kernels.",
    `Runners:\n${list}`,
  ].join(" ");
}

export function createRemoteRunCodeToolEntry(port: RemoteExecPort, options: { run?: (options: RunProgramOptions) => Promise<ProgramRunOutcome> } = {}): ToolEntry {
  const run = options.run ?? runProgram;
  const environments = () => port.codeModeEnvironments?.() ?? [];
  const base = createRunCodeToolEntry();
  return {
    ...base,
    capability: "Run a contained program on a code-mode runner the user registered; its tool calls go through this session's executor",
    metadata: {
      ...base.metadata,
      name: REMOTE_RUN_CODE_TOOL_NAME,
      description: describeRemoteRunCodeTool(port),
      sideEffectScope: "system",
      riskLevel: "high",
      needsApproval: true,
    },
    inputSchema: INPUT_SCHEMA,
    permission: REMOTE_RUN_CODE_PERMISSION,
    resolvePermissionRulePolicy: resolveRemoteRunCodeRulePolicy,
    validateInput: (input): ToolInputValidationResult => {
      const name = (input as { environment?: unknown } | null)?.environment;
      const known = environments().map((environment) => environment.name);
      if (typeof name !== "string" || !known.includes(name)) {
        return { result: false, errorCode: INVALID_INPUT_CODE, message: `Unknown code-mode runner "${String(name)}". Known runners: ${known.join(", ") || "none"}.` };
      }
      return { result: true };
    },
    handler: async (input, context) => {
      const { environment, ...rest } = (input ?? {}) as { environment?: string } & Record<string, unknown>;
      const summary = environments().find((candidate) => candidate.name === environment);
      if (!summary || !port.codeModeLaunch) throw new Error(`Unknown code-mode runner: ${String(environment)}`);
      const launch = port.codeModeLaunch(summary.name);
      const command = remoteProgramCommand(launch);
      const remote = createRunCodeToolEntry({
        run: async (runOptions) => explainRemoteOutcome(await run({ ...runOptions, command, host: true }), summary.name, launch.host),
      });
      // Kernels stay local-only: a remote kernel would hold a connection open between calls.
      const { kernel: _kernel, reset_kernel: _reset, ...programInput } = rest;
      return await remote.handler(programInput, context);
    },
    // Room for the connection to be set up and ended around the program's own limits.
    timeout: {
      defaultMs: RUN_CODE_DEFAULT_TIMEOUT_MS + 15_000,
      maxMs: RUN_CODE_MAX_TIMEOUT_MS + 15_000,
      allowCallOverride: true,
      cleanupGraceMs: CLEANUP_GRACE_MS,
    },
  };
}
