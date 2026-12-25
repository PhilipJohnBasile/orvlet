// Flicker regression: opening an animated resizable panel must not paint an
// intermediate commit where `open` is already true but the panel is still
// reported invisible. Synchronous layout changes keyed off the same commit
// (Code focus hiding the conversation, the side-pane dock) would otherwise
// show one blank workspace frame, then snap the panel in a frame later.
// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/animatedResizablePanelFlicker.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { useAnimatedResizablePanel } from "../src/app-shell/useAnimatedResizablePanel.js";
import { WorkspaceBodyPanelGroup } from "../src/app-shell/workspaceBodyPanelGroup.js";
import { ResizablePanel } from "../src/components/ui/resizable.js";
import {
  resolveOpeningContentLockWidthPx,
  shouldRenderPreviewPaneHeavyContent,
} from "../src/app-shell/animatedSidePanePanelModel.js";

const document = testDom.window.document;
// react-resizable-panels persists layouts through the global localStorage.
(globalThis as Record<string, unknown>).localStorage = testDom.window.localStorage;
if (!(globalThis as Record<string, unknown>).DOMRect) {
  (globalThis as Record<string, unknown>).DOMRect = class DOMRect {
    x = 0;
    y = 0;
    width = 0;
    height = 0;
    top = 0;
    right = 0;
    bottom = 0;
    left = 0;
    toJSON() {
      return {};
    }
  };
}

test("opening the panel reports visible in the same commit, with no open-but-invisible frame", async () => {
  const container = document.getElementById("root")!;
  const root = createRoot(container);
  const commits: Array<{ open: boolean; isVisible: boolean }> = [];
  function Probe({ open }: { open: boolean }) {
    const { isVisible } = useAnimatedResizablePanel({ open, expandedSize: "40%" });
    // Record painted commits, not render passes: a render-phase state
    // adjustment discards its first pass before anything reaches the screen.
    React.useLayoutEffect(() => {
      commits.push({ open, isVisible });
    });
    return <div data-visible={String(isVisible)} />;
  }
  try {
    await act(async () => root.render(<Probe open={false} />));
    commits.length = 0;
    // Synchronous act: effects flush, but a requestAnimationFrame callback
    // (a timer in this harness) has not run yet. Whatever is committed now
    // is what the browser paints for the first frame after the click.
    act(() => root.render(<Probe open />));
    assert.ok(commits.length > 0, "the open render committed");
    assert.deepEqual(
      commits.filter((commit) => commit.open && !commit.isVisible),
      [],
      "no commit paints the open panel as invisible (blank frame before the snap-in)",
    );
    assert.equal(
      container.querySelector("[data-visible]")?.getAttribute("data-visible"),
      "true",
      "the first painted frame after opening already shows the panel",
    );

    commits.length = 0;
    act(() => root.render(<Probe open={false} />));
    assert.equal(
      container.querySelector("[data-visible]")?.getAttribute("data-visible"),
      "false",
      "closing still reports invisible immediately",
    );
  } finally {
    await act(async () => root.unmount());
  }
});

test("code-only focus keeps the body panel group identity when the dock flips", async () => {
  const container = document.getElementById("root")!;
  const root = createRoot(container);
  const sidePane = (
    <ResizablePanel id="browser" defaultSize="0px">
      <div>editor</div>
    </ResizablePanel>
  );
  const conversation = (
    <ResizablePanel id="conversation-column">
      <div>chat</div>
    </ResizablePanel>
  );
  const group = () =>
    container.querySelector<HTMLElement>('[data-workspace-body-panel-group="true"]');
  try {
    await act(async () =>
      root.render(
        <WorkspaceBodyPanelGroup dock="right" sidePane={sidePane}>
          {conversation}
        </WorkspaceBodyPanelGroup>,
      ),
    );
    const initial = group();
    assert.ok(initial, "the body panel group rendered");
    const initialId = initial.id;
    // Entering Code flips the effective dock right -> left while the
    // conversation is hidden. Re-keying the group there re-registers both
    // panels and resets their sizes for a frame (specs/editor-workspace.md:
    // the body panel group preserves DOM identity and saved split sizes).
    await act(async () =>
      root.render(
        <WorkspaceBodyPanelGroup dock="left" sidePane={sidePane} focusSidePane>
          {conversation}
        </WorkspaceBodyPanelGroup>,
      ),
    );
    assert.equal(group(), initial, "the group element is the same node");
    assert.equal(group()?.id, initialId, "the group layout identity did not flip under code focus");
    assert.equal(
      group()?.getAttribute("data-workspace-code-focus"),
      "true",
      "code focus is still presented",
    );
    // Leaving Code again must also keep the identity (no second flip).
    await act(async () =>
      root.render(
        <WorkspaceBodyPanelGroup dock="right" sidePane={sidePane}>
          {conversation}
        </WorkspaceBodyPanelGroup>,
      ),
    );
    assert.equal(group()?.id, initialId, "returning to Chat keeps the same group identity");
  } finally {
    await act(async () => root.unmount());
  }
});

test("a preview that rendered its heavy body keeps it while the pane reopens through narrow widths", () => {
  const base = { isActiveTab: true, isSidePaneVisible: true, visibleInlineSizePx: 40 };
  assert.equal(
    shouldRenderPreviewPaneHeavyContent(base),
    false,
    "never-rendered heavy content still waits for a usable width",
  );
  assert.equal(
    shouldRenderPreviewPaneHeavyContent({ ...base, hasRenderedHeavyContent: true }),
    true,
    "already-rendered heavy content is not unmounted by the reopening width ramp",
  );
  assert.equal(
    shouldRenderPreviewPaneHeavyContent({
      ...base,
      hasRenderedHeavyContent: true,
      isSidePaneVisible: false,
    }),
    false,
    "a hidden pane still drops heavy content",
  );
  assert.equal(
    shouldRenderPreviewPaneHeavyContent({
      ...base,
      hasRenderedHeavyContent: true,
      isResizeSettling: true,
    }),
    false,
    "ordinary code previews still defer heavy content while resizing",
  );
  assert.equal(
    shouldRenderPreviewPaneHeavyContent({ ...base, visibleInlineSizePx: 400 }),
    true,
    "a wide enough pane renders heavy content as before",
  );
});

// Row 1609: leaving Code with the side pane closed in Chat used to paint the pane back at its
// saved size for one frame and then slide it shut (measured in the real app: pane 928 -> 328 in
// one frame, then a 200ms collapse). `closeInstantly` collapses in the closing commit's layout
// phase, before paint, without the flex-grow transition; an ordinary close still animates.
function fakePanelHarness() {
  const calls: string[] = [];
  const handle = {
    collapse: () => calls.push("collapse"),
    expand: () => calls.push("expand"),
    resize: (size: string) => calls.push(`resize:${size}`),
    isCollapsed: () => false,
    getSize: () => ({ asPercentage: 30, inPixels: 300 }),
  };
  return { calls, handle };
}

const nextFrame = () => new Promise((resolve) => setTimeout(resolve, 40));

for (const closeInstantly of [true, false]) {
  test(`closing ${closeInstantly ? "with" : "without"} closeInstantly ${closeInstantly ? "collapses before paint, unanimated" : "keeps the animated collapse"}`, async () => {
    const container = document.getElementById("root")!;
    const root = createRoot(container);
    const { calls, handle } = fakePanelHarness();
    const element = document.createElement("div");
    function Probe({ open, instant }: { open: boolean; instant: boolean }) {
      const { panelRef, panelElementRef } = useAnimatedResizablePanel({
        open,
        expandedSize: "40%",
        rememberExpandedSize: true,
        closeInstantly: instant,
      });
      panelRef.current = handle as unknown as NonNullable<typeof panelRef.current>;
      panelElementRef.current = element as HTMLDivElement;
      return null;
    }
    try {
      await act(async () => root.render(<Probe open instant={false} />));
      await act(async () => nextFrame());
      calls.length = 0;
      // Synchronous act: layout and passive effects flush, the rAF has not run yet.
      act(() => root.render(<Probe open={false} instant={closeInstantly} />));
      if (closeInstantly) {
        assert.deepEqual(calls, ["collapse"], "collapsed in the closing commit, before the next frame");
        assert.equal(element.classList.contains("transition-[flex-grow]"), false, "no size transition");
      } else {
        assert.deepEqual(calls, [], "an ordinary close waits for the next frame");
        assert.equal(element.classList.contains("transition-[flex-grow]"), true, "an ordinary close animates");
      }
      await act(async () => nextFrame());
      assert.deepEqual(calls, ["collapse"], "exactly one collapse either way");
      // Reopening afterwards is the normal animated open.
      calls.length = 0;
      act(() => root.render(<Probe open instant={false} />));
      await act(async () => nextFrame());
      assert.deepEqual(calls, ["resize:30%"], "the remembered size reopens the panel");
    } finally {
      await act(async () => root.unmount());
    }
  });
}

// Row 1609: the first Chat -> Code painted the pane's content at the Chat width (~430 px) inside
// the full-width Code pane for ~200 ms, with the window frame visible beside it (real-app
// screencast: 18 composited frames whose pixels left the before/after range).
test("an opening pane is content-locked only while it still has to slide wider", () => {
  assert.equal(
    resolveOpeningContentLockWidthPx({ openingPanelWidthPx: 0, lockWidthPx: 430 }),
    430,
    "a collapsed panel that slides open keeps its content at the final width",
  );
  assert.equal(
    resolveOpeningContentLockWidthPx({ openingPanelWidthPx: 928, lockWidthPx: 430 }),
    null,
    "a panel already full width (Code focus) is not locked to the Chat width",
  );
  assert.equal(
    resolveOpeningContentLockWidthPx({ openingPanelWidthPx: 430, lockWidthPx: 430 }),
    null,
    "a panel already at the lock width needs no lock",
  );
  assert.equal(resolveOpeningContentLockWidthPx({ openingPanelWidthPx: 0, lockWidthPx: null }), null);
});

test("only an already visible PDF keeps its native frame during resize", () => {
  const open = {
    hasRenderedHeavyContent: true,
    isActiveTab: true,
    isPdfPreview: true,
    isResizeSettling: true,
    isSidePaneVisible: true,
    visibleInlineSizePx: 220,
  };
  assert.equal(shouldRenderPreviewPaneHeavyContent(open), true);
  for (const change of [
    { hasRenderedHeavyContent: false },
    { isActiveTab: false },
    { isSidePaneVisible: false },
    { isPdfPreview: false },
  ]) {
    assert.equal(shouldRenderPreviewPaneHeavyContent({ ...open, ...change }), false);
  }
});
