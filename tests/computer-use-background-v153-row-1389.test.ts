import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createComputerUseToolEntries } from "../apps/orvlet-cli/packages/core/src/tool/handlers/computer-use.ts";
import {
  formatBackgroundObservation,
  readBackgroundObservation,
  withBackgroundReport,
} from "../apps/orvlet-cli/packages/core/src/tool/handlers/computer-use-background-report.ts";

const helperSourcePath = process.env.ORVLET_COMPUTER_USE_SOURCE
  ?? fileURLToPath(new URL("../packages/desktop/native/computer-use/main.swift", import.meta.url));
const helperSource = readFileSync(helperSourcePath, "utf8");

function sourceBetween(start: string, end: string): string {
  const startIndex = helperSource.indexOf(start);
  const endIndex = helperSource.indexOf(end, startIndex + start.length);
  assert.notEqual(startIndex, -1, `missing source anchor: ${start}`);
  assert.notEqual(endIndex, -1, `missing source anchor: ${end}`);
  return helperSource.slice(startIndex, endIndex);
}

test("pressable single-click uses AXPress without activating the app or falling back to events", () => {
  const click = sourceBetween("func click(_ params: ClickParams)", "func postKey(");
  const pressPath = sourceBetween("if let index = params.elementIndex", "let point = try actionPoint");

  assert.match(click, /AXUIElementPerformAction\(target, kAXPressAction/);
  assert.doesNotMatch(pressPath, /focus\(app\)/);
  assert.match(pressPath, /guard .*== \.success else/);
  assert.match(pressPath, /throw HelperError\(code: "internal"/);
  assert.ok(click.indexOf("AXUIElementPerformAction(target") < click.indexOf("let point = try actionPoint"));
  assert.ok(click.indexOf("let point = try actionPoint") < click.indexOf("try await focus(app)"));
  assert.match(click.slice(click.indexOf("let point = try actionPoint")), /postMouse\(/);
});

test("menu item AXPress does not raise the target app", () => {
  const selection = sourceBetween("func selectMenuItem(_ params: SelectMenuItemParams)", "// MARK: - Zoom");

  assert.doesNotMatch(selection, /focus\(app\)/);
  assert.match(selection, /AXUIElementPerformAction\(item\.element, kAXPressAction/);
});


test("background observation reads state only and never activates, focuses, posts events or writes the clipboard", () => {
  const snapshot = sourceBetween("func backgroundSnapshot(target app: NSRunningApplication)", "func performBackgroundAction(");
  const perform = sourceBetween("func performBackgroundAction(", "func postMouse(");
  for (const body of [snapshot, perform]) {
    assert.doesNotMatch(body, /focus\(|activate\(|kAXRaiseAction|postKey\(|postMouse\(|CGEvent\(|\.post\(/);
    assert.doesNotMatch(body, /clearContents|setString|setData|writeObjects|kAXFocused/);
  }
  assert.match(snapshot, /NSPasteboard\.general\.changeCount/);
  assert.match(snapshot, /NSWorkspace\.shared\.frontmostApplication/);
  assert.match(snapshot, /NSEvent\.mouseLocation/);
  assert.match(perform, /backgroundTargetTerminatedError/);
  assert.match(perform, /observeBackgroundAction\(before: before, after: after/);
});

test("both background branches and menu selection report their observation", () => {
  const click = sourceBetween("func click(_ params: ClickParams)", "func postKey(");
  assert.match(
    click,
    /if params\.background == true \{\s*let snapshot = try approvedSnapshot\(for: app\)\s*let observation = try await performBackgroundAction\(on: app\) \{\s*try verifyApprovedWindow\(app, snapshot: snapshot\)\s*try verifyElementInApprovedWindow\(target, app: app, snapshot: snapshot\)\s*guard AXUIElementPerformAction\(target, kAXPressAction as CFString\) == \.success else \{\s*throw HelperError\(code: "background_action_unavailable"[\s\S]*?return ActionResult\(performed: "press", x: nil, y: nil, background: observation\)/,
  );
  // The background branch returns before the foreground press and before any pointer path.
  assert.ok(click.indexOf("performBackgroundAction(on: app)") < click.indexOf('throw HelperError(code: "internal"'));
  assert.ok(click.indexOf("performBackgroundAction(on: app)") < click.indexOf("let point = try actionPoint"));
  const text = sourceBetween("func typeText(_ params: TypeTextParams)", "func pressKey(");
  assert.match(text, /performBackgroundAction\(on: app\)[\s\S]*kAXSelectedTextAttribute[\s\S]*background: observation\)/);
  const selection = sourceBetween("func selectMenuItem(_ params: SelectMenuItemParams)", "// MARK: - Zoom");
  assert.match(selection, /performBackgroundAction\(on: app\)/);
  assert.match(selection, /background: observation\)/);
  assert.doesNotMatch(selection, /focus\(app\)/);
});

test("explicit background paths cannot fall through to pointer or keyboard input", () => {
  const click = sourceBetween("func click(_ params: ClickParams)", "func postKey(");
  assert.match(click, /if params\.background == true \{\s*throw HelperError\(code: "background_action_unavailable"/);
  assert.ok(click.indexOf('"background_action_unavailable"') < click.indexOf("let point = try actionPoint"));
  const text = sourceBetween("func typeText(_ params: TypeTextParams)", "func pressKey(");
  const background = text.slice(text.indexOf("if params.background == true"), text.indexOf("guard params.elementIndex == nil"));
  assert.match(background, /AXUIElementIsAttributeSettable/);
  assert.match(background, /AXUIElementSetAttributeValue\(target, kAXSelectedTextAttribute/);
  assert.match(background, /AXSecureTextField/);
  assert.doesNotMatch(background, /focus\(|postKey\(|CGEvent\(|postMouse\(|kAXFocused/);
  assert.doesNotMatch(background, /kAXValueAttribute/);
});

// ── Reporting the observation to the model (agent side) ──

const quietObservation = {
  frontmostAppBefore: "Notes",
  frontmostAppAfter: "Notes",
  frontmostChanged: false,
  targetBecameFrontmost: false,
  pointerMoved: false,
  clipboardChanged: false,
  targetTerminated: false,
};

function tools() {
  return Object.fromEntries(
    createComputerUseToolEntries({ allowedApps: [] }).map((entry) => [entry.metadata.name, entry]),
  );
}

function contextReturning(result: unknown) {
  return {
    sessionId: "s",
    toolCallId: "t",
    abortSignal: new AbortController().signal,
    computerUsePort: { async execute() { return { ok: true, result }; } },
  } as never;
}

test("an unchanged background action says the frontmost app, pointer and clipboard stayed as they were", () => {
  assert.equal(
    formatBackgroundObservation("TextEdit", quietObservation),
    "Orvlet did not activate TextEdit; Notes stayed in front. The pointer did not move. The clipboard was not changed.",
  );
});

test("changes around a background action are reported, never hidden", () => {
  const selfActivated = formatBackgroundObservation("TextEdit", {
    ...quietObservation, frontmostAppAfter: "TextEdit", frontmostChanged: true, targetBecameFrontmost: true,
    clipboardChanged: true, pointerMoved: true,
  });
  assert.match(selfActivated, /TextEdit brought itself to the front in response; Orvlet did not activate it\./);
  assert.match(selfActivated, /The pointer moved while the action ran; Orvlet sent no pointer events\./);
  assert.match(selfActivated, /The clipboard changed while the action ran; Orvlet did not use the clipboard\./);
  const userSwitched = formatBackgroundObservation("TextEdit", {
    ...quietObservation, frontmostAppAfter: "Safari", frontmostChanged: true, targetTerminated: true,
  });
  assert.match(userSwitched, /The frontmost app changed from Notes to Safari while the action ran; Orvlet did not change it\./);
  assert.match(userSwitched, /TextEdit quit after the action\./);
});

test("malformed or hostile observations are ignored or sanitized", () => {
  assert.equal(readBackgroundObservation({ performed: "press" }), undefined);
  assert.equal(readBackgroundObservation({ background: { frontmostChanged: "no" } }), undefined);
  assert.equal(readBackgroundObservation(null), undefined);
  assert.equal(withBackgroundReport("Clicked.", "TextEdit", { performed: "left_click", x: 1, y: 2 }), "Clicked.");
  const sanitized = formatBackgroundObservation("TextEdit", {
    ...quietObservation, frontmostAppBefore: "Notes\u0007\u001b[31m",
  });
  assert.ok(
    ![...sanitized].some((character) => {
      const code = character.codePointAt(0)!;
      return code <= 0x1f || (code >= 0x7f && code <= 0x9f);
    }),
    "no control characters reach the model",
  );
  assert.match(sanitized, /Notes\[31m stayed in front/);
});

test("the click, type-text and menu tools return the background report to the model", async () => {
  const observation = { ...quietObservation, frontmostAppBefore: "Mail", frontmostAppAfter: "Mail" };
  const click = await tools()["computer_use_click"]!.handler(
    { app: "TextEdit", element_index: 2, background: true },
    contextReturning({ performed: "press", background: observation }),
  ) as { text: string };
  assert.equal(
    click.text,
    "Pressed element 2 in TextEdit in the background. Orvlet did not activate TextEdit; Mail stayed in front. The pointer did not move. The clipboard was not changed.",
  );
  const typed = await tools()["computer_use_type_text"]!.handler(
    { app: "TextEdit", element_index: 3, background: true, text: "hello" },
    contextReturning({ performed: "background_type_text", background: { ...observation, targetBecameFrontmost: true, frontmostChanged: true, frontmostAppAfter: "TextEdit" } }),
  ) as { text: string };
  assert.match(typed.text, /^Inserted 5 characters into the selected range of element 3 in TextEdit\. TextEdit brought itself to the front/);
  const menu = await tools()["computer_use_select_menu_item"]!.handler(
    { app: "TextEdit", path: ["Format", "Make Plain Text"] },
    contextReturning({ performed: "select_menu_item", path: ["Format", "Make Plain Text"], background: observation }),
  ) as { text: string };
  assert.match(menu.text, /^Chose Format > Make Plain Text in TextEdit\. Orvlet did not activate TextEdit; Mail stayed in front\./);
  const foreground = await tools()["computer_use_click"]!.handler(
    { app: "TextEdit", x: 10, y: 20 },
    contextReturning({ performed: "left_click", x: 10, y: 20 }),
  ) as { text: string };
  assert.equal(foreground.text, "Clicked (10, 20) in TextEdit.");
});

test("the Computer Use indicator and teach overlay never change which app is frontmost", () => {
  // Electron's setVisibleOnAllWorkspaces transforms the process type (hiding Orvlet for a moment)
  // unless skipTransformProcessType is set; the row 1389 real-app run saw the front move to
  // another app when the indicator first appeared.
  for (const relative of ["computerUseIndicator.ts", "teachOverlayWindow.ts"]) {
    const source = readFileSync(
      fileURLToPath(new URL(`../packages/desktop/src/main/computerUse/${relative}`, import.meta.url)),
      "utf8",
    );
    const calls = [...source.matchAll(/setVisibleOnAllWorkspaces\(([^)]*)\)/gu)].map((match) => match[1]);
    assert.ok(calls.length > 0, `${relative} sets all-Spaces visibility`);
    for (const call of calls) assert.match(call, /skipTransformProcessType: true/u, `${relative}: ${call}`);
    assert.match(source, /showInactive\(\)/u, `${relative} shows without activating`);
  }
});
