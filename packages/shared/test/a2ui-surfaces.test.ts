// A2UI surfaces (specs/a2ui-surfaces.md): messages, data model, functions and hostile input.
// Run with: pnpm exec tsx --test packages/shared/test/a2ui-surfaces.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  A2UI_BASIC_CATALOG_ID,
  a2uiActionDraft,
  a2uiBindingPointer,
  applyA2uiMessages,
  failingA2uiChecks,
  formatA2uiDate,
  getA2uiValue,
  isA2uiMimeType,
  parseA2uiPointer,
  planA2uiAction,
  readA2uiDocument,
  resolveA2uiChildren,
  resolveA2uiDynamic,
  safeA2uiRegex,
  setA2uiValue,
  withA2uiEdits,
} from "../src/a2ui/index.js";

const v = "v0.9";
const create = (surfaceId = "s", catalogId = A2UI_BASIC_CATALOG_ID, extra = {}) => ({ version: v, createSurface: { surfaceId, catalogId, ...extra } });

test("messages build a surface in order; delete removes it", () => {
  const doc = applyA2uiMessages([
    create("s"),
    { version: v, updateComponents: { surfaceId: "s", components: [{ id: "root", component: "Text", text: "Hi" }] } },
    { version: v, updateDataModel: { surfaceId: "s", path: "/user", value: { name: "Ada" } } },
    { version: v, updateDataModel: { surfaceId: "s", path: "/user/age", value: 36 } },
    { version: v, updateComponents: { surfaceId: "s", components: [{ id: "root", component: "Text", text: "Hello" }] } },
    create("gone"),
    { version: v, deleteSurface: { surfaceId: "gone" } },
  ]);
  assert.equal(doc.notes.length, 0);
  assert.equal(doc.surfaces.length, 1);
  const surface = doc.surfaces[0]!;
  assert.equal(surface.catalogSupported, true);
  assert.deepEqual(surface.dataModel, { user: { name: "Ada", age: 36 } });
  assert.equal(surface.components.get("root")?.props.text, "Hello");
});

test("refusals: version, unknown surface, extra keys, other catalogs and malformed records", () => {
  const doc = applyA2uiMessages([
    { version: "v0.8", surfaceUpdate: { surfaceId: "s", components: [] } },
    { version: v, updateComponents: { surfaceId: "missing", components: [] } },
    { version: v, createSurface: { surfaceId: "a", catalogId: A2UI_BASIC_CATALOG_ID }, beginRendering: {} },
    "text",
    create("other", "https://example.com/catalog.json", { sendDataModel: true }),
    { version: v, updateComponents: { surfaceId: "other", components: [{ id: "bad id!", component: "Text" }, { id: "ok", component: "Text" }] } },
    { version: v, updateDataModel: { surfaceId: "other", path: "no-slash", value: 1 } },
  ]);
  assert.equal(doc.surfaces.length, 1);
  assert.equal(doc.surfaces[0]!.catalogSupported, false);
  assert.equal(doc.surfaces[0]!.sendDataModel, true);
  assert.equal(doc.surfaces[0]!.components.size, 1);
  assert.deepEqual(doc.notes.map((note) => note.index), [0, 1, 2, 3, 5, 6]);
  assert.match(doc.notes[0]!.message, /Unsupported A2UI version/u);
  assert.match(doc.notes[2]!.message, /Unknown message "beginRendering"/u);
});

test("JSON, array and JSON Lines sources are accepted; broken lines are noted", () => {
  const lines = [JSON.stringify(create("a")), "{not json", JSON.stringify({ version: v, updateDataModel: { surfaceId: "a", value: { n: 1 } } })].join("\n");
  const doc = readA2uiDocument(lines);
  assert.equal(doc.surfaces.length, 1);
  assert.deepEqual(doc.surfaces[0]!.dataModel, { n: 1 });
  assert.match(doc.notes[0]!.message, /Line 2/u);
  assert.equal(readA2uiDocument(JSON.stringify([create("b")])).surfaces[0]!.surfaceId, "b");
  assert.equal(readA2uiDocument(JSON.stringify(create("c"))).surfaces[0]!.surfaceId, "c");
  assert.match(readA2uiDocument("").notes[0]!.message, /empty/u);
  assert.match(readA2uiDocument("x".repeat(300 * 1024)).notes[0]!.message, /256 KiB/u);
});

test("hostile input: prototype keys, deep or oversized models and too many components", () => {
  assert.equal(parseA2uiPointer("/__proto__/x"), null);
  assert.deepEqual(parseA2uiPointer("/a~1b/c~0d"), ["a/b", "c~d"]);
  const polluted = readA2uiDocument(JSON.stringify([create("s"), { version: v, updateDataModel: { surfaceId: "s", value: JSON.parse('{"__proto__":{"x":1}}') } }]));
  assert.equal(polluted.surfaces[0]!.dataModel, undefined);
  assert.equal(({} as Record<string, unknown>).x, undefined);
  let deep: unknown = 1;
  for (let i = 0; i < 40; i++) deep = { d: deep };
  const deepDoc = applyA2uiMessages([create("s"), { version: v, updateDataModel: { surfaceId: "s", value: deep } }]);
  assert.match(deepDoc.notes[0]!.message, /bounded JSON/u);
  const big = applyA2uiMessages([create("s"), ...Array.from({ length: 6 }, (_, i) => ({ version: v, updateDataModel: { surfaceId: "s", path: `/k${i}`, value: "x".repeat(15_000) } }))]);
  assert.match(big.notes.at(-1)!.message, /64 KiB/u);
  const many = applyA2uiMessages([create("s"), { version: v, updateComponents: { surfaceId: "s", components: Array.from({ length: 250 }, (_, i) => ({ id: `c${i}`, component: "Text" })) } }]);
  assert.equal(many.surfaces[0]!.components.size, 200);
  assert.match(many.notes[0]!.message, /at most 200/u);
  const surfaces = applyA2uiMessages(Array.from({ length: 10 }, (_, i) => create(`s${i}`)));
  assert.equal(surfaces.surfaces.length, 8);
});

test("data model set, remove and append; edits layer over the agent model", () => {
  assert.deepEqual(setA2uiValue({ a: [1, 2] }, ["a", "-"], 3), { a: [1, 2, 3] });
  assert.deepEqual(setA2uiValue({ a: [1, 2] }, ["a", "0"], undefined), { a: [2] });
  assert.deepEqual(setA2uiValue({ a: 1, b: 2 }, ["a"], undefined), { b: 2 });
  assert.deepEqual(withA2uiEdits({ form: { name: "" } }, { "/form/name": "Bo", "/form/ok": true }), { form: { name: "Bo", ok: true } });
  assert.equal(getA2uiValue({ list: [{ n: "x" }] }, ["list", "0", "n"]), "x");
  assert.equal(getA2uiValue({ list: [] }, ["list", "01"]), undefined);
});

test("template children repeat per item with relative paths", () => {
  const model = { items: [{ name: "Tea" }, { name: "Milk" }] };
  const { children } = resolveA2uiChildren({ componentId: "row", path: "/items" }, { model, base: [] });
  assert.deepEqual(children.map((child) => child.base), [["items", "0"], ["items", "1"]]);
  assert.equal(resolveA2uiDynamic({ path: "name" }, { model, base: children[1]!.base }), "Milk");
  assert.equal(a2uiBindingPointer({ path: "name" }, children[0]!.base), "/items/0/name");
  assert.deepEqual(resolveA2uiChildren(["a", 3, "b"], { model, base: [] }).children.map((child) => child.id), ["a", "b"]);
});

test("functions: validation, formatting, pluralization and logic", () => {
  const context = { model: { name: "Ada", email: "ada@example.org", count: 1, price: 1234.5, day: "2026-10-20", on: true, off: false }, base: [] };
  const call = (name: string, args: Record<string, unknown>) => resolveA2uiDynamic({ call: name, args }, context);
  assert.equal(call("required", { value: { path: "/name" } }), true);
  assert.equal(call("required", { value: "" }), false);
  assert.equal(call("regex", { value: { path: "/name" }, pattern: "^A" }), true);
  assert.equal(call("regex", { value: "aaaa", pattern: "(a+)+$" }), false, "catastrophic patterns are refused");
  assert.equal(call("length", { value: { path: "/name" }, min: 2, max: 3 }), true);
  assert.equal(call("length", { value: "x" }), false);
  assert.equal(call("numeric", { value: { path: "/count" }, min: 0 }), true);
  assert.equal(call("email", { value: { path: "/email" } }), true);
  assert.equal(call("email", { value: "nope@" }), false);
  assert.equal(call("formatString", { value: "Hi ${/name}, ${missing} ${call()}" }), "Hi Ada,  ${call()}");
  assert.equal(call("formatNumber", { value: { path: "/price" }, decimals: 1 }), "1,234.5");
  assert.equal(call("formatNumber", { value: 1234.5, decimals: 0, grouping: false }), "1235");
  assert.equal(call("formatCurrency", { value: { path: "/price" }, currency: "eur" }), "€1,234.50");
  assert.equal(call("formatCurrency", { value: 1, currency: "notacode" }), "");
  assert.equal(call("formatDate", { value: { path: "/day" }, format: "EEE dd MMM yyyy" }), "Tue 20 Oct 2026");
  assert.equal(formatA2uiDate("garbage", "yyyy"), "garbage");
  assert.equal(call("pluralize", { value: { path: "/count" }, one: "item", other: "items" }), "item");
  assert.equal(call("pluralize", { value: 0, zero: "none", other: "items" }), "none");
  assert.equal(call("pluralize", { value: 3, one: "item", other: "items" }), "items");
  assert.equal(call("and", { values: [{ path: "/on" }, true] }), true);
  assert.equal(call("or", { values: [{ path: "/off" }, false] }), false);
  assert.equal(call("not", { value: { path: "/off" } }), true);
  assert.equal(call("openUrl", { url: "https://example.com" }), undefined, "openUrl is never executed");
  assert.equal(safeA2uiRegex("(\\w+)\\1"), null);
  assert.equal(safeA2uiRegex("x".repeat(201)), null);
  let nested: unknown = "deep";
  for (let i = 0; i < 20; i++) nested = { call: "formatString", args: { value: nested } };
  assert.equal(resolveA2uiDynamic(nested, context), "", "function nesting is bounded");
});

test("checks and actions: only the event's own resolved context reaches the draft", () => {
  const context = { model: { name: "", secret: "do-not-forward", qty: 2 }, base: [] };
  assert.deepEqual(failingA2uiChecks([{ condition: { call: "required", args: { value: { path: "/name" } } }, message: "Name is required" }], context), ["Name is required"]);
  const plan = planA2uiAction({ event: { name: "order", context: { quantity: { path: "/qty" }, note: "fast" } } }, context);
  assert.deepEqual(plan, { kind: "event", name: "order", context: [{ key: "quantity", value: "2" }, { key: "note", value: "fast" }] });
  assert.equal(planA2uiAction({ functionCall: { call: "openUrl", args: { url: "https://x" } } }, context).kind, "unavailable");
  const draft = a2uiActionDraft({ name: "order", surfaceId: "s", componentId: "buy", source: "shop", context: plan.kind === "event" ? plan.context : [] });
  assert.equal(draft, 'A2UI action "order" from surface "s" (shop), component "buy":\nquantity: 2\nnote: fast');
  assert.ok(!draft.includes("do-not-forward"));
  assert.ok(!a2uiActionDraft({ name: "x", surfaceId: "s", componentId: "c", source: "s", context: [{ key: "k", value: "[a](https://evil)\nline" }] }).includes("://"));
});

test("MIME types", () => {
  assert.ok(isA2uiMimeType("application/json+a2ui"));
  assert.ok(isA2uiMimeType("application/a2ui+json; charset=utf-8"));
  assert.ok(!isA2uiMimeType("application/json"));
});
