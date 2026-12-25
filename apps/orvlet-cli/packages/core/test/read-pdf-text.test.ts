// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/read-pdf-text.test.ts
// Read PDF text (specs/document-reading.md, "PDF text"): a model without PDF input gets extracted
// text in reading order with page markers, never the PDF bytes. The bundled helper is replaced by a
// tiny executable here; the real helper is proven in the row 2590 real-app fixture.
import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PDF_TEXT_HELPER_PATH_ENV } from "@orvlet/shared";
import {
  extractPdfText,
  formatPdfTextForModel,
  readPdfTextForModel,
} from "../src/tool/handlers/read-pdf-text.ts";

const helperOutput = {
  ok: true,
  pageCount: 2,
  pages: [
    { page: 1, text: "Name:  Ada\nTotal:  10.00", method: "text" },
    { page: 2, text: "Signature:  Ada", method: "text" },
  ],
};

async function withFakeHelper(
  body: (helper: string) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-pdf-text-"));
  const helper = join(directory, "orvlet-pdf-text");
  await writeFile(helper, "#!/bin/sh\ncat <<'JSON'\n" + JSON.stringify(helperOutput) + "\nJSON\n");
  await chmod(helper, 0o755);
  const previous = process.env[PDF_TEXT_HELPER_PATH_ENV];
  process.env[PDF_TEXT_HELPER_PATH_ENV] = helper;
  try {
    await body(helper);
  } finally {
    if (previous === undefined) delete process.env[PDF_TEXT_HELPER_PATH_ENV];
    else process.env[PDF_TEXT_HELPER_PATH_ENV] = previous;
    await rm(directory, { recursive: true, force: true });
  }
}

test("PDF text: every page has a marker and pages stay in order", async () => {
  const formatted = formatPdfTextForModel(helperOutput);
  assert.equal(
    formatted,
    "--- Page 1 ---\nName:  Ada\nTotal:  10.00\n\n--- Page 2 ---\nSignature:  Ada",
  );
  const first = formatted.indexOf("--- Page 1 ---");
  const second = formatted.indexOf("--- Page 2 ---");
  assert.ok(first >= 0 && second > first, "page markers in page order");
});

test("PDF text: a text-only read returns text, not PDF bytes", async () => {
  await withFakeHelper(async () => {
    const output = await readPdfTextForModel({
      filePath: "/tmp/form.pdf",
      signal: new AbortController().signal,
    });
    assert.equal(output.type, "text");
    assert.match(output.content, /^--- Page 1 ---/u);
    assert.match(output.content, /Name:  Ada/u);
    assert.match(output.content, /--- Page 2 ---/u);
    assert.equal(output.totalLines, output.content.split("\n").length);
    assert.equal(output.startLine, 1);
  });
});

test("PDF text: an empty page keeps its marker", async () => {
  const formatted = formatPdfTextForModel({
    pageCount: 2,
    pages: [
      { page: 1, text: "", method: "empty" },
      { page: 2, text: "Second", method: "text" },
    ],
  });
  assert.match(formatted, /--- Page 1 ---\n\n--- Page 2 ---/u);
});

test("PDF text: a failed helper is an error, never raw bytes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-pdf-text-"));
  const helper = join(directory, "orvlet-pdf-text");
  await writeFile(helper, "#!/bin/sh\necho '{\"ok\":false,\"code\":\"locked\",\"message\":\"Password\"}'\n");
  await chmod(helper, 0o755);
  try {
    await assert.rejects(
      extractPdfText(helper, "/tmp/locked.pdf", new AbortController().signal),
      /PDF text extraction returned no text/u,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
