// Run with: pnpm exec tsx --test tests/selected-text-ai-focused-selection-row-1409.test.ts
// Row 1409 (specs/selected-text-ai-actions-v153-row-1409.md, "Replacing only the reviewed
// selection"): Main's read-only reading of the requesting app's focused selection through the
// Computer Use helper. Accessibility is only preflighted, an older helper without
// `focusedSelection` makes Replace unavailable instead of failing, and Orvlet itself is never a target.
import assert from "node:assert/strict";
import test from "node:test";
import {
  readFocusedSelectionWith,
  sameFocusedSelection,
} from "../packages/desktop/src/main/computerUse/computerUseFocusedSelection.ts";
import {
  ComputerUseHelperError,
  type ComputerUseHelperClient,
} from "../packages/desktop/src/main/computerUse/computerUseHelperClient.ts";

const digest = "a".repeat(64);

function fakeHelper(answers: Record<string, unknown | ((params: Record<string, unknown>) => unknown)>) {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const helper: ComputerUseHelperClient = {
    async request(method, params) {
      calls.push({ method, params });
      if (!(method in answers)) throw new ComputerUseHelperError("unknown_method", `Unknown method '${method}'.`);
      const answer = answers[method];
      if (answer instanceof Error) throw answer;
      return typeof answer === "function" ? (answer as (params: Record<string, unknown>) => unknown)(params) : answer;
    },
    async terminate() {},
    async closeIdle() {
      return "absent";
    },
    isRunning: () => true,
  };
  return { helper, calls };
}

const policy = { isOrvlet: (app: { pid?: number }) => app.pid === 1 };
const front = { app: { name: "TextEdit", bundleId: "com.apple.TextEdit", pid: 4242 } };
const selection = { state: "selection", role: "AXTextArea", element: "77", location: 10, length: 5, sha256: digest };

test("reads the app in front: its focused element, range and selected-text digest", async () => {
  const { helper, calls } = fakeHelper({ permissions: { accessibility: true }, frontmostWindow: front, focusedSelection: selection });
  const reading = await readFocusedSelectionWith(helper, policy);
  assert.deepEqual(reading, { kind: "selection", pid: 4242, appName: "TextEdit", element: "77", location: 10, length: 5, sha256: digest });
  assert.deepEqual(calls.map((call) => call.method), ["permissions", "frontmostWindow", "focusedSelection"]);
  assert.deepEqual(calls[2]!.params, { app: "pid:4242" });

  const again = await readFocusedSelectionWith(helper, policy, { pid: 4242, appName: "TextEdit" });
  assert.equal(sameFocusedSelection(reading as Extract<typeof reading, { kind: "selection" }>, again), true);
  assert.equal(calls.filter((call) => call.method === "frontmostWindow").length, 1, "a re-read targets the witnessed app, not the app in front");
});

test("an older helper without focusedSelection makes Replace unavailable instead of failing", async () => {
  const { helper } = fakeHelper({ permissions: { accessibility: true }, frontmostWindow: front });
  assert.deepEqual(await readFocusedSelectionWith(helper, policy), { kind: "unavailable", reason: "helper_unavailable", appName: "TextEdit" });
});

test("without Accessibility nothing is read and no permission is requested", async () => {
  const { helper, calls } = fakeHelper({ permissions: { accessibility: false }, frontmostWindow: front, focusedSelection: selection });
  assert.deepEqual(await readFocusedSelectionWith(helper, policy), { kind: "unavailable", reason: "accessibility_missing", appName: "TextEdit" });
  assert.ok(!calls.some((call) => call.method === "requestPermission" || call.method === "focusedSelection"));

  const revoked = fakeHelper({
    permissions: { accessibility: true },
    frontmostWindow: front,
    focusedSelection: new ComputerUseHelperError("accessibility_permission_missing", "missing"),
  });
  assert.deepEqual(await readFocusedSelectionWith(revoked.helper, policy), { kind: "unavailable", reason: "accessibility_missing", appName: "TextEdit" });
});

test("Orvlet in front, a password field and no selection are never witnessed", async () => {
  const orvlet = fakeHelper({ permissions: { accessibility: true }, frontmostWindow: { app: { name: "Orvlet", pid: 1 } }, focusedSelection: selection });
  assert.deepEqual(await readFocusedSelectionWith(orvlet.helper, policy), { kind: "unavailable", reason: "orvlet_frontmost", appName: "Orvlet" });
  assert.ok(!orvlet.calls.some((call) => call.method === "focusedSelection"));

  const secure = fakeHelper({ permissions: { accessibility: true }, frontmostWindow: front, focusedSelection: { state: "secure" } });
  assert.deepEqual(await readFocusedSelectionWith(secure.helper, policy), { kind: "unavailable", reason: "secure", appName: "TextEdit" });

  const none = fakeHelper({ permissions: { accessibility: true }, frontmostWindow: front, focusedSelection: { state: "none" } });
  assert.deepEqual(await readFocusedSelectionWith(none.helper, policy), { kind: "unavailable", reason: "no_selection", appName: "TextEdit" });

  const malformed = fakeHelper({ permissions: { accessibility: true }, frontmostWindow: front, focusedSelection: { ...selection, sha256: "nope" } });
  assert.deepEqual(await readFocusedSelectionWith(malformed.helper, policy), { kind: "unavailable", reason: "no_selection", appName: "TextEdit" });
});

test("a changed range, text, element or app is not the same selection", () => {
  const witness = { kind: "selection" as const, pid: 4242, appName: "TextEdit", element: "77", location: 10, length: 5, sha256: digest };
  assert.equal(sameFocusedSelection(witness, { ...witness }), true);
  for (const change of [{ location: 11 }, { length: 6 }, { sha256: "b".repeat(64) }, { element: "78" }, { pid: 4243 }]) {
    assert.equal(sameFocusedSelection(witness, { ...witness, ...change }), false, JSON.stringify(change));
  }
  assert.equal(sameFocusedSelection(witness, { kind: "unavailable", reason: "no_selection" }), false);
});
