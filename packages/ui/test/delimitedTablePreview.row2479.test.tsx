// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/delimitedTablePreview.row2479.test.tsx
import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import React from "react";
import { DelimitedTablePreview, isDelimitedTablePath } from "../src/DelimitedTablePreview.js";

test("a csv file renders as a table with escaped cells and a Source button", () => {
  const html = renderToStaticMarkup(
    <DelimitedTablePreview content={'a,b\n"<script>alert(1)</script>",2\n'} path="/w/data.csv" source={<pre>RAW</pre>} />,
  );
  assert.match(html, /data-testid="delimited-table-preview"/u);
  assert.match(html, /<th[^>]*>a<\/th>/u);
  assert.ok(!html.includes("<script>"), "cells are text, never markup");
  assert.match(html, /&lt;script&gt;/u);
  assert.match(html, /1 rows, 2 columns/u);
  assert.match(html, /data-testid="delimited-show-source"/u);
});
test("a file with no rows says so; other extensions are not tables", () => {
  const html = renderToStaticMarkup(<DelimitedTablePreview content="" path="/w/empty.tsv" source={<pre>RAW</pre>} />);
  assert.match(html, /This file has no rows/u);
  assert.equal(isDelimitedTablePath("/w/a.csv"), true);
  assert.equal(isDelimitedTablePath("/w/a.md"), false);
});
