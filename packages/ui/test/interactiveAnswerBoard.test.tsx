// Row 1469 (specs/intelligent-answers.md, "Image boards with combined filters").
// Run with: cd packages/ui && pnpm exec tsx --test test/interactiveAnswerBoard.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { decodeMarkdownArtifactImageSource } from "@orvlet/shared";
import { promptTemplateDefault } from "@orvlet/shared/prompt-templates";
import { parseInteractiveAnswer } from "../src/visualization/interactiveAnswer.js";
import {
  answerBoardImageSourceKind,
  answerBoardState,
  type BoardComponent,
} from "../src/visualization/interactiveAnswerBoardModel.js";
import {
  AnswerImageRendererContext,
  type AnswerImageRenderer,
} from "../src/visualization/InteractiveAnswerBoard.js";
import { InteractiveAnswerBlock } from "../src/visualization/InteractiveAnswerBlock.js";
import { InteractiveAnswerStateProvider } from "../src/visualization/InteractiveAnswerState.js";

const source = readFileSync(new URL("../../../tests/fixtures/interactive-answer-board.jsonl", import.meta.url), "utf8").trim();
const raw = JSON.parse(source) as Record<string, unknown> & { items: Array<Record<string, unknown>>; filters: Array<Record<string, unknown>> };
const board = parseInteractiveAnswer(source).components[0] as BoardComponent;

test("board records accept only approved image sources and consistent filters, and require alt text and credit", () => {
  assert.equal(board.type, "board");
  assert.equal(answerBoardImageSourceKind("images/a.png"), "workspace");
  assert.equal(answerBoardImageSourceKind("images/sub/a.JPG"), "workspace");
  // Paths that could name a file outside the workspace are kept as records but never read.
  for (const outside of [
    "/etc/x.png",
    "/Users/testuser/Pictures/private.png",
    "~/x.png",
    "~/.ssh/id.png",
    "../x.png",
    "images/../../x.png",
    "images\\..\\..\\x.png",
    "\\server\\share\\x.png",
    "C:\\Users\\me\\x.png",
  ])
    assert.equal(answerBoardImageSourceKind(outside), "outside", outside);
  assert.equal(answerBoardImageSourceKind("orvlet-artifact://session/image-1"), "artifact");
  assert.equal(answerBoardImageSourceKind("https://images.example.com/a.jpg"), "remote");
  assert.equal(answerBoardImageSourceKind("data:image/png;base64,iVBORw0KGgo="), "embedded");
  for (const refused of [
    "javascript:alert(1)",
    "file:///etc/passwd.png",
    "//evil.example.com/a.png",
    "data:text/html;base64,PHNjcmlwdD4=",
    "data:image/svg+xml;base64,PHN2Zz4=",
    "images/notes.txt",
    "images/a b.png",
    "orvlet-artifact://",
    "https://",
  ])
    assert.equal(answerBoardImageSourceKind(refused), null, refused);

  const item = (change: object) => ({ ...raw, items: [{ ...raw.items[0], ...change }] });
  const cases: Array<[unknown, RegExp]> = [
    [{ ...raw, html: "<img onerror=alert(1)>" }, /unexpected "html"/u],
    [item({ image: { src: "javascript:alert(1)", alt: "x" } }), /items.0.image.src/u],
    [item({ image: { src: "images/a.png" } }), /items.0.image.alt/u],
    [item({ image: { src: "images/a.png", alt: "  " } }), /items.0.image.alt/u],
    [item({ credit: undefined }), /items.0.credit/u],
    [item({ onClick: "fetch('/x')" }), /unexpected "onClick"/u],
    [item({ tags: { size: "Large" } }), /Tags name a filter/u],
    [item({ tags: { color: "Purple" } }), /Tags name a filter/u],
    [{ ...raw, filters: [{ id: "style", label: "Style", options: [{ label: "All" }, { label: "Casual" }] }] }, /"All" is reserved/u],
    [{ ...raw, filters: [raw.filters[0], raw.filters[0]] }, /Duplicate filter ID/u],
    [{ ...raw, items: [raw.items[0], raw.items[0]] }, /Duplicate item ID/u],
    [{ ...raw, layout: "carousel" }, /at layout/u],
    [{ ...raw, items: Array.from({ length: 25 }, (_, i) => ({ ...raw.items[0], id: `i${i}` })) }, /at items/u],
  ];
  for (const [record, error] of cases) {
    const parsed = parseInteractiveAnswer(JSON.stringify(record));
    assert.equal(parsed.components.length, 0, JSON.stringify(record).slice(0, 120));
    assert.match(parsed.errors[0]!, error);
  }
});

test("filters combine as an intersection, an item may carry several options, and stored choices are re-validated", () => {
  const ids = (filters?: Record<string, string>) => answerBoardState(board, { filters }).visible.map((item) => item.id);
  assert.deepEqual(ids(), ["knit", "blazer", "field", "suit"]);
  assert.deepEqual(ids({ style: "Casual" }), ["knit", "field"]);
  assert.deepEqual(ids({ color: "Navy" }), ["blazer", "field"]);
  assert.deepEqual(ids({ style: "Casual", color: "Navy" }), ["field"]);
  assert.deepEqual(ids({ style: "Formal", color: "Rust" }), ["suit"]);
  assert.deepEqual(ids({ style: "Formal", color: "Olive" }), []);
  assert.deepEqual(ids({ style: "Nope", color: "Rust", ghost: "x" }), ["knit", "suit"], "unknown choices count as All");
});

async function chooseFilter(container: HTMLElement, filter: string, option: string) {
  const button = container.querySelector<HTMLButtonElement>(`[data-board-filter="${filter}"][data-board-option="${option}"]`)!;
  assert.ok(button, `${filter}=${option}`);
  await act(async () => button.click());
}
const visibleItems = (container: HTMLElement) =>
  [...container.querySelectorAll("[data-board-item]")].map((item) => item.getAttribute("data-board-item"));

test("the board draws every image through the message's image route with its own caption and credit, filters together, shows no-results and resets", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const rendered: Array<{ src: string; alt: string }> = [];
  const renderer: AnswerImageRenderer = (image) => {
    rendered.push({ src: image.src, alt: image.alt });
    return <img data-route-image="" alt={image.alt} src={image.src} />;
  };
  const previousFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => {
    requests++;
    throw new Error("Unexpected request");
  };
  try {
    await act(async () =>
      root.render(
        <AnswerImageRendererContext.Provider value={renderer}>
          <InteractiveAnswerBlock source={source} streaming={false} scopeKey="w:t:r" />
        </AnswerImageRendererContext.Provider>,
      ),
    );
    assert.deepEqual(visibleItems(container), ["knit", "blazer", "field", "suit"]);
    assert.equal(container.querySelector("[data-board-layout]")!.getAttribute("data-board-layout"), "mosaic");
    assert.ok(container.querySelector("[data-board-layout]")!.hasAttribute("data-markdown-image-gallery"), "the enlarge dialog steps through the shown images");
    assert.deepEqual(
      [...new Map(rendered.map((entry) => [entry.src, entry.alt]))],
      [["images/knit.png", "Rust sweater with blue jeans"], ["images/blazer.png", "Navy blazer on a hanger"], ["images/missing.png", "Olive field jacket"], ["images/suit.png", "Rust corduroy suit"]],
    );
    for (const id of ["knit", "field"]) {
      const card = container.querySelector(`[data-board-item="${id}"]`)!;
      const record = board.items.find((item) => item.id === id)!;
      assert.ok(card.querySelector("figcaption")!.textContent!.includes(record.caption), "the caption is inside its own figure");
      assert.equal(card.querySelector("[data-board-credit]")!.textContent, record.credit);
      assert.equal(card.querySelector("img")!.getAttribute("alt"), record.image.alt);
    }
    const options = (filter: string) =>
      [...container.querySelectorAll(`[data-board-filter="${filter}"]`)].map((button) => button.getAttribute("data-board-option"));
    assert.deepEqual(options("color"), ["All", "Rust", "Navy", "Olive"]);

    await chooseFilter(container, "style", "Casual");
    await chooseFilter(container, "color", "Navy");
    assert.deepEqual(visibleItems(container), ["field"]);
    assert.equal(container.querySelector('[data-board-filter="color"][data-board-option="Navy"]')!.getAttribute("aria-pressed"), "true");
    assert.equal(container.querySelector('[data-board-filter="color"][data-board-option="All"]')!.getAttribute("aria-pressed"), "false");
    assert.equal(container.querySelector("[data-board-count]")!.textContent, "Showing 1 of 4");
    assert.ok(container.querySelector('[data-board-item="field"] figcaption')!.textContent!.includes("A waxed olive jacket"));

    await chooseFilter(container, "style", "Formal");
    await chooseFilter(container, "color", "Olive");
    assert.deepEqual(visibleItems(container), []);
    assert.match(container.querySelector("[data-board-empty]")!.textContent!, /No images match these filters/u);
    const showAll = [...container.querySelectorAll("button")].find((button) => button.textContent === "Show all")!;
    await act(async () => showAll.click());
    assert.deepEqual(visibleItems(container), ["knit", "blazer", "field", "suit"]);
    assert.equal(container.querySelector("[data-board-count]")!.textContent, "4 images");

    await chooseFilter(container, "color", "Rust");
    assert.deepEqual(visibleItems(container), ["knit", "suit"]);
    await chooseFilter(container, "color", "All");
    assert.deepEqual(visibleItems(container), ["knit", "blazer", "field", "suit"]);
    await chooseFilter(container, "style", "Formal");
    const reset = [...container.querySelectorAll("button")].find((button) => button.textContent === "Reset filters")!;
    await act(async () => reset.click());
    assert.deepEqual(visibleItems(container), ["knit", "blazer", "field", "suit"]);
    assert.equal(requests, 0, "filtering never downloads or generates anything");
  } finally {
    globalThis.fetch = previousFetch;
    await act(async () => root.unmount());
  }
});

test("without a message image route a board shows each image's alternative text; artifact images use the Markdown artifact route", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const artifact = JSON.stringify({ ...raw, items: [{ ...raw.items[0], image: { src: "orvlet-artifact://task/img-1", alt: "Generated sketch" } }] });
  const seen: string[] = [];
  try {
    await act(async () => root.render(<InteractiveAnswerBlock source={source} streaming={false} scopeKey="w:t:r" />));
    const unavailable = [...container.querySelectorAll('[data-board-image="unavailable"]')];
    assert.equal(unavailable.length, 4);
    assert.equal(unavailable[0]!.getAttribute("aria-label"), "Rust sweater with blue jeans");
    assert.equal(container.querySelector("img"), null);
    await act(async () =>
      root.render(
        <AnswerImageRendererContext.Provider value={(image) => { seen.push(image.src); return null; }}>
          <InteractiveAnswerBlock source={artifact} streaming={false} scopeKey="w:t:r2" />
        </AnswerImageRendererContext.Provider>,
      ),
    );
    assert.equal(decodeMarkdownArtifactImageSource(seen[0]!), "orvlet-artifact://task/img-1");
  } finally {
    await act(async () => root.unmount());
  }
});

test("an image outside the workspace shows an explicit placeholder and is never handed to the image route", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const sources = ["/etc/x.png", "~/.ssh/id.png", "../x.png", "images/knit.png"];
  const record = JSON.stringify({
    ...raw,
    items: sources.map((src, index) => ({ ...raw.items[0], id: `i${index}`, image: { src, alt: `Image ${index}` } })),
  });
  assert.deepEqual(parseInteractiveAnswer(record).errors, [], "the card still renders");
  const seen: string[] = [];
  try {
    await act(async () =>
      root.render(
        <AnswerImageRendererContext.Provider value={(image) => { seen.push(image.src); return <img src="" alt={image.alt} />; }}>
          <InteractiveAnswerBlock source={record} streaming={false} scopeKey="w:t:outside" />
        </AnswerImageRendererContext.Provider>,
      ),
    );
    assert.deepEqual(seen, ["images/knit.png"], "only the workspace image reaches the image route");
    const placeholders = [...container.querySelectorAll('[data-board-image="outside"]')];
    assert.equal(placeholders.length, 3);
    assert.match(placeholders[0]!.textContent!, /Not shown: the file is outside the workspace\./u);
    assert.equal(placeholders[1]!.getAttribute("aria-label"), "Image 1. Not shown: the file is outside the workspace.");
  } finally {
    await act(async () => root.unmount());
  }
});

test("filter choices survive completion, collapse and history remount, and are isolated by scope", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const render = async (scope: string, options: { streaming?: boolean; collapsed?: boolean; remount?: string } = {}) =>
    act(async () =>
      root.render(
        <InteractiveAnswerStateProvider scopeKey={scope}>
          <InteractiveAnswerBlock key={options.remount ?? "live"} source={source} scopeKey={`${scope}:row`}
            streaming={options.streaming ?? true} collapsedByDefault={options.collapsed ?? false} />
        </InteractiveAnswerStateProvider>,
      ),
    );
  try {
    await render("remote-a:w:t");
    await chooseFilter(container, "color", "Rust");
    await render("remote-a:w:t", { streaming: false });
    await render("remote-a:w:t", { collapsed: true });
    assert.equal(container.querySelector("[data-board-item]"), null);
    await render("remote-a:w:t", { streaming: false, remount: "history" });
    assert.deepEqual(visibleItems(container), ["knit", "suit"]);
    await render("remote-b:w:t", { streaming: false });
    assert.deepEqual(visibleItems(container), ["knit", "blazer", "field", "suit"]);
  } finally {
    await act(async () => root.unmount());
  }
});

test("Full guidance documents board with a parsed example", () => {
  const full = promptTemplateDefault("desktop_context");
  const examples = [...full.matchAll(/Example: (\{.*\})$/gmu)].map((match) => parseInteractiveAnswer(match[1]!));
  assert.ok(examples.some((parsed) => parsed.components[0]?.type === "board"));
  assert.match(full, /the user must approve loading it/u);
});
