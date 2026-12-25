import {
  ORVLET_AGENT_LEGACY_AUTOMATION_EVENT_TRIGGER_KINDS,
  orvletProtocolMethods,
  orvletRuntimeCapabilitiesSchema,
} from "@orvlet/shared";
import type { OrvletProtocolClient } from "./orvletProtocolClient.js";

/**
 * Automation fields added after the automation protocol shipped. The agent's automation schemas are
 * strict, so an agent of an earlier build (a remote CLI that was not updated with the Host) rejects
 * an automation that carries one of them, and with it the whole `automation/list` answer. The Host
 * sends a field only when the agent advertises it in `runtime/capabilities`
 * (specs/model-cost-and-budgets.md "Automation budget").
 */
export interface AutomationProtocolFieldSupport {
  readonly budget: boolean;
  readonly eventTrigger: boolean;
  /**
   * The trigger kinds the agent's strict `eventTrigger` schema accepts; a trigger of another kind is
   * left out of that automation so it cannot fail the whole list. Absent: the legacy kinds.
   */
  readonly eventTriggerKinds?: ReadonlySet<string>;
}

const LEGACY_EVENT_TRIGGER_KINDS: ReadonlySet<string> = new Set(ORVLET_AGENT_LEGACY_AUTOMATION_EVENT_TRIGGER_KINDS);

export const NO_OPTIONAL_AUTOMATION_FIELDS: AutomationProtocolFieldSupport = Object.freeze({
  budget: false,
  eventTrigger: false,
});

/**
 * The agent answers automation requests while it waits for the Host, so the capability probe must
 * not wait long: a probe that does not answer in time sends the older-compatible form this once.
 */
const CAPABILITY_PROBE_TIMEOUT_MS = 2_000;

const supportByClient = new WeakMap<object, AutomationProtocolFieldSupport>();

/**
 * The older form sent when the probe did not answer. It is a distinct object so callers can tell an
 * unconfirmed agent from one that answered without the fields.
 */
const UNCONFIRMED_AUTOMATION_FIELDS: AutomationProtocolFieldSupport = Object.freeze({
  budget: false,
  eventTrigger: false,
});

export const AUTOMATION_BUDGET_UNCONFIRMED_MESSAGE =
  "The agent did not confirm that it can enforce automation budgets in time, so budgeted automations were not sent. Try again.";

/**
 * Automations as sent to an agent. A budget is never dropped silently for an agent that may support
 * it: when the capability probe did not answer and an automation has a budget, the request fails
 * (the runtime then stops a budgeted run instead of running it without its budget).
 */
export function toSupportedAutomationList<T extends { budget?: unknown; eventTrigger?: unknown }>(
  automations: readonly T[],
  support: AutomationProtocolFieldSupport,
): T[] {
  if (
    support === UNCONFIRMED_AUTOMATION_FIELDS &&
    automations.some((automation) => automation.budget !== undefined && automation.budget !== null)
  ) {
    throw new Error(AUTOMATION_BUDGET_UNCONFIRMED_MESSAGE);
  }
  return automations.map((automation) => withSupportedAutomationFields(automation, support));
}

export async function resolveAutomationProtocolFieldSupport(
  client: Pick<OrvletProtocolClient, "request">,
  options: { timeoutMs?: number; onProbeFailed?: (error: unknown) => void } = {},
): Promise<AutomationProtocolFieldSupport> {
  const cached = supportByClient.get(client);
  if (cached) return cached;
  // An abort (not a request timeout) so a slow answer never marks the agent process stale. A plain
  // timer, unlike AbortSignal.timeout(), keeps the deadline even when nothing else keeps the process busy.
  const deadline = new AbortController();
  const timer = setTimeout(
    () => deadline.abort(new DOMException("The capability probe timed out.", "TimeoutError")),
    options.timeoutMs ?? CAPABILITY_PROBE_TIMEOUT_MS,
  );
  try {
    const capabilities = await client.request(
      orvletProtocolMethods.runtimeCapabilities,
      {},
      orvletRuntimeCapabilitiesSchema,
      { signal: deadline.signal },
    );
    const support: AutomationProtocolFieldSupport = Object.freeze({
      budget: capabilities.automationBudget === true,
      eventTrigger: capabilities.automationEventTrigger === true,
      ...(capabilities.automationEventTriggerKinds
        ? { eventTriggerKinds: new Set(capabilities.automationEventTriggerKinds) }
        : {}),
    });
    supportByClient.set(client, support);
    return support;
  } catch (error) {
    // Not cached: the next automation request probes again.
    options.onProbeFailed?.(error);
    return UNCONFIRMED_AUTOMATION_FIELDS;
  } finally {
    clearTimeout(timer);
  }
}

function acceptsEventTrigger(eventTrigger: unknown, support: AutomationProtocolFieldSupport): boolean {
  if (!support.eventTrigger || typeof eventTrigger !== "object" || eventTrigger === null) return false;
  const kind = (eventTrigger as { kind?: unknown }).kind;
  return typeof kind === "string" && (support.eventTriggerKinds ?? LEGACY_EVENT_TRIGGER_KINDS).has(kind);
}

/** Removes the optional automation fields (and trigger kinds) the agent does not accept. */
export function withSupportedAutomationFields<T extends { budget?: unknown; eventTrigger?: unknown }>(
  automation: T,
  support: AutomationProtocolFieldSupport,
): T {
  const keepTrigger = automation.eventTrigger === undefined || acceptsEventTrigger(automation.eventTrigger, support);
  if ((support.budget || automation.budget === undefined) && keepTrigger) {
    return automation;
  }
  const { budget, eventTrigger, ...rest } = automation;
  return {
    ...rest,
    ...(support.budget && budget !== undefined ? { budget } : {}),
    ...(keepTrigger && eventTrigger !== undefined ? { eventTrigger } : {}),
  } as T;
}
