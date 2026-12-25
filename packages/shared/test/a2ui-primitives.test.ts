// Tool-card primitives (specs/a2ui-surfaces.md, "Tool-card primitives"): valid shapes and refusals
// with field paths. No network.
// Run with: pnpm exec tsx --test packages/shared/test/a2ui-primitives.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { a2uiTableCellPointer, checkA2uiPrimitive, classifyA2uiToolImage, type A2uiEvalContext } from "../src/a2ui/index.js";

const ctx: A2uiEvalContext = { model: { rows: [{ name: "a", qty: 1 }, { name: "b", qty: 2 }], text: "x", mixed: [{ a: 1 }, 5] }, base: [] };
const check = (name: string, id: string, props: Record<string, unknown>) => checkA2uiPrimitive(name, id, props, ctx);
const refusal = (name: string, id: string, props: Record<string, unknown>) => {
  const result = check(name, id, props);
  assert.equal(result.ok, false, `${name} should be refused`);
  return result.ok ? "" : `${result.path}: ${result.reason}`;
};

test("valid primitives pass", () => {
  assert.equal(check("Accordion", "a", { items: [{ title: "One", child: "c" }] }).ok, true);
  assert.equal(check("Carousel", "c", { slides: [{ child: "x" }, { child: "y", title: "Y" }] }).ok, true);
  assert.equal(check("Tag", "t", { text: "New", tone: "success" }).ok, true);
  assert.equal(check("Badge", "t", { text: { path: "/text" } }).ok, true);
  assert.equal(check("Callout", "n", { text: "Heads up", tone: "warning", title: "Note" }).ok, true);
  const table = check("DataTable", "g", { rows: { path: "/rows" }, columns: [{ key: "name", title: "Name" }, { key: "qty", editable: true }] });
  assert.ok(table.ok && table.table);
  assert.deepEqual(table.table.segments, ["rows"]);
  assert.equal(table.table.rows.length, 2);
  assert.deepEqual(table.table.columns.map((column) => [column.key, column.title, column.editable]), [["name", "Name", false], ["qty", "qty", true]]);
});

test("misuse is refused with the field path", () => {
  assert.equal(refusal("Accordion", "acc", { items: [{ title: "One", child: "c" }, { title: "Two" }] }), "components.acc.items.1.child: needs a component id");
  assert.equal(refusal("Accordion", "acc", { items: [{ child: "c" }] }), "components.acc.items.0.title: needs a title");
  assert.equal(refusal("Accordion", "acc", { items: [] }), "components.acc.items: needs at least one of items");
  assert.equal(refusal("Accordion", "acc", { items: "no" }), "components.acc.items: needs a list of items");
  assert.equal(refusal("Accordion", "acc", { items: [{ title: "a", child: "c" }], multiple: "yes" }), "components.acc.multiple: must be true or false");
  assert.match(refusal("Carousel", "car", { slides: Array.from({ length: 21 }, () => ({ child: "x" })) }), /^components\.car\.slides: has more than 20/u);
  assert.equal(refusal("Carousel", "car", { slides: [5] }), "components.car.slides.0: must be an object");
  assert.equal(refusal("Tag", "t", {}), "components.t.text: needs text");
  assert.match(refusal("Tag", "t", { text: "x", tone: "purple" }), /^components\.t\.tone: must be one of neutral, info/u);
  assert.match(refusal("Callout", "n", { text: "x", tone: "neutral" }), /^components\.n\.tone: must be one of info, success/u);
  assert.equal(refusal("Callout", "n", { tone: "info" }), "components.n.text: needs text");
});

test("DataTable needs a path binding to a list of records", () => {
  const columns = [{ key: "name" }];
  assert.equal(refusal("DataTable", "g", { rows: [{ name: "a" }], columns }), "components.g.rows: must be a {path} binding to a list of records");
  assert.match(refusal("DataTable", "g", { rows: { path: "/text" }, columns }), /^components\.g\.rows: must resolve to a list of records, but \/text is string/u);
  assert.match(refusal("DataTable", "g", { rows: { path: "/nope" }, columns }), /is missing/u);
  assert.equal(refusal("DataTable", "g", { rows: { path: "/mixed" }, columns }), "components.g.rows/1: is not a record");
  assert.equal(refusal("DataTable", "g", { rows: { path: "/rows" }, columns: [] }), "components.g.columns: needs at least one column");
  assert.equal(refusal("DataTable", "g", { rows: { path: "/rows" }, columns: [{ key: "a" }, { key: "a" }] }), "components.g.columns.1.key: is a duplicate column key");
  assert.match(refusal("DataTable", "g", { rows: { path: "/rows" }, columns: [{ key: "__proto__" }] }), /^components\.g\.columns\.0\.key:/u);
  assert.match(refusal("DataTable", "g", { rows: { path: "/rows" }, columns: [{ key: "a b" }] }), /^components\.g\.columns\.0\.key:/u);
  assert.equal(refusal("DataTable", "g", { rows: { path: "/rows" }, columns: [{ key: "a", editable: "yes" }] }), "components.g.columns.0.editable: must be true or false");
  assert.match(refusal("DataTable", "g", { rows: { path: "/rows" }, columns: Array.from({ length: 13 }, (_, i) => ({ key: `k${i}` })) }), /more than 12 columns/u);
  const big = { model: { rows: Array.from({ length: 201 }, () => ({})) }, base: [] };
  const result = checkA2uiPrimitive("DataTable", "g", { rows: { path: "/rows" }, columns }, big);
  assert.ok(!result.ok && /more than 200 rows/u.test(result.reason));
});

test("a relative rows path resolves against the template item", () => {
  const nested: A2uiEvalContext = { model: { groups: [{ items: [{ n: 1 }] }] }, base: ["groups", "0"] };
  const result = checkA2uiPrimitive("DataTable", "g", { rows: { path: "items" }, columns: [{ key: "n", editable: true }] }, nested);
  assert.ok(result.ok && result.table);
  assert.equal(a2uiTableCellPointer(result.table.segments, 0, "n"), "/groups/0/items/0/n");
});

test("cell pointers refuse forbidden keys and bad rows", () => {
  assert.equal(a2uiTableCellPointer(["rows"], 1, "qty"), "/rows/1/qty");
  assert.equal(a2uiTableCellPointer(["rows"], 1, "__proto__"), null);
  assert.equal(a2uiTableCellPointer(["rows"], -1, "qty"), null);
  assert.equal(a2uiTableCellPointer(["rows"], 0, "a/b"), null);
});

test("ToolImage accepts data: images and project image files only", () => {
  assert.deepEqual(classifyA2uiToolImage("data:image/png;base64,AAAA"), { kind: "data", url: "data:image/png;base64,AAAA" });
  assert.deepEqual(classifyA2uiToolImage("assets/logo.PNG"), { kind: "project", path: "assets/logo.PNG" });
  for (const bad of ["https://example.com/a.png", "//example.com/a.png", "file:///etc/a.png", "data:image/svg+xml;base64,AAAA", "data:text/html;base64,AAAA", "notes.txt", "", "a\0.png"]) {
    assert.equal(classifyA2uiToolImage(bad).kind, "refused", bad);
  }
  assert.equal(classifyA2uiToolImage(`data:image/png;base64,${"A".repeat(700_001)}`).kind, "refused");
  assert.equal(refusal("ToolImage", "pic", { url: "https://example.com/a.png" }), "components.pic.url: remote images are not loaded here; use a data: image or a project file");
  assert.equal(refusal("ToolImage", "pic", {}), "components.pic.url: needs a data: image or project file address");
  assert.equal(check("ToolImage", "pic", { url: { path: "/text" } }).ok, false);
});
