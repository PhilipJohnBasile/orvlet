// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/crossEditorExecutableRow1611.test.ts
// Row 1611 (specs/cross-editor-executable-translation.md): the executable-translation planner is
// disabled by default. It classifies every piece the row 1610 inspectors report, never assigns a
// runnable disposition to foreign code, fails closed on unknown kinds, and its gate always throws.
import assert from "node:assert/strict";
import test from "node:test";
import {
  CROSS_EDITOR_EXECUTABLE_MATRIX,
  CROSS_EDITOR_EXECUTABLE_TRANSLATION_ENABLED,
  assertExecutableTranslationEnabled,
  planExecutableTranslation,
} from "@orvlet/shared/cross-editor-executable";
import {
  inspectJetBrainsPluginXml,
  inspectNovaExtensionManifest,
  inspectVsCodeExtensionManifest,
} from "@orvlet/shared/cross-editor-manifest";

const RUNNABLE = new Set(["usable-now", "translatable"]);

test("running foreign code is disabled and its gate always throws", () => {
  assert.equal(CROSS_EDITOR_EXECUTABLE_TRANSLATION_ENABLED, false);
  assert.throws(() => assertExecutableTranslationEnabled(), /owner security decision/);
});

test("a code-bearing VS Code extension: every piece planned, code never runnable", () => {
  const report = inspectVsCodeExtensionManifest({
    name: "demo",
    publisher: "acme",
    version: "1.0.0",
    main: "./out/main.js",
    activationEvents: ["onCommand:demo.run"],
    contributes: {
      commands: [{ command: "demo.run", title: "Run" }],
      themes: [{ label: "Demo Dark", uiTheme: "vs-dark", path: "./themes/dark.json" }],
      debuggers: [{ type: "demo" }],
      taskDefinitions: [{ type: "demo" }],
      mcpServerDefinitionProviders: [{ id: "demo-mcp" }],
      somethingNew: [{ anything: true }],
    },
  });
  const plan = planExecutableTranslation(report);
  assert.deepEqual(
    plan.entries.map((entry) => entry.kind),
    report.pieces.map((piece) => piece.kind),
    "one entry per inspected piece, in order, nothing dropped",
  );
  const byKind = new Map(plan.entries.map((entry) => [entry.kind, entry]));
  assert.equal(byKind.get("main")?.disposition, "blocked-owner-decision");
  assert.ok(byKind.get("main")?.requiredApprovals.includes("owner-security-decision"));
  assert.equal(byKind.get("activationEvents")?.disposition, "blocked-owner-decision");
  assert.equal(byKind.get("debuggers")?.disposition, "blocked-owner-decision");
  assert.equal(byKind.get("taskDefinitions")?.disposition, "blocked-owner-decision");
  assert.equal(byKind.get("commands")?.disposition, "generate-orvlet-skeleton");
  assert.deepEqual(
    byKind.get("commands")?.requiredApprovals,
    ["enable-extension"],
    "class 1 runs no foreign code; the generated Orvlet file needs the normal extension enable",
  );
  assert.equal(byKind.get("mcpServerDefinitionProviders")?.disposition, "bridge-existing-owner");
  assert.match(byKind.get("mcpServerDefinitionProviders")?.owner ?? "", /MCP/);
  assert.equal(
    byKind.get("themes")?.disposition,
    "not-executable",
    "declarative pieces stay with row 1610",
  );
  assert.equal(
    byKind.get("somethingNew")?.disposition,
    "blocked-owner-decision",
    "unknown kinds fail closed",
  );
  assert.equal(plan.needsOwnerDecision, true);
  for (const entry of plan.entries) {
    assert.ok(!RUNNABLE.has(entry.disposition), `${entry.kind} must never be runnable`);
  }
});

test("a theme-only VS Code extension needs no owner decision", () => {
  const report = inspectVsCodeExtensionManifest({
    name: "themes-only",
    contributes: { themes: [{ label: "Soft", uiTheme: "vs", path: "./soft.json" }] },
  });
  const plan = planExecutableTranslation(report);
  assert.deepEqual(
    plan.entries.map((entry) => entry.disposition),
    ["not-executable"],
  );
  assert.equal(plan.needsOwnerDecision, false);
});

test("JetBrains and Nova executable pieces are blocked the same way", () => {
  const jetbrains = planExecutableTranslation(
    inspectJetBrainsPluginXml(
      '<idea-plugin><id>com.acme.demo</id><name>Demo</name><actions><action id="Demo.Run"/></actions></idea-plugin>',
    ),
  );
  const jetbrainsByKind = new Map(
    jetbrains.entries.map((entry) => [entry.kind, entry.disposition]),
  );
  assert.equal(jetbrainsByKind.get("pluginCode"), "blocked-owner-decision");
  assert.equal(jetbrainsByKind.get("actions"), "generate-orvlet-skeleton");
  assert.equal(jetbrainsByKind.get("extensions"), undefined, "this descriptor declares no extensions");
  assert.equal(jetbrains.needsOwnerDecision, true);

  const nova = planExecutableTranslation(
    inspectNovaExtensionManifest({
      identifier: "com.acme.demo",
      name: "Demo",
      main: "main.js",
      commands: [{ command: "demo.run", title: "Run" }],
      mysteryField: true,
    }),
  );
  const novaByKind = new Map(nova.entries.map((entry) => [entry.kind, entry.disposition]));
  assert.equal(novaByKind.get("main"), "blocked-owner-decision");
  assert.equal(novaByKind.get("commands"), "generate-orvlet-skeleton");
  assert.equal(
    novaByKind.get("mysteryField"),
    "blocked-owner-decision",
    "unrecognized fields fail closed",
  );
  assert.equal(nova.needsOwnerDecision, true);
});

test("an inspector error yields an empty plan with the error preserved", () => {
  const plan = planExecutableTranslation(inspectVsCodeExtensionManifest("not an object"));
  assert.deepEqual(plan.entries, []);
  assert.match(plan.error ?? "", /not a JSON object/);
  assert.equal(plan.needsOwnerDecision, false);
});

test("the matrix never offers execution: approvals are drawn from the closed set", () => {
  const allowed = new Set([
    "install",
    "enable-extension",
    "network",
    "tool-calls",
    "owner-security-decision",
  ]);
  for (const [kind, row] of Object.entries(CROSS_EDITOR_EXECUTABLE_MATRIX)) {
    assert.notEqual(
      row.disposition,
      "not-executable",
      `${kind} is in the matrix because it is executable`,
    );
    if (row.disposition === "blocked-owner-decision") {
      assert.ok(
        row.requiredApprovals.includes("owner-security-decision"),
        `${kind} needs the owner decision`,
      );
    }
    if (row.disposition === "generate-orvlet-skeleton") {
      assert.ok(row.requiredApprovals.includes("enable-extension"), `${kind} needs the extension enable`);
      assert.ok(!row.requiredApprovals.includes("install"), `${kind} installs nothing foreign`);
    }
    for (const approval of row.requiredApprovals) assert.ok(allowed.has(approval), approval);
  }
});
