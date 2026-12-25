// SPDX-License-Identifier: Apache-2.0
// Row 3306 desktop/shared wiring tests: Display P3 native `orvlet-image` helper attachment
// downscaling + fallback, and Appshot privacy-indicator pill refusal + cyclic/deep AX bounds.
import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  APPSHOT_MAX_AX_DEPTH,
  isAppshotPrivacyIndicatorWindow,
  sanitizeAppshotElements,
} from "@orvlet/shared";
import {
  detectNativeRasterMediaType,
  parseNativePrepareAnswer,
  tryPrepareWithDisplayP3NativeHelper,
} from "../src/main/prepareImageAttachmentNative.js";
import { captureFrontmostWindowWith } from "../src/main/computerUse/computerUseAppshotCapture.js";

test("Row 3306: tryPrepareWithDisplayP3NativeHelper invokes macOS orvlet-image helper and falls back cleanly on errors/HEIC/oversize", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-p3-helper-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // Minimal PNG header + Display P3 iCCP marker chunk bytes for round-trip identity check.
  const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const p3Marker = Buffer.from("Display P3 profile payload", "utf8");
  const samplePng = Buffer.concat([pngHeader, p3Marker, Buffer.alloc(128, 0x22)]);
  const sourcePath = join(dir, "photo-p3.png");
  await writeFile(sourcePath, samplePng);
  assert.equal(detectNativeRasterMediaType(samplePng, sourcePath), "image/png");

  // Real spawned executable script mimicking `orvlet-image` JSON stdin -> stdout contract.
  const outPng = Buffer.concat([pngHeader, p3Marker, Buffer.alloc(32, 0x33)]);
  const helperScript = join(dir, "mock-orvlet-image.mjs");
  await writeFile(
    helperScript,
    `#!/usr/bin/env node
import { readFileSync } from "node:fs";
const req = JSON.parse(readFileSync(0, "utf8"));
if (req.op !== "prepare" || req.mediaType !== "image/png") process.exit(1);
const out = Buffer.from(${JSON.stringify(outPng.toString("base64"))}, "base64");
process.stdout.write(JSON.stringify({
  ok: true,
  data: out.toString("base64"),
  mediaType: "image/png",
  width: 1280,
  height: 720,
  originalWidth: 3840,
  originalHeight: 2160,
  originalSizeBytes: Buffer.from(req.data, "base64").byteLength,
  transformedSizeBytes: out.byteLength,
  resized: true,
  compressed: true,
  strategy: "png-optimized",
}) + "\\n");
`,
    "utf8",
  );
  await chmod(helperScript, 0o755);

  const prepared = await tryPrepareWithDisplayP3NativeHelper({
    sourcePath,
    fileSize: samplePng.byteLength,
    maxBytes: 128 * 1024,
    forceJpeg: false,
    deps: {
      platform: "darwin",
      env: { ORVLET_IMAGE_HELPER_PATH: helperScript },
    },
  });
  assert.ok(prepared, "native macOS helper should handle PNG and preserve P3 output bytes");
  assert.equal(prepared.mediaType, "image/png");
  assert.equal(prepared.width, 1280);
  assert.equal(prepared.height, 720);
  assert.equal(prepared.originalWidth, 3840);
  assert.equal(prepared.resized, true);
  assert.ok(prepared.data.includes(p3Marker), "Display P3 payload bytes survived untouched");

  // HEIC (`forceJpeg: true`) skips native helper so Electron/sips converts to JPEG.
  const skippedHeic = await tryPrepareWithDisplayP3NativeHelper({
    sourcePath,
    fileSize: samplePng.byteLength,
    maxBytes: 128 * 1024,
    forceJpeg: true,
    deps: { platform: "darwin", env: { ORVLET_IMAGE_HELPER_PATH: helperScript } },
  });
  assert.equal(skippedHeic, null);

  // Non-darwin returns null cleanly.
  const skippedLinux = await tryPrepareWithDisplayP3NativeHelper({
    sourcePath,
    fileSize: samplePng.byteLength,
    maxBytes: 128 * 1024,
    forceJpeg: false,
    deps: { platform: "linux", env: { ORVLET_IMAGE_HELPER_PATH: helperScript } },
  });
  assert.equal(skippedLinux, null);

  // Oversized answer from helper is rejected so caller falls back cleanly.
  const oversized = parseNativePrepareAnswer(
    JSON.stringify({
      ok: true,
      data: outPng.toString("base64"),
      mediaType: "image/png",
      width: 100,
      height: 100,
      originalWidth: 200,
      originalHeight: 200,
      transformedSizeBytes: outPng.byteLength,
      resized: true,
    }),
    10,
  );
  assert.equal(oversized, null);

  // Non-PNG/JPEG answer from helper is rejected to preserve PrepareImageAttachmentResult contract.
  const unsupportedMedia = parseNativePrepareAnswer(
    JSON.stringify({
      ok: true,
      data: outPng.toString("base64"),
      mediaType: "image/gif",
      width: 100,
      height: 100,
      originalWidth: 200,
      originalHeight: 200,
      transformedSizeBytes: outPng.byteLength,
      resized: false,
    }),
    128 * 1024,
  );
  assert.equal(unsupportedMedia, null);
});

test("Row 3306: Appshot privacy-indicator pill refusal and bounded AX element sanitization", async () => {
  assert.equal(
    isAppshotPrivacyIndicatorWindow({
      title: "StatusIndicator",
      ownerName: "Control Center",
      ownerBundleId: "com.apple.controlcenter",
    }),
    true,
  );
  assert.equal(
    isAppshotPrivacyIndicatorWindow({
      title: "Window Privacy Indicator",
      ownerName: "TextEdit",
      ownerBundleId: "com.apple.TextEdit",
    }),
    true,
  );
  assert.equal(
    isAppshotPrivacyIndicatorWindow({
      title: null,
      ownerName: "screencaptureui",
      ownerBundleId: "com.apple.screencaptureui",
    }),
    true,
  );
  assert.equal(
    isAppshotPrivacyIndicatorWindow({
      title: "Privacy Indicator Docs — Safari",
      ownerName: "Safari",
      ownerBundleId: "com.apple.Safari",
    }),
    false,
  );

  // Cyclic/runaway AX depths > APPSHOT_MAX_AX_DEPTH or negative depths are discarded; count is capped.
  const raw = [
    { depth: 0, role: "AXWindow", title: "Editor" },
    { depth: APPSHOT_MAX_AX_DEPTH, role: "AXStaticText", value: "At boundary" },
    { depth: APPSHOT_MAX_AX_DEPTH + 1, role: "AXStaticText", value: "Beyond cyclic depth limit" },
    { depth: -1, role: "AXStaticText", value: "Negative depth" },
  ];
  const sanitized = sanitizeAppshotElements(raw);
  assert.equal(sanitized.length, 2);
  assert.deepEqual(
    sanitized.map((e) => e.depth),
    [0, APPSHOT_MAX_AX_DEPTH],
  );

  // `captureFrontmostWindowWith` refuses a ScreenCaptureKit privacy indicator pill window cleanly
  // without issuing a screenshot call.
  const calledMethods: string[] = [];
  const pillResult = await captureFrontmostWindowWith(
    {
      async request(method: string) {
        calledMethods.push(method);
        if (method === "permissions") return { screenRecording: true };
        if (method === "frontmostWindow") {
          return {
            app: { name: "Control Center", bundleId: "com.apple.controlcenter", pid: 42 },
            window: { windowId: 77, title: "StatusIndicator" },
          };
        }
        throw new Error(`unexpected helper call: ${method}`);
      },
    } as never,
    {
      isOrvlet: () => false,
      isForbidden: () => false,
      logger: { warn: () => {} },
    },
  );
  assert.deepEqual(pillResult, { ok: false, code: "no_window", app: "Control Center" });
  assert.deepEqual(calledMethods, ["permissions", "frontmostWindow"]);

  // Normal window capture with `includeAppText: true` filters out over-depth AX elements.
  const okResult = await captureFrontmostWindowWith(
    {
      async request(method: string) {
        if (method === "permissions") return { screenRecording: true, accessibility: true };
        if (method === "frontmostWindow") {
          return {
            app: { name: "Safari", bundleId: "com.apple.Safari", pid: 100 },
            window: { windowId: 101, title: "Docs — Safari" },
          };
        }
        if (method === "screenshot") {
          return {
            screenshot: {
              mimeType: "image/png",
              data: "iVBORw0KGgo=",
              width: 800,
              height: 600,
            },
            windowTitle: "Docs — Safari",
          };
        }
        if (method === "getAppState") {
          return {
            elements: [
              { depth: 0, role: "AXWindow", title: "Docs — Safari" },
              { depth: 999, role: "AXStaticText", value: "cyclic-loop-item" },
            ],
          };
        }
        throw new Error(`unexpected helper call: ${method}`);
      },
    } as never,
    {
      isOrvlet: () => false,
      isForbidden: () => false,
      logger: { warn: () => {} },
    },
    { includeAppText: true },
  );
  assert.equal(okResult.ok, true);
  if (okResult.ok) {
    assert.match(okResult.appText ?? "", /Docs — Safari/u);
    assert.doesNotMatch(okResult.appText ?? "", /cyclic-loop-item/u);
  }
});
