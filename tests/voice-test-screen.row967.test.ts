// Voice screen-context test mode (specs/voice-screen-context.md, "Verification"): honored only by an
// unpackaged build together with the voice test audio file, PNG only, bounded delay.
// Run: pnpm exec tsx --test tests/voice-test-screen.row967.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  captureVoiceTestScreen,
  resolveVoiceTestScreen,
  VOICE_TEST_SCREEN_APP,
  VOICE_TEST_SCREEN_MAX_DELAY_MS,
} from "../packages/desktop/src/main/appshots/voiceTestScreen.ts";

// A 3 x 2 PNG header (signature + IHDR); the rest of the file is not read.
const png = Buffer.concat([
  Buffer.from("89504e470d0a1a0a", "hex"),
  Buffer.from([0, 0, 0, 13]),
  Buffer.from("IHDR", "latin1"),
  Buffer.from([0, 0, 0, 3, 0, 0, 0, 2, 8, 6, 0, 0, 0]),
]);
const env = { ORVLET_VOICE_TEST_AUDIO_FILE: "/tmp/a.wav", ORVLET_VOICE_TEST_SCREEN_IMAGE: "/tmp/screen.png", ORVLET_VOICE_TEST_SCREEN_DELAY_MS: "2500" };
const readFile = async () => png;

test("an unpackaged build with test audio returns the PNG with its size and delay", async () => {
  const screen = await resolveVoiceTestScreen({ isPackaged: false, env, readFile });
  assert.deepEqual(screen && { width: screen.width, height: screen.height, delayMs: screen.delayMs }, { width: 3, height: 2, delayMs: 2500 });
  const waits: number[] = [];
  const result = await captureVoiceTestScreen(screen!, async (ms) => { waits.push(ms); });
  assert.deepEqual(waits, [2500]);
  assert.equal(result.ok, true);
  assert.ok(result.ok && result.app === VOICE_TEST_SCREEN_APP && result.mimeType === "image/png" && result.data === png.toString("base64"));
});

test("never in a packaged app, never without the voice test audio file, never a relative path", async () => {
  assert.equal(await resolveVoiceTestScreen({ isPackaged: true, env, readFile }), null);
  assert.equal(await resolveVoiceTestScreen({ isPackaged: false, env: { ...env, ORVLET_VOICE_TEST_AUDIO_FILE: "" }, readFile }), null);
  assert.equal(await resolveVoiceTestScreen({ isPackaged: false, env: { ...env, ORVLET_VOICE_TEST_SCREEN_IMAGE: "screen.png" }, readFile }), null);
  assert.equal(await resolveVoiceTestScreen({ isPackaged: false, env: { ...env, ORVLET_VOICE_TEST_SCREEN_IMAGE: undefined }, readFile }), null);
});

test("only a PNG, an unreadable file is off, and the delay is clamped", async () => {
  assert.equal(await resolveVoiceTestScreen({ isPackaged: false, env, readFile: async () => Buffer.from("GIF89a-not-a-png-at-all") }), null);
  assert.equal(await resolveVoiceTestScreen({ isPackaged: false, env, readFile: async () => { throw new Error("ENOENT"); } }), null);
  const long = await resolveVoiceTestScreen({ isPackaged: false, env: { ...env, ORVLET_VOICE_TEST_SCREEN_DELAY_MS: "999999" }, readFile });
  assert.equal(long?.delayMs, VOICE_TEST_SCREEN_MAX_DELAY_MS);
  const negative = await resolveVoiceTestScreen({ isPackaged: false, env: { ...env, ORVLET_VOICE_TEST_SCREEN_DELAY_MS: "-5" }, readFile });
  assert.equal(negative?.delayMs, 0);
  const junk = await resolveVoiceTestScreen({ isPackaged: false, env: { ...env, ORVLET_VOICE_TEST_SCREEN_DELAY_MS: "soon" }, readFile });
  assert.equal(junk?.delayMs, 0);
});
