// Run with: pnpm exec tsx --test packages/web/test/webNotificationsAndErrorScreen.test.tsx
import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { TaskNotificationPayload } from "@orvlet/shared";
import type { BundledNotificationSound } from "@orvlet/shared/notification-sounds";
import {
  resolveWebNotificationSound,
  showWebTaskNotification,
  type WebNotificationConstructor,
} from "../src/webTaskNotification.js";
import {
  WebBootstrapErrorScreen,
  formatWebSocketDisconnectMessage,
} from "../src/WebBootstrapErrorScreen.js";

function createNotificationMock(permission: NotificationPermission = "granted") {
  const shown: Array<{ title: string; options?: NotificationOptions }> = [];
  class MockNotification {
    static permission: NotificationPermission = permission;
    constructor(title: string, options?: NotificationOptions) {
      shown.push({ title, options });
    }
  }
  return {
    shown,
    NotificationCtor: MockNotification as unknown as WebNotificationConstructor,
  };
}

function basePayload(overrides: Partial<TaskNotificationPayload> = {}): TaskNotificationPayload {
  return {
    taskId: "task-1",
    status: "completed",
    title: "Task finished",
    body: "All checks passed.",
    ...overrides,
  };
}

test("CARBON-10: showWebTaskNotification suppresses focused notifications unless deliverWhenActive is true", () => {
  const { shown, NotificationCtor } = createNotificationMock("granted");
  const sounds: BundledNotificationSound[] = [];

  showWebTaskNotification(basePayload(), {
    hasFocus: () => true,
    NotificationCtor,
    playSound: (sound) => {
      sounds.push(sound);
    },
  });
  assert.deepEqual(shown, []);
  assert.deepEqual(sounds, []);

  showWebTaskNotification(basePayload({ deliverWhenActive: false }), {
    hasFocus: () => true,
    NotificationCtor,
    playSound: (sound) => {
      sounds.push(sound);
    },
  });
  assert.deepEqual(shown, []);
  assert.deepEqual(sounds, []);

  showWebTaskNotification(basePayload({ deliverWhenActive: true, soundChoice: "classic" }), {
    hasFocus: () => true,
    NotificationCtor,
    playSound: (sound) => {
      sounds.push(sound);
    },
  });
  assert.deepEqual(shown, [
    { title: "Task finished", options: { body: "All checks passed.", silent: true } },
  ]);
  assert.deepEqual(sounds, ["classic"]);
});

test("CARBON-10: showWebTaskNotification honors playSound and soundChoice", () => {
  const { shown, NotificationCtor } = createNotificationMock("granted");
  const sounds: BundledNotificationSound[] = [];
  const deps = {
    hasFocus: () => false,
    NotificationCtor,
    playSound: (sound: BundledNotificationSound) => {
      sounds.push(sound);
    },
  };

  // playSound: false suppresses sound even when soundChoice is set.
  showWebTaskNotification(basePayload({ playSound: false, soundChoice: "classic" }), deps);
  assert.equal(shown.length, 1);
  assert.deepEqual(sounds, []);

  // soundChoice: "none" suppresses sound even when playSound is true.
  showWebTaskNotification(basePayload({ playSound: true, soundChoice: "none" }), deps);
  assert.equal(shown.length, 2);
  assert.deepEqual(sounds, []);

  // soundChoice: "classic" forwards "classic".
  showWebTaskNotification(basePayload({ playSound: true, soundChoice: "classic" }), deps);
  assert.equal(shown.length, 3);
  assert.deepEqual(sounds, ["classic"]);

  // Default / omitted soundChoice forwards "default".
  showWebTaskNotification(basePayload(), deps);
  assert.equal(shown.length, 4);
  assert.deepEqual(sounds, ["classic", "default"]);

  // Native-only sound choices safely fall back to bundled "default" on the web.
  showWebTaskNotification(basePayload({ playSound: true, soundChoice: "system:Glass" }), deps);
  assert.equal(shown.length, 5);
  assert.deepEqual(sounds, ["classic", "default", "default"]);

  assert.equal(resolveWebNotificationSound({ playSound: false }), null);
  assert.equal(resolveWebNotificationSound({ soundChoice: "none" }), null);
  assert.equal(resolveWebNotificationSound({ soundChoice: "classic" }), "classic");
  assert.equal(resolveWebNotificationSound({ soundChoice: "default" }), "default");
});

test("CARBON-10: showWebTaskNotification skips when Notification API is unavailable, denied, or throws", () => {
  const sounds: BundledNotificationSound[] = [];
  const playSound = (sound: BundledNotificationSound) => {
    sounds.push(sound);
  };

  showWebTaskNotification(basePayload({ deliverWhenActive: true }), {
    hasFocus: () => false,
    NotificationCtor: undefined,
    playSound,
  });
  assert.deepEqual(sounds, []);

  const denied = createNotificationMock("denied");
  showWebTaskNotification(basePayload({ deliverWhenActive: true }), {
    hasFocus: () => false,
    NotificationCtor: denied.NotificationCtor,
    playSound,
  });
  assert.deepEqual(denied.shown, []);
  assert.deepEqual(sounds, []);

  class ThrowingNotification {
    static permission: NotificationPermission = "granted";
    constructor() {
      throw new Error("Notification blocked");
    }
  }
  assert.doesNotThrow(() => {
    showWebTaskNotification(basePayload({ deliverWhenActive: true }), {
      hasFocus: () => false,
      NotificationCtor: ThrowingNotification as unknown as WebNotificationConstructor,
      playSound,
    });
  });
  assert.deepEqual(sounds, []);
});

test("CARBON-10: WebBootstrapErrorScreen uses semantic text-ui-lg / text-ui-base typography and never text-ui-xs", () => {
  const html = renderToStaticMarkup(
    <WebBootstrapErrorScreen message="WebSocket closed before ready (1006)" />,
  );

  assert.doesNotMatch(html, /\btext-ui-xs\b/, "error screen must never use badge-only text-ui-xs");
  assert.match(html, /<h1 class="[^"]*\btext-ui-lg\b[^"]*">Web bootstrap failed<\/h1>/);
  assert.match(
    html,
    /<p class="[^"]*\btext-ui-base(?:\/[a-z]+)?\b[^"]*">WebSocket closed before ready \(1006\)<\/p>/,
  );
  assert.match(html, /<button type="button" class="[^"]*\btext-ui-base\b[^"]*">Retry<\/button>/);

  const disconnectHtml = renderToStaticMarkup(
    <WebBootstrapErrorScreen
      title="Connection lost"
      message={formatWebSocketDisconnectMessage({ code: 1006, reason: "server stopped", wasClean: false })}
    />,
  );
  assert.match(disconnectHtml, /<h1 class="[^"]*\btext-ui-lg\b[^"]*">Connection lost<\/h1>/);
  assert.match(disconnectHtml, /Disconnected from the Orvlet server \(server stopped \(1006\)\)\./);
  assert.equal(
    formatWebSocketDisconnectMessage({ code: 1001, reason: "", wasClean: true }),
    "Disconnected from the Orvlet server (code 1001).",
  );
});
