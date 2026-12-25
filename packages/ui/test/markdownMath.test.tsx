// specs/artifacts.md "Math in Markdown artifacts" and specs/hardware-accelerated-canvas.md: Markdown
// artifacts and chat messages render TeX with the bundled KaTeX. Run:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/markdownMath.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
// The test runner compiles JSX with the classic runtime.
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { MarkdownPreviewContent } from "../src/previewPaneMarkdownContent.js";
import { buildDerivedPrintDocument } from "../src/artifacts/artifactBytes.js";

async function renderMarkdown(content: string): Promise<HTMLElement> {
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<MarkdownPreviewContent content={content} />));
  // Streamdown renders blocks after its first effects.
  for (let attempt = 0; attempt < 50 && !container.querySelector(".katex, .katex-error, p"); attempt += 1) {
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  }
  await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
  return container;
}

test("inline and display math in a Markdown artifact render KaTeX markup", async () => {
  const container = await renderMarkdown(
    ["# Energy", "", "Mass–energy: $E = mc^2$ holds.", "", "$$", "\\int_0^1 x^2\\,dx = \\frac{1}{3}", "$$"].join("\n"),
  );
  const katex = container.querySelectorAll(".katex");
  assert.ok(katex.length >= 2, `expected inline and display math, got ${container.innerHTML.slice(0, 500)}`);
  assert.ok(container.querySelector(".katex-display"), "display math is a block");
  assert.ok(container.querySelector("annotation[encoding='application/x-tex']")?.textContent?.includes("E = mc^2"));
  assert.match(container.textContent ?? "", /holds\./);
  assert.equal(container.querySelector("script"), null);
  // The derived print view keeps the math through KaTeX's MathML.
  const printed = buildDerivedPrintDocument("Energy", container.innerHTML);
  assert.match(printed, /<math[\s>]/);
  assert.match(printed, /\.katex-html\{display:none\}/);
});

test("invalid TeX renders as text, not an exception", async () => {
  const container = await renderMarkdown("Broken: $\\frac{1}{$ end");
  assert.match(container.textContent ?? "", /Broken/);
  assert.match(container.textContent ?? "", /end/);
});
