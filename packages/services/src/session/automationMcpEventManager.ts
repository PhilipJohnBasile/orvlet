// MCP event subscriptions of automations (specs/automation-triggers.md "MCP events", after
// https://developers.openai.com/plugins/build/mcp-events). Part of the scheduler's event monitor,
// the single owner of automation event detection: it subscribes each enabled MCP event automation
// with webhook delivery to the local webhook, renews the subscription before `refreshBefore`, and
// unsubscribes when the automation goes away. Delivery secrets live in this object only.
import {
  COMMENT_COMMAND_ACTIVITY_LIMIT,
  type OrvletAutomation,
  type OrvletAutomationEventState,
  type OrvletAutomationEventTrigger,
} from "@orvlet/shared";
import { createMcpEventSecret } from "#src/session/automationMcpEventDelivery.js";
import { compileMcpEventSchema, type McpEventDataValidator } from "#src/session/automationMcpEventSchemas.js";
import { createMcpEventsClient, type McpEventsClient, type McpEventsSubscription } from "#src/session/automationMcpEventsClient.js";
import type { McpEventTarget } from "#src/session/automationWebhookServer.js";

type McpTrigger = Extract<OrvletAutomationEventTrigger, { kind: "mcp-event" }>;

export const MCP_EVENT_REFRESH_MARGIN_MS = 60_000;
export const MCP_EVENT_MIN_REFRESH_INTERVAL_MS = 30_000;
export const MCP_EVENT_TRUNCATED_NOTE = "Some events were missed while the subscription was away.";

interface Subscription {
  automation: OrvletAutomation;
  trigger: McpTrigger;
  eventState: OrvletAutomationEventState;
  key: string;
  client: McpEventsClient;
  secret: string;
  deliveryUrl: string;
  id: string;
  refreshBefore: number | null;
  refreshedAt: number;
  /** A control notification asked for a new subscribe at the next tick. */
  renew: boolean;
  validatePayload: McpEventDataValidator;
}

type CleanupHandle = Pick<Subscription, "automation" | "trigger" | "client" | "deliveryUrl">;
interface PendingSubscription extends CleanupHandle {
  secret: string;
  eventState: OrvletAutomationEventState;
  validatePayload: McpEventDataValidator;
  provisionalId: string | null;
  key: string;
}

export interface McpEventManagerOptions {
  now: () => number;
  setEventState: (automationId: string, state: OrvletAutomationEventState) => Promise<void>;
  reportError: (automationId: string, message: string | null) => Promise<void>;
  log: (level: "info" | "warn", message: string) => void;
  /** Tests inject a client factory; production speaks Streamable HTTP to the server. */
  createClient?: (serverUrl: string) => McpEventsClient;
}

function keyOf(trigger: McpTrigger, port: number): string {
  return JSON.stringify([trigger.serverUrl, trigger.event, trigger.arguments, port]);
}

function deliveryUrl(port: number, automationId: string): string {
  return `http://127.0.0.1:${port}/automations/${automationId}/mcp-event`;
}

/** The event state after a subscribe answer: the id, refresh time, cursor and a truncation note. */
function stateAfter(state: OrvletAutomationEventState, result: McpEventsSubscription, at: number): OrvletAutomationEventState {
  const { mcpCursor: _previous, ...rest } = state;
  return {
    ...rest,
    mcpSubscription: { id: result.id, refreshBefore: result.refreshBefore },
    ...(result.cursor ? { mcpCursor: result.cursor } : state.mcpCursor ? { mcpCursor: state.mcpCursor } : {}),
    ...(result.truncated
      ? {
          activity: [
            { at, author: "mcp-event", number: 0, instruction: MCP_EVENT_TRUNCATED_NOTE, status: "ignored" as const, reason: MCP_EVENT_TRUNCATED_NOTE },
            ...(state.activity ?? []),
          ].slice(0, COMMENT_COMMAND_ACTIVITY_LIMIT),
        }
      : {}),
  };
}

export function createMcpEventManager(options: McpEventManagerOptions) {
  const subscriptions = new Map<string, Subscription>();
  // Keep only one stale subscription per automation. Pending handles are not exposed to webhook
  // lookup, and a replacement subscription waits until the stale one has been removed.
  const pendingUnsubscribes = new Map<string, CleanupHandle>();
  const pendingSubscriptions = new Map<string, PendingSubscription>();
  const deliveryWork = new Map<string, Promise<void>>();
  const committing = new Set<string>();
  let accepting = true;
  let desiredKeys = new Map<string, string>();
  let reconciliation = Promise.resolve();
  const isWanted = (automationId: string, key: string) => accepting && desiredKeys.get(automationId) === key;
  const createClient = options.createClient ?? ((serverUrl: string) => createMcpEventsClient(serverUrl));

  async function drainDeliveries(automationId: string): Promise<void> {
    while (deliveryWork.has(automationId)) await deliveryWork.get(automationId);
  }

  async function unsubscribe(subscription: CleanupHandle, terminal = false): Promise<string | null> {
    let message: string | null = null;
    try {
      await drainDeliveries(subscription.automation.automationId);
      await subscription.client.unsubscribe({
        name: subscription.trigger.event,
        arguments: subscription.trigger.arguments,
        deliveryUrl: subscription.deliveryUrl,
      });
    } catch (error) {
      message = `The MCP event unsubscribe failed: ${error instanceof Error ? error.message : String(error)}`;
      options.log("warn", `${message} automation=${subscription.automation.automationId}`);
    }
    // A live manager retains a failed handle for retry. Terminal disposal has no later owner
    // and must release local resources even when the remote server cannot be reached.
    if (message === null || terminal) {
      try { await subscription.client.close(); }
      catch (error) {
        const closeError = `The MCP event client could not close: ${error instanceof Error ? error.message : String(error)}`;
        options.log("warn", `${closeError} automation=${subscription.automation.automationId}`);
        message = message ? `${message} ${closeError}` : closeError;
      }
    }
    return message;
  }

  /**
   * Subscribes (or renews). The id is deterministic, so after a scheduler restart this updates the
   * same subscription with a new secret; the stored cursor resumes a replayable server.
   */
  async function subscribe(
    automation: OrvletAutomation,
    trigger: McpTrigger,
    eventState: OrvletAutomationEventState,
    port: number,
    existing?: Subscription,
  ): Promise<void> {
    const automationId = automation.automationId;
    const client = existing?.client ?? createClient(trigger.serverUrl);
    const secret = existing?.secret ?? createMcpEventSecret();
    const url = deliveryUrl(port, automationId);
    const handle = { automation, trigger, client, deliveryUrl: url };
    let requested = false;
    let completed = false;
    let pending: PendingSubscription | undefined;
    try {
      const descriptor = (await client.listEvents()).find((event) => event.name === trigger.event);
      if (!descriptor || !descriptor.delivery.includes("webhook"))
        throw new Error("The configured MCP event does not advertise webhook delivery.");
      const validateArguments = compileMcpEventSchema(descriptor.inputSchema);
      const validatePayload = compileMcpEventSchema(descriptor.payloadSchema);
      if (!validateArguments(trigger.arguments)) throw new Error("The MCP event arguments do not match its input schema.");
      if (!isWanted(automationId, keyOf(trigger, port))) throw new Error("The MCP event generation is no longer enabled.");
      pending = { ...handle, secret, eventState, validatePayload, provisionalId: null, key: keyOf(trigger, port) };
      pendingSubscriptions.set(automationId, pending);
      requested = true;
      const result = await client.subscribe({
        name: trigger.event, arguments: trigger.arguments, deliveryUrl: url, secret,
        ...(eventState.mcpCursor ? { cursor: eventState.mcpCursor } : {}),
      });
      completed = true;
      if (!isWanted(automationId, pending.key) || pendingSubscriptions.get(automationId) !== pending)
        throw new Error("The MCP subscription completed after its generation was closed.");
      if ((pending.provisionalId && result.id !== pending.provisionalId) || (existing && result.id !== existing.id))
        throw new Error("The MCP subscription ID disagrees with the verified callback or current subscription.");
      committing.add(automationId);
      await drainDeliveries(automationId);
      if (!isWanted(automationId, pending.key)) throw new Error("The MCP event generation is no longer enabled.");
      const currentState = existing?.eventState ?? eventState;
      // A delivery admitted during renewal is newer than the cursor sent with that request.
      const committedResult = currentState.mcpCursor !== eventState.mcpCursor
        ? { ...result, cursor: currentState.mcpCursor ?? result.cursor } : result;
      const state = stateAfter(currentState, committedResult, options.now());
      await options.setEventState(automationId, state);
      if (!isWanted(automationId, pending.key) || pendingSubscriptions.get(automationId) !== pending)
        throw new Error("The MCP subscription completed after its generation was closed.");
      subscriptions.set(automationId, {
        automation, trigger, eventState: state, key: keyOf(trigger, port), client, secret,
        deliveryUrl: url, id: result.id, refreshBefore: result.refreshBefore,
        refreshedAt: options.now(), renew: false, validatePayload,
      });
    } catch (error) {
      if (pendingSubscriptions.get(automationId) === pending) pendingSubscriptions.delete(automationId);
      // A failed renewal leaves its prior generation live unless the server completed a new
      // subscription or shutdown fenced it. An uncertain initial subscribe must be cleaned up.
      if (!existing || completed || !accepting) {
        subscriptions.delete(automationId);
        if (requested || existing) {
          const cleanupHandle = requested ? handle : existing!;
          const cleanupError = await unsubscribe(cleanupHandle);
          if (cleanupError) pendingUnsubscribes.set(automationId, cleanupHandle);
        } else if (!existing) await client.close();
      }
      throw error;
    } finally {
      committing.delete(automationId);
      if (pendingSubscriptions.get(automationId) === pending) pendingSubscriptions.delete(automationId);
    }
    if (!existing) {
      options.log("info", `MCP event subscription active automation=${automationId}`);
    }
  }

  return {
    /** Reconciles subscriptions with the enabled MCP event automations; `port` is the webhook's. */
    sync(entries: ReadonlyArray<{ automation: OrvletAutomation; eventState: OrvletAutomationEventState }>, port: number | null) {
      desiredKeys = new Map(entries.flatMap(({ automation }) => automation.eventTrigger?.kind === "mcp-event" && port !== null
        ? [[automation.automationId, keyOf(automation.eventTrigger, port)] as const] : []));
      const run = reconciliation.then(async () => {
        if (!accepting) return;
        const errors = new Map<string, string>();
        const cleared = new Set<string>();
        // Retry each older pending handle once per scheduler tick. A failed unsubscribe keeps the
        // handle, but it is never exposed by lookup(), so deliveries cannot start a disabled run.
        for (const [automationId, subscription] of Array.from(pendingUnsubscribes)) {
          const error = await unsubscribe(subscription);
          if (error) {
            errors.set(automationId, error);
          } else {
            pendingUnsubscribes.delete(automationId);
            cleared.add(automationId);
          }
        }

        const wanted = new Set<string>();
        for (const item of entries) {
          if (!accepting) break;
          const trigger = item.automation.eventTrigger;
          if (trigger?.kind !== "mcp-event") continue;
          const automationId = item.automation.automationId;
          if (port === null || !isWanted(automationId, keyOf(trigger, port))) continue;
          wanted.add(automationId);
          // If removing the prior trigger failed, keep retrying it before installing this one. This
          // bounds cleanup to one pending handle per automation and prevents an old delivery from
          // remaining live alongside a replacement trigger.
          if (pendingUnsubscribes.has(automationId)) continue;
          if (port === null) continue;
          const existing = subscriptions.get(automationId);
          try {
            if (existing && existing.key !== keyOf(trigger, port)) {
              await drainDeliveries(automationId);
              subscriptions.delete(automationId);
              const error = await unsubscribe(existing);
              if (error) {
                pendingUnsubscribes.set(automationId, existing);
                errors.set(automationId, error);
                continue;
              }
              cleared.add(automationId);
            } else if (existing) {
              existing.automation = item.automation;
              // Delivery commits update this owner through noteEventState; a scheduler snapshot
              // taken before an admitted delivery settled must not overwrite its cursor/seen IDs.
              existing.eventState = { ...existing.eventState, mcpSubscription: { id: existing.id, refreshBefore: existing.refreshBefore } };
              const now = options.now();
              const due = existing.renew || (existing.refreshBefore !== null && now >= existing.refreshBefore - MCP_EVENT_REFRESH_MARGIN_MS);
              if (due && now - existing.refreshedAt >= MCP_EVENT_MIN_REFRESH_INTERVAL_MS) {
                await subscribe(item.automation, trigger, existing.eventState, port, existing);
                cleared.add(automationId);
              }
              continue;
            }
            await subscribe(item.automation, trigger, item.eventState, port);
            cleared.add(automationId);
          } catch (error) {
            const message = `The MCP event subscription failed: ${error instanceof Error ? error.message : String(error)}`;
            options.log("warn", `${message} automation=${automationId}`);
            errors.set(automationId, message);
          }
        }
        for (const [automationId, subscription] of Array.from(subscriptions)) {
          if (wanted.has(automationId) && port !== null) continue;
          await drainDeliveries(automationId);
          subscriptions.delete(automationId);
          const error = await unsubscribe(subscription);
          if (error) {
            pendingUnsubscribes.set(automationId, subscription);
            errors.set(automationId, error);
          } else {
            cleared.add(automationId);
          }
        }
        for (const automationId of cleared) {
          if (!errors.has(automationId) && !pendingUnsubscribes.has(automationId)) await options.reportError(automationId, null);
        }
        for (const [automationId, error] of errors) await options.reportError(automationId, error);
      });
      reconciliation = run.catch(() => {});
      return run;
    },
    lookup(automationId: string): McpEventTarget | null {
      if (!accepting) return null;
      const subscription = subscriptions.get(automationId);
      const pending = pendingSubscriptions.get(automationId);
      const target = subscription ?? pending;
      if (!target) return null;
      const isCurrent = () => !committing.has(automationId) && isWanted(automationId, target.key) && (subscription
        ? subscriptions.get(automationId) === subscription
        : pendingSubscriptions.get(automationId) === pending);
      return {
        automation: target.automation, subscriptionId: subscription?.id ?? pending?.provisionalId ?? null,
        phase: subscription ? "active" : "pending", secret: target.secret,
        get eventState() { return target.eventState; },
        validatePayload: target.validatePayload, isCurrent,
        serialize: (operation) => {
          const work = (deliveryWork.get(automationId) ?? Promise.resolve()).then(operation);
          const settled = work.catch(() => {});
          deliveryWork.set(automationId, settled);
          void settled.then(() => { if (deliveryWork.get(automationId) === settled) deliveryWork.delete(automationId); });
          return work;
        },
        acceptVerification: (subscriptionId) => {
          if (!isCurrent()) return false;
          const opening = pendingSubscriptions.get(automationId);
          if (opening) {
            if (opening.provisionalId && opening.provisionalId !== subscriptionId) return false;
            opening.provisionalId = subscriptionId;
          }
          return true;
        },
      };
    },
    /** Deliveries update the state through the webhook server; keep this copy in step. */
    noteEventState(automationId: string, state: OrvletAutomationEventState): void {
      const subscription = subscriptions.get(automationId);
      if (subscription) subscription.eventState = state;
    },
    /**
     * A control notification arrived: subscribe again at the next tick that is at least
     * MCP_EVENT_MIN_REFRESH_INTERVAL_MS after the last subscribe.
     */
    renew(automationId: string): void {
      const subscription = subscriptions.get(automationId);
      if (subscription) subscription.renew = true;
    },
    stopAccepting(): void { accepting = false; },
    async close(): Promise<void> {
      accepting = false;
      await reconciliation;
      for (const [automationId, subscription] of Array.from(subscriptions)) {
        await drainDeliveries(automationId);
        subscriptions.delete(automationId);
        const error = await unsubscribe(subscription, true);
        await options.reportError(automationId, error);
      }
      for (const [automationId, subscription] of Array.from(pendingUnsubscribes)) {
        pendingUnsubscribes.delete(automationId);
        const error = await unsubscribe(subscription, true);
        await options.reportError(automationId, error);
      }
    },
  };
}
