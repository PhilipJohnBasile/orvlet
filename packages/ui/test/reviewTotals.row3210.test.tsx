// Row 3210 (specs/review-and-diff.md, "Totals and comparison base"): the Review toolbar shows the
// file/add/delete totals of the selected Host-resolved scope and the comparison base it used.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { StoreProvider } from "../src/store/StoreProvider.js";
import { GitPaneReviewToolbar } from "../src/GitPaneReviewToolbar.js";

const unsubscribe = () => () => {};
const broadcastService = new Proxy({}, { get: () => unsubscribe }) as never;

test("row 3210: the toolbar totals name the comparison base", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <OrvletIntlProvider>
          <StoreProvider broadcastService={broadcastService}>
            <GitPaneReviewToolbar
              files={[
                { path: "/repo/a.ts", displayPath: "a.ts", viewed: false },
                { path: "/repo/b.ts", displayPath: "b.ts", viewed: false },
              ]}
              viewedCount={0}
              totals={{ files: 2, added: 3, removed: 1, base: "main (1a2b3c4)" }}
              hunkProgress={null}
              onNextUnreviewed={() => {}}
              anyExpanded={false}
              hideGenerated={false}
              hiddenGeneratedCount={0}
              onExpandAll={() => {}}
              onCollapseAll={() => {}}
              onHideGeneratedChange={() => {}}
              onJumpToFile={() => {}}
            />
          </StoreProvider>
        </OrvletIntlProvider>,
      ),
    );
    const totals = container.querySelector('[data-testid="git-review-totals"]');
    assert.ok(totals, "the totals row renders");
    assert.equal(totals.getAttribute("data-comparison-base"), "main (1a2b3c4)");
    assert.match(totals.textContent ?? "", /2 files changed/u);
    assert.match(totals.textContent ?? "", /\+3/u);
    assert.match(totals.textContent ?? "", /-1/u);
    assert.match(totals.textContent ?? "", /compared with main \(1a2b3c4\)/u);
  } finally {
    await act(async () => root.unmount());
  }
});
