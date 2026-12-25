// Screen region as visual context (specs/appshots.md, "Capture a screen region", row 1844).
// Run: pnpm exec tsx --test tests/screen-region-capture-row1844.test.ts
import assert from "node:assert/strict";
import { access, readdir, writeFile } from "node:fs/promises";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  createScreenRegionCapture,
  SCREENCAPTURE_PATH,
  SCREEN_REGION_MAX_BYTES,
  type ScreenRegionRunner,
} from "../packages/desktop/src/main/appshots/screenRegionCapture.ts";
import { describeScreenRegionFailure, screenRegionFileName } from "../packages/shared/src/screenRegion.ts";
import { composerAttachmentShowsThumbnail } from "../packages/ui/src/lib/attachmentChipLabels.ts";
import { screenRegionAttachment } from "../packages/ui/src/lib/screenRegionAttach.ts";

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");

async function scratch(): Promise<string> {
  return mkdtemp(join(tmpdir(), "orvlet-region-test-"));
}

function runnerWriting(bytes: Buffer | null, calls: string[][] = [], code: number | null = 0): ScreenRegionRunner {
  return {
    async run(command, args) {
      assert.equal(command, SCREENCAPTURE_PATH);
      calls.push(args);
      if (bytes) await writeFile(args[args.length - 1]!, bytes);
      return { code };
    },
  };
}

test("the selection runs macOS's region selection and returns the PNG, leaving nothing on disk", async () => {
  const root = await scratch();
  try {
    const calls: string[][] = [];
    const capture = createScreenRegionCapture({
      platform: "darwin",
      screenAccessStatus: () => "granted",
      runner: runnerWriting(PNG, calls),
      tempRoot: root,
      now: () => Date.parse("2026-10-24T14:03:09"),
    });
    const result = await capture();
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.mimeType, "image/png");
    assert.deepEqual(Buffer.from(result.data, "base64"), PNG);
    assert.equal(result.fileName, "Screen region 2026-10-24 14.03.09.png");
    assert.deepEqual(calls[0]!.slice(0, 4), ["-i", "-s", "-x", "-t"], "interactive selection only; no window mode");
    assert.deepEqual(await readdir(root), [], "the temporary capture is removed");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("no permission, no macOS, a busy selection, a cancel and failures attach nothing", async () => {
  const root = await scratch();
  try {
    const base = { tempRoot: root, screenAccessStatus: () => "granted", platform: "darwin" as const };
    let spawned = 0;
    const counting: ScreenRegionRunner = { run: async () => { spawned += 1; return { code: 0 }; } };
    assert.deepEqual(await createScreenRegionCapture({ ...base, platform: "linux", runner: counting })(), { ok: false, code: "not_supported" });
    assert.deepEqual(
      await createScreenRegionCapture({ ...base, screenAccessStatus: () => "denied", runner: counting })(),
      { ok: false, code: "screen_recording_permission_missing" },
    );
    assert.equal(spawned, 0, "the selection never starts without the permission, and nothing prompts");
    // Esc leaves no file: cancelled.
    assert.deepEqual(await createScreenRegionCapture({ ...base, runner: runnerWriting(null, [], 1) })(), { ok: false, code: "cancelled" });
    // A crash with no file is a failure, not a cancel.
    assert.deepEqual(await createScreenRegionCapture({ ...base, runner: runnerWriting(null, [], 139) })(), { ok: false, code: "capture_failed" });
    assert.deepEqual(
      await createScreenRegionCapture({ ...base, runner: { run: async () => { throw new Error("timed out"); } } })(),
      { ok: false, code: "capture_failed" },
    );
    assert.deepEqual(
      await createScreenRegionCapture({ ...base, runner: runnerWriting(Buffer.alloc(SCREEN_REGION_MAX_BYTES + 1)) })(),
      { ok: false, code: "too_large" },
    );
    // One selection at a time.
    let release!: () => void;
    const slow: ScreenRegionRunner = { run: (_c, args) => new Promise((resolve) => { release = () => void writeFile(args[args.length - 1]!, PNG).then(() => resolve({ code: 0 })); }) };
    const capture = createScreenRegionCapture({ ...base, runner: slow });
    const first = capture();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(await capture(), { ok: false, code: "busy" });
    release();
    assert.equal((await first).ok, true);
    await access(root);
    assert.deepEqual(await readdir(root), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the composer turns a capture into an attachment and a failure into a message", () => {
  const ok = screenRegionAttachment({ ok: true, mimeType: "image/png", data: PNG.toString("base64"), capturedAt: 1, fileName: screenRegionFileName(new Date(2026, 9, 24, 1, 2, 3)) });
  assert.equal(ok.kind, "attached");
  if (ok.kind === "attached") {
    assert.equal(ok.file.name, "Screen region 2026-10-24 01.02.03.png");
    assert.equal(ok.file.type, "image/png");
    assert.equal(ok.file.size, PNG.length);
    // Composer attaches File bytes with an objectUrl, so image captures render as a media thumbnail tile
    // whose filename lives on the tile's title/img alt attributes rather than an inline text span.
    assert.equal(composerAttachmentShowsThumbnail({ mimeType: ok.file.type, objectUrl: "blob:screen-region" }), true);
  }
  assert.deepEqual(screenRegionAttachment({ ok: false, code: "cancelled" }), { kind: "cancelled" });
  const denied = screenRegionAttachment({ ok: false, code: "screen_recording_permission_missing" });
  assert.equal(denied.kind, "failed");
  if (denied.kind === "failed") {
    assert.equal(denied.offerPermissionSettings, true);
    assert.match(denied.message, /Screen Recording/u);
  }
  assert.equal(describeScreenRegionFailure("cancelled"), null);
});
