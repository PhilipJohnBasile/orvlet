import { beginBashFileObservations } from "./bash-file-diffs.js";
import {
  BashInputSchema,
  CoreErrorType,
  createCoreError,
  type BackgroundExecutionStartResult,
  type BashInput,
  type BashOutput,
  type ExecutionRequest,
  type ExecutionSandboxEnforcement,
  type ExecutionSandboxPolicy,
  type TraceContext,
} from "@orvlet/contracts";
import { shouldInjectEmbeddedSearchBashPrelude, supportsEmbeddedSearchShellSelection } from "../../embedded-search/shell.js";
import { resolveBashTimeoutMs, type BashTimeoutPolicy } from "../bash-timeout-policy.js";
import { resolveToolWorkingDirectory } from "../path-policy.js";
import type { ToolExecutionContext } from "../types.js";
import { supportsBashBackgroundLifecycle } from "./bash-background-lifecycle.js";
import { isBashAutoBackgroundEligible } from "./bash-background-policy.js";
import { decideBashCwdPolicy } from "./bash-cwd-policy.js";
import {
  createBashBackgroundPerformanceTelemetry,
  createEmptyBashPerformanceTelemetry,
  toBashOutput,
  type BashProgressTiming,
} from "./bash-output.js";
import { applyBashReadFileStateEffects } from "./bash-read-file-state.js";
import { privacyFilterEgressGuards } from "@orvlet/shared/privacy-filter";
import {
  askToRetryOutsideSandbox,
  applyVmIsolation,
  assertLeavingSandboxAllowed,
  assertSandboxStillApplies,
  describeBashSandboxOutcome,
  nestedSandboxHint,
  denyReadFor,
  maskedFilesFor,
  memoryFor,
  privateStateGuardFor,
  resolveBashSandboxEnforcement,
  resolveBashSandboxState,
  startBashNetworkAccess,
} from "./bash-command-sandbox.js";
import { attachToolExecutionTelemetry } from "./tool-perf.js";
import { managedGitHookEnvironment } from "../managed-git-hooks.js";
import { recordCreatedPullRequest } from "./bash-pull-request-link.js";
import { MAX_INLINE_OUTPUT_BYTES, MAX_RUNTIME_PERSISTED_OUTPUT_BYTES } from "./bash-tool-policy.js";
import {
  createExecutionRunOptions,
  startBashCommandTelemetry,
  finishBashCommandTelemetry,
} from "./bash-execution-telemetry.js";

export async function executeBashHandler(
  input: unknown,
  context: ToolExecutionContext,
  timeoutPolicy: BashTimeoutPolicy,
): Promise<BashOutput> {
  const parsed = BashInputSchema.parse(input) as BashInput;
  const executionPort = context.executionPort;
  // The approved placeholders, for telemetry names/hashes and PR link scanning only. The real
  // execution command, sandbox policy and permission decisions keep `parsed.command`'s bytes.
  const displayCommand = context.projectSecretData?.(parsed.command) ?? parsed.command;
  // RequestPermissions grants end with the turn (specs/request-permissions-tool.md). A command
  // that can outlive the turn (run in the background) runs without them; a command that uses one
  // stays in the foreground and ends by its timeout rather than being moved to the background.
  const hasTurnGrant = Boolean(
    context.turnSandboxGrants?.writableFolders.length || context.turnSandboxGrants?.networkHosts.length,
  );
  if (parsed.run_in_background && hasTurnGrant) context = { ...context, turnSandboxGrants: undefined };

  if (!executionPort) {
    throw createCoreError(
      CoreErrorType.ConfigurationError,
      "ExecutionPort is not configured for Bash tool",
      {
        context: {
          toolCallId: context.toolCallId,
          toolName: "Bash",
        },
        recoverable: false,
      },
    );
  }

  if (parsed.command.trim().length === 0) {
    const commandTelemetry = startBashCommandTelemetry(parsed, context, displayCommand);
    commandTelemetry?.finishCompleted();
    return emptyBashOutput(parsed, displayCommand);
  }

  const sandboxState = await resolveBashSandboxState(context);
  assertLeavingSandboxAllowed(parsed, context, sandboxState);
  assertSandboxStillApplies(parsed, context, sandboxState);
  // VM isolation (specs/isolated-vm-workspace-v153-row-736.md) uses the same execution route.
  const sandboxEnforcement = applyVmIsolation(
    parsed,
    context,
    sandboxState,
    resolveBashSandboxEnforcement(parsed, context, sandboxState),
    "Bash",
  );
  // The private-state guard stays on unless the user turned it off for this project.
  const privateStateGuard = privateStateGuardFor(sandboxState);
  // Commits the agent makes carry the Host's co-author trailer (specs/git-agent-policy.md).
  const gitHookEnv = await managedGitHookEnvironment(context.gitAgentPolicy?.commitTrailer);
  const request = createExecutionRequest(parsed, context, timeoutPolicy, sandboxEnforcement, privateStateGuard, denyReadFor(sandboxState, context), maskedFilesFor(sandboxState), memoryFor(sandboxState), gitHookEnv);
  const progressTiming: BashProgressTiming = {};
  const commandTelemetry = startBashCommandTelemetry(parsed, context, displayCommand);
  const runOptions = createExecutionRunOptions(context, progressTiming, commandTelemetry);
  const networkAccess = startBashNetworkAccess(parsed.command, context, sandboxEnforcement, sandboxState);
  if (networkAccess) runOptions.networkAccess = networkAccess.port;
  const eligibleForAutoBackground =
    !parsed.diff_paths?.length &&
    isBashAutoBackgroundEligible(parsed, { automationTurn: context.automationTurn }) &&
    !(hasTurnGrant && !parsed.run_in_background);
  const backgroundLifecyclePort = supportsBashBackgroundLifecycle(executionPort)
    ? executionPort
    : undefined;

  if (parsed.run_in_background && !backgroundLifecyclePort) {
    throw createCoreError(
      CoreErrorType.ConfigurationError,
      "ExecutionPort does not support the Bash background lifecycle",
      {
        context: {
          toolCallId: context.toolCallId,
          toolName: "Bash",
        },
        recoverable: false,
      },
    );
  }

  const observations = await beginBashFileObservations(parsed, context);
  try {
  const runCommand = async () =>
    parsed.run_in_background && backgroundLifecyclePort
      ? backgroundLifecyclePort.runBashWithBackgroundLifecycle(
          request,
          { mode: "explicit" },
          runOptions,
        )
      : eligibleForAutoBackground && backgroundLifecyclePort
        ? backgroundLifecyclePort.runBashWithBackgroundLifecycle(
            request,
            {
              mode: "auto_on_timeout",
              ...(context.backgroundSignal ? { backgroundSignal: context.backgroundSignal } : {}),
            },
            runOptions,
          )
        : {
            kind: "foreground" as const,
            result: await executionPort.run(request, runOptions),
          };
  const runResult = await (commandTelemetry
    ? commandTelemetry.run(async () => {
        const observed = await runCommand();
        if (observed.kind === "backgrounded") {
          commandTelemetry.finishBackgrounded();
        } else {
          finishBashCommandTelemetry(commandTelemetry, observed.result);
        }
        return observed;
      })
    : runCommand()
  ).finally(() => networkAccess?.stopAsking());

  if (runResult.kind === "backgrounded") {
    const output = toBackgroundedBashOutput(runResult.task, parsed, displayCommand);
    if (runResult.requested) output.backgroundedByUser = true;
    output.fileObservations = await observations.finish(false);
    return output;
  }

  let result = runResult.result;
  // On-failure retry (specs/command-sandbox.md, "Asking to run outside the sandbox"): only after a
  // suspected denial, only when the user switched it on, and only with the user's Allow. A command
  // carrying privacy-filtered values is never offered a run with the network.
  let retryNote: string | undefined;
  const carriesPrivateValues = privacyFilterEgressGuards().some(
    (guard) => guard.protect(String(context.sessionId), parsed) !== undefined,
  );
  const retry = carriesPrivateValues
    ? ({ asked: false } as const)
    : await askToRetryOutsideSandbox(parsed, context, result, sandboxEnforcement, sandboxState);
  if (retry.asked && retry.allowed) {
    // Outside the sandbox but never outside the private-state guard.
    const unsandboxed = createExecutionRequest(
      { ...parsed, dangerouslyDisableSandbox: true },
      context,
      timeoutPolicy,
      undefined,
      privateStateGuard,
      undefined,
      undefined,
      undefined,
      gitHookEnv,
    );
    result = await executionPort.run(unsandboxed, createExecutionRunOptions(context, progressTiming, undefined));
    retryNote = `[Command sandbox] The sandbox blocked the first run (${retry.evidence}). The user allowed running it once without the sandbox; this is the output of that run.`;
  } else if (retry.asked) {
    retryNote = "[Command sandbox] The user chose not to run this command outside the sandbox.";
  }
  const cwdDecision = decideBashCwdPolicy({
    status: result.status,
    exitCode: result.exitCode,
    resolvedCwd: result.resolvedCwd,
    workspaceRoot: context.workspaceRoot,
    ...(sandboxState?.projectFolders?.length ? { projectFolders: sandboxState.projectFolders } : {}),
    runtimeScope: context.runtimeScope,
  });
  if (cwdDecision.nextWorkingDirectory) {
    // After a successful Main Thread Bash, it will remain in the project cwd;
    // leaving the project boundary resets back to the workspace, and the reset document is placed in Bash stderr.
    await context.setWorkingDirectory?.(cwdDecision.nextWorkingDirectory);
  }
  const sandboxNote =
    retry.asked && retry.allowed
      ? undefined
      : describeBashSandboxOutcome(result, sandboxEnforcement, sandboxState);
  const nestedHint = nestedSandboxHint(result, Boolean(sandboxEnforcement) || privateStateGuard);
  const stderrSuffix = [cwdDecision.stderrSuffix, sandboxNote, retryNote, networkAccess?.refusalNote(), nestedHint]
    .filter(Boolean)
    .join("\n");
  const output = await toBashOutput(result, parsed, context, {
    progressTiming,
    ...(stderrSuffix ? { stderrSuffix } : {}),
  });
  const retried = retry.asked && retry.allowed;
  output.fileObservations = await observations.finish(
    result.status === "completed" && result.exitCode === 0 && !result.timedOut && !result.cancelled && !retried,
    // Changed-file discovery also reports commands that ended with an error exit code.
    (result.status === "completed" || result.status === "failed") && !result.timedOut && !result.cancelled && !retried,
  );
  await applyBashReadFileStateEffects({
    command: parsed.command,
    context,
    output,
    result,
  });
  // The pull request this command created is linked to the task (specs/session-pull-request-links.md).
  if (result.status === "completed" && result.exitCode === 0) {
    const displayOutput = context.projectSecretData?.(result.stdout.text) ?? result.stdout.text;
    await recordCreatedPullRequest(context, parsed.command, displayOutput).catch(() => undefined);
  }
  return output;
  } finally { observations.close(); }
}

function emptyBashOutput(input: BashInput, displayCommand: string): BashOutput {
  return attachToolExecutionTelemetry(
    {
      stdout: "",
      stderr: "",
      interrupted: false,
      isImage: false,
      noOutputExpected: false,
      status: "completed",
      dangerouslyDisableSandbox: input.dangerouslyDisableSandbox,
    },
    createEmptyBashPerformanceTelemetry(input, displayCommand),
  );
}

function toBackgroundedBashOutput(
  task: BackgroundExecutionStartResult,
  input: BashInput,
  displayCommand: string,
): BashOutput {
  return attachToolExecutionTelemetry(
    {
      stdout: "",
      stderr: "",
      interrupted: false,
      status: "backgrounded",
      backgroundTaskId: task.taskId,
      rawOutputPath: task.outputPath,
      persistedOutputPath: task.outputPath,
      stdoutPersistedOutputPath: task.stdoutPersistedOutputPath,
      stderrPersistedOutputPath: task.stderrPersistedOutputPath,
      ...(task.outputSanitized ? { outputSanitized: true as const } : {}),
      ...(task.outputSanitizationGeneration
        ? { outputSanitizationGeneration: task.outputSanitizationGeneration }
        : {}),
      dangerouslyDisableSandbox: input.dangerouslyDisableSandbox,
    },
    createBashBackgroundPerformanceTelemetry(input, displayCommand),
  );
}

function createExecutionRequest(
  input: BashInput,
  context: ToolExecutionContext,
  timeoutPolicy: BashTimeoutPolicy,
  sandboxEnforcement?: ExecutionSandboxEnforcement,
  privateStateGuard = true,
  denyRead?: ExecutionSandboxPolicy["denyRead"],
  maskedFiles?: ExecutionSandboxPolicy["maskedFiles"],
  memory?: ExecutionRequest["memory"],
  env?: ExecutionRequest["env"],
): ExecutionRequest {
  const shellSelection = context.bashShellSelection;
  const bashPrelude =
    shouldInjectEmbeddedSearchBashPrelude() &&
    context.embeddedSearch?.enabled === true &&
    context.embeddedSearch.backend &&
    supportsEmbeddedSearchShellSelection(shellSelection)
      ? {
          kind: "embedded-search" as const,
          backend: context.embeddedSearch.backend,
          ...(context.embeddedSearch.findAndGrepEnabled === false
            ? { findAndGrepEnabled: false }
            : {}),
        }
      : undefined;
  return {
    command: {
      mode: "shell",
      command: input.command,
      shellProfile: "posix-bash",
      ...(shellSelection ? { shellOverride: shellSelection } : {}),
    },
    cwd: resolveToolWorkingDirectory(undefined, {
      operation: "execute",
      workingDirectory: context.workingDirectory,
      workspaceRoot: context.workspaceRoot,
    }),
    ...(bashPrelude ? { bashPrelude } : {}),
    captureCwdAfterSuccess: input.run_in_background ? undefined : true,
    timeoutMs: resolveBashTimeoutMs(input.timeout, timeoutPolicy),
    outputLimit: {
      maxInlineBytes: MAX_INLINE_OUTPUT_BYTES,
      maxBufferBytes: MAX_INLINE_OUTPUT_BYTES,
      maxPersistedBytes: MAX_RUNTIME_PERSISTED_OUTPUT_BYTES,
      persistOutput: input.run_in_background ? "always" : "on_truncate",
    },
    sandbox: {
      enabled: !input.dangerouslyDisableSandbox,
      dangerouslyDisableSandbox: input.dangerouslyDisableSandbox,
      ...(sandboxEnforcement ? { enforcement: sandboxEnforcement } : {}),
      ...(privateStateGuard ? { privateStateGuard: true } : {}),
      ...(denyRead ? { denyRead } : {}),
      ...(maskedFiles ? { maskedFiles } : {}),
    },
    ...(memory ? { memory } : {}),
    // The task's own id for scripts and skills (row 1900, specs/shell-environment-policy.md): the
    // same ORVLET_SESSION_ID hooks and custom commands receive. Set through the overlay so it
    // overrides any inherited value; Orvlet's own entry wins over the caller's overlay entries.
    env: { ...env, set: { ...env?.set, ORVLET_SESSION_ID: String(context.sessionId) } },
    trace: {
      traceId: context.traceId,
      spanId: context.spanId,
      parentSpanId: context.parentSpanId,
      sessionId: context.sessionId,
      turnId: context.turnId,
      attributes: {
        toolCallId: context.toolCallId,
        toolName: "Bash",
      },
    } as unknown as TraceContext,
  };
}
