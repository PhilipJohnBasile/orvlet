import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { SNAPSHOT_SCRIPT, ELEMENT_AT_POINT_SCRIPT } from "../packages/desktop/src/main/browserView/browserCommandScripts.ts";

const sensitive = [
  ['type="password"', "input"],
  ['autocomplete="current-password"', "input"],
  ['autocomplete="section-account new-password"', "input"],
  ['autocomplete="one-time-code"', "input"],
  ['autocomplete="section-checkout billing cc-number"', "input"],
  ['autocomplete="CC-CSC"', "input"],
  ['autocomplete="cc-exp"', "input"],
  ['autocomplete="new-password"', "textarea"],
];

test("embedded snapshot and element-at-point mask sensitive values without mutating fields", () => {
  const html = sensitive.map(([attrs, tag], index) =>
    tag === "textarea" ? `<textarea id="s${index}" ${attrs}>synthetic-${index}</textarea>` :
      `<input id="s${index}" ${attrs} value="synthetic-${index}">`,
  ).join("") + '<input id="ordinary" value="find this"><input id="empty" type="password"><select id="card-select" autocomplete="cc-number"><optgroup label="synthetic-group"><option role="option" selected aria-label="synthetic-option-label" title="synthetic-option-title">synthetic-card-selection</option></optgroup></select>';
  const dom = new JSDOM(html, { url: "https://example.test", runScripts: "outside-only" });
  try {
    const win = dom.window;
    win.HTMLElement.prototype.getBoundingClientRect = () => ({ x: 0, y: 0, top: 0, left: 0, bottom: 20, right: 100, width: 100, height: 20, toJSON() {} });
    const snapshot = win.eval(SNAPSHOT_SCRIPT());
    assert.equal(JSON.stringify(snapshot).includes("synthetic-"), false, "snapshot excludes every sensitive field value and option label");
    for (let index = 0; index < sensitive.length; index++) {
      const element = win.document.getElementById(`s${index}`) as HTMLInputElement;
      assert.equal(snapshot.elements.find((item: { attributes: { id: string } }) => item.attributes?.id === element.id).value, "[REDACTED]");
      win.document.elementFromPoint = () => element;
      const point = win.eval(ELEMENT_AT_POINT_SCRIPT(1, 1));
      assert.equal(point.value, "[REDACTED]");
      assert.doesNotMatch(JSON.stringify(point), /synthetic-/);
      assert.equal(element.value, `synthetic-${index}`);
    }
    assert.equal(snapshot.elements.find((item: { attributes: { id: string } }) => item.attributes?.id === "ordinary").value, "find this");
    assert.equal(snapshot.elements.find((item: { attributes: { id: string } }) => item.attributes?.id === "empty").value, undefined);
    const option = win.document.querySelector("option")!;
    win.document.elementFromPoint = () => option;
    assert.equal(JSON.stringify(win.eval(ELEMENT_AT_POINT_SCRIPT(1, 1))).includes("synthetic-"), false, "element-at-point excludes option text and accessible names");
  } finally { dom.window.close(); }
});
