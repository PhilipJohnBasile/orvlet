// A real plugin manifest's answer-card functions (specs/plugin-answer-functions.md, row 1955).
// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/plugin-answer-functions.row1955.test.ts
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { enumeratePluginComponents } from "../src/plugins/plugin-components.js";
import { readManifest } from "../src/plugins/plugin-loader.js";
import type { PluginDiagnostic } from "@orvlet/contracts";

test("a plugin manifest declares answer-card functions and the inventory lists their signatures", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-plugin-functions-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const manifestPath = join(root, "plugin.json");
  await writeFile(
    manifestPath,
    JSON.stringify({
      name: "calculator",
      version: "1.0.0",
      description: "A calculator plugin.",
      answerCardFunctions: [
        {
          name: "discounted_total",
          description: "Total after a percentage discount.",
          arguments: [
            { name: "total", type: "number" },
            { name: "percent", type: "number" },
          ],
          returns: "number",
          body: ["mul", "$total", ["sub", 1, ["div", "$percent", 100]]],
        },
        {
          name: "bad",
          description: "Calls JavaScript.",
          arguments: [],
          returns: "text",
          body: ["eval", "process.env"],
        },
      ],
    }),
  );
  const diagnostics: PluginDiagnostic[] = [];
  const manifest = readManifest(manifestPath, diagnostics);
  assert.equal(diagnostics.length, 0);
  assert.equal(manifest?.name, "calculator");
  const groups = enumeratePluginComponents(root, manifest);
  const functions = groups.find((group) => group.kind === "function");
  assert.ok(functions, "the inventory has a Functions group");
  assert.equal(functions.items[0]?.name, "discounted_total");
  assert.equal(functions.items[0]?.description, "discounted_total(total: number, percent: number) → number");
  assert.match(functions.items[1]?.description ?? "", /unknown function "eval"/u);
});

test("a manifest without the field declares nothing", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-plugin-functions-none-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const manifestPath = join(root, "plugin.json");
  await writeFile(manifestPath, JSON.stringify({ name: "plain", version: "1.0.0" }));
  const diagnostics: PluginDiagnostic[] = [];
  const manifest = readManifest(manifestPath, diagnostics);
  const groups = enumeratePluginComponents(root, manifest);
  assert.equal(groups.some((group) => group.kind === "function"), false);
});
