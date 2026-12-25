import {
  automationLinearIssuesRequestSchema,
  automationLinearIssuesResultSchema,
  automationWebhookSecretRequestSchema,
  automationWebhookSecretResultSchema,
  type AutomationLinearIssuesRequest,
  type AutomationLinearIssuesResult,
  type AutomationWebhookSecretRequest,
  type AutomationWebhookSecretResult,
} from "@orvlet/shared";

interface SafeParser<T> {
  safeParse(raw: unknown): { success: true; data: T } | { success: false };
}

/**
 * Main relays a scheduler request to one local Host and only that Host's reply back; it never reads
 * records, caches a value or answers for the Host. Unanswered requests resolve "unavailable".
 */
function createSchedulerHostRelay<Host extends object, Request extends { requestId: string }, Result extends { requestId: string }>(options: {
  requestSchema: SafeParser<Request>;
  resultSchema: SafeParser<Result>;
  unavailable(requestId: string): Result;
  resolveHost(): Host | null;
  forward(host: Host, request: Request): void;
  reply(result: Result): void;
  timeoutMs?: number;
}) {
  const pending = new Map<string, { host: Host; timer: ReturnType<typeof setTimeout> }>();
  let disposed = false;
  const unavailable = (requestId: string) => options.reply(options.unavailable(requestId));
  function request(raw: unknown): void {
    const parsed = options.requestSchema.safeParse(raw);
    if (!parsed.success) return;
    const message = parsed.data;
    if (pending.has(message.requestId)) return;
    const host = disposed ? null : options.resolveHost();
    if (!host || pending.size >= 128) { unavailable(message.requestId); return; }
    const timer = setTimeout(() => { pending.delete(message.requestId); unavailable(message.requestId); }, options.timeoutMs ?? 10_000);
    timer.unref?.();
    pending.set(message.requestId, { host, timer });
    try { options.forward(host, message); }
    catch { pending.delete(message.requestId); clearTimeout(timer); unavailable(message.requestId); }
  }
  function handle(host: Host, raw: unknown): void {
    const parsed = options.resultSchema.safeParse(raw);
    if (!parsed.success || disposed) return;
    const entry = pending.get(parsed.data.requestId);
    if (!entry || entry.host !== host) return;
    pending.delete(parsed.data.requestId);
    clearTimeout(entry.timer);
    options.reply(parsed.data);
  }
  function dispose(): void {
    disposed = true;
    for (const [requestId, entry] of pending) { clearTimeout(entry.timer); unavailable(requestId); }
    pending.clear();
  }
  return { request, handle, dispose };
}

/** Main relays only the selected Host's reply; it never reads records or caches a secret. */
export function createAutomationWebhookSecretRelay<Host extends object>(options: {
  resolveHost(): Host | null;
  forward(host: Host, request: AutomationWebhookSecretRequest): void;
  reply(result: AutomationWebhookSecretResult): void;
  timeoutMs?: number;
}) {
  return createSchedulerHostRelay<Host, AutomationWebhookSecretRequest, AutomationWebhookSecretResult>({
    ...options,
    requestSchema: automationWebhookSecretRequestSchema,
    resultSchema: automationWebhookSecretResultSchema,
    unavailable: (requestId) => ({ type: "automation-webhook-secret-result", requestId, secret: null }),
  });
}

/**
 * Linear label triggers (specs/linear-issue-tasks.md): the scheduler asks the Local Host, which holds
 * the Linear key, for one page of issues; Main relays the request and that Host's reply only.
 */
export function createAutomationLinearIssuesRelay<Host extends object>(options: {
  resolveHost(): Host | null;
  forward(host: Host, request: AutomationLinearIssuesRequest): void;
  reply(result: AutomationLinearIssuesResult): void;
  timeoutMs?: number;
}) {
  return createSchedulerHostRelay<Host, AutomationLinearIssuesRequest, AutomationLinearIssuesResult>({
    timeoutMs: 45_000,
    ...options,
    requestSchema: automationLinearIssuesRequestSchema,
    resultSchema: automationLinearIssuesResultSchema,
    unavailable: (requestId) => ({ type: "automation-linear-issues-result", requestId, issues: null, error: "The local Host did not answer. The next check runs at the configured interval." }),
  });
}
