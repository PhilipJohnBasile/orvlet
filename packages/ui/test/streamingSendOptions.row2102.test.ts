import assert from "node:assert/strict";
import test from "node:test";
import { applySendOption, buildSendButtonModel, STREAMING_SEND_OPTIONS } from "../src/v4/composer/streamingSendOptions.js";

test("while streaming the primary button is Steer and the menu lists Steer, Queue, Interrupt with meanings", () => {
  const model = buildSendButtonModel(true);
  assert.equal(model.primaryLabel, "Steer");
  assert.deepEqual(model.menu.map((o) => o.label), ["Steer", "Queue", "Interrupt"]);
  assert.ok(model.menu.every((o) => o.meaning.endsWith(".") && o.meaning.length > 10));
});
test("options map to the existing delivery modes; only Interrupt stops first", () => {
  assert.deepEqual(STREAMING_SEND_OPTIONS.map((o) => [o.action, o.delivery, o.stopFirst]), [
    ["steer", "guide", false],
    ["queue", "queue", false],
    ["interrupt", "startNow", true],
  ]);
});
test("idle composer is a plain Send and choosing an option leaves the sticky mode alone", () => {
  assert.deepEqual(buildSendButtonModel(false), { primaryLabel: "Send", primary: null, menu: [] });
  assert.deepEqual(applySendOption("queue", "interrupt"), { stickyMode: "queue" });
});
