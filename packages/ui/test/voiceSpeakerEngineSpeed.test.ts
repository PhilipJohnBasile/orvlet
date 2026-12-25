import assert from "node:assert/strict";
import test from "node:test";
import { createEngineSpeechBackend } from "../src/lib/voiceSpeaker.js";

test("voice conversation renders engine speech at normal speed before playback", async () => {
  const calls: Array<{ text: string; speed: number }> = [];
  const audio = new Uint8Array([1, 2, 3]);
  let played = false;
  const backend = createEngineSpeechBackend(
    async (text, speed) => {
      calls.push({ text, speed });
      return { ok: true, audio };
    },
    (bytes) => {
      assert.equal(bytes, audio);
      return {
        play: async () => { played = true; },
        pause: () => undefined,
        resume: () => undefined,
        stop: () => undefined,
      };
    },
  );
  await backend.speak("Ready to continue.");
  assert.deepEqual(calls, [{ text: "Ready to continue.", speed: 1 }]);
  assert.equal(played, true);
});
