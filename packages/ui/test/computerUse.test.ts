import assert from "node:assert/strict";
import test from "node:test";
import { resolveComputerUseComposerState } from "../src/v4/composer/V4ComposerComputerUseEntry.js";
import { unsupportedMessage } from "../src/settings/ComputerUseSection.js";

const base = { supported: true, enabled: true, remote: false, accessibility: true, activeApp: null };

test("the composer entry shows Computer Use only when it is usable here", () => {
  assert.equal(resolveComputerUseComposerState(base), "ready");
  assert.equal(resolveComputerUseComposerState({ ...base, enabled: false }), "off");
  assert.equal(resolveComputerUseComposerState({ ...base, enabled: false, remote: true }), "hidden");
  assert.equal(resolveComputerUseComposerState({ ...base, supported: false }), "hidden");
  assert.equal(resolveComputerUseComposerState({ ...base, remote: true }), "hidden");
  assert.equal(resolveComputerUseComposerState({ ...base, accessibility: false }), "needs-permission");
  assert.equal(resolveComputerUseComposerState({ ...base, accessibility: false, activeApp: "TextEdit" }), "active");
});

test("settings explain why Computer Use is unavailable", () => {
  const status = { supported: false, accessibility: null, screenRecording: null, activeApp: null, stopShortcut: "⌃⌥⌘." };
  assert.match(unsupportedMessage({ ...status, unsupportedReason: "platform" }) ?? "", /macOS only/);
  assert.match(unsupportedMessage({ ...status, unsupportedReason: "os-version" }) ?? "", /macOS 14/);
  assert.match(unsupportedMessage({ ...status, unsupportedReason: "helper-missing" }) ?? "", /prepare:computer-use/);
  assert.equal(unsupportedMessage({ ...status, supported: true }), null);
});
