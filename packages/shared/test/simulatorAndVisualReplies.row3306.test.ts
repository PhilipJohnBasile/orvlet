import assert from "node:assert/strict";
import test from "node:test";
import { SIMULATOR_BUTTONS, validateSimulatorControlRequest } from "../src/simulator-controls.js";
import { normalizeInlineVisualReplyWidthMode } from "../src/visual-replies.js";

test("the app-switcher button is validated alongside existing buttons", () => {
  const udid = "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE";
  assert.deepEqual(new Set(SIMULATOR_BUTTONS), new Set(["home", "home_double", "lock", "volume_up", "volume_down"]));
  for (const button of SIMULATOR_BUTTONS) {
    const request = { kind: "button", udid, button };
    assert.deepEqual(validateSimulatorControlRequest(request), { ok: true, request });
  }
  assert.equal(validateSimulatorControlRequest({ kind: "button", udid, button: "home_triple" }).ok, false);
  assert.equal(validateSimulatorControlRequest({ kind: "button", udid: "invalid", button: "home_double" }).ok, false);
});

test("persisted visual widths normalize independently", () => {
  for (const value of ["chat", "wide", "full"]) assert.equal(normalizeInlineVisualReplyWidthMode(value), value);
  for (const value of [null, undefined, "", [], "Wide", "expanded"]) {
    assert.equal(normalizeInlineVisualReplyWidthMode(value), "chat");
  }
});
