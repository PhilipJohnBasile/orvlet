import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  REQUIRED_APP_INTENT_ACTIONS,
  createXcodebuildArguments,
  electronBuilderArchName,
  parseHostSigningIdentity,
  resolveShortcutsExtensionStep,
  resolveXcodeArchitecture,
  validateAppIntentsMetadata,
} from "../packages/desktop/scripts/shortcuts-app-intents-packaging.mjs";

test("App Intents extension build maps Electron architectures to Xcode architectures", () => {
  assert.deepEqual(resolveXcodeArchitecture("arm64"), { archs: "arm64", onlyActiveArch: "YES" });
  assert.deepEqual(resolveXcodeArchitecture("x64"), { archs: "x86_64", onlyActiveArch: "YES" });
  assert.deepEqual(resolveXcodeArchitecture("universal"), { archs: "arm64 x86_64", onlyActiveArch: "NO" });
  assert.throws(() => resolveXcodeArchitecture("ia32"), /Unsupported macOS App Intents architecture/u);
});

test("embedded App Intents extension reuses the host app signing authority", () => {
  assert.deepEqual(
    parseHostSigningIdentity(
      "Authority=Developer ID Application: Orvlet (A1B2C3D4E5)\nTeamIdentifier=A1B2C3D4E5\nFlags=0x10000(runtime)",
    ),
    {
      identity: "Developer ID Application: Orvlet (A1B2C3D4E5)",
      runtime: true,
      timestamp: true,
    },
  );
  assert.deepEqual(parseHostSigningIdentity("Signature=adhoc\nTeamIdentifier=not set\nFlags=0x10000(runtime)"), {
    identity: "-",
    runtime: true,
    timestamp: false,
  });
  assert.throws(() => parseHostSigningIdentity("TeamIdentifier=not set"), /signing team identity/u);
});

test("the Xcode target extracts App Intents metadata and requests no unconfigured group entitlement", async () => {
  const project = await readFile(new URL("../packages/desktop/native/shortcuts/OrvletAppIntents.xcodeproj/project.pbxproj", import.meta.url), "utf8");
  const extensionInfo = await readFile(new URL("../packages/desktop/native/shortcuts/Extension/Info.plist", import.meta.url), "utf8");
  const extensionEntitlements = await readFile(new URL("../packages/desktop/native/shortcuts/Extension/OrvletAppIntents.entitlements", import.meta.url), "utf8");
  const packagingScript = await readFile(new URL("../packages/desktop/scripts/shortcuts-app-intents-packaging.mjs", import.meta.url), "utf8");
  assert.match(project, /ENABLE_APP_INTENTS_METADATA_GENERATION = YES/u);
  assert.match(project, /com\.apple\.product-type\.app-extension/u);
  assert.match(packagingScript, /"-scheme", "OrvletAppIntentsExtension"/u);
  assert.match(extensionInfo, /com\.apple\.appintents-extension/u);
  // ExtensionKit form: linkd never indexes the PlugInKit (NSExtension) form for App Intents.
  assert.match(extensionInfo, /<key>EXAppExtensionAttributes<\/key>\s*<dict>\s*<key>EXExtensionPointIdentifier<\/key>/u);
  assert.doesNotMatch(extensionInfo, /<key>NSExtension<\/key>/u);
  assert.match(packagingScript, /"Contents", "Extensions"/u);
  assert.doesNotMatch(packagingScript, /"PlugIns"/u);
  assert.match(extensionEntitlements, /com\.apple\.security\.app-sandbox/u);
  assert.doesNotMatch(extensionEntitlements, /application-groups/u);
});

test("the extension is built from its scheme with the host app's identifier prefix and version", () => {
  const args = createXcodebuildArguments({
    arch: "arm64",
    bundleIdentifier: "dev.orvlet.app.appintents",
    marketingVersion: "2026.10.14",
    buildVersion: "2026.10.14.1",
    derivedDataPath: "/tmp/dd",
  });
  const setting = (name) => args.find((arg) => arg.startsWith(`${name}=`));
  assert.equal(args[args.indexOf("-scheme") + 1], "OrvletAppIntentsExtension");
  assert.equal(args[args.indexOf("-derivedDataPath") + 1], "/tmp/dd");
  assert.ok(args.includes("-disableAutomaticPackageResolution"));
  assert.equal(setting("PRODUCT_BUNDLE_IDENTIFIER"), "PRODUCT_BUNDLE_IDENTIFIER=dev.orvlet.app.appintents");
  assert.equal(setting("MARKETING_VERSION"), "MARKETING_VERSION=2026.10.14");
  assert.equal(setting("CURRENT_PROJECT_VERSION"), "CURRENT_PROJECT_VERSION=2026.10.14.1");
  assert.equal(setting("CODE_SIGNING_ALLOWED"), "CODE_SIGNING_ALLOWED=NO");
  assert.equal(setting("ARCHS"), "ARCHS=arm64");
  assert.throws(
    () => createXcodebuildArguments({ arch: "arm64", bundleIdentifier: "bad id", marketingVersion: "1.0", buildVersion: "1", derivedDataPath: "/tmp/dd" }),
    /bundle identifier/u,
  );
  assert.throws(
    () => createXcodebuildArguments({ arch: "arm64", bundleIdentifier: "dev.orvlet.app.appintents", marketingVersion: "1.0 beta", buildVersion: "1", derivedDataPath: "/tmp/dd" }),
    /dotted version/u,
  );
});

test("extracted metadata must declare every action and an App Shortcut for each", () => {
  const actions = Object.fromEntries(REQUIRED_APP_INTENT_ACTIONS.map((name) => [name, {}]));
  const autoShortcuts = REQUIRED_APP_INTENT_ACTIONS.map((actionIdentifier) => ({ actionIdentifier }));
  assert.deepEqual(validateAppIntentsMetadata({ actions, autoShortcuts }), {
    actions: [...REQUIRED_APP_INTENT_ACTIONS].sort(),
    appShortcuts: 6,
  });
  // A provider declared inside the Swift package is not extracted into the extension: no phrases.
  assert.throws(() => validateAppIntentsMetadata({ actions, autoShortcuts: [] }), /no App Shortcut/u);
  const { SearchOrvletTasksIntent: _omitted, ...withoutSearch } = actions;
  assert.throws(() => validateAppIntentsMetadata({ actions: withoutSearch, autoShortcuts }), /missing actions: SearchOrvletTasksIntent/u);
  assert.throws(() => validateAppIntentsMetadata(undefined), /missing actions/u);
});

test("afterSign embeds the extension only for macOS builds unless explicitly turned off", () => {
  assert.deepEqual(resolveShortcutsExtensionStep({ electronPlatformName: "darwin", env: {} }), { embed: true, reason: null });
  assert.equal(resolveShortcutsExtensionStep({ electronPlatformName: "darwin", env: { ORVLET_APP_INTENTS_EXTENSION: "1" } }).embed, true);
  assert.equal(resolveShortcutsExtensionStep({ electronPlatformName: "darwin", env: { ORVLET_APP_INTENTS_EXTENSION: "0" } }).embed, false);
  assert.equal(resolveShortcutsExtensionStep({ electronPlatformName: "linux", env: {} }).embed, false);
  assert.equal(resolveShortcutsExtensionStep({ electronPlatformName: "mas", env: {} }).embed, false);
  assert.throws(() => resolveShortcutsExtensionStep({ electronPlatformName: "darwin", env: { ORVLET_APP_INTENTS_EXTENSION: "yes" } }), /must be 1 or 0/u);
  assert.equal(electronBuilderArchName(3), "arm64");
  assert.equal(electronBuilderArchName(1), "x64");
  assert.equal(electronBuilderArchName(4), "universal");
  assert.throws(() => electronBuilderArchName(0), /Unsupported/u);
});

test("the electron-builder config runs the extension step after signing, and the provider lives in the extension target", async () => {
  const config = await readFile(new URL("../packages/desktop/electron-builder.config.js", import.meta.url), "utf8");
  assert.match(config, /afterSign: async \(context\) => \{[\s\S]*?embedAndSignShortcutsExtension\(/u);
  const extensionSource = await readFile(new URL("../packages/desktop/native/shortcuts/Extension/OrvletAppIntentsExtension.swift", import.meta.url), "utf8");
  const packageSource = await readFile(new URL("../packages/desktop/native/shortcuts/Sources/OrvletAppIntents/OrvletIntents.swift", import.meta.url), "utf8");
  assert.match(extensionSource, /struct OrvletShortcuts: AppShortcutsProvider/u);
  assert.doesNotMatch(packageSource, /AppShortcutsProvider/u);
});
