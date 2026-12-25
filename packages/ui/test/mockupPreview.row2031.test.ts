// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 2031 (specs/mockup-preview.md): the card's pure model.
import assert from "node:assert/strict";
import test from "node:test";
import { isPinnedOutsideWorkHistory } from "../src/v4/conversationTurnFlowItems.js";
import { parseHtmlWidget } from "../src/visualization/htmlWidget.js";
import { MOCKUP_WIDGET_HEIGHT, absoluteMockupPath, mockupWidgetCode, readMockupPreviewInput, sourceRows } from "../src/mockups/mockupPreview.js";

test("row 2031: the card input needs an after file under .orvlet/mockups/; before is optional but checked", () => {
  assert.deepEqual(readMockupPreviewInput({ after: ".orvlet/mockups/a.html" }), { after: ".orvlet/mockups/a.html" });
  assert.deepEqual(readMockupPreviewInput({ title: "  Header  ", before: ".orvlet\\mockups\\b.html", after: ".orvlet/mockups/a.html" }), {
    title: "Header",
    before: ".orvlet/mockups/b.html",
    after: ".orvlet/mockups/a.html",
  });
  for (const bad of [null, "x", {}, { after: "src/a.html" }, { after: ".orvlet/mockups/../a.html" }, { after: ".orvlet/mockups/a.html", before: "src/b.html" }, { after: 4 }]) {
    assert.equal(readMockupPreviewInput(bad), null, JSON.stringify(bad));
  }
  assert.equal(readMockupPreviewInput({ after: ".orvlet/mockups/a.html", title: "x".repeat(300) })?.title?.length, 120);
});

test("row 2031: paths join under the workspace and the widget code carries a title the widget parser reads", () => {
  assert.equal(absoluteMockupPath("/w/project/", ".orvlet/mockups/a.html"), "/w/project/.orvlet/mockups/a.html");
  const code = mockupWidgetCode('Be"fore<', "<p>hi</p>");
  const parsed = parseHtmlWidget(code);
  assert.ok(parsed.ok);
  assert.equal(parsed.widget.title, "Before");
  assert.equal(parsed.widget.height, MOCKUP_WIDGET_HEIGHT);
  assert.ok(parsed.widget.html.endsWith("<p>hi</p>"));
});

test("row 2031: source rows are numbered from 1 and a trailing newline adds no row", () => {
  assert.deepEqual(sourceRows("a\nb\r\n\nc\n"), [
    { line: 1, text: "a" },
    { line: 2, text: "b" },
    { line: 3, text: "" },
    { line: 4, text: "c" },
  ]);
  assert.deepEqual(sourceRows(""), []);
});

test("row 2031: a successful PreviewMockup row stays visible outside the collapsed work group; a refused one stays inside", () => {
  const row = (status: string, toolName = "PreviewMockup") => ({ kind: "toolCall", toolName, status }) as never;
  assert.equal(isPinnedOutsideWorkHistory(row("success")), true);
  assert.equal(isPinnedOutsideWorkHistory(row("error")), false);
  assert.equal(isPinnedOutsideWorkHistory(row("running")), false);
  assert.equal(isPinnedOutsideWorkHistory(row("success", "Read")), false);
});
