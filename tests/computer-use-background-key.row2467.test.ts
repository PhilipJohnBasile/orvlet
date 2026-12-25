// Row 2467: background Computer Use input to an approved window (specs/computer-use-background-v153-row-2467.md).
// The schema refuses Command shortcuts in the background, the tool sends `background`, and the helper
// source keeps the approved-window re-check immediately before every background input.
// Run with: pnpm exec tsx --test tests/computer-use-background-key.row2467.test.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ComputerUsePressKeyInputSchema } from "../apps/orvlet-cli/packages/contracts/src/tools/computer-use.ts";
import { computerUseCommandSchema } from "../packages/shared/src/index.ts";
import { createComputerUseToolEntries } from "../apps/orvlet-cli/packages/core/src/tool/handlers/computer-use.ts";

const helperSource = readFileSync(
  fileURLToPath(new URL("../packages/desktop/native/computer-use/main.swift", import.meta.url)),
  "utf8",
);
const protocolSource = readFileSync(
  fileURLToPath(new URL("../packages/desktop/native/computer-use/Protocol.swift", import.meta.url)),
  "utf8",
);

function sourceBetween(start: string, end: string): string {
  const startIndex = helperSource.indexOf(start);
  const endIndex = helperSource.indexOf(end, startIndex + start.length);
  assert.notEqual(startIndex, -1, `missing source anchor: ${start}`);
  assert.notEqual(endIndex, -1, `missing source anchor: ${end}`);
  return helperSource.slice(startIndex, endIndex);
}

test("a background key is a non-Command key; the schema refuses shortcuts", () => {
  assert.ok(ComputerUsePressKeyInputSchema.safeParse({ app: "TextEdit", key: "tab", background: true }).success);
  assert.ok(ComputerUsePressKeyInputSchema.safeParse({ app: "TextEdit", key: "return", background: true }).success);
  assert.ok(ComputerUsePressKeyInputSchema.safeParse({ app: "TextEdit", key: "shift+tab", background: true }).success);
  for (const key of ["cmd+s", "command+a", "⌘S", "meta+q", "super+w"]) {
    assert.equal(ComputerUsePressKeyInputSchema.safeParse({ app: "TextEdit", key, background: true }).success, false, key);
    assert.ok(ComputerUsePressKeyInputSchema.safeParse({ app: "TextEdit", key }).success, `${key} stays available in the foreground`);
  }
  assert.ok(computerUseCommandSchema.safeParse({ method: "pressKey", app: "TextEdit", key: "tab", background: true }).success);
  assert.equal(
    computerUseCommandSchema.safeParse({ method: "pressKey", app: "TextEdit", key: "cmd+s", background: true }).success,
    false,
    "the command schema refuses it too",
  );
});

test("the press-key tool sends background and returns the background report", async () => {
  const observation = {
    frontmostAppBefore: "Notes", frontmostAppAfter: "Notes", frontmostChanged: false,
    targetBecameFrontmost: false, pointerMoved: false, clipboardChanged: false, targetTerminated: false,
  };
  let sent: unknown;
  const tools = Object.fromEntries(
    createComputerUseToolEntries({ allowedApps: [] }).map((entry) => [entry.metadata.name, entry]),
  );
  const context = {
    sessionId: "s",
    toolCallId: "t",
    abortSignal: new AbortController().signal,
    computerUsePort: {
      async execute(command: unknown) {
        sent = command;
        return { ok: true, result: { performed: "press_key_background", background: observation } };
      },
    },
  } as never;
  const result = await tools["computer_use_press_key"]!.handler(
    { app: "TextEdit", key: "tab", background: true },
    context,
  ) as { text: string };
  assert.deepEqual((sent as { command: unknown }).command, { method: "pressKey", app: "TextEdit", key: "tab", background: true });
  assert.match(result.text, /^Pressed tab in TextEdit\. Orvlet did not activate TextEdit; Notes stayed in front\./);
});

test("the helper re-checks the approved window immediately before each background input", () => {
  const state = sourceBetween("func getAppState(", "func takeScreenshot(");
  assert.match(state, /windowIdentity\(of: app, window: window, frame: axWindowFrame\)/);
  assert.match(state, /AppSnapshot\(id: snapshotId, pid: pid, elements: tree\.elements, mapping: mapping, window: identity\)/);

  const clickPress = sourceBetween("if let index = params.elementIndex", "let point = try actionPoint");
  assert.match(clickPress, /verifyApprovedWindow\(app, snapshot: snapshot\)/);
  assert.match(clickPress, /verifyElementInApprovedWindow\(target, app: app, snapshot: snapshot\)/);

  const text = sourceBetween("func typeText(_ params: TypeTextParams)", "func pressKey(");
  assert.match(text, /verifyApprovedWindow\(app, snapshot: snapshot\)/);
  assert.match(text, /verifyElementInApprovedWindow\(target, app: app, snapshot: snapshot\)/);

  const key = sourceBetween("func pressKey(_ params: PressKeyParams)", "func scroll(");
  const background = key.slice(key.indexOf("if params.background == true"), key.indexOf("try await focus(app)"));
  assert.match(background, /backgroundKeySupported\(combo\)/);
  assert.match(background, /approvedSnapshot\(for: app\)/);
  assert.match(background, /performBackgroundAction\(on: app\)/);
  assert.match(background, /verifyApprovedWindow\(app, snapshot: snapshot\)/);
  assert.match(background, /postKeyToPid\(combo\.keyCode, flags: flags, pid: app\.processIdentifier\)/);
  assert.doesNotMatch(background, /focus\(|activate\(|kAXRaiseAction|postMouse\(|\.post\(tap:/, "background keys never activate, raise or post to the event stream");
});

test("focus restore runs only after foreground input and yields to the user's switch", () => {
  const restore = sourceBetween("func restoreFocusIfUserDidNotSwitch(", "func backgroundSnapshot(");
  assert.match(restore, /shouldRestoreFocus\(/);
  assert.match(restore, /NSWorkspace\.shared\.frontmostApplication/);
  assert.match(restore, /activate\(previous\)/);
  const dispatcher = sourceBetween('case "pressKey":\n            let params = try decodeParams(PressKeyParams.self, from: request.params)', 'case "scroll":');
  assert.match(dispatcher, /if result\.background == nil \{\s*result\.after = await observeAfterAction\(params\.app\)\s*if let app = try\? resolveRunningApp\(params\.app\) \{ await restoreFocusIfUserDidNotSwitch\(target: app, previous: previous\) \}/);
  assert.match(protocolSource, /func shouldRestoreFocus\(/);
  assert.match(protocolSource, /frontmostAfter == targetPid/);
});
