// "Show more" under a task list is a keyboard-reachable button (specs/keyboard-navigation.md).
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { TaskListShowMore } from "../src/TaskListShowMore.js";

test("Show more is a real button, not a clickable span", () => {
  const html = renderToStaticMarkup(createElement(TaskListShowMore, { label: "Show more", onShowMore: () => {} }));
  assert.match(html, /^<div class="pl-8\.5"><button type="button"[^>]*data-task-list-show-more="true"[^>]*>Show more<\/button><\/div>$/);
  assert.match(html, /focus-visible:ring-2/);
  assert.equal(html.includes("<span"), false);
});
