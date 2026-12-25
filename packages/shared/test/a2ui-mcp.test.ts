// The A2UI MCP catalog (specs/a2ui-surfaces.md, "MCP catalog"): catalog ids, pure functions, the JMESPath
// subset, action planning with field-path refusals and result finishing. No network, no tool is called.
// Run with: pnpm exec tsx --test packages/shared/test/a2ui-mcp.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  a2uiMcpResultValue,
  evaluateJmespath,
  finishA2uiMcpAction,
  isA2uiMcpCatalog,
  planA2uiMcpAction,
  resolveA2uiDynamic,
  type A2uiEvalContext,
  type A2uiJson,
  type A2uiMcpPlan,
} from "../src/a2ui/index.js";

const MCP = "https://a2ui.org/specification/v1_0/catalogs/mcp/catalog.json";
const model: A2uiJson = { q: "tea", csv: "a,b,c", log: "id=42 name=Kim", names: [] };
const ctx: A2uiEvalContext = { model, base: [], mcp: { results: [] } };
const call = (fn: string, args: Record<string, unknown>, context: A2uiEvalContext = ctx) => resolveA2uiDynamic({ call: fn, args }, context);

test("catalog recognition", () => {
  assert.equal(isA2uiMcpCatalog(MCP), true);
  assert.equal(isA2uiMcpCatalog("https://a2ui.org/specification/v0_9/catalogs/mcp/mcp_catalog.json"), true);
  assert.equal(isA2uiMcpCatalog("urn:orvlet:a2ui:catalog:mcp:v1"), true);
  assert.equal(isA2uiMcpCatalog("https://example.com/mcp/catalog.json"), true);
  assert.equal(isA2uiMcpCatalog("https://example.com/mcpx/catalog.json"), false);
  assert.equal(isA2uiMcpCatalog("https://a2ui.org/specification/v0_9/catalogs/basic/catalog.json"), false);
});

test("pure functions run only on mcp surfaces", () => {
  assert.deepEqual(call("split", { value: { path: "/csv" }, delimiter: "," }), ["a", "b", "c"]);
  assert.deepEqual(call("split", { value: { path: "/csv" }, delimiter: ",", limit: 2 }), ["a", "b"]);
  assert.equal(call("split", { value: "x", delimiter: "" }), undefined);
  assert.deepEqual(call("regexCapture", { value: { path: "/log" }, pattern: "id=(\\d+) name=(\\w+)" }), ["42", "Kim"]);
  assert.deepEqual(call("regexCapture", { value: "abc", pattern: "b" }), ["b"]);
  assert.equal(call("regexCapture", { value: "abc", pattern: "z" }), null);
  assert.equal(call("regexReplace", { value: { path: "/log" }, pattern: "\\d+", replacement: "N" }), "id=N name=Kim");
  assert.deepEqual(call("regexReplace", { value: ["a1", "b2"], pattern: "\\d", replacement: "#" }), ["a#", "b#"]);
  assert.equal(call("regexReplace", { value: "x", pattern: "(a+)+", replacement: "" }), undefined, "catastrophic patterns refused");
  assert.equal(call("regexCapture", { value: "xx", pattern: "(a)\\1" }), undefined, "back-references refused");
  assert.equal(call("jmespath", { value: { a: [{ n: 1 }, { n: 2 }] }, expression: "a[*].n" }), undefined, "an object literal is not a value here");
  assert.deepEqual(call("jmespath", { value: { path: "/q" }, expression: "@" }), "tea");
  assert.equal(call("split", { value: "a,b", delimiter: "," }, { model, base: [] }), undefined, "not an mcp catalog surface");
  assert.equal(call("split", { value: 5, delimiter: "," }), undefined);
});

test("jmespath subset", () => {
  const d = { items: [{ n: "x", q: 1, tags: ["p", "q"] }, { n: "y", q: 5, tags: ["r"] }, { n: "z", q: 9, tags: [] }], a: { b: 1 } };
  const ok = (expression: string) => {
    const r = evaluateJmespath(expression, d);
    assert.ok("value" in r, `${expression}: ${JSON.stringify(r)}`);
    return r.value;
  };
  assert.deepEqual(ok("items[*].n"), ["x", "y", "z"]);
  assert.deepEqual(ok("items[?q > `2`].n"), ["y", "z"]);
  assert.deepEqual(ok("items[?n == 'x'] | [0].q"), 1);
  assert.deepEqual(ok("items[].tags[]"), ["p", "q", "r"]);
  assert.deepEqual(ok("items[-1].n"), "z");
  assert.deepEqual(ok("items[1:].n"), ["y", "z"]);
  assert.deepEqual(ok("{first: items[0].n, count: length(items)}"), { first: "x", count: 3 });
  assert.deepEqual(ok("items[*].[n, q]"), [["x", 1], ["y", 5], ["z", 9]]);
  assert.deepEqual(ok("sort(items[*].q) | reverse(@)"), [9, 5, 1]);
  assert.deepEqual(ok("join(', ', items[*].n)"), "x, y, z");
  assert.equal(ok("nope.x"), null);
  assert.equal(ok("a.b.c.d"), null);
  assert.equal(ok("__proto__"), null);
  assert.equal(ok("constructor"), null);
  for (const bad of ["[bad", "items[", "a..b", "items[?q >]", "unknown_fn(a)", "a b", "`{not json`"]) assert.ok("error" in evaluateJmespath(bad, d), bad);
  assert.ok("error" in evaluateJmespath("a".repeat(301), d));
  assert.ok("error" in evaluateJmespath(Array.from({ length: 150 }, () => "a").join("."), d), "too many nodes");
});

const plan = (action: unknown, options: { catalogs?: string[]; server?: string | null } = {}): A2uiMcpPlan => {
  const result = planA2uiMcpAction(action, ctx, { catalogIds: options.catalogs ?? [MCP], boundServer: options.server === undefined ? "notes" : options.server });
  assert.ok(result);
  return result;
};
const refusal = (result: A2uiMcpPlan) => {
  assert.equal(result.kind, "refused");
  return result.kind === "refused" ? `${result.path}: ${result.reason}` : "";
};

test("planning a call resolves arguments and refuses misuse with a field path", () => {
  const good = plan({ functionCall: { call: "callMcpTool", args: { name: "search", arguments: { q: { path: "/q" }, limit: 5 }, targetDataPath: "/out" } } });
  assert.deepEqual(good, { kind: "mcp", call: { tool: "search", arguments: { q: "tea", limit: 5 } }, targetPointer: "/out", updates: [] });
  assert.equal(planA2uiMcpAction({ event: { name: "x" } }, ctx, { catalogIds: [MCP], boundServer: "notes" }), null);
  assert.equal(planA2uiMcpAction({ functionCall: { call: "openUrl", args: {} } }, ctx, { catalogIds: [MCP], boundServer: "notes" }), null);
  const fc = (args: Record<string, unknown>) => ({ functionCall: { call: "callMcpTool", args } });
  assert.equal(refusal(plan(fc({ name: "search", server: "other" }))), 'action.functionCall.args.server: tools can only be called on "notes", the server that produced this surface');
  assert.equal(plan(fc({ name: "search", server: "notes" })).kind, "mcp");
  assert.equal(refusal(plan(fc({ name: "search" }), { server: null })), "action.functionCall: this surface did not come from an MCP server, so it cannot call tools");
  assert.equal(refusal(plan(fc({ name: "search" }), { catalogs: ["https://a2ui.org/specification/v0_9/catalogs/basic/catalog.json"] })), "action.functionCall: the surface does not use the mcp catalog");
  assert.equal(refusal(plan(fc({ name: "bad name!" }))), "action.functionCall.args.name: needs a tool name of letters, digits, _ . : or -");
  assert.equal(refusal(plan(fc({}))), "action.functionCall.args.name: needs a tool name of letters, digits, _ . : or -");
  assert.equal(refusal(plan(fc({ name: "t", timeoutMs: 5 }))), "action.functionCall.args.timeoutMs: is not an argument of callMcpTool");
  assert.equal(refusal(plan(fc({ name: "t", arguments: [1] }))), "action.functionCall.args.arguments: must be an object of values");
  assert.equal(refusal(plan(fc({ name: "t", arguments: { __proto__x: 1, ["__proto__"]: 2 } as never }))), "action.functionCall.args.arguments.__proto__: key not allowed");
  assert.equal(refusal(plan(fc({ name: "t", arguments: Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`k${i}`, 1])) }))), "action.functionCall.args.arguments: has more than 32 entries");
  assert.equal(refusal(plan(fc({ name: "t", arguments: { big: "x".repeat(1_900), b2: "x".repeat(1_900), b3: "x".repeat(1_900), b4: "x".repeat(1_900), b5: "x".repeat(1_900), b6: "x".repeat(1_900), b7: "x".repeat(1_900), b8: "x".repeat(1_900), b9: "x".repeat(1_900) } }))), "action.functionCall.args.arguments: is larger than 16 KiB");
  assert.equal(plan(fc({ name: "t", targetDataPath: "nope" })).kind, "mcp", "a relative pointer resolves against the base");
  assert.equal(refusal(plan(fc({ name: "t", targetDataPath: "/" }))), "action.functionCall.args.targetDataPath: is not a valid JSON Pointer");
  const v1 = planA2uiMcpAction(fc({ name: "t" }), ctx, { catalogIds: ["https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json", ""], boundServer: "notes" });
  assert.equal(v1?.kind, "refused");
  const own = planA2uiMcpAction({ functionCall: { call: "callMcpTool", args: { name: "t" }, catalogId: MCP } }, ctx, { catalogIds: ["basic"], boundServer: "notes" });
  assert.equal(own?.kind, "mcp", "a v1.0 call naming the mcp catalog is enough");
});

test("updateDataModel plans find the one nested call; more than one is refused", () => {
  const nested = (n: number, distinct = false) => ({
    functionCall: {
      call: "updateDataModel",
      args: { updates: Array.from({ length: n }, (_, i) => ({ path: `/out${i}`, value: { call: "jmespath", args: { value: { call: "callMcpTool", args: { name: distinct && i > 0 ? "other" : "list" } }, expression: "structuredContent.names" } } })) },
    },
  });
  const one = plan(nested(1));
  assert.equal(one.kind, "mcp");
  assert.ok(one.kind === "mcp" && one.call?.tool === "list" && one.updates[0]!.pointer === "/out0");
  assert.equal(refusal(plan(nested(2, true))), "action.functionCall.args.updates.1.value.args.value: only one callMcpTool per action");
  const shared = plan(nested(3));
  assert.ok(shared.kind === "mcp" && shared.call?.tool === "list" && shared.updates.length === 3, "identical nodes share one call");
  assert.equal(refusal(plan(nested(1), { server: null })), "action.functionCall.args.updates.0.value.args.value: this surface did not come from an MCP server, so it cannot call tools");
  const local = plan({ functionCall: { call: "updateDataModel", args: { path: "/a", value: "x" } } });
  assert.deepEqual(local, { kind: "mcp", call: null, targetPointer: null, updates: [{ pointer: "/a", expression: "x" }] });
  assert.equal(refusal(plan({ functionCall: { call: "updateDataModel", args: { updates: [{ path: "/__proto__/x", value: 1 }] } } })), "action.functionCall.args.updates.0.path: is not a writable JSON Pointer");
  assert.equal(refusal(plan({ functionCall: { call: "updateDataModel", args: { updates: [{ value: 1 }] } } })), "action.functionCall.args.updates.0.path: needs a JSON Pointer path");
  assert.equal(refusal(plan({ functionCall: { call: "updateDataModel", args: { updates: [] } } })), "action.functionCall.args.updates: needs a list of {path, value} updates");
  assert.match(refusal(plan({ functionCall: { call: "updateDataModel", args: { updates: Array.from({ length: 17 }, () => ({ path: "/a", value: 1 })) } } })), /more than 16 updates/u);
});

test("finishing writes through jmespath, split, regexCapture and regexReplace; errors write nothing", () => {
  const result = a2uiMcpResultValue({ content: [{ type: "text", text: "id=42;tea,coffee" }, { type: "image", data: "x" }], structuredContent: { items: [{ name: "tea" }, { name: "coffee" }] } });
  assert.deepEqual(result, { isError: false, text: "id=42;tea,coffee", structuredContent: { items: [{ name: "tea" }, { name: "coffee" }] } });
  const planned = plan({
    functionCall: {
      call: "updateDataModel",
      args: {
        updates: [
          { path: "/names", value: { call: "jmespath", args: { value: { call: "callMcpTool", args: { name: "list" } }, expression: "structuredContent.items[*].name" } } },
          { path: "/id", value: { call: "regexCapture", args: { value: { call: "jmespath", args: { value: { call: "callMcpTool", args: { name: "list" } }, expression: "text" } }, pattern: "id=(\\d+)" } } },
          { path: "/parts", value: { call: "split", args: { value: { call: "jmespath", args: { value: { call: "callMcpTool", args: { name: "list" } }, expression: "text" } }, delimiter: ";" } } },
          { path: "/clean", value: { call: "regexReplace", args: { value: { call: "jmespath", args: { value: { call: "callMcpTool", args: { name: "list" } }, expression: "text" } }, pattern: "id=\\d+;", replacement: "" } } },
          { path: "/broken", value: { call: "jmespath", args: { value: { call: "callMcpTool", args: { name: "list" } }, expression: "[bad" } } },
        ],
      },
    },
    targetDataPath: undefined,
  });
  assert.equal(planned.kind, "mcp");
  if (planned.kind !== "mcp") return;
  const finish = finishA2uiMcpAction(planned, result, ctx);
  assert.deepEqual(finish.writes, [
    { pointer: "/names", value: ["tea", "coffee"] },
    { pointer: "/id", value: ["42"] },
    { pointer: "/parts", value: ["id=42", "tea,coffee"] },
    { pointer: "/clean", value: "tea,coffee" },
  ]);
  assert.deepEqual(finish.skipped, ["Update 5 (/broken) produced no value, so it was not written."]);
  const direct = plan({ functionCall: { call: "callMcpTool", args: { name: "t", targetDataPath: "/raw" } } });
  assert.ok(direct.kind === "mcp");
  if (direct.kind === "mcp") assert.deepEqual(finishA2uiMcpAction(direct, result, ctx).writes, [{ pointer: "/raw", value: result }]);
  assert.deepEqual(a2uiMcpResultValue({ content: [{ type: "text", text: "boom" }], isError: true }), { isError: true, text: "boom" });
  const omitted = a2uiMcpResultValue({ structuredContent: { big: "x".repeat(20_000) } }) as { structuredContentOmitted?: boolean };
  assert.equal(omitted.structuredContentOmitted, true);
});
