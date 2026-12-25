import { z } from "zod";

export const MAX_MIGRATION_PIPELINE_REPOSITORIES = 20;
export const MAX_MIGRATION_PIPELINE_GOAL_CHARS = 4_000;
export const MAX_MIGRATION_PIPELINE_SUMMARY_CHARS = 6_000;

export interface MultiRepositoryMigrationRepositoryInput {
  id: string;
  label?: string;
  workspacePath: string;
  workspaceIdentity?: string;
  dependsOn: string[];
}

export interface StartMultiRepositoryMigrationPipelineRequest {
  ownerWorkspacePath: string;
  ownerWorkspaceIdentity?: string;
  goal: string;
  repositories: MultiRepositoryMigrationRepositoryInput[];
}

export type MultiRepositoryMigrationRepositoryStatus =
  | "queued" | "creating" | "submitting" | "running" | "succeeded"
  | "failed" | "stopped" | "blocked" | "needs-attention";

export type MultiRepositoryMigrationPipelineStatus =
  | "running" | "completed" | "failed" | "stopped" | "needs-attention";

export interface MultiRepositoryMigrationRepositoryRecord extends MultiRepositoryMigrationRepositoryInput {
  canonicalPath: string;
  status: MultiRepositoryMigrationRepositoryStatus;
  taskId?: string;
  promptTraceId?: string;
  error?: string;
  startedAt?: number;
  finishedAt?: number;
}

export interface MultiRepositoryMigrationPipelineRecord {
  version: 1;
  id: string;
  ownerWorkspacePath: string;
  ownerWorkspaceIdentity?: string;
  ownerWorkspaceKey: string;
  goal: string;
  repositoryOrder: string[];
  repositories: MultiRepositoryMigrationRepositoryRecord[];
  status: MultiRepositoryMigrationPipelineStatus;
  stopRequested?: boolean;
  runnerLease?: { ownerId: string; generation: number; expiresAt: number };
  createdAt: number;
  updatedAt: number;
  revision: number;
}

export const migrationRepositoryRecordSchema = z.object({
  id: z.string().min(1).max(80),
  label: z.string().max(120).optional(),
  workspacePath: z.string().min(1).max(4_096),
  workspaceIdentity: z.string().min(1).max(2_048).optional(),
  dependsOn: z.array(z.string().min(1).max(80)).max(MAX_MIGRATION_PIPELINE_REPOSITORIES),
  canonicalPath: z.string().min(1).max(4_096),
  status: z.enum(["queued", "creating", "submitting", "running", "succeeded", "failed", "stopped", "blocked", "needs-attention"]),
  taskId: z.string().min(1).max(128).optional(),
  promptTraceId: z.string().min(1).max(128).optional(),
  error: z.string().max(2_000).optional(),
  startedAt: z.number().finite().optional(),
  finishedAt: z.number().finite().optional(),
});

export const migrationRepositoryInputSchema = z.object({
  id: z.string().trim().min(1).max(80),
  label: z.string().trim().max(120).optional(),
  workspacePath: z.string().trim().min(1).max(4_096),
  workspaceIdentity: z.string().trim().min(1).max(2_048).optional(),
  dependsOn: z.array(z.string().min(1).max(80)).max(MAX_MIGRATION_PIPELINE_REPOSITORIES),
}).strict();

export const startMultiRepositoryMigrationPipelineRequestSchema = z.object({
  ownerWorkspacePath: z.string().trim().min(1).max(4_096),
  ownerWorkspaceIdentity: z.string().trim().min(1).max(2_048).optional(),
  goal: z.string().max(MAX_MIGRATION_PIPELINE_GOAL_CHARS),
  repositories: z.array(migrationRepositoryInputSchema)
    .min(2)
    .max(MAX_MIGRATION_PIPELINE_REPOSITORIES),
}).strict();

export const migrationPipelineScopeSchema = z.object({
  ownerWorkspacePath: z.string().trim().min(1).max(4_096),
  ownerWorkspaceIdentity: z.string().trim().min(1).max(2_048).optional(),
}).strict();

export const migrationPipelineRecordSchema = z.object({
  version: z.literal(1),
  id: z.string().uuid(),
  ownerWorkspacePath: z.string().min(1).max(4_096),
  ownerWorkspaceIdentity: z.string().min(1).max(2_048).optional(),
  ownerWorkspaceKey: z.string().min(1).max(4_096),
  goal: z.string().min(1).max(MAX_MIGRATION_PIPELINE_GOAL_CHARS),
  repositoryOrder: z.array(z.string().min(1).max(80)).min(2).max(MAX_MIGRATION_PIPELINE_REPOSITORIES),
  repositories: z.array(migrationRepositoryRecordSchema).min(2).max(MAX_MIGRATION_PIPELINE_REPOSITORIES),
  status: z.enum(["running", "completed", "failed", "stopped", "needs-attention"]),
  stopRequested: z.boolean().optional(),
  runnerLease: z.object({
    ownerId: z.string().uuid(),
    generation: z.number().int().positive(),
    expiresAt: z.number().finite(),
  }).optional(),
  createdAt: z.number().finite(),
  updatedAt: z.number().finite(),
  revision: z.number().int().nonnegative(),
});

export interface MultiRepositoryMigrationPipelineScope {
  ownerWorkspacePath: string;
  ownerWorkspaceIdentity?: string;
}

export interface MultiRepositoryMigrationPipelineController {
  start(params: StartMultiRepositoryMigrationPipelineRequest): Promise<MultiRepositoryMigrationPipelineRecord>;
  get(params: MultiRepositoryMigrationPipelineScope & { pipelineId: string }): Promise<MultiRepositoryMigrationPipelineRecord | null>;
  list(params: MultiRepositoryMigrationPipelineScope): Promise<MultiRepositoryMigrationPipelineRecord[]>;
  stop(params: MultiRepositoryMigrationPipelineScope & { pipelineId: string }): Promise<MultiRepositoryMigrationPipelineRecord | null>;
  resume(params: MultiRepositoryMigrationPipelineScope & { pipelineId: string }): Promise<MultiRepositoryMigrationPipelineRecord | null>;
  dispose(): Promise<void>;
}

export const MIGRATION_PIPELINE_RUNNER_LEASE_MS = 60_000;

export function topologicalRepositoryOrder(
  repositories: readonly Pick<MultiRepositoryMigrationRepositoryInput, "id" | "dependsOn">[],
): string[] {
  if (repositories.length < 2 || repositories.length > MAX_MIGRATION_PIPELINE_REPOSITORIES) {
    throw new Error(`Choose between 2 and ${MAX_MIGRATION_PIPELINE_REPOSITORIES} repositories.`);
  }
  const ids = new Set<string>();
  for (const repository of repositories) {
    if (!repository.id.trim() || ids.has(repository.id)) throw new Error("Repository identifiers must be unique and non-empty.");
    ids.add(repository.id);
  }
  for (const repository of repositories) {
    const dependencies = new Set<string>();
    for (const dependency of repository.dependsOn) {
      if (!ids.has(dependency)) throw new Error(`A dependency for ${repository.id} is not selected.`);
      if (dependency === repository.id) throw new Error(`${repository.id} cannot depend on itself.`);
      if (dependencies.has(dependency)) throw new Error(`A dependency for ${repository.id} is listed more than once.`);
      dependencies.add(dependency);
    }
  }

  const ordered: string[] = [];
  const ready = repositories.filter((repository) => repository.dependsOn.length === 0).map(({ id }) => id);
  while (ready.length > 0) {
    const next = ready.shift()!;
    ordered.push(next);
    for (const repository of repositories) {
      if (ordered.includes(repository.id) || ready.includes(repository.id)) continue;
      if (repository.dependsOn.every((dependency) => ordered.includes(dependency))) ready.push(repository.id);
    }
  }
  if (ordered.length !== repositories.length) throw new Error("Repository dependencies contain a cycle.");
  return ordered;
}
