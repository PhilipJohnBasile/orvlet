// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/mermaidRendering.test.ts
// Inline Mermaid diagrams (specs/inline-visualization.md): which code blocks render as a diagram
// (a mermaid/mmd fence, or an unlabelled or plain-text fence that starts like a diagram, never
// ordinary code), and the automatic-render budget (deferred while the window is hidden, skipped for
// oversized, overlong or overly complex sources).
import assert from "node:assert/strict";
import test from "node:test";
import { isMermaidLanguage, shouldRenderMermaidCodeBlock } from "../src/lib/mermaidLanguage.ts";
import { resolveMermaidAutoRenderDecision } from "../src/lib/mermaidRenderBudget.ts";

const FLOW = "graph TD\n  A[Request] --> B{Cached?}\n  B -->|yes| C[Serve]\n  B -->|no| D[Fetch]\n  D --> C\n";

test("mermaid fences, and unlabelled fences that start like a diagram, render", () => {
  assert.equal(isMermaidLanguage(" Mermaid "), true);
  assert.equal(isMermaidLanguage("mmd"), true);
  assert.equal(isMermaidLanguage("markdown"), false);
  assert.equal(shouldRenderMermaidCodeBlock("mermaid", "anything"), true);
  assert.equal(shouldRenderMermaidCodeBlock("", FLOW), true);
  assert.equal(shouldRenderMermaidCodeBlock("text", "sequenceDiagram\n  A->>B: hi"), true);
  assert.equal(shouldRenderMermaidCodeBlock("", "---\ntitle: Flow\n---\nflowchart LR\n  a --> b"), true, "front matter is skipped");
  assert.equal(shouldRenderMermaidCodeBlock("ts", FLOW), false, "labelled code is never guessed");
  assert.equal(shouldRenderMermaidCodeBlock("", "const graph = 1;"), false);
  assert.equal(shouldRenderMermaidCodeBlock("", ""), false);
});

test("the automatic render waits for a visible window and skips oversized diagrams", () => {
  assert.equal(resolveMermaidAutoRenderDecision(FLOW, { documentVisibilityState: "visible" }).shouldRender, true);
  const hidden = resolveMermaidAutoRenderDecision(FLOW, { documentVisibilityState: "hidden" });
  assert.deepEqual(hidden.shouldRender === false && hidden.reason, "document-hidden");
  const big = resolveMermaidAutoRenderDecision(`graph TD\n${"  a --> b\n".repeat(10)}`, { documentVisibilityState: "visible", maxSourceChars: 50 });
  assert.deepEqual(big.shouldRender === false && big.reason, "source-too-large");
  const long = resolveMermaidAutoRenderDecision(`graph TD\n${"  a --> b\n".repeat(20)}`, { documentVisibilityState: "visible", maxLines: 10 });
  assert.deepEqual(long.shouldRender === false && long.reason, "line-count-too-large");
  const complex = resolveMermaidAutoRenderDecision(`graph TD\n${"  a[x] --> b[y]\n".repeat(30)}`, { documentVisibilityState: "visible", maxComplexityScore: 10 });
  assert.deepEqual(complex.shouldRender === false && complex.reason, "complexity-too-large");
  assert.ok(complex.metrics.edgeLikeTokenCount >= 30 && complex.metrics.nodeLikeTokenCount >= 30, JSON.stringify(complex.metrics));
});
