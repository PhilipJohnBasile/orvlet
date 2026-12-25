import { mkdir, open, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { bashSanitizedReceiptPath } from "@orvlet/shared/bash-sanitized-output";
import { BashFileOutput, diagnoseLostBashOutput } from "./bash-file-output.js";
import { NodeExecutionAdapterBase } from "./node-execution-adapter-base.js";
import { DEFAULT_TIMEOUT_MS, formatTimeoutDuration } from "./execution-utils.js";
import type {
  ExecutionOutputPaths,
  InternalExecutionRunOptions,
  ExitState,
  OutputPersistenceMode,
} from "./execution-adapter-types.js";
import type {
  ExecutionEvent,
  ExecutionFailure,
  ExecutionRequest,
  ExecutionResult,
  ExecutionRunOptions,
  ExecutionStatus,
  ExecutionStreamResult,
} from "@orvlet/contracts";

export class NodeExecutionAdapterResults extends NodeExecutionAdapterBase {
  protected emitResult(options: ExecutionRunOptions, result: ExecutionResult): void {
    if (result.status === "spawn_error" && result.error) {
      this.emit(options, { type: "failed", error: result.error, timestamp: result.completedAt });
    } else {
      this.emit(options, { type: "completed", result, timestamp: result.completedAt });
    }
  }

  protected async readBashResult(
    file: BashFileOutput,
    request: ExecutionRequest,
    options: InternalExecutionRunOptions,
    exit: ExitState,
    outputLimitExceeded: boolean,
  ): Promise<ExecutionStreamResult> {
    let result = await file.result(this.bashInlineLimit(request));
    if (file.failure) {
      // Masked output is unavailable. Never serve the raw pipe or a partial legacy file as a
      // fallback; the run's failure path reports the writer error.
      result = {
        text: "<bash output unavailable: masked output could not be written>",
        bytes: 0,
        truncated: false,
      };
    }
    if (
      !options.bashLifecycle?.isBackgrounded() &&
      (outputLimitExceeded || !options.bashLifecycle)
    ) {
      result = await this.normalizeBashBackgroundLifecycleForegroundStream(
        result,
        file.path,
        undefined,
        outputLimitExceeded ? "none" : (request.outputLimit?.persistOutput ?? "none"),
      );
    }
    // Filesystem diagnosis is done only on empty output and non-zero output; a normal command with no output is not misreported as missing.
    if (result.text === "" && exit.code !== undefined && exit.code !== 0 && exit.code !== 137) {
      const diagnostic = await diagnoseLostBashOutput(file.path);
      if (diagnostic) result = { ...result, text: diagnostic };
    }
    return result;
  }

  protected async ensureBackgroundOutputFiles(paths: ExecutionOutputPaths): Promise<void> {
    for (const path of new Set([
      paths.outputPath,
      paths.stdoutPersistedOutputPath,
      paths.stderrPersistedOutputPath,
    ])) {
      if (!path) continue;
      await mkdir(dirname(path), { recursive: true });
      const handle = await open(path, "a", 0o600);
      await handle.close();
    }
  }

  protected async normalizeBashBackgroundLifecycleForegroundResult(
    result: ExecutionResult,
    paths: ExecutionOutputPaths,
    originalMaxArtifactBytes: number | undefined,
    originalPersistOutput: OutputPersistenceMode,
  ): Promise<ExecutionResult> {
    return {
      ...result,
      stderr: await this.normalizeBashBackgroundLifecycleForegroundStream(
        result.stderr,
        paths.stderrPersistedOutputPath,
        originalMaxArtifactBytes,
        originalPersistOutput,
      ),
      stdout: await this.normalizeBashBackgroundLifecycleForegroundStream(
        result.stdout,
        paths.stdoutPersistedOutputPath,
        originalMaxArtifactBytes,
        originalPersistOutput,
      ),
    };
  }

  protected async normalizeBashBackgroundLifecycleForegroundStream(
    stream: ExecutionStreamResult,
    path: string | undefined,
    originalMaxArtifactBytes: number | undefined,
    originalPersistOutput: OutputPersistenceMode,
  ): Promise<ExecutionStreamResult> {
    const shouldKeepArtifact =
      originalPersistOutput === "always"
        ? stream.artifactPath !== undefined
        : originalPersistOutput === "on_truncate" && stream.truncated;
    // Bash direct writes retain the full original document; only the general pipe applies the artifact budget at settlement time.
    if (shouldKeepArtifact && originalMaxArtifactBytes === undefined) return stream;
    if (
      shouldKeepArtifact &&
      originalMaxArtifactBytes !== undefined &&
      originalMaxArtifactBytes > 0
    ) {
      return await this.capForegroundArtifactStream(stream, path, originalMaxArtifactBytes);
    }

    if (path) {
      try {
        await rm(path, { force: true });
        await rm(bashSanitizedReceiptPath(path), { force: true });
      } catch {
        // The main foreground lifecycle has been removed along with the artifact, and the exception is removed.
        // The outcome is permanently suspended. Cleanup is best-effort only; the result remains foreground and the contract hides the remaining path.
      }
    }
    if (
      stream.artifactPath === undefined &&
      stream.artifactBytes === undefined &&
      stream.artifactTruncated === undefined
    ) {
      return stream;
    }
    return {
      ...stream,
      artifactBytes: undefined,
      artifactPath: undefined,
      artifactTruncated: undefined,
    };
  }

  protected async capForegroundArtifactStream(
    stream: ExecutionStreamResult,
    path: string | undefined,
    maxBytes: number,
  ): Promise<ExecutionStreamResult> {
    if (!path || stream.artifactBytes === undefined || stream.artifactBytes <= maxBytes) {
      return stream;
    }
    try {
      const handle = await open(path, "r+");
      try {
        await handle.truncate(maxBytes);
      } finally {
        await handle.close();
      }
    } catch {
      // Truncation failure cannot block commands that have already completed; keep true artifact metadata to avoid falsely reporting that output was truncated.
      return stream;
    }
    return {
      ...stream,
      artifactBytes: maxBytes,
      artifactTruncated: true,
    };
  }

  protected normalizeBashBackgroundOutputLimitResult(
    result: ExecutionResult,
    persistedLimitReached: boolean,
  ): ExecutionResult {
    if (!persistedLimitReached) return result;
    return {
      ...result,
      status: "cancelled",
      exitCode: 137,
      timedOut: false,
      cancelled: true,
      error: {
        type: "output_limit",
        message: "Background command killed: output file exceeded 5GB",
      },
    };
  }

  protected statusFromExit(
    exitState: ExitState,
    timedOut: boolean,
    cancelled: boolean,
    outputLimitExceeded = false,
  ): ExecutionStatus {
    if (exitState.error) return "spawn_error";
    if (timedOut) return "timed_out";
    if (cancelled) return "cancelled";
    if (outputLimitExceeded) return "failed";
    return exitState.code === 0 ? "completed" : "failed";
  }

  protected statusFailure(
    timedOut: boolean,
    cancelled: boolean,
    outputLimitExceeded = false,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  ): ExecutionFailure | undefined {
    if (timedOut) {
      return {
        type: "timeout",
        message: `Command timed out after ${formatTimeoutDuration(timeoutMs)}; the command and everything it started were stopped`,
      };
    }
    if (cancelled) {
      return { type: "cancelled", message: "Execution cancelled" };
    }
    if (outputLimitExceeded) {
      return {
        type: "output_limit",
        message: "Execution output exceeded the persisted output limit",
      };
    }
    return undefined;
  }

  protected createStoppedResult(
    startedAt: Date,
    status: ExecutionStatus,
    message: string,
  ): ExecutionResult {
    const completedAt = new Date();
    const failureType =
      status === "cancelled" ? "cancelled" : status === "timed_out" ? "timeout" : "spawn_error";
    return this.createResult({
      status,
      startedAt,
      completedAt,
      stdout: { text: "", bytes: 0, truncated: false },
      stderr: { text: "", bytes: 0, truncated: false },
      timedOut: status === "timed_out",
      cancelled: status === "cancelled",
      error: { type: failureType, message },
    });
  }

  protected createResult(args: {
    status: ExecutionStatus;
    startedAt: Date;
    completedAt: Date;
    stdout: ExecutionStreamResult;
    stderr: ExecutionStreamResult;
    timedOut: boolean;
    cancelled: boolean;
    pid?: number;
    exitCode?: number;
    signal?: string;
    error?: ExecutionFailure;
    resolvedCwd?: string;
  }): ExecutionResult {
    return {
      status: args.status,
      exitCode: args.exitCode,
      signal: args.signal,
      stdout: args.stdout,
      stderr: args.stderr,
      durationMs: args.completedAt.getTime() - args.startedAt.getTime(),
      timedOut: args.timedOut,
      cancelled: args.cancelled,
      startedAt: args.startedAt,
      completedAt: args.completedAt,
      pid: args.pid,
      error: args.error,
      resolvedCwd: args.resolvedCwd,
    };
  }

  protected toFailure(type: ExecutionFailure["type"], error: unknown): ExecutionFailure {
    if (error instanceof Error) {
      return {
        type,
        message: error.message,
        cause: error,
      };
    }

    return {
      type,
      message: String(error),
      cause: error,
    };
  }

  protected emit(options: ExecutionRunOptions, event: ExecutionEvent): void {
    if (!options.onEvent) return;
    void Promise.resolve(options.onEvent(event)).catch(() => undefined);
  }
}
