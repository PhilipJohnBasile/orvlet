// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/audio-input-formats.row1759.test.ts
// Row 1759 (specs/orvlet-engine-audio-input.md, "Audio formats and tool audio"): WAV, MP3, M4A and FLAC
// attach as audio (M4A and FLAC converted to WAV), Read on an audio file returns audio, and a model
// without audio input gets a clear refusal.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { afterEach } from "node:test";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { resolveTurnAttachments } from "../src/runtime/helpers/attachments.ts";
import { setAudioTranscoderForTests, transcodeAudioFileToWav } from "../src/runtime/helpers/audio-transcode.ts";
import { projectMessagesForInputFormat } from "../src/runtime/helpers/media-capability.ts";
import { formatReadModelContent } from "../src/tool/handlers/read-output.ts";
import { isReadableAudioPath, readAudioFile } from "../src/tool/handlers/read-audio.ts";
import type { ToolExecutionContext } from "../src/tool/types.ts";

const WAV = new Uint8Array(Buffer.from("RIFF$\u0000\u0000\u0000WAVEfmt "));
afterEach(() => setAudioTranscoderForTests(undefined));

const format = (supportsAudio: boolean) => ({ supportsText: true, supportsImage: true, supportsVideo: true, supportsPdf: true, supportsAudio });

test("an M4A and a FLAC attachment are converted to WAV audio blocks; a failed conversion keeps the path note", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-audio-formats-"));
  try {
    await writeFile(join(dir, "memo.m4a"), "m4a-bytes");
    await writeFile(join(dir, "take.flac"), "flac-bytes");
    await writeFile(join(dir, "bad.ogg"), "ogg-bytes");
    const seen: string[] = [];
    setAudioTranscoderForTests(async ({ path }) => {
      seen.push(path);
      return WAV;
    });
    const resolved = await resolveTurnAttachments(
      [
        { type: "audio", path: join(dir, "memo.m4a"), mimeType: "audio/mp4" },
        { type: "audio", path: join(dir, "take.flac"), mimeType: "audio/flac" },
        { type: "audio", path: join(dir, "bad.ogg"), mimeType: "audio/ogg" },
        { type: "audio", content: `data:audio/flac;base64,${Buffer.from("flac").toString("base64")}`, filename: "inline.flac" },
      ],
      { fileSystemPort: new NodeFileSystemAdapter(), traceContext: {} as never, workingDirectory: dir },
    );
    const [m4a, flac, ogg, inline] = resolved.map((entry) => entry.contentBlock);
    assert.equal(m4a?.type === "file" && m4a.mediaType, "audio/wav");
    assert.equal(m4a?.type === "file" && m4a.name, "memo.m4a");
    assert.ok(m4a?.type === "file" && m4a.dataUrl?.startsWith("data:audio/wav;base64,UklGR"));
    assert.equal(flac?.type === "file" && flac.mediaType, "audio/wav");
    assert.equal(inline?.type === "file" && inline.mediaType, "audio/wav");
    assert.equal(ogg?.type, "text");
    assert.match(ogg?.type === "text" ? ogg.text : "", /only WAV, MP3, M4A and FLAC audio can be sent to a model/u);
    assert.equal(seen.length, 3, "two files and the inline FLAC were converted; the OGG was not tried");

    setAudioTranscoderForTests(async () => undefined);
    const failed = await resolveTurnAttachments([{ type: "audio", path: join(dir, "memo.m4a") }], {
      fileSystemPort: new NodeFileSystemAdapter(),
      traceContext: {} as never,
      workingDirectory: dir,
    });
    assert.equal(failed[0]?.contentBlock?.type, "text");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Read on audio files returns an audio block for WAV, MP3 and converted M4A or FLAC", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-read-audio-"));
  try {
    for (const [name, bytes] of [["a.wav", WAV], ["b.mp3", new Uint8Array(Buffer.from("ID3\u0004"))], ["c.m4a", new Uint8Array([1, 2, 3])], ["d.flac", new Uint8Array([4, 5, 6])]] as const) {
      await writeFile(join(dir, name), bytes);
    }
    setAudioTranscoderForTests(async () => WAV);
    const context = { fileSystemPort: new NodeFileSystemAdapter(), abortSignal: new AbortController().signal } as unknown as ToolExecutionContext;
    assert.equal(isReadableAudioPath("x/song.FLAC"), true);
    assert.equal(isReadableAudioPath("x/notes.txt"), false);
    const wav = await readAudioFile(join(dir, "a.wav"), context);
    const mp3 = await readAudioFile(join(dir, "b.mp3"), context);
    const m4a = await readAudioFile(join(dir, "c.m4a"), context);
    const flac = await readAudioFile(join(dir, "d.flac"), context);
    assert.deepEqual([wav.mimeType, mp3.mimeType, m4a.mimeType, flac.mimeType], ["audio/wav", "audio/mpeg", "audio/wav", "audio/wav"]);
    assert.deepEqual([m4a.convertedFrom, flac.convertedFrom, wav.convertedFrom], ["m4a", "flac", undefined]);
    const blocks = formatReadModelContent(m4a);
    assert.ok(Array.isArray(blocks));
    const block = blocks[0]!;
    assert.equal(block.type === "file" && block.mediaType, "audio/wav");

    // A model without audio input gets the refusal note instead of the audio.
    const messages = [{ role: "tool" as const, toolCallId: "t1", content: blocks }];
    const refused = projectMessagesForInputFormat(messages as never, format(false));
    const text = JSON.stringify(refused.messages);
    assert.equal(text.includes("data:audio"), false);
    assert.match(text, /does not support audio input/u);
    assert.ok(JSON.stringify(projectMessagesForInputFormat(messages as never, format(true)).messages).includes("data:audio/wav"));

    setAudioTranscoderForTests(async () => undefined);
    await assert.rejects(readAudioFile(join(dir, "c.m4a"), context), /could not be converted/u);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the system converter reports unavailable for a file it cannot decode instead of throwing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-audio-bad-"));
  try {
    await writeFile(join(dir, "junk.m4a"), "not audio");
    assert.equal(await transcodeAudioFileToWav(join(dir, "junk.m4a")), undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the system converter turns real M4A and FLAC files into RIFF WAV", { skip: process.platform !== "darwin" }, async () => {
  const { execFileSync } = await import("node:child_process");
  const dir = await mkdtemp(join(tmpdir(), "orvlet-audio-real-"));
  try {
    execFileSync("/usr/bin/say", ["-o", join(dir, "speech.aiff"), "hello from the audio test"]);
    execFileSync("/usr/bin/afconvert", ["-f", "m4af", "-d", "aac", join(dir, "speech.aiff"), join(dir, "speech.m4a")]);
    execFileSync("/usr/bin/afconvert", ["-f", "flac", "-d", "flac", join(dir, "speech.aiff"), join(dir, "speech.flac")]);
    for (const name of ["speech.m4a", "speech.flac"]) {
      const wav = await transcodeAudioFileToWav(join(dir, name));
      assert.ok(wav && wav.length > 1000, `${name} converted`);
      assert.equal(Buffer.from(wav!.slice(0, 4)).toString("latin1"), "RIFF");
      assert.equal(Buffer.from(wav!.slice(8, 12)).toString("latin1"), "WAVE");
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
