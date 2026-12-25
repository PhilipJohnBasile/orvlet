import assert from "node:assert/strict";
import test from "node:test";
import enUS from "../packages/ui/src/i18n/locales/en-US.js";
import { exactSendFailureBanner, sendFailureBanner } from "./fixtures/task-send-banner.mjs";

test("the real-app checks detect current and older send warnings without treating a specific refusal as a generic one", () => {
  for (const warning of [enUS["chat.error.sendFailed"], "Failed to send. Try again later."]) {
    assert.match(warning, exactSendFailureBanner);
    assert.equal(sendFailureBanner.exec(`Task details: ${warning} Show details`)?.[0], warning);
    assert.doesNotMatch(`Task details: ${warning}`, exactSendFailureBanner);
  }
  assert.doesNotMatch("The design file is read-only.", sendFailureBanner);
});
