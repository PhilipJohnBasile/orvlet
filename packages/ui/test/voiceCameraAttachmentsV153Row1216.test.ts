// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/voiceCameraAttachmentsV153Row1216.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { prepareVoiceCameraAttachments } from "../src/lib/voiceCameraAttachmentsV153Row1216.js";
import {
  createVoiceCameraFrameBuffer,
  pushVoiceCameraFrame,
  readVoiceCameraFrames,
} from "../src/lib/voiceCameraFrameBufferV153Row1216.js";

function frames() {
  const buffer = createVoiceCameraFrameBuffer();
  pushVoiceCameraFrame(buffer, {
    mimeType: "image/jpeg",
    dataBase64: "SGVsbG8=",
    width: 640,
    height: 360,
    capturedAt: 1_000,
  });
  pushVoiceCameraFrame(buffer, {
    mimeType: "image/jpeg",
    dataBase64: "V29ybGQ=",
    width: 640,
    height: 360,
    capturedAt: 2_000,
  });
  return readVoiceCameraFrames(buffer);
}

test("no camera frames means no attachment upload", async () => {
  let uploads = 0;
  const result = await prepareVoiceCameraAttachments({
    frames: [],
    upload: async () => {
      uploads += 1;
      return null;
    },
  });
  assert.deepEqual(result, { kind: "none" });
  assert.equal(uploads, 0);
});

test("recent frames become ordinary image attachments for the current utterance", async () => {
  const uploads: Array<{
    fileName: string;
    mimeType: string;
    dataBase64: string;
    sizeBytes: number;
  }> = [];
  const result = await prepareVoiceCameraAttachments({
    frames: frames(),
    upload: async (image) => {
      uploads.push(image);
      return {
        ref: `camera_${uploads.length}`,
        fileName: image.fileName,
        mime: image.mimeType,
        bytes: image.sizeBytes,
      };
    },
  });
  assert.deepEqual(result, {
    kind: "attached",
    attachments: [
      { ref: "camera_1", fileName: "Voice camera 1.jpg", mime: "image/jpeg", bytes: 5 },
      { ref: "camera_2", fileName: "Voice camera 2.jpg", mime: "image/jpeg", bytes: 5 },
    ],
  });
  assert.deepEqual(
    uploads.map((image) => image.dataBase64),
    ["SGVsbG8=", "V29ybGQ="],
  );
});

test("upload failure skips the whole camera context but returns a text-sendable failure", async () => {
  let uploads = 0;
  const result = await prepareVoiceCameraAttachments({
    frames: frames(),
    upload: async () => {
      uploads += 1;
      if (uploads === 2) throw new Error("The attachment store is full.");
      return { ref: "camera_1", fileName: "first.jpg", mime: "image/jpeg", bytes: 5 };
    },
  });
  assert.deepEqual(result, {
    kind: "failed",
    message: "Camera context was not attached: The attachment store is full.",
  });
  assert.equal(uploads, 2);
});
