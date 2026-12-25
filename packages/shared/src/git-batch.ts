import { z } from "zod";

const text = z.string().trim().min(1).max(4096);
const hash = z.string().regex(/^[a-f0-9]{64}$/u);
const remote = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/u);
export const gitBatchTargetSchema = z.object({
  workspacePath: text,
  workspaceIdentity: text.optional(),
  remoteSessionId: text.optional(),
  remoteName: remote.default("origin"),
}).strict();
export const gitBatchPlanSchema = z.object({
  target: gitBatchTargetSchema,
  repoRoot: text,
  repositoryId: hash,
  stateHash: hash,
  branch: z.string().max(4096).nullable(),
  upstreamBranch: z.string().max(4096).nullable(),
  head: z.string().regex(/^[a-f0-9]{40,64}$/u).nullable(),
  remotes: z.array(remote).max(128),
  pullBlocked: z.string().max(2048).nullable(),
}).strict();
export const gitBatchActionSchema = z.enum(["fetch", "pull"]);
export const gitBatchRunSchema = z.object({
  ...gitBatchTargetSchema.shape,
  action: gitBatchActionSchema,
  expectedRepositoryId: hash,
  expectedStateHash: hash,
}).strict();
export const gitBatchResultSchema = z.object({
  action: gitBatchActionSchema,
  repositoryId: hash,
  status: z.enum(["completed", "failed", "refused"]),
  beforeHead: z.string().max(64).nullable(),
  afterHead: z.string().max(64).nullable(),
  message: z.string().max(2048),
}).strict();
export type GitBatchTarget = z.input<typeof gitBatchTargetSchema>;
export type GitBatchPlan = z.infer<typeof gitBatchPlanSchema>;
export type GitBatchRun = z.input<typeof gitBatchRunSchema>;
export type GitBatchResult = z.infer<typeof gitBatchResultSchema>;
export type GitBatchAction = z.infer<typeof gitBatchActionSchema>;
