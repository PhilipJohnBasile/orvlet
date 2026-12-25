// Pure-CPU test suite for `orvlet-mac-kit` helper resolution, `macQuickLookBridge`,
// build-script `otool` verification helpers, and macOS 15/26 static deployment-floor compliance
// (specs/macos-native-helper-consolidation.md).
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { after } from "node:test";
import { auditMacOSFloor } from "../../shared/src/wave-a/cua-shield-and-macos-floor.ts";
import { MACOS_26_SYMBOLS, MACOS_27_SYMBOLS } from "../../../scripts/audit-macos-deployment-floors.mjs";
import {
  extractLinkedLibraries,
  extractMinOSVersions,
  isAppleSystemLibrary,
} from "../scripts/build-mac-kit.mjs";
import {
  AppLockAuthenticationError,
  classifyAppLockHelperPath,
  createDesktopAppLockAuthenticator,
  resolveAppLockHelperCandidates,
} from "../src/main/desktopAppLockAuthenticator.ts";
import {
  QUICKLOOK_ALLOWED_EXTENSIONS,
  QUICKLOOK_THUMBNAIL_MAX_EDGE_PX,
  QUICKLOOK_THUMBNAIL_MAX_PNG_BYTES,
  QUICKLOOK_THUMBNAIL_MIN_EDGE_PX,
  MacQuickLookError,
  createMacQuickLookBridge,
  defaultMacKitHelperPath,
  isAllowedQuickLookExtension,
  requestLocalQuickLookThumbnail,
} from "../src/main/macQuickLookBridge.ts";

const scratch = await mkdtemp(join(tmpdir(), "orvlet-mac-kit-bridge-"));
after(() => rm(scratch, { recursive: true, force: true }));

async function writeScript(path: string, content: string): Promise<string> {
  await writeFile(path, content, "utf8");
  await chmod(path, 0o755);
  return path;
}

test("resolveAppLockHelperCandidates prefers sibling or explicit orvlet-mac-kit before legacy helpers", () => {
  assert.equal(classifyAppLockHelperPath("/Resources/mac-kit/orvlet-mac-kit"), "mac-kit");
  assert.equal(classifyAppLockHelperPath("/Resources/app-lock/orvlet-app-lock"), "app-lock");
  assert.equal(classifyAppLockHelperPath("/Resources/device-owner-auth/orvlet-device-owner-auth"), "device-owner-auth");

  const autoDiscovered = resolveAppLockHelperCandidates({
    helperPath: "/Resources/app-lock/orvlet-app-lock",
    fallbackHelperPaths: ["/Resources/device-owner-auth/orvlet-device-owner-auth"],
  });
  assert.deepEqual(autoDiscovered, [
    { kind: "mac-kit", path: "/Resources/mac-kit/orvlet-mac-kit" },
    { kind: "app-lock", path: "/Resources/app-lock/orvlet-app-lock" },
    { kind: "device-owner-auth", path: "/Resources/device-owner-auth/orvlet-device-owner-auth" },
  ]);

  const explicitDisabled = resolveAppLockHelperCandidates({
    helperPath: "/Resources/app-lock/orvlet-app-lock",
    macKitHelperPath: null,
  });
  assert.deepEqual(explicitDisabled, [{ kind: "app-lock", path: "/Resources/app-lock/orvlet-app-lock" }]);

  const explicitMacKit = resolveAppLockHelperCandidates({
    helperPath: "/custom/legacy-lock",
    macKitHelperPath: "/custom/orvlet-mac-kit",
  });
  assert.deepEqual(explicitMacKit, [
    { kind: "mac-kit", path: "/custom/orvlet-mac-kit" },
    { kind: "app-lock", path: "/custom/legacy-lock" },
  ]);
});

test("desktopAppLockAuthenticator prefers orvlet-mac-kit auth and invokes subcommand arguments", async () => {
  const resources = join(scratch, "res-prefer");
  await mkdir(join(resources, "mac-kit"), { recursive: true });
  await mkdir(join(resources, "app-lock"), { recursive: true });
  const logFile = join(scratch, "mac-kit-invocations.log");

  await writeScript(
    join(resources, "mac-kit", "orvlet-mac-kit"),
    `#!/bin/sh
echo "$1:$2" >> '${logFile}'
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  echo '{"available":true,"method":"touchID","ok":true}'
  exit 0
fi
if [ "$1" = "auth" ] && [ "$2" = "authenticate" ]; then
  echo '{"ok":true}'
  exit 0
fi
exit 64
`,
  );
  const legacyPath = await writeScript(
    join(resources, "app-lock", "orvlet-app-lock"),
    `#!/bin/sh
echo "legacy-should-not-run" >> '${logFile}'
exit 9
`,
  );

  const auth = createDesktopAppLockAuthenticator({
    platform: "darwin",
    helperPath: legacyPath,
    canPromptTouchID: () => false,
    promptTouchID: async () => undefined,
    statusTimeoutMs: 5_000,
    authenticateTimeoutMs: 5_000,
  });

  assert.deepEqual(await auth.availability(), { available: true, method: "touchID", via: "helper" });
  assert.equal(auth.resolvedHelper()?.kind, "mac-kit");
  await auth.authenticate("unlock Orvlet");

  const recorded = (await readFile(logFile, "utf8")).trim().split("\n");
  assert.deepEqual(recorded, ["auth:status", "auth:status", "auth:authenticate"]);
});

test("desktopAppLockAuthenticator falls back from broken orvlet-mac-kit to orvlet-app-lock and device-owner-auth", async () => {
  const resources = join(scratch, "res-fallback");
  await mkdir(join(resources, "mac-kit"), { recursive: true });
  await mkdir(join(resources, "app-lock"), { recursive: true });
  await mkdir(join(resources, "device-owner-auth"), { recursive: true });

  // Broken mac-kit exits non-zero; legacy app-lock should seamlessly take over.
  await writeScript(join(resources, "mac-kit", "orvlet-mac-kit"), "#!/bin/sh\necho 'not-json'\nexit 1\n");
  const appLockPath = await writeScript(
    join(resources, "app-lock", "orvlet-app-lock"),
    `#!/bin/sh
case "$1" in
  status) echo '{"ok":true,"available":true,"method":"password"}' ;;
  authenticate) echo '{"ok":true}' ;;
  *) exit 2 ;;
esac
`,
  );

  const fallbackToAppLock = createDesktopAppLockAuthenticator({
    platform: "darwin",
    helperPath: appLockPath,
    canPromptTouchID: () => false,
    promptTouchID: async () => undefined,
    statusTimeoutMs: 5_000,
    authenticateTimeoutMs: 5_000,
  });
  assert.deepEqual(await fallbackToAppLock.availability(), { available: true, method: "password", via: "helper" });
  assert.equal(fallbackToAppLock.resolvedHelper()?.kind, "app-lock");
  await fallbackToAppLock.authenticate("unlock Orvlet");

  // When both mac-kit and app-lock are absent, fall back to device-owner-auth protocol.
  const deviceOwnerPath = await writeScript(
    join(resources, "device-owner-auth", "orvlet-device-owner-auth"),
    `#!/bin/sh
case "$1" in
  status) echo '{"available":true,"biometry":"touchID"}' ;;
  authenticate)
    if [ "$2" = "unlock Orvlet" ]; then
      echo '{"method":"biometrics-or-companion","result":"success"}'
      exit 0
    fi
    echo '{"code":-2,"result":"cancelled"}'
    exit 1
    ;;
  *) exit 64 ;;
esac
`,
  );

  const fallbackToDeviceOwner = createDesktopAppLockAuthenticator({
    platform: "darwin",
    helperPath: join(scratch, "missing-app-lock"),
    macKitHelperPath: join(scratch, "missing-mac-kit"),
    fallbackHelperPaths: [deviceOwnerPath],
    canPromptTouchID: () => false,
    promptTouchID: async () => undefined,
    statusTimeoutMs: 5_000,
    authenticateTimeoutMs: 5_000,
  });
  assert.deepEqual(await fallbackToDeviceOwner.availability(), { available: true, method: "touchID", via: "helper" });
  assert.equal(fallbackToDeviceOwner.resolvedHelper()?.kind, "device-owner-auth");
  await fallbackToDeviceOwner.authenticate("unlock Orvlet");
  await assert.rejects(
    fallbackToDeviceOwner.authenticate("cancel-me"),
    (err: unknown) => err instanceof AppLockAuthenticationError && err.code === "cancelled",
  );
});

test("macQuickLookBridge enforces extension allowlist, path traversal rejection, and root confinement", async () => {
  assert.equal(defaultMacKitHelperPath("/App/Resources"), "/App/Resources/mac-kit/orvlet-mac-kit");
  for (const ext of QUICKLOOK_ALLOWED_EXTENSIONS) {
    assert.equal(isAllowedQuickLookExtension(`/tmp/report${ext}`), true);
    assert.equal(isAllowedQuickLookExtension(`/tmp/REPORT${ext.toUpperCase()}`), true);
  }
  for (const denied of [".sh", ".txt", ".png", ".dmg", ".app", ""]) {
    assert.equal(isAllowedQuickLookExtension(`/tmp/file${denied}`), false);
  }

  const workspace = join(scratch, "ql-workspace");
  const outside = join(scratch, "ql-outside");
  await mkdir(workspace, { recursive: true });
  await mkdir(outside, { recursive: true });

  const allowedPdf = join(workspace, "spec.pdf");
  const outsidePdf = join(outside, "secret.pdf");
  const outsideScript = join(outside, "run.sh");
  await writeFile(allowedPdf, "%PDF-1.4\n", "utf8");
  await writeFile(outsidePdf, "%PDF-1.4\n", "utf8");
  await writeFile(outsideScript, "#!/bin/sh\n", "utf8");

  const escapedLink = join(workspace, "escape.pdf");
  await symlink(outsidePdf, escapedLink);
  const disguisedLink = join(workspace, "disguised.docx");
  await symlink(outsideScript, disguisedLink);

  let executorCalled = 0;
  const bridge = createMacQuickLookBridge({
    platform: "darwin",
    helperPath: "/Resources/mac-kit/orvlet-mac-kit",
    executor: async () => {
      executorCalled += 1;
      return { stdout: "", stderr: "", exitCode: 0 };
    },
  });

  const expectError = async (promise: Promise<unknown>, code: string) => {
    await assert.rejects(promise, (err: unknown) => err instanceof MacQuickLookError && err.code === code);
  };

  await expectError(bridge.renderPreview({ filePath: "relative/doc.pdf" }), "invalid-path");
  await expectError(bridge.renderPreview({ filePath: `${workspace}/../ql-outside/secret.pdf` }), "invalid-path");
  await expectError(bridge.renderPreview({ filePath: `${allowedPdf}\0.pdf` }), "invalid-path");
  await expectError(bridge.renderPreview({ filePath: outsideScript }), "disallowed-extension");
  await expectError(bridge.renderPreview({ filePath: disguisedLink }), "disallowed-extension");
  await expectError(bridge.renderPreview({ filePath: workspace }), "disallowed-extension");
  await expectError(bridge.renderPreview({ filePath: join(workspace, "missing.pdf") }), "not-regular-file");
  await expectError(bridge.renderPreview({ filePath: escapedLink, withinRoot: workspace }), "path-outside-root");
  await expectError(bridge.renderPreview({ filePath: allowedPdf, size: 32 }), "invalid-dimensions");
  await expectError(bridge.renderPreview({ filePath: allowedPdf, size: 4096 }), "invalid-dimensions");
  await expectError(bridge.renderPreview({ filePath: allowedPdf, size: 128.5 }), "invalid-dimensions");
  await expectError(bridge.renderPreview({ filePath: allowedPdf, scale: 0.5 }), "invalid-dimensions");
  await expectError(bridge.renderPreview({ filePath: allowedPdf, scale: 4 }), "invalid-dimensions");
  await expectError(bridge.renderPreview({ filePath: allowedPdf, outputPath: "../out.png" }), "invalid-output-path");

  assert.equal(executorCalled, 0, "fail-closed validation never spawns the helper");

  const nonDarwin = createMacQuickLookBridge({ platform: "linux", helperPath: "/Resources/mac-kit/orvlet-mac-kit" });
  assert.equal(await nonDarwin.isAvailable(), false);
  await expectError(nonDarwin.renderPreview({ filePath: allowedPdf }), "unsupported-platform");
});

test("macQuickLookBridge passes canonical args, clamps timeout, and validates helper JSON", async () => {
  const workspace = join(scratch, "ql-exec");
  await mkdir(workspace, { recursive: true });
  const deckPath = join(workspace, "slides.pptx");
  await writeFile(deckPath, "fake-pptx-bytes", "utf8");

  const captured: Array<{ helperPath: string; args: readonly string[]; timeoutMs: number }> = [];
  const bridge = createMacQuickLookBridge({
    platform: "darwin",
    helperPath: "/Resources/mac-kit/orvlet-mac-kit",
    executor: async (helperPath, args, opts) => {
      captured.push({ helperPath, args, timeoutMs: opts.timeoutMs });
      if (args.includes("--output")) {
        const outIdx = args.indexOf("--output");
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({
            ok: true,
            width: 512,
            height: 384,
            bytes: 4096,
            mimeType: "image/png",
            qosClass: "utility",
            outputPath: args[outIdx + 1],
          }),
        };
      }
      return {
        exitCode: 0,
        stderr: "",
        stdout: JSON.stringify({
          ok: true,
          width: 256,
          height: 256,
          bytes: 1234,
          mimeType: "image/png",
          qosClass: "utility",
          pngBase64: "iVBORw0KGgo=",
        }),
      };
    },
  });

  const base64Result = await bridge.renderPreview({
    filePath: deckPath,
    withinRoot: workspace,
    size: 256,
    scale: 2,
    timeoutMs: 100, // Clamped up to minimum 500ms.
  });
  assert.deepEqual(base64Result, {
    width: 256,
    height: 256,
    bytes: 1234,
    mimeType: "image/png",
    qosClass: "utility",
    pngBase64: "iVBORw0KGgo=",
  });
  assert.equal(captured[0].timeoutMs, 500);
  assert.equal(captured[0].args[0], "quicklook");
  assert.ok(captured[0].args[1].endsWith("/slides.pptx"));
  assert.deepEqual(captured[0].args.slice(2), ["--size", "256", "--scale", "2", "--base64"]);

  const outFile = join(workspace, "thumb.png");
  const fileResult = await bridge.renderPreview({
    filePath: deckPath,
    withinRoot: workspace,
    outputPath: outFile,
    timeoutMs: 999_999, // Clamped down to 30_000ms.
  });
  assert.equal(fileResult.outputPath, outFile);
  assert.equal(captured[1].timeoutMs, 30_000);

  // Malformed, error, or wrong-schema helper outputs fail closed.
  const badOutputs: Array<[string, number, string]> = [
    ["", 0, "invalid-response"],
    ["not-json", 0, "invalid-response"],
    ["[]", 0, "invalid-response"],
    ['{"ok":true,"width":10}', 0, "invalid-response"],
    ['{"ok":false,"error":"generation-failed","message":"corrupt"}', 1, "generation-failed"],
    ['{"ok":true,"width":64,"height":64,"bytes":10,"mimeType":"image/png","qosClass":"utility","pngBase64":"AA=="}', 1, "generation-failed"],
  ];
  for (const [stdout, exitCode, expectedCode] of badOutputs) {
    const broken = createMacQuickLookBridge({
      platform: "darwin",
      helperPath: "/Resources/mac-kit/orvlet-mac-kit",
      executor: async () => ({ stdout, stderr: "", exitCode }),
    });
    await assert.rejects(
      broken.renderPreview({ filePath: deckPath }),
      (err: unknown) => err instanceof MacQuickLookError && err.code === expectedCode,
    );
  }
});

test("build-mac-kit otool verification helpers and mac-kit macOS 15/26 static floor check pass", async () => {
  assert.deepEqual(
    extractMinOSVersions("cmd LC_BUILD_VERSION\n  platform 1\n  minos 15.0\n  sdk 27.0\n"),
    ["15.0"],
  );
  const libs = extractLinkedLibraries(
    [
      "orvlet-mac-kit:",
      "\t/System/Library/Frameworks/Foundation.framework/Versions/C/Foundation (compatibility version 300.0.0)",
      "\t/usr/lib/libSystem.B.dylib (compatibility version 1.0.0)",
      "\t/opt/homebrew/lib/libfoo.dylib (compatibility version 1.0.0)",
    ].join("\n"),
  );
  assert.deepEqual(libs, [
    "/System/Library/Frameworks/Foundation.framework/Versions/C/Foundation",
    "/usr/lib/libSystem.B.dylib",
    "/opt/homebrew/lib/libfoo.dylib",
  ]);
  assert.equal(isAppleSystemLibrary(libs[0]), true);
  assert.equal(isAppleSystemLibrary(libs[1]), true);
  assert.equal(isAppleSystemLibrary(libs[2]), false);

  // Verify the new `packages/desktop/native/mac-kit` package satisfies the macOS 15/26/27 static floor audit.
  const packageRoot = resolve(import.meta.dirname, "../native/mac-kit");
  const manifestText = await readFile(join(packageRoot, "Package.swift"), "utf8");
  const coreDir = join(packageRoot, "Sources/OrvletMacKitCore");
  const entries = (await readdir(coreDir)).filter((name) => name.endsWith(".swift")).sort();
  const sources = await Promise.all(
    entries.map(async (name) => ({
      path: `packages/desktop/native/mac-kit/Sources/OrvletMacKitCore/${name}`,
      text: await readFile(join(coreDir, name), "utf8"),
    })),
  );
  const mainSource = {
    path: "packages/desktop/native/mac-kit/Sources/orvlet-mac-kit/main.swift",
    text: await readFile(join(packageRoot, "Sources/orvlet-mac-kit/main.swift"), "utf8"),
  };

  const audit27 = auditMacOSFloor(
    { path: "packages/desktop/native/mac-kit/Package.swift", text: manifestText },
    [...sources, mainSource],
    MACOS_27_SYMBOLS,
  );
  const audit26 = auditMacOSFloor(
    { path: "packages/desktop/native/mac-kit/Package.swift", text: manifestText },
    [...sources, mainSource],
    MACOS_26_SYMBOLS,
    26,
  );

  assert.equal(audit27.floor, "15");
  assert.equal(audit27.unguarded.length, 0);
  assert.equal(audit26.unguarded.length, 0);
  assert.equal(audit27.review.length, 0);
});

test("MAC-13: requestLocalQuickLookThumbnail clamps bounds, returns PNG data URL, and falls back honestly", async () => {
  const workspace = join(scratch, "ql-ipc");
  await mkdir(workspace, { recursive: true });
  const docPath = join(workspace, "quarterly.docx");
  await writeFile(docPath, "fake-docx", "utf8");

  const sizesSeen: number[] = [];
  const bridge = createMacQuickLookBridge({
    platform: "darwin",
    helperPath: "/Resources/mac-kit/orvlet-mac-kit",
    executor: async (_helper, args) => {
      const idx = args.indexOf("--size");
      const size = Number(args[idx + 1]);
      sizesSeen.push(size);
      return {
        exitCode: 0,
        stderr: "",
        stdout: JSON.stringify({
          ok: true,
          width: size,
          height: Math.round(size * 0.75),
          bytes: 512,
          mimeType: "image/png",
          qosClass: "utility",
          pngBase64: "iVBORw0KGgo=",
        }),
      };
    },
  });

  // Default maxEdgePx (256), clamped min (64), clamped max (512).
  const okDefault = await requestLocalQuickLookThumbnail(bridge, { path: docPath });
  assert.deepEqual(okDefault, {
    ok: true,
    dataUrl: "data:image/png;base64,iVBORw0KGgo=",
    width: 256,
    height: 192,
  });

  const okClampedMin = await requestLocalQuickLookThumbnail(bridge, { path: docPath, maxEdgePx: 12 });
  assert.equal(okClampedMin.ok, true);
  assert.equal(okClampedMin.width, QUICKLOOK_THUMBNAIL_MIN_EDGE_PX);

  const okClampedMax = await requestLocalQuickLookThumbnail(bridge, { path: docPath, maxEdgePx: 4096 });
  assert.equal(okClampedMax.ok, true);
  assert.equal(okClampedMax.width, QUICKLOOK_THUMBNAIL_MAX_EDGE_PX);
  assert.deepEqual(sizesSeen, [256, 64, 512]);

  // Invalid payloads and oversized PNGs fail honestly without throwing.
  assert.equal((await requestLocalQuickLookThumbnail(bridge, null)).ok, false);
  assert.equal((await requestLocalQuickLookThumbnail(bridge, { path: "" })).ok, false);
  assert.equal((await requestLocalQuickLookThumbnail(bridge, { path: docPath, maxEdgePx: Number.NaN })).ok, false);
  assert.equal((await requestLocalQuickLookThumbnail(bridge, { path: join(workspace, "missing.docx") })).ok, false);

  const oversizedBridge = createMacQuickLookBridge({
    platform: "darwin",
    helperPath: "/Resources/mac-kit/orvlet-mac-kit",
    executor: async () => ({
      exitCode: 0,
      stderr: "",
      stdout: JSON.stringify({
        ok: true,
        width: 512,
        height: 512,
        bytes: QUICKLOOK_THUMBNAIL_MAX_PNG_BYTES + 1,
        mimeType: "image/png",
        qosClass: "utility",
        pngBase64: "iVBORw0KGgo=",
      }),
    }),
  });
  const oversized = await requestLocalQuickLookThumbnail(oversizedBridge, { path: docPath });
  assert.equal(oversized.ok, false);
});

test("MAC-13: prepare-runtime-assets wires build-mac-kit while preserving haptics and device-owner-auth", async () => {
  const scriptSource = await readFile(
    resolve(import.meta.dirname, "../scripts/prepare-runtime-assets.mjs"),
    "utf8",
  );
  assert.match(scriptSource, /build-mac-kit\.mjs/u);
  assert.match(scriptSource, /prepare:device-owner-auth/u);
  assert.match(scriptSource, /prepare:app-lock/u);
  assert.match(scriptSource, /prepare:mac-desktop-integration/u);
});
