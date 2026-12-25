import assert from "node:assert/strict";
import test from "node:test";
import { DesignMarkupEditError, editDesignMarkupElement } from "../src/design-markup-edit.ts";

const page = '<!doctype html><title>T</title><body><h1 id="hero">Sunrise <b>Bakery</b></h1><p id="tag" class="x">Fresh bread</p><button id="cta">Order</button><img id="logo" src="a.png"><p id="tag2">Keep</p></body>';

test("text of a plain element is replaced, escaped, and nothing else changes", () => {
  const next = editDesignMarkupElement(page, "tag", { type: "text", text: "Baked <daily> & fresh" });
  assert.equal(next, page.replace("Fresh bread", "Baked &lt;daily&gt; &amp; fresh"));
});

test("an element with child elements, a script or a missing or duplicate id is refused", () => {
  assert.throws(() => editDesignMarkupElement(page, "hero", { type: "text", text: "x" }), DesignMarkupEditError);
  assert.throws(() => editDesignMarkupElement(page, "nope", { type: "text", text: "x" }), /not in the file/u);
  assert.throws(() => editDesignMarkupElement(`${page}<p id="cta">dup</p>`, "cta", { type: "delete" }), /unique id/u);
});

test("delete removes the element with its content, including a void element", () => {
  assert.equal(editDesignMarkupElement(page, "cta", { type: "delete" }), page.replace("<button id=\"cta\">Order</button>", ""));
  assert.equal(editDesignMarkupElement(page, "logo", { type: "delete" }), page.replace('<img id="logo" src="a.png">', ""));
});

test("a style edit adds or merges move/resize declarations in the opening tag only", () => {
  const moved = editDesignMarkupElement(page, "tag", { type: "style", properties: { transform: "translate(12px, -4.5px)" } });
  assert.equal(moved, page.replace('<p id="tag" class="x">', '<p id="tag" class="x" style="transform: translate(12px, -4.5px)">'));
  const resized = editDesignMarkupElement(moved, "tag", { type: "style", properties: { width: "200px", height: "40px" } });
  assert.match(resized, /style="transform: translate\(12px, -4\.5px\); width: 200px; height: 40px"/u);
  const again = editDesignMarkupElement(resized, "tag", { type: "style", properties: { transform: "translate(1px, 2px)" } });
  assert.match(again, /style="width: 200px; height: 40px; transform: translate\(1px, 2px\)"/u);
  assert.ok(again.endsWith(page.slice(page.indexOf("Fresh bread"))));
  const withStyle = '<body><div id="a" style=\'color: red; width: 5px\'>x</div></body>';
  assert.equal(editDesignMarkupElement(withStyle, "a", { type: "style", properties: { width: "9px" } }), '<body><div id="a" style=\'color: red; width: 9px\'>x</div></body>');
  assert.equal(editDesignMarkupElement(page, "logo", { type: "style", properties: { width: "10px" } }), page.replace('<img id="logo" src="a.png">', '<img id="logo" src="a.png" style="width: 10px">'));
});

test("a style edit refuses other properties, unsafe values and scripts", () => {
  for (const properties of [{ color: "red" }, { width: "10px; background:url(x)" }, { width: "calc(1px)" }, { transform: "rotate(1deg)" }, { width: "999999px" }, {}]) {
    assert.throws(() => editDesignMarkupElement(page, "tag", { type: "style", properties } as never), DesignMarkupEditError);
  }
  assert.throws(() => editDesignMarkupElement('<script id="s">1</script>', "s", { type: "style", properties: { width: "1px" } }), /cannot be moved/u);
});

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAHnOcQAAAAABJRU5ErkJggg==";

test("image-src sets only the img src to a png/jpeg/gif/webp data URI", () => {
  const uri = `data:image/png;base64,${PNG}`;
  assert.equal(editDesignMarkupElement(page, "logo", { type: "image-src", src: uri }), page.replace('src="a.png"', `src="${uri}"`));
  const bare = '<body><img id="i"></body>';
  assert.equal(editDesignMarkupElement(bare, "i", { type: "image-src", src: uri }), `<body><img id="i" src="${uri}"></body>`);
  for (const type of ["jpeg", "gif", "webp"]) assert.doesNotThrow(() => editDesignMarkupElement(page, "logo", { type: "image-src", src: `data:image/${type};base64,${PNG}` }));
});

test("image-src refuses other schemes, svg, bad base64, non-img elements and oversize data", () => {
  const bad = ["http://x/a.png", "file:///a.png", "javascript:alert(1)", `data:image/svg+xml;base64,${PNG}`, `data:text/html;base64,${PNG}`, "data:image/png;base64,@@@@", "data:image/png;base64,abc", `data:image/png;base64,${PNG}" onerror="x`];
  for (const src of bad) assert.throws(() => editDesignMarkupElement(page, "logo", { type: "image-src", src }), DesignMarkupEditError);
  assert.throws(() => editDesignMarkupElement(page, "tag", { type: "image-src", src: `data:image/png;base64,${PNG}` }), /Only an image/u);
  assert.throws(() => editDesignMarkupElement(page, "logo", { type: "image-src", src: `data:image/png;base64,${"A".repeat(4 * 210_000)}` }), /larger than 600 KB/u);
});
