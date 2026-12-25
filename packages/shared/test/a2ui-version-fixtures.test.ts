// A2UI v1.0 and v0.8 message fixtures (specs/a2ui-surfaces.md, "Versions"): the exact message sets
// a live agent would send, read from files so the wire shapes are reviewable. No network.
// Run with: cd packages/shared && pnpm exec tsx --test test/a2ui-version-fixtures.test.ts
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  A2UI_V08_STANDARD_CATALOG_ID,
  A2UI_V1_BASIC_CATALOG_ID,
  readA2uiDocument,
  resolveA2uiString,
} from "../src/a2ui/index.js";

const fixture = (name: string) =>
  readFile(new URL(`./fixtures/a2ui/${name}`, import.meta.url), "utf8");

test("the v1.0 fixture creates, updates and deletes surfaces in one stream", async () => {
  const doc = readA2uiDocument(await fixture("v1.0-session.json"));
  assert.deepEqual(doc.notes, []);
  assert.equal(doc.surfaces.length, 1, "the temporary surface was deleted");
  const surface = doc.surfaces[0]!;
  assert.equal(surface.surfaceId, "checkout");
  assert.equal(surface.dialect, "v1.0");
  assert.equal(surface.catalogId, A2UI_V1_BASIC_CATALOG_ID);
  assert.equal(surface.rootId, "root");
  assert.equal(surface.components.get("title")!.props.text, "Checkout updated");
  assert.deepEqual(surface.components.get("qty")!.props.value, { path: "/qty" });
  assert.deepEqual(surface.dataModel, { qty: 2, note: "Paid by card" });
  const ctx = { model: surface.dataModel, base: [] as string[] };
  assert.equal(resolveA2uiString(surface.components.get("note")!.props.text, ctx), "Paid by card");
});

test("the v0.8 fixture translates surfaceUpdate, dataModelUpdate, beginRendering and deleteSurface", async () => {
  const doc = readA2uiDocument(await fixture("v0.8-session.json"));
  assert.deepEqual(doc.notes, []);
  assert.equal(doc.surfaces.length, 1, "the temporary surface was deleted");
  const surface = doc.surfaces[0]!;
  assert.equal(surface.surfaceId, "order");
  assert.equal(surface.dialect, "v0.8");
  assert.equal(surface.catalogId, A2UI_V08_STANDARD_CATALOG_ID);
  assert.equal(surface.rootId, "root");
  assert.deepEqual(surface.dataModel, { name: "Ada", paid: true });
  assert.deepEqual(surface.components.get("root")!.props.children, ["title", "name", "go"]);
  assert.equal(surface.components.get("name")!.component, "TextField");
  assert.deepEqual(surface.components.get("go")!.props.action, {
    event: { name: "submit", context: { who: { path: "/name" } } },
  });
});
