// Approval prompts and transcript labels for the Computer Use element tools (specs/computer-use.md,
// "Finding controls" and "Element actions"): the prompt names the app, the exact action, the value
// that will be set and the keys held during a click.
// Run: cd packages/ui && node --import tsx --test test/computerUseElementsPresentation.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import enUS from "../src/i18n/locales/en-US.js";
import { describePermissionRequest, formatPermissionSummary } from "../src/lib/permissionPresentation.js";
import { CUA_TOOL_SUMMARY_IDS } from "../src/ToolCallBlocks/renderers/cuaSummaryMessages.js";

const messages: Record<string, string> = enUS;
function format({ id }: { id: string }, values?: Record<string, string | number>): string {
  const template = messages[id];
  assert.ok(template, `missing English message ${id}`);
  let text = template;
  for (const [key, value] of Object.entries(values ?? {})) text = text.replaceAll(`{${key}}`, String(value));
  return text;
}

const targets = (presentation: ReturnType<typeof describePermissionRequest>) =>
  presentation.targets.map((entry) => [format(entry.label), entry.value]);

test("set value shows the value that will replace the field", () => {
  const presentation = describePermissionRequest({ toolName: "computer_use_set_value", input: { app: "Notes", element_index: 4, value: "Groceries" } });
  assert.equal(formatPermissionSummary(presentation, format), "Set the value of a field in Notes: Groceries");
  assert.deepEqual(targets(presentation), [["App", "Notes"], ["Text", "Groceries"]]);
});

test("perform action names the control action; hover and finding have their own wording", () => {
  const action = describePermissionRequest({ toolName: "computer_use_perform_action", input: { app: "Finder", element_index: 2, action: "show_menu" } });
  assert.equal(format(action.action, action.action.values), "Use a control in Finder without bringing it to the front");
  assert.deepEqual(targets(action), [["App", "Finder"], ["Control action", "show menu"]]);
  const hover = describePermissionRequest({ toolName: "computer_use_hover", input: { app: "Finder", x: 1, y: 2 } });
  assert.equal(format(hover.action, hover.action.values), "Move the pointer over Finder");
  for (const toolName of ["computer_use_find_elements", "computer_use_find_text"]) {
    const read = describePermissionRequest({ toolName, input: { app: "Finder", query: "Downloads" } });
    assert.equal(format(read.action, read.action.values), "Look at the window of Finder", toolName);
  }
});

test("a click with held modifiers lists the keys", () => {
  const click = describePermissionRequest({ toolName: "computer_use_click", input: { app: "Finder", x: 1, y: 2, modifiers: ["cmd", "shift"] } });
  assert.deepEqual(targets(click), [["App", "Finder"], ["Keys held during the click", "cmd+shift"]]);
});

test("the transcript has labels for the new tools", () => {
  for (const id of [CUA_TOOL_SUMMARY_IDS.find_elements, CUA_TOOL_SUMMARY_IDS.find_text, CUA_TOOL_SUMMARY_IDS.mouse_move, CUA_TOOL_SUMMARY_IDS.perform_action, CUA_TOOL_SUMMARY_IDS.set_value]) {
    assert.ok(id && messages[id], id);
  }
});
