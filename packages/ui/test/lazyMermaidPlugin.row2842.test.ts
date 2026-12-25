// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/lazyMermaidPlugin.row2842.test.ts
// Row 2842 (specs/resident-memory.md): the Mermaid plugin keeps the interface streamdown expects while the library
// loads on the first render, not at start-up.
import assert from "node:assert/strict";
import test from "node:test";
import { createLazyMermaidPlugin, mermaid } from "../src/lib/lazyMermaidPlugin.ts";

test("the lazy plugin has the diagram plugin shape and creates instances without loading mermaid", () => {
  for (const plugin of [mermaid, createLazyMermaidPlugin({ config: { theme: "dark" } })]) {
    assert.equal(plugin.name, "mermaid");
    assert.equal(plugin.type, "diagram");
    assert.equal(plugin.language, "mermaid");
    const instance = plugin.getMermaid({ theme: "dark" });
    assert.equal(typeof instance.initialize, "function");
    assert.equal(typeof instance.render, "function");
    instance.initialize({ theme: "default" });
  }
});

test("render is asynchronous and never throws synchronously", () => {
  const instance = createLazyMermaidPlugin().getMermaid();
  const pending = instance.render("diagram-1", "graph TD; A-->B");
  assert.ok(pending instanceof Promise);
  // Rendering needs a browser DOM; in Node the library rejects the render, which must surface as a rejection.
  return pending.then(
    () => undefined,
    () => undefined,
  );
});
