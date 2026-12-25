// Run with: pnpm exec tsx --test tests/webm-duration.test.ts
// WebM duration for browser recordings (specs/browser-use.md, "Video recording status"):
// Chromium's MediaRecorder writes a live WebM without a Duration; after a recording stops, the
// measured length is added to the Segment Info. Checked on a byte-exact live-style WebM header (and,
// when ffprobe is installed, by ffprobe on a real WebM made from it with ffmpeg).
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { withWebmDuration, writeWebmDuration } from "../packages/desktop/src/main/browserView/webmDuration.ts";

const exec = promisify(execFile);

function liveWebm(): Uint8Array {
  const ebmlHeader = [0x1a, 0x45, 0xdf, 0xa3, 0x84, 0x42, 0x86, 0x81, 0x01]; // EBMLVersion 1
  const segment = [0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]; // unknown size
  const timecodeScale = [0x2a, 0xd7, 0xb1, 0x83, 0x0f, 0x42, 0x40]; // 1,000,000 ns
  const muxingApp = [0x4d, 0x80, 0x84, 0x43, 0x68, 0x72, 0x6f]; // "Chro"
  const info = [0x15, 0x49, 0xa9, 0x66, 0x80 | (timecodeScale.length + muxingApp.length), ...timecodeScale, ...muxingApp];
  const tracks = [0x16, 0x54, 0xae, 0x6b, 0x80];
  return Uint8Array.from([...ebmlHeader, ...segment, ...info, ...tracks]);
}

function readDuration(bytes: Uint8Array): number | null {
  for (let index = 0; index + 11 <= bytes.length; index += 1) {
    if (bytes[index] === 0x44 && bytes[index + 1] === 0x89 && bytes[index + 2] === 0x88) {
      return new DataView(bytes.buffer, bytes.byteOffset + index + 3, 8).getFloat64(0);
    }
  }
  return null;
}

test("the measured duration is added to a live WebM's Segment Info", () => {
  const input = liveWebm();
  const output = withWebmDuration(input, 4_250);
  assert.ok(output, "the live WebM is recognized");
  assert.equal(readDuration(output), 4_250, "Duration in milliseconds at the default TimecodeScale");
  assert.equal(output.length, input.length + 11 + 7, "Duration element added and Info size widened to 8 bytes");
  // The rest of the file is unchanged, after the grown Info.
  assert.deepEqual([...output.subarray(output.length - 5)], [0x16, 0x54, 0xae, 0x6b, 0x80]);
  // A file that already has a Duration, or is not a WebM, is left alone.
  assert.equal(withWebmDuration(output, 1_000), null);
  assert.equal(withWebmDuration(Uint8Array.from([1, 2, 3]), 1_000), null);
  assert.equal(withWebmDuration(input, 0), null);
});

test("a real WebM without a duration gets one that ffprobe reads", { skip: process.platform !== "darwin" }, async (t) => {
  try {
    await exec("ffmpeg", ["-version"]);
  } catch {
    t.skip("ffmpeg is not installed");
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), "orvlet-webm-"));
  try {
    const file = join(dir, "clip.webm");
    // A live (unseekable) WebM, as MediaRecorder writes: no cues, no duration.
    await exec("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc=size=64x48:rate=10", "-t", "2", "-c:v", "libvpx", "-live", "1", "-f", "webm", "-cluster_time_limit", "1000", file]);
    const before = JSON.parse((await exec("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "json", file])).stdout);
    if (before.format?.duration !== undefined) {
      // This ffmpeg wrote a duration anyway; the byte test above covers the live case.
      assert.equal(await writeWebmDuration(file, 2_000), false);
      return;
    }
    assert.equal(await writeWebmDuration(file, 2_000), true);
    const after = JSON.parse((await exec("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "json", file])).stdout);
    assert.equal(Number(after.format.duration), 2);
    assert.ok((await readFile(file)).length > 100);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("malformed or oversized WebMs are left as recorded", async () => {
  const good = liveWebm();
  // Info declares more bytes than the file has.
  const infoTooLong = Uint8Array.from(good);
  infoTooLong[9 + 12 + 4] = 0x80 | 0x7f;
  assert.equal(withWebmDuration(infoTooLong, 1_000), null, "an element running past the file");
  // A TimecodeScale field wider than 8 bytes.
  const wideScale = [0x2a, 0xd7, 0xb1, 0x89, 0, 0, 0, 0, 0, 0, 0x0f, 0x42, 0x40];
  const info = [0x15, 0x49, 0xa9, 0x66, 0x80 | wideScale.length, ...wideScale];
  const wide = Uint8Array.from([...good.subarray(0, 21), ...info]);
  assert.equal(withWebmDuration(wide, 1_000), null, "a TimecodeScale over 8 bytes");
  // A field running past its parent Info.
  const overParent = [0x15, 0x49, 0xa9, 0x66, 0x80 | 4, 0x2a, 0xd7, 0xb1, 0x83, 0x0f, 0x42, 0x40];
  assert.equal(withWebmDuration(Uint8Array.from([...good.subarray(0, 21), ...overParent]), 1_000), null, "a field past its parent");
  // A known Segment size larger than the file.
  const segmentTooLong = Uint8Array.from(good);
  segmentTooLong.set([0x01, 0, 0, 0, 0, 0, 0x10, 0], 9 + 4);
  assert.equal(withWebmDuration(segmentTooLong, 1_000), null, "a Segment past the file");

  const dir = await mkdtemp(join(tmpdir(), "orvlet-webm-bounds-"));
  try {
    const path = join(dir, "big.webm");
    await writeFile(path, good);
    assert.equal(await writeWebmDuration(path, 1_000, 8), false, "a file over the size cap is not read");
    assert.deepEqual(new Uint8Array(await readFile(path)), good);
    assert.equal(await writeWebmDuration(path, 1_000), true);
    assert.deepEqual(await readdir(dir), ["big.webm"], "written through a temporary name, nothing left beside it");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
