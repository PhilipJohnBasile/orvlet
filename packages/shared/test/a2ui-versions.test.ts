// A2UI v1.0 and v0.8 dialects (specs/a2ui-surfaces.md, "Versions"). No network.
// Run with: pnpm exec tsx --test packages/shared/test/a2ui-versions.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { A2UI_BASIC_CATALOG_ID, A2UI_V08_STANDARD_CATALOG_ID, A2UI_V1_BASIC_CATALOG_ID, readA2uiDocument, resolveA2uiString } from "../src/a2ui/index.js";

const v1 = "1.0";
const read = (messages: unknown[]) => readA2uiDocument(JSON.stringify(messages));

test("v1.0: one createSurface carries components and data; @path, @call, @index and @@ escapes", () => {
  const doc = read([
    {
      version: v1,
      createSurface: {
        surfaceId: "s",
        catalogId: A2UI_V1_BASIC_CATALOG_ID,
        components: [
          { id: "root", component: "Column", children: ["name", "row"] },
          { id: "name", component: "Text", text: { "@call": "formatString", args: { value: "Hi ${/user/name} \\${x}" } } },
          { id: "row", component: "List", children: { componentId: "item", path: "/items" } },
          { id: "item", component: "Text", text: { "@call": "formatString", args: { value: "#${@index(offset: 1)} ${label}" } } },
          { id: "lit", component: "Button", child: "name", action: { event: { name: "go", context: { "@@raw": 1, n: { "@path": "/user/name" }, call: "plain" } } } },
        ],
        dataModel: { user: { name: "Ada" }, items: [{ label: "a" }, { label: "b" }] },
      },
    },
    { version: v1, updateDataModel: { surfaceId: "s", path: "/user/name", value: "Grace" } },
    { version: v1, updateDataModel: { surfaceId: "s", path: "/items/0", value: null } },
  ]);
  assert.deepEqual(doc.notes, []);
  const surface = doc.surfaces[0]!;
  assert.equal(surface.dialect, "v1.0");
  assert.equal(surface.rootId, "root");
  assert.deepEqual(surface.dataModel, { user: { name: "Grace" }, items: [{ label: "b" }] });
  const ctx = { model: surface.dataModel, base: [] as string[] };
  assert.equal(resolveA2uiString(surface.components.get("name")!.props.text, ctx), "Hi Grace ${x}");
  assert.equal(resolveA2uiString(surface.components.get("item")!.props.text, { model: surface.dataModel, base: ["items", "0"] }), "#1 b");
  const action = surface.components.get("lit")!.props.action as { event: { context: Record<string, unknown> } };
  assert.deepEqual(Object.keys(action.event.context).sort(), ["@raw", "call", "n"]);
  assert.deepEqual(action.event.context.n, { path: "/user/name" });
  assert.equal(resolveA2uiString({ call: "@index", args: {} }, ctx), "");
});

test("v1.0 refusals name the field path", () => {
  const doc = read([
    { version: v1, createSurface: { surfaceId: "s", catalogId: A2UI_V1_BASIC_CATALOG_ID, components: [
      { id: "root", component: "Text", text: { "@oops": 1 } },
      { id: "1bad", component: "Text" },
      { id: "x", component: "Surface" },
      { id: "ok", component: "Text", text: "fine" },
    ] } },
    { version: v1, createSurface: { surfaceId: "s", catalogId: A2UI_V1_BASIC_CATALOG_ID, components: [{ id: "root", component: "Text" }] } },
    { version: v1, updateDataModel: { surfaceId: "s", path: "/a" } },
    { version: v1, updateComponents: { surfaceId: "s", components: [{ id: "c", component: "Text", text: { "@path": "/a", extra: 1 } }] } },
    { version: v1, createSurface: { surfaceId: "t" }, bogus: 1 },
    { version: v1, agentFunctionResponse: { functionCallId: "1", value: 1 } },
    { version: "2.0", createSurface: { surfaceId: "u" } },
  ]);
  const messages = doc.notes.map((note) => `${note.index}:${note.message}`);
  assert.ok(messages.includes("0:createSurface.components.0.text.@oops: unknown directive"), messages.join("\n"));
  assert.ok(messages.some((m) => m.startsWith("0:createSurface.components.1.id:")));
  assert.ok(messages.some((m) => m.startsWith("0:createSurface.components.2.component:")));
  assert.ok(messages.some((m) => m.startsWith("1:INTEGRITY_ERROR")));
  assert.ok(messages.includes("2:updateDataModel.value: required (use null to remove the key)"));
  assert.ok(messages.some((m) => m.startsWith("3:updateComponents.components.0.text.@path")));
  assert.ok(messages.some((m) => m.startsWith("4:") && m.includes("unknown message key")));
  assert.ok(messages.some((m) => m.startsWith("5:agentFunctionResponse is not used")));
  assert.ok(messages.some((m) => m.startsWith("6:Unsupported A2UI version") && m.includes("v1.0") && m.includes("v0.8")));
  const surface = doc.surfaces[0]!;
  assert.deepEqual([...surface.components.keys()], ["ok"], "the duplicate create did not replace or extend the surface");
});

test("v1.0 resolves catalogs per component: mixed basic and foreign catalogs, none at all", () => {
  const doc = read([
    { version: v1, createSurface: { surfaceId: "m", catalogId: "https://example.com/custom" } },
    { version: v1, updateComponents: { surfaceId: "m", components: [
      { id: "root", component: "Column", children: ["a", "b"], catalogId: A2UI_V1_BASIC_CATALOG_ID },
      { id: "a", component: "Text", text: "own basic", catalogId: A2UI_V1_BASIC_CATALOG_ID },
      { id: "b", component: "Chart" },
    ] } },
    { version: v1, createSurface: { surfaceId: "n" } },
    { version: v1, updateComponents: { surfaceId: "n", components: [{ id: "root", component: "Text", text: "x" }] } },
  ]);
  const m = doc.surfaces[0]!;
  assert.equal(m.components.get("a")!.catalogSupported, true);
  assert.equal(m.components.get("b")!.catalogSupported, false);
  assert.equal(m.components.get("b")!.catalogId, "https://example.com/custom");
  const n = doc.surfaces[1]!;
  assert.equal(n.components.get("root")!.catalogId, "");
  assert.equal(n.components.get("root")!.catalogSupported, false);
});

test("v1.0 callRendererFunction is answered only for local pure functions", () => {
  const call = (functionCallId: string, name: string, extra: Record<string, unknown> = {}, catalogId = A2UI_V1_BASIC_CATALOG_ID) => ({
    version: v1,
    callRendererFunction: { functionCallId, callFunction: { "@call": name, catalogId, args: { value: { "@path": "/n" }, format: "yyyy" } }, ...extra },
  });
  const doc = read([
    { version: v1, createSurface: { surfaceId: "s", catalogId: A2UI_V1_BASIC_CATALOG_ID, dataModel: { n: 5 } } },
    { version: v1, callRendererFunction: { functionCallId: "1", surfaceId: "s", callFunction: { "@call": "formatNumber", catalogId: A2UI_V1_BASIC_CATALOG_ID, args: { value: { "@path": "/n" }, decimals: 2 } } } },
    call("2", "openUrl"),
    call("3", "@index"),
    call("4", "mystery"),
    call("5", "email", { surfaceId: "nope" }),
    call("6", "email", {}, "https://example.com/x"),
    { version: v1, callRendererFunction: { functionCallId: "7", callFunction: { "@call": "required", catalogId: A2UI_V1_BASIC_CATALOG_ID, args: { value: { "@path": "/n" } } } } },
  ]);
  const byId = Object.fromEntries(doc.functionResponses.map((r) => [r.functionCallId, r]));
  assert.deepEqual(byId["1"], { functionCallId: "1", value: "5.00" });
  assert.equal(byId["2"]!.error!.code, "INVALID_FUNCTION_CALL");
  assert.equal(byId["3"]!.error!.code, "EXECUTION_ERROR");
  assert.equal(byId["4"]!.error!.code, "INVALID_FUNCTION_CALL");
  assert.match(byId["5"]!.error!.message, /No active surface/u);
  assert.equal(byId["6"]!.error!.code, "INVALID_FUNCTION_CALL");
  assert.deepEqual(byId["7"], { functionCallId: "7", value: false }, "no surface: an empty model");
});

const V08 = [
  { surfaceUpdate: { surfaceId: "main", components: [
    { id: "root", component: { Column: { children: { explicitList: ["title", "list", "pick", "name", "go"] }, alignment: "start" } } },
    { id: "title", component: { Text: { usageHint: "h2", text: { literalString: "Order" } } } },
    { id: "list", component: { List: { children: { template: { componentId: "row", dataBinding: "/items" } } } } },
    { id: "row", component: { Text: { text: { path: "label" } } } },
    { id: "pick", component: { MultipleChoice: { selections: { path: "/sel", literalArray: ["a"] }, options: [{ label: { literalString: "A" }, value: "a" }, { label: { literalString: "B" }, value: "b" }], maxAllowedSelections: 1, variant: "chips" } } },
    { id: "name", component: { TextField: { label: { literalString: "Name" }, text: { path: "/name", literalString: "Ada" }, textFieldType: "shortText" } } },
    { id: "label", component: { Text: { text: { literalString: "Send" } } } },
    { id: "go", component: { Button: { child: "label", primary: true, action: { name: "send", context: [{ key: "who", value: { path: "/name" } }, { key: "k", value: { literalNumber: 3 } }] } } } },
    { id: "odd", component: { Hologram: { x: 1 } } },
  ] } },
  { dataModelUpdate: { surfaceId: "main", contents: [{ key: "items", valueMap: [
    { key: "0", valueMap: [{ key: "label", valueString: "first" }] },
    { key: "1", valueMap: [{ key: "label", valueString: "second" }] },
  ] }, { key: "ok", valueBoolean: true }] } },
  { beginRendering: { surfaceId: "main", root: "root" } },
];

test("v0.8 messages are translated: components, data model, templates, actions, MultipleChoice", () => {
  const doc = read(V08);
  assert.deepEqual(doc.notes, []);
  const s = doc.surfaces[0]!;
  assert.equal(s.dialect, "v0.8");
  assert.equal(s.catalogId, A2UI_V08_STANDARD_CATALOG_ID);
  assert.equal(s.rootId, "root");
  assert.equal(s.catalogSupported, true);
  assert.deepEqual(s.dataModel, { items: [{ label: "first" }, { label: "second" }], ok: true, sel: ["a"], name: "Ada" });
  assert.deepEqual(s.components.get("root")!.props, { children: ["title", "list", "pick", "name", "go"], align: "start" });
  assert.equal(s.components.get("title")!.props.variant, "h2");
  assert.deepEqual(s.components.get("list")!.props.children, { componentId: "row", path: "/items" });
  const pick = s.components.get("pick")!;
  assert.equal(pick.component, "ChoicePicker");
  assert.equal(pick.props.variant, "mutuallyExclusive");
  assert.equal(pick.props.displayStyle, "chips");
  assert.deepEqual(pick.props.value, { path: "/sel" });
  assert.deepEqual(s.components.get("go")!.props.action, { event: { name: "send", context: { who: { path: "/name" }, k: 3 } } });
  assert.equal(s.components.get("go")!.props.variant, "primary");
  assert.equal(s.components.get("odd")!.component, "Hologram");
});

test("v0.8 surfaces are not drawable before beginRendering; a foreign catalog makes them unsupported", () => {
  const before = read(V08.slice(0, 2));
  assert.equal(before.surfaces[0]!.rootId, null);
  const foreign = read([...V08.slice(0, 1), { beginRendering: { surfaceId: "main", root: "root", catalogId: "https://example.com/c" } }]);
  assert.equal(foreign.surfaces[0]!.catalogSupported, false);
});

test("v0.8 refusals name the field path; mixed versions in one stream", () => {
  const doc = read([
    { surfaceUpdate: { surfaceId: "s", components: [
      { id: "a", component: { Text: { text: { literalString: "x" } }, Card: {} } },
      { id: "b", component: { Text: { text: { literalString: "x", bogus: 1 } } } },
      { id: "c", component: { Button: { child: "a", action: { name: "n", context: [{ key: "k" }] } } } },
      { component: { Text: {} } },
      { id: "d", component: { Text: { text: { path: "rel", literalString: "y" } } } },
    ] } },
    { dataModelUpdate: { surfaceId: "s", contents: [{ key: "k" }] } },
    { dataModelUpdate: { surfaceId: "s", contents: [{ key: "k", valueString: "v", valueNumber: 1 }] } },
    { surfaceUpdate: {}, beginRendering: {} },
    { hello: 1 },
    { version: v1, createSurface: { surfaceId: "n", catalogId: A2UI_V1_BASIC_CATALOG_ID } },
    { version: "v0.9", createSurface: { surfaceId: "o", catalogId: A2UI_BASIC_CATALOG_ID } },
  ]);
  const messages = doc.notes.map((n) => `${n.index}:${n.message}`);
  assert.ok(messages.includes("0:surfaceUpdate.components.0.component: needs exactly one component type"), messages.join("\n"));
  assert.ok(messages.includes("0:surfaceUpdate.components.1.component.Text.text.bogus: unknown property"));
  assert.ok(messages.includes("0:surfaceUpdate.components.2.component.Button.action.context.0.value: required"));
  assert.ok(messages.includes("0:surfaceUpdate.components.3.id: needs a string id and a component"));
  assert.ok(messages.includes("0:surfaceUpdate.components.4.component.Text.text.path: an initial value needs an absolute path"));
  assert.ok(messages.some((m) => m.startsWith("1:dataModelUpdate.contents.0: needs exactly one of valueString")));
  assert.ok(messages.some((m) => m.startsWith("2:dataModelUpdate.contents.0: needs exactly one of valueString")));
  assert.ok(messages.some((m) => m.startsWith("3:") && m.includes("unknown message key") === false && m.includes("exactly one")));
  assert.ok(messages.some((m) => m.startsWith("4:A message without a version")));
  assert.deepEqual(doc.surfaces.map((s) => [s.surfaceId, s.dialect]), [["s", "v0.8"], ["n", "v1.0"], ["o", "v0.9"]]);
});

test("the vegachart catalog is recognized by id or named segment, per component, in every dialect", async () => {
  const { A2UI_VEGACHART_CATALOG_ID, isA2uiVegachartCatalog, isA2uiRenderableCatalog } = await import("../src/a2ui/index.js");
  assert.equal(isA2uiVegachartCatalog(A2UI_VEGACHART_CATALOG_ID), true);
  assert.equal(isA2uiVegachartCatalog("https://example.com/VegaChart/v1/catalog.json"), true);
  for (const id of ["https://example.com/myvegachart/catalog.json", "https://example.com/vega/chart", "", "https://vegachart.example.com/x"]) assert.equal(isA2uiVegachartCatalog(id), false, id);
  assert.equal(isA2uiRenderableCatalog("v0.9", A2UI_VEGACHART_CATALOG_ID), true);
  assert.equal(isA2uiRenderableCatalog("v0.9", "https://example.com/custom"), false);
  const doc = read([
    { version: "v0.9", createSurface: { surfaceId: "a", catalogId: A2UI_VEGACHART_CATALOG_ID } },
    { version: "v0.9", updateComponents: { surfaceId: "a", components: [{ id: "root", component: "VegaChart", spec: {} }] } },
    { version: v1, createSurface: { surfaceId: "b", catalogId: A2UI_V1_BASIC_CATALOG_ID, components: [
      { id: "root", component: "Column", children: ["c1", "c2"] },
      { id: "c1", component: "VegaChart", catalogId: A2UI_VEGACHART_CATALOG_ID, spec: { "@path": "/spec" } },
      { id: "c2", component: "VegaChart" },
    ], dataModel: { spec: { mark: "bar" } } } },
    { surfaceUpdate: { surfaceId: "c", components: [] } },
    { beginRendering: { surfaceId: "c", root: "root", catalogId: A2UI_VEGACHART_CATALOG_ID } },
  ]);
  assert.equal(doc.surfaces[0]!.catalogSupported, true);
  assert.equal(doc.surfaces[0]!.components.get("root")!.catalogSupported, true);
  const b = doc.surfaces[1]!;
  assert.equal(b.components.get("c1")!.catalogSupported, true);
  assert.deepEqual(b.components.get("c1")!.props.spec, { path: "/spec" });
  assert.equal(b.components.get("c2")!.catalogSupported, true, "VegaChart under the basic catalog is gated by the renderer, not the catalog check");
  assert.equal(doc.surfaces[2]!.catalogSupported, true);
});
