import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Progress } from "../src/components/ui/progress.js";

test("progress exposes the same determinate value to assistive technology and the indicator", () => {
  for (const value of [0, 30, 100]) {
    const html = renderToStaticMarkup(createElement(Progress, { value, "aria-label": "Load" }));
    assert.match(html, new RegExp(`aria-valuenow="${value}"`, "u"));
    assert.match(html, new RegExp(`width:${value}%`, "u"));
    assert.match(html, new RegExp(`data-state="${value === 100 ? "complete" : "loading"}"`, "u"));
  }
});

test("unknown progress remains indeterminate with a visible pulse", () => {
  const html = renderToStaticMarkup(createElement(Progress, {
    value: null, indicatorClassName: "animate-pulse", "aria-label": "Load",
  }));
  assert.match(html, /data-state="indeterminate"/u);
  assert.doesNotMatch(html, /aria-valuenow=/u);
  assert.match(html, /width:100%/u);
  assert.match(html, /animate-pulse/u);
});
