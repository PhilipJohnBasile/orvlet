// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/src/components/ui/__tests__/scrollBehavior.test.ts
// Smooth scrolling respects Reduce motion (DESIGN.md "Appearance preferences"): scrollBehavior() is "auto" when the
// root carries data-reduce-motion="reduce" or the system asks for reduced motion, and "smooth" otherwise.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { afterEach } from "node:test";
import { scrollBehavior } from "../../../hooks/usePrefersReducedMotion.js";

const globals = globalThis as { document?: unknown; window?: unknown };
const original = { document: globals.document, window: globals.window };

function stubEnvironment(options: { attribute: string | null; systemReduce: boolean }) {
  globals.document = {
    documentElement: {
      getAttribute: (name: string) => (name === "data-reduce-motion" ? options.attribute : null),
    },
  };
  globals.window = {
    matchMedia: (query: string) => ({
      matches: query === "(prefers-reduced-motion: reduce)" && options.systemReduce,
    }),
  };
}

afterEach(() => {
  globals.document = original.document;
  globals.window = original.window;
});

test('scrollBehavior() is "auto" when data-reduce-motion="reduce" is set', () => {
  stubEnvironment({ attribute: "reduce", systemReduce: false });
  assert.equal(scrollBehavior(), "auto");
});

test('scrollBehavior() is "auto" when the system reduces motion', () => {
  stubEnvironment({ attribute: null, systemReduce: true });
  assert.equal(scrollBehavior(), "auto");
});

test('scrollBehavior() is "smooth" when motion is not reduced', () => {
  stubEnvironment({ attribute: "no-preference", systemReduce: false });
  assert.equal(scrollBehavior(), "smooth");
});

test("the converted call sites no longer hard-code smooth scrolling", async () => {
  for (const file of [
    "../../../MarkdownOutline.tsx",
    "../../../spotlight/spotlightKnowledgeFocus.ts",
    "../../../settings/model-library/TrainStudioCard.tsx",
  ]) {
    const source = await readFile(new URL(file, import.meta.url), "utf8");
    assert.doesNotMatch(source, /behavior: "smooth"/u, file);
    assert.match(source, /behavior: scrollBehavior\(\)/u, file);
  }
});
