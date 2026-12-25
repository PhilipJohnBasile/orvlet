import "./domGlobals.js";
// Run with: pnpm exec tsx --test packages/ui/test/diffLineOpenInTab.row1786.test.tsx (from packages/ui)
// Open with > New tab on a diff line (specs/native-desktop-edges.md, "Diff viewer"; ledger row 1786): the line the
// pointer is on maps to a line of the file as it is now, and the menu opens the whole file in an app tab there.
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { DiffLineContextMenu } from "../src/DiffLineContextMenu.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { buildDiffLineTabSource } from "../src/lib/diffLineTabSource.js";
import { newFileLineForDiffRange, type DiffTextSource } from "../src/lib/diffLineText.js";
import { testDom } from "./domGlobals.js";

// Radix positions the menu with these; JSDOM has no layout.
const globals = globalThis as unknown as Record<string, unknown>;
globals.DOMRect ??= testDom.window.DOMRect ?? class { constructor(public x = 0, public y = 0, public width = 0, public height = 0) {} };
globals.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };

const PATCH = [
  "diff --git a/src/a.ts b/src/a.ts",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -10,6 +10,6 @@",
  " context one",
  "-old line A",
  "-old line B",
  "+new line A",
  " context two",
  "+added tail",
  " context three",
].join("\n");
const SOURCE: DiffTextSource = { kind: "patch", patch: PATCH };

test("a diff line maps to the file as it is now: added and context lines keep their number, a removed line stands where it was", () => {
  assert.equal(newFileLineForDiffRange(SOURCE, { side: "additions", start: 11, end: 11 }), 11);
  assert.equal(newFileLineForDiffRange(SOURCE, { side: "additions", start: 14, end: 12 }), 12, "a range opens at its first line");
  // Old lines 10 (context), 11 (-A), 12 (-B), 13 (context). New: 10 context, 11 +A, 12 context.
  assert.equal(newFileLineForDiffRange(SOURCE, { side: "deletions", start: 10, end: 10 }), 10);
  assert.equal(newFileLineForDiffRange(SOURCE, { side: "deletions", start: 11, end: 11 }), 11, "removed lines stand at the line that took their place");
  assert.equal(newFileLineForDiffRange(SOURCE, { side: "deletions", start: 12, end: 12 }), 11, "both removed lines stand at the line that replaced them");
  assert.equal(newFileLineForDiffRange(SOURCE, { side: "deletions", start: 13, end: 13 }), 12);
  assert.equal(newFileLineForDiffRange(SOURCE, { side: "deletions", start: 99, end: 99 }), null, "outside the patch");
  assert.equal(newFileLineForDiffRange({ kind: "files", oldContents: "a\nb\n", newContents: "a\n" }, { side: "deletions", start: 2, end: 2 }), null);
  assert.equal(newFileLineForDiffRange({ kind: "files", oldContents: "a\n", newContents: "a\nb\n" }, { side: "additions", start: 2, end: 2 }), 2);
  assert.equal(newFileLineForDiffRange(SOURCE, { side: "additions", start: 0, end: 0 }), null);
});

test("the tab source shows the whole file at the line, in the diff's own workspace, with a fresh request id each time", () => {
  const base = { path: "/work/project/src/a.ts", relativePath: "src/a.ts", line: 12, workspacePath: "/work/project" };
  const first = buildDiffLineTabSource({ ...base, now: 1 });
  assert.deepEqual(first, { type: "file", title: "a.ts", path: "/work/project/src/a.ts", line: 12, lineRequestId: "/work/project/src/a.ts:12:1", workspacePath: "/work/project" });
  assert.notEqual(buildDiffLineTabSource({ ...base, now: 2 }).lineRequestId, first.lineRequestId);
  const remote = buildDiffLineTabSource({ ...base, workspaceIdentity: "remote:ssh:box:22:me:/srv/app", workspaceRemoteSessionId: "rs-1", line: 0 });
  assert.equal(remote.workspaceIdentity, "remote:ssh:box:22:me:/srv/app");
  assert.equal(remote.workspaceRemoteSessionId, "rs-1");
  assert.equal(remote.line, 1, "a line is at least 1");
});

async function mountMenu(props: { onOpenInTab?: (line: number) => void; onOpenInEditor?: () => void }) {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  let tracking: import("../src/components/ui/diff-viewer.js").DiffViewerLineTracking | undefined;
  await act(async () =>
    root.render(
      <OrvletIntlProvider>
        <DiffLineContextMenu path="src/a.ts" textSource={SOURCE} {...props}>
          {(lineTracking) => {
            tracking = lineTracking;
            return <div data-testid="diff-body">diff</div>;
          }}
        </DiffLineContextMenu>
      </OrvletIntlProvider>,
    ),
  );
  const openMenuOn = async (line: { side: "additions" | "deletions"; lineNumber: number }) => {
    await act(async () => {
      tracking!.onHoverLine?.({ ...line, text: "x" } as never);
    });
    const body = container.querySelector('[data-testid="diff-body"]')!;
    await act(async () => {
      body.dispatchEvent(new testDom.window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 5, clientY: 5 }));
    });
  };
  return { container, openMenuOn, unmount: () => act(async () => root.unmount()) };
}

const menu = () => testDom.window.document.querySelector('[data-testid="diff-line-context-menu"]');
const item = (testId: string) => testDom.window.document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);

test("the diff line menu offers Open with > New tab and Editor, and New tab opens the hovered line", async () => {
  const opened: number[] = [];
  let editorOpened = 0;
  const ui = await mountMenu({ onOpenInTab: (line) => opened.push(line), onOpenInEditor: () => (editorOpened += 1) });
  try {
    await ui.openMenuOn({ side: "additions", lineNumber: 12 });
    assert.ok(menu(), "the context menu opened");
    assert.match(menu()!.textContent ?? "", /Open with/u);
    assert.match(item("diff-line-open-in-tab")?.textContent ?? "", /New tab/u);
    assert.match(item("diff-line-open-in-editor")?.textContent ?? "", /Editor/u);
    assert.equal(item("diff-line-open-in-tab")?.getAttribute("aria-disabled"), null);
    await act(async () => item("diff-line-open-in-tab")!.click());
    assert.deepEqual(opened, [12]);
    assert.equal(editorOpened, 0);
  } finally {
    await ui.unmount();
  }
});

test("a removed line opens the file where it used to be; the item is not offered without the app's tabs", async () => {
  const opened: number[] = [];
  const ui = await mountMenu({ onOpenInTab: (line) => opened.push(line) });
  try {
    await ui.openMenuOn({ side: "deletions", lineNumber: 13 });
    await act(async () => item("diff-line-open-in-tab")!.click());
    assert.deepEqual(opened, [12]);
  } finally {
    await ui.unmount();
  }
  const without = await mountMenu({ onOpenInEditor: () => undefined });
  try {
    await without.openMenuOn({ side: "additions", lineNumber: 12 });
    assert.ok(menu());
    assert.equal(item("diff-line-open-in-tab"), null);
    assert.ok(item("diff-line-open-in-editor"));
  } finally {
    await without.unmount();
  }
});
