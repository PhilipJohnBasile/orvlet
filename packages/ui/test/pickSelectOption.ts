// Chooses an option in the app's Select the way a keyboard user does: open it from its trigger,
// then activate the option with that text. Import domGlobals.js first.
import assert from "node:assert/strict";
import { act } from "react";

export async function pickSelectOption(trigger: Element, text: string) {
  const view = trigger.ownerDocument.defaultView!;
  assert.equal(trigger.getAttribute("role"), "combobox", "the control is a Select trigger");
  await act(async () => void trigger.dispatchEvent(new view.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
  const options = [...trigger.ownerDocument.querySelectorAll('[role="option"]')];
  const option = options.find((entry) => entry.textContent?.trim() === text);
  assert.ok(option, `${text} is one of: ${options.map((entry) => entry.textContent?.trim()).join(", ")}`);
  await act(async () => void option.dispatchEvent(new view.MouseEvent("click", { bubbles: true })));
}
