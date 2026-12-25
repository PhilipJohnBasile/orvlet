// specs/document-scan-pdf.md: the "Scan documents to PDF" dialog with a scripted platform. No platform
// call before the user chooses; reorder, rotate and crop reach the run request; progress, cancel with a
// late result, failure, the searchable preview, save and close.
import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type {
  DocumentScanChooseRequest,
  DocumentScanDiscardRequest,
  DocumentScanProgress,
  DocumentScanRunRequest,
  DocumentScanRunResult,
  IPlatformService,
} from "@orvlet/shared";
import { DocumentScanDialog } from "../src/document-scan/DocumentScanDialog.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { testDom } from "./domGlobals.js";

const doc = () => testDom.window.document;
const byTestId = (id: string) => doc().querySelector<HTMLElement>(`[data-testid="${id}"]`);
const allByTestId = (id: string) => [...doc().querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)];
const byLabel = (label: string) => doc().querySelector<HTMLElement>(`[aria-label="${label}"]`);

async function flush(delay = 0) {
  await act(async () => new Promise((resolve) => setTimeout(resolve, delay)));
}

async function click(element: HTMLElement | null) {
  assert.ok(element, "element exists");
  await act(async () => {
    element.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true }));
  });
  await flush();
}

async function setValue(element: HTMLElement | null, value: string) {
  assert.ok(element instanceof testDom.window.HTMLInputElement);
  const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(element, value);
    element.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    element.dispatchEvent(new testDom.window.Event("change", { bubbles: true }));
  });
  await flush();
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function scriptedPlatform() {
  const calls = {
    choose: [] as DocumentScanChooseRequest[],
    run: [] as DocumentScanRunRequest[],
    cancel: [] as string[],
    save: [] as string[],
    discard: [] as DocumentScanDiscardRequest[],
  };
  let progressListener: ((progress: DocumentScanProgress) => void) | null = null;
  const runs: Array<ReturnType<typeof deferred<DocumentScanRunResult>>> = [];
  const thumbnail = "data:image/jpeg;base64,AAAA";
  let issued = 0;
  const platform = {
    chooseDocumentScanImages: async (request: DocumentScanChooseRequest) => {
      calls.choose.push(request);
      return {
        ok: true as const,
        pages: ["scan-c.png", "scan-a.png", "scan-b.png"].map((name) => ({
          pageId: `page-000${++issued}`,
          name,
          thumbnail,
          width: 100,
          height: 130,
        })),
        refused: ["notes.txt: not a supported image type."],
      };
    },
    runDocumentScan: (request: DocumentScanRunRequest) => {
      calls.run.push(request);
      const run = deferred<DocumentScanRunResult>();
      runs.push(run);
      return run.promise;
    },
    cancelDocumentScan: async (jobId: string) => {
      calls.cancel.push(jobId);
    },
    saveDocumentScan: async (resultId: string) => {
      calls.save.push(resultId);
      return { ok: true as const, fileName: "Scanned document.pdf" };
    },
    discardDocumentScan: async (request: DocumentScanDiscardRequest) => {
      calls.discard.push(request);
    },
    onDocumentScanProgress: (listener: (progress: DocumentScanProgress) => void) => {
      progressListener = listener;
      return () => {
        progressListener = null;
      };
    },
  };
  const success = (jobId: string, resultId: string): DocumentScanRunResult => ({
    ok: true,
    jobId,
    resultId,
    pdfBytes: 140_000,
    pages: [
      { page: 1, pageId: "page-0002", preview: thumbnail, text: "ALPHA FIRST PAGE\nInvoice number 1001", width: 612, height: 792 },
      { page: 2, pageId: "page-0003", preview: thumbnail, text: "BETA SECOND PAGE\nPayment due 2002", width: 612, height: 792 },
      { page: 3, pageId: "page-0001", preview: thumbnail, text: "GAMMA THIRD PAGE\nClosing balance 3003", width: 612, height: 1131 },
    ],
  });
  return { platform, calls, runs, success, progress: (event: DocumentScanProgress) => progressListener?.(event) };
}

function mount(root: Root, platform: unknown, onOpenChange: (open: boolean) => void = () => {}) {
  root.render(
    <PlatformProvider platform={platform as IPlatformService}>
      <OrvletIntlProvider>
        <DocumentScanDialog open onOpenChange={onOpenChange} />
      </OrvletIntlProvider>
    </PlatformProvider>,
  );
}

test("scan dialog: explicit choice, edits in the run request, progress, searchable preview, save", async () => {
  const root = createRoot(doc().getElementById("root")!);
  const scripted = scriptedPlatform();
  try {
    await act(async () => mount(root, scripted.platform));
    await flush();
    assert.ok(byTestId("document-scan-dialog"));
    assert.equal(scripted.calls.choose.length, 0, "opening the dialog reads nothing");
    assert.equal(scripted.calls.discard.length, 0);
    assert.equal((byTestId("document-scan-create") as HTMLButtonElement).disabled, true);

    await click(byTestId("document-scan-choose"));
    assert.deepEqual(scripted.calls.choose, [{ keepPageIds: [] }]);
    assert.deepEqual(allByTestId("document-scan-page").map((item) => item.dataset.pageName), ["scan-c.png", "scan-a.png", "scan-b.png"]);
    assert.match(byTestId("document-scan-refused")?.textContent ?? "", /notes\.txt/u);

    // Reorder to a, b, c.
    await click(byLabel("Move scan-c.png down"));
    await click(byLabel("Move scan-c.png down"));
    assert.deepEqual(allByTestId("document-scan-page").map((item) => item.dataset.pageName), ["scan-a.png", "scan-b.png", "scan-c.png"]);
    // Turn b right (twice, then back left once), crop c 30 % from the right (60 is clamped to 45).
    await click(byLabel("Rotate scan-b.png right"));
    await click(byLabel("Rotate scan-b.png right"));
    await click(byLabel("Rotate scan-b.png left"));
    await click(byLabel("Crop scan-c.png"));
    await setValue(byLabel("Right crop of scan-c.png in percent"), "60");
    await setValue(byLabel("Right crop of scan-c.png in percent"), "30");
    await setValue(byLabel("Top crop of scan-c.png in percent"), "60");

    await click(byTestId("document-scan-create"));
    assert.equal(scripted.calls.run.length, 1);
    const request = scripted.calls.run[0]!;
    assert.deepEqual(request.pages, [
      { pageId: "page-0002", rotation: 0, crop: { top: 0, right: 0, bottom: 0, left: 0 } },
      { pageId: "page-0003", rotation: 90, crop: { top: 0, right: 0, bottom: 0, left: 0 } },
      { pageId: "page-0001", rotation: 0, crop: { top: 0.45, right: 0.3, bottom: 0, left: 0 } },
    ]);
    assert.ok(byTestId("document-scan-cancel"));
    await act(async () => scripted.progress({ jobId: "someone-else", done: 3, pageCount: 3 }));
    await act(async () => scripted.progress({ jobId: request.jobId, done: 2, pageCount: 3 }));
    assert.match(byTestId("document-scan-progress")?.textContent ?? "", /2 of 3 pages done/u);

    await act(async () => scripted.runs[0]!.resolve(scripted.success(request.jobId, "result-0001")));
    await flush();
    assert.ok(byTestId("document-scan-preview"));
    assert.deepEqual(allByTestId("document-scan-preview-text").map((item) => item.textContent?.split("\n")[0]), [
      "ALPHA FIRST PAGE",
      "BETA SECOND PAGE",
      "GAMMA THIRD PAGE",
    ]);
    await setValue(byTestId("document-scan-search"), "payment due");
    assert.deepEqual(allByTestId("document-scan-preview-page").map((item) => item.dataset.match), ["false", "true", "false"]);
    assert.equal(byTestId("document-scan-matches")?.textContent, "Found on page 2.");
    await setValue(byTestId("document-scan-search"), "nothing like this");
    assert.equal(byTestId("document-scan-matches")?.textContent, "No page contains this text.");

    await click(byTestId("document-scan-save"));
    assert.deepEqual(scripted.calls.save, ["result-0001"]);
    assert.equal(byTestId("document-scan-saved")?.textContent, "Saved as Scanned document.pdf.");
    assert.equal((byTestId("document-scan-save") as HTMLButtonElement).disabled, true);

    // Back to pages keeps the edits; choosing more keeps the pages still listed.
    await click(byTestId("document-scan-back"));
    assert.equal(allByTestId("document-scan-page").length, 3);
    await click(byTestId("document-scan-choose"));
    assert.deepEqual(scripted.calls.choose[1], { keepPageIds: ["page-0002", "page-0003", "page-0001"] });
  } finally {
    await act(async () => root.unmount());
  }
});

test("scan dialog: cancel ignores the late result, failure keeps the pages, close releases the selection", async () => {
  const root = createRoot(doc().getElementById("root")!);
  const scripted = scriptedPlatform();
  const openChanges: boolean[] = [];
  try {
    await act(async () => mount(root, scripted.platform, (open) => openChanges.push(open)));
    await flush();
    await click(byTestId("document-scan-choose"));

    await click(byTestId("document-scan-create"));
    const first = scripted.calls.run[0]!;
    await click(byTestId("document-scan-cancel"));
    assert.deepEqual(scripted.calls.cancel, [first.jobId]);
    assert.equal(byTestId("document-scan-error")?.textContent, "Scanning was cancelled.");
    assert.equal(allByTestId("document-scan-page").length, 3, "the pages stay after cancel");
    // A late success of the cancelled job is never shown and its PDF is discarded.
    await act(async () => scripted.runs[0]!.resolve(scripted.success(first.jobId, "result-late")));
    await flush();
    assert.equal(byTestId("document-scan-preview"), null);
    assert.deepEqual(scripted.calls.discard, [{ resultId: "result-late" }]);

    await click(byTestId("document-scan-create"));
    const second = scripted.calls.run[1]!;
    assert.notEqual(second.jobId, first.jobId);
    await act(async () => scripted.runs[1]!.resolve({ ok: false, jobId: second.jobId, message: "Text recognition failed on page 2.", page: 2 }));
    await flush();
    assert.equal(byTestId("document-scan-error")?.textContent, "Text recognition failed on page 2.");
    assert.equal(allByTestId("document-scan-page").length, 3, "the pages stay after a failure");
    assert.ok(byTestId("document-scan-create"), "the scan can be retried");

    await act(async () => {
      doc().dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await flush();
    assert.deepEqual(openChanges, [false]);
    assert.deepEqual(scripted.calls.discard.at(-1), { releaseSelection: true });
  } finally {
    await act(async () => root.unmount());
  }
});

test("scan dialog: a fast double activation of Create sends one run request", async () => {
  const root = createRoot(doc().getElementById("root")!);
  const scripted = scriptedPlatform();
  try {
    await act(async () => mount(root, scripted.platform));
    await flush();
    await click(byTestId("document-scan-choose"));
    const create = byTestId("document-scan-create");
    assert.ok(create);
    // Both activations land before React re-renders the dialog into its running state.
    await act(async () => {
      create.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true }));
      create.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true }));
    });
    await flush();
    assert.equal(scripted.calls.run.length, 1, "one run per activation burst");
    const request = scripted.calls.run[0]!;
    await act(async () => scripted.runs[0]!.resolve(scripted.success(request.jobId, "result-0001")));
    await flush();
    assert.ok(byTestId("document-scan-preview"));
    assert.deepEqual(scripted.calls.discard, [], "no superseded result had to be discarded");
  } finally {
    await act(async () => root.unmount());
  }
});

test("camera discovery and capture are explicit and the scan renders deskewed page analysis", async () => {
  const root = createRoot(doc().getElementById("root")!);
  const scripted = scriptedPlatform();
  let discovered = 0;
  let authorized = false;
  const captures: unknown[] = [];
  const platform = {
    ...scripted.platform,
    listDocumentScanCameras: async () => {
      discovered++;
      return {
        ok: true,
        authorizationStatus: authorized ? "authorized" : "denied",
        cameras: [{ id: "desk-view", name: "iPhone", kind: "desk_view", deviceType: "deskViewCamera", isConnected: true, isSuspended: false }],
      };
    },
    captureDocumentScanCamera: async (request: unknown) => {
      captures.push(request);
      return {
        ok: true,
        page: { pageId: "page-captured", name: "iPhone.jpg", width: 100, height: 130, thumbnail: "data:image/jpeg;base64,AAAA" },
      };
    },
  };
  const button = (label: string) => [...doc().querySelectorAll("button")].find((item) => item.textContent?.trim() === label) ?? null;
  try {
    await act(async () => mount(root, platform));
    assert.equal(discovered, 0);
    await click(button("Find cameras"));
    assert.equal(discovered, 1);
    assert.match(doc().body.textContent ?? "", /Camera access is required/u);
    assert.equal(button("Capture page"), null);
    authorized = true;
    await click(button("Refresh cameras"));
    assert.match(byLabel("Document camera")?.textContent ?? "", /Desk View/u);
    await click(button("Capture page"));
    assert.deepEqual(captures, [{ deviceId: "desk-view", keepPageIds: [] }]);
    await click(doc().querySelector('[role="checkbox"]'));
    await click(byTestId("document-scan-create"));
    const request = scripted.calls.run[0]!;
    assert.equal(request.autoDeskew, true);
    assert.equal(request.pages[0]?.pageId, "page-captured");
    const result = scripted.success(request.jobId, "result-0001");
    assert.equal(result.ok, true);
    await act(async () => scripted.runs[0]!.resolve({
      ...result,
      pages: [{ ...result.pages[0]!, structuredText: "Invoice field", barcodes: [{ symbology: "qr", payload: "Invoice 42", confidence: 1 }] }],
    }));
    assert.match(doc().body.textContent ?? "", /Structured textInvoice field/u);
    assert.match(doc().body.textContent ?? "", /qr · Invoice 42/u);
  } finally {
    await act(async () => root.unmount());
  }
});
