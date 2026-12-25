import type {
  NestedToolCallResult,
  ToolEntry,
  ToolExecutionContext,
  ToolHandlerFailure,
} from "../types.js";
import {
  describeProgramTool,
  generateProgramToolSdk,
  RUN_CODE_TOOL_NAME,
} from "../run-code/program-tools.js";
import {
  ProgramKernel,
  runProgram,
  type ProgramRunOutcome,
  type RunProgramOptions,
} from "../run-code/program-runner.js";
import { captureRunCodeFileMutationHistory, rollbackRunCodeFileMutations } from "../executor/run-code-auto-rollback-row-1165.js";
import {
  RUN_CODE_DEFAULT_TIMEOUT_MS,
  RUN_CODE_MAX_TIMEOUT_MS,
  RUN_CODE_MAX_CODE_CHARS,
  CLEANUP_GRACE_MS,
  KERNEL_NAME,
  RUN_CODE_ERROR_CODE,
  RUN_CODE_TOOL_DESCRIPTION,
  RUN_CODE_INPUT_SCHEMA,
  RUN_CODE_OUTPUT_SCHEMA,
  type RunCodeInput,
  type RunCodeOutput,
  type RunCodeToolOptions,
} from "./run-code-contracts.js";
import { kernelsBySession, kernelFor } from "./run-code-kernels.js";
import {
  compileProgram,
  formatProgramText,
  clampTimeout,
  attachCheckpointHistory,
  failure,
} from "./run-code-output.js";

// RunCode: programmatic tool calling (specs/programmatic-tool-calling.md). The model writes a
// short program that calls its other tools through a generated SDK; only what the program prints
// or returns reaches the model. The handler adds no capability of its own: every tool call of the
// program goes back through the executor (`context.nestedToolCalls`).

export function createRunCodeToolEntry(options: RunCodeToolOptions = {}): ToolEntry {
  const run = options.run ?? runProgram;
  const createKernel = options.createKernel ?? (() => new ProgramKernel());
  return {
    capability:
      "Run a contained JavaScript/TypeScript program whose tool calls go through the tool executor",
    metadata: {
      name: RUN_CODE_TOOL_NAME,
      description: RUN_CODE_TOOL_DESCRIPTION,
      readOnly: false,
      destructive: false,
      concurrentSafe: false,
      invokesTools: true,
      timeoutMs: RUN_CODE_DEFAULT_TIMEOUT_MS,
      sideEffectScope: "none",
      riskLevel: "low",
      needsApproval: false,
    },
    inputSchema: RUN_CODE_INPUT_SCHEMA,
    outputSchema: RUN_CODE_OUTPUT_SCHEMA,
    permission: {
      permission: "run_code",
      reason: "RunCode has no effect of its own; each tool call of the program is checked separately",
      riskLevel: "low",
      sideEffectScope: "none",
      needsApproval: false,
      patternSources: ["toolName"],
      denyPriority: "beforeAsk",
    },
    resultBudget: {
      maxInlineBytes: 128 * 1024,
      maxModelBytes: 96 * 1024,
      strategy: "truncate",
      preview: { direction: "tail" },
    },
    timeout: {
      defaultMs: RUN_CODE_DEFAULT_TIMEOUT_MS,
      maxMs: RUN_CODE_MAX_TIMEOUT_MS,
      allowCallOverride: true,
      // The handler enforces the program's own time limit and reports the output printed so far;
      // the executor deadline (paused while nested calls run) is the backstop.
      cleanupGraceMs: CLEANUP_GRACE_MS,
    },
    cancellation: {
      supported: true,
      cleanup: "required",
      userVisibleMessage: "RunCode was stopped; the program was ended",
    },
    trace: {
      required: true,
      propagateToAdapters: false,
      recordInput: "summary",
      recordOutput: "summary",
    },
    handler: (input, context) => runCodeHandler(input as RunCodeInput, context, run, createKernel),
    formatModelContent: (output) => (output as RunCodeOutput).text,
  };
}

export const runCodeToolEntry: ToolEntry = createRunCodeToolEntry();

async function runCodeHandler(
  input: RunCodeInput,
  context: ToolExecutionContext,
  run: (options: RunProgramOptions) => Promise<ProgramRunOutcome>,
  createKernel: () => ProgramKernel,
): Promise<RunCodeOutput | ToolHandlerFailure> {
  const port = context.nestedToolCalls;
  if (!port) {
    return failure(RUN_CODE_ERROR_CODE.UNAVAILABLE, "RunCode is not available in this session.");
  }
  if (typeof input.code !== "string" || input.code.trim().length === 0) {
    return failure(RUN_CODE_ERROR_CODE.INVALID, "RunCode needs a non-empty `code` program.");
  }
  if (input.code.length > RUN_CODE_MAX_CODE_CHARS) {
    return failure(
      RUN_CODE_ERROR_CODE.INVALID,
      `The program is longer than ${RUN_CODE_MAX_CODE_CHARS} characters; split the work.`,
    );
  }
  if (input.kernel !== undefined && (typeof input.kernel !== "string" || !KERNEL_NAME.test(input.kernel))) {
    return failure(RUN_CODE_ERROR_CODE.INVALID, "`kernel` must be 1-32 letters, digits, - or _.");
  }
  const compiled = compileProgram(input.code);
  if (!compiled.ok) return failure(RUN_CODE_ERROR_CODE.SYNTAX, compiled.message);

  const declarations: Record<string, string> = { "*": generateProgramToolSdk(port.tools) };
  for (const tool of port.tools) declarations[tool.name] = describeProgramTool(tool);
  const timeoutMs = clampTimeout(input.timeout_ms);
  const observedCalls: NestedToolCallResult[] = [];
  const pendingCalls = new Set<Promise<NestedToolCallResult>>();
  const nestedCallController = new AbortController();
  const callNestedTool = (name: string, toolInput: unknown, signal: AbortSignal) => {
    const callSignal = AbortSignal.any([signal, nestedCallController.signal]);
    let pending!: Promise<NestedToolCallResult>;
    pending = Promise.resolve()
      .then(() => port.call(name, toolInput, callSignal))
      .then((result) => {
        observedCalls.push(result);
        return result;
      })
      .finally(() => pendingCalls.delete(pending));
    pendingCalls.add(pending);
    return pending;
  };
  const abortAndDrainNestedCalls = async (): Promise<{ complete: boolean; pendingCount: number }> => {
    nestedCallController.abort();
    if (pendingCalls.size === 0) return { complete: true, pendingCount: 0 };
    const inFlight = [...pendingCalls];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const drained = await Promise.race([
      Promise.allSettled(inFlight).then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), CLEANUP_GRACE_MS);
      }),
    ]);
    if (timer) clearTimeout(timer);
    return { complete: drained, pendingCount: drained ? 0 : pendingCalls.size };
  };

  let outcome: ProgramRunOutcome;
  let kernelLine: string | null = null;
  try {
    const runOptions: RunProgramOptions = {
      code: compiled.code,
      tools: port.tools,
      declarations,
      timeoutMs,
      signal: context.abortSignal,
      callTool: callNestedTool,
      ...(context.modelsClassifyBackend ? { modelsClassifyBackend: context.modelsClassifyBackend } : {}),
    };
    if (input.kernel) {
      const kernel = kernelFor(String(context.sessionId), input.kernel, input.reset_kernel === true, createKernel);
      const cell = await kernel.run(runOptions);
      outcome = cell;
      kernelLine = `Kernel ${input.kernel}: cell ${cell.cell}${cell.fresh ? " (new)" : ""}${cell.kernelEnded ? ". The kernel ended; its state was lost." : ""}`;
      // Only this kernel is forgotten; a newer one under the same name (after a reset) stays.
      const kernels = kernelsBySession.get(String(context.sessionId));
      if (cell.kernelEnded && kernels?.get(input.kernel) === kernel) kernels.delete(input.kernel);
    } else {
      outcome = await run(runOptions);
    }
  } catch (error) {
    const drain = await abortAndDrainNestedCalls();
    const history = captureRunCodeFileMutationHistory({
      calls: observedCalls,
      workingDirectory: context.workingDirectory,
      workspaceRoot: context.workspaceRoot,
    }).checkpointHistory;
    const errorText = error instanceof Error ? error.message : String(error);
    if (context.abortSignal.aborted || !drain.complete) {
      const stoppedText = context.abortSignal.aborted
        ? "The program was stopped before its nested tools finished."
        : `${drain.pendingCount} nested tool call${drain.pendingCount === 1 ? " did" : "s did"} not stop within ${CLEANUP_GRACE_MS} ms; automatic rollback was skipped.`;
      return failure(RUN_CODE_ERROR_CODE.FAILED, [errorText, stoppedText].join("\n"), history);
    }
    if (observedCalls.length === 0) {
      return failure(RUN_CODE_ERROR_CODE.UNAVAILABLE, errorText);
    }
    try {
      const rollback = await rollbackRunCodeFileMutations({
        calls: observedCalls,
        fileSystemPort: context.fileSystemPort,
        workingDirectory: context.workingDirectory,
        workspaceRoot: context.workspaceRoot,
        signal: context.abortSignal,
      });
      return failure(
        RUN_CODE_ERROR_CODE.FAILED,
        [errorText, rollback.summary].filter(Boolean).join("\n"),
        rollback.checkpointHistory,
      );
    } catch {
      return failure(
        RUN_CODE_ERROR_CODE.FAILED,
        [errorText, "Automatic rollback could not verify the workspace state."].join("\n"),
        history,
      );
    }
  }

  const drain = await abortAndDrainNestedCalls();
  const calls = [...outcome.calls];
  const seenCalls = new Set(calls);
  for (const call of observedCalls) if (!seenCalls.has(call)) calls.push(call);
  const recordedOutcome = calls.length === outcome.calls.length ? outcome : { ...outcome, calls };
  const toolCalls = calls.map((call) => ({
    tool: call.toolName,
    ok: call.ok,
    durationMs: call.durationMs,
  }));
  const withKernel = (text: string) => (kernelLine ? `${kernelLine}\n${text}` : text);
  if (outcome.status === "completed") {
    const { text, truncated } = formatProgramText(recordedOutcome, false);
    const pendingWarning = drain.complete
      ? ""
      : `\n${drain.pendingCount} nested tool call${drain.pendingCount === 1 ? " did" : "s did"} not stop within ${CLEANUP_GRACE_MS} ms; its file changes could not be recorded.`;
    const output: RunCodeOutput = {
      text: `${withKernel(text)}${pendingWarning}`,
      ...(truncated ? { truncated } : {}),
      toolCalls,
    };
    attachCheckpointHistory(
      output,
      captureRunCodeFileMutationHistory({
        calls,
        workingDirectory: context.workingDirectory,
        workspaceRoot: context.workspaceRoot,
      }).checkpointHistory,
    );
    return output;
  }
  if (outcome.status === "cancelled") {
    const history = captureRunCodeFileMutationHistory({
      calls,
      workingDirectory: context.workingDirectory,
      workspaceRoot: context.workspaceRoot,
    }).checkpointHistory;
    const pendingWarning = drain.complete
      ? ""
      : ` ${drain.pendingCount} nested tool call${drain.pendingCount === 1 ? " did" : "s did"} not stop within ${CLEANUP_GRACE_MS} ms.`;
    return failure(RUN_CODE_ERROR_CODE.FAILED, `The program was stopped.${pendingWarning}`, history);
  }
  const { text } = formatProgramText(outcome, true);
  const failedText = withKernel(text);
  if (context.abortSignal.aborted) {
    const history = captureRunCodeFileMutationHistory({
      calls,
      workingDirectory: context.workingDirectory,
      workspaceRoot: context.workspaceRoot,
    }).checkpointHistory;
    return failure(RUN_CODE_ERROR_CODE.FAILED, "The program was stopped.", history);
  }
  if (!drain.complete) {
    const history = captureRunCodeFileMutationHistory({
      calls,
      workingDirectory: context.workingDirectory,
      workspaceRoot: context.workspaceRoot,
    }).checkpointHistory;
    return failure(
      outcome.status === "timed_out" ? RUN_CODE_ERROR_CODE.TIMED_OUT : RUN_CODE_ERROR_CODE.FAILED,
      [
        failedText,
        `Automatic rollback was skipped because ${drain.pendingCount} nested tool call${drain.pendingCount === 1 ? " did" : "s did"} not stop within ${CLEANUP_GRACE_MS} ms.`,
      ].join("\n"),
      history,
    );
  }
  try {
    const rollback = await rollbackRunCodeFileMutations({
      calls,
      fileSystemPort: context.fileSystemPort,
      workingDirectory: context.workingDirectory,
      workspaceRoot: context.workspaceRoot,
      signal: context.abortSignal,
    });
    return failure(
      outcome.status === "timed_out" ? RUN_CODE_ERROR_CODE.TIMED_OUT : RUN_CODE_ERROR_CODE.FAILED,
      [failedText, rollback.summary].filter(Boolean).join("\n"),
      rollback.checkpointHistory,
    );
  } catch {
    const history = captureRunCodeFileMutationHistory({
      calls,
      workingDirectory: context.workingDirectory,
      workspaceRoot: context.workspaceRoot,
    }).checkpointHistory;
    return failure(
      outcome.status === "timed_out" ? RUN_CODE_ERROR_CODE.TIMED_OUT : RUN_CODE_ERROR_CODE.FAILED,
      [failedText, "Automatic rollback could not verify the workspace state."].join("\n"),
      history,
    );
  }
}

export { RUN_CODE_DEFAULT_TIMEOUT_MS } from "./run-code-contracts.js";
export { RUN_CODE_MAX_TIMEOUT_MS } from "./run-code-contracts.js";
export { RUN_CODE_MIN_TIMEOUT_MS } from "./run-code-contracts.js";
export { RUN_CODE_MAX_CODE_CHARS } from "./run-code-contracts.js";
export { RUN_CODE_MODEL_OUTPUT_MAX_CHARS } from "./run-code-contracts.js";
export { RUN_CODE_KERNEL_IDLE_MS } from "./run-code-contracts.js";
export { RUN_CODE_KERNELS_PER_SESSION } from "./run-code-contracts.js";
export { RUN_CODE_TOOL_DESCRIPTION } from "./run-code-contracts.js";
export type { RunCodeInput } from "./run-code-contracts.js";
export type { RunCodeOutput } from "./run-code-contracts.js";
export type { RunCodeToolOptions } from "./run-code-contracts.js";
export { endRunCodeKernelsForSession } from "./run-code-kernels.js";
export { endAllRunCodeKernels } from "./run-code-kernels.js";
export { compileProgram } from "./run-code-output.js";
