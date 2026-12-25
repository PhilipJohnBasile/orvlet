import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MANAGED_ENGINE_COMPARATORS } from "@orvlet/shared/managed-engine-installs";
import { ManagedEngineComparators } from "../src/settings/local-models/ManagedEngineComparators.js";

test("pending comparator discovery states capability and license scope without installation controls", () => {
  const html = renderToStaticMarkup(<ManagedEngineComparators entries={MANAGED_ENGINE_COMPARATORS} />);
  for (const entry of MANAGED_ENGINE_COMPARATORS) {
    assert.ok(html.includes(`managed-comparator-${entry.id}`));
    assert.ok(html.includes(entry.name));
  }
  assert.match(html, /Managed recipe pending/u);
  assert.match(html, /Distribution review pending/u);
  assert.match(html, /upstream support/u);
  assert.doesNotMatch(html, /<button|Unsupported/u);
  assert.equal(renderToStaticMarkup(<ManagedEngineComparators entries={[]} />), "");
});
