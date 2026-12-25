// Sequential Host runner. A dependent task starts only after its prerequisites terminate successfully.
import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import type { TraceId } from "@orvlet/shared";
import type { OrvletTaskTerminalOutcome } from "./orvletTaskService.js";
import {
  MIGRATION_PIPELINE_RUNNER_LEASE_MS,
  type MultiRepositoryMigrationPipelineRecord,
  type MultiRepositoryMigrationRepositoryRecord,
} from "./multiRepositoryMigrationPipelineTypes.js";
import type { MultiRepositoryMigrationPipelineStore } from "./multiRepositoryMigrationPipelineStore.js";
import {
  blockQueued,
  latestAssistantSummary,
  promptFor,
  waitForTerminalOutcome,
  type PipelineTaskPort,
} from "./multiRepositoryMigrationPipelineRunnerHelpers.js";

export interface MultiRepositoryMigrationPipelineRunnerOptions {
  store: MultiRepositoryMigrationPipelineStore;
  tasks: PipelineTaskPort;
  now?: () => number;
  onError?: (error: unknown, pipelineId: string) => void;
}


export function createMultiRepositoryMigrationPipelineRunner(
  options: MultiRepositoryMigrationPipelineRunnerOptions,
) {
  const now = options.now ?? Date.now;
  const runners = new Map<string, Promise<void>>();
  const pendingWaits = new Set<() => void>();
  const stopRequested = new Set<string>();
  const ownerId = randomUUID();
  const claims = new Map<string, number>();
  const leaseLost = new Set<string>();
  let disposed = false;

  const ownedUpdate = async (
    pipelineId: string,
    change: (record: MultiRepositoryMigrationPipelineRecord) => MultiRepositoryMigrationPipelineRecord,
  ) => {
    const generation = claims.get(pipelineId);
    if (!generation) return null;
    return await options.store.updateOwned(pipelineId, ownerId, generation, change);
  };

  const ownsLease = async (pipelineId: string): Promise<boolean> => {
    if (disposed || leaseLost.has(pipelineId)) return false;
    const generation = claims.get(pipelineId);
    const record = await options.store.get(pipelineId);
    const lease = record?.runnerLease;
    const stillOwned = Boolean(lease && generation && lease.ownerId === ownerId
      && lease.generation === generation && lease.expiresAt > now());
    if (!stillOwned) leaseLost.add(pipelineId);
    return stillOwned;
  };

  const updateOutcome = async (
    pipelineId: string,
    repositoryId: string,
    outcome: OrvletTaskTerminalOutcome,
  ) => await ownedUpdate(pipelineId, (record) => {
    const interrupted = outcome.outcome === "stopped" || outcome.interrupted === true;
    const status: MultiRepositoryMigrationRepositoryRecord["status"] = outcome.outcome === "failed" ? "failed" : interrupted ? "stopped" : "succeeded";
    const repositoryError = status === "failed"
      ? outcome.error?.slice(0, 2_000) ?? "The agent task failed."
      : interrupted ? "The agent task was stopped before the pipeline could continue." : undefined;
    const nextRepositories = record.repositories.map((repository) => repository.id === repositoryId
      ? { ...repository, status, ...(repositoryError ? { error: repositoryError } : { error: undefined }), finishedAt: now() }
      : repository);
    const pipelineStatus: MultiRepositoryMigrationPipelineRecord["status"] = status === "failed" ? "failed"
      : status === "stopped" ? (record.stopRequested ? "stopped" : "needs-attention")
        : "running";
    return {
      ...record,
      repositories: status === "succeeded" ? nextRepositories : blockQueued({ ...record, repositories: nextRepositories }),
      status: pipelineStatus,
    };
  });

  const snapshotFor = async (repository: MultiRepositoryMigrationRepositoryRecord) => {
    if (!repository.taskId) return null;
    return await options.tasks.getTaskSnapshot({
      taskId: repository.taskId,
      workspacePath: repository.workspacePath,
      ...(repository.workspaceIdentity ? { workspaceIdentity: repository.workspaceIdentity } : {}),
      messageLimit: 32,
      byteBudget: 64 * 1024,
      toolLimit: 0,
      clientMode: "desktop-continuous",
    });
  };

  const terminalOutcomeFromSnapshot = (
    snapshot: NonNullable<Awaited<ReturnType<typeof snapshotFor>>>,
    repository: MultiRepositoryMigrationRepositoryRecord,
  ): OrvletTaskTerminalOutcome | null => {
    if (snapshot.meta.status === "error") {
      return {
        taskId: repository.taskId!,
        inputId: repository.promptTraceId,
        outcome: "failed",
        error: "The recorded agent task failed before the pipeline resumed.",
      };
    }
    if (snapshot.meta.status === "running" && snapshot.runtime?.activeTurnKind) return null;
    if ((snapshot.meta.status === "completed" || snapshot.meta.status === "stopped")) {
      const lastAssistant = snapshot.messages.slice().reverse().find((message) => message.role === "assistant");
      if (lastAssistant?.interrupted) {
        return {
          taskId: repository.taskId!,
          inputId: repository.promptTraceId,
          outcome: "stopped",
          interrupted: true,
        };
      }
      if (lastAssistant?.content.trim()) {
        return {
          taskId: repository.taskId!,
          inputId: repository.promptTraceId,
          outcome: "succeeded",
        };
      }
    }
    throw new Error("The existing task's terminal state is ambiguous. Open and review it before continuing downstream repositories.");
  };

  const finishRecoveredTask = async (pipelineId: string, repository: MultiRepositoryMigrationRepositoryRecord) => {
    const snapshot = await snapshotFor(repository);
    if (!snapshot) {
      await ownedUpdate(pipelineId, (record) => ({
        ...record,
        status: "needs-attention",
        repositories: record.repositories.map((item) => item.id === repository.id
          ? { ...item, status: "needs-attention", error: "The recorded agent task is unavailable; no replacement task was started." }
          : item),
      }));
      return "stop" as const;
    }
    const lastAssistant = snapshot.messages.slice().reverse().find((message) => message.role === "assistant");
    if (snapshot.meta.status === "error") {
      await ownedUpdate(pipelineId, (record) => ({
        ...record,
        status: "failed",
        repositories: blockQueued({ ...record, repositories: record.repositories.map((item) => item.id === repository.id
          ? { ...item, status: "failed", error: "The recorded agent task failed before the pipeline resumed.", finishedAt: now() }
          : item) }),
      }));
      return "stop" as const;
    }
    if ((snapshot.meta.status === "completed" || snapshot.meta.status === "stopped") && lastAssistant && !lastAssistant.interrupted && lastAssistant.content.trim()) {
      await ownedUpdate(pipelineId, (record) => ({
        ...record,
        repositories: record.repositories.map((item) => item.id === repository.id
          ? { ...item, status: "succeeded", finishedAt: now(), error: undefined }
          : item),
      }));
      return "continue" as const;
    }
    if ((snapshot.meta.status === "completed" || snapshot.meta.status === "stopped") && lastAssistant?.interrupted) {
      await ownedUpdate(pipelineId, (record) => ({
        ...record,
        status: record.stopRequested ? "stopped" : "needs-attention",
        repositories: record.repositories.map((item) => item.id === repository.id
          ? { ...item, status: "stopped", error: "The recorded agent task was interrupted before the pipeline resumed.", finishedAt: now() }
          : item),
      }));
      return "stop" as const;
    }
    if (snapshot.meta.status === "running" && snapshot.runtime?.activeTurnKind && repository.promptTraceId) {
      const outcome = await waitForTerminalOutcome(
        options.tasks,
        repository.taskId!,
        repository.promptTraceId as TraceId,
        pendingWaits,
        async () => {
          const currentSnapshot = await snapshotFor(repository);
          if (!currentSnapshot) throw new Error("The recorded agent task became unavailable during pipeline recovery.");
          return terminalOutcomeFromSnapshot(currentSnapshot, repository);
        },
      ).promise;
      if (!outcome) return "stop" as const;
      await updateOutcome(pipelineId, repository.id, outcome);
      return outcome.outcome === "succeeded" && !outcome.interrupted ? "continue" : "stop";
    }
    await ownedUpdate(pipelineId, (record) => ({
      ...record,
      status: "needs-attention",
      repositories: record.repositories.map((item) => item.id === repository.id
        ? { ...item, status: "needs-attention", error: "The existing task's terminal state is ambiguous. Open and review it before starting downstream repositories." }
        : item),
    }));
    return "stop" as const;
  };

  const run = async (pipelineId: string): Promise<void> => {
    const generation = await options.store.claimRunner(pipelineId, ownerId, MIGRATION_PIPELINE_RUNNER_LEASE_MS);
    if (!generation) return;
    claims.set(pipelineId, generation);
    leaseLost.delete(pipelineId);
    let renewalTimer: ReturnType<typeof setTimeout> | undefined;
    let renewCancelled = false;
    const renewLease = async () => {
      if (renewCancelled) return;
      let stillOwned = false;
      try {
        stillOwned = await options.store.renewRunner(
          pipelineId,
          ownerId,
          generation,
          MIGRATION_PIPELINE_RUNNER_LEASE_MS,
        );
      } catch {
        leaseLost.add(pipelineId);
        return;
      }
      if (!stillOwned) {
        leaseLost.add(pipelineId);
        return;
      }
      renewalTimer = setTimeout(() => void renewLease(), MIGRATION_PIPELINE_RUNNER_LEASE_MS / 3);
      renewalTimer.unref?.();
    };
    renewalTimer = setTimeout(() => void renewLease(), MIGRATION_PIPELINE_RUNNER_LEASE_MS / 3);
    renewalTimer.unref?.();
    try {
      for (;;) {
        if (!await ownsLease(pipelineId)) return;
        let record = await options.store.get(pipelineId);
        if (!record || record.status !== "running") return;
        if (stopRequested.has(pipelineId) || record.stopRequested) {
          await ownedUpdate(pipelineId, (current) => ({ ...current, status: "stopped", repositories: blockQueued(current) }));
          return;
        }
        const active = record.repositories.find((item) => ["creating", "submitting", "running"].includes(item.status));
        if (active) {
          if (!active.taskId || !active.promptTraceId) {
            await ownedUpdate(pipelineId, (current) => ({
              ...current,
              status: "needs-attention",
              repositories: current.repositories.map((item) => item.id === active.id
                ? { ...item, status: "needs-attention", error: "The Host stopped while this task was being admitted. Review the repository before continuing." }
                : item.status === "queued" ? { ...item, status: "blocked" } : item),
            }));
            return;
          }
          if (await finishRecoveredTask(pipelineId, active) === "stop") return;
          continue;
        }
        const nextId = record.repositoryOrder.find((id) => record!.repositories.some((item) => item.id === id && item.status === "queued"));
        const next = nextId ? record.repositories.find((item) => item.id === nextId) : undefined;
        if (!next) {
          await ownedUpdate(pipelineId, (current) => ({ ...current, status: current.repositories.some((item) => item.status === "needs-attention") ? "needs-attention" : "completed" }));
          return;
        }
        const dependencies = next.dependsOn.map((id) => record!.repositories.find((item) => item.id === id)!);
        if (dependencies.some((item) => item.status !== "succeeded")) {
          await ownedUpdate(pipelineId, (current) => ({
            ...current,
            repositories: blockQueued({ ...current, repositories: current.repositories.map((item) => item.id === next.id
              ? { ...item, status: "blocked", error: "A prerequisite repository did not complete successfully.", finishedAt: now() }
              : item) }),
            status: "failed",
          }));
          return;
        }
        const creating = await ownedUpdate(pipelineId, (current) => ({
          ...current,
          repositories: current.repositories.map((item) => item.id === next.id
            ? { ...item, status: "creating", startedAt: now(), error: undefined }
            : item),
        }));
        if (!creating) return;
        const summaries = await Promise.all(dependencies.map(async (dependency) => {
          if (!dependency.taskId) throw new Error(`Completed prerequisite ${dependency.id} has no task identity.`);
          return {
            label: dependency.label ?? basename(dependency.canonicalPath),
            summary: latestAssistantSummary(await snapshotFor(dependency)),
          };
        }));
        if (!await ownsLease(pipelineId)) return;
        const task = await options.tasks.createTask({
          workspacePath: next.workspacePath,
          ...(next.workspaceIdentity ? { workspaceIdentity: next.workspaceIdentity } : {}),
          mode: "build",
          // The prompt follows at once: the session's main record is written with that first prompt,
          // as for every other caller that creates a task and sends its first prompt itself.
          deferPersistenceUntilFirstPrompt: true,
        });
        if (disposed) return;
        const admitted = await ownedUpdate(pipelineId, (current) => ({
          ...current,
          repositories: current.repositories.map((item) => item.id === next.id
            ? { ...item, status: "submitting", taskId: task.taskId }
            : item),
        }));
        if (!admitted) return;
        const traceId = randomUUID() as TraceId;
        const traced = await ownedUpdate(pipelineId, (current) => ({
          ...current,
          repositories: current.repositories.map((item) => item.id === next.id ? { ...item, promptTraceId: traceId } : item),
        }));
        if (!traced || !await ownsLease(pipelineId)) return;
        const terminal = waitForTerminalOutcome(options.tasks, task.taskId, traceId, pendingWaits);
        const latest = await options.store.get(pipelineId);
        if (latest?.stopRequested || stopRequested.has(pipelineId)) {
          terminal.dispose();
          await ownedUpdate(pipelineId, (current) => ({
            ...current,
            status: "stopped",
            repositories: current.repositories.map((item) => item.id === next.id
              ? { ...item, status: "stopped", error: "Pipeline stopped before the task prompt was submitted.", finishedAt: now() }
              : item.status === "queued" ? { ...item, status: "blocked" } : item),
          }));
          return;
        }
        if (!await ownsLease(pipelineId)) {
          terminal.dispose();
          return;
        }
        try {
          await options.tasks.sendPrompt({ taskId: task.taskId, traceId, content: promptFor(record.goal, summaries) });
        } catch (error) {
          terminal.dispose();
          throw error;
        }
        if (disposed) return;
        const running = await ownedUpdate(pipelineId, (current) => ({
          ...current,
          repositories: current.repositories.map((item) => item.id === next.id ? { ...item, status: "running" } : item),
        }));
        if (!running) return;
        const outcome = await terminal.promise;
        if (!outcome) return;
        const updated = await updateOutcome(pipelineId, next.id, outcome);
        if (!updated || updated.status !== "running") return;
      }
    } catch (error) {
      options.onError?.(error, pipelineId);
      await ownedUpdate(pipelineId, (record) => {
        const active = record.repositories.find((item) => ["creating", "submitting", "running"].includes(item.status));
        return {
          ...record,
          repositories: record.repositories.map((item) => item.id === active?.id
            ? { ...item, status: "needs-attention", error: error instanceof Error ? error.message.slice(0, 2_000) : "The pipeline needs attention.", finishedAt: now() }
            : item.status === "queued" ? { ...item, status: "blocked" } : item),
          status: "needs-attention",
        };
      });
    } finally {
      renewCancelled = true;
      if (renewalTimer) clearTimeout(renewalTimer);
      const finalRecord = await options.store.get(pipelineId).catch(() => null);
      if (finalRecord?.runnerLease?.ownerId === ownerId && finalRecord.runnerLease.generation === generation) {
        await options.store.releaseRunner(pipelineId, ownerId, generation).catch(() => undefined);
      }
      claims.delete(pipelineId);
      runners.delete(pipelineId);
    }
  };

  return {
    start(pipelineId: string) {
      if (disposed) return;
      if (runners.has(pipelineId)) return;
      runners.set(pipelineId, Promise.resolve()
        .then(() => run(pipelineId))
        .catch((error: unknown) => options.onError?.(error, pipelineId))
        .finally(() => runners.delete(pipelineId)));
    },
    isRunning(pipelineId: string) {
      return runners.has(pipelineId);
    },
    async stop(pipelineId: string) {
      stopRequested.add(pipelineId);
      const record = await options.store.get(pipelineId);
      const active = record?.repositories.find((item) => ["submitting", "running"].includes(item.status) && item.taskId);
      if (active?.taskId) {
        await options.tasks.stopGeneration({
          taskId: active.taskId,
          workspacePath: active.workspacePath,
          ...(active.workspaceIdentity ? { workspaceIdentity: active.workspaceIdentity } : {}),
        });
        if (!runners.has(pipelineId)) {
          await options.store.update(pipelineId, (current) => ({
            ...current,
            status: "needs-attention",
            repositories: current.repositories.map((item) => item.id === active.id
              ? { ...item, status: "needs-attention", error: "A stop was sent to the existing task. Open that task to confirm its final state before continuing." }
              : item),
          }));
        }
      } else if (!runners.has(pipelineId)) {
        await options.store.update(pipelineId, (current) => ({ ...current, status: "stopped" }));
      }
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      for (const cancel of pendingWaits) cancel();
      await Promise.allSettled(runners.values());
    },
  };
}
