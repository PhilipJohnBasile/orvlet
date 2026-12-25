import assert from "node:assert/strict";
import { createRequire } from "node:module";
import vm from "node:vm";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import type { Page } from "playwright-core";
import { captureManagedCdpSnapshot, resolveSnapshotElement } from "../src/browser/snapshot.ts";

function fixture() {
  const dom = new JSDOM('<input id="pw" type="password" value="synthetic-secret"><input id="card" autocomplete="section-pay billing cc-number" value="synthetic-card"><input id="code" autocomplete="one-time-code" value="synthetic-code"><textarea id="textpw" autocomplete="new-password">synthetic-textarea</textarea><input id="plain" value="ordinary value"><select id="card-select" autocomplete="cc-number"><optgroup label="synthetic-group"><option role="option" selected aria-label="synthetic-option-label" title="synthetic-option-title">synthetic-card-selection</option></optgroup></select>', { url: "https://example.test", runScripts: "outside-only" });
  dom.window.HTMLElement.prototype.getBoundingClientRect = () => ({ x: 0, y: 0, top: 0, left: 0, bottom: 20, right: 100, width: 100, height: 20, toJSON() {} });
  let disposedElements = 0;
  function handle(value: unknown): unknown {
    return {
      async getProperty(key: string) { return handle((value as Record<string, unknown>)[key]); },
      async jsonValue() { return JSON.parse(JSON.stringify(value)); },
      async getProperties() { return new Map(Object.entries(value as object).map(([key, item]) => [key, handle(item)])); },
      asElement() { return value instanceof dom.window.Element ? this : null; },
      async evaluate(fn: (node: unknown) => unknown) { return fn(value); },
      async dispose() { if (value instanceof dom.window.Element) disposedElements++; },
    };
  }
  const page = {
    async evaluateHandle(source: string | ((arg: unknown) => unknown), argument: unknown) {
      const collected = typeof source === "string" ? dom.window.eval(source) : dom.window.eval(`(${source.toString()})`)(argument);
      return handle(collected);
    },
  } as unknown as Page;
  return { page, dom, disposed: () => disposedElements };
}

async function verifySnapshot(capture: typeof captureManagedCdpSnapshot, resolve: typeof resolveSnapshotElement) {
  const { page, dom, disposed } = fixture();
  try {
    const snapshot = await capture(page);
    assert.equal(JSON.stringify(snapshot).includes("synthetic-"), false, "snapshot excludes every sensitive field value and option label");
    for (const id of ["pw", "card", "code", "textpw", "card-select"]) {
      const entry = snapshot.elements.find((element) => element.attributes?.id === id)!;
      assert.equal(entry.value, "[REDACTED]");
      assert.ok(await resolve(page, entry.ref));
    }
    assert.equal(snapshot.elements.find((element) => element.attributes?.id === "plain")?.value, "ordinary value");
    assert.equal((dom.window.document.getElementById("pw") as HTMLInputElement).value, "synthetic-secret");
    await capture(page);
    assert.equal(disposed(), 7);
    dom.window.document.getElementById("pw")!.remove();
    assert.equal(await resolve(page, "e1"), undefined);
    assert.equal(dom.window.__name, undefined);
    assert.equal(dom.window.__orvletRefs, undefined);
  } finally { dom.window.close(); }
}

test("managed snapshot runs without page helpers, masks values and keeps adapter-owned refs", async () => {
  await verifySnapshot(captureManagedCdpSnapshot, resolveSnapshotElement);
});

test("the minified keepNames bundle runs the same collector in a clean page", async () => {
  const source = fileURLToPath(new URL("../src/browser/snapshot.ts", import.meta.url));
  const result = await build({ entryPoints: [source], bundle: true, packages: "external", write: false, minify: true, keepNames: true, platform: "node", format: "cjs" });
  const module = { exports: {} as { captureManagedCdpSnapshot: typeof captureManagedCdpSnapshot; resolveSnapshotElement: typeof resolveSnapshotElement } };
  vm.runInNewContext(result.outputFiles[0]!.text, { module, exports: module.exports, require: createRequire(import.meta.url) });
  await verifySnapshot(module.exports.captureManagedCdpSnapshot, module.exports.resolveSnapshotElement);
});
