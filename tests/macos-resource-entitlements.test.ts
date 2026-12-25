import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// specs/local-macos-preview.md, "Resource entitlements" and
// specs/macos-hardened-runtime-entitlements.md: hardened-runtime builds carry the used TCC
// resource entitlements strictly on the main app and the specific native helpers that invoke
// those macOS APIs, never on Renderer/GPU/Plugin/UtilityProcess helpers.
const REQUIRED_MAIN = [
  "com.apple.security.device.audio-input",
  "com.apple.security.automation.apple-events",
  "com.apple.security.personal-information.calendars",
  "com.apple.security.personal-information.addressbook",
];
const FORBIDDEN_EVERYWHERE = [
  "com.apple.security.device.camera",
  "com.apple.security.personal-information.location",
  "com.apple.security.personal-information.photos-library",
  "com.apple.security.cs.allow-dyld-environment-variables",
  "com.apple.security.cs.disable-library-validation",
];

function hasTrueKey(plist: string, key: string): boolean {
  return new RegExp(`<key>${key.replaceAll(".", "\\.")}</key>\\s*<true/>`, "u").test(plist);
}

test("entitlements.mac.plist carries exactly the used resource entitlements and no forbidden keys", async () => {
  const plist = await readFile(new URL("../packages/desktop/build/entitlements.mac.plist", import.meta.url), "utf8");
  for (const key of REQUIRED_MAIN) assert.equal(hasTrueKey(plist, key), true, key);
  for (const key of FORBIDDEN_EVERYWHERE) assert.equal(plist.includes(key), false, key);
});

test("scoped native helper plists carry only their required TCC entitlements", async () => {
  const voice = await readFile(new URL("../packages/desktop/build/entitlements.voice.plist", import.meta.url), "utf8");
  assert.equal(hasTrueKey(voice, "com.apple.security.device.audio-input"), true);
  for (const key of [
    "com.apple.security.automation.apple-events",
    "com.apple.security.personal-information.calendars",
    "com.apple.security.personal-information.addressbook",
    ...FORBIDDEN_EVERYWHERE,
  ]) {
    assert.equal(voice.includes(key), false, `voice plist must not include ${key}`);
  }

  const appleData = await readFile(new URL("../packages/desktop/build/entitlements.apple-data.plist", import.meta.url), "utf8");
  for (const key of [
    "com.apple.security.automation.apple-events",
    "com.apple.security.personal-information.calendars",
    "com.apple.security.personal-information.addressbook",
  ]) {
    assert.equal(hasTrueKey(appleData, key), true, key);
  }
  for (const key of ["com.apple.security.device.audio-input", ...FORBIDDEN_EVERYWHERE]) {
    assert.equal(appleData.includes(key), false, `apple-data plist must not include ${key}`);
  }
});

for (const name of ["entitlements.mac.inherit.plist", "entitlements.helper.plist", "entitlements.native-helper.plist"]) {
  test(`${name} carries zero TCC or forbidden entitlements`, async () => {
    const plist = await readFile(new URL(`../packages/desktop/build/${name}`, import.meta.url), "utf8");
    for (const key of [...REQUIRED_MAIN, ...FORBIDDEN_EVERYWHERE]) {
      assert.equal(plist.includes(key), false, `${name} must not include ${key}`);
    }
  });
}

test("the packaged Info.plist declares Local Network use and the advertised Bonjour types", async () => {
  const config = await readFile(new URL("../packages/desktop/electron-builder.config.js", import.meta.url), "utf8");
  assert.match(config, /NSLocalNetworkUsageDescription:/u);
  assert.match(config, /NSBonjourServices: \["_orvlet\._tcp", "_openai\._tcp"\]/u);
});
