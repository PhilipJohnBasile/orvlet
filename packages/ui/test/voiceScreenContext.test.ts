// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/voiceScreenContext.test.ts
// Screen context for voice mode (specs/voice-screen-context.md): which utterances ask for the screen,
// and the one capture + upload with a fake screen source (no display, no permission prompt).
import assert from "node:assert/strict";
import test from "node:test";
import type { AppshotDelivery } from "@orvlet/shared";
import { prepareVoiceScreenAttachment, voiceUtteranceWantsScreen } from "../src/lib/voiceScreenContext.js";

const FAKE_SCREEN: AppshotDelivery = {
  ok: true,
  app: "Safari",
  windowTitle: "Checkout — Example",
  mimeType: "image/png",
  data: Buffer.from("fake screen pixels").toString("base64"),
  width: 1280,
  height: 800,
  capturedAt: 1,
};

test("only utterances that ask about the screen want it", () => {
  for (const text of ["Look at my screen and tell me what's wrong", "what's on my screen?", "Can you see this window", "What is on screen right now", "what's on the screen", "What am I looking at", "check the error on my screen"]) {
    assert.equal(voiceUtteranceWantsScreen(text), true, text);
  }
  for (const text of ["Fix the failing test", "Run the linter", "Summarize the last commit", "Look at the logs", "The login screen is broken", "Add screen reader labels", "look at this error", "see what I see"]) {
    assert.equal(voiceUtteranceWantsScreen(text), false, text);
  }
});

test("the window is captured and uploaded once when the setting is on and the words ask", async () => {
  const captures: number[] = [];
  const uploads: Array<{ fileName: string; mimeType: string; dataBase64: string }> = [];
  const result = await prepareVoiceScreenAttachment({
    enabled: true,
    text: "look at my screen",
    voiceSessionId: "11111111-1111-4111-8111-111111111111",
    capture: async (sessionId) => {
      assert.equal(sessionId, "11111111-1111-4111-8111-111111111111");
      captures.push(1);
      return FAKE_SCREEN;
    },
    upload: async (image) => {
      uploads.push(image);
      return { ref: "att_1", fileName: image.fileName, mime: image.mimeType, bytes: image.sizeBytes };
    },
  });
  assert.deepEqual(result, { kind: "attached", app: "Safari", attachment: { ref: "att_1", fileName: "Screen Safari.png", mime: "image/png", bytes: 18 } });
  assert.equal(captures.length, 1);
  assert.equal(uploads[0]!.dataBase64, FAKE_SCREEN.ok ? FAKE_SCREEN.data : "");
});

test("off, not asked, refused captures and failed uploads send the text without an image", async () => {
  let captured = 0;
  const capture = async (): Promise<AppshotDelivery> => {
    captured += 1;
    return FAKE_SCREEN;
  };
  const upload = async () => ({ ref: "att", fileName: "x", mime: "image/png", bytes: 1 });
  assert.deepEqual(await prepareVoiceScreenAttachment({ voiceSessionId: "11111111-1111-4111-8111-111111111111", enabled: false, text: "look at my screen", capture, upload }), { kind: "none" });
  assert.deepEqual(await prepareVoiceScreenAttachment({ voiceSessionId: "11111111-1111-4111-8111-111111111111", enabled: true, text: "run the tests", capture, upload }), { kind: "none" });
  assert.equal(captured, 0, "no capture unless both the setting and the words ask");

  const refused = await prepareVoiceScreenAttachment({
    voiceSessionId: "11111111-1111-4111-8111-111111111111",
    enabled: true,
    text: "what's on my screen",
    capture: async () => ({ ok: false, code: "screen_recording_permission_missing" }),
    upload,
  });
  assert.equal(refused.kind, "failed");
  assert.match((refused as { message: string }).message, /^The screen was not attached: Window capture needs the Screen Recording permission/u);
  const orvlet = await prepareVoiceScreenAttachment({ voiceSessionId: "11111111-1111-4111-8111-111111111111", enabled: true, text: "look at my screen", capture: async () => ({ ok: false, code: "orvlet_frontmost" }), upload });
  assert.equal(orvlet.kind, "failed");
  const noCapture = await prepareVoiceScreenAttachment({ voiceSessionId: "11111111-1111-4111-8111-111111111111", enabled: true, text: "look at my screen", capture: undefined, upload });
  assert.equal(noCapture.kind, "failed");
  const uploadFails = await prepareVoiceScreenAttachment({
    voiceSessionId: "11111111-1111-4111-8111-111111111111",
    enabled: true,
    text: "look at my screen",
    capture,
    upload: async () => {
      throw new Error("The attachment store is full.");
    },
  });
  assert.deepEqual(uploadFails, { kind: "failed", message: "The screen was not attached: The attachment store is full." });
});
