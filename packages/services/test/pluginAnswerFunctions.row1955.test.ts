// Plugin answer-card functions on the Host (specs/plugin-answer-functions.md, row 1955).
// Run with: pnpm exec tsx --test packages/services/test/pluginAnswerFunctions.row1955.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { createPluginManagementService } from "../src/plugins/pluginManagementService.js";
import type { PluginAnswerFunctionSummary } from "@orvlet/contracts";

const discount: PluginAnswerFunctionSummary = {
  name: "discounted_total",
  description: "Total after a percentage discount.",
  arguments: [
    { name: "total", type: "number" },
    { name: "percent", type: "number" },
  ],
  returns: "number",
  body: ["mul", "$total", ["sub", 1, ["div", "$percent", 100]]],
};

const broken: PluginAnswerFunctionSummary = {
  name: "broken",
  description: "An invalid declaration.",
  arguments: [],
  returns: "text",
  error: "answerCardFunctions.0: unknown function \"eval\"",
};

function serviceFor(plugins: unknown[]) {
  return createPluginManagementService({
    orvletAgentService: {
      listPlugins: async () => ({ plugins }),
    } as never,
  });
}

const target = { workspacePath: "/tmp/orvlet-answer-functions" };

test("only enabled installed plugins expose functions; invalid entries stay listed with their error", async () => {
  const service = serviceFor([
    { id: "calc@local", name: "Calculator", rootPath: "/plugins/calc", enabled: true, packageStatus: "installed", mcpServerNames: [], answerCardFunctions: [discount, broken] },
    { id: "off@local", name: "Off", rootPath: "/plugins/off", enabled: false, packageStatus: "installed", mcpServerNames: [], answerCardFunctions: [discount] },
    { id: "gone@local", name: "Gone", rootPath: "/plugins/gone", enabled: true, packageStatus: "missing", mcpServerNames: [], answerCardFunctions: [discount] },
  ]);
  const { functions } = await service.listPluginAnswerFunctions!(target as never);
  assert.deepEqual(functions.map((entry) => entry.reference), ["calc@local::discounted_total", "calc@local::broken"]);
  assert.equal(functions[0]!.description, discount.description);
  assert.deepEqual(functions[0]!.arguments, discount.arguments);
  assert.match(functions[1]!.error ?? "", /unknown function/u);
});

test("a call runs the declared pure body for the enabled plugin", async () => {
  const service = serviceFor([
    { id: "calc@local", name: "Calculator", rootPath: "/plugins/calc", enabled: true, packageStatus: "installed", mcpServerNames: [], answerCardFunctions: [discount] },
  ]);
  assert.deepEqual(await service.callPluginAnswerFunction!({ ...target, pluginId: "calc@local", name: "discounted_total", arguments: [200, 10] } as never), {
    value: 180,
    text: "180",
  });
});

test("a disabled plugin, an invalid function and wrong arguments are refused", async () => {
  const service = serviceFor([
    { id: "calc@local", name: "Calculator", rootPath: "/plugins/calc", enabled: true, packageStatus: "installed", mcpServerNames: [], answerCardFunctions: [discount, broken] },
    { id: "off@local", name: "Off", rootPath: "/plugins/off", enabled: false, packageStatus: "installed", mcpServerNames: [], answerCardFunctions: [discount] },
  ]);
  await assert.rejects(
    service.callPluginAnswerFunction!({ ...target, pluginId: "off@local", name: "discounted_total", arguments: [200, 10] } as never),
    /not enabled/u,
  );
  await assert.rejects(
    service.callPluginAnswerFunction!({ ...target, pluginId: "calc@local", name: "broken", arguments: [] } as never),
    /Unknown plugin answer function/u,
  );
  await assert.rejects(
    service.callPluginAnswerFunction!({ ...target, pluginId: "calc@local", name: "discounted_total", arguments: ["200", 10] } as never),
    /expects a number/u,
  );
  await assert.rejects(
    service.callPluginAnswerFunction!({ ...target, pluginId: "calc@local", name: "discounted_total", arguments: [200] } as never),
    /takes 2 arguments/u,
  );
});

test("the declaration survives a new Host instance unchanged", async () => {
  const plugins = [
    { id: "calc@local", name: "Calculator", rootPath: "/plugins/calc", enabled: true, packageStatus: "installed", mcpServerNames: [], answerCardFunctions: [discount] },
  ];
  const first = serviceFor(plugins);
  const second = serviceFor(plugins);
  assert.deepEqual(
    await first.callPluginAnswerFunction!({ ...target, pluginId: "calc@local", name: "discounted_total", arguments: [50, 0] } as never),
    await second.callPluginAnswerFunction!({ ...target, pluginId: "calc@local", name: "discounted_total", arguments: [50, 0] } as never),
  );
});
