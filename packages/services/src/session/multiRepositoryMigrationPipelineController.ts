// Validates user-reviewed inputs and exposes scoped operations to the Local Host task service.
import { randomUUID } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { isRemoteWorkspaceIdentity } from "@orvlet/shared";
import type { IOrvletTaskService } from "./orvletTaskService.js";
import {
  MAX_MIGRATION_PIPELINE_GOAL_CHARS,
  MAX_MIGRATION_PIPELINE_REPOSITORIES,
  migrationPipelineScopeSchema,
  startMultiRepositoryMigrationPipelineRequestSchema,
  topologicalRepositoryOrder,
  type MultiRepositoryMigrationPipelineController,
  type MultiRepositoryMigrationPipelineRecord,
  type MultiRepositoryMigrationPipelineScope,
  type MultiRepositoryMigrationRepositoryRecord,
  type StartMultiRepositoryMigrationPipelineRequest,
} from "./multiRepositoryMigrationPipelineTypes.js";
import { createMultiRepositoryMigrationPipelineRunner } from "./multiRepositoryMigrationPipelineRunner.js";
import { createMultiRepositoryMigrationPipelineStore } from "./multiRepositoryMigrationPipelineStore.js";

type PipelineTaskPort = Pick<
  IOrvletTaskService,
  "createTask" | "sendPrompt" | "getTaskSnapshot" | "onDynamicTaskTerminalOutcome" | "stopGeneration"
>;

export interface MultiRepositoryMigrationPipelineControllerOptions {
  tasks: PipelineTaskPort;
  dataRoot?: () => string;
  now?: () => number;
  createId?: () => string;
  verifyRepository?: (workspacePath: string) => Promise<string>;
  onError?: (error: unknown, pipelineId: string) => void;
}

function workspaceKey(path: string, identity?: string): string {
  return identity?.trim() || path;
}

function assertLocalTarget(scope: MultiRepositoryMigrationPipelineScope): void {
  const path = scope.ownerWorkspacePath.trim();
  const identity = scope.ownerWorkspaceIdentity?.trim();
  if (!path || !isAbsolute(path)) throw new Error("Choose a local project before starting a migration pipeline.");
  if (identity && (identity.startsWith("remote:") || isRemoteWorkspaceIdentity(identity))) {
    throw new Error("Multi-repository migration pipelines are available only for local projects.");
  }
}

function isInside(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path === "" || (!path.startsWith(`..${sep}`) && path !== ".." && !isAbsolute(path));
}

async function verifyLocalGitWorkingTree(workspacePath: string): Promise<string> {
  if (!isAbsolute(workspacePath.trim())) throw new Error("Repository paths must be absolute local paths.");
  const canonicalPath = await realpath(resolve(workspacePath));
  const root = await lstat(canonicalPath);
  if (!root.isDirectory()) throw new Error(`Repository folder is not a directory: ${workspacePath}`);
  const gitMarker = await lstat(join(canonicalPath, ".git")).catch(() => null);
  if (!gitMarker || (!gitMarker.isDirectory() && !gitMarker.isFile())) {
    throw new Error(`Choose a Git working tree: ${workspacePath}`);
  }
  return canonicalPath;
}

function scopeMatches(record: MultiRepositoryMigrationPipelineRecord, scope: MultiRepositoryMigrationPipelineScope): boolean {
  return record.ownerWorkspaceKey === workspaceKey(scope.ownerWorkspacePath, scope.ownerWorkspaceIdentity);
}

export function createMultiRepositoryMigrationPipelineController(
  options: MultiRepositoryMigrationPipelineControllerOptions,
): MultiRepositoryMigrationPipelineController {
  const now = options.now ?? Date.now;
  const createId = options.createId ?? randomUUID;
  const store = createMultiRepositoryMigrationPipelineStore({
    ...(options.dataRoot ? { dataRoot: options.dataRoot } : {}),
    now,
  });
  const runner = createMultiRepositoryMigrationPipelineRunner({ store, tasks: options.tasks, now, onError: options.onError });

  return {
    async start(params: StartMultiRepositoryMigrationPipelineRequest) {
      params = startMultiRepositoryMigrationPipelineRequestSchema.parse(params);
      assertLocalTarget(params);
      const goal = params.goal.trim();
      if (!goal || goal.length > MAX_MIGRATION_PIPELINE_GOAL_CHARS) {
        throw new Error(`Enter a migration goal of at most ${MAX_MIGRATION_PIPELINE_GOAL_CHARS} characters.`);
      }
      if (params.repositories.length < 2 || params.repositories.length > MAX_MIGRATION_PIPELINE_REPOSITORIES) {
        throw new Error(`Choose between 2 and ${MAX_MIGRATION_PIPELINE_REPOSITORIES} repositories.`);
      }
      const repositoryOrder = topologicalRepositoryOrder(params.repositories);
      const verifyRepository = options.verifyRepository ?? verifyLocalGitWorkingTree;
      const repositories: MultiRepositoryMigrationRepositoryRecord[] = await Promise.all(params.repositories.map(async (input) => {
        const identity = input.workspaceIdentity?.trim();
        if (identity && (identity.startsWith("remote:") || isRemoteWorkspaceIdentity(identity))) {
          throw new Error("Every migration repository must be local to this Host.");
        }
        const workspacePath = input.workspacePath.trim();
        const canonicalPath = await verifyRepository(workspacePath);
        return {
          ...input,
          workspacePath,
          ...(identity ? { workspaceIdentity: identity } : { workspaceIdentity: undefined }),
          label: input.label?.trim() || basename(canonicalPath),
          canonicalPath,
          status: "queued",
        };
      }));
      for (let left = 0; left < repositories.length; left += 1) {
        for (let right = left + 1; right < repositories.length; right += 1) {
          if (isInside(repositories[left]!.canonicalPath, repositories[right]!.canonicalPath) || isInside(repositories[right]!.canonicalPath, repositories[left]!.canonicalPath)) {
            throw new Error("Select separate, non-overlapping Git working trees for the pipeline.");
          }
        }
      }
      const ownerWorkspacePath = params.ownerWorkspacePath.trim();
      const ownerWorkspaceIdentity = params.ownerWorkspaceIdentity?.trim() || undefined;
      const timestamp = now();
      const record: MultiRepositoryMigrationPipelineRecord = {
        version: 1,
        id: createId(),
        ownerWorkspacePath,
        ...(ownerWorkspaceIdentity ? { ownerWorkspaceIdentity } : {}),
        ownerWorkspaceKey: workspaceKey(ownerWorkspacePath, ownerWorkspaceIdentity),
        goal,
        repositoryOrder,
        repositories,
        status: "running",
        createdAt: timestamp,
        updatedAt: timestamp,
        revision: 0,
      };
      await store.create(record);
      runner.start(record.id);
      return record;
    },

    async get(params) {
      params = migrationPipelineScopeSchema.extend({ pipelineId: z.string().uuid() }).parse(params);
      assertLocalTarget(params);
      const record = await store.get(params.pipelineId);
      return record && scopeMatches(record, params) ? record : null;
    },

    async list(params) {
      params = migrationPipelineScopeSchema.parse(params);
      assertLocalTarget(params);
      return (await store.list()).filter((record) => scopeMatches(record, params));
    },

    async stop(params) {
      params = migrationPipelineScopeSchema.extend({ pipelineId: z.string().uuid() }).parse(params);
      assertLocalTarget(params);
      const record = await store.get(params.pipelineId);
      if (!record || !scopeMatches(record, params)) return null;
      if (["completed", "failed", "stopped"].includes(record.status)) return record;
      const updated = await store.update(record.id, (current) => ({
        ...current,
        stopRequested: true,
        repositories: current.repositories.map((item) => item.status === "queued" ? { ...item, status: "blocked" } : item),
      }));
      await runner.stop(record.id);
      if (!runner.isRunning(record.id)) {
        return await store.get(record.id) ?? updated;
      }
      return await store.get(record.id);
    },

    async resume(params) {
      params = migrationPipelineScopeSchema.extend({ pipelineId: z.string().uuid() }).parse(params);
      assertLocalTarget(params);
      let record = await store.get(params.pipelineId);
      if (!record || !scopeMatches(record, params)) return null;
      if (runner.isRunning(record.id) || ["completed", "failed", "stopped"].includes(record.status)) return record;
      if (record.stopRequested) return record;
      const active = record.repositories.find((item) => ["creating", "submitting", "running", "needs-attention"].includes(item.status));
      if (active && (!active.taskId || !active.promptTraceId)) {
        return await store.update(record.id, (current) => ({
          ...current,
          status: "needs-attention",
          repositories: current.repositories.map((item) => item.id === active.id
            ? { ...item, status: "needs-attention", error: "The stage has no complete task identity. Review the repository and start a new pipeline instead of retrying it." }
            : item),
        }));
      }
      record = await store.update(record.id, (current) => ({
        ...current,
        status: "running",
        stopRequested: undefined,
        repositories: current.repositories.map((item) => item.status === "blocked" && !item.taskId
          ? { ...item, status: "queued", error: undefined }
          : item.status === "needs-attention" && item.taskId && item.promptTraceId
            ? { ...item, status: "running", error: undefined }
            : item),
      })) ?? record;
      runner.start(record.id);
      return record;
    },

    async dispose() {
      await runner.dispose();
    },
  };
}
