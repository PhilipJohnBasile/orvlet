// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/turn-privacy-neural.row1493.test.ts
// The turn header's privacy summary (specs/privacy-filter.md, "Reporting", "Neural detection"): the
// neural lane's outcome is folded per turn, and "unavailable" in any request stays for the turn.
import assert from "node:assert/strict";
import test from "node:test";
import { accumulateTurnPrivacy } from "../src/orvlet-protocol-v4/turn-performance.ts";

test("the neural lane outcome is folded into the turn and unavailable wins", () => {
  const first = accumulateTurnPrivacy(undefined, { privacyRedactions: { placeholders: ["[PERSON_1]"], neural: { status: "ran" } } });
  assert.deepEqual(first, { placeholders: ["[PERSON_1]"], neural: { status: "ran" } });
  const second = accumulateTurnPrivacy(first, { privacyRedactions: { placeholders: [], neural: { status: "unavailable", reason: "The Orvlet Engine is not available to this task." } } });
  assert.deepEqual(second, { placeholders: ["[PERSON_1]"], neural: { status: "unavailable", reason: "The Orvlet Engine is not available to this task." } });
  const third = accumulateTurnPrivacy(second, { privacyRedactions: { placeholders: ["[EMAIL_1]"], neural: { status: "ran" } } });
  assert.equal(third?.neural?.status, "unavailable", "a later successful request does not hide the failure");
  assert.deepEqual(third?.placeholders, ["[PERSON_1]", "[EMAIL_1]"]);
  assert.equal(accumulateTurnPrivacy(undefined, {}), undefined, "a turn without the filter has no summary");
  assert.deepEqual(accumulateTurnPrivacy(undefined, { privacyRedactions: { placeholders: ["[EMAIL_1]"] } }), { placeholders: ["[EMAIL_1]"] }, "without the lane there is no neural field");
});
