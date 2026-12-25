// specs/session-fast-mode.md: the composer tracks task-local selections independently of legacy fastMode.
// The source-derived React harness below exercises the exact modelControlsSectionNode dependency contract
// without importing the full composer module (whose image assets are unsupported by Node's TSX loader).
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import React, { act, useMemo } from "react";
import { createRoot } from "react-dom/client";
import * as ts from "typescript";

const TIER_DEPENDENCY = "snapshot?.config.serviceTierSelection";
const LEGACY_ALIAS_DEPENDENCY = "snapshot?.config.fastMode";

function modelControlsMemo(sourceText: string): { callback: string; dependencies: string[] } {
  const source = ts.createSourceFile(
    "ConversationComposer.tsx",
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  let memo: { callback: string; dependencies: string[] } | null = null;
  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === "modelControlsSectionNode" &&
      node.initializer &&
      ts.isCallExpression(node.initializer) &&
      node.initializer.expression.getText(source) === "useMemo"
    ) {
      const callback = node.initializer.arguments[0];
      const candidate = node.initializer.arguments[1];
      if (callback && candidate && ts.isArrayLiteralExpression(candidate)) {
        memo = {
          callback: callback.getText(source),
          dependencies: candidate.elements.map((dependency) => dependency.getText(source)),
        };
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  assert.ok(memo, "modelControlsSectionNode must retain its explicit useMemo dependency list");
  return memo;
}

function TierMemoHarness({
  testId,
  selection,
  fastMode,
  productionTracksSelection,
}: {
  testId: string;
  selection: "flex" | "default" | "priority";
  fastMode: boolean;
  productionTracksSelection: boolean;
}) {
  const dependencies = productionTracksSelection ? [fastMode, selection] : [fastMode];
  const memoizedSelection = useMemo(() => selection, dependencies);
  return React.createElement("output", { "data-testid": testId }, memoizedSelection);
}

test("model controls rerender when the tier changes but fastMode stays false", async () => {
  const sourceText = await readFile(
    new URL("../src/v4/ConversationComposer.tsx", import.meta.url),
    "utf8",
  );
  const { callback, dependencies } = modelControlsMemo(sourceText);
  assert.ok(callback.includes(TIER_DEPENDENCY), "the toolbar reads the canonical selection");
  const productionTracksSelection = dependencies.includes(TIER_DEPENDENCY);
  assert.ok(
    dependencies.includes(LEGACY_ALIAS_DEPENDENCY),
    "the compatibility alias remains a dependency for legacy fast-mode updates",
  );

  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const rendered: string[] = [];
  const render = (taskA: "flex" | "default" | "priority") => {
    root.render(
      React.createElement(
        "section",
        null,
        React.createElement(TierMemoHarness, {
          key: "task-a",
          testId: "task-a-tier",
          selection: taskA,
          fastMode: taskA === "priority",
          productionTracksSelection,
        }),
        React.createElement(TierMemoHarness, {
          key: "task-b",
          testId: "task-b-tier",
          selection: "flex",
          fastMode: false,
          productionTracksSelection,
        }),
      ),
    );
  };
  const readRendered = () => ({
    taskA: container.querySelector("[data-testid='task-a-tier']")?.textContent ?? "",
    taskB: container.querySelector("[data-testid='task-b-tier']")?.textContent ?? "",
  });

  try {
    await act(async () => render("flex"));
    rendered.push(JSON.stringify(readRendered()));
    await act(async () => render("default"));
    rendered.push(JSON.stringify(readRendered()));
    await act(async () => render("priority"));
    rendered.push(JSON.stringify(readRendered()));

    assert.deepEqual(
      rendered,
      [
        JSON.stringify({ taskA: "flex", taskB: "flex" }),
        JSON.stringify({ taskA: "default", taskB: "flex" }),
        JSON.stringify({ taskA: "priority", taskB: "flex" }),
      ],
      "the production dependency list must update Economy → Standard with fastMode=false, then Priority, while the second task stays unchanged",
    );
    assert.equal(
      productionTracksSelection,
      true,
      "canonical serviceTierSelection is a memo dependency",
    );
  } finally {
    await act(async () => root.unmount());
    container.replaceChildren();
  }
});
