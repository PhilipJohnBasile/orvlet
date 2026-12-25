/* eslint-disable max-lines -- This file is the single child lifecycle owner (spawn, pipes, writer, cancellation); splitting the state machine would scatter cleanup. */
import { spawn, type ChildProcess } from "node:child_process";
import { attachParentDeathWatchdog } from "@orvlet/shared/parent-death-watchdog";
import { BashFileOutput } from "./bash-file-output.js";
import { attachSanitizedBashOutput, drainSanitizedBashOutput } from "./sanitized-bash-output.js";
import { withCommandParentDeathWatchdog } from "./command-parent-death-watchdog.js";
import { memoryStoppedResult, startRequestMemoryGuard, type MemoryGuardHandle } from "./memory-guard.js";
import { readCapturedCwd } from "./cwd-capture.js";
import { defaultCwdDialect } from "./execution-command.js";
import { NodeExecutionAdapterProcess } from "./node-execution-adapter-process.js";
import { resolveLegacyExecutionOutputEncoding } from "./outputEncoding.js";
import {
  DEFAULT_TIMEOUT_MS,
  FORCE_EXIT_AFTER_KILL_MS,
  abortSignalReason,
  isBashMergedOutputRequest,
  isExpectedChildStdinClosureError,
} from "./execution-utils.js";
import type {
  ExitState,
  InternalExecutionRunOptions,
  StopReason,
} from "./execution-adapter-types.js";
import type {
  ExecutionRequest,
  ExecutionResult,
  ExecutionRunOptions,
  ExecutionShellDialect,
} from "@orvlet/contracts";

export class NodeExecutionAdapterRun extends NodeExecutionAdapterProcess {
  async run(
    request: ExecutionRequest,
    options: ExecutionRunOptions = {},
  ): Promise<ExecutionResult> {
    const startedAt = new Date();
    const useBashMergedOutput = isBashMergedOutputRequest(request);
    // Only an approved call with at least one filled secret gets the writer (row 3241). The absence
    // of the capability keeps the existing direct-file path, bytes and limits exactly.
    const sanitizedBashOutput = useBashMergedOutput && options.outputMask !== undefined;
    const bashOutputPaths = useBashMergedOutput
      ? this.outputPathsForRequest(request, sanitizedBashOutput)
      : undefined;
    // Declared before the writer so its failure callback can settle the same execution.
    let child: ChildProcess | undefined;
    let childReadyForTermination = false;
    let terminationRequested = false;
    let stopRequested = false;
    let finishExit: (state: ExitState) => void = () => undefined;
    let requestStop: (reason: StopReason) => void = () => undefined;
    let outputLimitExceeded = false;
    const internalOptions = options as InternalExecutionRunOptions;
    const aggregatePersistedBudget = internalOptions.sharePersistedOutputLimitAcrossStreams
      ? {
          bytes: 0,
          maxBytes: Math.max(0, this.persistedOutputLimit(request)),
        }
      : undefined;

    if (this.closePromise) {
      return this.createStoppedResult(startedAt, "cancelled", "Execution adapter is shutting down");
    }

    if (options.signal?.aborted) {
      return this.createStoppedResult(startedAt, "cancelled", "Execution cancelled before spawn");
    }

    let persistedLimitNotified = false;
    const onPersistedLimit =
      request.outputLimit?.killProcessOnPersistedLimit === true ||
      internalOptions.onPersistedLimit ||
      internalOptions.shouldStopOnPersistedLimit
        ? () => {
            if (persistedLimitNotified) return;
            persistedLimitNotified = true;
            internalOptions.onPersistedLimit?.();
            if (
              request.outputLimit?.killProcessOnPersistedLimit === true ||
              internalOptions.shouldStopOnPersistedLimit?.() === true
            ) {
              requestStop("output_limit");
            }
          }
        : undefined;
    const legacyOutputEncoding = resolveLegacyExecutionOutputEncoding({
      platform: this.platform,
      processEnv: this.processEnv,
    });
    // The resolved encoding is reused by separately parsed task records.
    internalOptions.onOutputEncodingResolved?.(legacyOutputEncoding);
    const file = useBashMergedOutput
      ? new BashFileOutput(
          bashOutputPaths!.stdoutPersistedOutputPath!,
          this.platform,
          legacyOutputEncoding,
          sanitizedBashOutput
            ? {
                mask: options.outputMask!,
                ...(bashOutputPaths!.sanitizationGeneration
                  ? { sanitizationGeneration: bashOutputPaths!.sanitizationGeneration }
                  : {}),
                sessionId: String(request.trace?.sessionId ?? "unknown-session"),
                toolCallId: String(request.trace?.attributes?.toolCallId ?? "unknown-tool-call"),
                rawOutputLimitBytes: this.persistedOutputLimit(request),
                onRawOutputLimit: () => requestStop("output_limit"),
                onWriteError: (error) => {
                  // Never fall back to raw output: stop the command and settle through the
                  // existing spawn-error path, which discards the partial sanitized file.
                  if (stopRequested || terminationRequested) return;
                  stopRequested = true;
                  if (child && childReadyForTermination) {
                    this.terminateProcessTree(child, true);
                    childReadyForTermination = false;
                  }
                  finishExit({ error });
                },
              }
            : {},
        )
      : undefined;
    const stdout = file
      ? undefined
      : this.createOutputCollector(
          request,
          "stdout",
          legacyOutputEncoding,
          onPersistedLimit,
          aggregatePersistedBudget,
        );
    const stderr = file
      ? undefined
      : this.createOutputCollector(
          request,
          "stderr",
          legacyOutputEncoding,
          onPersistedLimit,
          aggregatePersistedBudget,
        );
    let cwdDialect: ExecutionShellDialect = defaultCwdDialect(this.platform);
    let cwdFilePath: string | undefined;
    let timedOut = false;
    let cancelled = false;
    let exited = false;
    let childClosed = false;
    let executionSettled = false;
    let forceExitTimer: NodeJS.Timeout | undefined;
    let progressTimer: NodeJS.Timeout | undefined;
    let timeoutTimer: NodeJS.Timeout | undefined;
    let memoryGuard: MemoryGuardHandle | undefined;
    let memoryNotice: string | undefined;
    const timeoutMs = request.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    // The timeout is timed from spawn; before spawn, stopping can only come from cancellation or adapter close.
    const createPreSpawnStoppedResult = () =>
      this.createStoppedResult(
        startedAt,
        "cancelled",
        this.closePromise
          ? "Execution adapter is shutting down"
          : "Execution cancelled before spawn",
      );
    const stoppedBeforeSpawn = (): ExecutionResult | undefined => {
      if (!stopRequested && !this.closePromise && !options.signal?.aborted) return undefined;
      return createPreSpawnStoppedResult();
    };

    const terminateStartedChild = () => {
      if (!stopRequested || !child || !childReadyForTermination || terminationRequested) {
        return;
      }
      const startedChild = child;
      terminationRequested = true;
      // A root shell exit does not mean its process group and inherited-pipe descendants have exited.
      // cancel/close must still clean the whole execution after the head exits, avoiding orphans.
      this.terminateProcessTree(startedChild, useBashMergedOutput);
      if (file) {
        finishExit({ code: timedOut ? 143 : 137 });
        return;
      }
      forceExitTimer = setTimeout(() => {
        if (!exited) {
          finishExit({
            signal: "SIGKILL",
          });
        }
        // The process group may not reach every descendant;
        // Finally, release the read end held by Orvlet; an unknown process must not keep the CLI alive.
        this.destroyChildOutputStreams(startedChild);
      }, FORCE_EXIT_AFTER_KILL_MS);
      forceExitTimer.unref?.();
    };

    requestStop = (reason: StopReason) => {
      if (executionSettled || stopRequested || (file && exited)) return;
      stopRequested = true;
      if (reason === "timeout") {
        timedOut = true;
      } else if (reason === "cancelled" || reason === "memory_limit") {
        cancelled = true;
      } else {
        outputLimitExceeded = true;
      }
      terminateStartedChild();
    };

    const executionId = this.registerActiveExecution(requestStop);
    const abortHandler = () => {
      const reason = abortSignalReason(options.signal);
      requestStop(reason === "output_limit" ? "output_limit" : "cancelled");
    };
    if (options.signal?.aborted) {
      requestStop("cancelled");
    } else {
      options.signal?.addEventListener("abort", abortHandler, { once: true });
    }

    let releasePrepared: (() => void) | undefined;
    try {
      const prepared = await this.prepareChildSpawn(request, options);
      releasePrepared = prepared.release;

      // The shell init snapshot is created asynchronously; the user may cancel or close while waiting for the adapter.

      const stoppedAfterCommandPreparation = stoppedBeforeSpawn();
      if (stoppedAfterCommandPreparation) {
        return stoppedAfterCommandPreparation;
      }

      if (file) {
        await file.prepare();
        const stoppedAfterOutputPreparation = stoppedBeforeSpawn();
        if (stoppedAfterOutputPreparation) {
          await file.discard();
          return stoppedAfterOutputPreparation;
        }
        if (!file.sanitized) {
          prepared.spawnOptions.stdio = [
            request.stdin === undefined ? "ignore" : "pipe",
            file.fd!,
            file.fd!,
          ];
        }
        // Sanitized Bash keeps the two child pipes: the writer reads them, masks, then appends to
        // the file. The shell prelude merges stderr into stdout for the command's own output.
      }

      const launch = withCommandParentDeathWatchdog(prepared.command, prepared.spawnOptions);
      const spawnedChild = spawn(launch.file, launch.args, launch.options);
      if (launch.wrapped) attachParentDeathWatchdog(spawnedChild);
      child = spawnedChild;
      cwdDialect = prepared.cwdDialect;
      cwdFilePath = prepared.cwdFilePath;
      if (sanitizedBashOutput && file) {
        attachSanitizedBashOutput(spawnedChild, file);
      }

      const exitPromise = new Promise<ExitState>((resolve) => {
        finishExit = (state) => {
          if (exited) return;
          exited = true;
          file?.stopWatching();
          if (file) internalOptions.bashLifecycle?.onExit?.();
          resolve(state);
        };
        spawnedChild.once("error", (error) => finishExit({ error }));
        spawnedChild.once("exit", (code, signal) =>
          finishExit({
            code: code ?? undefined,
            signal: signal ?? undefined,
          }),
        );
      });

      const closePromise = new Promise<void>((resolve) => {
        spawnedChild.once("close", () => {
          childClosed = true;
          resolve();
        });
      });

      await file?.close();
      const watchBashLimit = () => {
        if (!file || exited || stopRequested) return;
        file.watchLimit(this.persistedOutputLimit(request), () => requestStop("output_limit"));
      };
      if (file) {
        watchBashLimit();
        if (internalOptions.bashLifecycle)
          internalOptions.bashLifecycle.onBackgrounded = watchBashLimit;
        if (options.onEvent && !exited && !internalOptions.bashLifecycle?.isBackgrounded()) {
          file.watchProgress(
            this.progressTailBytes,
            this.progressThresholdMs,
            this.progressIntervalMs,
            (output, outputPreview) => {
              this.emit(options, {
                type: "progress",
                elapsedMs: Date.now() - startedAt.getTime(),
                pid: spawnedChild.pid,
                stdoutBytes: output.bytes,
                stderrBytes: 0,
                stdoutTail: output.text,
                outputPreview,
                timestamp: new Date(),
              });
            },
          );
        }
      }
      childReadyForTermination = true;
      terminateStartedChild();

      this.emit(options, { type: "started", pid: spawnedChild.pid, timestamp: startedAt });

      // Recovery cause: the timer fires early during the preparation phase of the protected-resource sandbox's "the Age's Acts" — capability.
      // The probe may hang indefinitely, and the total timeout must cover the preparation phase. The sandbox retains only the preparation-phase shell snapshot /
      // When the artifact makes progress, timeoutMs is restored to run only as a boundary process, avoiding slow shell initialization.
      // If the short timeout expires before launch, timed_out; cancellation and close during the preparation period still fall back to stoppedBeforeSpawn.
      if (timeoutMs > 0) {
        timeoutTimer = setTimeout(() => requestStop("timeout"), timeoutMs);
      }
      // Opt-in memory cap (row 1845): stop a runaway command before it stalls the machine.
      memoryGuard = startRequestMemoryGuard({
        limitMb: request.memory?.limitMb,
        pid: spawnedChild.pid,
        options: this.options.memory,
        onExceeded: (notice) => {
          memoryNotice = notice;
          requestStop("memory_limit");
        },
      });

      if (stdout && stderr) {
        if (options.onEvent) {
          progressTimer = setInterval(() => {
            if (
              childClosed ||
              (exited && internalOptions.shouldRetainExecutionAfterRootExit?.() !== true)
            )
              return;
            const elapsedMs = Date.now() - startedAt.getTime();
            if (elapsedMs < this.progressThresholdMs) return;
            this.emit(options, {
              type: "progress",
              elapsedMs,
              pid: spawnedChild.pid,
              stdoutBytes: stdout.bytes,
              stderrBytes: stderr.bytes,
              stdoutTail: stdout.tailText(),
              stderrTail: stderr.tailText(),
              timestamp: new Date(),
            });
          }, this.progressIntervalMs);
          progressTimer.unref?.();
        }
        this.attachPipedOutput(spawnedChild, stdout, stderr, legacyOutputEncoding, options);
      }
      const inputFailure = this.writeChildInput(spawnedChild, request.stdin);

      const exitState = await exitPromise;
      if (!file) {
        await this.drainChildOutput(
          spawnedChild,
          closePromise,
          internalOptions,
          terminationRequested,
        );
        await Promise.all([stdout!.close(), stderr!.close()]);
      } else if (exitState.error) {
        await file.discard();
      } else if (sanitizedBashOutput) {
        await drainSanitizedBashOutput(closePromise, file);
      }
      const stdoutResult = file
        ? await this.readBashResult(file, request, internalOptions, exitState, outputLimitExceeded)
        : stdout!.result();
      const stderrResult = useBashMergedOutput
        ? { text: "", bytes: 0, truncated: false }
        : stderr!.result();
      const completedAt = new Date();
      if (file && outputLimitExceeded) cancelled = true;
      const baseStatus = this.statusFromExit(exitState, timedOut, cancelled, outputLimitExceeded);
      const stdinWriteError = inputFailure();
      const unexpectedStdinFailure =
        baseStatus === "completed" &&
        stdinWriteError &&
        !isExpectedChildStdinClosureError(stdinWriteError)
          ? this.toFailure("unknown", stdinWriteError)
          : undefined;
      const failure = exitState.error
        ? this.toFailure("spawn_error", exitState.error)
        : file && outputLimitExceeded
          ? { type: "output_limit" as const, message: "Command killed: output file exceeded 5GB" }
          : (this.statusFailure(timedOut, cancelled, outputLimitExceeded, timeoutMs) ??
            unexpectedStdinFailure);
      const status = unexpectedStdinFailure ? "failed" : baseStatus;
      const resolvedCwd =
        status === "completed" && exitState.code === 0
          ? readCapturedCwd(cwdFilePath, { dialect: cwdDialect })
          : undefined;
      const created = this.createResult({
        status,
        startedAt,
        completedAt,
        pid: spawnedChild.pid,
        exitCode: exitState.code,
        signal: exitState.signal,
        stdout: stdoutResult,
        stderr: stderrResult,
        timedOut,
        cancelled,
        error: failure,
        resolvedCwd,
      });
      const result = memoryNotice ? memoryStoppedResult(created, memoryNotice) : created;

      this.emitResult(options, result);
      return result;
    } catch (error) {
      if (!child) await file?.discard();
      if (stopRequested || this.closePromise || options.signal?.aborted) {
        return createPreSpawnStoppedResult();
      }
      const failure = this.toFailure("spawn_error", error);
      const result = this.createResult({
        status: "spawn_error",
        startedAt,
        completedAt: new Date(),
        stdout: file ? await file.result(this.bashInlineLimit(request)) : stdout!.result(),
        stderr: useBashMergedOutput ? { text: "", bytes: 0, truncated: false } : stderr!.result(),
        timedOut: false,
        cancelled: false,
        error: failure,
      });
      this.emitResult(options, result);
      return result;
    } finally {
      if (!exited)
        executionSettled = true;
      file?.stopWatching();
      if (internalOptions.bashLifecycle) internalOptions.bashLifecycle.onBackgrounded = undefined;
      await file?.close();
      if (timeoutTimer) clearTimeout(timeoutTimer);
      memoryGuard?.stop();
      if (progressTimer) clearInterval(progressTimer);
      if (forceExitTimer) clearTimeout(forceExitTimer);
      options.signal?.removeEventListener("abort", abortHandler);
      releasePrepared?.();
      this.completeActiveExecution(executionId);
    }
  }
}

export { withCommandParentDeathWatchdog };
