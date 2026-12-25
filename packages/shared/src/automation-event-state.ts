import { MCP_EVENT_SEEN_LIMIT } from "./automation-mcp-event.js";
import { parseStoredGitHubWebhookPending, type GitHubPullRequestWebhookPending } from "./automation-github-webhook.js";

export const COMMENT_COMMAND_ACTIVITY_LIMIT = 20;

/**
 * One event a polling, watcher or webhook trigger handled ("Picked up" / "History" in the editor).
 * For a watcher script `author` is the script and `number` 0; for a webhook `author` is "webhook".
 */
export interface OrvletAutomationEventActivity {
  at: number;
  author: string;
  /** Issue, pull request or merge request number; 0 when there is none. */
  number: number;
  url?: string;
  /** First 200 characters of the instruction, pull request title or report. */
  instruction: string;
  status: "started" | "waiting" | "ignored" | "failed";
  reason?: string;
  /** Signed GitHub delivery correlation, without its signature or body. */
  deliveryId?: string;
}

export interface WebhookDelivery {
  at: number;
  status: "started" | "waiting" | "filtered" | "duplicate" | "coalesced" | "pending";
  prompt?: string;
  reason?: string;
}

export interface WebhookSeenKey { key: string; at: number }

/** Last observed state of an event trigger (baseline and dedupe). */
export interface OrvletAutomationEventState {
  lastSignature?: string;
  observedAt?: number;
  /** Comment-command triggers only: the last handled comments, newest first. */
  activity?: OrvletAutomationEventActivity[];
  /** MCP event triggers: the current subscription (no secret; the secret lives in memory only). */
  mcpSubscription?: { id: string; refreshBefore: number | null };
  /** MCP event triggers: the last replay cursor (from the subscription or an event), sent with the next subscribe. */
  mcpCursor?: string;
  /** MCP event triggers: the last event ids that started a run, newest first (de-duplication). */
  seenEventIds?: string[];
  /** Signed GitHub ingress and dispatch share this persisted, bounded state. */
  githubPullRequestPending?: GitHubPullRequestWebhookPending[];
  githubWebhookRevision?: number;
  webhookDeliveries?: WebhookDelivery[];
  webhookSeenKeys?: WebhookSeenKey[];
}

export function parseStoredAutomationEventState(
  raw: string | null | undefined,
): OrvletAutomationEventState {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const activity = parseEventActivity(parsed.activity);
    const subscription = parsed.mcpSubscription as { id?: unknown; refreshBefore?: unknown } | undefined;
    const cursor = typeof parsed.mcpCursor === "string" && parsed.mcpCursor.length <= 4096 ? parsed.mcpCursor : undefined;
    const seen = Array.isArray(parsed.seenEventIds)
      ? parsed.seenEventIds.filter((id): id is string => typeof id === "string" && id.length <= 256).slice(0, MCP_EVENT_SEEN_LIMIT)
      : [];
    const webhookDeliveries = parseWebhookDeliveries(parsed.webhookDeliveries);
    const webhookSeenKeys = parseWebhookSeenKeys(parsed.webhookSeenKeys);
    const githubPending = parseStoredGitHubWebhookPending(parsed.githubPullRequestPending);
    const revision = parsed.githubWebhookRevision;
    return {
      ...(Number.isSafeInteger(revision) && (revision as number) >= 0 ? { githubWebhookRevision: revision as number } : {}),
      ...(githubPending.length > 0 ? { githubPullRequestPending: githubPending } : {}),
      ...(typeof parsed.lastSignature === "string" ? { lastSignature: parsed.lastSignature } : {}),
      ...(typeof parsed.observedAt === "number" ? { observedAt: parsed.observedAt } : {}),
      ...(activity.length > 0 ? { activity } : {}),
      ...(subscription &&
      typeof subscription.id === "string" &&
      (typeof subscription.refreshBefore === "number" || subscription.refreshBefore === null)
        ? { mcpSubscription: { id: subscription.id, refreshBefore: subscription.refreshBefore } }
        : {}),
      ...(cursor ? { mcpCursor: cursor } : {}),
      ...(seen.length > 0 ? { seenEventIds: seen } : {}),
      ...(webhookDeliveries.length > 0 ? { webhookDeliveries } : {}),
      ...(webhookSeenKeys.length > 0 ? { webhookSeenKeys } : {}),
    };
  } catch {
    return {};
  }
}

function parseEventActivity(value: unknown): OrvletAutomationEventActivity[] {
  if (!Array.isArray(value)) return [];
  const items: OrvletAutomationEventActivity[] = [];
  for (const item of value.slice(0, COMMENT_COMMAND_ACTIVITY_LIMIT)) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    if (
      typeof record.at !== "number" ||
      typeof record.author !== "string" ||
      typeof record.number !== "number" ||
      typeof record.instruction !== "string" ||
      (record.status !== "started" &&
        record.status !== "waiting" &&
        record.status !== "ignored" &&
        record.status !== "failed")
    ) {
      continue;
    }
    items.push({
      at: record.at,
      author: record.author.slice(0, 100),
      number: record.number,
      ...(typeof record.url === "string" && record.url.startsWith("https://") ? { url: record.url.slice(0, 500) } : {}),
      instruction: record.instruction.slice(0, 200),
      status: record.status,
      ...(typeof record.deliveryId === "string" && /^[0-9a-f-]{16,64}$/iu.test(record.deliveryId) ? { deliveryId: record.deliveryId } : {}),
      ...(typeof record.reason === "string" ? { reason: record.reason.slice(0, 200) } : {}),
    });
  }
  return items;
}

function parseWebhookDeliveries(value: unknown): WebhookDelivery[] {
  if (!Array.isArray(value)) return [];
  const out: WebhookDelivery[] = [];
  for (const item of value.slice(0, 20)) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    if (typeof r.at !== "number" || !["started", "waiting", "filtered", "duplicate", "coalesced", "pending"].includes(r.status as string)) continue;
    out.push({ at: r.at, status: r.status as WebhookDelivery["status"],
      ...(typeof r.prompt === "string" ? { prompt: r.prompt.slice(0, 1000) } : {}),
      ...(typeof r.reason === "string" ? { reason: r.reason.slice(0, 200) } : {}) });
  }
  return out;
}

function parseWebhookSeenKeys(value: unknown): WebhookSeenKey[] {
  if (!Array.isArray(value)) return [];
  return value.filter((i): i is WebhookSeenKey => !!i && typeof i === "object" && typeof (i as WebhookSeenKey).key === "string" && typeof (i as WebhookSeenKey).at === "number").slice(0, 200);
}

export function readStoredWebhookDeliveries(raw: string | null | undefined): WebhookDelivery[] {
  return parseStoredAutomationEventState(raw).webhookDeliveries ?? [];
}

/** The "Picked up" / "History" list of a stored event state (empty when nothing was recorded). */
export function readStoredAutomationEventActivity(
  raw: string | null | undefined,
): OrvletAutomationEventActivity[] {
  return parseStoredAutomationEventState(raw).activity ?? [];
}
