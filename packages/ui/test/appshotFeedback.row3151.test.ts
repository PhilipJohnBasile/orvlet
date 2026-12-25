import assert from "node:assert/strict";
import { test } from "node:test";
import {
  PENDING_APPSHOTS_KEY,
  addPendingAppshot,
  readPendingAppshots,
  removePendingAppshot,
  runAppshotFeedback,
} from "../src/lib/appshotFeedback.js";

function memory() {
  const data = new Map<string, string>();
  return { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => void data.set(key, value), removeItem: (key: string) => void data.delete(key) } as unknown as Storage;
}

test("row 3151: a capture with no composer is kept until it is saved to a draft", () => {
  const store = memory();
  addPendingAppshot("a", { ok: true, data: "AAAA" }, 1, store);
  addPendingAppshot("b", { ok: true, data: "BBBB" }, 2, store);
  assert.deepEqual(readPendingAppshots(store).map((entry) => entry.id), ["a", "b"]);
  removePendingAppshot("a", store);
  assert.deepEqual(readPendingAppshots(store).map((entry) => entry.id), ["b"]);
  assert.ok(store.getItem(PENDING_APPSHOTS_KEY));
});

test("row 3151: at most five pending captures are kept and corrupt storage reads as none", () => {
  const store = memory();
  for (let index = 0; index < 8; index += 1) addPendingAppshot(`p${index}`, { ok: true }, index, store);
  assert.deepEqual(readPendingAppshots(store).map((entry) => entry.id), ["p3", "p4", "p5", "p6", "p7"]);
  store.setItem(PENDING_APPSHOTS_KEY, "not json");
  assert.deepEqual(readPendingAppshots(store), []);
});

// Each feedback kind is its own switch (specs/appshots.md): turning one off changes only it.
function fakeDoc() {
  const appended: Array<{ tag: string; attrs: Record<string, string> }> = [];
  const doc = {
    body: { appendChild: (node: { tagName: string; attributes: Record<string, string>; remove(): void }) => void appended.push({ tag: node.tagName, attrs: node.attributes }) },
    createElement: (tag: string) => {
      const node = {
        tagName: tag,
        attributes: {} as Record<string, string>,
        style: {} as Record<string, string>,
        src: "",
        setAttribute(name: string, value: string) {
          this.attributes[name] = value;
        },
        remove() {},
      };
      return node;
    },
  };
  return { doc: doc as unknown as Document, appended };
}

test("row 3151: sound, flash and fly-in are independent — each switch shows only its own feedback", () => {
  const previousRaf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = (cb: () => void) => cb();
  try {
    assert.deepEqual(runAppshotFeedback({ sound: false, flash: true, flyIn: false }, "u", fakeDoc().doc), ["flash"]);
    assert.deepEqual(runAppshotFeedback({ sound: false, flash: false, flyIn: true }, "u", fakeDoc().doc), ["flyIn"]);
    assert.deepEqual(runAppshotFeedback({ sound: false, flash: false, flyIn: false }, "u", fakeDoc().doc), []);
    assert.deepEqual(runAppshotFeedback({ sound: true, flash: true, flyIn: true }, "u", fakeDoc().doc), ["sound", "flash", "flyIn"]);
    const { doc, appended } = fakeDoc();
    runAppshotFeedback({ sound: false, flash: true, flyIn: true }, "thumb-url", doc);
    assert.deepEqual(
      appended.map((entry) => [entry.tag, entry.attrs["data-appshot-flash"] ?? entry.attrs["data-appshot-flyin"]]),
      [
        ["div", "true"],
        ["img", "true"],
      ],
      "flash is the white overlay and fly-in is the thumbnail image, added only when each is on",
    );
  } finally {
    if (previousRaf === undefined) delete (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame;
    else globalThis.requestAnimationFrame = previousRaf;
  }
});
