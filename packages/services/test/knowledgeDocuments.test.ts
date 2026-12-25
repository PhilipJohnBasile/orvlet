// specs/knowledge-collections.md, "What is indexed": Word, Excel and PowerPoint documents and images
// (text recognized by the bundled helper with Vision on this Mac) in knowledge collections.
// Run with: pnpm exec tsx --test packages/services/test/knowledgeDocuments.test.ts
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { crc32 } from "node:zlib";
import { formatKnowledgeLocation } from "@orvlet/shared";
import { SKIP_IMAGE_UNAVAILABLE } from "../src/knowledge/knowledgeIndexer.js";
import { createHelperPdfExtractor, type KnowledgePdfExtractor } from "../src/knowledge/knowledgePdf.js";
import { createKnowledgeService } from "../src/knowledge/knowledgeService.js";
import { createKnowledgeStore } from "../src/knowledge/knowledgeStore.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const builtHelper = join(repoRoot, "packages/desktop/resources/pdf-text/orvlet-pdf-text");

async function tempDir(t: test.TestContext, prefix: string): Promise<string> {
  const dir = await mkdtemp(join(process.env.ORVLET_TEST_TMP_DIR ?? tmpdir(), `orvlet-kd-${prefix}-`));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** A stored (uncompressed) ZIP archive, enough for Office Open XML parts. */
function buildZip(entries: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(entries)) {
    const data = Buffer.from(text, "utf8");
    const nameBytes = Buffer.from(name, "utf8");
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    locals.push(local, nameBytes, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(entries).length, 8);
  end.writeUInt16LE(Object.keys(entries).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

function paragraph(text: string, style?: string): string {
  return `<w:p>${style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ""}<w:r><w:t>${text}</w:t></w:r></w:p>`;
}

function buildDocx(body: string): Buffer {
  return buildZip({
    "[Content_Types].xml": '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
    "word/document.xml": `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`,
  });
}

/** A one-page PDF with a Helvetica text layer (converted to an image for the OCR test). */
function buildPdf(lines: string[]): Buffer {
  const operations = lines.map((line, index) => `BT /F1 28 Tf 72 ${700 - index * 40} Td (${line}) Tj ET`).join("\n");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${Buffer.byteLength(operations)} >>\nstream\n${operations}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((body, index) => {
    offsets.push(Buffer.byteLength(out));
    out += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((value) => `${String(value).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

async function createService(t: test.TestContext, extractor?: KnowledgePdfExtractor) {
  const data = await tempDir(t, "data");
  const service = createKnowledgeService({
    store: createKnowledgeStore(join(data, "knowledge")),
    credentials: { load: async () => null, save: async () => {}, delete: async () => {} },
    fetch: (async () => {
      throw new Error("no network in tests");
    }) as typeof fetch,
    resolvePdfExtractor: async () => extractor,
  });
  t.after(() => service.disposeAll());
  return service;
}

test("Word documents are indexed with headings and readable through knowledge:// (Excel and PowerPoint share the extractor)", async (t) => {
  const root = await tempDir(t, "office");
  await writeFile(
    join(root, "handbook.docx"),
    buildDocx(
      paragraph("Travel policy", "Heading1") +
        paragraph("Economy class is booked for flights shorter than six hours.") +
        paragraph("Expenses", "Heading2") +
        paragraph("Receipts are submitted within thirty days."),
    ),
  );
  await writeFile(join(root, "legacy.doc"), "not indexed");
  const service = await createService(t);
  const created = await service.createCollection({ workspace: null, name: "Handbook", description: "", scope: "global" });
  await service.addSources({ id: created.id, paths: [root] });
  await service.whenIdle();
  const view = (await service.listCollections({ workspace: null })).collections[0]!;
  assert.equal(view.stats.files, 1, JSON.stringify(view));
  const response = await service.search({ workspace: null, query: "receipts thirty days" });
  const top = response.results[0]!;
  assert.equal(top.path, join(root, "handbook.docx"));
  assert.equal(top.heading, "Travel policy", "a short document is one passage named by its first heading");
  assert.match(top.text, /Receipts are submitted within thirty days\./u);
  const inspection = await service.inspect({ workspace: null, collectionId: created.id, offset: 0, limit: 20 });
  assert.equal(inspection.status, "files");
  assert.equal(inspection.status === "files" ? inspection.files[0]!.kind : undefined, "office");
  const document = await service.readDocumentForAgent({ workspace: { workspacePath: root }, collection: "Handbook", path: "handbook.docx" });
  assert.match(document.text, /^# Travel policy\n\nEconomy class/u);
});

test("images are skipped with a reason without the helper", async (t) => {
  const root = await tempDir(t, "image-missing");
  await writeFile(join(root, "scan.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const service = await createService(t);
  const created = await service.createCollection({ workspace: null, name: "Scans", description: "", scope: "global" });
  await service.addSources({ id: created.id, paths: [root] });
  await service.whenIdle();
  const view = (await service.listCollections({ workspace: null })).collections[0]!;
  assert.deepEqual(view.skipped.map((entry) => entry.reason), [SKIP_IMAGE_UNAVAILABLE]);
});

test("a scanned image is recognized on this Mac by the built helper and cited", async (t) => {
  try {
    await access(builtHelper, constants.X_OK);
    await access("/usr/bin/sips", constants.X_OK);
  } catch {
    t.skip("orvlet-pdf-text is not built (pnpm --dir packages/desktop prepare:pdf-text) or sips is missing");
    return;
  }
  const root = await tempDir(t, "image");
  const pdf = join(root, "..", `${root.split("/").at(-1)}-source.pdf`);
  t.after(() => rm(pdf, { force: true }));
  await writeFile(pdf, buildPdf(["Quarterly inventory report", "Warehouse Tacoma holds 4200 pallets"]));
  // sips renders the PDF page to a PNG, which has no text layer: only OCR can read it.
  await promisify(execFile)("/usr/bin/sips", ["-s", "format", "png", pdf, "--out", join(root, "scan.png")]);
  const service = await createService(t, createHelperPdfExtractor(builtHelper));
  const created = await service.createCollection({ workspace: null, name: "Scans", description: "", scope: "global" });
  await service.addSources({ id: created.id, paths: [root] });
  await service.whenIdle();
  const view = (await service.listCollections({ workspace: null })).collections[0]!;
  assert.equal(view.stats.files, 1, JSON.stringify(view));
  assert.equal(view.stats.ocrPages, 1);
  const response = await service.search({ workspace: null, query: "warehouse pallets" });
  const top = response.results[0]!;
  assert.equal(top.path, join(root, "scan.png"));
  assert.match(top.text, /Tacoma/u);
  assert.match(formatKnowledgeLocation(top), /^lines? /u);
});
