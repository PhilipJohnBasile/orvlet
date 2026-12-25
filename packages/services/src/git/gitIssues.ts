import { z } from "zod";

const boundedText = z.string().trim().min(1).max(4096);
export const gitIssueRepositorySchema = z.object({
  host: z.string().min(1).max(253).regex(/^[A-Za-z0-9.-]+$/),
  path: z.string().min(3).max(1024).regex(/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+$/)
    .refine((value) => value.split("/").every((segment) => segment !== "." && segment !== ".."), "Repository paths cannot contain dot segments."),
}).strict();
export const gitIssueTargetSchema = z.object({
  workspacePath: boundedText,
  workspaceIdentity: boundedText.optional(),
  forge: z.enum(["github", "gitlab"]),
  remoteName: z.string().min(1).max(64).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/).default("origin"),
}).strict();
export const gitIssueListSchema = gitIssueTargetSchema.extend({ repository: gitIssueRepositorySchema, page: z.number().int().min(1).max(100).default(1) });
export const gitIssuePreviewSchema = gitIssueTargetSchema.extend({
  repository: gitIssueRepositorySchema,
  number: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});
export type GitIssueTarget = z.input<typeof gitIssueTargetSchema>;
export type GitIssueListRequest = z.input<typeof gitIssueListSchema>;
export type GitIssuePreviewRequest = z.input<typeof gitIssuePreviewSchema>;
export type GitIssueRepository = z.infer<typeof gitIssueRepositorySchema>;
export interface GitIssueSummary {
  number: number;
  title: string;
  url: string;
  state: string;
}
export interface GitIssueList {
  repository: GitIssueRepository;
  issues: GitIssueSummary[];
  page: number;
  hasMore: boolean;
}
export interface GitIssuePreview extends GitIssueSummary {
  repository: GitIssueRepository;
  body: string;
  updatedAt: string;
  digest: string;
}
export interface IGitIssueService {
  getIssueRepository(request: GitIssueTarget): Promise<GitIssueRepository>;
  listIssues(request: GitIssueListRequest): Promise<GitIssueList>;
  previewIssue(request: GitIssuePreviewRequest): Promise<GitIssuePreview>;
}
