// Row 3490: the five InteractiveAnswer* selects use the accessible Radix
// Select instead of raw <select> controls, preserving label association and
// Escape handling on the trigger.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --experimental-test-module-mocks --test packages/ui/test/interactiveAnswer.row3490.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { InteractiveAnswerBlock } from "../src/visualization/InteractiveAnswerBlock.js";
import { parseInteractiveAnswer } from "../src/visualization/interactiveAnswer.js";

const fixture = (name: string) => readFileSync(new URL(`../../../tests/fixtures/${name}`, import.meta.url), "utf8").trim();

const CASES: Array<[string, string]> = [
  ["diagram", fixture("interactive-answer-diagram-row1466.jsonl")],
  ["scene", fixture("interactive-answer-scene.jsonl")],
  ["split", fixture("interactive-answer-split.jsonl")],
  ["form", fixture("interactive-answer-forms.jsonl").split("\n")[0]!],
  // No shipped tool fixture uses a select node; build one through the parser.
  ["tool", JSON.stringify({
    id: "picker", type: "tool", title: "Picker",
    state: [{ name: "size", value: "Small" }],
    root: { kind: "stack", children: [{ kind: "select", label: "Size", bind: "size", options: ["Small", "Large"] }] },
  })],
];

for (const [name, source] of CASES) {
  test(`row 3490: ${name} picker is a Radix Select, not a raw select`, async () => {
    assert.deepEqual(parseInteractiveAnswer(source).errors, [], `${name} fixture parses`);
    const container = testDom.window.document.getElementById("root")!;
    const root = createRoot(container);
    try {
      await act(async () => root.render(<InteractiveAnswerBlock source={source} streaming={false} scopeKey={`row3490:${name}`} />));
      // Radix renders one hidden, aria-hidden native select per Select as an
      // accessibility fallback; no user-facing raw <select> may remain.
      const visibleSelects = [...container.querySelectorAll("select")].filter((el) => el.getAttribute("aria-hidden") !== "true");
      assert.equal(visibleSelects.length, 0, `${name} has no user-facing raw select`);
      assert.ok(container.querySelector('[data-slot="select-trigger"]'), `${name} renders a Select trigger`);
    } finally {
      await act(async () => root.unmount());
    }
  });
}
