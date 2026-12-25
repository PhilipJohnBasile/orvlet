// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/texPreviewState.row1792.test.ts
// Row 1792 (specs/file-editor.md, "Live TeX preview"): the preview keeps the last good PDF, and never
// the draft, when a recompile fails; a newer compile replaces it.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { TexCompileResult } from "@orvlet/shared";
import { isTexFileName } from "@orvlet/shared";
import { INITIAL_TEX_PREVIEW, decodePdfBase64, reduceTexPreview, type TexPreviewState } from "../src/file-editor/texPreviewState.js";
import { texPreviewStatusText } from "../src/file-editor/TexPdfPane.js";

const ok = (marker: string): { result: TexCompileResult; pdf: Uint8Array } => ({
  result: { status: "ok", engine: "pdflatex", pdfBase64: Buffer.from(marker).toString("base64"), pdfBytes: marker.length, warnings: [], durationMs: 1200 },
  pdf: new TextEncoder().encode(marker),
});
const failed: TexCompileResult = {
  status: "failed",
  engine: "pdflatex",
  diagnostics: [{ severity: "error", message: "Undefined control sequence.", line: 4 }],
  logTail: "! Undefined control sequence.",
  durationMs: 300,
};

test("a good compile shows the PDF; a failing recompile keeps it and says so", () => {
  let state: TexPreviewState = reduceTexPreview(INITIAL_TEX_PREVIEW, { type: "started" });
  assert.equal(state.status, "compiling");
  assert.equal(texPreviewStatusText(state), "Compiling…");
  const good = ok("%PDF good");
  state = reduceTexPreview(state, { type: "result", text: "v1", result: good.result, pdf: good.pdf });
  assert.equal(state.status, "ok");
  assert.equal(new TextDecoder().decode(state.pdf!), "%PDF good");
  assert.equal(state.pdfText, "v1");
  assert.match(texPreviewStatusText(state), /PDF up to date \(pdflatex in 1\.2 s\)/);

  state = reduceTexPreview(state, { type: "started" });
  assert.equal(state.stale, true);
  assert.equal(texPreviewStatusText(state), "Recompiling… showing the last good PDF");
  state = reduceTexPreview(state, { type: "result", text: "v2 broken", result: failed });
  assert.equal(state.status, "failed");
  assert.equal(new TextDecoder().decode(state.pdf!), "%PDF good", "the last good PDF stays");
  assert.equal(state.pdfText, "v1", "it is still the PDF of the last good text");
  assert.equal(state.stale, true);
  assert.deepEqual(state.diagnostics, failed.status === "failed" ? failed.diagnostics : []);
  assert.equal(texPreviewStatusText(state), "Compile failed. Showing the last good PDF; your edits are kept.");

  const better = ok("%PDF better");
  state = reduceTexPreview(state, { type: "result", text: "v3", result: better.result, pdf: better.pdf });
  assert.equal(new TextDecoder().decode(state.pdf!), "%PDF better");
  assert.equal(state.stale, false);
  assert.deepEqual(state.diagnostics, []);
});

test("no engine, timeout, refusal and request errors keep the last PDF too; cancelled changes nothing", () => {
  const good = ok("%PDF good");
  const base = reduceTexPreview(INITIAL_TEX_PREVIEW, { type: "result", text: "v1", result: good.result, pdf: good.pdf });
  for (const result of [
    { status: "no-engine", message: "No TeX engine was found." } as const,
    { status: "timed-out", engine: "pdflatex", message: "Too slow" } as const,
    { status: "refused", message: "Only .tex files" } as const,
  ]) {
    const next = reduceTexPreview(base, { type: "result", text: "v2", result });
    assert.equal(new TextDecoder().decode(next.pdf!), "%PDF good", result.status);
    assert.equal(next.stale, true);
  }
  assert.equal(reduceTexPreview(base, { type: "result", text: "v2", result: { status: "cancelled" } }), base);
  assert.equal(reduceTexPreview(base, { type: "error", message: "boom" }).pdf, base.pdf);
  const none = reduceTexPreview(INITIAL_TEX_PREVIEW, { type: "result", text: "v1", result: { status: "no-engine", message: "No TeX engine was found." } });
  assert.equal(none.pdf, null);
  assert.equal(texPreviewStatusText(none), "No TeX engine installed");
});

test("base64 PDFs decode byte for byte and only .tex names get the preview", () => {
  const bytes = Uint8Array.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0x80]);
  assert.deepEqual([...decodePdfBase64(Buffer.from(bytes).toString("base64"))], [...bytes]);
  assert.equal(isTexFileName("paper.tex"), true);
  assert.equal(isTexFileName("Paper.TEX"), true);
  assert.equal(isTexFileName("paper.tex.bak"), false);
  assert.equal(isTexFileName("paper.latex"), false);
});

test("the editor shows the PDF pane beside the source and the Host compiles through the file service", () => {
  const editor = readFileSync(new URL("../src/file-editor/FileEditor.tsx", import.meta.url), "utf8");
  assert.match(editor, /isTex && texPreviewOpen \? <TexPdfPane state=\{texPreview\.state\}/);
  assert.match(editor, /data-testid="file-editor-tex-preview-toggle"/);
  const hook = readFileSync(new URL("../src/file-editor/useTexLivePreview.ts", import.meta.url), "utf8");
  assert.match(hook, /current\.fileService\s*\.compileWorkspaceTex\(/);
  assert.match(hook, /content: compiledText/);
  const service = readFileSync(new URL("../../services/src/file/fileService.ts", import.meta.url), "utf8");
  assert.match(service, /compileWorkspaceTex: texCompiler\.compile/);
});
