// Stale-chunk error recovery (specs/stale-chunk-recovery.md, row 2114).
// Run with: cd packages/ui && pnpm exec tsx --test test/staleChunkRecovery.row2114.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { isChunkLoadError } from "../src/chunkLoadError.js";
import { ScopedErrorBoundary } from "../src/ErrorBoundary.js";

void testDom;

test("recognizes dynamic import failures across browsers and bundlers", () => {
  for (const message of [
    "Failed to fetch dynamically imported module: file:///app/assets/Panel-1a2b.js",
    "error loading dynamically imported module",
    "Importing a module script failed.",
    "Loading chunk 42 failed.",
    "Loading CSS chunk panel failed.",
  ]) {
    assert.equal(isChunkLoadError(new Error(message)), true, message);
  }
  assert.equal(isChunkLoadError({ name: "ChunkLoadError", message: "x" }), true);
  assert.equal(isChunkLoadError(new Error("Cannot read properties of undefined")), false);
  assert.equal(isChunkLoadError(null), false);
});

function Boom({ message }: { message: string }): React.ReactElement {
  throw new Error(message);
}

async function render(message: string, variant: "panel" | "compact") {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const originalError = console.error;
  console.error = () => undefined;
  try {
    await act(async () =>
      root.render(
        <>
          <ScopedErrorBoundary scope="test" variant={variant}>
            <Boom message={message} />
          </ScopedErrorBoundary>
          <p id="other">other pane</p>
        </>,
      ),
    );
  } finally {
    console.error = originalError;
  }
  return { host, root };
}

for (const variant of ["panel", "compact"] as const) {
  test(`${variant} boundary: a stale chunk offers Reload only; other panes stay usable`, async () => {
    const stale = await render("Failed to fetch dynamically imported module: x.js", variant);
    const labels = Array.from(stale.host.querySelectorAll("button")).map((button) => button.textContent?.trim());
    assert.equal(labels.length, 1);
    assert.equal(labels[0], "Reload app");
    assert.ok(stale.host.querySelector("#other"));
    await act(async () => stale.root.unmount());

    const ordinary = await render("boom", variant);
    const ordinaryLabels = Array.from(ordinary.host.querySelectorAll("button")).map((button) => button.textContent?.trim() ?? "");
    assert.ok(ordinaryLabels.some((label) => label === "Try this section again"), ordinaryLabels.join("|"));
    await act(async () => ordinary.root.unmount());
  });
}
