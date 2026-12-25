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
import * as NodePath from "node:path";
import {
  CELL_START,
  CELL_END,
  type TextPart,
  Truncation,
  type XmlNode,
  xml,
  children,
  slideRelationshipId,
  all,
  text,
  xstringText,
  paragraphs,
  withoutNotesPagePlaceholders,
  inCell,
  hasCellText,
  table,
} from "./xml.js";
import { archive } from "./archive.js";
import { notebook, rtf } from "./plain.js";
export const MAX_INPUT = 16 * 1024 * 1024;
import { MAX_OUTPUT } from "./xml.js";
const TRUNCATED = "\n\n[Extracted text truncated at document extraction limits.]";
async function* document(bytes: Buffer, extension: string): AsyncGenerator<TextPart, void> {
  if (bytes.length > MAX_INPUT) throw new Truncation("Input byte limit");
  if (extension === ".ipynb") yield* notebook(bytes.toString("utf8"));
  else if (extension === ".rtf") yield* rtf(bytes.toString("latin1"));
  else {
    const files = await archive(bytes);
    // OPC part names compare case-insensitively for ASCII letters; exact names win.
    const foldAscii = (name: string) => name.replaceAll(/[A-Z]/gu, (char) => char.toLowerCase());
    const folded = new Map<string, string>();
    for (const name of files.keys())
      if (!folded.has(foldAscii(name))) folded.set(foldAscii(name), name);
    const part = (name: string) => (files.has(name) ? name : (folded.get(foldAscii(name)) ?? name));
    const has = (name: string) => files.has(part(name));
    const notes: string[] = [];
    const skip = (name: string) => {
      throw new Error(`Invalid or missing document part: ${name}`);
    };
    const read = (name: string): XmlNode => {
      try {
        const data = files.get(part(name));
        if (!data) throw new Error("Missing document part");
        return xml(data, extension);
      } catch (error) {
        if (error instanceof Truncation) throw error;
        skip(name);
        return { name: "root", attrs: {}, children: [] };
      }
    };
    const partRels = (name: string) =>
      NodePath.posix.join(
        NodePath.posix.dirname(name),
        "_rels",
        `${NodePath.posix.basename(name)}.rels`,
      );
    const relations = (name: string) =>
      new Map(
        [...all(read(name), "Relationship")]
          .filter((rel) => rel.attrs.TargetMode !== "External")
          .map((rel) => [rel.attrs.Id, rel.attrs]),
      );
    // The package relationship names the main part; Word for the web saves word/document2.xml.
    const mainPart = (fallback: string) => {
      const target = has("_rels/.rels")
        ? [...all(read("_rels/.rels"), "Relationship")].find(
            (rel) =>
              rel.attrs.Type?.endsWith("/officeDocument") && rel.attrs.TargetMode !== "External",
          )?.attrs.Target
        : undefined;
      const main = target && NodePath.posix.normalize(target).replace(/^\//, "");
      if (main && has(main)) return main;
      if (has("[Content_Types].xml")) {
        const override = [...all(read("[Content_Types].xml"), "Override")].find((node) =>
          node.attrs.ContentType?.endsWith(".main+xml"),
        );
        if (override?.attrs.PartName) return override.attrs.PartName.replace(/^\//, "");
      }
      return fallback;
    };
    if (extension === ".docx") {
      yield* paragraphs(read(mainPart("word/document.xml")));
    } else if ([".odt", ".ods", ".odp"].includes(extension)) {
      const content = read("content.xml");
      if (extension === ".odt") yield* paragraphs(content);
      else {
        let index = 0;
        for (const part of all(content, extension === ".ods" ? "table" : "page")) {
          yield extension === ".ods"
            ? `\n\n## Sheet: ${part.attrs.name ?? "Untitled"}\n`
            : `\n\n## Slide ${++index}\n`;
          if (extension === ".ods") {
            yield* table(part);
            continue;
          }
          const notes = children(part).find((child) => child.name === "notes");
          yield* paragraphs({
            ...part,
            children: part.children.filter((child) => child !== notes),
          });
          if (notes && hasCellText(notes)) {
            yield "\nNotes:\n";
            yield* paragraphs(notes);
          }
        }
      }
    } else if (extension === ".xlsx") {
      const workbookPath = mainPart("xl/workbook.xml");
      const workbookDir = NodePath.posix.dirname(workbookPath);
      const resolveWorkbookPart = (target: string) =>
        NodePath.posix.resolve(`/${workbookDir}`, target).slice(1);
      const workbook = read(workbookPath);
      const rels = relations(partRels(workbookPath));
      const workbookRelations = [...rels.values()];
      const workbookPartPath = (part: string) => {
        const target = workbookRelations.find((rel) => rel.Type?.endsWith(`/${part}`))?.Target;
        return resolveWorkbookPart(target || `${part}.xml`);
      };
      const dateSystem = ["1", "true"].includes(
        all(workbook, "workbookPr").next().value?.attrs.date1904 ?? "",
      )
        ? "1904"
        : "1900";
      const stylesPath = workbookPartPath("styles");
      const styles = has(stylesPath) ? read(stylesPath) : undefined;
      const customFormats = new Map(
        styles
          ? [...all(styles, "numFmt")].map((node) => [node.attrs.numFmtId, node.attrs.formatCode])
          : [],
      );
      const cellFormats = styles ? all(styles, "cellXfs").next().value : undefined;
      const formats = cellFormats ? children(cellFormats) : [];
      const sharedPath = workbookPartPath("sharedStrings");
      const strings = has(sharedPath) ? [...all(read(sharedPath), "si")] : [];
      const populatedStrings = strings.map(hasCellText);
      for (const sheet of all(workbook, "sheet")) {
        if (["hidden", "veryHidden"].includes(sheet.attrs.state ?? "")) continue;
        yield `\n## Sheet: ${sheet.attrs.name}\n`;
        const target = rels.get(sheet.attrs["r:id"] ?? sheet.attrs.id)?.Target;
        if (!target) {
          skip(`sheet relationship ${sheet.attrs.name}`);
          continue;
        }
        const name = resolveWorkbookPart(target);
        const populated = (cell: XmlNode) => {
          const value = all(cell, "v").next().value;
          if (cell.attrs.t === "s") {
            const raw = value?.children.find((child) => typeof child === "string")?.trim();
            return !!raw && !!populatedStrings[Number(raw)];
          }
          if (cell.attrs.t === "inlineStr") return hasCellText(cell);
          if (value && hasCellText(value)) return true;
          for (const formula of all(cell, "f")) if (hasCellText(formula)) return true;
          return false;
        };
        let rowCount = 0;
        const worksheet = read(name);
        const hiddenColumns = [...all(worksheet, "col")].filter((c) =>
          ["true", "1"].includes(c.attrs.hidden ?? ""),
        );
        const coordinate = (ref: string) => {
          const match = /^([A-Z]+)([1-9][0-9]*)$/.exec(ref);
          if (!match) throw new Error("Invalid cell coordinate");
          return {
            col: [...match[1]!].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0),
            row: Number(match[2]),
          };
        };
        const merges = [...all(worksheet, "mergeCell")].map((c) => {
          const [first, last] = (c.attrs.ref ?? "").split(":");
          return [coordinate(first!), coordinate(last ?? first!)] as const;
        });
        let rowNumber = 0;
        for (const row of all(worksheet, "row")) {
          rowNumber = Number(row.attrs.r ?? rowNumber + 1);
          if (["true", "1"].includes(row.attrs.hidden ?? "")) continue;
          const cells: Array<XmlNode | undefined> = [];
          let nextColumn = 0;
          let columnsTruncated = false;
          for (const cell of children(row).filter((node) => node.name === "c")) {
            const letters = cell.attrs.r?.match(/^[A-Z]+/)?.[0];
            const column = letters
              ? [...letters].reduce((n, char) => n * 26 + char.charCodeAt(0) - 64, 0) - 1
              : nextColumn;
            nextColumn = column + 1;
            const col = column + 1;
            if (hiddenColumns.some((c) => col >= Number(c.attrs.min) && col <= Number(c.attrs.max)))
              continue;
            if (
              merges.some(
                ([a, b]) =>
                  col >= a.col &&
                  col <= b.col &&
                  rowNumber >= a.row &&
                  rowNumber <= b.row &&
                  (col !== a.col || rowNumber !== a.row),
              )
            )
              continue;
            if (!populated(cell)) continue;
            if (column >= 512) {
              columnsTruncated = true;
              continue;
            }
            cells[column] = cell;
          }
          if (!cells.length && !columnsTruncated) continue;
          if (++rowCount > 10_000) throw new Truncation("Row limit");
          for (const [column, cell] of cells.entries()) {
            if (column) yield "\t";
            if (!cell) continue;
            const value = all(cell, "v").next().value;
            const raw = value?.children.find((child) => typeof child === "string") ?? "";
            if (cell.attrs.t === "s") {
              const shared = strings[Number(raw)];
              if (shared) yield* inCell(xstringText(shared));
            } else if (cell.attrs.t === "inlineStr") yield* inCell(xstringText(cell));
            else if (cell.attrs.t === "b" && (raw.trim() === "0" || raw.trim() === "1"))
              yield* inCell([raw.trim() === "1" ? "true" : "false"]);
            else {
              if (value && hasCellText(value)) yield* inCell(xstringText(value));
              else for (const formula of all(cell, "f")) yield* inCell(text(formula));
              const formatId = formats[Number(cell.attrs.s ?? 0)]?.attrs.numFmtId;
              const format = formatId ? customFormats.get(formatId) : undefined;
              if (
                (cell.attrs.t === undefined || cell.attrs.t === "n") &&
                raw.trim() &&
                formatId &&
                formatId !== "0"
              )
                yield ` [Excel numFmtId=${formatId}${format ? `; format=${format}` : ""}; date system ${dateSystem}]`;
            }
          }
          yield "\n";
          if (columnsTruncated) throw new Truncation("Column limit");
        }
      }
    } else if (extension === ".pptx") {
      const presentationPath = mainPart("ppt/presentation.xml");
      const presentationDir = NodePath.posix.dirname(presentationPath);
      const rels = relations(partRels(presentationPath));
      const [presentation] = children(read(presentationPath));
      const slideList = children(presentation).find((node) => node.name === "sldIdLst");
      const inheritedAttributes = { ...presentation?.attrs, ...slideList?.attrs };
      let index = 0;
      for (const slide of children(slideList).filter((node) => node.name === "sldId")) {
        const target = rels.get(slideRelationshipId(slide, inheritedAttributes))?.Target;
        if (!target) {
          skip(`slide relationship ${index}`);
          continue;
        }
        const name = NodePath.posix.resolve(`/${presentationDir}`, target).slice(1);
        const page = read(name);
        if (["0", "false"].includes(children(page)[0]?.attrs.show ?? "")) continue;
        yield `\n\n## Slide ${++index}\n`;
        yield* paragraphs(page);
        const slideRels = partRels(name);
        if (!has(slideRels)) continue;
        for (const rel of all(read(slideRels), "Relationship")) {
          const target = rel.attrs.Target;
          if (
            !rel.attrs.Type?.endsWith("/notesSlide") ||
            rel.attrs.TargetMode === "External" ||
            !target
          )
            continue;
          const notesPage = withoutNotesPagePlaceholders(
            read(
              target.startsWith("/")
                ? target.slice(1)
                : NodePath.posix.join(NodePath.posix.dirname(name), target),
            ),
          );
          if (!hasCellText(notesPage)) continue;
          yield "Notes:\n";
          yield* paragraphs(notesPage);
        }
      }
    } else if (extension === ".epub") {
      let rootfile = all(read("META-INF/container.xml"), "rootfile").next().value?.attrs[
        "full-path"
      ];
      if (!rootfile) {
        if (!notes.length) skip("EPUB package");
        yield* notes;
        return;
      }
      try {
        const decoded = decodeURIComponent(rootfile);
        if (files.has(decoded)) rootfile = decoded;
      } catch {}
      const packageXml = read(rootfile);
      const items = new Map(
        [...all(packageXml, "item")].map((item) => [item.attrs.id, item.attrs.href]),
      );
      let index = 0;
      for (const item of all(packageXml, "itemref")) {
        yield `\n\n## Chapter ${++index}\n`;
        const href = items.get(item.attrs.idref);
        if (!href) {
          skip(`chapter ${index}`);
          continue;
        }
        let decoded: string;
        try {
          decoded = decodeURIComponent(href.split(/[?#]/, 1)[0]!);
        } catch {
          skip(`chapter ${index}`);
          continue;
        }
        const name = NodePath.posix.normalize(
          NodePath.posix.join(NodePath.posix.dirname(rootfile), decoded),
        );
        const page = read(name);
        yield* paragraphs(page);
      }
    } else throw new Error("Unsupported document");
    yield* notes;
  }
}

export async function extractDocumentText(bytes: Buffer, extension: string): Promise<string> {
  let result = "";
  let remaining = MAX_OUTPUT;
  let cellDepth = 0;
  let started = false;
  let space = false;
  let truncated = false;
  try {
    // Charge raw text before normalization so repeated whitespace also exhausts the budget.
    for await (const part of document(bytes, extension)) {
      if (part === CELL_START) {
        if (cellDepth++ === 0) {
          started = false;
          space = false;
        } else if (started) space = true;
        continue;
      }
      if (part === CELL_END) {
        cellDepth--;
        if (cellDepth > 0 && started) space = true;
        continue;
      }
      if (typeof part !== "string" && started) continue;
      const raw = typeof part === "string" ? part : part.fallback;
      let value = raw.slice(0, remaining).replaceAll("\0", "");
      remaining -= Math.min(raw.length, remaining);
      if (cellDepth) {
        value = value.replaceAll(/\s+/g, " ");
        const trimmed = value.trim();
        if (trimmed) {
          result += (started && (space || value.startsWith(" ")) ? " " : "") + trimmed;
          started = true;
        }
        space = value.endsWith(" ") || (!value && space);
      } else result += value;
      if (remaining === 0) throw new Truncation("Output budget");
    }
  } catch (error) {
    if (!(error instanceof Truncation) || error.message !== "Output budget") throw error;
    truncated = true;
  }
  result = result.replaceAll(/\n(?:[ \t]*\n){2,}/g, "\n\n").trim();
  if (!result && !truncated) throw new Error("No text extracted");
  return truncated ? result.replace(/[\uD800-\uDBFF]$/, "").trimEnd() + TRUNCATED : result;
}
