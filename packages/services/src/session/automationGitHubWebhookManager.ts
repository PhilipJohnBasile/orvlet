import {
  isRemoteWorkspaceIdentity,
  resolveWorkspaceKey,
  type OrvletAutomation,
  type OrvletAutomationEventState,
} from "@orvlet/shared";
import {
  drainGitHubPullRequestWebhook,
  enqueueGitHubPullRequestWebhook,
} from "#src/session/automationGitHubPullRequestWebhookTrigger.js";
import type { GitHubPullRequestWebhook } from "#src/session/githubPullRequestWebhook.js";
import type { GitHubWebhookTarget } from "#src/session/automationWebhookServer.js";

interface Entry {
  automation: OrvletAutomation;
  eventState: OrvletAutomationEventState;
  key: string;
  secret: string | null;
  tail: Promise<void>;
  invalid: boolean;
}
/** Commit guard derived from the same live receiver entry, not another event-state owner. */
export interface GitHubWebhookErrorOwner {
  readonly automation: OrvletAutomation;
  readonly revision: number;
  readonly isCurrent: () => boolean;
}
export interface GitHubWebhookManagerOptions {
  readSecret?: (automation: OrvletAutomation) => Promise<string | null>;
  readAutomation?: (automationId: string) => Promise<OrvletAutomation | null>;
  readEventState?: (automationId: string) => Promise<OrvletAutomationEventState | null>;
  persist?: (automation: OrvletAutomation, previousRevision: number, state: OrvletAutomationEventState) => Promise<boolean>;
  fire: (automation: OrvletAutomation, deliveryId: string, input: { context: string; summary: string }) => Promise<boolean>;
  reportError: (automationId: string, message: string | null, owner: GitHubWebhookErrorOwner) => Promise<void>;
  now: () => number;
}
function keyOf(automation: OrvletAutomation): string {
  return JSON.stringify([resolveWorkspaceKey(automation), automation.workspacePath, automation.eventTrigger]);
}
function admitted(automation: OrvletAutomation): boolean {
  return automation.enabled && automation.lifecycleStatus === "active" && automation.locationKind === "local" &&
    !isRemoteWorkspaceIdentity(automation.workspaceIdentity?.trim() || automation.workspacePath) &&
    automation.eventTrigger?.kind === "github-pull-request-webhook";
}

/** One serialized projection of the existing persisted automation event state, never a second run queue. */
export function createGitHubWebhookManager(options: GitHubWebhookManagerOptions) {
  const entries = new Map<string, Entry>();
  let disposed = false;
  const owns = (entry: Entry) => !disposed && entries.get(entry.automation.automationId) === entry;
  const current = (entry: Entry) => owns(entry) && !entry.invalid;
  async function validateOwner(entry: Entry): Promise<boolean> {
    if (!owns(entry) || !options.readAutomation) return false;
    const automation = await options.readAutomation(entry.automation.automationId);
    return owns(entry) && !!automation && admitted(automation) && keyOf(automation) === entry.key;
  }
  async function validateCurrent(entry: Entry): Promise<boolean> {
    return current(entry) && await validateOwner(entry) && current(entry);
  }
  async function reportCurrentError(entry: Entry, message: string | null): Promise<void> {
    if (!await validateOwner(entry) || !owns(entry)) return;
    await options.reportError(entry.automation.automationId, message, {
      automation: entry.automation,
      revision: entry.eventState.githubWebhookRevision ?? 0,
      isCurrent: () => owns(entry),
    });
  }
  function serialize<T>(entry: Entry, work: () => Promise<T>): Promise<T> {
    const result = entry.tail.then(work);
    entry.tail = result.then(() => {}, () => {});
    return result;
  }
  async function persist(entry: Entry, state: OrvletAutomationEventState): Promise<boolean> {
    const previous = entry.eventState.githubWebhookRevision ?? 0;
    const next = { ...state, githubWebhookRevision: previous + 1 };
    if (!current(entry) || !options.persist || !await options.persist(entry.automation, previous, next)) {
      entry.invalid = true;
      entry.secret = null;
      return false;
    }
    entry.eventState = next;
    return current(entry);
  }
  async function accept(entry: Entry, event: GitHubPullRequestWebhook) {
    return serialize(entry, async () => {
      if (!await validateCurrent(entry)) return "retired" as const;
      const trigger = entry.automation.eventTrigger;
      if (trigger?.kind !== "github-pull-request-webhook" || event.repository.fullName.toLowerCase() !== trigger.repository.toLowerCase()) return "repository" as const;
      const result = enqueueGitHubPullRequestWebhook(entry.eventState, event, options.now(), trigger);
      if (result.kind === "queue-full" || result.kind === "duplicate") return result.kind;
      if (!await persist(entry, result.state)) return "retired" as const;
      return result.kind;
    });
  }
  async function drain(entry: Entry): Promise<void> {
    await serialize(entry, async () => {
      if (!entry.secret || !await validateCurrent(entry)) return;
      let claimed = false;
      const next = await drainGitHubPullRequestWebhook(entry.eventState, {
        now: options.now,
        fire: async (event, input) => {
          if (!await validateCurrent(entry)) return false;
          claimed = await options.fire(entry.automation, event.deliveryId, input);
          return claimed;
        },
      });
      if (claimed) {
        // runNow consumed the delivery and marked it seen in the claim's database transaction.
        const persisted = await options.readEventState?.(entry.automation.automationId);
        if (current(entry) && persisted) entry.eventState = persisted;
        else { entry.invalid = true; entry.secret = null; }
      } else if (next !== entry.eventState && current(entry)) {
        if (!await persist(entry, next)) throw new Error("The GitHub delivery queue changed before it could be saved.");
      }
    });
  }
  async function sync(items: readonly { automation: OrvletAutomation; eventState: OrvletAutomationEventState }[]): Promise<void> {
    if (disposed) return;
    const ids = new Set(items.filter((item) => admitted(item.automation)).map((item) => item.automation.automationId));
    for (const [id, entry] of entries) if (!ids.has(id)) { entry.secret = null; entries.delete(id); }
    for (const item of items) {
      if (disposed) return;
      if (!admitted(item.automation)) continue;
      const id = item.automation.automationId;
      let entry = entries.get(id);
      if (!entry || entry.key !== keyOf(item.automation) || entry.invalid) {
        if (entry) entry.secret = null;
        entry = { ...item, key: keyOf(item.automation), secret: null, tail: Promise.resolve(), invalid: false };
        entries.set(id, entry);
      } else entry.automation = item.automation;
      const owner = entry;
      try {
        const secret = await options.readSecret?.(owner.automation);
        if (!current(owner)) continue;
        if (!secret || secret.length < 32 || secret.length > 256 || !options.persist || !options.readEventState || !await validateCurrent(owner)) {
          owner.secret = null;
          await reportCurrentError(owner, "Create or replace the GitHub webhook secret in this automation, then save it. The local Host must be available.");
          continue;
        }
        owner.secret = secret;
        await reportCurrentError(owner, null);
        await drain(owner);
      } catch {
        if (!owns(owner)) continue;
        owner.secret = null;
        await reportCurrentError(owner, "The GitHub webhook could not resolve its secret or save its delivery state. Try again with the local Host available.");
        if (owns(owner)) owner.invalid = true;
      }
    }
  }
  function lookup(id: string): GitHubWebhookTarget | null {
    const entry = entries.get(id);
    return entry && current(entry) && entry.secret ? {
      secret: entry.secret,
      isCurrent: () => current(entry),
      accept: (event) => accept(entry, event),
    } : null;
  }
  function close(): void {
    disposed = true;
    for (const entry of entries.values()) entry.secret = null;
    entries.clear();
  }
  return { sync, lookup, close };
}
