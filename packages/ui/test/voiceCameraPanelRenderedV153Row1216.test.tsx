// Row 1216 rendered: voice mode with opt-in camera context (specs/voice-camera-context-v153-row-1216.md).
// The real useVoiceConversation hook drives the real VoiceConversationPanel; the platform, the camera
// stream and JSDOM's missing media/canvas pieces are fakes.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type {
  IPlatformService,
  VoiceCommandResult,
  VoiceConversationEvent,
  VoiceStatus,
} from "@orvlet/shared";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import type { VoiceCameraFrame } from "../src/lib/voiceCameraFrameBufferV153Row1216.js";
import { useVoiceConversation } from "../src/v4/voice/useVoiceConversation.js";
import { VoiceConversationPanel } from "../src/v4/voice/VoiceConversationPanel.js";

const view = testDom.window as unknown as {
  HTMLMediaElement: { prototype: Record<string, unknown> };
  HTMLVideoElement: { prototype: Record<string, unknown> };
  HTMLCanvasElement: { prototype: Record<string, unknown> };
};
// JSDOM has no media playback or canvas: a playing 1280x720 video and a fixed JPEG encoder.
view.HTMLMediaElement.prototype.play = async () => undefined;
view.HTMLMediaElement.prototype.pause = () => undefined;
for (const [name, value] of [
  ["readyState", 4],
  ["videoWidth", 1280],
  ["videoHeight", 720],
] as const) {
  const owner = name === "readyState" ? view.HTMLMediaElement : view.HTMLVideoElement;
  Object.defineProperty(owner.prototype, name, { configurable: true, get: () => value });
}
view.HTMLCanvasElement.prototype.getContext = () => ({ drawImage: () => undefined });
view.HTMLCanvasElement.prototype.toDataURL = () => "data:image/jpeg;base64,/9j/AAAA";

interface FakeTrack {
  stopped: boolean;
  stop(): void;
  addEventListener(): void;
  removeEventListener(): void;
}
let getUserMediaCalls = 0;
let lastTrack: FakeTrack | null = null;
let lastConstraints: unknown = null;
Object.defineProperty(globalThis.navigator, "mediaDevices", {
  configurable: true,
  value: {
    getUserMedia: async (constraints: unknown) => {
      getUserMediaCalls += 1;
      lastConstraints = constraints;
      const track: FakeTrack = {
        stopped: false,
        stop() {
          this.stopped = true;
        },
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      };
      lastTrack = track;
      return { getVideoTracks: () => [track], getTracks: () => [track] } as unknown as MediaStream;
    },
  },
});

const ready: VoiceStatus = {
  supported: true,
  microphone: "granted",
  speechRecognition: "notRequired",
  inputSource: "microphone",
  language: { requested: "en-US", resolved: "en-US", availability: "installed" },
};
const voiceId = "33333333-3333-4333-8333-333333333333";
const container = () => testDom.window.document.getElementById("root")!;
const q = (selector: string) => container().querySelector<HTMLElement>(selector);

function makePlatform(cameraResult: VoiceCommandResult) {
  const calls = { cameraStarts: [] as string[], cameraStops: [] as string[], voiceStops: [] as string[] };
  let emit: ((event: VoiceConversationEvent) => void) | undefined;
  const platform = {
    getVoiceStatus: async () => ready,
    startVoiceConversation: async () => ({
      ok: true,
      sessionId: voiceId,
      liveTranscripts: true,
      resolvedLanguage: "en-US",
    }),
    stopVoiceConversation: async (id: string) => {
      calls.voiceStops.push(id);
      return { ok: true };
    },
    onVoiceConversationEvent: (callback: (event: VoiceConversationEvent) => void) => {
      emit = callback;
      return () => undefined;
    },
    startVoiceCamera: async (id: string) => {
      calls.cameraStarts.push(id);
      return cameraResult;
    },
    stopVoiceCamera: async (id: string) => {
      calls.cameraStops.push(id);
      return { ok: true };
    },
  } as unknown as IPlatformService;
  return { platform, calls, emit: (event: VoiceConversationEvent) => emit?.(event) };
}

const sends: { text: string; frames: readonly VoiceCameraFrame[] }[] = [];
function Harness() {
  const voice = useVoiceConversation({
    sessionId: "task-1",
    focused: true,
    snapshot: null,
    send: async (text, _voiceSessionId, frames) => {
      sends.push({ text, frames });
      return true;
    },
    resolveInteraction: async () => true,
    stopTurn: () => undefined,
  });
  return (
    <>
      <button data-action="start" onClick={voice.start}>
        Start
      </button>
      <VoiceConversationPanel
        state={voice.state}
        silentReplies
        onStop={voice.stop}
        onDismiss={voice.dismiss}
        camera={voice.camera}
      />
    </>
  );
}

async function renderStarted(platform: IPlatformService) {
  const root = createRoot(container());
  await act(async () =>
    root.render(
      <PlatformProvider platform={platform}>
        <OrvletIntlProvider>
          <Harness />
        </OrvletIntlProvider>
      </PlatformProvider>,
    ),
  );
  await act(async () => q('[data-action="start"]')!.click());
  assert.equal(q('[data-testid="voice-conversation-panel"]')?.getAttribute("data-voice-phase"), "listening");
  return root;
}

const utterance = (text: string): VoiceConversationEvent => ({
  sessionId: voiceId,
  type: "utterance",
  text,
  startedAt: Date.now() - 500,
  endedAt: Date.now(),
});

test("camera is off by default, opt-in attaches recent frames, and Turn camera off releases it", async () => {
  sends.length = 0;
  getUserMediaCalls = 0;
  const { platform, calls, emit } = makePlatform({ ok: true });
  const root = await renderStarted(platform);
  try {
    // Default: voice mode alone makes no camera request and captures nothing.
    assert.equal(getUserMediaCalls, 0);
    assert.equal(calls.cameraStarts.length, 0);
    assert.equal(q('[data-testid="voice-conversation-panel"]')?.getAttribute("data-voice-camera"), "off");
    const toggle = q('[data-testid="voice-camera-toggle"]');
    assert.equal(toggle?.getAttribute("data-voice-camera-action"), "start");
    assert.equal(toggle?.textContent?.trim(), "Use camera");
    await act(async () => emit(utterance("First request without camera")));
    assert.deepEqual(sends.at(-1), { text: "First request without camera", frames: [] });

    // Opt-in: Main's lease first, then a video-only getUserMedia, then the active state and preview.
    await act(async () => q('[data-testid="voice-camera-toggle"]')!.click());
    assert.deepEqual(calls.cameraStarts, [voiceId]);
    assert.equal(getUserMediaCalls, 1);
    assert.equal((lastConstraints as { audio: boolean }).audio, false);
    assert.equal(q('[data-testid="voice-conversation-panel"]')?.getAttribute("data-voice-camera"), "active");
    assert.ok(q('[data-testid="voice-camera-preview"]'), "the live preview is shown");
    assert.ok(q('[data-testid="voice-camera-active"]'));
    assert.equal(q('[data-testid="voice-camera-toggle"]')?.getAttribute("data-voice-camera-action"), "stop");

    // Paired send: the spoken request carries the in-memory frame, resized to 640 px.
    await act(async () => emit(utterance("What am I holding up")));
    const paired = sends.at(-1)!;
    assert.equal(paired.text, "What am I holding up");
    assert.equal(paired.frames.length, 1);
    assert.equal(paired.frames[0]!.mimeType, "image/jpeg");
    assert.equal(paired.frames[0]!.width, 640);
    assert.equal(paired.frames[0]!.height, 360);

    // Turn camera off: the track stops, Main's lease is revoked and no stale frame is sent.
    await act(async () => q('[data-testid="voice-camera-toggle"]')!.click());
    assert.equal(lastTrack?.stopped, true);
    assert.deepEqual(calls.cameraStops, [voiceId]);
    assert.equal(q('[data-testid="voice-camera-preview"]'), null);
    assert.equal(q('[data-testid="voice-conversation-panel"]')?.getAttribute("data-voice-camera"), "off");
    await act(async () => emit(utterance("After the camera is off")));
    assert.deepEqual(sends.at(-1), { text: "After the camera is off", frames: [] });
  } finally {
    await act(async () => root.unmount());
  }
});

test("a denied camera keeps voice listening, explains why and sends words without images", async () => {
  sends.length = 0;
  getUserMediaCalls = 0;
  const { platform, calls, emit } = makePlatform({
    ok: false,
    code: "permission_denied",
    message: "Camera access is denied. Enable it in System Settings.",
  });
  const root = await renderStarted(platform);
  try {
    await act(async () => q('[data-testid="voice-camera-toggle"]')!.click());
    assert.deepEqual(calls.cameraStarts, [voiceId]);
    assert.equal(getUserMediaCalls, 0, "the renderer never opens the camera without Main's lease");
    assert.equal(q('[data-testid="voice-conversation-panel"]')?.getAttribute("data-voice-phase"), "listening");
    assert.match(q('[data-testid="voice-camera-message"]')?.textContent ?? "", /denied/u);
    // A later explicit attempt is still possible.
    assert.equal(q('[data-testid="voice-camera-toggle"]')?.getAttribute("data-voice-camera-action"), "start");
    await act(async () => emit(utterance("Still heard")));
    assert.deepEqual(sends.at(-1), { text: "Still heard", frames: [] });
  } finally {
    await act(async () => root.unmount());
  }
});

test("stopping voice mode also stops the camera and revokes the lease", async () => {
  sends.length = 0;
  const { platform, calls } = makePlatform({ ok: true });
  const root = await renderStarted(platform);
  try {
    await act(async () => q('[data-testid="voice-camera-toggle"]')!.click());
    assert.equal(q('[data-testid="voice-conversation-panel"]')?.getAttribute("data-voice-camera"), "active");
    const track = lastTrack;
    await act(async () => q('[data-testid="voice-conversation-stop"]')!.click());
    assert.deepEqual(calls.voiceStops, [voiceId]);
    assert.equal(track?.stopped, true);
    assert.deepEqual(calls.cameraStops, [voiceId]);
    assert.equal(q('[data-testid="voice-camera-preview"]'), null);
  } finally {
    await act(async () => root.unmount());
  }
});
