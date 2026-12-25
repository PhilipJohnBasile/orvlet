import assert from "node:assert/strict";
import test from "node:test";
import type { IpcMainInvokeEvent } from "electron";
import type { AppshotCaptureResult } from "../packages/desktop/src/main/computerUse/computerUseAppshotCapture.js";
import { createVoiceScreenContextHandler } from "../packages/desktop/src/main/appshots/voiceScreenContextIpc.js";

const SESSION = "11111111-1111-4111-8111-111111111111";
const STALE_SESSION = "22222222-2222-4222-8222-222222222222";
const captured: AppshotCaptureResult = {
  ok: true, app: "Safari", windowTitle: "Example", mimeType: "image/png", data: "cGl4ZWxz",
  width: 800, height: 600,
};

function event(senderId: number): Pick<IpcMainInvokeEvent, "sender"> {
  return { sender: { id: senderId } } as unknown as Pick<IpcMainInvokeEvent, "sender">;
}

test("rejects auxiliary and embedded renderers before reading settings or capturing", async () => {
  let settingsReads = 0;
  let captures = 0;
  const handler = createVoiceScreenContextHandler({
    allowedSenderIds: () => new Set([11, 12]),
    enabled: async () => { settingsReads += 1; return true; },
    ownsActiveConversation: () => true,
    captureFrontmostWindow: async () => { captures += 1; return captured; },
  });
  assert.deepEqual(await handler(event(13), { sessionId: SESSION }), { ok: false, code: "not_supported" });
  assert.equal(settingsReads, 0);
  assert.equal(captures, 0);
});

test("requires opt-in and fails closed when settings cannot be read", async () => {
  let captures = 0;
  const create = (enabled: () => Promise<boolean>) => createVoiceScreenContextHandler({
    allowedSenderIds: () => new Set([11]),
    enabled,
    ownsActiveConversation: () => true,
    captureFrontmostWindow: async () => { captures += 1; return captured; },
  });
  assert.deepEqual(await create(async () => false)(event(11), { sessionId: SESSION }), { ok: false, code: "not_supported" });
  assert.deepEqual(await create(async () => { throw new Error("unavailable"); })(event(11), { sessionId: SESSION }), { ok: false, code: "not_supported" });
  assert.deepEqual(await create(async () => true)(event(11), { sessionId: "invalid" }), { ok: false, code: "not_supported" });
  assert.equal(captures, 0);
});

test("requires the exact active conversation owner and session before capture", async () => {
  let captures = 0;
  const handler = createVoiceScreenContextHandler({
    allowedSenderIds: () => new Set([11, 12]),
    enabled: async () => true,
    ownsActiveConversation: (ownerId, sessionId) => ownerId === 11 && sessionId === SESSION,
    captureFrontmostWindow: async () => { captures += 1; return captured; },
    now: () => 42,
  });
  assert.deepEqual(await handler(event(11), { sessionId: STALE_SESSION }), { ok: false, code: "not_supported" });
  assert.deepEqual(await handler(event(12), { sessionId: SESSION }), { ok: false, code: "not_supported" });
  assert.deepEqual(await handler(event(11), { sessionId: SESSION }), { ...captured, capturedAt: 42 });
  assert.equal(captures, 1);
});

test("drops a captured image if the user opts out while capture is pending", async () => {
  let enabled = true;
  let captures = 0;
  const handler = createVoiceScreenContextHandler({
    allowedSenderIds: () => new Set([11]),
    enabled: async () => enabled,
    ownsActiveConversation: () => true,
    captureFrontmostWindow: async () => { captures += 1; enabled = false; return captured; },
  });
  assert.deepEqual(await handler(event(11), { sessionId: SESSION }), { ok: false, code: "not_supported" });
  assert.equal(captures, 1);
});

test("returns Appshots refusal without retaining or exposing an image", async () => {
  const refusal: AppshotCaptureResult = { ok: false, code: "app_forbidden" };
  const handler = createVoiceScreenContextHandler({
    allowedSenderIds: () => new Set([11]),
    enabled: async () => true,
    ownsActiveConversation: () => true,
    captureFrontmostWindow: async () => refusal,
  });
  assert.deepEqual(await handler(event(11), { sessionId: SESSION }), refusal);
});

test("drops a captured image if the owner session ends while capture is pending", async () => {
  let active = true;
  let captures = 0;
  const handler = createVoiceScreenContextHandler({
    allowedSenderIds: () => new Set([11]),
    enabled: async () => true,
    ownsActiveConversation: (ownerId, sessionId) => active && ownerId === 11 && sessionId === SESSION,
    captureFrontmostWindow: async () => { captures += 1; active = false; return captured; },
  });
  assert.deepEqual(await handler(event(11), { sessionId: SESSION }), { ok: false, code: "not_supported" });
  assert.equal(captures, 1);
});
