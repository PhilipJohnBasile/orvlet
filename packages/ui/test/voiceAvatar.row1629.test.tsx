// Row 1629: the voice avatar (specs/voice-avatar.md). Pure parts (WAV decoding, the mouth track from
// real synthesized speech, expressions, poses, the speech feed) and the rendered avatar and panel.
// The real speech is a macOS system voice rendered to a file with `say` (nothing is played).
// Run with: pnpm exec tsx --test packages/ui/test/voiceAvatar.row1629.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { inferExpression, sentenceExpression, splitExpressionTag } from "../src/lib/voiceAvatarExpression.js";
import { decodeWav, mouthAt, mouthTrack, type DecodedAudio } from "../src/lib/voiceAvatarMouth.js";
import { avatarGesture, avatarPose } from "../src/lib/voiceAvatarPose.js";
import { avatarAudioPlayerFactory, createVoiceAvatarFeed, feedAvatarFromSpeech } from "../src/lib/voiceAvatarSource.js";
import { createVoiceSpeaker } from "../src/lib/voiceSpeaker.js";
import { VoiceAvatar } from "../src/v4/voice/VoiceAvatar.js";
import { VoiceConversationPanel } from "../src/v4/voice/VoiceConversationPanel.js";
import { INITIAL_VOICE_CONVERSATION_STATE } from "../src/lib/voiceConversationState.js";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function wav16(samples: Float32Array, rate: number, channels = 1): Uint8Array {
  const bytes = new Uint8Array(44 + samples.length * 2 * channels);
  const view = new DataView(bytes.buffer);
  const text = (offset: number, value: string) => [...value].forEach((c, i) => view.setUint8(offset + i, c.charCodeAt(0)));
  text(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2 * channels, true);
  text(8, "WAVE");
  text(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2 * channels, true);
  view.setUint16(32, 2 * channels, true);
  view.setUint16(34, 16, true);
  text(36, "data");
  view.setUint32(40, samples.length * 2 * channels, true);
  for (let i = 0; i < samples.length; i += 1)
    for (let c = 0; c < channels; c += 1) view.setInt16(44 + (i * channels + c) * 2, Math.round(samples[i]! * 32_767), true);
  return bytes;
}

function signal(seconds: number, rate: number, at: (t: number) => number): Float32Array {
  const out = new Float32Array(Math.round(seconds * rate));
  for (let i = 0; i < out.length; i += 1) out[i] = at(i / rate);
  return out;
}

const RATE = 24_000;
let seed = 1;
const noise = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;

test("WAV decoding: 16-bit mono and stereo, 32-bit float; anything else is refused", () => {
  const tone = signal(0.1, RATE, (t) => 0.5 * Math.sin(2 * Math.PI * 200 * t));
  const mono = decodeWav(wav16(tone, RATE))!;
  assert.equal(mono.sampleRate, RATE);
  assert.equal(mono.samples.length, tone.length);
  assert.ok(Math.abs(mono.samples[100]! - tone[100]!) < 0.001);
  const stereo = decodeWav(wav16(tone, RATE, 2))!;
  assert.equal(stereo.samples.length, tone.length, "channels are averaged into one");
  const float = new Uint8Array(44 + 8);
  float.set(wav16(new Float32Array(2), RATE).subarray(0, 44));
  const view = new DataView(float.buffer);
  view.setUint16(20, 3, true);
  view.setUint16(34, 32, true);
  view.setUint32(40, 8, true);
  view.setFloat32(44, 0.25, true);
  view.setFloat32(48, -0.5, true);
  assert.deepEqual([...decodeWav(float)!.samples], [0.25, -0.5]);
  assert.equal(decodeWav(new TextEncoder().encode("not a wav file at all, just some text to fill the header bytes")), null);
});

test("the mouth track follows loudness and picks shapes from the sound", () => {
  // 0.3 s silence, 0.4 s low voiced sound, 0.06 s gap, 0.3 s hiss, 0.3 s silence.
  const audio: DecodedAudio = {
    sampleRate: RATE,
    samples: signal(1.36, RATE, (t) => {
      if (t < 0.3) return 0;
      if (t < 0.7) return 0.6 * Math.sin(2 * Math.PI * 140 * t) + 0.2 * Math.sin(2 * Math.PI * 280 * t);
      if (t < 0.76) return 0;
      if (t < 1.06) return 0.4 * noise();
      return 0;
    }),
  };
  const track = mouthTrack(audio);
  assert.equal(track.frames.length, 68);
  assert.equal(mouthAt(track, 0.1).shape, "rest");
  assert.equal(mouthAt(track, 0.5).shape, "round");
  assert.ok(mouthAt(track, 0.5).open > 0.4);
  assert.equal(mouthAt(track, 0.73).shape, "closed", "a short gap between sounds closes the lips");
  assert.equal(mouthAt(track, 0.9).shape, "wide");
  assert.equal(mouthAt(track, 1.3).shape, "rest");
  assert.equal(mouthAt(track, 9).shape, "rest", "after the end");
  assert.equal(mouthAt(null, 0.5).shape, "rest");
});

test("real synthesized speech: the mouth opens with the words and rests in the pauses", { skip: process.platform !== "darwin" ? "needs macOS say" : false }, () => {
  const dir = mkdtempSync(join(tmpdir(), "avatar-say-"));
  try {
    const file = join(dir, "speech.wav");
    const said = spawnSync("/usr/bin/say", ["-v", "Samantha", "--data-format=LEI16@24000", "-o", file, "[[slnc 400]] Hello there. [[slnc 600]] Seashells sit on the shore. [[slnc 400]]"]);
    assert.equal(said.status, 0, String(said.stderr));
    const audio = decodeWav(new Uint8Array(readFileSync(file)))!;
    const track = mouthTrack(audio);
    const rest = track.frames.filter((frame) => frame.shape === "rest").length;
    const moving = track.frames.filter((frame) => frame.open > 0.2).length;
    const shapes = new Set(track.frames.map((frame) => frame.shape));
    assert.equal(mouthAt(track, 0.2).shape, "rest", "the leading silence rests");
    assert.ok(moving > track.frames.length * 0.3, `the mouth is open in ${moving} of ${track.frames.length} frames`);
    assert.ok(rest > 20, "pauses rest");
    for (const shape of ["open", "wide", "round"] as const) assert.ok(shapes.has(shape), `${shape} appears in real speech`);
    // Every open frame is louder than every rest frame of the same sentence.
    const size = Math.round(audio.sampleRate * track.frameSeconds);
    const rms = (index: number) => {
      let sum = 0;
      for (let i = index * size; i < (index + 1) * size; i += 1) sum += audio.samples[i]! ** 2;
      return Math.sqrt(sum / size);
    };
    const openLevels = track.frames.flatMap((frame, index) => (frame.open > 0.5 ? [rms(index)] : []));
    const restLevels = track.frames.flatMap((frame, index) => (frame.shape === "rest" ? [rms(index)] : []));
    assert.ok(Math.min(...openLevels) > Math.max(...restLevels), "openness follows the audio's loudness");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("expressions: a model label wins and is removed; otherwise text cues", () => {
  assert.deepEqual(splitExpressionTag("[Happy] All tests passed."), { expression: "happy", text: "All tests passed." });
  assert.deepEqual(splitExpressionTag("No label here."), { expression: null, text: "No label here." });
  assert.deepEqual(sentenceExpression("[thinking] Let me check."), { expression: "thinking", source: "model", text: "Let me check." });
  assert.equal(inferExpression("Sorry, the build failed."), "concerned");
  assert.equal(inferExpression("Wow, that was fast!"), "surprised");
  assert.equal(inferExpression("Great, everything passed."), "happy");
  assert.equal(inferExpression("Should I run it again?"), "thinking");
  assert.equal(inferExpression("The file has three sections."), "neutral");
});

test("the speech feed: expression per sentence, audio clock, idle on stop (barge-in) and at the end", async () => {
  const feed = createVoiceAvatarFeed();
  const played: string[] = [];
  let finish: (() => void) | null = null;
  const fakePlayer = (_audio: Uint8Array, hooks?: { onPlay?(element: HTMLAudioElement): void }) => ({
    play: () =>
      new Promise<void>((resolve) => {
        hooks?.onPlay?.({ currentTime: 0.5 } as HTMLAudioElement);
        finish = resolve;
      }),
    pause: () => undefined,
    resume: () => undefined,
    stop: () => finish?.(),
  });
  const factory = avatarAudioPlayerFactory(feed, fakePlayer);
  const tone = wav16(signal(1, RATE, (t) => 0.5 * Math.sin(2 * Math.PI * 150 * t)), RATE);
  const backend = feedAvatarFromSpeech(
    {
      async speak(text) {
        played.push(text);
        await factory(tone).play();
      },
      stop: () => finish?.(),
    },
    feed,
    { audio: true },
  );
  const speaker = createVoiceSpeaker({ backend, onStart: () => undefined, onIdle: () => feed.idle() });
  speaker.enqueue("[happy] Your build passed.");
  speaker.enqueue("Sorry, one test failed.");
  await Promise.resolve();
  let state = feed.get();
  assert.equal(state.phase, "speaking");
  assert.equal(state.expression, "happy");
  assert.equal(state.expressionSource, "model");
  assert.equal(state.drive, "audio");
  assert.equal(state.clock?.(), 0.5);
  assert.equal(avatarPose(state, 10, false).mouth, mouthAt(state.track, 0.5).shape);
  assert.ok(avatarPose(state, 10, false).open > 0.3);
  assert.deepEqual(played, ["Your build passed."], "the label is not spoken");
  finish!();
  await new Promise((resolve) => setTimeout(resolve, 0));
  state = feed.get();
  assert.equal(state.expression, "concerned", "the second sentence changes the expression");
  assert.equal(state.sentence, 2);
  // Barge-in: the speaker stops; the avatar is idle at once with a resting mouth.
  speaker.stop();
  state = feed.get();
  assert.equal(state.phase, "idle");
  assert.equal(avatarPose(state, 10, false).mouth, "rest");
  // A system voice gives no audio: a still speaking mouth, and reduced motion holds still too.
  feed.sentenceStarted("neutral", "text", false);
  assert.deepEqual(avatarPose(feed.get(), 10, false).mouth, "open");
  assert.equal(avatarPose(feed.get(), 10, true).tilt, 0);
  assert.equal(avatarPose(feed.get(), 0.05, true).blink, 0, "no blink with reduced motion");
});

test("gestures: each sentence opens with its expression's gesture, then sways with a beat; none when idle or reduced", () => {
  let clock = 100;
  const feed = createVoiceAvatarFeed(() => clock);
  const at = (seconds: number, reduced = false) => avatarPose(feed.get(), 100 + seconds, reduced);
  feed.sentenceStarted("happy", "model", false);
  assert.equal(feed.get().startedAt, 100);
  const nods = [0.1, 0.2, 0.3, 0.5, 0.6, 0.9, 1.0].map((t) => at(t));
  assert.ok(nods.every((pose) => pose.gesture === "nod"));
  assert.ok(Math.max(...nods.map((pose) => pose.bob)) > 2.5 && Math.min(...[at(0.4), at(0.8)].map((pose) => pose.bob)) < 0.1, "the head nods down and back");
  assert.equal(at(1.5).gesture, "sway", "the nod plays once");
  clock = 200;
  feed.sentenceStarted("concerned", "text", false);
  const shake = [0.125, 0.375].map((t) => avatarPose(feed.get(), 200 + t, false));
  assert.ok(shake.every((pose) => pose.gesture === "shake"));
  assert.ok(shake[0]!.tilt > 2 && shake[1]!.tilt < -2, "the head shakes from side to side");
  assert.equal(avatarPose(feed.get(), 201.2, false).gesture, "sway");
  clock = 300;
  feed.sentenceStarted("thinking", "text", false);
  assert.equal(avatarPose(feed.get(), 305, false).gesture, "tilt", "the thinking tilt is held for the sentence");
  assert.ok(avatarPose(feed.get(), 305, false).tilt > 6);
  clock = 400;
  feed.sentenceStarted("surprised", "text", false);
  assert.equal(avatarPose(feed.get(), 400.3, false).gesture, "lift");
  assert.ok(avatarPose(feed.get(), 400.3, false).bob < -3, "the head lifts");
  clock = 500;
  feed.sentenceStarted("neutral", "text", false);
  assert.equal(avatarPose(feed.get(), 500.1, false).gesture, "sway");
  // With engine audio the gesture starts when the voice starts, not while the audio is rendered.
  clock = 600;
  feed.sentenceStarted("happy", "model", true);
  clock = 601.5;
  feed.audioStarted(null, () => 0);
  assert.equal(feed.get().startedAt, 601.5);
  assert.equal(avatarPose(feed.get(), 601.6, false).gesture, "nod");
  clock = 500;
  feed.sentenceStarted("neutral", "text", false);
  // The beat follows the mouth only when the mouth follows real audio.
  assert.equal(avatarGesture("neutral", 5, 0, 1).bob, 1.2);
  assert.equal(avatarGesture("neutral", 5, 0, 0).bob, 0);
  assert.equal(avatarPose(feed.get(), 500.1, true).gesture, "none", "reduced motion holds the head still");
  assert.equal(avatarPose(feed.get(), 500.1, true).bob, 0);
  feed.idle();
  assert.equal(feed.get().startedAt, null);
  assert.deepEqual([avatarPose(feed.get(), 501, false).gesture, avatarPose(feed.get(), 501, false).tilt, avatarPose(feed.get(), 501, false).bob], ["none", 0, 0], "idle (barge-in, Stop) stops every gesture at once");
});

test("rendered: the avatar shows the mouth, expression and motion setting; the panel toggles it", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const feed = createVoiceAvatarFeed();
  const track = mouthTrack({ sampleRate: RATE, samples: signal(1, RATE, (t) => 0.6 * Math.sin(2 * Math.PI * 150 * t)) });
  await act(async () => root.render(<VoiceAvatar source={feed} />));
  const avatar = () => container.querySelector('[data-testid="voice-avatar"]')!;
  assert.equal(avatar().getAttribute("data-avatar-phase"), "idle");
  assert.equal(avatar().getAttribute("data-avatar-mouth"), "rest");
  await act(async () => {
    feed.sentenceStarted("surprised", "model", true);
    feed.audioStarted(track, () => 0.5);
  });
  assert.equal(avatar().getAttribute("data-avatar-phase"), "speaking");
  assert.equal(avatar().getAttribute("data-avatar-expression"), "surprised");
  assert.equal(avatar().getAttribute("data-avatar-drive"), "audio");
  assert.notEqual(avatar().getAttribute("data-avatar-mouth"), "rest");
  assert.match(avatar().getAttribute("aria-label")!, /speaking, surprised/);
  // Orvlet's own reduce-motion setting: no animation loop and a still mouth.
  await act(async () => testDom.window.document.documentElement.setAttribute("data-reduce-motion", "reduce"));
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  assert.equal(avatar().getAttribute("data-avatar-motion"), "reduced");
  assert.equal(avatar().getAttribute("data-avatar-open"), "0.30");
  testDom.window.document.documentElement.removeAttribute("data-reduce-motion");

  const state = { ...INITIAL_VOICE_CONVERSATION_STATE, phase: "speaking" as const, sessionId: "voice-1" };
  let toggled = 0;
  const panel = (enabled: boolean) => (
    <VoiceConversationPanel state={state} silentReplies={false} onStop={() => undefined} onDismiss={() => undefined} avatar={{ source: feed, enabled, onToggle: () => (toggled += 1) }} />
  );
  await act(async () => root.render(panel(false)));
  const section = () => container.querySelector('[data-testid="voice-conversation-panel"]')!;
  assert.equal(section().getAttribute("data-voice-avatar"), "off");
  assert.equal(container.querySelector('[data-testid="voice-avatar"]'), null, "off: the state icon, no avatar");
  const button = container.querySelector('[data-testid="voice-avatar-toggle"]') as HTMLButtonElement;
  assert.equal(button.getAttribute("aria-pressed"), "false");
  await act(async () => button.click());
  assert.equal(toggled, 1);
  await act(async () => root.render(panel(true)));
  assert.equal(section().getAttribute("data-voice-avatar"), "on");
  assert.ok(container.querySelector('[data-testid="voice-avatar"]'));
  assert.ok(container.querySelector('[data-testid="voice-conversation-stop"]'), "Stop stays");
  await act(async () => root.unmount());
});
