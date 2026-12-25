import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  MAC_ENTITLEMENTS_FILES,
  createMacOptionsForFile,
  resolveMacFileEntitlements,
  signMacAppWithScopedEntitlements,
} from "../packages/desktop/scripts/mac-entitlements-policy.mjs";

// specs/macos-hardened-runtime-entitlements.md
const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const DESKTOP_ROOT = join(REPO_ROOT, "packages", "desktop");
const BUILD_DIR = join(DESKTOP_ROOT, "build");

const TCC_ENTITLEMENTS = [
  "com.apple.security.device.audio-input",
  "com.apple.security.automation.apple-events",
  "com.apple.security.personal-information.calendars",
  "com.apple.security.personal-information.addressbook",
  "com.apple.security.device.camera",
  "com.apple.security.personal-information.location",
  "com.apple.security.personal-information.photos-library",
];

const FORBIDDEN_HARDENED_RUNTIME_KEYS = [
  "com.apple.security.cs.allow-dyld-environment-variables",
  "com.apple.security.cs.disable-library-validation",
];

async function parsePlistKeys(plistPath: string): Promise<Record<string, unknown>> {
  if (process.platform === "darwin") {
    const json = execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", plistPath], {
      encoding: "utf8",
    });
    return JSON.parse(json) as Record<string, unknown>;
  }
  const xml = await readFile(plistPath, "utf8");
  const result: Record<string, unknown> = {};
  const entryPattern = /<key>([^<]+)<\/key>\s*<(true|false)\/>/gu;
  for (const match of xml.matchAll(entryPattern)) {
    result[match[1]!] = match[2] === "true";
  }
  return result;
}

async function listBuildEntitlementPlists(): Promise<string[]> {
  const entries = await readdir(BUILD_DIR);
  return entries
    .filter((name) => name.startsWith("entitlements") && name.endsWith(".plist"))
    .sort()
    .map((name) => join(BUILD_DIR, name));
}

test("all build/entitlements*.plist files are valid XML plists and omit forbidden hardened-runtime keys", async () => {
  const plistPaths = await listBuildEntitlementPlists();
  assert.ok(plistPaths.length >= 6, `Expected at least 6 entitlement plists, found ${plistPaths.length}`);

  for (const plistPath of plistPaths) {
    if (process.platform === "darwin") {
      execFileSync("/usr/bin/plutil", ["-lint", plistPath], { encoding: "utf8" });
    }
    const parsed = await parsePlistKeys(plistPath);
    const raw = await readFile(plistPath, "utf8");
    for (const forbidden of FORBIDDEN_HARDENED_RUNTIME_KEYS) {
      assert.equal(Object.hasOwn(parsed, forbidden), false, `${plistPath} must not set ${forbidden}`);
      assert.equal(raw.includes(forbidden), false, `${plistPath} must not reference ${forbidden}`);
    }
  }
});

test("helper, inherited, and native-helper plists contain zero TCC entitlements", async () => {
  const expectedKeysByFile: Record<string, string[]> = {
    "entitlements.mac.plist": [
      "com.apple.security.automation.apple-events",
      "com.apple.security.cs.allow-jit",
      "com.apple.security.cs.allow-unsigned-executable-memory",
      "com.apple.security.device.audio-input",
      "com.apple.security.personal-information.addressbook",
      "com.apple.security.personal-information.calendars",
    ],
    "entitlements.mac.inherit.plist": [
      "com.apple.security.cs.allow-jit",
      "com.apple.security.cs.allow-unsigned-executable-memory",
    ],
    "entitlements.helper.plist": [
      "com.apple.security.cs.allow-jit",
      "com.apple.security.cs.allow-unsigned-executable-memory",
    ],
    "entitlements.voice.plist": [
      "com.apple.security.device.audio-input",
    ],
    "entitlements.apple-data.plist": [
      "com.apple.security.automation.apple-events",
      "com.apple.security.personal-information.addressbook",
      "com.apple.security.personal-information.calendars",
    ],
    "entitlements.native-helper.plist": [],
  };

  const plistPaths = await listBuildEntitlementPlists();
  const discoveredNames = plistPaths.map((p) => p.slice(BUILD_DIR.length + 1)).sort();
  assert.deepEqual(discoveredNames, Object.keys(expectedKeysByFile).sort());

  for (const [fileName, expectedKeys] of Object.entries(expectedKeysByFile)) {
    const parsed = await parsePlistKeys(join(BUILD_DIR, fileName));
    const actualKeys = Object.keys(parsed).sort();
    assert.deepEqual(actualKeys, expectedKeys, `Unexpected entitlement keys in ${fileName}`);
    for (const key of actualKeys) {
      assert.equal(parsed[key], true, `${fileName}:${key} must be boolean true`);
    }
  }

  for (const fileName of ["entitlements.helper.plist", "entitlements.mac.inherit.plist", "entitlements.native-helper.plist"]) {
    const parsed = await parsePlistKeys(join(BUILD_DIR, fileName));
    for (const tccKey of TCC_ENTITLEMENTS) {
      assert.equal(Object.hasOwn(parsed, tccKey), false, `${fileName} must not carry ${tccKey}`);
    }
  }
});

test("electron-builder.config.js and MAC_ENTITLEMENTS_FILES reference only existing, valid plists and wire mac.sign", async () => {
  const { default: builderConfig } = await import("../packages/desktop/electron-builder.config.js");
  assert.equal(builderConfig.mac.entitlements, MAC_ENTITLEMENTS_FILES.main);
  assert.equal(builderConfig.mac.entitlementsInherit, MAC_ENTITLEMENTS_FILES.inherit);
  assert.equal(builderConfig.mac.sign, signMacAppWithScopedEntitlements);

  const referenced = new Set<string>([
    builderConfig.mac.entitlements,
    builderConfig.mac.entitlementsInherit,
    ...Object.values(MAC_ENTITLEMENTS_FILES),
  ]);

  const configSource = await readFile(join(DESKTOP_ROOT, "electron-builder.config.js"), "utf8");
  for (const match of configSource.matchAll(/build\/entitlements[^"'`\s]*\.plist/gu)) {
    referenced.add(match[0]);
  }

  for (const relPath of referenced) {
    const absPath = resolve(DESKTOP_ROOT, relPath);
    assert.equal(existsSync(absPath), true, `Referenced plist does not exist: ${relPath}`);
    if (process.platform === "darwin") {
      execFileSync("/usr/bin/plutil", ["-lint", absPath], { encoding: "utf8" });
    }
  }
});

test("per-binary entitlement routing enforces least privilege across Orvlet.app and Orvlet Preview.app", () => {
  const expectedPath = (rel: string) => resolve(DESKTOP_ROOT, rel);

  for (const productName of ["Orvlet", "Orvlet Preview"]) {
    const appPath = `/tmp/dist/mac-arm64/${productName}.app`;
    const cases: Array<[string, string]> = [
      [appPath, MAC_ENTITLEMENTS_FILES.main],
      [`${appPath}/Contents/MacOS/${productName}`, MAC_ENTITLEMENTS_FILES.main],
      [`${appPath}/Contents/Frameworks/${productName} Helper (Renderer).app`, MAC_ENTITLEMENTS_FILES.helper],
      [
        `${appPath}/Contents/Frameworks/${productName} Helper (Renderer).app/Contents/MacOS/${productName} Helper (Renderer)`,
        MAC_ENTITLEMENTS_FILES.helper,
      ],
      [`${appPath}/Contents/Frameworks/${productName} Helper (GPU).app`, MAC_ENTITLEMENTS_FILES.helper],
      [
        `${appPath}/Contents/Frameworks/${productName} Helper (GPU).app/Contents/MacOS/${productName} Helper (GPU)`,
        MAC_ENTITLEMENTS_FILES.helper,
      ],
      [`${appPath}/Contents/Frameworks/${productName} Helper (Plugin).app`, MAC_ENTITLEMENTS_FILES.helper],
      [
        `${appPath}/Contents/Frameworks/${productName} Helper (Plugin).app/Contents/MacOS/${productName} Helper (Plugin)`,
        MAC_ENTITLEMENTS_FILES.helper,
      ],
      [`${appPath}/Contents/Frameworks/${productName} Helper.app`, MAC_ENTITLEMENTS_FILES.inherit],
      [
        `${appPath}/Contents/Frameworks/${productName} Helper.app/Contents/MacOS/${productName} Helper`,
        MAC_ENTITLEMENTS_FILES.inherit,
      ],
      [`${appPath}/Contents/Resources/voice/orvlet-voice`, MAC_ENTITLEMENTS_FILES.voice],
      [`${appPath}/Contents/Resources/apple-data/orvlet-apple-data`, MAC_ENTITLEMENTS_FILES.appleData],
      [`${appPath}/Contents/Resources/orvlet-engine/orvlet-engine`, MAC_ENTITLEMENTS_FILES.nativeHelper],
      [`${appPath}/Contents/Resources/orvlet-engine/sdk/lib/libOrvletInferenceFFI.dylib`, MAC_ENTITLEMENTS_FILES.nativeHelper],
      [`${appPath}/Contents/Resources/orvlet-engine/sdk/typescript/orvlet_inference_napi.node`, MAC_ENTITLEMENTS_FILES.nativeHelper],
      [`${appPath}/Contents/Resources/foundation-models/orvlet-foundation-models`, MAC_ENTITLEMENTS_FILES.nativeHelper],
      [`${appPath}/Contents/Resources/computer-use/orvlet-computer-use`, MAC_ENTITLEMENTS_FILES.nativeHelper],
      [`${appPath}/Contents/Resources/pdf-text/orvlet-pdf-text`, MAC_ENTITLEMENTS_FILES.nativeHelper],
      [`${appPath}/Contents/Resources/ble-buddy/orvlet-ble-buddy`, MAC_ENTITLEMENTS_FILES.nativeHelper],
      [`${appPath}/Contents/Resources/tools/bfs/bfs`, MAC_ENTITLEMENTS_FILES.nativeHelper],
      [`${appPath}/Contents/Resources/tools/orvlet-search/orvlet-search`, MAC_ENTITLEMENTS_FILES.nativeHelper],
      [`${appPath}/Contents/Resources/tools/ripgrep/rg`, MAC_ENTITLEMENTS_FILES.nativeHelper],
      [`${appPath}/Contents/Resources/tools/ugrep/ugrep`, MAC_ENTITLEMENTS_FILES.nativeHelper],
      [`${appPath}/Contents/Resources/app.asar.unpacked/node_modules/node-pty/prebuilds/darwin-arm64/pty.node`, MAC_ENTITLEMENTS_FILES.nativeHelper],
      [`${appPath}/Contents/Resources/app.asar.unpacked/node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper`, MAC_ENTITLEMENTS_FILES.nativeHelper],
      [
        `${appPath}/Contents/Resources/app.asar.unpacked/node_modules/@ast-grep/napi-darwin-arm64/ast-grep-napi.darwin-arm64.node`,
        MAC_ENTITLEMENTS_FILES.nativeHelper,
      ],
      [
        `${appPath}/Contents/Frameworks/Electron Framework.framework/Versions/A/Helpers/chrome_crashpad_handler`,
        MAC_ENTITLEMENTS_FILES.nativeHelper,
      ],
      [`${appPath}/Contents/Frameworks/Electron Framework.framework`, MAC_ENTITLEMENTS_FILES.nativeHelper],
      ["/tmp/other/external-binary", MAC_ENTITLEMENTS_FILES.nativeHelper],
    ];

    const optionsForFile = createMacOptionsForFile({
      appPath,
      baseOptionsForFile: () => ({
        entitlements: undefined,
        hardenedRuntime: true,
        timestamp: "http://timestamp.apple.com/ts01",
        requirements: "=designated => identifier \"dev.orvlet.app\"",
        additionalArguments: ["--strict"],
      }),
    });

    for (const [filePath, expectedRelPlist] of cases) {
      const resolved = resolveMacFileEntitlements(filePath, appPath);
      assert.equal(resolved, expectedPath(expectedRelPlist), `Wrong plist for ${filePath}`);
      const perFile = optionsForFile(filePath);
      assert.equal(perFile.entitlements, expectedPath(expectedRelPlist));
      assert.equal(perFile.hardenedRuntime, true);
      assert.equal(perFile.timestamp, "http://timestamp.apple.com/ts01");
      assert.equal(perFile.requirements, '=designated => identifier "dev.orvlet.app"');
      assert.deepEqual(perFile.additionalArguments, ["--strict"]);
    }
  }
});

test("signMacAppWithScopedEntitlements fails closed without identity and wraps optionsForFile with retry", async () => {
  await assert.rejects(
    () => signMacAppWithScopedEntitlements({ app: "/tmp/Orvlet.app", identity: undefined }, { forceCodeSigning: true }),
    /forceCodeSigning is enabled/u,
  );

  let attempts = 0;
  let capturedOptionsForFile: ((path: string) => { entitlements: string; hardenedRuntime: boolean }) | undefined;
  await signMacAppWithScopedEntitlements(
    {
      app: "/tmp/Orvlet.app",
      identity: "Developer ID Application: Example (TEAM123456)",
      optionsForFile: () => ({ entitlements: "build/entitlements.mac.inherit.plist", hardenedRuntime: true }),
    },
    { forceCodeSigning: true },
    {
      retryDelayMs: 0,
      signAsync: async (opts: { optionsForFile: (path: string) => { entitlements: string; hardenedRuntime: boolean } }) => {
        attempts += 1;
        capturedOptionsForFile = opts.optionsForFile;
        if (attempts === 1) throw new Error("transient timestamp server failure");
      },
    },
  );

  assert.equal(attempts, 2);
  assert.ok(capturedOptionsForFile);
  assert.equal(
    capturedOptionsForFile("/tmp/Orvlet.app/Contents/Frameworks/Orvlet Helper (Renderer).app").entitlements,
    resolve(DESKTOP_ROOT, MAC_ENTITLEMENTS_FILES.helper),
  );
  assert.equal(
    capturedOptionsForFile("/tmp/Orvlet.app/Contents/Resources/voice/orvlet-voice").entitlements,
    resolve(DESKTOP_ROOT, MAC_ENTITLEMENTS_FILES.voice),
  );
  assert.equal(
    capturedOptionsForFile("/tmp/Orvlet.app/Contents/Resources/apple-data/orvlet-apple-data").entitlements,
    resolve(DESKTOP_ROOT, MAC_ENTITLEMENTS_FILES.appleData),
  );
});

test("packages/desktop has zero DYLD_* environment variable usage", async () => {
  const dirsToScan = [join(DESKTOP_ROOT, "src"), join(DESKTOP_ROOT, "scripts"), BUILD_DIR];
  const hits: string[] = [];

  async function scanDir(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        await scanDir(fullPath);
      } else if (/\.(?:ts|tsx|js|mjs|cjs|plist|sh)$/u.test(entry.name)) {
        const text = await readFile(fullPath, "utf8");
        if (/\bDYLD_[A-Z0-9_]+\b/u.test(text)) {
          hits.push(fullPath.slice(REPO_ROOT.length + 1));
        }
      }
    }
  }

  for (const dir of dirsToScan) {
    await scanDir(dir);
  }
  assert.deepEqual(hits, [], `Unexpected DYLD_* usage in packages/desktop: ${hits.join(", ")}`);
});
