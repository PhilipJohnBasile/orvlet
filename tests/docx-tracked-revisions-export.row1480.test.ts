// Row 1480 wiring: Desktop Main writes the tracked-revision document to a real file and the
// Office surface exports it under office-exports/ (specs/docx-tracked-revisions-row1480.md,
// "Wiring"). The builder's own round-trips are covered by tests/docx-tracked-revisions.row1480.test.ts.
// Run with: pnpm exec tsx --test tests/docx-tracked-revisions-export.row1480.test.ts
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { writeTrackedRevisionDocxFile } from "../packages/desktop/src/main/docxTrackedRevisionExport.row1480.ts";
import { OfficeAddinMainV153Row761 } from "../packages/desktop/src/main/officeAddinMainV153Row761.ts";

const input = {
  author: "Reviewer",
  date: "2026-10-18T12:00:00.000Z",
  paragraphs: [
    {
      segments: [
        { kind: "keep" as const, text: "The price is " },
        { kind: "delete" as const, text: "ten" },
        { kind: "insert" as const, text: "twelve" },
        { kind: "keep" as const, text: " dollars." },
      ],
      comment: "Confirmed with finance.",
    },
  ],
};

test("Main writes a real .docx file whose readings match accept-all and reject-all", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-docx-export-"));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const outputPath = join(dir, "nested", "draft.docx");
  const result = await writeTrackedRevisionDocxFile(input, outputPath);
  assert.deepEqual(result.acceptAllText, ["The price is twelve dollars."]);
  assert.deepEqual(result.rejectAllText, ["The price is ten dollars."]);
  const bytes = await readFile(outputPath);
  assert.equal(result.bytes, bytes.length);
  assert.equal(bytes.subarray(0, 2).toString("utf8"), "PK");
  assert.equal((await stat(outputPath)).mode & 0o077, 0, "the export is not readable by others");
  await assert.rejects(
    writeTrackedRevisionDocxFile({ ...input, paragraphs: [] }, join(dir, "bad.docx")),
  );
});

test("the Office surface exports under office-exports/ with a sanitized name", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-office-export-"));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const office = new OfficeAddinMainV153Row761({
    userDataDirectory: dir,
    homeDirectory: dir,
    assetDirectory: dir,
    listInstalledApps: async () => [],
    bridge: {
      relay: { windows: () => [], ask: async () => ({ ok: false }) } as never,
      confirmStart: async () => ({ state: "confirmed" }) as never,
    },
    openTask: () => false,
    logger: { warn: () => {} },
  });
  const result = await office.exportTrackedRevisionDocx(input, "../Contract Draft.docx");
  assert.ok(result.ok, result.ok ? "" : result.problem);
  assert.ok(
    result.export.outputPath.startsWith(join(dir, "office-exports")),
    "the export stays inside office-exports/",
  );
  assert.ok(result.export.outputPath.endsWith(".docx"));
  assert.deepEqual(result.export.acceptAllText, ["The price is twelve dollars."]);
  const bytes = await readFile(result.export.outputPath);
  assert.equal(bytes.subarray(0, 2).toString("utf8"), "PK");
});
