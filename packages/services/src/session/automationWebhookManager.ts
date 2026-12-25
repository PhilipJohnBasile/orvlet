// Keeps the local webhook listening exactly while an enabled automation uses the webhook or the MCP
// event trigger (specs/automation-triggers.md "Local webhook", "MCP events"); part of the
// scheduler's event monitor.
import type { OrvletAutomation, OrvletAutomationEventState, OrvletAutomationEventTriggerKind } from "@orvlet/shared";
import {
  createGitHubWebhookManager,
  type GitHubWebhookErrorOwner,
  type GitHubWebhookManagerOptions,
} from "#src/session/automationGitHubWebhookManager.js";
import { createMcpEventManager } from "#src/session/automationMcpEventManager.js";
import type { McpEventsClient } from "#src/session/automationMcpEventsClient.js";
import type {
  AutomationWebhookServer,
  AutomationWebhookServerOptions,
  McpEventTarget,
  GitHubWebhookTarget,
} from "#src/session/automationWebhookServer.js";

interface WebhookEntry {
  automation: OrvletAutomation;
  eventState: OrvletAutomationEventState;
}

export interface WebhookManagerOptions {
  /** Without a port reader the webhook never listens. */
  readPort?: () => Promise<number>;
  start: (options: AutomationWebhookServerOptions) => Promise<AutomationWebhookServer>;
  fire: (automation: OrvletAutomation, fire: { context: string; summary: string }) => Promise<boolean>;
  setEventState: (automationId: string, state: OrvletAutomationEventState) => Promise<void>;
  reportError: (automationId: string, message: string | null) => Promise<void>;
  now: () => number;
  log: (level: "info" | "warn", message: string) => void;
  /** MCP event automations with an active subscription (the MCP events manager owns them). */
  lookupMcpEvent?: (automationId: string) => McpEventTarget | null;
  lookupGitHubWebhook?: (automationId: string) => GitHubWebhookTarget | null;
  onMcpControl?: (automationId: string) => void;
}

export function createWebhookManager(options: WebhookManagerOptions) {
  const targets = new Map<string, WebhookEntry>();
  const listeners = new Set<string>();
  let current: { port: number; server: Promise<AutomationWebhookServer | null> } | null = null;

  function close(): void {
    const previous = current;
    current = null;
    void previous?.server.then((server) => server?.close());
  }

  async function sync(entries: readonly WebhookEntry[]): Promise<void> {
    targets.clear();
    listeners.clear();
    for (const item of entries) {
      const kind = item.automation.eventTrigger?.kind;
      if (kind === "webhook") targets.set(item.automation.automationId, item);
      if (kind === "webhook" || kind === "mcp-event" || kind === "github-pull-request-webhook") listeners.add(item.automation.automationId);
    }
    if (listeners.size === 0 || !options.readPort) {
      close();
      return;
    }
    const port = await options.readPort();
    // A listener that failed to start is retried at the next sync.
    if (current?.port === port && (await current.server)) return;
    close();
    const server = options
      .start({
        port,
        lookup: (automationId) => {
          const item = targets.get(automationId);
          const trigger = item?.automation.eventTrigger;
          return item && trigger?.kind === "webhook"
            ? { automation: item.automation, tokenHash: trigger.tokenHash, eventState: item.eventState }
            : null;
        },
        ...(options.lookupGitHubWebhook ? { lookupGitHubWebhook: options.lookupGitHubWebhook } : {}),
        ...(options.lookupMcpEvent ? { lookupMcpEvent: options.lookupMcpEvent } : {}),
        ...(options.onMcpControl ? { onMcpControl: options.onMcpControl } : {}),
        fire: options.fire,
        setEventState: async (automationId, state) => {
          await options.setEventState(automationId, state);
          const item = targets.get(automationId);
          if (item) item.eventState = state;
        },
        now: options.now,
        log: options.log,
      })
      .catch(async (error: unknown) => {
        const message = `The local webhook could not listen on 127.0.0.1:${port}: ${error instanceof Error ? error.message : String(error)}`;
        for (const automationId of listeners) await options.reportError(automationId, message);
        return null;
      });
    current = { port, server };
    if (await server) for (const automationId of targets.keys()) await options.reportError(automationId, null);
  }

  /** The bound port while the listener is up (MCP event subscriptions deliver there), or null. */
  async function listeningPort(): Promise<number | null> {
    const server = await current?.server;
    return server ? server.port : null;
  }

  return { sync, close, listeningPort };
}

/**
 * The local webhook and the MCP event subscriptions that deliver to it, wired together for the event
 * monitor (specs/automation-triggers.md "Local webhook", "MCP events").
 */
export function createEventEndpoints(options: {
  readPort?: () => Promise<number>;
  start: WebhookManagerOptions["start"];
  onFire: (fire: {
    automation: OrvletAutomation;
    trigger: OrvletAutomationEventTriggerKind;
    context: string;
    summary: string;
    deliveryId?: string;
  }) => Promise<boolean | void>;
  setEventState: (automationId: string, state: OrvletAutomationEventState) => Promise<void>;
  reportError: (automationId: string, message: string | null, owner?: GitHubWebhookErrorOwner) => Promise<void>;
  now: () => number;
  log: (level: "info" | "warn", message: string) => void;
  createMcpEventsClient?: (serverUrl: string) => McpEventsClient;
  githubWebhook?: Omit<GitHubWebhookManagerOptions, "fire" | "reportError" | "now">;
}) {
  const mcpEvents = createMcpEventManager({
    now: options.now,
    setEventState: options.setEventState,
    reportError: options.reportError,
    log: options.log,
    ...(options.createMcpEventsClient ? { createClient: options.createMcpEventsClient } : {}),
  });
  const githubWebhook = createGitHubWebhookManager({
    ...options.githubWebhook,
    now: options.now,
    reportError: options.reportError,
    fire: async (automation, deliveryId, input) => (await options.onFire({
      automation, trigger: "github-pull-request-webhook", deliveryId, ...input,
    })) !== false,
  });
  const webhook = createWebhookManager({
    ...(options.readPort ? { readPort: options.readPort } : {}),
    start: options.start,
    fire: async (automation, fire) =>
      (await options.onFire({
        automation,
        trigger: automation.eventTrigger?.kind === "mcp-event" ? "mcp-event" : "webhook",
        ...fire,
      })) !== false,
    setEventState: async (automationId, state) => {
      await options.setEventState(automationId, state);
      mcpEvents.noteEventState(automationId, state);
    },
    lookupGitHubWebhook: (automationId) => githubWebhook.lookup(automationId),
    lookupMcpEvent: (automationId) => mcpEvents.lookup(automationId),
    onMcpControl: (automationId) => mcpEvents.renew(automationId),
    reportError: options.reportError,
    now: options.now,
    log: options.log,
  });
  return { webhook, mcpEvents, githubWebhook };
}
