// specs/quick-quote-toolbar.md. Exercise the actual range projection used by the transcript.
import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { projectConversationSelection, measureConversationSelection } from "../src/lib/htmlPasteToMarkdown.js";
import { observeDocumentSelectAll, selectionWithinOneTree } from "../src/lib/selectionRangeContent.js";

function example(body: string) {
  const dom = new JSDOM("<!doctype html><main>" + body + "</main>");
  const main = dom.window.document.querySelector("main")!;
  const range = main.ownerDocument.createRange();
  range.selectNodeContents(main);
  return { main, range };
}

function addCode(host: Element, lines: string[], mode: ShadowRootMode = "open") {
  const root = host.attachShadow({ mode });
  for (const text of lines) {
    const row = host.ownerDocument.createElement("div");
    row.setAttribute("data-line", String(root.childElementCount + 1));
    row.textContent = text;
    root.appendChild(row);
  }
}

test("a live range keeps only the selected open code and formula in document order", () => {
  const { main, range } = example(
    '<diffs-container></diffs-container><p>Start <span class="katex"><math><annotation encoding="application/x-tex">x^2</annotation></math></span></p>' +
    '<diffs-container></diffs-container><section data-language="ts"><diffs-container></diffs-container></section>' +
    '<div hidden><diffs-container></diffs-container></div><p>End</p><diffs-container></diffs-container>',
  );
  const hosts = main.querySelectorAll("diffs-container");
  addCode(hosts[0]!, ["outside before"]);
  addCode(hosts[1]!, ["closed"], "closed");
  addCode(hosts[2]!, ["if (x) {", "", "", "  return 42;", "}"]);
  addCode(hosts[3]!, ["hidden"]);
  addCode(hosts[4]!, ["outside after"]);
  range.setStartBefore(main.querySelector("p")!);
  range.setEndAfter(main.querySelectorAll("p")[1]!);
  const selected = projectConversationSelection(range, "Start x End", 8000);
  assert.ok(selected);
  for (const text of [selected.text, selected.quoteMarkdown]) {
    assert.match(text!, /Start \$x\^2\$\s+```ts\nif \(x\) \{\n\n\n  return 42;\n\}\n```\s+End/u);
    assert.doesNotMatch(text!, /outside|closed|hidden/u);
  }
  assert.equal(projectConversationSelection(range, "Start x End", 20), null);
});

test("highlighted code does not quote a toolbar, concatenate rows or lose the streamed tail", () => {
  for (const tail of ['<span data-testid="highlighted-fence-tail">  y\nz</span>', '<div>  y</div><div>z</div>']) {
    const { range } = example('<p>Before</p><pre><div data-language="ts"><span>ts</span><button>Copy</button>' +
      '<pre data-testid="highlighted-fence"><code><div><span>x</span></div><div>\u200B</div>' +
      tail + '</code></pre></div></pre><p>After</p>');
    const result = projectConversationSelection(range, "Before ts x y z After", 8000);
    assert.ok(result);
    for (const text of [result.text, result.quoteMarkdown]) {
      assert.match(text!, /^Before\s+```ts\nx\n\n  y\nz\n```\s+After$/u);
    }
  }
});

test("ordinary prose and partial text selections keep their original plain copy", () => {
  const { main, range } = example('<p>Plain <strong>is bold</strong></p><p>unselected</p>');
  range.selectNodeContents(main.firstElementChild!);
  assert.deepEqual(projectConversationSelection(range, "Plain is bold", 8000),
    { text: "Plain is bold", quoteMarkdown: "Plain **is bold**" });
  range.setStart(main.querySelector("strong")!.firstChild!, 3);
  assert.deepEqual(projectConversationSelection(range, "bold", 8000), { text: "bold", quoteMarkdown: "**bold**" });
  range.setEnd(main.querySelector("strong")!.firstChild!, 7);
  assert.deepEqual(projectConversationSelection(range, "bold", 8000), { text: "bold", quoteMarkdown: null });
});

test("a partial highlighted selection retains the language and blank line without its toolbar", () => {
  const { main, range } = example('<section data-language="ts"><button>Copy</button>' +
    '<pre data-testid="highlighted-fence"><code><div><span>omit x</span></div><div>\u200b</div><div>  y omit</div></code></pre></section>');
  range.setStart(main.querySelector("span")!.firstChild!, 5);
  range.setEnd(main.querySelector("code")!.lastChild!.firstChild!, 3);
  const fence = "```ts\nx\n\n  y\n```";
  assert.deepEqual(projectConversationSelection(range, "x\u200b  y", 8000), { text: fence, quoteMarkdown: fence });
});

test("the selected shadow lines exclude gutters, hidden rows and unselected neighbors", () => {
  const { main, range } = example('<section data-language="rust"><diffs-container></diffs-container></section>');
  const host = main.querySelector("diffs-container")!;
  addCode(host, ["not selected", "before one", "", "  two after", "not selected"]);
  const root = host.shadowRoot!;
  const rows = root.querySelectorAll("[data-line]");
  rows[1]!.insertAdjacentHTML("afterend", '<span data-column-number="3">3</span><div data-line="0" hidden>private</div>');
  range.setStart(rows[1]!.firstChild!, 7);
  range.setEnd(rows[3]!.firstChild!, 5);
  const fence = "```rust\none\n\n  two\n```";
  assert.deepEqual(projectConversationSelection(range, "", 8000), { text: fence, quoteMarkdown: fence });
  assert.equal(projectConversationSelection(range, "short", fence.length - 1), null);
  range.selectNodeContents(host);
  assert.equal(projectConversationSelection(range, "", 8000), null);
});

test("the recovered text sets the quote limit for open hosts and duplicate KaTeX output", () => {
  const { main, range } = example('<diffs-container></diffs-container>');
  addCode(main.firstElementChild!, ["a()"]);
  assert.equal(projectConversationSelection(range, "", 8000)?.text, "```\na()\n```");
  const math = example('<span class="katex"><math><annotation encoding="application/x-tex">x</annotation></math></span>');
  assert.equal(projectConversationSelection(math.range, "x".repeat(8120), 8000)?.text, "$x$");
  assert.equal(projectConversationSelection(math.range, "x", 2), null);
});

test("gutter and hidden descendants never reach a full quote or a partial code selection", () => {
  const { main, range } = example("<p>Start</p><diffs-container></diffs-container><p>End</p>");
  const host = main.querySelector("diffs-container")!;
  addCode(host, [""]);
  const row = host.shadowRoot!.firstElementChild!;
  row.innerHTML = 'alpha<span hidden>private</span><span aria-hidden="true">other</span>' +
    '<span data-column-number>731</span><span style="display: none">concealed</span>omega';
  const whole = projectConversationSelection(range, "Start End", 4_000);
  assert.match(whole!.text, /alphaomega/u);
  assert.doesNotMatch(whole!.text, /private|other|731|concealed/u);
  for (const child of row.children) {
    range.selectNodeContents(child.firstChild!);
    assert.equal(measureConversationSelection(range, range.toString(), 4_000), null);
  }
  range.selectNodeContents(row);
  assert.match(projectConversationSelection(range, range.toString(), 4_000)!.text, /alphaomega/u);
  assert.equal(measureConversationSelection(range, range.toString(), 3), "limit");
});

test("adjacent line boundaries keep real blank lines and do not add endpoint lines", () => {
  const { main, range } = example('<diffs-container data-language="ts"></diffs-container>');
  const host = main.querySelector("diffs-container")!;
  addCode(host, ["before", "A", "\n", "B", "after"]);
  const rows = host.shadowRoot!.children;
  range.setStart(rows[0]!.firstChild!, 6);
  range.setEnd(rows[4]!.firstChild!, 0);
  assert.equal(projectConversationSelection(range, range.toString(), 4_000)?.text, "```ts\nA\n\nB\n```");
});

test("a range cannot start or end inside a control, gutter or hidden fragment of shadow code", () => {
  const { main, range } = example("<diffs-container></diffs-container>");
  const host = main.querySelector("diffs-container")!;
  addCode(host, [""]);
  const row = host.shadowRoot!.firstElementChild!;
  for (const markup of ['<button>x</button>', '<span role="button">x</span>', '<span hidden>x</span>',
    '<span aria-hidden="true">x</span>', '<span data-column-number>x</span>', '<span contenteditable>x</span>']) {
    row.innerHTML = "a" + markup + "z";
    const inner = row.firstElementChild!.firstChild!;
    range.setStart(row.firstChild!, 0);
    range.setEnd(inner, 1);
    assert.equal(measureConversationSelection(range, range.toString(), 100), null, "end " + markup);
    range.setStart(inner, 0);
    range.setEnd(row.lastChild!, 1);
    assert.equal(measureConversationSelection(range, range.toString(), 100), null, "start " + markup);
  }
});

test("copying selected prose never recovers hidden labels from the raw browser selection", () => {
  const { main, range } = example('left <span aria-hidden="true">private</span><i data-column-number>12</i>right');
  const projected = measureConversationSelection(range, range.toString(), 100);
  assert.ok(projected && projected !== "limit");
  assert.equal(projected.text, "left right");
  range.setEnd(main.querySelector("span")!.firstChild!, 3);
  assert.equal(measureConversationSelection(range, range.toString(), 100), null);
});

test("fully hidden fence lines never become extra blank lines or empty fences", () => {
  const { main, range } = example('<p>Above</p><pre data-testid="highlighted-fence"><code>' +
    '<div>X</div><div hidden>discard</div><div>Y</div></code></pre><p>Below</p>');
  const text = () => projectConversationSelection(range, range.toString(), 500)?.text;
  assert.match(text()!, /\x60{3}\nX\nY\n\x60{3}/u);
  for (const line of main.querySelectorAll("code div")) line.hidden = true;
  assert.match(text()!, /^Above\s+Below$/u);
});

test("starting on a trailing newline skips its old row and preserves fully selected empty rows", () => {
  const { main, range } = example('<diffs-container data-language="ts"></diffs-container>');
  const host = main.querySelector("diffs-container")!;
  addCode(host, ["before\n", "A\n", "", "B\n", "after\n"]);
  const rows = host.shadowRoot!.children;
  const text = () => projectConversationSelection(range, range.toString(), 500)?.text;
  range.setStart(rows[0]!.firstChild!, 6);
  range.setEnd(rows[4]!.firstChild!, 0);
  assert.equal(text(), "```ts\nA\n\nB\n```");
  range.setStart(rows[2]!, 0);
  assert.equal(text(), "```ts\n\nB\n```");
  range.setStart(rows[1]!, 0);
  range.setEnd(rows[2]!, 0);
  assert.equal(text(), "```ts\nA\n```");
});

test("a retargeted pointer drag recovers the child document's real range in one open code tree only", () => {
  const { main, range } = example("<diffs-container></diffs-container><diffs-container></diffs-container>");
  const [first, second] = Array.from(main.children);
  addCode(first!, ["prefix marker-7"]);
  addCode(second!, ["other"]);
  const text = first!.shadowRoot!.firstChild!.firstChild!;
  const outer = range.cloneRange();
  outer.selectNode(first!);
  range.setStart(main, 0);
  range.collapse(true);
  const selected = main.ownerDocument.createRange();
  selected.setStart(text, 7);
  selected.setEnd(text, 15);
  const selection = {
    rangeCount: 1,
    isCollapsed: true,
    anchorNode: main,
    focusNode: main,
    getRangeAt: () => range,
    getComposedRanges: (opts?: GetComposedRangesOptions) =>
      opts?.shadowRoots?.includes(first!.shadowRoot!) ? [selected] : [outer],
  } as unknown as Selection;
  const live = selectionWithinOneTree(selection)!;
  assert.ok(live, "an open shadow selection should produce a real range");
  assert.equal(live.toString(), "marker-7");
  assert.equal(live.startContainer.getRootNode() === first!.shadowRoot, true);
  outer.setEnd(main, 2);
  selection.getComposedRanges = ((opts?: GetComposedRangesOptions) => opts?.shadowRoots?.length
    ? [{ startContainer: text, endContainer: second!.shadowRoot!.firstChild!, collapsed: false }]
    : [outer]) as Selection["getComposedRanges"];
  assert.equal(Boolean(selectionWithinOneTree(selection)), false);
});

test("an empty decorative icon retains the browser's prose spacing", () => {
  const { range } = example('left <span aria-hidden="true"><svg></svg></span>right');
  const projected = measureConversationSelection(range, "left\nright", 100);
  assert.ok(projected && projected !== "limit");
  assert.equal(projected.text, "left\nright");
});

test("native Select All ignores an active drag and resumes after each way of ending it", () => {
  // Exercise trusted event routing directly. JSDOM's dispatchEvent creates untrusted events.
  const listeners = new Map<string, EventListener>();
  const events = (target: string) => ({
    addEventListener(type: string, fn: EventListener, capture = false) {
      listeners.set([target, type, capture].join("/"), fn);
    },
    removeEventListener(type: string, fn: EventListener, capture = false) {
      const key = [target, type, capture].join("/");
      if (listeners.get(key) === fn) listeners.delete(key);
    },
  });
  const doc = { ...events("document"), defaultView: events("window"), body: {}, documentElement: {} } as unknown as Document;
  const fire = (type: string, extra: Record<string, unknown> = {}) => {
    const target = type === "blur" ? "window" : "document";
    const capture = type !== "blur" && type !== "selectstart";
    const listener = listeners.get([target, type, capture].join("/"));
    assert.ok(listener, type);
    listener({ target: doc.body, isTrusted: true, ...extra } as unknown as Event);
  };
  let calls = 0;
  const stop = observeDocumentSelectAll(doc, () => { calls++; });
  for (const end of ["pointerup", "pointercancel", "contextmenu", "blur"]) {
    const before = calls;
    fire("pointerdown", { button: 0 });
    fire("selectstart");
    assert.equal(calls, before, "an active left drag is not Select All");
    fire(end);
    fire("selectstart", { target: doc.documentElement });
    assert.equal(calls, before + 1, end);
  }
  fire("pointerdown", { button: 2 });
  fire("selectstart");
  assert.equal(calls, 5);
  fire("selectstart", { isTrusted: false });
  fire("selectstart", { defaultPrevented: true });
  fire("selectstart", { target: {} });
  assert.equal(calls, 5);
  stop();
  assert.equal(listeners.size, 0);
});
