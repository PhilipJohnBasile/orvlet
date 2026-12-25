/**
 * Desktop notifications for broker events (row 2699, specs/engine-broker-notifications.md). Wraps the
 * broker's event log: every appended event passes the pure policy, and an allowed one is shown even
 * when every window is closed. Content is redacted by the policy; failures never affect the log.
 */
import { Notification } from "electron";
import {
  createEngineBrokerNotificationGate,
  DEFAULT_ENGINE_BROKER_NOTIFICATION_SETTINGS,
  engineBrokerNotificationFor,
  type EngineBrokerNotificationSettings,
} from "@orvlet/shared/engine-broker-notifications";
import type { MemoryLeaseEventLog } from "./memoryLeaseStore.js";

let settings: EngineBrokerNotificationSettings = DEFAULT_ENGINE_BROKER_NOTIFICATION_SETTINGS;
const gate = createEngineBrokerNotificationGate();
const shown = new Set<Notification>();

export function setEngineBrokerNotificationSettings(value: EngineBrokerNotificationSettings): void {
  settings = value;
}

export function withEngineBrokerNotifications(log: MemoryLeaseEventLog): MemoryLeaseEventLog {
  return {
    ...log,
    async append(event) {
      const written = await log.append(event);
      try {
        const content = engineBrokerNotificationFor(written, settings);
        if (content && Notification.isSupported() && gate(content)) {
          const notification = new Notification({ title: content.title, body: content.body });
          shown.add(notification);
          notification.once("close", () => shown.delete(notification));
          notification.once("click", () => shown.delete(notification));
          notification.show();
        }
      } catch {
        // A notification problem must not break the broker's log.
      }
      return written;
    },
  };
}
