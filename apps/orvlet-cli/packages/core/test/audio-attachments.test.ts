// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/audio-attachments.test.ts
// Audio attachment resolution and gating (specs/orvlet-engine-audio-input.md, "Desktop chat
// attachments"): WAV and MP3 become audio file blocks, other formats keep the path note, and a model
// without audio input gets the note instead of the audio.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  getUnsupportedModelInputMediaKind,
  isProviderVisibleAudioModelInputBlock,
  isProviderVisibleModelInputMediaBlock,
} from "../../contracts/src/model/media-policy.ts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { resolveTurnAttachments } from "../src/runtime/helpers/attachments.ts";
import { inferAudioMimeFromPath, isAudioAttachment, normalizeAudioMime } from "../src/runtime/helpers/attachment-audio.ts";
import { projectMessagesForInputFormat } from "../src/runtime/helpers/media-capability.ts";

const format = (supportsAudio: boolean) => ({
  supportsText: true,
  supportsImage: true,
  supportsVideo: true,
  supportsPdf: true,
  supportsAudio,
});

test("audio types are normalized to what input_audio carries", () => {
  assert.equal(normalizeAudioMime("audio/x-wav"), "audio/wav");
  assert.equal(normalizeAudioMime("audio/mp3; codecs=mp3"), "audio/mpeg");
  assert.equal(normalizeAudioMime("audio/mp4"), undefined);
  assert.equal(inferAudioMimeFromPath("/a/Talk.WAV"), "audio/wav");
  assert.equal(inferAudioMimeFromPath("/a/talk.m4a"), undefined);
  assert.equal(isAudioAttachment("audio/ogg", undefined), true);
  assert.equal(isAudioAttachment(undefined, "/a/b.mp3"), true);
  assert.equal(isAudioAttachment("text/plain", "/a/b.txt"), false);
});

test("WAV and MP3 attachments become audio file blocks; other audio keeps the path note", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-audio-attachments-"));
  try {
    await writeFile(join(dir, "a.wav"), Buffer.from("RIFF0000WAVEfmt "));
    await writeFile(join(dir, "b.mp3"), Buffer.from("ID3\u0004\u0000"));
    await writeFile(join(dir, "c.m4a"), Buffer.from("....ftypM4A "));
    await writeFile(join(dir, "empty.wav"), Buffer.alloc(0));
    const resolved = await resolveTurnAttachments(
      [
        { type: "audio", path: join(dir, "a.wav"), mimeType: "audio/wav" },
        { type: "audio", path: join(dir, "b.mp3") },
        { type: "audio", path: join(dir, "c.m4a"), mimeType: "audio/mp4" },
        { type: "audio", path: join(dir, "empty.wav") },
        { type: "audio", content: `data:audio/x-wav;base64,${Buffer.from("RIFF").toString("base64")}`, filename: "inline.wav" },
      ],
      { fileSystemPort: new NodeFileSystemAdapter(), traceContext: {} as never, workingDirectory: dir },
    );
    const [wav, mp3, m4a, empty, inline] = resolved.map((entry) => entry.contentBlock);
    assert.equal(wav?.type === "file" && wav.mediaType, "audio/wav");
    assert.ok(wav?.type === "file" && wav.dataUrl?.startsWith("data:audio/wav;base64,UklGRj"));
    assert.equal(mp3?.type === "file" && mp3.mediaType, "audio/mpeg");
    assert.equal(m4a?.type, "text");
    assert.match(m4a?.type === "text" ? m4a.text : "", /only WAV, MP3, M4A and FLAC audio can be sent to a model/u);
    assert.notEqual(empty?.type, "file");
    assert.equal(inline?.type === "file" && inline.mediaType, "audio/wav");
    assert.ok(wav && isProviderVisibleAudioModelInputBlock(wav) && isProviderVisibleModelInputMediaBlock(wav));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a model without audio input gets the note instead of the audio block", () => {
  const block = { type: "file" as const, mediaType: "audio/wav", name: "q.wav", dataUrl: "data:audio/wav;base64,UklGRg==" };
  assert.equal(getUnsupportedModelInputMediaKind(block, format(false)), "audio input");
  assert.equal(getUnsupportedModelInputMediaKind(block, format(true)), undefined);
  const messages = [{ role: "user" as const, content: [{ type: "text" as const, text: "Hi" }, block] }];
  const withoutAudio = projectMessagesForInputFormat(messages, format(false));
  const text = JSON.stringify(withoutAudio.messages);
  assert.equal(text.includes("data:audio"), false);
  assert.match(text, /does not support audio input/u);
  const withAudio = projectMessagesForInputFormat(messages, format(true));
  assert.ok(JSON.stringify(withAudio.messages).includes("data:audio/wav"));
});
