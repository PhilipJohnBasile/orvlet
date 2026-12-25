import type { MemoryLeaseEvent } from "./memory-lease-broker.js";

export interface EngineBrokerNotificationSettings {
  enabled: boolean;
  /** Also notify every drain, unload and expired reattach. */
  includeRoutine: boolean;
}

export const DEFAULT_ENGINE_BROKER_NOTIFICATION_SETTINGS: EngineBrokerNotificationSettings = { enabled: true, includeRoutine: false };

export const ENGINE_BROKER_NOTIFICATION_DEDUPE_MS = 60_000;

const ALWAYS = new Set(["refusal", "stuck", "unleased"]);
const ROUTINE = new Set(["drain", "unload", "reattach-expired"]);

export interface EngineBrokerNotification {
  title: string;
  body: string;
  dedupeKey: string;
}

type EventLike = Pick<MemoryLeaseEvent, "type" | "leaseId" | "engineId" | "engineLabel" | "model" | "processName" | "reason">;

const TITLES: Record<string, string> = {
  refusal: "Engine request refused",
  stuck: "Engine did not free its memory",
  unleased: "Model loaded outside Orvlet's control",
  drain: "Engine is being drained",
  unload: "Engine unloaded a model",
  "reattach-expired": "Engine lease expired after restart",
};

export function engineBrokerNotificationFor(event: EventLike, settings: EngineBrokerNotificationSettings): EngineBrokerNotification | null {
  if (!settings.enabled) return null;
  if (!ALWAYS.has(event.type) && !(settings.includeRoutine && ROUTINE.has(event.type))) return null;
  const who = event.engineLabel ?? event.processName ?? event.engineId ?? "An engine";
  const body = [event.model ? `${who} (${event.model})` : who, event.reason].filter((part): part is string => Boolean(part)).join(": ").slice(0, 240);
  return { title: TITLES[event.type] ?? "Engine broker event", body, dedupeKey: `${event.type}:${event.engineId ?? event.processName ?? ""}:${event.leaseId ?? ""}` };
}

/** Stateful gate that suppresses repeats of one dedupe key inside the window. */
export function createEngineBrokerNotificationGate(now: () => number = Date.now) {
  const seen = new Map<string, number>();
  return (notification: EngineBrokerNotification): boolean => {
    const at = now();
    const last = seen.get(notification.dedupeKey);
    if (last !== undefined && at - last < ENGINE_BROKER_NOTIFICATION_DEDUPE_MS) return false;
    seen.set(notification.dedupeKey, at);
    return true;
  };
}
