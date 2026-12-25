import assert from "node:assert/strict";
import test from "node:test";
import { DesignMarkupEditError, listDesignMarkupPartIds, replaceDesignMarkupElement } from "../src/design-markup-edit.ts";

const base = '<!doctype html><title>T</title><body><header id="top">Old</header><p id="keep">Keep</p><img id="logo" src="a.png"></body>';
const variant = '<!-- x --><!doctype html><title>V</title><body><header id="top"><h1 id="t">New <b>head</b></h1></header><p id="keep">Other</p><img id="logo" src="b.png"><script id="s">1</script></body>';

test("the same-id element is replaced by the variant's outer HTML and the rest is unchanged", () => {
  assert.equal(replaceDesignMarkupElement(base, variant, "top"), base.replace('<header id="top">Old</header>', '<header id="top"><h1 id="t">New <b>head</b></h1></header>'));
  assert.equal(replaceDesignMarkupElement(base, variant, "logo"), base.replace('src="a.png"', 'src="b.png"'));
});

test("missing ids, duplicates, scripts and page-level elements are refused", () => {
  assert.throws(() => replaceDesignMarkupElement(base, variant, "nope"), DesignMarkupEditError);
  assert.throws(() => replaceDesignMarkupElement(base, `${variant}<p id="keep">dup</p>`, "keep"), /unique id/u);
  assert.throws(() => replaceDesignMarkupElement(base, variant, "s"), DesignMarkupEditError);
  const evil = '<body><header id="top"><script>alert(1)</script></header></body>';
  assert.throws(() => replaceDesignMarkupElement(base, evil, "top"), /script/u);
});

test("part ids list the borrowable elements in order", () => {
  assert.deepEqual(listDesignMarkupPartIds(variant), ["top", "t", "keep", "logo"]);
});
