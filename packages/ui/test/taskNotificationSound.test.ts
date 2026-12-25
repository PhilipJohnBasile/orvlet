// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/taskNotificationSound.test.ts
// Notification sound (specs/tool-approvals.md "Notifications"): Main asks the renderer for a sound
// only when the event's notification is shown and its per-event sound is on (resolveAttentionDelivery,
// covered with every level in personalPreferences.test.ts). The renderer's player then plays the
// bundled sound from the start each time, stays silent when notifications are switched off, and a
// blocked playback never throws. The audio device is the external boundary: a recording Audio.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { JSDOM } from "jsdom";
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  resolveAttentionDelivery,
} from "@orvlet/shared/notification-preferences";

registerHooks({
  load(url, context, nextLoad) {
    if (/\.(mp3|wav|png|svg)(\?.*)?$/u.test(url)) {
      return { format: "module", source: `export default ${JSON.stringify(url)};`, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

class RecordingAudio {
  static instances: RecordingAudio[] = [];
  static failNext = false;
  preload = "";
  currentTime = 7;
  plays: number[] = [];
  paused = 0;
  constructor(readonly src: string) {
    RecordingAudio.instances.push(this);
  }
  pause() {
    this.paused += 1;
  }
  async play() {
    if (RecordingAudio.failNext) {
      RecordingAudio.failNext = false;
      throw new Error("NotAllowedError: play() failed because the user didn't interact");
    }
    this.plays.push(this.currentTime);
    this.currentTime = 3;
  }
}

test("the sound plays from the start for a shown notification and stays off when notifications are off", async () => {
  const dom = new JSDOM("<!doctype html>", { url: "http://localhost" });
  const globals = { localStorage: dom.window.localStorage, Audio: RecordingAudio };
  const prior = new Map(Object.keys(globals).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const [name, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  try {
    const { playTaskNotificationSound } = await import("../src/lib/taskNotificationSound.ts");
    const { persistTaskNotificationEnabled } = await import("../src/lib/taskNotificationPreferences.ts");

    // Main's decision for a finished task while the app is in the background: shown with sound.
    const background = resolveAttentionDelivery(DEFAULT_NOTIFICATION_PREFERENCES, "taskFinished", false);
    assert.equal(background.show && background.sound, DEFAULT_NOTIFICATION_PREFERENCES.sounds.taskFinished);
    const muted = resolveAttentionDelivery(
      { ...DEFAULT_NOTIFICATION_PREFERENCES, sounds: { ...DEFAULT_NOTIFICATION_PREFERENCES.sounds, taskFinished: false } },
      "taskFinished",
      false,
    );
    assert.equal(muted.sound, false, "the per-event sound switch silences only the sound");

    await playTaskNotificationSound();
    await playTaskNotificationSound();
    assert.equal(RecordingAudio.instances.length, 1, "one audio element is reused");
    const audio = RecordingAudio.instances[0]!;
    assert.match(audio.src, /task-notification-pop\.mp3/u);
    assert.equal(audio.preload, "auto");
    assert.deepEqual(audio.plays, [0, 0], "each notification rewinds to the start");

    // A playback the browser blocks does not throw into the notification flow.
    RecordingAudio.failNext = true;
    await playTaskNotificationSound();
    assert.equal(audio.plays.length, 2);

    // Notifications switched off in Settings: no sound at all.
    persistTaskNotificationEnabled(false);
    await playTaskNotificationSound();
    assert.equal(audio.plays.length, 2);
    persistTaskNotificationEnabled(true);
    await playTaskNotificationSound();
    assert.equal(audio.plays.length, 3);
  } finally {
    dom.window.close();
    for (const [name, descriptor] of prior) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});
