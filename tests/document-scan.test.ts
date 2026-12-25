// Run with: pnpm exec tsx --test tests/document-scan.test.ts
// Scan document images to a searchable PDF (specs/document-scan-pdf.md): Main's module with fake native
// panels and thumbnails but the real bundled helper (Vision text recognition, Core Graphics PDF
// writing, PDFKit read-back), the real process runner and real files. Three synthetic "scanned" pages
// are drawn on this Mac by tests/fixtures/document-scan/make-pages.swift. Nothing leaves this computer.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
  DOCUMENT_SCAN_NO_CROP,
  documentScanCameraCaptureRequestSchema,
  documentScanCameraListResultSchema,
  documentScanCropSchema,
  documentScanInsetFromPercent,
  documentScanRunRequestSchema,
  documentScanRunResultSchema,
  searchDocumentScanPages,
  turnDocumentScanPage,
  type DocumentScanChosenPage,
  type DocumentScanProgress,
} from "../packages/shared/src/document-scan.ts";
import { createDocumentScan, type DocumentScanPorts } from "../packages/desktop/src/main/documentScan.ts";
import { runDocumentScanHelper } from "../packages/desktop/src/main/documentScanHelperProcess.ts";

const run = promisify(execFile);
const repoRoot = new URL("..", import.meta.url).pathname;
const helper = join(repoRoot, "packages/desktop/resources/pdf-text/orvlet-pdf-text");
const generator = join(repoRoot, "tests/fixtures/document-scan/make-pages.swift");
const canRun =
  process.platform === "darwin" &&
  (await stat(helper).then(() => true, () => false)) &&
  (await run("/usr/bin/xcrun", ["-f", "swiftc"]).then(() => true, () => false));

test("pure parts: rotation, crop clamp, schemas and search", () => {
  assert.equal(turnDocumentScanPage(0, 1), 90);
  assert.equal(turnDocumentScanPage(270, 1), 0);
  assert.equal(turnDocumentScanPage(0, -1), 270);
  assert.equal(documentScanInsetFromPercent(30), 0.3);
  assert.equal(documentScanInsetFromPercent(90), 0.45);
  assert.equal(documentScanInsetFromPercent(-5), 0);
  assert.equal(documentScanInsetFromPercent(Number.NaN), 0);
  assert.equal(documentScanCropSchema.safeParse({ top: 0.5, right: 0, bottom: 0, left: 0 }).success, false);
  assert.equal(
    documentScanRunRequestSchema.safeParse({ jobId: "job12345", pages: [{ pageId: "page1234", rotation: 45, crop: DOCUMENT_SCAN_NO_CROP }] }).success,
    false,
  );
  assert.equal(documentScanRunRequestSchema.safeParse({ jobId: "job12345", pages: [] }).success, false);
  const pages = [
    { page: 1, text: "ALPHA FIRST PAGE\nInvoice number 1001" },
    { page: 2, text: "BETA SECOND PAGE\nPayment due 2002" },
    { page: 3, text: "Résumé page" },
  ];
  assert.deepEqual(searchDocumentScanPages(pages, "page"), [1, 2, 3]);
  assert.deepEqual(searchDocumentScanPages(pages, "payment DUE"), [2]);
  assert.deepEqual(searchDocumentScanPages(pages, "resume"), [3]);
  assert.deepEqual(searchDocumentScanPages(pages, "   "), []);
});

test("camera and deskew IPC contracts reject malformed values", () => {
  const capture = { deviceId: "continuity-camera", keepPageIds: ["page1234"] };
  assert.deepEqual(documentScanCameraCaptureRequestSchema.parse(capture), capture);
  assert.equal(documentScanCameraCaptureRequestSchema.safeParse({ ...capture, output: "/tmp/photo.jpg" }).success, false);
  assert.equal(documentScanCameraCaptureRequestSchema.safeParse({ ...capture, deviceId: " " }).success, false);
  assert.equal(documentScanCameraListResultSchema.safeParse({ ok: true, authorizationStatus: "invalid", cameras: [] }).success, false);
  const run = { jobId: "job12345", pages: [{ pageId: "page1234", rotation: 0, crop: DOCUMENT_SCAN_NO_CROP }] };
  assert.equal(documentScanRunRequestSchema.safeParse({ ...run, autoDeskew: true }).success, true);
  assert.equal(documentScanRunRequestSchema.safeParse({ ...run, autoDeskew: "true" }).success, false);
});

test("the scan UI has no implicit intake: no camera, clipboard, drop or file reading of its own", async () => {
  const sources = await Promise.all(
    ["useDocumentScan.ts", "DocumentScanDialog.tsx"].map((name) => readFile(join(repoRoot, "packages/ui/src/document-scan", name), "utf8")),
  );
  for (const source of sources) {
    assert.doesNotMatch(source, /getUserMedia|mediaDevices|navigator\.clipboard|readClipboard|onDrop|onPaste|dataTransfer|FileReader|showOpenFilePicker|selectFiles|selectFile\b/u);
  }
  // Main opens a panel only inside `choose`.
  const main = await readFile(join(repoRoot, "packages/desktop/src/main/documentScan.ts"), "utf8");
  assert.equal(main.match(/ports\.pickImages\(/gu)?.length, 1);
});

interface Harness {
  scan: ReturnType<typeof createDocumentScan>;
  calls: { pick: number; save: number; helperRuns: number };
  root: string;
  pages: string;
  pickResult: string[];
  savePath: string | null;
  helperPath: string;
}

async function harness(work: string, helperPath = helper): Promise<Harness> {
  const root = join(work, "scan-root");
  const state: Harness = {
    scan: undefined as never,
    calls: { pick: 0, save: 0, helperRuns: 0 },
    root,
    pages: join(work, "pages"),
    pickResult: [],
    savePath: null,
    helperPath,
  };
  let next = 0;
  const ports: DocumentScanPorts = {
    pickImages: async () => {
      state.calls.pick += 1;
      return state.pickResult;
    },
    pickSavePath: async () => {
      state.calls.save += 1;
      return state.savePath;
    },
    stat: async (path) => {
      const info = await stat(path);
      return { isFile: info.isFile(), size: info.size };
    },
    // Electron's nativeImage does this in the app; here only a readable file is required.
    thumbnail: async (path) => {
      await readFile(path);
      return { dataUrl: "data:image/jpeg;base64,AAAA", width: 100, height: 130 };
    },
    helperPath: async () => state.helperPath,
    createJobFolder: async () => {
      await mkdir(root, { recursive: true, mode: 0o700 });
      return mkdtemp(join(root, "job-"));
    },
    writeFile: (path, contents) => writeFile(path, contents, { encoding: "utf8", mode: 0o600 }),
    readFile: async (path) => new Uint8Array(await readFile(path)),
    fileSize: async (path) => (await stat(path)).size,
    copyFile: (from, to) => copyFile(from, to),
    removeFolder: (path) => rm(path, { recursive: true, force: true }).catch(() => {}),
    runHelper: (path, args, options) => {
      state.calls.helperRuns += 1;
      return runDocumentScanHelper(path, args, options);
    },
    newId: () => `id-${String(++next).padStart(8, "0")}`,
  };
  state.scan = createDocumentScan(ports);
  return state;
}

async function jobFolders(root: string): Promise<string[]> {
  return (await readdir(root).catch(() => [] as string[])).filter((name) => name.startsWith("job-"));
}

async function wrapper(work: string, name: string, extra: string): Promise<string> {
  const path = join(work, name);
  await writeFile(path, `#!/bin/sh\nexec "${helper}" "$@" ${extra}\n`);
  await chmod(path, 0o755);
  return path;
}

test("three scanned images: explicit choice, reorder/rotate/crop, OCR, searchable PDF, failure, cancel and cleanup", { skip: !canRun && "needs macOS, swiftc and the built orvlet-pdf-text helper (pnpm --dir packages/desktop prepare:pdf-text)" }, async () => {
  const work = await mkdtemp(join(tmpdir(), "orvlet-document-scan-test-"));
  try {
    const h = await harness(work);
    await mkdir(h.pages);
    await run("/usr/bin/xcrun", ["swiftc", "-O", generator, "-o", join(work, "make-pages")], { timeout: 300_000 });
    await run(join(work, "make-pages"), [h.pages], { timeout: 60_000 });
    await writeFile(join(h.pages, "notes.txt"), "not an image");

    // No implicit intake: creating the module reads nothing and opens no panel.
    assert.deepEqual(h.calls, { pick: 0, save: 0, helperRuns: 0 });
    assert.deepEqual(await jobFolders(h.root), []);

    // The user picks the files out of order (c, a, b) plus two that are refused.
    h.pickResult = ["scan-c.png", "scan-a.png", "scan-b.png", "notes.txt", "gone.png"].map((name) => join(h.pages, name));
    const chosen = await h.scan.choose(1, { keepPageIds: [] });
    assert.equal(h.calls.pick, 1);
    assert.ok(chosen.ok);
    assert.deepEqual(chosen.pages.map((page) => page.name), ["scan-c.png", "scan-a.png", "scan-b.png"]);
    assert.equal(chosen.refused.length, 2);
    assert.match(chosen.refused.join("\n"), /notes\.txt: not a supported image type/u);
    assert.match(chosen.refused.join("\n"), /gone\.png: not a readable file/u);
    for (const page of chosen.pages) assert.equal(JSON.stringify(page).includes(h.pages), false, "no path reaches the renderer");
    const byName = Object.fromEntries(chosen.pages.map((page: DocumentScanChosenPage) => [page.name, page.pageId]));

    // Reordered a, b, c; b turned right; c cropped 30 % from the right (its dark scanner margin).
    const request = {
      jobId: "job-accept-1",
      pages: [
        { pageId: byName["scan-a.png"], rotation: 0, crop: DOCUMENT_SCAN_NO_CROP },
        { pageId: byName["scan-b.png"], rotation: 90, crop: DOCUMENT_SCAN_NO_CROP },
        { pageId: byName["scan-c.png"], rotation: 0, crop: { top: 0, right: 0.3, bottom: 0, left: 0 } },
      ],
    };
    const progress: DocumentScanProgress[] = [];
    const result = await h.scan.run(1, request, (event) => progress.push(event));
    assert.ok(documentScanRunResultSchema.safeParse(result).success);
    assert.ok(result.ok, JSON.stringify(result));
    assert.deepEqual(progress.map((event) => event.done), [1, 2, 3]);
    assert.deepEqual(result.pages.map((page) => page.pageId), request.pages.map((page) => page.pageId));
    assert.match(result.pages[0]!.text, /ALPHA FIRST PAGE[\s\S]*Invoice number 1001/u);
    assert.match(result.pages[1]!.text, /BETA SECOND PAGE[\s\S]*Payment due 2002/u);
    assert.match(result.pages[2]!.text, /GAMMA THIRD PAGE[\s\S]*Closing balance 3003/u);
    assert.equal(result.pages[2]!.text.includes("MARGINJUNK"), false, "the crop removed the margin");
    // The sideways page is portrait after the turn; the cropped page is narrower, so taller at 612 pt.
    assert.equal(result.pages[1]!.width, 612);
    assert.ok(result.pages[1]!.height > 612, `page 2 is portrait (${result.pages[1]!.height})`);
    assert.ok(result.pages[2]!.height > result.pages[0]!.height);
    for (const page of result.pages) assert.match(page.preview, /^data:image\/jpeg;base64,\/9j\//u);
    assert.deepEqual(searchDocumentScanPages(result.pages, "payment due"), [2]);
    assert.deepEqual(searchDocumentScanPages(result.pages, "page"), [1, 2, 3]);
    assert.equal((await jobFolders(h.root)).length, 1, "the result waits in one job folder");

    // Another window can neither save this result nor run this window's pages.
    assert.deepEqual(await h.scan.save(2, result.resultId), { ok: false, message: "This PDF is no longer available; create it again." });
    const foreign = await h.scan.run(2, { ...request, jobId: "job-foreign" }, () => {});
    assert.equal(foreign.ok, false);
    assert.equal(h.calls.save, 0);

    // Save: the native panel's file is the PDF; the job folder is gone afterwards.
    h.savePath = join(work, "Scanned document.pdf");
    assert.deepEqual(await h.scan.save(1, result.resultId), { ok: true, fileName: "Scanned document.pdf" });
    assert.deepEqual(await jobFolders(h.root), []);
    const saved = JSON.parse((await run(helper, [h.savePath, "--no-ocr"], { timeout: 60_000 })).stdout.trim()) as {
      pages: Array<{ page: number; text: string; method: string }>;
    };
    assert.deepEqual(saved.pages.map((page) => page.method), ["text", "text", "text"], "the saved PDF has a text layer on every page");
    assert.deepEqual(saved.pages.map((page) => page.text.split("\n")[0]), ["ALPHA FIRST PAGE", "BETA SECOND PAGE", "GAMMA THIRD PAGE"]);
    assert.equal((await readFile(h.savePath)).subarray(0, 5).toString("latin1"), "%PDF-");

    // An injected recognition failure on page 2: the whole job fails, nothing is offered, folder removed.
    h.helperPath = await wrapper(work, "helper-fail-ocr", "--fail-ocr-page 2");
    const failed = await h.scan.run(1, { ...request, jobId: "job-accept-2" }, () => {});
    assert.deepEqual(failed, { ok: false, jobId: "job-accept-2", message: "Text recognition failed on page 2.", page: 2 });
    assert.deepEqual(await jobFolders(h.root), []);

    // Cancel after the first page: the helper is terminated, nothing is offered, folder removed.
    h.helperPath = await wrapper(work, "helper-slow", "--page-delay-ms 1500");
    const events: DocumentScanProgress[] = [];
    const started = Date.now();
    const cancelled = await h.scan.run(1, { ...request, jobId: "job-accept-3" }, (event) => {
      events.push(event);
      void h.scan.cancel(1, "job-accept-3");
    });
    assert.deepEqual(cancelled, { ok: false, jobId: "job-accept-3", cancelled: true, message: "Scanning was cancelled." });
    assert.deepEqual(events.map((event) => event.done), [1]);
    assert.ok(Date.now() - started < 4_500, "the run stopped instead of finishing three slow pages");
    assert.deepEqual(await jobFolders(h.root), []);

    // A window closing mid-run stops the job and removes its folder.
    const closing = h.scan.run(1, { ...request, jobId: "job-accept-4" }, () => {});
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal((await jobFolders(h.root)).length, 1);
    await h.scan.release(1);
    assert.equal((await closing).ok, false);
    assert.deepEqual(await jobFolders(h.root), []);
    // ... and the window's chosen pages are forgotten.
    const afterRelease = await h.scan.run(1, { ...request, jobId: "job-accept-5" }, () => {});
    assert.deepEqual(afterRelease, { ok: false, jobId: "job-accept-5", message: "A page is no longer chosen; choose the images again." });

    // A chosen image replaced by something unreadable after the choice fails that page.
    h.helperPath = helper;
    h.pickResult = [join(h.pages, "scan-a.png"), join(h.pages, "scan-b.png")];
    const again = await h.scan.choose(1, { keepPageIds: [] });
    assert.ok(again.ok);
    await writeFile(join(h.pages, "scan-b.png"), "no longer an image");
    const unreadable = await h.scan.run(
      1,
      { jobId: "job-accept-6", pages: again.pages.map((page) => ({ pageId: page.pageId, rotation: 0, crop: DOCUMENT_SCAN_NO_CROP })) },
      () => {},
    );
    assert.deepEqual(unreadable, { ok: false, jobId: "job-accept-6", message: "Page 2 could not be read as an image.", page: 2 });
    assert.deepEqual(await jobFolders(h.root), []);

    // Choosing again keeps only the pages still in the dialog.
    h.pickResult = [join(h.pages, "scan-c.png")];
    const kept = await h.scan.choose(1, { keepPageIds: [again.pages[0]!.pageId] });
    assert.ok(kept.ok);
    const stale = await h.scan.run(1, { jobId: "job-accept-7", pages: [{ pageId: again.pages[1]!.pageId, rotation: 0, crop: DOCUMENT_SCAN_NO_CROP }] }, () => {});
    assert.equal(stale.ok, false);

    // Races with the real helper (row 1476 verifier): two runs started together from one window run one
    // helper; a retry right after cancel waits for the terminated helper and then succeeds; closing the
    // window leaves no job folder.
    h.pickResult = [join(h.pages, "scan-a.png"), join(h.pages, "scan-c.png")];
    const fresh = await h.scan.choose(3, { keepPageIds: [] });
    assert.ok(fresh.ok);
    const racePages = fresh.pages.map((page) => ({ pageId: page.pageId, rotation: 0, crop: DOCUMENT_SCAN_NO_CROP }));
    h.helperPath = await wrapper(work, "helper-slow-race", "--page-delay-ms 1500");
    const helperRunsBefore = h.calls.helperRuns;
    const raceA = h.scan.run(3, { jobId: "job-race-a", pages: racePages }, () => {});
    const raceB = await h.scan.run(3, { jobId: "job-race-b", pages: racePages }, () => {});
    assert.deepEqual(raceB, { ok: false, jobId: "job-race-b", message: "A scan is already running." });
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(h.calls.helperRuns - helperRunsBefore, 1, "one helper for two simultaneous runs");
    await h.scan.cancel(3, "job-race-a");
    h.helperPath = helper;
    const retry = h.scan.run(3, { jobId: "job-race-c", pages: racePages }, () => {});
    assert.equal((await raceA).ok, false);
    const retried = await retry;
    assert.ok(retried.ok, JSON.stringify(retried));
    assert.match(retried.pages[0]!.text, /ALPHA FIRST PAGE/u);
    assert.equal((await jobFolders(h.root)).length, 1);
    await h.scan.release(3);
    await h.scan.releaseAll();
    assert.deepEqual(await jobFolders(h.root), [], "no job folder outlives its window");
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});
