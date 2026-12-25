/*
MIT License

Copyright (c) 2026 T3 Tools Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/
import * as NodeUtil from "node:util";
import { characterEntities } from "./entities.js";
import { Truncation } from "./xml.js";

const NOTEBOOK_CELL_TYPES = ["code", "markdown", "raw"];

export function* notebook(source: string): Generator<string, void> {
  const book: unknown = JSON.parse(source);
  if (!book || typeof book !== "object" || !("cells" in book) || !Array.isArray(book.cells))
    throw new Error("Invalid notebook");
  function* lines(value: unknown): Generator<string, void> {
    if (typeof value === "string") yield value;
    else if (Array.isArray(value))
      for (const line of value) {
        if (typeof line === "string") yield line;
      }
  }
  function outputText(value: unknown): string {
    // Notebook fragments can split a terminal escape sequence.
    return NodeUtil.stripVTControlCharacters([...lines(value)].join(""));
  }
  for (const [index, cell] of book.cells.entries()) {
    if (index >= 10_000) throw new Truncation("Notebook cell limit");
    if (!cell || typeof cell !== "object") continue;
    const cellType = "cell_type" in cell ? cell.cell_type : undefined;
    const kind = NOTEBOOK_CELL_TYPES.find((type) => type === cellType) ?? "markdown";
    yield `## Cell ${index + 1} (${kind})\n`;
    if ("source" in cell) yield* lines(cell.source);
    if ("outputs" in cell && Array.isArray(cell.outputs)) {
      yield "\nOutput:\n";
      for (const output of cell.outputs) {
        if (!output || typeof output !== "object") continue;
        if ("text" in output) yield outputText(output.text);
        else if (
          "data" in output &&
          output.data &&
          typeof output.data === "object" &&
          "text/plain" in output.data
        )
          yield outputText(output.data["text/plain"]);
        else if ("output_type" in output && output.output_type === "error") {
          if ("ename" in output) yield* lines(output.ename);
          if ("evalue" in output) {
            yield ": ";
            yield* lines(output.evalue);
          }
          yield "\n";
          if ("traceback" in output)
            for (const line of lines(output.traceback)) {
              yield NodeUtil.stripVTControlCharacters(line);
              yield "\n";
            }
        }
        yield "\n";
      }
    }
    yield "\n\n";
  }
}

// Per-byte decoding only supports the single-byte \fcharset values.
const FONT_CODE_PAGES = new Map([
  [0, "windows-1252"],
  [77, "macintosh"],
  [161, "windows-1253"],
  [162, "windows-1254"],
  [163, "windows-1258"],
  [177, "windows-1255"],
  [178, "windows-1256"],
  [186, "windows-1257"],
  [204, "windows-1251"],
  [222, "windows-874"],
  [238, "windows-1250"],
]);

// Per-byte decoding only supports single-byte code pages.
const singleByteCodePage = (value: number) =>
  value === 0
    ? "windows-1252"
    : value === 866
      ? "ibm866"
      : value === 10000
        ? "macintosh"
        : value === 874 || (value >= 1250 && value <= 1258)
          ? `windows-${value}`
          : undefined;

export function* rtf(source: string): Generator<string, void> {
  if (!source.startsWith("{\\rtf")) throw new Error("Invalid RTF document");
  let state = {
    skip: false,
    deleted: false,
    hiddenText: false,
    uc: 1,
    font: 0,
    fontTable: false,
    fontFile: false,
    decoder: new TextDecoder("windows-1252"),
  };
  const stack: Array<typeof state> = [];
  // A font's \cpg, else its \fcharset, not the document code page, encodes the bytes written in
  // that font. A \cpg inside \fontfile encodes the font's file name instead.
  const fonts = new Map<number, typeof state.decoder>();
  let defaultFont = 0;
  const decoder = () => fonts.get(state.font) ?? state.decoder;
  const hidden = () => state.skip || state.deleted || state.hiddenText;
  const symbols = new Map([
    ["endash", "–"],
    ["emdash", characterEntities.mdash],
    ["enspace", "\u2002"],
    ["emspace", "\u2003"],
    ["qmspace", "\u2005"],
    ["lquote", "‘"],
    ["rquote", "’"],
    ["ldblquote", "“"],
    ["rdblquote", "”"],
    ["bullet", "•"],
    ["zwj", "\u200d"],
    ["zwnj", "\u200c"],
    ["ltrmark", "\u200e"],
    ["rtlmark", "\u200f"],
    ["~", "\u00a0"],
    ["_", "\u2011"],
    ["-", ""],
  ]);
  let fallback = 0;
  for (let i = 0; i < source.length; i++) {
    const char = source[i]!;
    if (char === "{" || char === "}") fallback = 0;
    if (char === "{") {
      stack.push({ ...state });
      if (stack.length > 128) throw new Truncation("RTF depth limit");
    } else if (char === "}") state = stack.pop() ?? state;
    else if (char === "\\") {
      const rest = source.slice(i + 1, i + 80);
      const hex = /^'([0-9a-f]{2})/i.exec(rest);
      const word = /^([a-z]+)(-?\d+)? ?/i.exec(rest);
      if (hex) {
        if (fallback) fallback--;
        else if (!hidden()) yield decoder().decode(Uint8Array.of(Number.parseInt(hex[1]!, 16)));
        i += 3;
      } else if (word) {
        i += word[0].length;
        const control = word[1]!;
        const value = Number(word[2]);
        if (control === "bin") {
          if (!Number.isSafeInteger(value) || value < 0)
            throw new Error("Invalid RTF binary length");
          i += value;
        }
        if (fallback) {
          fallback--;
          continue;
        }
        if (
          [
            "fonttbl",
            "colortbl",
            "stylesheet",
            "info",
            "pict",
            "object",
            "fldinst",
            "header",
            "headerf",
            "headerl",
            "headerr",
            "footer",
            "footerf",
            "footerl",
            "footerr",
          ].includes(control)
        )
          state.skip = true;
        if (control === "fonttbl") state.fontTable = true;
        else if (control === "fontfile") state.fontFile = true;
        else if (control === "deff") state.font = defaultFont = value;
        else if (control === "f") {
          state.font = value;
          if (state.fontTable) fonts.delete(value);
        } else if (control === "fcharset" && state.fontTable) {
          const codePage = FONT_CODE_PAGES.get(value);
          if (codePage) fonts.set(state.font, new TextDecoder(codePage));
        } else if (control === "cpg" && state.fontTable && !state.fontFile) {
          const codePage = singleByteCodePage(value);
          if (codePage) fonts.set(state.font, new TextDecoder(codePage));
        }
        if (control === "deleted") state.deleted = value !== 0;
        else if (control === "v") state.hiddenText = value !== 0;
        else if (control === "plain") {
          state.deleted = false;
          state.hiddenText = false;
          state.font = defaultFont;
        }
        if (control === "mac" || (control === "ansicpg" && value === 10000))
          state.decoder = new TextDecoder("macintosh");
        else if (control === "ansicpg") {
          const label = singleByteCodePage(value);
          if (!label) throw new Error("Unsupported RTF code page");
          state.decoder = new TextDecoder(label, { fatal: true });
        } else if (control === "uc") {
          if (!Number.isSafeInteger(value) || value < 0)
            throw new Error("Invalid RTF fallback count");
          state.uc = value;
        } else if (control === "u") {
          if (!hidden()) yield String.fromCharCode(value < 0 ? value + 65536 : value);
          fallback = state.uc;
        } else if (!hidden() && ["par", "line", "sect", "page", "column"].includes(control))
          yield "\n";
        else if (!hidden() && control === "tab") yield "\t";
        // Table structure survives tracked deletions; only the deleted cell text is dropped.
        else if (!state.skip && control === "row") yield "\n";
        else if (!state.skip && control === "cell") yield "\t";
        else if (!hidden() && symbols.has(control)) yield symbols.get(control)!;
      } else {
        i++;
        if (fallback) fallback--;
        else if (rest[0] === "*") state.skip = true;
        // A backslash before a line break is \par; TextEdit ends paragraphs this way.
        else if (!hidden() && (rest[0] === "\n" || rest[0] === "\r")) yield "\n";
        else if (!hidden() && ["\\", "{", "}"].includes(rest[0]!)) yield rest[0]!;
        else if (!hidden() && symbols.has(rest[0]!)) yield symbols.get(rest[0]!)!;
      }
    } else if (char !== "\n" && char !== "\r") {
      if (fallback) fallback--;
      else if (!hidden())
        yield char.charCodeAt(0) < 128 ? char : decoder().decode(Uint8Array.of(char.charCodeAt(0)));
    }
  }
}
