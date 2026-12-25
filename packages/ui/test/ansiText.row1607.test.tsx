// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/ansiText.row1607.test.tsx
// In-repo ANSI renderer that replaced ansi-to-react (specs/release-provenance-sbom.md, "In-repo
// replacements"; ledger row 1607): SGR styles, resets, 256/true colors, removal of non-SGR escapes,
// carriage-return overwrite, and the ai-elements Terminal markup.
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ansi256Color, ansiStyleToCss, applyCarriageReturns, parseAnsi } from "../src/lib/ansiText.js";
import { Terminal } from "../src/components/ai-elements/terminal.js";

const ESC = "\u001b";

test("plain text is one unstyled segment", () => {
  assert.deepEqual(parseAnsi("hello\nworld"), [{ text: "hello\nworld", style: {} }]);
  assert.deepEqual(parseAnsi(""), []);
});

test("SGR colors, weights and resets", () => {
  const segments = parseAnsi(`a${ESC}[31mred${ESC}[1;42mboth${ESC}[22mnobold${ESC}[0mplain${ESC}[mreset`);
  assert.deepEqual(segments, [
    { text: "a", style: {} },
    { text: "red", style: { color: "rgb(187, 0, 0)" } },
    { text: "both", style: { color: "rgb(187, 0, 0)", bold: true, backgroundColor: "rgb(0, 187, 0)" } },
    { text: "nobold", style: { color: "rgb(187, 0, 0)", backgroundColor: "rgb(0, 187, 0)" } },
    { text: "plainreset", style: {} },
  ]);
  assert.deepEqual(parseAnsi(`${ESC}[91mx${ESC}[39my`), [
    { text: "x", style: { color: "rgb(255, 85, 85)" } },
    { text: "y", style: {} },
  ]);
});

test("256-color and true-color parameters", () => {
  assert.equal(ansi256Color(1), "rgb(187, 0, 0)");
  assert.equal(ansi256Color(16), "rgb(0, 0, 0)");
  assert.equal(ansi256Color(196), "rgb(255, 0, 0)");
  assert.equal(ansi256Color(232), "rgb(8, 8, 8)");
  assert.equal(ansi256Color(255), "rgb(238, 238, 238)");
  assert.equal(ansi256Color(256), undefined);
  assert.deepEqual(parseAnsi(`${ESC}[38;5;196mA${ESC}[48;2;1;2;3mB${ESC}[38;2;300;0;0mC`), [
    { text: "A", style: { color: "rgb(255, 0, 0)" } },
    { text: "BC", style: { color: "rgb(255, 0, 0)", backgroundColor: "rgb(1, 2, 3)" } },
  ]);
});

test("cursor movement, OSC titles/links and private modes are removed, not printed", () => {
  const input = `${ESC}]0;title${ESC}\\${ESC}[2K${ESC}[1A${ESC}[?25lvisible${ESC}]8;;https://x.example${ESC}\\link${ESC}]8;;${ESC}\\${ESC}(B`;
  assert.deepEqual(parseAnsi(input), [{ text: "visiblelink", style: {} }]);
  assert.deepEqual(parseAnsi(`a${ESC}]2;bell title\u0007b`), [{ text: "ab", style: {} }]);
});

test("carriage return overwrites the line but keeps the style written before it", () => {
  assert.equal(applyCarriageReturns("10%\r55%\r100%\ndone\r\n"), "100%\ndone\n");
  assert.deepEqual(parseAnsi(`${ESC}[32mwait\rok`), [{ text: "ok", style: { color: "rgb(0, 187, 0)" } }]);
});

test("styles become inline CSS; inverse swaps colors", () => {
  assert.deepEqual(ansiStyleToCss({ bold: true, underline: true, strikethrough: true, italic: true }), {
    fontWeight: "bold",
    fontStyle: "italic",
    textDecoration: "underline line-through",
  });
  assert.deepEqual(ansiStyleToCss({ inverse: true, color: "rgb(1, 1, 1)" }), {
    color: "rgb(0, 0, 0)",
    backgroundColor: "rgb(1, 1, 1)",
  });
});

test("the ai-elements Terminal renders styled spans and escapes text", () => {
  const html = renderToStaticMarkup(
    createElement(Terminal, { output: `${ESC}[1;31merror${ESC}[0m <b>&` }),
  );
  assert.match(html, /<span style="color:rgb\(187, 0, 0\);font-weight:bold">error<\/span>/);
  assert.match(html, /<span> &lt;b&gt;&amp;<\/span>/);
  assert.equal(html.includes(ESC), false);
});
