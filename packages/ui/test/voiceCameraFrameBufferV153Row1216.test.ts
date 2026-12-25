// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/voiceCameraFrameBufferV153Row1216.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  clearVoiceCameraFrames,
  createVoiceCameraFrameBuffer,
  pushVoiceCameraFrame,
  readVoiceCameraFrames,
  VOICE_CAMERA_FRAME_BUFFER_CAPACITY,
  VOICE_CAMERA_FRAME_MAX_BASE64_CHARS,
  VOICE_CAMERA_FRAME_MAX_BYTES,
  VOICE_CAMERA_FRAME_MIN_INTERVAL_MS,
  type VoiceCameraFrame,
} from "../src/lib/voiceCameraFrameBufferV153Row1216.js";

function frame(capturedAt: number, dataBase64 = "SGVsbG8="): VoiceCameraFrame {
  return { mimeType: "image/jpeg", dataBase64, width: 640, height: 360, capturedAt };
}

test("the frame buffer admits samples no faster than the configured interval", () => {
  const buffer = createVoiceCameraFrameBuffer();
  assert.equal(pushVoiceCameraFrame(buffer, frame(1_000)), true);
  assert.equal(
    pushVoiceCameraFrame(buffer, frame(1_000 + VOICE_CAMERA_FRAME_MIN_INTERVAL_MS - 1)),
    false,
  );
  assert.equal(
    pushVoiceCameraFrame(buffer, frame(1_000 + VOICE_CAMERA_FRAME_MIN_INTERVAL_MS)),
    true,
  );
  assert.deepEqual(
    readVoiceCameraFrames(buffer).map((item) => item.capturedAt),
    [1_000, 1_750],
  );
});

test("only the most recent three admitted frames are kept", () => {
  const buffer = createVoiceCameraFrameBuffer();
  for (let index = 0; index < VOICE_CAMERA_FRAME_BUFFER_CAPACITY + 2; index += 1) {
    assert.equal(
      pushVoiceCameraFrame(
        buffer,
        frame(1_000 + index * 1_000, `A${String.fromCharCode(65 + index)}==`),
      ),
      true,
    );
  }
  assert.deepEqual(
    readVoiceCameraFrames(buffer).map((item) => item.capturedAt),
    [3_000, 4_000, 5_000],
  );
  assert.deepEqual(
    readVoiceCameraFrames(buffer).map((item) => item.dataBase64),
    ["AC==", "AD==", "AE=="],
  );
});

test("invalid, oversized and out-of-bounds frames never enter the buffer", () => {
  const buffer = createVoiceCameraFrameBuffer();
  assert.equal(
    pushVoiceCameraFrame(buffer, { ...frame(1_000), mimeType: "image/png" } as VoiceCameraFrame),
    false,
  );
  assert.equal(pushVoiceCameraFrame(buffer, { ...frame(1_000), dataBase64: "not base64" }), false);
  assert.equal(pushVoiceCameraFrame(buffer, { ...frame(1_000), width: 641 }), false);
  assert.equal(pushVoiceCameraFrame(buffer, { ...frame(1_000), height: 641 }), false);
  assert.equal(pushVoiceCameraFrame(buffer, { ...frame(1_000), capturedAt: -1 }), false);
  assert.equal(
    pushVoiceCameraFrame(buffer, {
      ...frame(1_000),
      dataBase64: "A".repeat(VOICE_CAMERA_FRAME_MAX_BASE64_CHARS + 4),
    }),
    false,
  );
  const overByteLimit = Buffer.alloc(VOICE_CAMERA_FRAME_MAX_BYTES + 1).toString("base64");
  assert.equal(pushVoiceCameraFrame(buffer, frame(1_000, overByteLimit)), false);
  assert.deepEqual(readVoiceCameraFrames(buffer), []);
});

test("frame snapshots are detached and clearing releases the retained frame data", () => {
  const buffer = createVoiceCameraFrameBuffer();
  assert.equal(pushVoiceCameraFrame(buffer, frame(1_000)), true);
  const snapshot = readVoiceCameraFrames(buffer);
  (snapshot as VoiceCameraFrame[]).pop();
  assert.equal(readVoiceCameraFrames(buffer).length, 1);
  clearVoiceCameraFrames(buffer);
  assert.deepEqual(readVoiceCameraFrames(buffer), []);
  assert.equal(
    pushVoiceCameraFrame(buffer, frame(500)),
    true,
    "a new camera lease has a fresh sampling window",
  );
});
