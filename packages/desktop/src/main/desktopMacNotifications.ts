import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { app } from "electron";
import { desktopMacHelperPath } from "./desktopMacHelperPath.js";

type Activation = "approve" | "deny" | "reply" | "click";
type Delivery = {
  taskId: string;
  title: string;
  body: string;
  layout: "none" | "approve" | "deny" | "approval" | "reply";
  timeSensitive: boolean;
  thumbnail?: string;
};
type Listener = (action: Activation, text: string) => void;
type Callbacks = { activate: Listener; presented(): void; fallback(): void };
type Readiness = "ready" | "denied" | "unavailable";
type NativeNotificationBridge = {
  initialize(callback: (id: string, action: string, text: string) => void): boolean;
  prepare(): boolean;
  show(request: Record<string, string>): boolean;
};
const requireNative = createRequire(import.meta.url);
const pending = new Map<string, Callbacks>();
const MAX_NATIVE_NOTIFICATIONS = 100;
let bridge: NativeNotificationBridge | null;
let readiness: Promise<Readiness> | undefined;
let settleReadiness: ((ready: Readiness) => void) | undefined;

function receiveNativeEvent(id: string, action: string, text: string): void {
  if (!id && (action === "ready" || action === "unavailable" || action === "denied")) {
    settleReadiness?.(action);
    return;
  }
  const callbacks = pending.get(id);
  if (!callbacks) return;
  if (action === "shown") {
    callbacks.presented();
    return;
  }
  pending.delete(id);
  if (action === "failed") callbacks.fallback();
  if (action === "click" || action === "approve" || action === "deny" || action === "reply") {
    callbacks.activate(action, text);
  }
}

export function prepareMacTaskNotifications(): Promise<Readiness> | undefined {
  if (readiness) return readiness;
  if (process.platform !== "darwin" || !app.isPackaged || bridge === null) return undefined;
  if (!bridge) {
    const path = desktopMacHelperPath("mac-desktop-integration", "orvlet-mac-notifications.node");
    if (!path) return undefined;
    try {
      const binding = requireNative(path) as NativeNotificationBridge;
      bridge = binding.initialize(receiveNativeEvent) ? binding : null;
    } catch {
      bridge = null;
    }
  }
  if (!bridge) return undefined;
  const binding = bridge;
  readiness = new Promise<Readiness>((resolve) => {
    const deadline = setTimeout(() => settleReadiness?.("unavailable"), 15_000);
    settleReadiness = (state) => {
      clearTimeout(deadline);
      settleReadiness = undefined;
      resolve(state);
    };
    try {
      if (!binding.prepare()) settleReadiness("unavailable");
    } catch {
      settleReadiness?.("unavailable");
    }
  }).then((state) => {
    // A timed out authorization can still answer late. Keep its result isolated from later requests.
    if (state !== "unavailable") readiness = undefined;
    return state;
  });
  return readiness;
}

export function showMacTaskNotification(delivery: Delivery, callbacks: Callbacks): boolean {
  if (!bridge) return false;
  const id = `orvlet.task.${randomUUID()}`;
  const thread = createHash("sha256").update(delivery.taskId).digest("hex");
  try {
    const accepted = bridge.show({
      id,
      thread,
      title: delivery.title.slice(0, 4_096),
      body: delivery.body.slice(0, 8_192),
      layout: delivery.layout,
      interruption: delivery.timeSensitive ? "time-sensitive" : "active",
      thumbnail: delivery.thumbnail ?? "",
    });
    if (!accepted) return false;
    pending.set(id, callbacks);
    if (pending.size > MAX_NATIVE_NOTIFICATIONS) {
      const oldest = pending.keys().next();
      if (!oldest.done) pending.delete(oldest.value);
    }
    return true;
  } catch {
    return false;
  }
}
