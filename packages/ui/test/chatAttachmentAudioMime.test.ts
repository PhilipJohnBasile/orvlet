// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/chatAttachmentAudioMime.test.ts
// Audio attachments need an audio MIME type so the runtime routes them as `input_audio`
// (specs/orvlet-engine-audio-input.md, "Desktop chat attachments").
import assert from "node:assert/strict";
import test from "node:test";
import { inferAttachmentMimeType } from "../src/lib/chatAttachmentMetadata.js";

test("audio file extensions infer audio MIME types", () => {
  assert.equal(inferAttachmentMimeType("question.wav"), "audio/wav");
  assert.equal(inferAttachmentMimeType("Clip.MP3"), "audio/mpeg");
  assert.equal(inferAttachmentMimeType("memo.m4a"), "audio/mp4");
  assert.equal(inferAttachmentMimeType("take.flac"), "audio/flac");
  assert.equal(inferAttachmentMimeType("take.ogg"), "audio/ogg");
  assert.equal(inferAttachmentMimeType("blob.bin"), "application/octet-stream");
});
