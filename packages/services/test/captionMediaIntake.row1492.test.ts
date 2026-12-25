// Run with: pnpm exec tsx --test packages/services/test/captionMediaIntake.row1492.test.ts
// Caption media intake (specs/timed-translated-captions.md, "Media intake", row 1492): a WAV is read
// as is; an MP4 and a MOV with AAC audio, generated here with this Mac's own ffmpeg, are converted
// to 16 kHz mono PCM WAV through ffmpeg and through macOS afconvert; a video without audio and a
// text file are refused. Skips the conversion cases (with the reason) where a tool is absent.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { encodePcm16Wav, parsePcm16Wav, pcmDurationMs } from "@orvlet/shared/dubbing-project";
import { locateCaptionIntakeTools, prepareCaptionMedia } from "../src/captions/captionMediaIntake.js";
import { TimedCaptionsError } from "../src/captions/timedCaptionsService.js";

const exec = promisify(execFile);

async function folder(t: test.TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-caption-intake-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("a WAV passes through unchanged with its hash", async (t) => {
  const dir = await folder(t);
  const wav = encodePcm16Wav({ sampleRate: 16_000, channels: [new Float32Array(16_000).fill(0.1)] });
  await writeFile(join(dir, "clip.wav"), wav);
  const media = await prepareCaptionMedia(join(dir, "clip.wav"), { tools: { ffmpeg: null, afconvert: null } });
  assert.equal(media.intake, "wav");
  assert.deepEqual(Buffer.from(media.wav), Buffer.from(wav));
  assert.equal(media.original.bytes, wav.length);
  assert.match(media.original.sha256, /^[0-9a-f]{64}$/u);
});

test("a non-WAV file without a tool, a text file and a missing file are refused", async (t) => {
  const dir = await folder(t);
  await writeFile(join(dir, "notes.txt"), "not media");
  await assert.rejects(prepareCaptionMedia(join(dir, "notes.txt"), { tools: { ffmpeg: null, afconvert: null } }), (error: unknown) => error instanceof TimedCaptionsError && error.code === "invalid_media");
  await assert.rejects(prepareCaptionMedia(join(dir, "missing.mp4")), /does not exist/u);
  const tools = await locateCaptionIntakeTools();
  if (tools.ffmpeg || tools.afconvert) {
    await assert.rejects(prepareCaptionMedia(join(dir, "notes.txt"), { tools }), /could not be extracted/u);
  }
});

test("MP4 and MOV video with AAC audio convert through ffmpeg and afconvert", async (t) => {
  const tools = await locateCaptionIntakeTools();
  if (!tools.ffmpeg) {
    t.skip("ffmpeg is not installed on this machine; the video fixtures cannot be generated");
    return;
  }
  const dir = await folder(t);
  const mp4 = join(dir, "clip.mp4");
  const mov = join(dir, "clip.mov");
  const silent = join(dir, "silent.mp4");
  // Two seconds of a 440 Hz tone (48 kHz stereo AAC) under a blue video track.
  await exec(tools.ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=blue:s=160x120:d=2", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=2", "-ac", "2", "-shortest", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", mp4]);
  await exec(tools.ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-i", mp4, "-c", "copy", mov]);
  await exec(tools.ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=red:s=160x120:d=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", silent]);

  const cases: Array<{ file: string; tools: { ffmpeg: string | null; afconvert: string | null }; intake: string }> = [
    { file: mp4, tools: { ffmpeg: tools.ffmpeg, afconvert: null }, intake: "ffmpeg" },
    { file: mov, tools: { ffmpeg: tools.ffmpeg, afconvert: null }, intake: "ffmpeg" },
  ];
  if (tools.afconvert) {
    cases.push({ file: mp4, tools: { ffmpeg: null, afconvert: tools.afconvert }, intake: "afconvert" });
    cases.push({ file: mov, tools: { ffmpeg: null, afconvert: tools.afconvert }, intake: "afconvert" });
  }
  for (const entry of cases) {
    const media = await prepareCaptionMedia(entry.file, { tools: entry.tools });
    assert.equal(media.intake, entry.intake, `${entry.file} through ${entry.intake}`);
    const pcm = parsePcm16Wav(media.wav);
    assert.equal(pcm.sampleRate, 16_000);
    assert.equal(pcm.channels.length, 1);
    const ms = pcmDurationMs(pcm);
    assert.ok(Math.abs(ms - 2_000) < 120, `${entry.intake} kept the duration (${ms} ms)`);
    const peak = pcm.channels[0]!.reduce((max, sample) => Math.max(max, Math.abs(sample)), 0);
    assert.ok(peak > 0.05, `${entry.intake} kept the audio (peak ${peak})`);
  }
  await assert.rejects(prepareCaptionMedia(silent, { tools }), /could not be extracted/u, "a video without audio is refused");
  await assert.rejects(
    prepareCaptionMedia(mp4, { tools, signal: AbortSignal.abort() }),
    (error: unknown) => error instanceof DOMException && error.name === "AbortError",
    "a cancelled conversion stops",
  );
});
