import assert from "node:assert/strict";
import test from "node:test";
import { resolveStreamingSendKeyAction } from "../src/shortcuts/composerShortcuts.js";
import { SHORTCUT_COMMANDS } from "@orvlet/shared";

const effective = Object.fromEntries(SHORTCUT_COMMANDS.map((c) => [c.id, c.defaultBindings])) as never;
const key = (init: Partial<{ key: string; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean }>) =>
  ({ key: "Enter", code: "Enter", metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...init });
const mac = { platform: "MacIntel", userAgent: "Mac" };

test("Enter steers, Mod+Enter queues, Mod+Shift+Enter interrupts (defaults)", () => {
  assert.equal(resolveStreamingSendKeyAction(key({}), effective, mac), "steer");
  assert.equal(resolveStreamingSendKeyAction(key({ metaKey: true }), effective, mac), "queue");
  assert.equal(resolveStreamingSendKeyAction(key({ metaKey: true, shiftKey: true }), effective, mac), "interrupt");
  assert.equal(resolveStreamingSendKeyAction(key({ shiftKey: true }), effective, mac), null, "Shift+Enter stays a newline");
});
test("keys are rebindable", () => {
  const rebound = { ...(effective as object), composerSteer: ["F9"], composerQueueFollowup: [] } as never;
  assert.equal(resolveStreamingSendKeyAction(key({}), rebound, mac), null);
  assert.equal(resolveStreamingSendKeyAction(key({ key: "F9", code: "F9" }), rebound, mac), "steer");
});
