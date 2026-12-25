// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/voiceCameraCaptureSessionV153Row1216.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  startVoiceCameraCapture,
  VOICE_CAMERA_CAPTURE_INTERVAL_MS,
  type VoiceCameraCaptureDependencies,
} from "../src/lib/voiceCameraCaptureSessionV153Row1216.js";

function harness(options: { playError?: Error; playHangs?: boolean } = {}) {
  let now = 1_000;
  let sample: (() => void) | undefined;
  let stoppedTracks = 0;
  let pausedVideos = 0;
  let cleared = 0;
  let canvases = 0;
  let failEncoding = false;
  const dimensions: Array<[number, number]> = [];
  const stream = {
    getTracks: () => [{ stop: () => (stoppedTracks += 1) }],
  } as unknown as MediaStream;
  const dependencies: VoiceCameraCaptureDependencies = {
    getUserMedia: async () => stream,
    createVideo: () =>
      ({
        muted: false,
        playsInline: false,
        readyState: 2,
        videoWidth: 1_920,
        videoHeight: 1_080,
        srcObject: null,
        play: async () => {
          if (options.playError) throw options.playError;
          if (options.playHangs) await new Promise(() => undefined);
        },
        pause: () => (pausedVideos += 1),
      }) as unknown as HTMLVideoElement,
    createCanvas: () => {
      canvases += 1;
      const canvas = {
        width: 0,
        height: 0,
        getContext: () => ({ drawImage: () => dimensions.push([canvas.width, canvas.height]) }),
        toDataURL: () => {
          if (failEncoding) throw new Error("encode failed");
          return `data:image/jpeg;base64,${Buffer.from(`frame-${canvases}`).toString("base64")}`;
        },
      } as unknown as HTMLCanvasElement;
      return canvas;
    },
    setInterval: (callback) => {
      sample = callback;
      return 1 as unknown as ReturnType<typeof setInterval>;
    },
    clearInterval: () => (cleared += 1),
    setTimeout: (callback: () => void) => {
      if (options.playHangs) queueMicrotask(callback);
      return 0;
    },
    now: () => now,
  };
  return {
    dependencies,
    stream,
    advance: (milliseconds: number) => {
      now += milliseconds;
      sample?.();
    },
    failEncoding: () => {
      failEncoding = true;
    },
    stats: () => ({ stoppedTracks, pausedVideos, cleared, canvases, dimensions }),
  };
}

test("camera capture samples resized JPEGs and keeps only a bounded recent window", async () => {
  const fake = harness();
  const camera = await startVoiceCameraCapture(fake.dependencies);
  assert.equal(camera.stream, fake.stream);
  assert.deepEqual(fake.stats().dimensions, [[640, 360]], "frames are resized before encoding");
  assert.equal(camera.readFrames().length, 1);
  for (let index = 0; index < 4; index += 1) fake.advance(VOICE_CAMERA_CAPTURE_INTERVAL_MS);
  assert.deepEqual(
    camera.readFrames().map((frame) => frame.capturedAt),
    [3_000, 4_000, 5_000],
  );
  assert.deepEqual(
    fake.stats().dimensions,
    Array.from({ length: 5 }, () => [640, 360]),
  );
});

test("stopping capture stops tracks, clears pixels, and makes interval callbacks inert", async () => {
  const fake = harness();
  const camera = await startVoiceCameraCapture(fake.dependencies);
  assert.equal(camera.readFrames().length, 1);
  camera.stop();
  fake.advance(VOICE_CAMERA_CAPTURE_INTERVAL_MS);
  camera.stop();
  assert.deepEqual(camera.readFrames(), []);
  assert.deepEqual(fake.stats(), {
    stoppedTracks: 1,
    pausedVideos: 1,
    cleared: 1,
    canvases: 1,
    dimensions: [[640, 360]],
  });
});

test("a failed camera playback releases the granted media stream", async () => {
  const fake = harness({ playError: new Error("Playback refused.") });
  await assert.rejects(startVoiceCameraCapture(fake.dependencies), /Playback refused/u);
  assert.equal(fake.stats().stoppedTracks, 1);
  assert.equal(fake.stats().pausedVideos, 1);
});

test("a frame encoding failure stops capture and reports the camera failure to its owner", async () => {
  const fake = harness();
  let errors = 0;
  const camera = await startVoiceCameraCapture(fake.dependencies, () => (errors += 1));
  fake.failEncoding();
  fake.advance(VOICE_CAMERA_CAPTURE_INTERVAL_MS);
  assert.equal(errors, 1);
  assert.deepEqual(camera.readFrames(), []);
  assert.equal(fake.stats().stoppedTracks, 1);
  assert.equal(fake.stats().cleared, 1);
});

test("a live track that never delivers a picture fails the start and releases the stream", async () => {
  const camera = harness({ playHangs: true });
  await assert.rejects(startVoiceCameraCapture(camera.dependencies), /delivered no picture/u);
  assert.equal(camera.stats().stoppedTracks, 1);
});
