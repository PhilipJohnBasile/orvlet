// Row 3316 & Row 3317: Gen-4 zero-layout-shift, lag-capped (250ms) streaming Markdown reveal
// plugin, CSS rules (reduced-motion & --orvlet-reveal-*), and CJK bare URL normalizer.
// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/streamingRevealGen4.row3316.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { unified } from "unified";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { TooltipProvider } from "../src/components/ui/tooltip.js";
import { SharedTooltipProvider } from "../src/components/ui/shared-tooltip.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { HtmlWidgetScopeContext } from "../src/visualization/HtmlWidgetBlock.js";
import {
  REVEAL_MAX_BLOCK_SPANS,
  REVEAL_MAX_DELTA_CHARS,
  REVEAL_MAX_INTERVAL_MS,
  REVEAL_MAX_LAG_MS,
  MessageResponse,
  commitStreamingReveal,
  createStreamingRevealPlugin,
  createStreamingRevealState,
  isIncrementalRevealSource,
  planRevealSchedule,
  revealPredecessorLength,
  segmentRevealUnits,
} from "../src/components/ai-elements/message.js";
import {
  clearStaticMarkdownCacheForTest,
  getStaticMarkdownCacheStats,
} from "../src/lib/orvletMarkdown.js";
import { normalizeMarkdownCjkBareUrls } from "../src/lib/markdownCjkBareUrl.js";

function renderWrapper(node: React.ReactNode) {
  return (
    <OrvletIntlProvider>
      <TooltipProvider>
        <PlatformProvider platform={{ getInstalledEditors: async () => [] } as never}>
          <SharedTooltipProvider>{node}</SharedTooltipProvider>
        </PlatformProvider>
      </TooltipProvider>
    </OrvletIntlProvider>
  );
}

test("segmentRevealUnits splits Latin by word and CJK by individual codepoint", () => {
  const latin = segmentRevealUnits("hello world");
  assert.deepEqual(latin, ["hello", " ", "world"]);

  const hanA = String.fromCodePoint(0x4f60);
  const hanB = String.fromCodePoint(0x597d);
  const hanC = String.fromCodePoint(0x4e16);
  const hanD = String.fromCodePoint(0x754c);
  const cjk = segmentRevealUnits(`${hanA}${hanB}${hanC}${hanD}`);
  assert.deepEqual(cjk, [hanA, hanB, hanC, hanD]);

  const hanE = String.fromCodePoint(0x51b3);
  const hanF = String.fromCodePoint(0x7b56);
  const mixed = segmentRevealUnits(`Check ${hanE}${hanF} now`);
  assert.deepEqual(mixed, ["Check", " ", hanE, hanF, " ", "now"]);

  // Graceful fallback when Intl.Segmenter is unavailable.
  const originalSegmenter = Intl.Segmenter;
  Object.defineProperty(Intl, "Segmenter", { configurable: true, value: undefined });
  try {
    assert.deepEqual(segmentRevealUnits("fallback test"), ["fallback", " ", "test"]);
    assert.deepEqual(segmentRevealUnits(`ok ${hanA}${hanB}`), ["ok", " ", hanA, hanB]);
  } finally {
    Object.defineProperty(Intl, "Segmenter", { configurable: true, value: originalSegmenter });
  }
});

test("revealPredecessorLength and isIncrementalRevealSource enforce strict prefix + slack rules", () => {
  assert.equal(revealPredecessorLength("hello world", "hello"), 5);
  // Trailing non-word punctuation/whitespace slack (<= 8 chars) is accepted.
  assert.equal(revealPredecessorLength("hello world", "hello...\n"), 5);
  // Short distinct blocks whose diverged tail contains a word/digit are rejected.
  assert.equal(revealPredecessorLength("Step 2", "Step 1"), 0);
  assert.equal(revealPredecessorLength("\nItem two\n", "\nItem one\n"), 0);

  assert.equal(isIncrementalRevealSource("hello", "hello world"), true);
  assert.equal(isIncrementalRevealSource("hello", "hello"), false);
  assert.equal(isIncrementalRevealSource("hello", "world"), false);
  assert.equal(
    isIncrementalRevealSource("a", `a${"x".repeat(REVEAL_MAX_DELTA_CHARS + 1)}`),
    false,
    "jumps exceeding REVEAL_MAX_DELTA_CHARS settle immediately without animation",
  );
});

test("planRevealSchedule caps maximum reveal lag at 250ms and adapts via EWMA", () => {
  const state = createStreamingRevealState();
  // Massive burst of 1000 words: last unit delay MUST stay <= REVEAL_MAX_LAG_MS (250ms).
  const burst = planRevealSchedule(state, "huge burst", 1000, 1000);
  const lastUnitDelay = burst.start + 999 * burst.interval - burst.now;
  assert.ok(
    lastUnitDelay <= REVEAL_MAX_LAG_MS + 0.01,
    `expected lastUnitDelay <= ${REVEAL_MAX_LAG_MS}ms, got ${lastUnitDelay}ms`,
  );
  assert.ok(burst.interval <= REVEAL_MAX_INTERVAL_MS);

  // Repeating the same blockText before commit reuses the pending plan instead of doubling delay.
  const repeated = planRevealSchedule(state, "huge burst", 1000, 1005);
  assert.equal(repeated.start, burst.start);
  assert.equal(repeated.interval, burst.interval);

  // Slow continuous stream updates EWMA and stays bounded within [0, REVEAL_MAX_LAG_MS].
  const slowState = createStreamingRevealState();
  const s1 = planRevealSchedule(slowState, "a", 2, 1000);
  commitStreamingReveal(slowState);
  const s2 = planRevealSchedule(slowState, "a b", 2, 1040);
  commitStreamingReveal(slowState);
  assert.ok(slowState.rate !== undefined && slowState.rate > 0);
  assert.ok(slowState.gap !== undefined && slowState.gap === 40);
  assert.ok(s2.start >= s1.start);
  assert.ok(s2.start + s2.interval - s2.now <= REVEAL_MAX_LAG_MS + 0.01);

  // Long pause (> 300ms) does not distort the previously learned EWMA rate.
  const rateBeforePause = slowState.rate;
  planRevealSchedule(slowState, "a b c", 2, 2000);
  commitStreamingReveal(slowState);
  assert.equal(slowState.rate, rateBeforePause);
});

test("createStreamingRevealPlugin uses unique non-cacheable names, excludes pre/svg/math/table/link, and animates text, inline code, and li markers", () => {
  const stateA = createStreamingRevealState();
  const stateB = createStreamingRevealState();
  const pluginA = createStreamingRevealPlugin(stateA);
  const pluginB = createStreamingRevealPlugin(stateB);
  assert.notEqual(pluginA.name, pluginB.name, "unique function names prevent processor cache collisions");
  assert.match(pluginA.name, /^streamingRevealRehypePlugin\$\d+$/u);
  assert.equal((pluginA as { cacheable?: boolean }).cacheable, false, "stateful reveal plugins opt out of shared static cache");

  stateA.incremental = true;
  const tree = {
    type: "root",
    children: [
      {
        type: "element",
        tagName: "p",
        children: [
          { type: "text", value: "Hello " },
          { type: "element", tagName: "code", properties: {}, children: [{ type: "text", value: "foo()" }] },
          { type: "text", value: " " },
          { type: "element", tagName: "a", properties: { href: "https://example.com" }, children: [{ type: "text", value: "docs link" }] },
          { type: "text", value: " " },
          { type: "element", tagName: "span", properties: { "data-orvlet-mathml": "<math><mi>x</mi></math>" }, children: [] },
        ],
      },
      {
        type: "element",
        tagName: "ul",
        children: [
          { type: "element", tagName: "li", properties: {}, children: [{ type: "text", value: "Item" }] },
        ],
      },
      {
        type: "element",
        tagName: "pre",
        properties: {},
        children: [{ type: "element", tagName: "code", properties: {}, children: [{ type: "text", value: "const x = 1;" }] }],
      },
      {
        type: "element",
        tagName: "svg",
        properties: {},
        children: [{ type: "text", value: "svg-text" }],
      },
      {
        type: "element",
        tagName: "math",
        properties: {},
        children: [{ type: "text", value: "x^2" }],
      },
      {
        type: "element",
        tagName: "table",
        properties: {},
        children: [
          {
            type: "element",
            tagName: "tbody",
            properties: {},
            children: [
              {
                type: "element",
                tagName: "tr",
                properties: {},
                children: [{ type: "element", tagName: "td", properties: {}, children: [{ type: "text", value: "cell value" }] }],
              },
            ],
          },
        ],
      },
    ],
  };

  unified().use(pluginA).runSync(tree as never);
  const paragraph = tree.children[0]!;
  const firstWordSpan = paragraph.children[0] as { tagName?: string; properties?: Record<string, string> };
  assert.equal(firstWordSpan.tagName, "span");
  assert.equal(firstWordSpan.properties?.["data-orvlet-reveal"], "new");
  assert.match(firstWordSpan.properties?.style ?? "", /^--orvlet-reveal-delay:\d+\.\dms$/u);

  const inlineCode = paragraph.children[2] as { tagName?: string; properties?: Record<string, string> };
  assert.equal(inlineCode.tagName, "code");
  assert.equal(inlineCode.properties?.["data-orvlet-reveal"], "new");

  // Links (`a`) and MathML (`span[data-orvlet-mathml]`) stay excluded from reveal span wrapping.
  const linkNode = paragraph.children[4] as {
    tagName?: string;
    properties?: Record<string, string>;
    children?: Array<{ type: string; value?: string }>;
  };
  assert.equal(linkNode.tagName, "a");
  assert.equal(linkNode.properties?.["data-orvlet-reveal"], undefined);
  assert.equal(linkNode.children?.[0]?.type, "text");
  assert.equal(linkNode.children?.[0]?.value, "docs link");

  const mathmlNode = paragraph.children[6] as { tagName?: string; properties?: Record<string, string> };
  assert.equal(mathmlNode.tagName, "span");
  assert.equal(mathmlNode.properties?.["data-orvlet-reveal"], undefined);
  assert.ok(mathmlNode.properties?.["data-orvlet-mathml"]);

  const listItem = tree.children[1]!.children[0] as { properties?: Record<string, string> };
  assert.equal(listItem.properties?.["data-orvlet-reveal-marker"], "new");
  assert.match(listItem.properties?.style ?? "", /^--orvlet-reveal-marker-delay:\d+\.\dms$/u);

  // pre, svg, math, and table children remain untouched raw text nodes (no reveal spans).
  assert.equal((tree.children[2]!.children[0] as { children: Array<{ type: string }> }).children[0]!.type, "text");
  assert.equal((tree.children[3]!.children[0] as { type: string }).type, "text");
  assert.equal((tree.children[4]!.children[0] as { type: string }).type, "text");
  const tableTd = (
    ((tree.children[5]!.children[0] as { children: Array<{ children: Array<{ children: Array<{ type: string }> }> }> })
      .children[0]!.children[0]!)
  );
  assert.equal(tableTd.children[0]!.type, "text");

  // Active per-block reveal spans are strictly capped at REVEAL_MAX_BLOCK_SPANS on huge single paragraphs.
  const hugeState = createStreamingRevealState();
  const hugePlugin = createStreamingRevealPlugin(hugeState);
  const words = Array.from({ length: 420 }, (_, i) => `word${i}`);
  const prefixText = words.slice(0, 415).join(" ");
  const fullText = words.join(" ");
  hugeState.committed = [prefixText];
  hugeState.incremental = true;
  const hugeTree = {
    type: "root",
    children: [
      {
        type: "element",
        tagName: "p",
        children: [{ type: "text", value: fullText }],
      },
    ],
  };
  unified().use(hugePlugin).runSync(hugeTree as never);
  const pChildren = hugeTree.children[0]!.children as Array<{
    type: string;
    tagName?: string;
    value?: string;
    properties?: Record<string, string>;
    children?: Array<{ type: string; value?: string }>;
  }>;
  const revealSpans = pChildren.filter((child) => child.type === "element" && child.tagName === "span");
  assert.ok(
    revealSpans.length > 0 && revealSpans.length <= REVEAL_MAX_BLOCK_SPANS,
    `expected 1..${REVEAL_MAX_BLOCK_SPANS} active reveal spans, got ${revealSpans.length}`,
  );
  assert.equal(pChildren[0]?.type, "text", "older settled units flush into a coalesced plain text prefix");
  const reconstructed = pChildren
    .map((child) => (child.type === "text" ? child.value ?? "" : child.children?.[0]?.value ?? ""))
    .join("");
  assert.equal(reconstructed, fullText, "flushing older spans preserves 100% of selectable text verbatim");
  const trailingNewSpans = revealSpans.filter((el) => el.properties?.["data-orvlet-reveal"] === "new");
  assert.equal(trailingNewSpans.length, 5, "all 5 newly appended frontier words still animate cleanly");

  // Trailing whitespace at the end of a streaming paragraph stays inside the final reveal span
  // instead of emitting a bare collapsed `#text(" ")` sibling that triggers Blink CLS on later chunks.
  const trailingState = createStreamingRevealState();
  const trailingPlugin = createStreamingRevealPlugin(trailingState);
  trailingState.incremental = true;
  const trailingTree = {
    type: "root",
    children: [
      {
        type: "element",
        tagName: "p",
        children: [{ type: "text", value: "streaming markdown " }],
      },
    ],
  };
  unified().use(trailingPlugin).runSync(trailingTree as never);
  const trailingChildren = trailingTree.children[0]!.children as Array<{
    type: string;
    tagName?: string;
    value?: string;
    children?: Array<{ type: string; value?: string }>;
  }>;
  assert.equal(trailingChildren.length, 3, "no bare trailing #text whitespace sibling at block end");
  assert.equal(trailingChildren[0]?.tagName, "span");
  assert.equal(trailingChildren[0]?.children?.[0]?.value, "streaming");
  assert.equal(trailingChildren[1]?.type, "text");
  assert.equal(trailingChildren[1]?.value, " ");
  assert.equal(trailingChildren[2]?.tagName, "span");
  assert.equal(trailingChildren[2]?.children?.[0]?.value, "markdown ");
});

test("MessageResponse honors prefers-reduced-motion: reduce with instant 0ms reveal", async () => {
  const originalMatchMedia = testDom.window.matchMedia;
  const reducedMatchMedia = (query: string) => ({
    matches: query.includes("prefers-reduced-motion"),
    media: query,
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => false,
  });
  testDom.window.matchMedia = reducedMatchMedia as typeof window.matchMedia;
  (globalThis as unknown as { matchMedia: typeof window.matchMedia }).matchMedia =
    reducedMatchMedia as typeof window.matchMedia;

  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        renderWrapper(
          <MessageResponse streaming workspacePath="/w">
            {"Reduced motion text appears instantly"}
          </MessageResponse>,
        ),
      );
    });
    for (
      let attempt = 0;
      attempt < 30 && !(container.textContent ?? "").includes("instantly");
      attempt += 1
    ) {
      await act(async () => new Promise((resolve) => setTimeout(resolve, 15)));
    }
    assert.match(container.textContent ?? "", /Reduced motion text appears instantly/u);
    assert.equal(
      container.querySelectorAll('[data-orvlet-reveal="new"]').length,
      0,
      "reduced motion skips delayed reveal spans for instant 0ms appearance",
    );
  } finally {
    testDom.window.matchMedia = originalMatchMedia;
    (globalThis as unknown as { matchMedia: typeof window.matchMedia }).matchMedia =
      originalMatchMedia;
    await act(async () => root.unmount());
    container.remove();
  }
});

test("MessageResponse mounts full streaming text immediately with Gen-4 reveal, preserves remote click-to-load images, and restores static prose on completion", async () => {
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        renderWrapper(
          <MessageResponse streaming workspacePath="/w">
            {"Hello world"}
          </MessageResponse>,
        ),
      );
    });
    // Wait for Streamdown transition effects to flush blocks.
    for (let attempt = 0; attempt < 40 && !container.querySelector("[data-orvlet-reveal]"); attempt += 1) {
      await act(async () => new Promise((resolve) => setTimeout(resolve, 15)));
    }
    assert.match(container.textContent ?? "", /Hello world/u, "full arrived text mounts immediately");
    const firstRevealSpans = [...container.querySelectorAll<HTMLElement>("[data-orvlet-reveal]")];
    assert.ok(firstRevealSpans.length >= 2, "initial live words receive data-orvlet-reveal spans");
    assert.ok(firstRevealSpans.every((el) => el.getAttribute("data-orvlet-reveal") === "new"));

    // Incremental append: previous prefix settles, appended words animate with lag <= 250ms.
    await act(async () => {
      root.render(
        renderWrapper(
          <MessageResponse streaming workspacePath="/w">
            {"Hello world from Orvlet\n\n![Remote](https://example.com/pic.png)"}
          </MessageResponse>,
        ),
      );
    });
    for (
      let attempt = 0;
      attempt < 40 && !(container.textContent ?? "").includes("Orvlet");
      attempt += 1
    ) {
      await act(async () => new Promise((resolve) => setTimeout(resolve, 15)));
    }
    const spans = [...container.querySelectorAll<HTMLElement>("[data-orvlet-reveal]")];
    const settledTexts = spans
      .filter((el) => el.getAttribute("data-orvlet-reveal") === "settled")
      .map((el) => el.textContent);
    const newSpans = spans.filter((el) => el.getAttribute("data-orvlet-reveal") === "new");
    assert.ok(settledTexts.includes("Hello"), "previously revealed prefix becomes settled");
    assert.ok(
      newSpans.some((el) => el.textContent === "Orvlet"),
      "newly appended words mount as new reveal spans",
    );
    for (const el of newSpans) {
      const delay = el.style.getPropertyValue("--orvlet-reveal-delay");
      const ms = Number.parseFloat(delay);
      assert.ok(Number.isFinite(ms) && ms >= 0 && ms <= REVEAL_MAX_LAG_MS + 1, `delay ${delay} <= 250ms`);
    }
    // Remote image click-to-load gate stays enforced (no eager remote <img>).
    assert.equal(
      container.querySelector('img[src="https://example.com/pic.png"]'),
      null,
      "remote images stay click-to-load during streaming",
    );

    // Transitioning streaming -> false restores Orvlet's chatStaticProsePlugin static islands.
    await act(async () => {
      root.render(
        renderWrapper(
          <MessageResponse streaming={false} workspacePath="/w">
            {"Hello world from Orvlet"}
          </MessageResponse>,
        ),
      );
    });
    assert.ok(
      container.querySelector("p[data-static-prose]"),
      "completed messages continue to render via chatStaticProsePlugin static prose islands",
    );

    // InteractiveAnswerBoard (`orvlet-ui` fence) keeps streaming-mode block stability and AnswerImageRendererContext.
    const boardJson = JSON.stringify({
      id: "board-1",
      type: "board",
      title: "Preview Board",
      items: [{ id: "card-1", title: "Sample", image: "https://example.com/board.png" }],
    });
    const boardMarkdown = `Intro line.\n\n\`\`\`orvlet-ui\n${boardJson}\n\`\`\``;
    await act(async () => {
      root.render(
        renderWrapper(
          <HtmlWidgetScopeContext.Provider
            value={{ workspaceKey: "local:/w", taskId: "task-1", responseKey: "resp-1" }}
          >
            <MessageResponse streaming workspacePath="/w">
              {boardMarkdown}
            </MessageResponse>
          </HtmlWidgetScopeContext.Provider>,
        ),
      );
    });
    for (
      let attempt = 0;
      attempt < 40 && !(container.textContent ?? "").includes("Intro line");
      attempt += 1
    ) {
      await act(async () => new Promise((resolve) => setTimeout(resolve, 15)));
    }
    assert.match(container.textContent ?? "", /Intro line/u);
    assert.equal(
      container.querySelector('img[src="https://example.com/board.png"]'),
      null,
      "remote images inside InteractiveAnswerBoard stay click-to-load",
    );
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("pure CSS streaming reveal never mounts SVG masks, respects code/table/math/link exclusions, and caps per-block spans", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const restore: Array<() => void> = [];
  const replace = (owner: object, key: string, value: unknown) => {
    const previous = Object.getOwnPropertyDescriptor(owner, key);
    Object.defineProperty(owner, key, { configurable: true, value });
    restore.push(() => {
      if (previous) Object.defineProperty(owner, key, previous);
      else Reflect.deleteProperty(owner, key);
    });
  };
  const paint = async (text: string) => {
    await act(async () => {
      root.render(
        renderWrapper(
          <MessageResponse streaming workspacePath="/w" onOpenExternalUrl={() => {}}>
            {text}
          </MessageResponse>,
        ),
      );
    });
  };
  try {
    // Even when SVGMaskElement & CSS mask-image exist, pure CSS @starting-style spans are used with zero SVG masks.
    replace(globalThis, "SVGMaskElement", class {});
    replace(globalThis, "CSS", { ...globalThis.CSS, supports: () => true });

    const prefix = Array.from({ length: 420 }, (_, i) => `word${i}`).join(" ");
    await paint(prefix);
    const paragraph = container.querySelector("p")!;
    assert.equal(paragraph.textContent, prefix);
    assert.equal(container.querySelector("svg[data-orvlet-reveal-mask]"), null, "zero SVG masks are rendered");
    const prefixSpans = paragraph.querySelectorAll("span[data-orvlet-reveal]");
    assert.ok(prefixSpans.length > 0 && prefixSpans.length <= REVEAL_MAX_BLOCK_SPANS);
    assert.equal(
      paragraph.querySelectorAll('span[data-orvlet-reveal="new"]').length,
      0,
      "initial backfill beyond REVEAL_MAX_DELTA_CHARS settles immediately with 0 animated spans",
    );

    const cjk = String.fromCodePoint(0x6d77, 0x98a8);
    const complete = `${prefix} ocean ${cjk}`;
    await paint(complete);
    assert.equal(container.querySelector("svg[data-orvlet-reveal-mask]"), null, "still zero SVG masks after incremental append");
    assert.equal(paragraph.textContent, complete, "100% of selectable text is preserved verbatim");
    const newSpans = [...paragraph.querySelectorAll<HTMLElement>('span[data-orvlet-reveal="new"]')];
    assert.deepEqual(
      newSpans.map((el) => el.textContent),
      ["ocean", ...Array.from(cjk)],
      "newly appended Latin word and CJK codepoints animate via pure CSS reveal spans",
    );

    // Rich streaming content excludes fenced code, tables, math, and links from reveal spans while animating prose.
    await paint(
      [
        "Intro [Orvlet](https://example.com) and $x^2$ end.",
        "",
        "| ColA | ColB |",
        "| --- | --- |",
        "| one | two |",
        "",
        "```ts",
        "const ok = 1;",
        "```",
      ].join("\n"),
    );
    assert.equal(container.querySelector("svg[data-orvlet-reveal-mask]"), null);
    assert.equal(container.querySelectorAll("table [data-orvlet-reveal]").length, 0, "table cells are excluded");
    assert.equal(container.querySelectorAll("pre [data-orvlet-reveal]").length, 0, "fenced code is excluded");
    assert.equal(container.querySelectorAll("button[data-markdown-href] [data-orvlet-reveal]").length, 0, "links are excluded");
    assert.equal(container.querySelectorAll("math [data-orvlet-reveal]").length, 0, "math is excluded");
  } finally {
    await act(async () => root.unmount());
    for (const undo of restore.reverse()) undo();
    container.remove();
  }
});

test("rendered-history static cache isolates settled turns from live streaming turns and never re-animates or recomputes settled history", async () => {
  clearStaticMarkdownCacheForTest();
  const containerA = document.createElement("div");
  const containerB = document.createElement("div");
  document.body.append(containerA, containerB);
  const rootA = createRoot(containerA);
  const rootB = createRoot(containerB);
  const settledText = "Settled history paragraph that must stay cached and never re-animate.";
  try {
    // 1. Live streaming turn never reads or writes the static history cache.
    await act(async () => {
      rootA.render(
        renderWrapper(
          <MessageResponse streaming streamingAnimationKey="turn-live-1" workspacePath="/w">
            {"Streaming delta"}
          </MessageResponse>,
        ),
      );
    });
    assert.equal(getStaticMarkdownCacheStats().size, 0, "streaming turns never populate the static history cache");
    assert.ok(containerA.querySelectorAll('span[data-orvlet-reveal="new"]').length >= 2);

    // 2. Settled history turn populates the static cache once and hits on virtual-scroll remount with 0 recomputation and 0 reveal spans.
    await act(async () => {
      rootB.render(
        renderWrapper(
          <MessageResponse streaming={false} workspacePath="/w">
            {settledText}
          </MessageResponse>,
        ),
      );
    });
    const afterFirstSettled = getStaticMarkdownCacheStats();
    assert.equal(afterFirstSettled.size, 1);
    assert.equal(afterFirstSettled.misses, 1);
    assert.equal(afterFirstSettled.hits, 0);
    assert.equal(containerB.querySelectorAll("[data-orvlet-reveal]").length, 0);

    // Unmount and remount the settled turn (simulating virtualized history scroll out + back in).
    await act(async () => rootB.unmount());
    const remountedRoot = createRoot(containerB);
    try {
      await act(async () => {
        remountedRoot.render(
          renderWrapper(
            <MessageResponse streaming={false} workspacePath="/w">
              {settledText}
            </MessageResponse>,
          ),
        );
      });
      const afterRemount = getStaticMarkdownCacheStats();
      assert.equal(afterRemount.misses, 1, "remounting a settled history turn does not recompute HAST");
      assert.equal(afterRemount.hits, 1, "remounting a settled history turn serves from static HAST cache");
      assert.equal(containerB.querySelectorAll("[data-orvlet-reveal]").length, 0, "settled history turn never re-animates");
      assert.ok(containerB.querySelector("p[data-static-prose]"));

      // 3. Multi-paragraph streaming reply isolates earlier settled paragraphs from later appended paragraphs.
      await act(async () => {
        rootA.render(
          renderWrapper(
            <MessageResponse streaming streamingAnimationKey="turn-live-2" workspacePath="/w">
              {"First paragraph."}
            </MessageResponse>,
          ),
        );
      });
      await act(async () => {
        rootA.render(
          renderWrapper(
            <MessageResponse streaming streamingAnimationKey="turn-live-2" workspacePath="/w">
              {"First paragraph.\n\nSecond paragraph arrives"}
            </MessageResponse>,
          ),
        );
      });
      const paragraphs = containerA.querySelectorAll("p");
      assert.equal(paragraphs.length, 2);
      assert.equal(
        paragraphs[0]!.querySelectorAll('[data-orvlet-reveal="new"]').length,
        0,
        "earlier committed paragraph never re-animates when a later paragraph streams",
      );
      assert.equal(
        paragraphs[1]!.querySelectorAll('[data-orvlet-reveal="new"]').length,
        3,
        "new paragraph animates its newly arrived words independently",
      );
    } finally {
      await act(async () => remountedRoot.unmount());
    }
  } finally {
    await act(async () => rootA.unmount());
    containerA.remove();
    containerB.remove();
  }
});

test("styles.css defines pure CSS --orvlet-reveal-* tokens, @starting-style rules, and reduced-motion overrides without SVG mask rules or ZCode variable leaks", () => {
  const css = readFileSync(resolve(import.meta.dirname, "../src/styles.css"), "utf8");
  assert.match(css, /--orvlet-reveal-duration:\s*300ms/u);
  assert.match(css, /--orvlet-reveal-ease:\s*ease-out/u);
  assert.match(css, /--orvlet-reveal-delay/u);
  assert.match(css, /--orvlet-reveal-marker-delay/u);
  assert.match(css, /@starting-style\s*\{\s*\[data-orvlet-reveal="new"\]/u);
  assert.equal(css.includes("data-orvlet-reveal-mask"), false, "no SVG mask CSS rules remain");
  assert.match(css, /@starting-style\s*\{\s*\[data-orvlet-reveal-marker="new"\]::marker/u);
  assert.match(css, /html\[data-reduce-motion="reduce"\]\s*\[data-orvlet-reveal\]/u);
  assert.equal(css.includes("--zcode-reveal"), false, "no ZCode reveal variable names remain");
});

test("row 3317: normalizeMarkdownCjkBareUrls delimits CJK-adjacent bare URLs without touching code or link labels, and wires into MessageResponse", async () => {
  const cjkWord = String.fromCodePoint(0x4e2d, 0x6587);
  assert.equal(
    normalizeMarkdownCjkBareUrls(`**https://a.site**\uff08${cjkWord}\uff09`),
    `**<https://a.site>**\uff08${cjkWord}\uff09`,
  );
  assert.equal(
    normalizeMarkdownCjkBareUrls("**https://a.site**\uff08note\uff09"),
    "**<https://a.site>**\uff08note\uff09",
  );
  assert.equal(
    normalizeMarkdownCjkBareUrls("See www.example.com\u3002"),
    "See [www.example.com](http://www.example.com)\u3002",
  );
  assert.equal(
    normalizeMarkdownCjkBareUrls("See https://example.com/a(b))\uff0cnext"),
    "See <https://example.com/a(b)>)\uff0cnext",
  );
  assert.equal(
    normalizeMarkdownCjkBareUrls("Check https://en.wikipedia.org/wiki/Foo_(bar)\uff0cplease"),
    "Check <https://en.wikipedia.org/wiki/Foo_(bar)>\uff0cplease",
  );
  assert.equal(
    normalizeMarkdownCjkBareUrls("Link https://example.com/doc?!.\uff08detail\uff09"),
    "Link <https://example.com/doc>?!.\uff08detail\uff09",
  );
  assert.equal(
    normalizeMarkdownCjkBareUrls("- https://list.example/item\u3002"),
    "- <https://list.example/item>\u3002",
  );
  // Preserves fenced code (including indented & blockquoted fences), indented code, inline code,
  // link labels, and ASCII-terminated URLs.
  const untouched = [
    "```txt",
    "**https://a.site**\uff08note\uff09",
    "```",
    "",
    "> ~~~md",
    "> https://quoted-fence.example\u3002",
    "> ~~~",
    "",
    "    https://indented.example\uff08note\uff09",
    "",
    "Inline `https://inline.example\uff08note\uff09` and ``https://double.example\u3002``",
    "[https://label.example\uff08note\uff09](https://target.example)",
    "Normal https://ascii.example/path end",
  ].join("\n");
  assert.equal(normalizeMarkdownCjkBareUrls(untouched), untouched);

  // Wired end-to-end inside MessageResponse so bold emphasis renders properly around CJK-adjacent URL.
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        renderWrapper(
          <MessageResponse onOpenExternalUrl={() => {}}>
            {"**https://a.site**\uff08note\uff09"}
          </MessageResponse>,
        ),
      );
    });
    const strong = container.querySelector("strong");
    assert.ok(strong, "bold emphasis pairs cleanly around CJK-adjacent bare URL");
    const linkButton = strong.querySelector<HTMLButtonElement>("button[data-markdown-href]");
    assert.ok(linkButton, "external link button renders inside strong tag");
    assert.match(linkButton.getAttribute("data-markdown-href") ?? "", /^https:\/\/a\.site\/?$/u);
    assert.equal(linkButton.textContent, "https://a.site");
    assert.equal(container.textContent, "https://a.site\uff08note\uff09", "neither emphasis nor autolink delimiters leak into the rendered text");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
