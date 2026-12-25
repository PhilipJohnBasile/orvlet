// specs/file-preview.md. Keep a parser regression from exhausting the desktop or test runner.
import assert from "node:assert/strict";
import { once } from "node:events";
import test, { before } from "node:test";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { normalizeMarkdownCjkBareUrls } from "../src/lib/markdownCjkBareUrl.js";
import { mdastToHast, parseMarkdownBlocks } from "../src/lib/orvletMarkdownParser.js";

// Guard both semantic checks below before calling the parser in the test process.
before(async () => {
  const worker = new Worker(`
    const { parentPort, workerData } = require("node:worker_threads");
    require("tsx/cjs");
    const { parseMarkdownBlocks } = require(workerData.parser);
    let count = 0;
    for (const text of workerData.samples) {
      for (const math of [true, false]) {
        for (let i = 1; i <= text.length; i++) {
          const blocks = parseMarkdownBlocks(text.slice(0, i), math).children;
          if (blocks.length > i) throw Error("more top-level blocks than source characters");
          count += 1;
        }
      }
    }
    parentPort.postMessage(count);
  `, {
    eval: true, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 80 },
    workerData: {
      parser: fileURLToPath(new URL("../src/lib/orvletMarkdownParser.ts", import.meta.url)),
      samples: ["<https://a.site/a_(b)>", "$x$", "$$x^2$$\r\n\r\n[ref](./a.ts:2-5)", "$$\\int_0^1 x^2\\,dx = \\frac{1}{3}$$\n\nANSWER-DONE", "### ", "text\n# \n> $$x", "$$\nvalue\n$$"],
    },
  });
  const timeout = setTimeout(() => { void worker.terminate(); }, 10_000);
  try {
    const [count] = await Promise.race([
      once(worker, "message"), once(worker, "exit").then(() => { throw new Error("parser stopped before completion"); }),
    ]);
    assert.ok(count > 100, "expected all streamed prefixes to finish in both math modes");
  } finally {
    clearTimeout(timeout);
    await worker.terminate();
  }
});

test("one-line display math renders as MathML and leaves the next link and code intact", () => {
  const source = "Inline $E=mc^2$.\r\n\r\n$$x^2$$\r\n\r\n[ref](./a.ts:2-5)\r\n\r\n```txt\n$$literal$$\n```";
  const tree = parseMarkdownBlocks(source, true);
  const [inline, display, link, code] = tree.children!;
  assert.equal(inline?.children?.[1]?.type, "inlineMath");
  assert.equal(display?.children?.[0]?.type, "math");
  assert.equal(display?.children?.[0]?.value, "x^2");
  assert.equal(link?.children?.[0]?.position?.start?.offset, source.indexOf("[ref]"));
  assert.equal(code?.type, "code");
  assert.equal(code?.value, "$$literal$$");
  const html = mdastToHast(display!.children![0]!);
  assert.match(String(html.properties?.["data-orvlet-mathml"]), /<math [^>]*display="block"/u);
});

test("incomplete syntax stays visible and standalone math fences still work", () => {
  for (const [text, math] of [["$$", false], ["$$x$$", false], ["$$x", true], ["### ", true]] as const) {
    const [first, next] = parseMarkdownBlocks(text + "\n\nnext", math).children!;
    assert.equal(first?.children?.[0]?.value, text);
    assert.equal(next?.children?.[0]?.value, "next");
  }
  const block = parseMarkdownBlocks("$$\nx^2\n$$", true).children![0];
  assert.equal(block?.type, "math");
  assert.equal(block?.value, "x^2");
});

test("autolinks consume their own delimiters, keep offsets, and never turn code or arbitrary schemes into links", () => {
  const url = "https://a.site/a_(b)";
  const text = "A <" + url + ">! `<http://example.test>` <other:literal>";
  const nodes = parseMarkdownBlocks(text, false).children?.[0]?.children ?? [];
  const links = nodes.filter((node) => node.type === "link");
  assert.deepEqual(links.map((link) => link.url), [url]);
  assert.equal(links[0]?.children?.[0]?.value, url);
  assert.equal(text.slice(links[0]?.position?.start?.offset, links[0]?.position?.end?.offset), "<" + url + ">");
  assert.equal(nodes.find((node) => node.type === "inlineCode")?.value, "<http://example.test>");
  assert.equal(nodes.at(-1)?.value, " <other:literal>");
});

test("formatting closes outside an autolink even when the address contains the same delimiter", () => {
  for (const [marker, kind] of [["_", "emphasis"], ["*", "emphasis"], ["__", "strong"], ["**", "strong"], ["~~", "delete"]] as const) {
    const url = "https://a.site/a" + marker + "b";
    const text = marker + "<" + url + ">" + marker + String.fromCodePoint(0xff0c);
    const nodes = parseMarkdownBlocks(text, false).children?.[0]?.children ?? [];
    assert.equal(nodes[0]?.type, kind);
    assert.equal(nodes[0]?.children?.length, 1);
    const link = nodes[0]?.children?.[0];
    assert.equal(link?.url, url);
    assert.equal(link?.position?.start.offset, marker.length);
    assert.equal(nodes[1]?.value, String.fromCodePoint(0xff0c));
  }
});

test("emphasis wraps complete bare addresses and normalized www links without consuming a path delimiter", () => {
  const punctuation = String.fromCodePoint(0xff08) + "note" + String.fromCodePoint(0xff09);
  for (const marker of ["_", "__", "*", "**", "~~"]) {
    for (const prefix of ["https://", "http://", "www."]) {
      const url = prefix + "example.com/a" + marker + "b";
      for (const suffix of prefix === "www." ? [punctuation] : ["", punctuation]) {
        const input = marker + url + marker + suffix;
        const normalized = normalizeMarkdownCjkBareUrls(input);
        const nodes = parseMarkdownBlocks(normalized, false).children?.[0]?.children ?? [];
        assert.equal(nodes[0]?.type, marker === "~~" ? "delete" : marker.length === 1 ? "emphasis" : "strong", input);
        assert.equal(nodes[0]?.children?.length, 1, input);
        const link = nodes[0]?.children?.[0];
        assert.equal(link?.url, prefix === "www." ? "http://" + url : url, input);
        assert.equal(link?.children?.map(node => node.value).join(""), url);
        assert.equal(nodes[1]?.value ?? "", suffix, input);
      }
    }
  }
});
