// Run with: pnpm exec tsx --test tests/docx-tracked-revisions.row1480.test.ts
// Row 1480 (specs/docx-tracked-revisions-row1480.md): the local tracked-revision DOCX writer,
// verified by independent readers (Python zipfile/XML, python-docx when installed, LibreOffice
// headless re-save when present). A missing optional reader is a skip, never a pass.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  acceptAllText,
  buildTrackedRevisionDocx,
  rejectAllText,
  trackedRevisionInputSchema,
  type TrackedRevisionInput,
} from "../packages/shared/src/docx-tracked-revisions.ts";

const input: TrackedRevisionInput = {
  author: "Reviewer One",
  date: "2026-10-18T09:30:00.000Z",
  paragraphs: [
    {
      segments: [
        { kind: "keep", text: "The quick " },
        { kind: "delete", text: "brown" },
        { kind: "insert", text: "red & swift" },
        { kind: "keep", text: " fox jumps." },
      ],
      comment: "Tightened the opening image.",
    },
    {
      segments: [
        { kind: "keep", text: "Second paragraph stays, " },
        { kind: "keep", text: "now bold here", boldFix: true },
        { kind: "keep", text: "." },
      ],
    },
  ],
};

test("accept-all is the intended final text and reject-all is the source", () => {
  assert.deepEqual(acceptAllText(input.paragraphs), [
    "The quick red & swift fox jumps.",
    "Second paragraph stays, now bold here.",
  ]);
  assert.deepEqual(rejectAllText(input.paragraphs), [
    "The quick brown fox jumps.",
    "Second paragraph stays, now bold here.",
  ]);
});

test("invalid input is refused before any bytes are produced", () => {
  assert.equal(trackedRevisionInputSchema.safeParse({ ...input, author: " " }).success, false);
  assert.throws(() => buildTrackedRevisionDocx({ ...input, date: "not-a-date" } as TrackedRevisionInput));
  assert.equal(
    trackedRevisionInputSchema.safeParse({
      ...input,
      paragraphs: [{ segments: [{ kind: "insert", text: "x", boldFix: true }] }],
    }).success,
    false,
    "a formatting fix on inserted text is refused",
  );
});

const PYTHON_READER = `
import json, sys, zipfile
import xml.etree.ElementTree as ET
W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
z = zipfile.ZipFile(sys.argv[1])
names = sorted(z.namelist())
doc = ET.fromstring(z.read("word/document.xml"))
def runs_text(el, accept):
    out = []
    for child in el:
        if child.tag == W + "ins":
            if accept: out.append("".join(t.text or "" for t in child.iter(W + "t")))
        elif child.tag == W + "del":
            if not accept: out.append("".join(t.text or "" for t in child.iter(W + "delText")))
        elif child.tag == W + "r":
            out.append("".join(t.text or "" for t in child.iter(W + "t")))
    return "".join(out)
paras = doc.iter(W + "p")
accept = [runs_text(p, True) for p in doc.iter(W + "p")]
reject = [runs_text(p, False) for p in doc.iter(W + "p")]
ins = [(e.get(W + "author"), e.get(W + "date")) for e in doc.iter(W + "ins")]
dele = [(e.get(W + "author"), e.get(W + "date")) for e in doc.iter(W + "del")]
rpr = [(e.get(W + "author"), e.get(W + "date")) for e in doc.iter(W + "rPrChange")]
comments = []
if "word/comments.xml" in names:
    root = ET.fromstring(z.read("word/comments.xml"))
    comments = [(c.get(W + "author"), "".join(t.text or "" for t in c.iter(W + "t"))) for c in root.iter(W + "comment")]
docx_lib = None
try:
    import docx
    d = docx.Document(sys.argv[1])
    docx_lib = [p.text for p in d.paragraphs]
except ImportError:
    docx_lib = None
print(json.dumps({"names": names, "accept": accept, "reject": reject, "ins": ins, "del": dele, "rPrChange": rpr, "comments": comments, "pythonDocx": docx_lib}))
`;

test("an independent Python reader round-trips revisions, comment, author and date", () => {
  const dir = mkdtempSync(join(tmpdir(), "orvlet-docx1480-"));
  const path = join(dir, "tracked.docx");
  writeFileSync(path, buildTrackedRevisionDocx(input));
  const out = execFileSync("python3", ["-c", PYTHON_READER, path], { encoding: "utf8" });
  const read = JSON.parse(out) as {
    names: string[];
    accept: string[];
    reject: string[];
    ins: [string, string][];
    del: [string, string][];
    rPrChange: [string, string][];
    comments: [string, string][];
    pythonDocx: string[] | null;
  };
  assert.ok(read.names.includes("word/comments.xml"));
  assert.deepEqual(read.accept, acceptAllText(input.paragraphs));
  assert.deepEqual(read.reject, rejectAllText(input.paragraphs));
  assert.deepEqual(read.ins, [["Reviewer One", "2026-10-18T09:30:00.000Z"]]);
  assert.deepEqual(read.del, [["Reviewer One", "2026-10-18T09:30:00.000Z"]]);
  assert.deepEqual(read.rPrChange, [["Reviewer One", "2026-10-18T09:30:00.000Z"]]);
  assert.deepEqual(read.comments, [["Reviewer One", "Tightened the opening image."]]);
  if (read.pythonDocx === null) {
    console.log("python-docx not installed: stdlib zipfile/XML reader used; python-docx leg skipped, not passed");
  } else {
    assert.ok(read.pythonDocx.length >= 2, "python-docx opens the generated file");
  }
});

test("LibreOffice headless opens the file and a re-save keeps the revisions", (t) => {
  let soffice = "soffice";
  try {
    execFileSync("which", [soffice], { encoding: "utf8" });
  } catch {
    t.skip("soffice (LibreOffice) not installed; re-save leg skipped, not passed");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "orvlet-docx1480-lo-"));
  const path = join(dir, "tracked.docx");
  writeFileSync(path, buildTrackedRevisionDocx(input));
  execFileSync(soffice, ["--headless", "--convert-to", "docx", "--outdir", join(dir, "out"), path], {
    encoding: "utf8",
    timeout: 120_000,
  });
  const resaved = readFileSync(join(dir, "out", "tracked.docx"));
  const probe = join(dir, "probe.py");
  writeFileSync(
    probe,
    `import sys, zipfile\nz = zipfile.ZipFile(sys.argv[1])\nxml = z.read("word/document.xml").decode("utf-8")\nprint("INS" if "<w:ins" in xml else "NOINS", "DEL" if "<w:del" in xml else "NODEL")\n`,
  );
  const probePath = join(dir, "resaved.docx");
  writeFileSync(probePath, resaved);
  const verdict = execFileSync("python3", [probe, probePath], { encoding: "utf8" }).trim();
  assert.equal(verdict, "INS DEL", `LibreOffice re-save must keep w:ins and w:del (got ${verdict})`);
});
