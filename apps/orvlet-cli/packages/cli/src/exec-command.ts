// `orvlet exec` (specs/headless-cli.md): a headless run with an explicit approval policy (deny
// everything that would ask; never approve on the user's behalf), a prompt from the command line or
// standard input, an optional JSON Schema check of the final message, and an optional file with the
// final message. The run itself is the same headless prompt path as `orvlet -p`.
import { fstatSync } from "node:fs";
import { resolve } from "node:path";
import type { PresentationSurface } from "@orvlet/core";
import type { GlobalOptions, RunContext } from "@orvlet/shared-types";
import type { CliPermissionMode, CliResumeRequest, RunDependencies } from "./cli-types.js";
import {
  checkFinalMessageAgainstSchema,
  formatSchemaMismatch,
  HeadlessUsageError,
  loadOutputSchema,
  outputSchemaInstruction,
  SCHEMA_MISMATCH_EXIT_CODE,
  writeFileAtomic,
} from "./headless-final-output.js";
import { createHeadlessPermissionBroker } from "./headless-workflow.js";
import { runPrompt } from "./prompt-command.js";
import { DEFAULT_HEADLESS_PROMPT_MODE, FULL_ACCESS_NOTICE } from "./run-options.js";
import { readStdinText } from "./stdin-text.js";

export const EXEC_DEFAULT_MODE: CliPermissionMode = DEFAULT_HEADLESS_PROMPT_MODE;
export const EXEC_APPROVAL_POLICIES = ["deny"] as const;
export type ExecApprovalPolicy = (typeof EXEC_APPROVAL_POLICIES)[number];
export const EXEC_ONLY_FLAGS_ERROR =
  "--output-schema, -o/--output-last-message and --approval-policy can only be used with exec.";
const EMPTY_EXEC_PROMPT_ERROR = "exec needs a prompt: pass text or - to read it from standard input.";

export interface ExecCommandInput {
  /** Positionals after `exec`. */
  positionals: readonly string[];
  approvalPolicy?: string;
  /** `--fork <session id>`: run in a copy of that stored session (specs/client-protocol-extensions.md, row 1926). */
  fork?: string;
  /** `--verbatim`: deliver the prompt exactly as written (row 1863). */
  verbatim?: boolean;
  outputSchemaPath?: string;
  outputLastMessagePath?: string;
  mode?: CliPermissionMode;
  attachments: string[];
  resumeRequest: CliResumeRequest;
  toolDisallowlist?: readonly string[];
  sessionChoices: { model?: string; agentProfile?: string };
  presentationSurface: PresentationSurface;
  workingDirectory: string;
  /** Restricted mode (specs/headless-cli.md); the caller already refused Full access. */
  restricted?: boolean;
  /** Per-run caps (specs/sdk-host-control.md, row 1894). */
  caps?: { maxTurns?: number; maxCostUsd?: number; tokenBudget?: number };
}

export function normalizeApprovalPolicy(value: string | undefined): ExecApprovalPolicy {
  if (value === undefined || value === "deny") return "deny";
  throw new HeadlessUsageError(
    `Unsupported --approval-policy value: ${value}. Supported: deny (anything that would ask is denied).`,
  );
}

/**
 * Is this standard input a pipe or a file, so reading it to the end is expected to finish? A terminal,
 * a socket (a parent process that left its end open) or an injected stream is never read unasked.
 */
export function isPipedStdin(stdin: NodeJS.ReadableStream): boolean {
  if (stdin !== process.stdin) return false;
  if ((process.stdin as { isTTY?: boolean }).isTTY === true) return false;
  try {
    const info = fstatSync(0);
    return info.isFIFO() || info.isFile();
  } catch {
    return false;
  }
}

/** Wraps standard input content as the extra input of a prompt argument (row 1926). */
export function appendStdinInput(prompt: string, stdinText: string): string {
  if (stdinText.trim().length === 0) return prompt;
  return `${prompt}\n\n<stdin>\n${stdinText.replace(/\n$/u, "")}\n</stdin>`;
}

/**
 * The prompt text: the one positional, or standard input for `-`. A prompt argument together with
 * piped standard input (or an explicit second `-`) takes the input as extra content (row 1926).
 */
export async function resolveExecPrompt(
  positionals: readonly string[],
  stdin: NodeJS.ReadableStream,
  options: { stdinIsPiped?: boolean } = {},
): Promise<string> {
  const explicitStdin = positionals.length === 2 && positionals[1] === "-" && positionals[0] !== "-";
  if (positionals.length > 2 || (positionals.length === 2 && !explicitStdin)) {
    throw new HeadlessUsageError("exec takes one prompt. Quote it, or pass - and write it to standard input.");
  }
  const raw = positionals[0];
  if (raw === "-") {
    const text = await readStdinText(stdin);
    if (!text || text.trim().length === 0) throw new HeadlessUsageError(EMPTY_EXEC_PROMPT_ERROR);
    return text;
  }
  if (!raw || raw.trim().length === 0) throw new HeadlessUsageError(EMPTY_EXEC_PROMPT_ERROR);
  if (explicitStdin || options.stdinIsPiped === true) return appendStdinInput(raw, await readStdinText(stdin));
  return raw;
}

export async function runExecCommand(
  ctx: RunContext,
  input: ExecCommandInput,
  options: GlobalOptions,
  deps: RunDependencies,
  version: string,
): Promise<number> {
  let prompt: string;
  let schema: Awaited<ReturnType<typeof loadOutputSchema>> | undefined;
  try {
    normalizeApprovalPolicy(input.approvalPolicy);
    prompt = await resolveExecPrompt(input.positionals, ctx.stdin, { stdinIsPiped: isPipedStdin(ctx.stdin) });
    if (input.fork !== undefined && (input.resumeRequest.continueSession || input.resumeRequest.resumeSessionId))
      throw new HeadlessUsageError("--fork cannot be combined with --resume or --continue.");
    if (input.fork !== undefined && (input.sessionChoices.model || input.sessionChoices.agentProfile))
      throw new HeadlessUsageError("--fork keeps the source session's model and agent profile; omit --model and --agent-profile.");
    if (input.verbatim && (input.outputSchemaPath || input.outputLastMessagePath))
      throw new HeadlessUsageError("--verbatim cannot be combined with --output-schema, which adds an instruction to the prompt.");
    if ((input.outputSchemaPath || input.outputLastMessagePath) && prompt.trimStart().startsWith("/")) {
      throw new HeadlessUsageError("--output-schema and -o cannot be used with a slash command.");
    }
    schema = input.outputSchemaPath
      ? await loadOutputSchema(input.outputSchemaPath, input.workingDirectory)
      : undefined;
  } catch (error) {
    ctx.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  const mode = input.mode ?? EXEC_DEFAULT_MODE;
  if (mode === "yolo") ctx.stderr.write(`${FULL_ACCESS_NOTICE}\n`);
  const outputPath = input.outputLastMessagePath
    ? resolve(input.workingDirectory, input.outputLastMessagePath)
    : undefined;

  const finalize = async (response: string): Promise<number> => {
    if (outputPath) await writeFileAtomic(outputPath, response);
    if (!schema) return 0;
    const check = checkFinalMessageAgainstSchema(response, schema);
    if (check.ok) return 0;
    ctx.stderr.write(`${formatSchemaMismatch(check.errors)}\n`);
    return SCHEMA_MISMATCH_EXIT_CODE;
  };

  return await runPrompt(
    ctx,
    prompt,
    input.attachments,
    // `exec --json` streams one JSON line per event, ending in a result line.
    options.json && options.outputFormat === undefined ? { ...options, outputFormat: "stream-json" } : options,
    deps,
    version,
    mode,
    input.resumeRequest,
    input.toolDisallowlist,
    false,
    input.presentationSurface,
    input.sessionChoices,
    {
      // Deny everything that would ask, CreateWorkflow and AmendWorkflow included.
      permissionBroker: createHeadlessPermissionBroker(mode),
      ...(input.restricted ? { restricted: true } : {}),
      ...(input.fork !== undefined ? { forkSessionId: input.fork } : {}),
      ...(input.verbatim ? { verbatim: true } : {}),
      ...(input.caps ? { caps: input.caps } : {}),
      ...(schema ? { promptSuffix: outputSchemaInstruction(schema) } : {}),
      // The result line names a final message that does not match the schema (zero repairs here).
      ...(schema
        ? { terminalReasonFor: (response: string) => (checkFinalMessageAgainstSchema(response, schema!).ok ? undefined : ("structured_output_retries_exhausted" as const)) }
        : {}),
      finalize,
    },
  );
}
