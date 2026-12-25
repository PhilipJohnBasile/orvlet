// Explicit editor commands run on the file's owning Host; they never save a draft.
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import {
  SELECTION_FILTER_MAX_BYTES,
  SELECTION_FILTER_STDERR_MAX_BYTES,
  SELECTION_FILTER_TIMEOUT_MS,
  selectionFilterOwnerSchema,
  selectionFilterRequestSchema,
  type SelectionFilterOwner,
  type SelectionFilterRequest,
  type SelectionFilterResult,
} from "@orvlet/shared";
import {
  attachParentDeathWatchdog,
  withParentDeathWatchdogStdio,
  wrapWithParentDeathWatchdog,
} from "@orvlet/shared/parent-death-watchdog";
import { terminateProcessTree } from "#src/process/processTreeTerminator.js";
import type { WorkspaceTextFileEditor } from "./workspaceTextFileEdit.js";

const MAX_ACTIVE = 4;
const MAX_RETAINED = 8;
const RETENTION_MS = 60_000;

interface Run {
  owner: SelectionFilterOwner;
  fingerprint: string;
  promise: Promise<SelectionFilterResult>;
  child?: ChildProcess;
  stop?: Exclude<SelectionFilterResult["status"], "succeeded">;
  message?: string;
  endedAt?: number;
  retentionTimer?: ReturnType<typeof setTimeout>;
}

function ownerKey(owner: SelectionFilterOwner): string {
  return owner.workspaceIdentity?.trim() || owner.workspaceRoot;
}

function failure(
  status: Exclude<SelectionFilterResult["status"], "succeeded">,
  message: string,
): SelectionFilterResult {
  return { status, message, stderr: "" };
}

/** Injectable timing/environment are Host test seams, never renderer-controlled settings. */
export function createSelectionFilterRunner(
  editor: WorkspaceTextFileEditor,
  options: {
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    retentionMs?: number;
  } = {},
) {
  const runs = new Map<string, Run>();
  const retentionMs = options.retentionMs ?? RETENTION_MS;
  let disposed = false;

  function stop(run: Run, status: NonNullable<Run["stop"]>, message: string) {
    if (run.endedAt || run.stop) return;
    run.stop = status;
    run.message = message;
    if (run.child)
      terminateProcessTree(run.child, { forceAfterMs: 1000, ownedProcessGroupId: run.child.pid });
  }

  function prune() {
    const completed = [...runs.entries()].filter(([, run]) => run.endedAt !== undefined);
    for (const [id, run] of completed)
      if (Date.now() - run.endedAt! > retentionMs) {
        clearTimeout(run.retentionTimer);
        runs.delete(id);
      }
    const retained = [...runs.entries()].filter(([, run]) => run.endedAt !== undefined);
    while (retained.length > MAX_RETAINED) {
      const [id, expired] = retained.shift()!;
      clearTimeout(expired.retentionTimer);
      runs.delete(id);
    }
  }

  async function execute(
    run: Run,
    request: SelectionFilterRequest,
  ): Promise<SelectionFilterResult> {
    // Reuse the editor's realpath, regular-file, UTF-8, size and .git admission boundary.
    const admission = await editor.read(request);
    if (run.stop) return failure(run.stop, run.message!);
    if (admission.status !== "ok") return failure("refused", admission.message);
    const cwd = await realpath(request.workspaceRoot);
    if (run.stop) return failure(run.stop, run.message!);
    return new Promise((resolve) => {
      let stdoutBytes = 0,
        stderrBytes = 0;
      const stdout: Buffer[] = [],
        stderr: Buffer[] = [];
      let finished = false;
      let child: ChildProcess;
      const deadline = setTimeout(
        () => stop(run, "timed-out", "The command exceeded 30 seconds and was stopped."),
        options.timeoutMs ?? SELECTION_FILTER_TIMEOUT_MS,
      );
      const finish = (result: SelectionFilterResult) => {
        if (finished) return;
        finished = true;
        clearTimeout(deadline);
        resolve(result);
      };
      const collect = (chunk: Buffer, stream: "stdout" | "stderr") => {
        if (run.stop) return;
        if (stream === "stdout") stdoutBytes += chunk.length;
        else stderrBytes += chunk.length;
        const limit =
          stream === "stdout" ? SELECTION_FILTER_MAX_BYTES : SELECTION_FILTER_STDERR_MAX_BYTES;
        if ((stream === "stdout" ? stdoutBytes : stderrBytes) > limit) {
          stop(
            run,
            "failed",
            `The command's ${stream} exceeded its output limit. The selection was kept.`,
          );
          return;
        }
        (stream === "stdout" ? stdout : stderr).push(chunk);
      };
      try {
        const launch = wrapWithParentDeathWatchdog("/bin/sh", ["-c", request.command]);
        child = spawn(launch.file, [...launch.args], {
          cwd,
          env: options.env ?? process.env,
          detached: true,
          stdio: withParentDeathWatchdogStdio(["pipe", "pipe", "pipe"]) as [
            "pipe",
            "pipe",
            "pipe",
            "pipe",
          ],
        });
        run.child = child;
        attachParentDeathWatchdog(child);
      } catch {
        finish(failure("failed", "The command could not be started. The selection was kept."));
        return;
      }
      child.stdout!.on("data", (chunk: Buffer) => collect(chunk, "stdout"));
      child.stderr!.on("data", (chunk: Buffer) => collect(chunk, "stderr"));
      child.stdin!.on("error", () => {
        // A command may intentionally exit without consuming all of stdin; its exit decides success.
      });
      child.once("error", () =>
        finish(failure("failed", "The command could not be started. The selection was kept.")),
      );
      child.once("close", (exitCode) => {
        if (run.stop) return finish(failure(run.stop, run.message!));
        try {
          const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
          const output = decoder.decode(Buffer.concat(stdout));
          const errors = decoder.decode(Buffer.concat(stderr));
          if (output.includes("\0") || errors.includes("\0")) throw new Error("Binary output");
          if (exitCode !== 0)
            return finish({
              status: "failed",
              message: `The command exited with ${exitCode ?? "a signal"}. The selection was kept.`,
              stderr: errors,
              exitCode,
            });
          finish({ status: "succeeded", stdout: output, stderr: errors, exitCode: 0 });
        } catch {
          finish(
            failure("failed", "The command returned non-text output. The selection was kept."),
          );
        }
      });
      child.stdin!.end(request.input, "utf8");
    });
  }

  function run(raw: SelectionFilterRequest): Promise<SelectionFilterResult> {
    const parsed = selectionFilterRequestSchema.safeParse(raw);
    if (!parsed.success)
      return Promise.resolve(failure("refused", "The selection filter request is invalid."));
    const request = parsed.data;
    prune();
    const fingerprint = createHash("sha256").update(JSON.stringify(request)).digest("hex");
    const existing = runs.get(request.runId);
    if (existing)
      return existing.fingerprint === fingerprint
        ? existing.promise
        : Promise.resolve(failure("refused", "This command request ID is already in use."));
    if (
      disposed ||
      [...runs.values()].filter((item) => item.endedAt === undefined).length >= MAX_ACTIVE
    )
      return Promise.resolve(
        failure(
          "refused",
          disposed
            ? "This workspace Host is closing."
            : "Four editor commands are already running on this Host.",
        ),
      );
    // Register before the first admission await so cancellation cannot race process creation.
    let settle!: (value: SelectionFilterResult) => void;
    const promise = new Promise<SelectionFilterResult>((resolve) => {
      settle = resolve;
    });
    const record: Run = {
      owner: selectionFilterOwnerSchema.parse({
        runId: request.runId,
        cancellationKey: request.cancellationKey,
        workspaceRoot: request.workspaceRoot,
        ...(request.workspaceIdentity ? { workspaceIdentity: request.workspaceIdentity } : {}),
      }),
      fingerprint,
      promise,
    };
    runs.set(request.runId, record);
    void execute(record, request)
      .catch(() =>
        failure("failed", "The command could not run in this project. The selection was kept."),
      )
      .then((result) => {
        record.endedAt = Date.now();
        record.child = undefined;
        record.retentionTimer = setTimeout(() => {
          if (runs.get(request.runId) === record) runs.delete(request.runId);
        }, retentionMs);
        record.retentionTimer.unref();
        settle(result);
        prune();
      });
    return promise;
  }

  async function cancel(raw: SelectionFilterOwner): Promise<{ cancelled: boolean }> {
    const parsed = selectionFilterOwnerSchema.safeParse(raw);
    if (!parsed.success) return { cancelled: false };
    const record = runs.get(parsed.data.runId);
    if (
      !record ||
      record.endedAt ||
      record.owner.cancellationKey !== parsed.data.cancellationKey ||
      ownerKey(record.owner) !== ownerKey(parsed.data)
    )
      return { cancelled: false };
    stop(record, "cancelled", "The command was cancelled. The selection was kept.");
    return { cancelled: true };
  }

  function disposeAll() {
    disposed = true;
    for (const record of runs.values())
      stop(record, "cancelled", "The workspace Host closed. The selection was kept.");
  }
  async function disposeAllAndWait() {
    disposeAll();
    await Promise.all([...runs.values()].map((record) => record.promise));
    for (const record of runs.values()) clearTimeout(record.retentionTimer);
    runs.clear();
  }
  return { run, cancel, disposeAll, disposeAllAndWait };
}
