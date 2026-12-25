import assert from "node:assert/strict";
import { test } from "node:test";
import { parseShortcutRules, parseWhenExpression, resolveRuleCommand } from "@orvlet/shared/shortcut-rules";

test("row 3194: when expressions with !, && and ||", () => {
  const expr = parseWhenExpression("terminalFocus && !turnRunning || (composerFocus && isDesktop)");
  assert.ok(expr.ok);
  if (!expr.ok) return;
  assert.equal(expr.evaluate({ terminalFocus: true }), true);
  assert.equal(expr.evaluate({ terminalFocus: true, turnRunning: true }), false);
  assert.equal(expr.evaluate({ composerFocus: true, isDesktop: true }), true);
  assert.equal(expr.evaluate({ composerFocus: true }), false);
  assert.equal(parseWhenExpression("nope").ok, false);
  assert.equal(parseWhenExpression("terminalFocus &&").ok, false);
  assert.equal(parseWhenExpression("(composerFocus").ok, false);
  assert.equal(parseWhenExpression("a $ b").ok, false);
});

test("row 3194: the last matching rule wins and invalid rules are ignored", () => {
  const { rules, issues } = parseShortcutRules(
    JSON.stringify([
      { key: "CmdOrCtrl+k", command: "toggleSidebar" },
      { key: "CmdOrCtrl+k", command: "toggleTerminal", when: "terminalFocus" },
      { key: "CmdOrCtrl+k", command: "doesNotExist" },
      { key: "not a key", command: "toggleSidebar" },
      { key: "CmdOrCtrl+j", command: "toggleSidebar", when: "bogus" },
    ]),
  );
  assert.equal(rules.length, 2);
  assert.equal(issues.length, 3);
  const matches = (key: string) => key === "CmdOrCtrl+k";
  assert.equal(resolveRuleCommand(rules, matches, { terminalFocus: true }), "toggleTerminal");
  assert.equal(resolveRuleCommand(rules, matches, {}), "toggleSidebar");
  assert.equal(resolveRuleCommand(rules, (key) => key === "x", {}), null);
  assert.equal(parseShortcutRules("{").issues[0]!.index, -1);
});

test("row 3194: script.<id>.run commands are accepted and name the project action", async () => {
  const { parseShortcutRules, scriptCommandActionId } = await import("@orvlet/shared/shortcut-rules");
  const parsed = parseShortcutRules('[{"key":"Ctrl+Alt+Shift+k","command":"script.build-all.run"},{"key":"Ctrl+Alt+Shift+j","command":"script..run"},{"key":"Ctrl+Alt+Shift+l","command":"script.x.walk"}]');
  assert.deepEqual(parsed.rules.map((rule) => rule.command), ["script.build-all.run"]);
  assert.equal(parsed.issues.length, 2);
  assert.equal(scriptCommandActionId("script.build-all.run"), "build-all");
  assert.equal(scriptCommandActionId("openSettings"), null);
});
