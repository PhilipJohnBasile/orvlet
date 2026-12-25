// Source-control forge accounts and pull requests (specs/source-control-forges.md).
import { z } from "zod";

export const forgeKindSchema = z.enum([
  "github",
  "gitlab",
  "forgejo",
  "gitea",
  "bitbucket",
  "azure-devops",
  "gitcafe",
  "tanstack-source",
  "cursor-origin",
]);
export type ForgeKind = z.infer<typeof forgeKindSchema>;

export const forgeAuthMethodSchema = z.enum(["saved-token", "env-token", "cli", "none", "off"]);
export type ForgeAuthMethod = z.infer<typeof forgeAuthMethodSchema>;

const hostSchema = z.string().trim().min(1).max(253);

export const forgeRepoRequestSchema = z.object({
  workspacePath: z.string().min(1),
  workspaceIdentity: z.string().optional(),
  /** A pasted repository or pull-request URL; chooses the server when several logins exist. */
  repositoryUrl: z.string().max(2048).optional(),
});
export type ForgeRepoRequest = z.infer<typeof forgeRepoRequestSchema>;

export const forgeHostRequestSchema = z.object({
  kind: forgeKindSchema,
  host: hostSchema,
});
export type ForgeHostRequest = z.infer<typeof forgeHostRequestSchema>;

export const forgeSaveTokenRequestSchema = forgeHostRequestSchema.extend({
  token: z.string().min(1).max(4096),
  /** Atlassian account email for Bitbucket email plus API token. */
  email: z.string().max(320).optional(),
});
export type ForgeSaveTokenRequest = z.infer<typeof forgeSaveTokenRequestSchema>;

export const forgeHostSettingsPatchSchema = forgeHostRequestSchema.extend({
  enabled: z.boolean().optional(),
  allowEnvToken: z.boolean().optional(),
  /** The CLI account the user picked for this host; null clears the pick. */
  account: z.string().max(200).nullable().optional(),
});
export type ForgeHostSettingsPatch = z.infer<typeof forgeHostSettingsPatchSchema>;

export const forgeHostStatusSchema = z.object({
  kind: forgeKindSchema,
  host: z.string(),
  enabled: z.boolean(),
  method: forgeAuthMethodSchema,
  /** The signed-in account for the active method, when it could be determined. */
  account: z.string().nullable(),
  /** Every CLI account found for the host. */
  accounts: z.array(z.string()),
  tokenSaved: z.boolean(),
  envVar: z.string().nullable(),
  envTokenAllowed: z.boolean(),
  cli: z.string().nullable(),
  cliInstalled: z.boolean(),
  detail: z.string(),
});
export type ForgeHostStatus = z.infer<typeof forgeHostStatusSchema>;

export const forgeErrorCodeSchema = z.enum([
  "not-configured", "no-remote", "unsupported", "auth", "not-found", "rate-limited", "network",
  "cli-missing", "off", "invalid", "failed",
]);
export type ForgeErrorCode = z.infer<typeof forgeErrorCodeSchema>;

export type ForgeResult<T> = { ok: true; value: T } | { ok: false; error: { code: ForgeErrorCode; message: string } };

export const forgePullRequestStateSchema = z.enum(["open", "closed", "merged", "declined"]);
export type ForgePullRequestState = z.infer<typeof forgePullRequestStateSchema>;

export const forgeCapabilitySchema = z.enum([
  "read", "create", "edit", "approve", "request-changes", "line-comment", "request-reviewers", "merge", "checks",
  "reopen", "restack", "revert", "resolve-discussion", "allow-collaboration",
]);
export type ForgeCapability = z.infer<typeof forgeCapabilitySchema>;

export const forgeLabelSchema = z.object({
  name: z.string(),
  color: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
});
export type ForgeLabel = z.infer<typeof forgeLabelSchema>;

export const forgePullRequestSchema = z.object({
  kind: forgeKindSchema,
  host: z.string(),
  number: z.number().int().nonnegative(),
  title: z.string(),
  body: z.string(),
  state: forgePullRequestStateSchema,
  draft: z.boolean(),
  url: z.string(),
  sourceBranch: z.string(),
  targetBranch: z.string(),
  author: z.string().nullable(),
  reviewers: z.array(z.string()),
  mergeable: z.boolean().nullable(),
  headSha: z.string().nullable(),
  updatedAt: z.string().nullable(),
  allowCollaboration: z.boolean().nullable().optional(),
  isPrivate: z.boolean().optional(),
  labels: z.array(forgeLabelSchema).optional(),
});
export type ForgePullRequest = z.infer<typeof forgePullRequestSchema>;

export const forgeCheckSchema = z.object({
  name: z.string(),
  state: z.enum(["pass", "fail", "pending", "skipping", "cancel"]),
  url: z.string().nullable(),
});
export type ForgeCheck = z.infer<typeof forgeCheckSchema>;

export const forgePullRequestRefSchema = forgeRepoRequestSchema.extend({
  number: z.number().int().positive(),
});
export type ForgePullRequestRef = z.infer<typeof forgePullRequestRefSchema>;

export const forgeListRequestSchema = forgeRepoRequestSchema.extend({
  state: z.enum(["open", "closed", "merged", "all"]).default("open"),
});
export type ForgeListRequest = z.input<typeof forgeListRequestSchema>;

export const forgeCreateRequestSchema = forgeRepoRequestSchema.extend({
  title: z.string().trim().min(1).max(256),
  body: z.string().max(65_536).default(""),
  sourceBranch: z.string().min(1).max(255),
  targetBranch: z.string().min(1).max(255),
  draft: z.boolean().optional(),
  private: z.boolean().optional(),
});
export type ForgeCreateRequest = z.input<typeof forgeCreateRequestSchema>;

export const forgeEditRequestSchema = forgePullRequestRefSchema.extend({
  title: z.string().trim().min(1).max(256),
  body: z.string().max(65_536),
});
export type ForgeEditRequest = z.infer<typeof forgeEditRequestSchema>;

export const forgeReviewRequestSchema = forgePullRequestRefSchema.extend({
  decision: z.enum(["approve", "request-changes", "comment"]),
  body: z.string().max(65_536).default(""),
});
export type ForgeReviewRequest = z.input<typeof forgeReviewRequestSchema>;

export const forgeLineCommentRequestSchema = forgePullRequestRefSchema.extend({
  path: z.string().min(1).max(1024),
  line: z.number().int().positive(),
  body: z.string().trim().min(1).max(65_536),
  /** The head commit the line number refers to. */
  headSha: z.string().regex(/^[0-9a-f]{40,64}$/u),
});
export type ForgeLineCommentRequest = z.infer<typeof forgeLineCommentRequestSchema>;

export const forgeReviewersRequestSchema = forgePullRequestRefSchema.extend({
  reviewers: z.array(z.string().trim().min(1).max(200)).min(1).max(15),
});
export type ForgeReviewersRequest = z.infer<typeof forgeReviewersRequestSchema>;

export const forgeMergeRequestSchema = forgePullRequestRefSchema.extend({
  /** Must be one of the methods the repository allows; the Host re-reads them. */
  method: z.enum(["merge", "squash", "rebase"]).optional(),
  headSha: z.string().regex(/^[0-9a-f]{40,64}$/u).optional(),
});
export type ForgeMergeRequest = z.infer<typeof forgeMergeRequestSchema>;

export const forgeRevertPullRequestRequestSchema = forgePullRequestRefSchema.extend({
  /** Optional target branch name for the revert commit or merge request. */
  branch: z.string().trim().min(1).max(255).optional(),
});
export type ForgeRevertPullRequestRequest = z.infer<typeof forgeRevertPullRequestRequestSchema>;

export const forgeResolveDiscussionRequestSchema = forgePullRequestRefSchema.extend({
  /** Forge discussion identifier (non-diff overview or diff thread). */
  discussionId: z.string().trim().min(1).max(256),
  resolved: z.boolean(),
});
export type ForgeResolveDiscussionRequest = z.infer<typeof forgeResolveDiscussionRequestSchema>;

export const forgeSetAllowCollaborationRequestSchema = forgePullRequestRefSchema.extend({
  allowCollaboration: z.boolean(),
});
export type ForgeSetAllowCollaborationRequest = z.infer<typeof forgeSetAllowCollaborationRequestSchema>;

export const forgeAcknowledgementSchema = z.object({
  url: z.string().nullable(),
  message: z.string(),
});
export type ForgeAcknowledgement = z.infer<typeof forgeAcknowledgementSchema>;

export interface ForgeRepositoryInfo {
  kind: ForgeKind | null;
  host: string;
  path: string;
  capabilities: ForgeCapability[];
  status: ForgeHostStatus | null;
}

// Read-only, repository-scoped completion; never a posting command (row 3246).
export const forgeReferenceRequestSchema = forgeRepoRequestSchema.omit({ repositoryUrl: true }).extend({
  sigil: z.enum(["@", "#", "!"]),
  query: z.string().min(1).max(100).regex(/^[\p{L}\p{N}_.-]+$/u),
});
export type ForgeReferenceRequest = z.infer<typeof forgeReferenceRequestSchema>;
export const forgeReferenceSuggestionSchema = z.object({
  token: z.string().max(202).regex(/^(?:@[\p{L}\p{N}_.-]+|[#!][1-9][0-9]*)$/u),
  label: z.string().min(1).max(512),
});
export const forgeReferenceSuggestionsSchema = z.array(forgeReferenceSuggestionSchema).max(10);
export type ForgeReferenceSuggestion = z.infer<typeof forgeReferenceSuggestionSchema>;
