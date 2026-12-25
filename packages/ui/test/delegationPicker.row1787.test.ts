import assert from "node:assert/strict";
import test from "node:test";
import { sessionConfigStateSchema } from "@orvlet/shared/orvlet-protocol-v4";
import { isSubagentDelegationMode } from "../src/v4/composer/V4ComposerDelegationPicker.js";

test("only the three delegation modes are accepted from the menu", () => {
  for (const mode of ["off", "on_request", "proactive"]) assert.equal(isSubagentDelegationMode(mode), true);
  for (const mode of ["", "always", "On"]) assert.equal(isSubagentDelegationMode(mode), false);
});

test("the session config carries an optional delegation mode", () => {
  const field = sessionConfigStateSchema.shape.subagentDelegation;
  assert.equal(field.parse(undefined), undefined);
  assert.equal(field.parse("off"), "off");
  assert.throws(() => field.parse("sometimes"));
});
