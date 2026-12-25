// Row 1480 producer (specs/wave5-services-rows1515-1480-1526.md): the agent emits
// CreateDocument input.trackedRevisions — the contracts schema accepts schema-valid
// revision data (and refuses invalid data), the model-facing JSON schema offers the
// field, and the handler writes a .docx that itself carries w:ins/w:del. The writer's
// python-docx/LibreOffice round-trips stay in tests/docx-tracked-revisions.row1480.test.ts.
// Run with: pnpm exec tsx --test tests/docx-tracked-revisions-producer.row1480.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  CreateDocumentInputJsonSchema,
  CreateDocumentInputSchema,
} from "../apps/orvlet-cli/packages/contracts/src/tools/create-document.ts";
import { buildDocument, CreateDocumentInputError } from "../apps/orvlet-cli/packages/core/src/tool/handlers/create-document.ts";

const trackedRevisions = {
  author: "Orvlet",
  date: "2026-10-18T12:00:00.000Z",
  paragraphs: [
    {
      segments: [
        { kind: "keep", text: "The launch slips to " },
        { kind: "delete", text: "Friday" },
        { kind: "insert", text: "Monday" },
        { kind: "keep", text: "." },
      ],
      comment: "Confirmed with the venue.",
    },
  ],
} as const;

test("row 1480: CreateDocument input carries schema-valid trackedRevisions and refuses invalid data", () => {
  const parsed = CreateDocumentInputSchema.parse({ file_path: "draft.docx", trackedRevisions });
  assert.deepEqual(parsed.trackedRevisions, trackedRevisions);
  // The schema-valid gate: malformed revision data never reaches the handler.
  assert.equal(CreateDocumentInputSchema.safeParse({ file_path: "draft.docx", trackedRevisions: { author: "" } }).success, false);
  assert.equal(
    CreateDocumentInputSchema.safeParse({
      file_path: "draft.docx",
      trackedRevisions: { ...trackedRevisions, paragraphs: [{ segments: [{ kind: "insert", text: "x", boldFix: true }] }] },
    }).success,
    false,
    "a formatting fix on inserted text is refused",
  );
  // The model-facing JSON schema actually offers the field (the producer surface).
  const properties = (CreateDocumentInputJsonSchema as { properties?: Record<string, unknown> }).properties ?? {};
  assert.ok("trackedRevisions" in properties, `JSON schema properties: ${Object.keys(properties).join(", ")}`);
});

test("row 1480: the handler writes the tracked-revision docx from trackedRevisions without content", () => {
  const built = buildDocument(CreateDocumentInputSchema.parse({ file_path: "draft.docx", trackedRevisions }), "2026-10-18T12:00:00.000Z");
  assert.equal(built.format, "docx");
  // The writer stores ZIP entries uncompressed, so the revision markup is readable in the bytes.
  const bytes = built.bytes.toString("latin1");
  assert.match(bytes, /<w:ins /u);
  assert.match(bytes, /<w:del /u);
  assert.match(bytes, /Monday/u);
  assert.match(bytes, /Confirmed with the venue\./u);
});

test("row 1480: trackedRevisions is refused for non-docx formats and content documents are unchanged", () => {
  assert.throws(
    () => buildDocument(CreateDocumentInputSchema.parse({ file_path: "draft.pdf", content: "# Hi", trackedRevisions }), "2026-10-18T12:00:00.000Z"),
    CreateDocumentInputError,
  );
  const plain = buildDocument(CreateDocumentInputSchema.parse({ file_path: "plain.docx", content: "# Title\n\nBody." }), "2026-10-18T12:00:00.000Z");
  assert.equal(plain.format, "docx");
  assert.ok(!plain.bytes.toString("latin1").includes("<w:ins "), "a plain content document carries no tracked insertions");
});
