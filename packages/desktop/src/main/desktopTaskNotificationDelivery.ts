import { Notification } from "electron";
import { notificationButtonAction, REPLY_PLACEHOLDER, type NotificationActionLayout } from "./desktopNotificationActions.js";
import { prepareMacTaskNotifications, showMacTaskNotification } from "./desktopMacNotifications.js";

const MAX_ACTIVE_TASK_NOTIFICATIONS = 100;
const activeTaskNotifications = new Set<Notification>();

type Content = {
  title: string;
  body: string;
  layout: NotificationActionLayout;
  timeSensitive: boolean;
  thumbnail?: string;
};

type TaskAlertDelivery = {
  senderAlive(): boolean;
  taskId: string;
  read(): Content;
  presented(): void;
  click(): void;
  act(action: "approve" | "deny"): void;
  reply(text: string): void;
};

export function deliverTaskNotificationToDesktop(delivery: TaskAlertDelivery): void {
  const showFallback = () => {
    if (!delivery.senderAlive()) return;
    const content = delivery.read();
    showElectronTaskNotification(content, content.layout, delivery);
    delivery.presented();
  };
  const prepare = prepareMacTaskNotifications();
  if (!prepare) {
    showFallback();
    return;
  }
  void prepare.then((state) => {
    if (!delivery.senderAlive() || state === "denied") return;
    if (state === "unavailable") {
      showFallback();
      return;
    }
    // Copy reflects the current lock state after asynchronous notification authorization.
    const { title, body, layout, timeSensitive, thumbnail } = delivery.read();
    const category = layout.reply ? "reply"
      : layout.buttons.length === 2 ? "approval" : (layout.buttons[0]?.kind ?? "none");
    const shown = showMacTaskNotification({
      taskId: delivery.taskId, title, body, timeSensitive,
      layout: category,
      ...(thumbnail ? { thumbnail } : {}),
    }, {
      activate(action, text) {
        if (action === "click") delivery.click();
        else if (action === "reply" && layout.reply) delivery.reply(text);
        else if (action !== "reply" && layout.buttons.some((button) => button.kind === action)) delivery.act(action);
      },
      presented: () => { if (delivery.senderAlive()) delivery.presented(); },
      fallback: showFallback,
    });
    if (!shown) showFallback();
  });
}

function retainTaskNotification(notification: Notification) {
  activeTaskNotifications.add(notification);

  if (activeTaskNotifications.size <= MAX_ACTIVE_TASK_NOTIFICATIONS) {
    return;
  }

  const oldestNotification = activeTaskNotifications.values().next().value;
  if (oldestNotification) {
    activeTaskNotifications.delete(oldestNotification);
  }
}

function releaseTaskNotification(notification: Notification) {
  activeTaskNotifications.delete(notification);
}

function showElectronTaskNotification(
  content: { title: string; body: string },
  layout: NotificationActionLayout,
  callbacks: { click(): void; act(action: "approve" | "deny"): void; reply(text: string): void },
): void {
  const notification = new Notification({
    title: content.title,
    body: content.body,
    silent: true,
    ...(layout.buttons.length > 0
      ? { actions: layout.buttons.map((button) => ({ type: "button" as const, text: button.text })) }
      : {}),
    ...(layout.reply ? { hasReply: true, replyPlaceholder: REPLY_PLACEHOLDER } : {}),
  });
  const release = () => releaseTaskNotification(notification);
  notification.on("action", (details) => {
    const kind = notificationButtonAction(layout, details.actionIndex);
    if (!kind) return;
    release();
    callbacks.act(kind);
  });
  notification.on("reply", (details) => {
    if (!layout.reply || !details.reply.trim()) return;
    release();
    callbacks.reply(details.reply);
  });
  notification.once("click", () => {
    release();
    callbacks.click();
  });
  notification.once("close", release);
  notification.once("failed", release);
  retainTaskNotification(notification);
  notification.show();
}
