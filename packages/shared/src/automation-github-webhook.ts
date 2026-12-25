import { z } from "zod";
import { InvalidAutomationEventTriggerError } from "./automation-event-trigger-error.js";

/** Public event fields retained by the existing automation event-state owner. */
export const GITHUB_PULL_REQUEST_WEBHOOK_PENDING_LIMIT = 50;
export const GITHUB_PULL_REQUEST_WEBHOOK_MAX_BODY_BYTES = 1_048_576;
export const AUTOMATION_GITHUB_WEBHOOK_SECRET_PREFIX = "automation-github-webhook:";
export const gitHubWebhookRepositorySchema = z.string().regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/u)
  .refine((value) => value.split("/").every((part) => part !== "." && part !== ".."));
export const gitHubWebhookSecretIdSchema = z.string().uuid();
const secureUrl = z.string().max(2_048).url().refine((value) => {
  const url = new URL(value);
  return url.protocol === "https:" && !url.username && !url.password;
});
export const gitHubPullRequestWebhookSchema = z.object({
  deliveryId: z.string().regex(/^[0-9a-f-]{16,64}$/iu),
  action: z.enum(["opened", "reopened", "synchronize", "ready_for_review"]),
  repository: z.object({ fullName: gitHubWebhookRepositorySchema, url: secureUrl }).strict(),
  pullRequest: z.object({
    number: z.number().int().positive().safe(),
    title: z.string().min(1).max(2_000),
    url: secureUrl,
    author: z.string().min(1).max(100),
    draft: z.boolean(),
    baseRef: z.string().min(1).max(256),
    headRef: z.string().min(1).max(256),
    headSha: z.string().regex(/^[0-9a-f]{40,64}$/iu),
  }).strict(),
}).strict();
export type GitHubPullRequestWebhook = z.infer<typeof gitHubPullRequestWebhookSchema>;
export const gitHubPullRequestWebhookPendingSchema = gitHubPullRequestWebhookSchema.extend({
  receivedAt: z.number().nonnegative().finite(),
});
export type GitHubPullRequestWebhookPending = z.infer<typeof gitHubPullRequestWebhookPendingSchema>;

export function automationGitHubWebhookCredentialKey(secretId: string): string {
  return `${AUTOMATION_GITHUB_WEBHOOK_SECRET_PREFIX}${gitHubWebhookSecretIdSchema.parse(secretId)}`;
}

/** Private scheduler/Main/local-Host messages; no renderer or remote RPC exposes the secret. */
export const automationWebhookSecretRequestSchema = z.object({
  type: z.literal("automation-webhook-secret-request"),
  requestId: z.string().uuid(),
  automationId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u),
  secretId: gitHubWebhookSecretIdSchema,
}).strict();
export const automationWebhookSecretResultSchema = z.object({
  type: z.literal("automation-webhook-secret-result"),
  requestId: z.string().uuid(),
  secret: z.string().min(32).max(256).nullable(),
}).strict();
export type AutomationWebhookSecretRequest = z.infer<typeof automationWebhookSecretRequestSchema>;
export type AutomationWebhookSecretResult = z.infer<typeof automationWebhookSecretResultSchema>;

export function parseStoredGitHubWebhookPending(input: unknown): GitHubPullRequestWebhookPending[] {
  if (!Array.isArray(input)) return [];
  const seen = new Set<string>();
  return input.slice(0, GITHUB_PULL_REQUEST_WEBHOOK_PENDING_LIMIT).flatMap((value) => {
    const parsed = gitHubPullRequestWebhookPendingSchema.safeParse(value);
    if (!parsed.success || seen.has(parsed.data.deliveryId)) return [];
    seen.add(parsed.data.deliveryId);
    return [parsed.data];
  });
}

export interface GitHubWebhookTrigger {
  kind: "github-pull-request-webhook";
  repository: string;
  /** Opaque encrypted-store reference; the value never enters the trigger. */
  secretId: string;
  includeUpdates: boolean;
  includeDrafts: boolean;
}
export function normalizeGitHubWebhookTrigger(input: object): GitHubWebhookTrigger {
  const record = input as { repository?: unknown; secretId?: unknown; includeUpdates?: unknown; includeDrafts?: unknown };
  const repository = gitHubWebhookRepositorySchema.safeParse(typeof record.repository === "string" ? record.repository.trim() : record.repository);
  if (!repository.success) throw new InvalidAutomationEventTriggerError("Enter the GitHub repository as owner/repo.");
  const secretId = gitHubWebhookSecretIdSchema.safeParse(record.secretId);
  if (!secretId.success) throw new InvalidAutomationEventTriggerError("Create a GitHub webhook secret first.");
  return { kind: "github-pull-request-webhook", repository: repository.data, secretId: secretId.data, includeUpdates: record.includeUpdates === true, includeDrafts: record.includeDrafts === true };
}
