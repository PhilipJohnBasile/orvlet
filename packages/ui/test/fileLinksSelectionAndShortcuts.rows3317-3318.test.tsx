// CPU-only tests for Wave 2 rows #3317 and #3318 (UI):
// - Multi-range Markdown file links (markdownFileLink.ts)
// - CodeViewer Shadow-DOM multi-range highlighting cap + one-shot focus guard (code-viewer.tsx)
// - Scroll-stable useTextSelection with ResizeObserver + dismissedRef + popout document awareness
// - KaTeX TeX reconstruction & @pierre/diffs Shadow-DOM extraction (htmlPasteToMarkdown.ts)
// - Shortcut canonicalShortcutBindingKey & pure-derivation default-key yielding (bindings.ts, conflicts.ts)
// - AppErrorBoundary optional desktop Restart Orvlet button (ErrorBoundary.tsx)
//
// Run:
//   pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/fileLinksSelectionAndShortcuts.rows3317-3318.test.tsx
import "./domGlobals.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import React, { act, useCallback, useRef } from "react";
import { createRoot } from "react-dom/client";
import { SHORTCUT_COMMANDS, type ShortcutCommandId } from "@orvlet/shared";
import {
  mergeMarkdownFileLinkLineRanges,
  parseMarkdownFileLinkTarget,
  resolveMarkdownFileLink,
} from "../src/lib/markdownFileLink.js";
import {
  CODE_VIEWER_EXTRA_SELECTED_LINES_LIMIT,
  CodeViewer,
  codeViewerExtraSelectedLinesCss,
  mergeCodeViewerLineRanges,
} from "../src/components/ui/code-viewer.js";
import { useTextSelection } from "../src/hooks/useTextSelection.js";
import { OverlayPortalContainerProvider } from "../src/components/ui/overlay-portal-container.js";
import {
  CODE_BLOCK_HOST_SELECTOR,
  extractKatexFormula,
  extractShadowDomCodeBlock,
  readSelectionText,
  renderedSelectionToMarkdown,
  selectionCodeSignature,
} from "../src/lib/htmlPasteToMarkdown.js";
import {
  canonicalShortcutBindingKey,
  resolveEffectiveShortcutBindings,
} from "../src/shortcuts/bindings.js";
import {
  checkShortcutBindingConflict,
  isReservedShortcutBinding,
} from "../src/shortcuts/conflicts.js";
import { checkLeaderKeyConflict, resolveLeader } from "../src/shortcuts/leaderKey.js";
import { AppErrorBoundary } from "../src/ErrorBoundary.js";

const APPLE = { platform: "MacIntel", userAgent: "Macintosh" };
const LINUX = { platform: "Linux x86_64", userAgent: "X11; Linux x86_64" };

const flushFrames = () => new Promise<void>((resolve) => setTimeout(resolve, 25));

// ============================================================================
// 1. Multi-range Markdown file links (#3317)
// ============================================================================

test("row 3317: parseMarkdownFileLinkTarget parses all citation formats and merges overlapping ranges", () => {
  assert.deepEqual(parseMarkdownFileLinkTarget("file.ts:10"), {
    path: "file.ts",
    lineNumber: 10,
    columnNumber: null,
    lineRanges: [{ startLine: 10, endLine: 10 }],
  });

  assert.deepEqual(parseMarkdownFileLinkTarget("foo.ts:10-20"), {
    path: "foo.ts",
    lineNumber: 10,
    columnNumber: null,
    lineRanges: [{ startLine: 10, endLine: 20 }],
  });

  assert.deepEqual(parseMarkdownFileLinkTarget("foo.ts:10-12,40-45"), {
    path: "foo.ts",
    lineNumber: 10,
    columnNumber: null,
    lineRanges: [
      { startLine: 10, endLine: 12 },
      { startLine: 40, endLine: 45 },
    ],
  });

  assert.deepEqual(parseMarkdownFileLinkTarget("src/app.ts:5,10-12,40-45"), {
    path: "src/app.ts",
    lineNumber: 5,
    columnNumber: null,
    lineRanges: [
      { startLine: 5, endLine: 5 },
      { startLine: 10, endLine: 12 },
      { startLine: 40, endLine: 45 },
    ],
  });

  // Overlapping and duplicate ranges merge cleanly in sorted order.
  assert.deepEqual(parseMarkdownFileLinkTarget("src/app.ts:40-45,10-15,12-20,40-42"), {
    path: "src/app.ts",
    lineNumber: 10,
    columnNumber: null,
    lineRanges: [
      { startLine: 10, endLine: 20 },
      { startLine: 40, endLine: 45 },
    ],
  });
  assert.deepEqual(
    mergeMarkdownFileLinkLineRanges([
      { startLine: 20, endLine: 10 },
      { startLine: 15, endLine: 25 },
      { startLine: 15, endLine: 25 },
    ]),
    [{ startLine: 10, endLine: 25 }],
  );

  assert.deepEqual(parseMarkdownFileLinkTarget("src/app.ts#L10"), {
    path: "src/app.ts",
    lineNumber: 10,
    columnNumber: null,
    lineRanges: [{ startLine: 10, endLine: 10 }],
  });

  assert.deepEqual(parseMarkdownFileLinkTarget("src/app.ts#L30-L35"), {
    path: "src/app.ts",
    lineNumber: 30,
    columnNumber: null,
    lineRanges: [{ startLine: 30, endLine: 35 }],
  });

  assert.deepEqual(parseMarkdownFileLinkTarget("src/app.ts#L30-35"), {
    path: "src/app.ts",
    lineNumber: 30,
    columnNumber: null,
    lineRanges: [{ startLine: 30, endLine: 35 }],
  });

  assert.deepEqual(parseMarkdownFileLinkTarget("src/app.ts#L10C5"), {
    path: "src/app.ts",
    lineNumber: 10,
    columnNumber: 5,
    lineRanges: [{ startLine: 10, endLine: 10 }],
  });

  assert.deepEqual(parseMarkdownFileLinkTarget("src/app.ts#L10C5-L20C12"), {
    path: "src/app.ts",
    lineNumber: 10,
    columnNumber: 5,
    lineRanges: [{ startLine: 10, endLine: 20 }],
  });

  assert.deepEqual(parseMarkdownFileLinkTarget("src/app.ts:18:4"), {
    path: "src/app.ts",
    lineNumber: 18,
    columnNumber: 4,
    lineRanges: [{ startLine: 18, endLine: 18 }],
  });

  // Drive prefixes and ordinary colons in filenames must not match line ranges.
  assert.deepEqual(parseMarkdownFileLinkTarget("C:/work/app.ts"), {
    path: "C:/work/app.ts",
    lineNumber: null,
    columnNumber: null,
    lineRanges: [],
  });
  assert.deepEqual(parseMarkdownFileLinkTarget("src/file:name.ts"), {
    path: "src/file:name.ts",
    lineNumber: null,
    columnNumber: null,
    lineRanges: [],
  });
});

test("row 3317: resolveMarkdownFileLink preserves lineRanges across workspace, baseDirectory, home, and file:// links", () => {
  const rel = resolveMarkdownFileLink("/workspace", "./src/app.ts:10-12,40-45");
  assert.deepEqual(rel, {
    path: "/workspace/src/app.ts",
    lineNumber: 10,
    columnNumber: null,
    lineRanges: [
      { startLine: 10, endLine: 12 },
      { startLine: 40, endLine: 45 },
    ],
  });

  const fromBase = resolveMarkdownFileLink("/workspace", "../sibling.ts#L30-L35", {
    baseDirectoryPath: "/workspace/docs",
  });
  assert.deepEqual(fromBase, {
    path: "/workspace/sibling.ts",
    lineNumber: 30,
    columnNumber: null,
    lineRanges: [{ startLine: 30, endLine: 35 }],
  });

  const fromHome = resolveMarkdownFileLink("/workspace", "~/notes.md:2-8", {
    homePath: "/Users/dev",
  });
  assert.deepEqual(fromHome, {
    path: "/Users/dev/notes.md",
    lineNumber: 2,
    columnNumber: null,
    lineRanges: [{ startLine: 2, endLine: 8 }],
  });
});

// ============================================================================
// 2. CodeViewer multi-range Shadow-DOM CSS & one-shot focus guard (#3317)
// ============================================================================

test("row 3317: mergeCodeViewerLineRanges & codeViewerExtraSelectedLinesCss merge/dedupe overlapping ranges and cap at 2,000 lines", () => {
  assert.deepEqual(
    mergeCodeViewerLineRanges([
      { startLine: 40, endLine: 45 },
      { startLine: 10, endLine: 15 },
      { startLine: 12, endLine: 20 },
      { startLine: 42, endLine: 41 },
    ]),
    [
      { startLine: 10, endLine: 20 },
      { startLine: 40, endLine: 45 },
    ],
  );
  assert.equal(codeViewerExtraSelectedLinesCss(undefined), "");
  assert.equal(codeViewerExtraSelectedLinesCss([]), "");

  const css = codeViewerExtraSelectedLinesCss([
    { startLine: 40, endLine: 41 },
    { startLine: 10, endLine: 12 },
    { startLine: 12, endLine: 11 }, // overlapping reversed range is merged and deduplicated
  ]);
  assert.match(
    css,
    /:is\(\[data-line="10"\],\[data-line="11"\],\[data-line="12"\],\[data-line="40"\],\[data-line="41"\]\):not\(\[data-column-number\]\)/u,
  );
  assert.match(
    css,
    /:is\(\[data-column-number="10"\],\[data-column-number="11"\],\[data-column-number="12"\],\[data-column-number="40"\],\[data-column-number="41"\]\)/u,
  );
  assert.match(css, /--diffs-computed-selected-line-bg:light-dark\(/u);

  const capped = codeViewerExtraSelectedLinesCss([
    { startLine: 1, endLine: CODE_VIEWER_EXTRA_SELECTED_LINES_LIMIT + 500 },
  ]);
  assert.ok(capped.includes('[data-line="1"]'));
  assert.ok(capped.includes(`[data-line="${CODE_VIEWER_EXTRA_SELECTED_LINES_LIMIT}"]`));
  assert.ok(!capped.includes(`[data-line="${CODE_VIEWER_EXTRA_SELECTED_LINES_LIMIT + 1}"]`));
});

test("row 3317: CodeViewer invokes onFocusRequestApplied once per focusRequestId and scrolls span cleanly", async () => {
  const container = document.getElementById("root")!;
  container.innerHTML = "";
  const root = createRoot(container);
  const appliedIds: string[] = [];
  let scrollEl: HTMLDivElement | null = null;

  const lines = Array.from({ length: 60 }, (_, idx) => `const line${idx + 1} = ${idx + 1};`).join(
    "\n",
  );

  const renderViewer = async (
    focusRequestId: string | undefined,
    ranges: { startLine: number; endLine: number }[],
  ) => {
    await act(async () => {
      root.render(
        <CodeViewer
          code={lines}
          language="ts"
          enableSyntaxHighlighting={false}
          focusedLineRanges={ranges}
          focusRequestId={focusRequestId}
          onFocusRequestApplied={(id) => appliedIds.push(id)}
          scrollContainerRef={(node) => {
            scrollEl = node;
          }}
        />,
      );
    });
  };

  const originalGetBoundingClientRect = Element.prototype.getBoundingClientRect;
  Element.prototype.getBoundingClientRect = function patchedRect(): DOMRect {
    const lineAttr = this.getAttribute?.("data-line");
    if (lineAttr && /^\d+$/u.test(lineAttr)) {
      const i = Number.parseInt(lineAttr, 10);
      return {
        top: (i - 1) * 20,
        bottom: i * 20,
        left: 0,
        right: 400,
        width: 400,
        height: 20,
        x: 0,
        y: (i - 1) * 20,
        toJSON: () => ({}),
      } as DOMRect;
    }
    return originalGetBoundingClientRect.call(this);
  };

  try {
    // Render once without focusRequestId so we can configure container viewport metrics cleanly.
    await renderViewer(undefined, [
      { startLine: 10, endLine: 12 },
      { startLine: 15, endLine: 18 },
    ]);
    assert.ok(scrollEl);
    const viewer = scrollEl as HTMLDivElement;
    Object.defineProperty(viewer, "clientHeight", { configurable: true, value: 300 });
    viewer.getBoundingClientRect = () =>
      ({
        top: 0,
        bottom: 300,
        left: 0,
        right: 500,
        width: 500,
        height: 300,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;
    viewer.scrollLeft = 42;

    await renderViewer("req-1", [
      { startLine: 10, endLine: 12 },
      { startLine: 15, endLine: 18 },
    ]);
    await act(async () => {
      await flushFrames();
    });

    assert.deepEqual(appliedIds, ["req-1"]);
    // Span lines 10..18: top = 180, bottom = 360, height = 180 <= 300 -> centered at 180 + 90 - 150 = 120.
    assert.equal(viewer.scrollTop, 120);
    assert.equal(viewer.scrollLeft, 42, "horizontal scrollLeft must be preserved");

    // Re-rendering with the same focusRequestId must not re-fire onFocusRequestApplied or jump scrollTop.
    viewer.scrollTop = 55;
    await renderViewer("req-1", [
      { startLine: 10, endLine: 12 },
      { startLine: 15, endLine: 18 },
    ]);
    await act(async () => {
      await flushFrames();
    });
    assert.deepEqual(appliedIds, ["req-1"]);
    assert.equal(viewer.scrollTop, 55);

    // A tall span (> clientHeight) aligns the first line to top for a new focusRequestId.
    await renderViewer("req-2", [
      { startLine: 10, endLine: 12 },
      { startLine: 40, endLine: 45 },
    ]);
    await act(async () => {
      await flushFrames();
    });
    assert.deepEqual(appliedIds, ["req-1", "req-2"]);
    // Line 10 top relative to current scrollTop (55): spanTop = 55 + 180 - 0 = 235.
    assert.equal(viewer.scrollTop, 235);
  } finally {
    Element.prototype.getBoundingClientRect = originalGetBoundingClientRect;
    await act(async () => root.unmount());
  }
});

// ============================================================================
// 3. Scroll-stable useTextSelection + ResizeObserver + dismissedRef (#3317)
// ============================================================================

test("row 3317: useTextSelection survives streaming scroll and ResizeObserver while enforcing dismissedRef anti-reopen", async () => {
  const resizeCallbacks: ResizeObserverCallback[] = [];
  const originalRO = globalThis.ResizeObserver;
  class TrackingResizeObserver {
    private readonly cb: ResizeObserverCallback;
    constructor(cb: ResizeObserverCallback) {
      this.cb = cb;
      resizeCallbacks.push(cb);
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  (globalThis as Record<string, unknown>).ResizeObserver = TrackingResizeObserver;
  (window as unknown as Record<string, unknown>).ResizeObserver = TrackingResizeObserver;

  const container = document.getElementById("root")!;
  container.innerHTML = "";
  const root = createRoot(container);

  let inspectCount = 0;
  let currentY = 100;
  let latestState: { y: number } | null = null;
  let closeFn: (() => void) | null = null;
  let rootNode: HTMLDivElement | null = null;

  function Harness({ scopeKey }: { scopeKey: string }) {
    const ref = useRef<HTMLDivElement | null>(null);
    const inspect = useCallback(() => {
      inspectCount += 1;
      return { y: currentY };
    }, []);
    const { state, close } = useTextSelection({
      rootRef: ref,
      enabled: true,
      scopeKey,
      inspect,
    });
    latestState = state;
    closeFn = close;
    return (
      <div
        ref={(node) => {
          ref.current = node;
          rootNode = node;
        }}
      >
        Selected prose
      </div>
    );
  }

  try {
    await act(async () => {
      root.render(
        <OverlayPortalContainerProvider value={document.body}>
          <Harness scopeKey="session-1" />
        </OverlayPortalContainerProvider>,
      );
    });
    assert.ok(rootNode);

    // User selects text via mouseup.
    await act(async () => {
      rootNode!.dispatchEvent(new window.MouseEvent("mouseup", { bubbles: true }));
      await flushFrames();
    });
    assert.deepEqual(latestState, { y: 100 });

    // Streaming auto-scroll moves selection: tooltip stays alive and updates position.
    currentY = 140;
    await act(async () => {
      rootNode!.dispatchEvent(new window.Event("scroll"));
      await flushFrames();
    });
    assert.deepEqual(latestState, { y: 140 });

    // Container resize via ResizeObserver repositions active selection.
    currentY = 180;
    await act(async () => {
      for (const cb of resizeCallbacks) cb([], {} as ResizeObserver);
      await flushFrames();
    });
    assert.deepEqual(latestState, { y: 180 });

    // User dismisses via close(): subsequent scroll and resize must NOT reopen overlay.
    const countBeforeDismiss = inspectCount;
    await act(async () => {
      closeFn?.();
    });
    assert.equal(latestState, null);

    currentY = 220;
    await act(async () => {
      rootNode!.dispatchEvent(new window.Event("scroll"));
      for (const cb of resizeCallbacks) cb([], {} as ResizeObserver);
      await flushFrames();
    });
    assert.equal(latestState, null, "dismissed overlay must stay closed across scroll and resize");
    assert.equal(inspectCount, countBeforeDismiss);

    // A shortcut can unmount the menu on keydown while its DOM selection stays highlighted.
    for (const key of ["i", "l", "Meta", "Control", "Enter", " ", "Tab", "Escape"]) {
      await act(async () => {
        document.dispatchEvent(new window.KeyboardEvent("keyup", { key, metaKey: key === "i" || key === "l", bubbles: true }));
        await flushFrames();
      });
      assert.equal(latestState, null, "toolbar reopened on release of " + key);
    }
    const keyboardSelection = document.getSelection()!;
    const prose = rootNode!.firstChild!;
    let extent = 1;
    keyboardSelection.setBaseAndExtent(prose, 0, prose, extent);
    await act(async () => {
      document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowLeft", shiftKey: true, bubbles: true }));
      await flushFrames();
    });
    assert.equal(latestState, null, "a shortcut without a range change leaves the menu dismissed");
    for (const gesture of [{ key: "ArrowRight", shiftKey: true }, { key: "a", metaKey: true }, { key: "a", ctrlKey: true }]) {
      await act(async () => {
        document.dispatchEvent(new window.KeyboardEvent("keydown", { ...gesture, bubbles: true }));
      keyboardSelection.setBaseAndExtent(prose, 0, prose, ++extent);
        // AppKit can omit the letter release altogether. A modifier-first release must also work.
      const key = "metaKey" in gesture ? "Meta" : "ctrlKey" in gesture ? "Control" : "Shift";
      document.dispatchEvent(new window.KeyboardEvent("keyup", { key, bubbles: true }));
        await flushFrames();
      });
      assert.deepEqual(latestState, { y: 220 }, "new keyboard range opens the toolbar");
      await act(async () => { closeFn?.(); });
    }

    // Fresh user mouseup clears dismissedRef and reopens overlay.
    await act(async () => {
      rootNode!.dispatchEvent(new window.MouseEvent("mouseup", { bubbles: true }));
      await flushFrames();
    });
    assert.deepEqual(latestState, { y: 220 });

    // Clicking inside a portaled selection action menu must NOT dismiss before click handler fires.
    const tooltip = document.createElement("div");
    tooltip.setAttribute("data-conversation-selection-tooltip", "true");
    const tooltipBtn = document.createElement("button");
    tooltip.appendChild(tooltipBtn);
    document.body.appendChild(tooltip);
    const outside = document.createElement("div");
    document.body.appendChild(outside);
    try {
      await act(async () => {
        tooltipBtn.dispatchEvent(new window.MouseEvent("mousedown", { bubbles: true }));
      });
      assert.deepEqual(latestState, { y: 220 });

      // Clicking outside root and tooltip dismisses immediately and suppresses scroll reopen.
      await act(async () => {
        outside.dispatchEvent(new window.MouseEvent("mousedown", { bubbles: true }));
        rootNode!.dispatchEvent(new window.Event("scroll"));
        await flushFrames();
      });
      assert.equal(latestState, null, "outside click must dismiss selection overlay");

      // Reopen via user selection, then dismiss via Escape keydown.
      await act(async () => {
        rootNode!.dispatchEvent(new window.MouseEvent("mouseup", { bubbles: true }));
        await flushFrames();
      });
      assert.deepEqual(latestState, { y: 220 });

      const escape = () => new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
      await act(async () => {
        assert.equal(document.dispatchEvent(escape()), false, "dismissal must consume Escape before Stop");
        rootNode!.dispatchEvent(new window.Event("scroll"));
        await flushFrames();
      });
      assert.equal(latestState, null, "Escape must dismiss selection overlay");
      await act(async () => {
        assert.equal(document.dispatchEvent(escape()), true, "a second Escape may stop the task");
        await flushFrames();
      });

      // Reopen, then collapse selection via selectionchange -> hides cleanly.
      await act(async () => {
        rootNode!.dispatchEvent(new window.MouseEvent("mouseup", { bubbles: true }));
        await flushFrames();
      });
      assert.deepEqual(latestState, { y: 220 });

      const host = document.createElement("diffs-container");
      rootNode!.append(host);
      const code = host.shadowRoot ?? host.attachShadow({ mode: "open" });
      code.textContent = "selected code";
      const outer = document.createRange();
      outer.selectNode(host);
      const inner = document.createRange();
      inner.selectNodeContents(code.firstChild!);
      const selection = document.getSelection()!;
      selection.collapse(rootNode!, 0);
      Object.defineProperty(selection, "getComposedRanges", { configurable: true,
        value: (options?: GetComposedRangesOptions) => options?.shadowRoots?.includes(code) ? [inner] : [outer],
      });
      try {
        await act(async () => { document.dispatchEvent(new window.Event("selectionchange")); });
        assert.deepEqual(latestState, { y: 220 }, "a retargeted shadow selection remains active");
      } finally {
        Reflect.deleteProperty(selection, "getComposedRanges");
        host.remove();
      }
      window.getSelection()?.removeAllRanges();
      await act(async () => {
        document.dispatchEvent(new window.Event("selectionchange"));
      });
      assert.equal(latestState, null, "collapsed selection must hide selection overlay");
    } finally {
      tooltip.remove();
      outside.remove();
    }
  } finally {
    await act(async () => root.unmount());
    (globalThis as Record<string, unknown>).ResizeObserver = originalRO;
    (window as unknown as Record<string, unknown>).ResizeObserver = originalRO;
  }
});

// ============================================================================
// 4. KaTeX & Shadow-DOM code extraction (#3317)
// ============================================================================

test("row 3317: renderedSelectionToMarkdown reconstructs inline/display KaTeX and @pierre/diffs Shadow-DOM code", () => {
  const wrapper = document.createElement("div");
  wrapper.innerHTML =
    `<p>Energy is ` +
    `<span class="katex"><span class="katex-mathml"><math><semantics><mi>E</mi><annotation encoding="application/x-tex">E = mc^2</annotation></semantics></math></span><span class="katex-html" aria-hidden="true">E=mc2</span></span>` +
    ` in relativity.</p>` +
    `<span class="katex-display"><span class="katex"><span class="katex-mathml"><math><semantics><mo>∫</mo><annotation encoding="application/x-tex">\\int_0^1 x\\,dx</annotation></semantics></math></span><span class="katex-html" aria-hidden="true">int</span></span></span>`;

  const diffsHost = document.createElement(CODE_BLOCK_HOST_SELECTOR);
  diffsHost.setAttribute("data-language", "ts");
  const shadow = diffsHost.shadowRoot ?? diffsHost.attachShadow({ mode: "open" });
  for (const text of ["const a = 1;", "", "", "const b = 2;"]) {
    const line = document.createElement("div");
    line.setAttribute("data-line", "1");
    line.textContent = text;
    shadow.appendChild(line);
  }
  wrapper.appendChild(diffsHost);

  assert.deepEqual(extractKatexFormula(wrapper.querySelector(".katex")!), {
    tex: "E = mc^2",
    display: false,
  });
  // Display math detection also honors `<math display="block">` inside `.katex`.
  const blockMathHost = document.createElement("span");
  blockMathHost.className = "katex";
  blockMathHost.innerHTML =
    '<math display="block"><semantics><annotation encoding="application/x-tex">a^2+b^2=c^2</annotation></semantics></math>';
  assert.deepEqual(extractKatexFormula(blockMathHost), {
    tex: "a^2+b^2=c^2",
    display: true,
  });
  assert.deepEqual(extractShadowDomCodeBlock(diffsHost), {
    code: "const a = 1;\n\n\nconst b = 2;",
    language: "ts",
  });
  // Language tag also resolves from inner Shadow DOM `<pre data-language>` / `code.language-*`.
  const innerLangDiffs = document.createElement(CODE_BLOCK_HOST_SELECTOR);
  const innerShadow = innerLangDiffs.shadowRoot ?? innerLangDiffs.attachShadow({ mode: "open" });
  const innerPre = document.createElement("pre");
  const innerCode = document.createElement("code");
  innerCode.className = "language-python";
  const innerLine = document.createElement("div");
  innerLine.setAttribute("data-line", "1");
  innerLine.textContent = "print(42)";
  innerCode.appendChild(innerLine);
  innerPre.appendChild(innerCode);
  innerShadow.appendChild(innerPre);
  assert.deepEqual(extractShadowDomCodeBlock(innerLangDiffs), {
    code: "print(42)",
    language: "python",
  });

  const md = renderedSelectionToMarkdown(wrapper, 8000);
  assert.ok(md);
  assert.ok(md.includes("Energy is $E = mc^2$ in relativity."), md);
  assert.ok(md.includes("$$\\int_0^1 x\\,dx$$"), md);
  // Consecutive blank lines inside fenced code block must be preserved verbatim.
  assert.ok(md.includes("```ts\nconst a = 1;\n\n\nconst b = 2;\n```"), md);
});

test("row 3317: readSelectionText & selectionCodeSignature extract live Selection across KaTeX and Shadow-DOM diffs-container", () => {
  const host = document.createElement("div");
  host.innerHTML =
    `<p>Before ` +
    `<span class="katex"><span class="katex-mathml"><math><semantics><mi>x</mi><annotation encoding="application/x-tex" style="display:none">x^2</annotation></semantics></math></span></span>` +
    ` middle</p>`;
  const diffs = document.createElement(CODE_BLOCK_HOST_SELECTOR);
  diffs.setAttribute("data-language", "js");
  const shadow = diffs.shadowRoot ?? diffs.attachShadow({ mode: "open" });
  const l1 = document.createElement("div");
  l1.setAttribute("data-line", "1");
  l1.textContent = "const x = 1;";
  const l2 = document.createElement("div");
  l2.setAttribute("data-line", "2");
  l2.textContent = "";
  const l3 = document.createElement("div");
  l3.setAttribute("data-line", "3");
  l3.textContent = "";
  const l4 = document.createElement("div");
  l4.setAttribute("data-line", "4");
  l4.textContent = "return x;";
  shadow.append(l1, l2, l3, l4);
  host.appendChild(diffs);
  const after = document.createElement("p");
  after.textContent = "After";
  host.appendChild(after);
  document.body.appendChild(host);

  try {
    const range = document.createRange();
    range.selectNodeContents(host);
    assert.equal(selectionCodeSignature(range), "4:21");

    const fakeSelection = {
      toString: () => "Before x middle\n\nAfter",
    } as unknown as Selection;
    const text = readSelectionText(fakeSelection, range);
    assert.equal(text, "Before $x^2$ middle\n\n```js\nconst x = 1;\n\n\nreturn x;\n```\n\nAfter");

    // Updating Shadow-DOM content changes selectionCodeSignature.
    l4.textContent = "return x + 1;";
    assert.equal(selectionCodeSignature(range), "4:25");
  } finally {
    host.remove();
  }
});

// ============================================================================
// 5. Shortcut default-key yielding & preserved Orvlet exceptions (#3318)
// ============================================================================

test("row 3318: canonicalShortcutBindingKey normalizes Apple vs non-Apple modifiers and AltGr", () => {
  // On Linux/Windows, CmdOrCtrl and explicit Ctrl share the same physical key.
  assert.equal(
    canonicalShortcutBindingKey("CmdOrCtrl+m", false),
    canonicalShortcutBindingKey("Ctrl+m", false),
  );
  // On Apple, CmdOrCtrl (Meta) and explicit Ctrl are distinct physical keys.
  assert.notEqual(
    canonicalShortcutBindingKey("CmdOrCtrl+m", true),
    canonicalShortcutBindingKey("Ctrl+m", true),
  );
  // AltGr folds primary + alt consistently.
  assert.equal(
    canonicalShortcutBindingKey("AltGr+m", true),
    canonicalShortcutBindingKey("CmdOrCtrl+Alt+m", true),
  );
  assert.equal(canonicalShortcutBindingKey("not-a-valid-key", true), null);
});

test("row 3318: resolveEffectiveShortcutBindings yields window-channel defaults purely without mutating overrides", () => {
  const windowGlobalCommands = SHORTCUT_COMMANDS.filter(
    (entry) =>
      entry.channel === "window" &&
      (entry.scope ?? "global") === "global" &&
      entry.defaultBindings.length > 0,
  );
  const menuCommands = SHORTCUT_COMMANDS.filter(
    (entry) => entry.channel === "menu" && entry.defaultBindings.length > 0,
  );
  assert.ok(windowGlobalCommands.length >= 2, "expected at least two window global commands");
  assert.ok(menuCommands.length >= 1, "expected at least one menu command");

  const owner = windowGlobalCommands[0]!;
  const yielded = windowGlobalCommands[1]!;
  const takenDefault = yielded.defaultBindings[0]!;

  // User explicitly binds `owner` to `yielded`'s default key.
  const overrides: Record<string, readonly string[]> = Object.freeze({
    [owner.id]: Object.freeze([takenDefault]),
  });

  const effective = resolveEffectiveShortcutBindings(overrides, APPLE);
  assert.deepEqual(effective[owner.id], [takenDefault]);
  assert.equal(
    effective[yielded.id].includes(takenDefault),
    false,
    "un-overridden window-channel command must yield its colliding default",
  );
  // Overrides object must remain unmutated (pure derivation).
  assert.deepEqual(Object.keys(overrides), [owner.id]);

  // Removing the override restores `yielded`'s default automatically.
  const restored = resolveEffectiveShortcutBindings({}, APPLE);
  assert.deepEqual(restored[yielded.id], yielded.defaultBindings);

  // Menu-channel defaults are NOT yielded by user overrides on another command.
  const menuCmd = menuCommands[0]!;
  const menuDefault = menuCmd.defaultBindings[0]!;
  const withMenuCollision = resolveEffectiveShortcutBindings({ [owner.id]: [menuDefault] }, APPLE);
  assert.deepEqual(withMenuCollision[menuCmd.id], menuCmd.defaultBindings);

  // Cross-scope isolation: composer override does not yield global window defaults.
  const composerCmd = SHORTCUT_COMMANDS.find((entry) => entry.scope === "composer");
  if (composerCmd) {
    const crossScope = resolveEffectiveShortcutBindings(
      { [composerCmd.id]: [takenDefault] },
      APPLE,
    );
    assert.deepEqual(crossScope[yielded.id], yielded.defaultBindings);
  }

  // Non-Apple physical equivalence: overriding with CmdOrCtrl+m yields an explicit Ctrl+m default if present.
  const ctrlDefaultCmd = SHORTCUT_COMMANDS.find(
    (entry) =>
      entry.channel === "window" &&
      (entry.scope ?? "global") === "global" &&
      entry.defaultBindings.some((b) => b.startsWith("Ctrl+")),
  );
  if (ctrlDefaultCmd) {
    const ctrlBinding = ctrlDefaultCmd.defaultBindings.find((b) => b.startsWith("Ctrl+"))!;
    const equivalentPrimary = ctrlBinding.replace(/^Ctrl\+/u, "CmdOrCtrl+");
    const otherId: ShortcutCommandId =
      owner.id === ctrlDefaultCmd.id ? yielded.id : owner.id;
    const onLinux = resolveEffectiveShortcutBindings({ [otherId]: [equivalentPrimary] }, LINUX);
    assert.equal(onLinux[ctrlDefaultCmd.id].includes(ctrlBinding), false);
    const onApple = resolveEffectiveShortcutBindings({ [otherId]: [equivalentPrimary] }, APPLE);
    assert.equal(onApple[ctrlDefaultCmd.id].includes(ctrlBinding), true);
  }
});

test("row 3318: Orvlet F6/CmdOrCtrl+F6 exceptions, canonical macOS CmdOrCtrl+m, and leader-key prefix yielding remain preserved", () => {
  assert.equal(isReservedShortcutBinding("F6", { platformInfo: APPLE }), false);
  assert.equal(isReservedShortcutBinding("CmdOrCtrl+F6", { platformInfo: APPLE }), false);
  assert.equal(isReservedShortcutBinding("CmdOrCtrl+Shift+F6", { platformInfo: APPLE }), false);
  assert.equal(isReservedShortcutBinding("CmdOrCtrl+p", { platformInfo: APPLE }), false);
  assert.equal(isReservedShortcutBinding("F1", { platformInfo: APPLE }), true);
  assert.equal(isReservedShortcutBinding("Tab", { platformInfo: APPLE }), true);
  assert.equal(isReservedShortcutBinding("Escape", { platformInfo: APPLE }), true);
  // Canonical macOS CmdOrCtrl+m check reserves ⌘M on Apple without blocking Linux or macOS Ctrl+m.
  assert.equal(isReservedShortcutBinding("CmdOrCtrl+m", { platformInfo: APPLE }), true);
  assert.equal(isReservedShortcutBinding("Ctrl+m", { platformInfo: APPLE }), false);
  assert.equal(isReservedShortcutBinding("CmdOrCtrl+m", { platformInfo: LINUX }), false);
  assert.equal(
    checkShortcutBindingConflict("openSettings", "CmdOrCtrl+m", {}, { platformInfo: APPLE })?.kind,
    "reserved",
  );

  // Active leader-key chord prefix yields colliding un-overridden global window defaults cleanly
  // (using cross-platform CmdOrCtrl canonicalization) and restores when leaderKey is cleared.
  const targetWindowCmd = SHORTCUT_COMMANDS.find(
    (entry) =>
      entry.channel === "window" &&
      (entry.scope ?? "global") === "global" &&
      entry.defaultBindings.some((binding) => binding.startsWith("CmdOrCtrl+")),
  )!;
  const targetDefault = targetWindowCmd.defaultBindings.find((binding) =>
    binding.startsWith("CmdOrCtrl+"),
  )!;
  const yieldedForLeader = resolveEffectiveShortcutBindings(
    {},
    { platformInfo: APPLE, leaderKey: targetDefault },
  );
  assert.equal(
    yieldedForLeader[targetWindowCmd.id].includes(targetDefault),
    false,
    "active leader-key prefix must yield colliding un-overridden global window default",
  );
  // Cross-platform CmdOrCtrl canonicalization: a `Ctrl+...` leader prefix yields a `CmdOrCtrl+...`
  // default on Linux/Windows (same physical key) while leaving it intact on Apple (Meta vs Ctrl).
  const ctrlEquivalentLeader = targetDefault.replace(/^CmdOrCtrl\+/u, "Ctrl+");
  const yieldedOnLinux = resolveEffectiveShortcutBindings(
    {},
    { platformInfo: LINUX, leaderKey: ctrlEquivalentLeader },
  );
  assert.equal(yieldedOnLinux[targetWindowCmd.id].includes(targetDefault), false);
  const keptOnApple = resolveEffectiveShortcutBindings(
    {},
    { platformInfo: APPLE, leaderKey: ctrlEquivalentLeader },
  );
  assert.equal(keptOnApple[targetWindowCmd.id].includes(targetDefault), true);
  const restoredAfterLeaderOff = resolveEffectiveShortcutBindings(
    {},
    { platformInfo: APPLE, leaderKey: null },
  );
  assert.deepEqual(restoredAfterLeaderOff[targetWindowCmd.id], targetWindowCmd.defaultBindings);

  // Leader key conflict check honors effective (including yielded) bindings.
  const leaderConflict = checkLeaderKeyConflict("CmdOrCtrl+Alt+Shift+0", {}, APPLE);
  assert.equal(leaderConflict, null);
  const resolved = resolveLeader({ key: "CmdOrCtrl+Alt+Shift+0" }, {}, APPLE);
  assert.equal(resolved.key, "CmdOrCtrl+Alt+Shift+0");
  assert.equal(resolved.conflict, null);
  assert.equal(checkShortcutBindingConflict("openSettings", "F1", {}, { platformInfo: APPLE })?.kind, "reserved");
});

// ============================================================================
// 6. AppErrorBoundary desktop Restart Orvlet button (#3318)
// ============================================================================

test("row 3318: AppErrorBoundary shows Restart Orvlet only when onRestart is injected", async () => {
  const container = document.getElementById("root")!;
  container.innerHTML = "";
  const root = createRoot(container);
  let restarted = 0;

  function CrashChild(): React.ReactElement {
    throw new Error("boom");
  }

  const originalConsoleError = console.error;
  console.error = () => {};
  try {
    // Desktop: onRestart injected -> button shown and triggers callback.
    await act(async () => {
      root.render(
        <AppErrorBoundary isDesktop onRestart={() => { restarted += 1; }}>
          <CrashChild />
        </AppErrorBoundary>,
      );
    });
    const desktopBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="app-error-restart-button"]',
    );
    assert.ok(desktopBtn, "expected Restart Orvlet button when onRestart is provided");
    assert.equal(desktopBtn.textContent, "Restart Orvlet");
    await act(async () => {
      desktopBtn.click();
    });
    assert.equal(restarted, 1);

    // Web/mobile: no onRestart -> button omitted.
    await act(async () => root.unmount());
    container.innerHTML = "";
    const webRoot = createRoot(container);
    await act(async () => {
      webRoot.render(
        <AppErrorBoundary>
          <CrashChild />
        </AppErrorBoundary>,
      );
    });
    assert.equal(container.querySelector('[data-testid="app-error-restart-button"]'), null);
    await act(async () => webRoot.unmount());
  } finally {
    console.error = originalConsoleError;
  }
});
