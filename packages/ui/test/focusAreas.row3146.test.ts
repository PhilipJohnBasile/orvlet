import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { currentFocusArea, cycleFocusArea, listFocusAreas, nextFocusAreaIndex, resolveSidebarRowKey } from "../src/lib/focusAreas.js";

test("Shift+F6 from the nested composer reaches the current approval without answering it", () => {
  const dom = new JSDOM(`
    <aside data-focus-area="sidebar"><button>New task</button></aside>
    <main data-focus-area="conversation">
      <section data-focus-area="approval">
        <button>Explain</button><button role="option" tabindex="-1">Always</button>
        <button role="option" tabindex="0" id="once">Once</button><textarea id="note"></textarea>
      </section>
      <form data-focus-area="composer"><button>Attach</button><textarea id="draft"></textarea></form>
      <section data-focus-area="approval" inert><button>Unavailable</button></section>
    </main>
    <aside data-focus-area="approval"><button>Outside task</button></aside>
    <aside data-focus-area="settings-list" hidden><button>Settings</button></aside>
  `);
  try {
    const doc = dom.window.document;
    dom.window.HTMLElement.prototype.getBoundingClientRect = () => new dom.window.DOMRect(0, 0, 50, 20);
    let clicks = 0;
    doc.addEventListener("click", () => clicks++);
    doc.getElementById("draft")!.focus();
    const areas = listFocusAreas(doc);
    assert.equal(currentFocusArea(areas, doc.activeElement)?.dataset.focusArea, "composer");
    assert.deepEqual(areas.map((area) => area.dataset.focusArea), ["sidebar", "conversation", "approval", "composer"]);
    assert.equal(cycleFocusArea(-1, doc), "approval");
    assert.equal(doc.activeElement?.id, "once");
    doc.getElementById("note")!.focus();
    assert.equal(cycleFocusArea(1, doc), "composer");
    assert.equal(doc.activeElement?.id, "draft");
    assert.equal(cycleFocusArea(-1, doc), "approval");
    assert.equal(doc.activeElement?.id, "note");
    assert.equal(cycleFocusArea(-1, doc), "conversation");
    assert.equal(doc.activeElement?.tagName, "MAIN");
    const sibling = doc.createElement("section");
    sibling.dataset.focusArea = "composer";
    sibling.innerHTML = '<button>Attach</button><textarea id="second"></textarea>';
    doc.body.append(sibling);
    doc.getElementById("second")!.focus();
    assert.equal(cycleFocusArea(-1, doc), "composer");
    assert.equal(doc.activeElement?.id, "draft", "the sibling did not overwrite the first composer's focus");
    assert.equal(cycleFocusArea(1, doc), "composer");
    assert.equal(doc.activeElement?.id, "second");
    doc.querySelector("[hidden]")!.removeAttribute("hidden");
    assert.equal(cycleFocusArea(1, doc), "settings-list");
    assert.equal(clicks, 0);
  } finally {
    dom.window.close();
  }
});

test("row 3146: F6 order wraps in both directions", () => {
  assert.equal(nextFocusAreaIndex(4, 3, 1), 0);
  assert.equal(nextFocusAreaIndex(4, 0, -1), 3);
  assert.equal(nextFocusAreaIndex(4, -1, 1), 0);
  assert.equal(nextFocusAreaIndex(4, -1, -1), 3);
  assert.equal(nextFocusAreaIndex(0, -1, 1), -1);
});

test("row 3146: sidebar row keys", () => {
  const key = (name: string, extra: Partial<{ shiftKey: boolean; ctrlKey: boolean; metaKey: boolean; altKey: boolean }> = {}) =>
    resolveSidebarRowKey({ key: name, shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, ...extra });
  assert.equal(key("ArrowDown"), "next");
  assert.equal(key("ArrowUp"), "previous");
  assert.equal(key("ArrowRight"), "expand");
  assert.equal(key("ArrowLeft"), "collapse");
  assert.equal(key("F2"), "rename");
  assert.equal(key("F10", { shiftKey: true }), "menu");
  assert.equal(key("F10"), null);
  assert.equal(key("ArrowDown", { metaKey: true }), null);
});
