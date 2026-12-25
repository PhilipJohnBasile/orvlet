import type { AutomationRepo, AutomationEventFire, createAutomationEventMonitor } from "@orvlet/services/automation-scheduler";
import { randomUUID } from "node:crypto";
import {
  automationLinearIssuesRequestSchema,
  automationLinearIssuesResultSchema,
  type AutomationLinearIssuesRequest,
  type AutomationLinearIssueSummary,
} from "@orvlet/shared/automation-linear-trigger";
import {
  automationWebhookSecretRequestSchema,
  automationWebhookSecretResultSchema,
  type AutomationWebhookSecretRequest,
} from "@orvlet/shared/automation-github-webhook";

interface SafeParser<T> {
  safeParse(raw: unknown): { success: true; data: T } | { success: false };
}

/**
 * Bounded scheduler-owned correlation of one request kind sent to the local Host through Main;
 * resolved values are retained only by the live receiver. A missing or late answer resolves `fallback`.
 */
function createSchedulerRequestBridge<Request extends { requestId: string }, Result extends { requestId: string }, Value>(options: {
  post(message: Request): void;
  resultSchema: SafeParser<Result>;
  read(result: Result): Value;
  fallback: Value;
  timeoutMs: number;
}) {
  const pending = new Map<string, { resolve(value: Value): void; timer: ReturnType<typeof setTimeout> }>();
  let disposed = false;
  function request(message: Request): Promise<Value> {
    if (disposed || pending.size >= 128) return Promise.resolve(options.fallback);
    return new Promise((resolve) => {
      const timer = setTimeout(() => { pending.delete(message.requestId); resolve(options.fallback); }, options.timeoutMs);
      timer.unref?.();
      pending.set(message.requestId, { resolve, timer });
      try { options.post(message); }
      catch { pending.delete(message.requestId); clearTimeout(timer); resolve(options.fallback); }
    });
  }
  function handle(raw: unknown): void {
    const parsed = options.resultSchema.safeParse(raw);
    if (!parsed.success || disposed) return;
    const entry = pending.get(parsed.data.requestId);
    if (!entry) return;
    pending.delete(parsed.data.requestId);
    clearTimeout(entry.timer);
    entry.resolve(options.read(parsed.data));
  }
  function dispose(): void {
    disposed = true;
    for (const entry of pending.values()) { clearTimeout(entry.timer); entry.resolve(options.fallback); }
    pending.clear();
  }
  return { request, handle, dispose };
}

/** Bounded scheduler-owned correlation; resolved values are retained only by the live receiver. */
export function createAutomationWebhookSecretBridge(options: {
  post(message: AutomationWebhookSecretRequest): void;
  timeoutMs?: number;
}) {
  const bridge = createSchedulerRequestBridge({
    post: options.post,
    resultSchema: automationWebhookSecretResultSchema,
    read: (result) => result.secret,
    fallback: null as string | null,
    timeoutMs: options.timeoutMs ?? 10_000,
  });
  function read(automationId: string, secretId: string): Promise<string | null> {
    return bridge.request(automationWebhookSecretRequestSchema.parse({
      type: "automation-webhook-secret-request", requestId: randomUUID(), automationId, secretId,
    }));
  }
  return { read, handle: bridge.handle, dispose: bridge.dispose };
}

const LINEAR_HOST_UNAVAILABLE = "The local Host did not answer. The next check runs at the configured interval.";

/**
 * Linear label triggers (specs/linear-issue-tasks.md): one page of a trigger's issues, read by the
 * local Host that holds the Linear key. The scheduler never sees the key.
 */
export function createAutomationLinearIssuesBridge(options: {
  post(message: AutomationLinearIssuesRequest): void;
  timeoutMs?: number;
}) {
  type Page = { issues: AutomationLinearIssueSummary[] | null; error?: string };
  const bridge = createSchedulerRequestBridge({
    post: options.post,
    resultSchema: automationLinearIssuesResultSchema,
    read: (result): Page => ({ issues: result.issues, ...(result.error ? { error: result.error } : {}) }),
    fallback: { issues: null, error: LINEAR_HOST_UNAVAILABLE } as Page,
    timeoutMs: options.timeoutMs ?? 45_000,
  });
  function read(automationId: string): Promise<Page> {
    return bridge.request(automationLinearIssuesRequestSchema.parse({
      type: "automation-linear-issues-request", requestId: randomUUID(), automationId,
    }));
  }
  return { read, handle: bridge.handle, dispose: bridge.dispose };
}

/** Existing scheduler repository ports, bound without giving the receiver another run owner. */
export function githubWebhookMonitorPorts(bridge: ReturnType<typeof createAutomationWebhookSecretBridge>, repo: AutomationRepo) {
  return {
    readSecret: (automation: Parameters<AutomationRepo["setGitHubWebhookEventState"]>[0]) => automation.eventTrigger?.kind === "github-pull-request-webhook"
      ? bridge.read(automation.automationId, automation.eventTrigger.secretId) : Promise.resolve(null),
    readAutomation: (id: string) => repo.get(id),
    readEventState: (id: string) => repo.readEventState(id),
    persist: (...args: Parameters<AutomationRepo["setGitHubWebhookEventState"]>) => repo.setGitHubWebhookEventState(...args),
  };
}
export function githubWebhookClaimOptions(fire: AutomationEventFire) {
  return fire.trigger === "github-pull-request-webhook"
    ? { expectedEventTrigger: fire.automation.eventTrigger, githubWebhookDeliveryId: fire.deliveryId } : {};
}

export function automationEventStatePort(repo: AutomationRepo): Parameters<typeof createAutomationEventMonitor>[0]["state"] {
  return {
    setEventState: (...args: Parameters<AutomationRepo["setEventState"]>) => repo.setEventState(...args),
    setEventError: (...args: Parameters<AutomationRepo["setEventError"]>) => repo.setEventError(...args),
    isRunning: async (id: string) => await repo.isClaimed(id) === true,
  };
}

/**
 * The utility process's private requests to the local Host: webhook secrets and Linear label issue
 * pages (specs/linear-issue-tasks.md). One listener, retired with its correlation owners.
 */
export function createSchedulerWebhookSecrets(port: {
  postMessage(message: AutomationWebhookSecretRequest | AutomationLinearIssuesRequest): void;
  on(event: "message", listener: (message: { data: unknown }) => void): void;
} | undefined) {
  const post = (message: AutomationWebhookSecretRequest | AutomationLinearIssuesRequest) => {
    if (!port) throw new Error("The local Host is unavailable.");
    port.postMessage(message);
  };
  const secrets = createAutomationWebhookSecretBridge({ post });
  const linear = createAutomationLinearIssuesBridge({ post });
  port?.on("message", (event) => { secrets.handle(event.data); linear.handle(event.data); });
  return {
    read: secrets.read,
    readLinearIssues: linear.read,
    handle: (raw: unknown) => { secrets.handle(raw); linear.handle(raw); },
    dispose: () => { secrets.dispose(); linear.dispose(); },
  };
}

/** The event monitor's state port and its Linear label reads through the local Host. */
export function schedulerHostPorts(
  bridge: ReturnType<typeof createSchedulerWebhookSecrets>,
  repo: AutomationRepo,
): Pick<Parameters<typeof createAutomationEventMonitor>[0], "state" | "readLinearIssues"> {
  return {
    state: automationEventStatePort(repo),
    readLinearIssues: (automationId: string) => bridge.readLinearIssues(automationId),
  };
}
