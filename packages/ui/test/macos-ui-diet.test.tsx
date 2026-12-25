// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/macos-ui-diet.test.tsx
// Verifies zero runtime imports of retired WASM/WebGL renderer packages and React 19 + JSDOM rendering
// across all four macOS-native slim subsystems (specs/macos-native-preview-and-ui-diet.md).

import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService, PdfRegion } from "@orvlet/shared";
// @ts-expect-error -- plain .mjs test fixture without type declarations.
import { makeTestVrm } from "../../../tests/fixtures/make-test-vrm.row1629.mjs";

const RETIRED_PACKAGES = [
  "@extend-ai/react-xlsx",
  "@extend-ai/react-docx",
  "docx-preview",
  "@aiden0z/pptx-renderer",
  "three",
  "@pixiv/three-vrm",
  "maplibre-gl",
  "pdfjs-dist",
  "react-pdf",
] as const;

const blockedImportAttempts: string[] = [];

function matchesRetiredPackage(specifier: string): boolean {
  return RETIRED_PACKAGES.some(
    (pkg) => specifier === pkg || specifier.startsWith(`${pkg}/`),
  );
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (matchesRetiredPackage(specifier)) {
      blockedImportAttempts.push(specifier);
      throw new Error(`Blocked retired heavyweight renderer dependency: ${specifier}`);
    }
    return nextResolve(specifier, context);
  },
});

const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.js");
const { PlatformProvider } = await import("../src/hooks/usePlatform.js");
const { PreviewPaneOfficeContent } = await import("../src/previewPaneOfficeContent.js");
const { PptxPreviewViewer } = await import("../src/components/ui/pptx-preview-viewer.js");
const { pptxRendererPreviewEngine } = await import("../src/presentation/pptxRendererPreviewEngine.js");
const { VoiceAvatarVrm } = await import("../src/v4/voice/VoiceAvatarVrm.js");
const { createVoiceAvatarFeed } = await import("../src/lib/voiceAvatarSource.js");
const { PlacesBasemap } = await import("../src/visualization/PlacesBasemap.js");
const { loadMapLibre } = await import("../src/visualization/placesBasemapLoader.js");
const { PdfViewer } = await import("../src/components/ui/pdf-viewer.js");
const { createPdfJsDocumentOptions } = await import("../src/lib/pdfJsAssets.js");

function collectSourceFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) results.push(...collectSourceFiles(full));
    else if (/\.(?:ts|tsx|mts|cts)$/u.test(entry.name) && !entry.name.endsWith(".d.ts")) {
      results.push(full);
    }
  }
  return results;
}

/** Builds an uncompressed (method 0) ZIP archive from UTF-8 file entries using pure JS. */
function buildStoredZipBuffer(files: ReadonlyArray<{ name: string; content: string }>): ArrayBuffer {
  const encoder = new TextEncoder();
  const encoded = files.map((file) => ({
    nameBytes: encoder.encode(file.name),
    dataBytes: encoder.encode(file.content),
  }));

  let localSize = 0;
  let cdSize = 0;
  for (const item of encoded) {
    localSize += 30 + item.nameBytes.byteLength + item.dataBytes.byteLength;
    cdSize += 46 + item.nameBytes.byteLength;
  }

  const totalSize = localSize + cdSize + 22;
  const buffer = new ArrayBuffer(totalSize);
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);

  let localOffset = 0;
  const offsets: number[] = [];
  for (const item of encoded) {
    offsets.push(localOffset);
    view.setUint32(localOffset, 0x04034b50, true);
    view.setUint16(localOffset + 4, 20, true);
    view.setUint16(localOffset + 8, 0, true); // stored
    view.setUint32(localOffset + 18, item.dataBytes.byteLength, true);
    view.setUint32(localOffset + 22, item.dataBytes.byteLength, true);
    view.setUint16(localOffset + 26, item.nameBytes.byteLength, true);
    bytes.set(item.nameBytes, localOffset + 30);
    bytes.set(item.dataBytes, localOffset + 30 + item.nameBytes.byteLength);
    localOffset += 30 + item.nameBytes.byteLength + item.dataBytes.byteLength;
  }

  let cdOffset = localOffset;
  for (let index = 0; index < encoded.length; index += 1) {
    const item = encoded[index]!;
    view.setUint32(cdOffset, 0x02014b50, true);
    view.setUint16(cdOffset + 4, 20, true);
    view.setUint16(cdOffset + 6, 20, true);
    view.setUint16(cdOffset + 10, 0, true);
    view.setUint32(cdOffset + 20, item.dataBytes.byteLength, true);
    view.setUint32(cdOffset + 24, item.dataBytes.byteLength, true);
    view.setUint16(cdOffset + 28, item.nameBytes.byteLength, true);
    view.setUint32(cdOffset + 42, offsets[index]!, true);
    bytes.set(item.nameBytes, cdOffset + 46);
    cdOffset += 46 + item.nameBytes.byteLength;
  }

  view.setUint32(cdOffset, 0x06054b50, true);
  view.setUint16(cdOffset + 8, encoded.length, true);
  view.setUint16(cdOffset + 10, encoded.length, true);
  view.setUint32(cdOffset + 12, cdSize, true);
  view.setUint32(cdOffset + 16, localOffset, true);
  return buffer;
}

const PPTX_LABELS = {
  loading: "Loading slides…",
  loadError: "Failed to load presentation",
  noSlides: "No slides in presentation",
  previousPage: "Previous slide",
  nextPage: "Next slide",
  pageInput: "Slide number",
  zoomIn: "Zoom in",
  zoomOut: "Zoom out",
  thumbnails: "Slide thumbnails",
  thumbnail: (page: number) => `Slide ${page}`,
  exportPdf: "Export PDF",
  exportingPdf: "Exporting PDF…",
  exportPdfSuccess: (path: string) => `Exported ${path}`,
  exportPdfFailed: "PDF export failed",
  selectElement: "Select element",
  exitElementSelection: "Done selecting",
  aiEdit: "Edit with AI",
  commentPlaceholder: "Describe edit",
  cancelAiEdit: "Cancel",
  addToConversation: "Add to chat",
  referencedPageMissing: (page: number) => `Missing slide ${page}`,
  referencedSourceChanged: (page: number) => `Slide ${page} changed`,
};

function createHost(): { container: HTMLElement; root: ReturnType<typeof createRoot>; dispose: () => Promise<void> } {
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root = createRoot(container);
  return {
    container,
    root,
    async dispose() {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

test("zero runtime imports of retired WASM/WebGL packages across packages/ui/src", async () => {
  await import("../src/workers/maplibre.worker.js");
  await loadMapLibre();
  assert.deepEqual(blockedImportAttempts, []);

  const uiSrcDir = fileURLToPath(new URL("../src", import.meta.url));
  const runtimeImportPattern =
    /(?:^\s*import\s+(?!type\b)[\s\S]*?\bfrom\s*['"]([^'"]+)['"]|^\s*import\s*['"]([^'"]+)['"]|(?<!\btypeof\s)\bimport\(\s*['"]([^'"]+)['"]\s*\))/gmu;

  const violations: string[] = [];
  for (const filePath of collectSourceFiles(uiSrcDir)) {
    const source = readFileSync(filePath, "utf8");
    for (const match of source.matchAll(runtimeImportPattern)) {
      const specifier = match[1] ?? match[2] ?? match[3] ?? "";
      if (matchesRetiredPackage(specifier)) {
        violations.push(`${filePath}: ${specifier}`);
      }
    }
  }
  assert.deepEqual(violations, [], `unexpected retired runtime imports: ${violations.join(", ")}`);
});

test("1. Office Quick Look & PPTX preview render OOXML metadata and invoke IPlatformService actions", async () => {
  const { container, root, dispose } = createHost();
  const actions: Array<{ action: string; path: string }> = [];
  const platform = {
    localFileAction: async (action: "open" | "reveal" | "quick-look", path: string) => {
      actions.push({ action, path });
      return { ok: true };
    },
  } as unknown as IPlatformService;

  const xlsxZip = buildStoredZipBuffer([
    {
      name: "xl/workbook.xml",
      content: '<workbook><sheets><sheet name="Overview" sheetId="1"/><sheet name="Revenue" sheetId="2"/></sheets></workbook>',
    },
    {
      name: "xl/sharedStrings.xml",
      content: "<sst><si><t>FY26 Target</t></si><si><t>$1.4M</t></si></sst>",
    },
  ]);

  await act(async () => {
    root.render(
      <OrvletIntlProvider>
        <PlatformProvider platform={platform}>
          <PreviewPaneOfficeContent
            error={null}
            kind="excel"
            loading={false}
            preview={{
              dataBase64: Buffer.from(xlsxZip).toString("base64"),
              totalBytes: xlsxZip.byteLength,
            }}
            resolvedTheme="dark"
            sourcePath="/Users/me/Q4-Model.xlsx"
          />
        </PlatformProvider>
      </OrvletIntlProvider>,
    );
  });
  await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));

  assert.match(container.textContent ?? "", /Q4-Model\.xlsx/u);
  assert.match(container.textContent ?? "", /Spreadsheet/u);
  assert.match(container.textContent ?? "", /Overview/u);
  assert.match(container.textContent ?? "", /Revenue/u);
  assert.match(container.textContent ?? "", /FY26 Target/u);

  await act(async () => {
    (container.querySelector('[data-testid="office-open-quick-look"]') as HTMLButtonElement).click();
    (container.querySelector('[data-testid="office-open-default-app"]') as HTMLButtonElement).click();
  });
  assert.deepEqual(actions, [
    { action: "quick-look", path: "/Users/me/Q4-Model.xlsx" },
    { action: "open", path: "/Users/me/Q4-Model.xlsx" },
  ]);

  const docxZip = buildStoredZipBuffer([
    { name: "docProps/core.xml", content: "<cp:coreProperties><dc:title>Architecture Memo</dc:title></cp:coreProperties>" },
    { name: "word/document.xml", content: "<w:document><w:body><w:p><w:r><w:t>Pure CPU macOS diet.</w:t></w:r></w:p></w:body></w:document>" },
  ]);
  await act(async () => {
    root.render(
      <OrvletIntlProvider>
        <PlatformProvider platform={platform}>
          <PreviewPaneOfficeContent
            error={null}
            kind="docx"
            loading={false}
            preview={{
              dataBase64: Buffer.from(docxZip).toString("base64"),
              totalBytes: docxZip.byteLength,
            }}
            resolvedTheme="light"
            sourcePath="/Users/me/Memo.docx"
          />
        </PlatformProvider>
      </OrvletIntlProvider>,
    );
  });
  await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
  assert.match(container.textContent ?? "", /Memo\.docx/u);
  assert.match(container.textContent ?? "", /Document/u);
  assert.match(container.textContent ?? "", /Architecture Memo/u);
  assert.match(container.textContent ?? "", /Pure CPU macOS diet\./u);

  const pptxZip = buildStoredZipBuffer([
    { name: "ppt/presentation.xml", content: '<p:presentation><p:sldSz cx="9144000" cy="5143500"/></p:presentation>' },
    {
      name: "ppt/slides/slide1.xml",
      content: '<p:sld><p:sp><p:nvSpPr><p:cNvPr id="2" name="Title 1"/></p:nvSpPr><p:txBody><a:p><a:r><a:t>Executive Summary</a:t></a:r></a:p></p:txBody></p:sp></p:sld>',
    },
    {
      name: "ppt/slides/slide2.xml",
      content: '<p:sld><p:sp><p:nvSpPr><p:cNvPr id="3" name="Title 2"/></p:nvSpPr><p:txBody><a:p><a:r><a:t>Bundle Size Savings</a:t></a:r></a:p></p:txBody></p:sp></p:sld>',
    },
  ]);

  const parsedDoc = await pptxRendererPreviewEngine.open(pptxZip);
  assert.equal(parsedDoc.pageCount, 2);
  assert.equal(parsedDoc.getPageElements(0)[0]?.text, "Executive Summary");
  parsedDoc.dispose();

  await act(async () => {
    root.render(
      <PlatformProvider platform={platform}>
        <PptxPreviewViewer data={pptxZip} fileName="/Users/me/Council-Deck.pptx" labels={PPTX_LABELS} />
      </PlatformProvider>,
    );
  });
  await act(async () => await new Promise((resolve) => setTimeout(resolve, 10)));

  assert.match(container.textContent ?? "", /Council-Deck\.pptx/u);
  assert.match(container.textContent ?? "", /Presentation/u);
  assert.match(container.textContent ?? "", /Executive Summary/u);

  await act(async () => {
    (container.querySelector('[aria-label="Next slide"]') as HTMLButtonElement).click();
  });
  assert.match(container.textContent ?? "", /Bundle Size Savings/u);

  await dispose();
});

test("2. VoiceAvatarVrm renders 2D SVG pose avatar without Three.js and calls onFailed on invalid bytes", async () => {
  const { container, root, dispose } = createHost();
  const feed = createVoiceAvatarFeed();
  const validBytes: Uint8Array = makeTestVrm();
  let failed = 0;

  await act(async () => {
    root.render(
      <VoiceAvatarVrm
        source={feed}
        bytes={validBytes}
        reducedMotion
        onFailed={() => {
          failed += 1;
        }}
      />,
    );
  });

  const vrmNode = container.querySelector('[data-testid="voice-avatar-vrm"]')!;
  assert.equal(vrmNode.getAttribute("data-avatar-vrm"), "loaded");
  assert.ok(vrmNode.querySelector("svg"));
  assert.equal(failed, 0);

  await act(async () => {
    feed.sentenceStarted("surprised", "model", false);
  });
  assert.equal(vrmNode.getAttribute("data-vrm-expression-surprised"), "0.70");

  await act(async () => {
    root.render(
      <VoiceAvatarVrm
        source={feed}
        bytes={new Uint8Array([0, 1, 2, 3])}
        reducedMotion
        onFailed={() => {
          failed += 1;
        }}
      />,
    );
  });
  assert.equal(failed, 1);

  await dispose();
});

test("3. PlacesBasemap renders interactive SVG coordinate map and Apple Maps link with zero dependencies", async () => {
  const { container, root, dispose } = createHost();
  const selectedIds: string[] = [];
  let readyAttribution = "";

  await act(async () => {
    root.render(
      <PlacesBasemap
        preference={{
          kind: "url",
          template: "https://tiles.example/{z}/{x}/{y}.png",
          attribution: "© Local Contributors",
          consentedAt: "2026-12-02T00:00:00.000Z",
        }}
        service={{
          describeMapTilePack: async () => ({
            tileType: "png",
            attribution: "© Pack",
            minZoom: 0,
            maxZoom: 12,
          }),
          readMapTile: async () => ({ data: null, contentType: "image/png" }),
        }}
        points={[
          { id: "apple-park", name: "Apple Park", lat: 37.3349, lon: -122.009, shown: true, selected: true, stop: 0 },
          { id: "ferry", name: "Ferry Building", lat: 37.7955, lon: -122.3937, shown: true, selected: false, stop: 1 },
          { id: "hidden-spot", name: "Hidden Spot", lat: 37.5, lon: -122.2, shown: false, selected: false, stop: -1 },
        ]}
        route={["apple-park", "ferry"]}
        height={240}
        label="Bay Area Stops"
        onSelect={(id) => selectedIds.push(id)}
        onFail={(reason) => assert.fail(`unexpected fail: ${reason}`)}
        onReady={(attr) => {
          readyAttribution = attr;
        }}
      />,
    );
  });

  assert.equal(readyAttribution, "© Local Contributors");
  assert.equal(container.querySelector("[data-places-basemap]")?.getAttribute("data-places-basemap"), "ready");
  assert.equal(container.querySelector("[data-places-route]")?.getAttribute("data-places-route"), "apple-park,ferry");

  const appleMaps = container.querySelector<HTMLAnchorElement>('[data-testid="places-open-apple-maps"]')!;
  assert.equal(appleMaps.getAttribute("href"), "https://maps.apple.com/?ll=37.3349,-122.009&q=Apple%20Park");
  assert.equal(appleMaps.getAttribute("target"), "_blank");
  assert.equal(appleMaps.getAttribute("rel"), "noopener noreferrer");
  assert.equal(appleMaps.textContent, "Open in Apple Maps");

  const ferryBtn = container.querySelector<HTMLButtonElement>('button[data-places-point="ferry"]')!;
  await act(async () => ferryBtn.click());
  assert.deepEqual(selectedIds, ["ferry"]);

  const hiddenBtn = container.querySelector<HTMLButtonElement>('button[data-places-point="hidden-spot"]')!;
  assert.equal(hiddenBtn.tabIndex, -1);

  await dispose();
});

test("4. PdfViewer renders native Chromium PDF iframe, supports toolbar/regions/ranges, and revokes blob URLs", async (t) => {
  assert.equal(
    createPdfJsDocumentOptions("./", "http://localhost/index.html").cMapUrl,
    "http://localhost/pdfjs/cmaps/",
  );

  const createdUrls: string[] = [];
  const revokedUrls: string[] = [];
  let blobCounter = 0;
  t.mock.method(URL, "createObjectURL", () => {
    blobCounter += 1;
    const url = `blob:orvlet-pdf-${blobCounter}`;
    createdUrls.push(url);
    return url;
  });
  t.mock.method(URL, "revokeObjectURL", (url: string) => {
    revokedUrls.push(url);
  });

  const twoPagePdfBytes = new TextEncoder().encode(
    "%PDF-1.7\n1 0 obj << /Type /Pages /Count 2 >> endobj\n2 0 obj << /Type /Page >> endobj\n3 0 obj << /Type /Page >> endobj\n%%EOF",
  );
  const drawnRegions: PdfRegion[] = [];

  const { container, root, dispose } = createHost();

  await act(async () => {
    root.render(
      <PdfViewer
        source={{
          totalBytes: twoPagePdfBytes.byteLength,
          initialData: twoPagePdfBytes.subarray(0, 24),
          requestRange: async (offset, length) => twoPagePdfBytes.subarray(offset, offset + length),
        }}
        regions={[
          { id: "r1", page: 1, x: 0.1, y: 0.2, w: 0.3, h: 0.2 },
          { id: "r2", page: 2, x: 0.2, y: 0.3, w: 0.4, h: 0.2 },
        ]}
        onRegionDrawn={(region) => drawnRegions.push(region)}
      />,
    );
  });
  await act(async () => await new Promise((resolve) => setTimeout(resolve, 10)));

  const iframe = container.querySelector<HTMLIFrameElement>('[data-testid="native-pdf-iframe"]')!;
  assert.ok(iframe, "mounts native Chromium PDF iframe");
  assert.equal(iframe.getAttribute("src"), "blob:orvlet-pdf-1#page=1&zoom=100&toolbar=0&navpanes=0");
  assert.equal(container.querySelectorAll('[data-testid="pdf-region-box"]').length, 1);

  // Toolbar zoom + nextPage controls update fragment URL.
  await act(async () => {
    (container.querySelector('[aria-label="Zoom in"]') as HTMLButtonElement).click();
    (container.querySelector('[aria-label="Next page"]') as HTMLButtonElement).click();
  });
  assert.equal(iframe.getAttribute("src"), "blob:orvlet-pdf-1#page=2&zoom=125&toolbar=0&navpanes=0");
  assert.equal(container.querySelectorAll('[data-testid="pdf-region-box"]').length, 1);

  // Dragging on PdfRegionOverlay reports normalized PdfRegion coordinates.
  const overlay = container.querySelector<HTMLElement>('[data-testid="pdf-region-overlay"]')!;
  overlay.getBoundingClientRect = () =>
    ({ left: 0, top: 0, right: 200, bottom: 400, width: 200, height: 400 }) as DOMRect;
  await act(async () => {
    overlay.dispatchEvent(new testDom.window.MouseEvent("pointerdown", { bubbles: true, clientX: 20, clientY: 40 }));
    overlay.dispatchEvent(new testDom.window.MouseEvent("pointermove", { bubbles: true, clientX: 120, clientY: 240 }));
    overlay.dispatchEvent(new testDom.window.MouseEvent("pointerup", { bubbles: true, clientX: 120, clientY: 240 }));
  });
  assert.equal(drawnRegions.length, 1);
  assert.equal(drawnRegions[0]?.page, 2);

  await dispose();
  assert.deepEqual(createdUrls, ["blob:orvlet-pdf-1"]);
  assert.deepEqual(revokedUrls, ["blob:orvlet-pdf-1"], "revokes object URL on unmount");
  assert.deepEqual(blockedImportAttempts, [], "zero retired imports occurred during execution");
});
